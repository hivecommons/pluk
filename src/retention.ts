import { readdirSync, lstatSync, unlinkSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { controlRefusedSockets, controlSessionsNotEnded } from './control.js';
import { parseStatsSnapshotName } from './local-stats.js';
import { isSafeSessionName, resolveRunDir } from './run-dir.js';
import { tmuxListSessionNames } from './tmux.js';

const MS_PER_DAY = 86_400_000;

/**
 * A file that retention could not remove, or a directory it could not list;
 * `code` is the errno code when one was reported.
 */
export interface PruneFailure {
  file: string;
  code?: string;
}

export interface PruneResult {
  runDir: string;
  olderThanDays: number;
  dryRun: boolean;
  /** Files removed (on a dry run: the ones a real run would remove). */
  pruned: string[];
  /** Files inspected and deliberately left in place. */
  kept: number;
  /** Files that could not be removed, and directories that could not be listed. */
  failures: PruneFailure[];
}

export interface PruneOptions {
  runDir?: string;
  /** Remove the file of an ended session whose mtime is at least this many days old. */
  olderThanDays: number;
  /** Report what a real run would remove, without removing anything. */
  dryRun?: boolean;
  /**
   * Sessions considered alive; defaults to asking tmux and the run dir's
   * control sockets. It guards logs and stats twins only: a control socket is
   * removed on its own evidence (it refuses connections), never on this set.
   */
  aliveSessions?: ReadonlySet<string>;
  /**
   * Test seam (mirrors `rotateLogFileIfNeeded`'s `onSnapshot`): runs
   * immediately before each `unlinkSync`, so a test can make the removal
   * fail (replace the file with a directory) or race it away.
   */
  beforeUnlink?: (file: string) => void;
}

/**
 * `PLUK_LOG_RETENTION_DAYS` is the default retention age for `pluk clean`:
 * a positive integer number of days. Unset or invalid means retention is
 * off, so `pluk clean` demands `--older-than` instead — matching the
 * `envPositiveInt` fallbacks of the other `PLUK_LOG_*` knobs, deletion is
 * never implied by a typo.
 */
export function logRetentionDays(): number | undefined {
  const raw = process.env['PLUK_LOG_RETENTION_DAYS'];
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function liveTmuxSessions(): Set<string> {
  try {
    return new Set(tmuxListSessionNames());
  } catch (err) {
    // A wedged tmux server must not read as "no session is alive" (see
    // tmuxHasSession): the sweep would delete a live session's files.
    if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      throw new Error('tmux list-sessions timed out, so live sessions are unknown; nothing was removed');
    }
    // tmux not running or not installed: no session is alive.
    return new Set();
  }
}

/** A file the sweep may remove, with the session it is attributed to. */
interface PruneCandidate {
  file: string;
  session: string;
}

function readdirSafe(dir: string, failures: PruneFailure[]): string[] {
  try {
    return readdirSync(dir);
  } catch (err) {
    // A missing directory holds nothing to prune. Any other failure means its
    // contents are unknown, which must not read as a clean, empty sweep.
    const { code } = err as NodeJS.ErrnoException;
    if (code !== 'ENOENT') failures.push({ file: dir, code });
    return [];
  }
}

/** `logs/<session>.jsonl`: one candidate per session event log. */
function logCandidates(logsDir: string, failures: PruneFailure[]): PruneCandidate[] {
  const candidates: PruneCandidate[] = [];
  for (const file of readdirSafe(logsDir, failures)) {
    if (!file.endsWith('.jsonl')) continue;
    candidates.push({ file: join(logsDir, file), session: file.slice(0, -'.jsonl'.length) });
  }
  return candidates;
}

/**
 * `stats/<command>-<session>.json` per-session twins (#575, #638): one
 * candidate per session-attributed watcher or subscriber snapshot. The
 * shared `stats/<command>.json` snapshots are bounded by design — one per
 * command, atomically replaced — so they are not retention's to remove and
 * are ignored, as is anything else in `stats/`. The `<command>-<session>`
 * stems are parsed by local-stats.ts's {@link parseStatsSnapshotName} — the
 * single owner of the snapshot filename grammar and of the
 * session-attributed command list (#841) — so a new session'd command
 * published via `writeLocalStats` is pruned here the moment its command is
 * registered there, instead of recursing the unbounded per-session file
 * growth this sweep exists to fix (#599, #647). Session names may contain
 * dashes (`validateSessionName` allows them), so only the leading
 * `<command>-` prefix is taken as the command: `watch-subscribe-x.json` is
 * the watch twin of session `subscribe-x`.
 */
function statsCandidates(statsDir: string, failures: PruneFailure[]): PruneCandidate[] {
  const candidates: PruneCandidate[] = [];
  for (const file of readdirSafe(statsDir, failures)) {
    if (!file.endsWith('.json')) continue;
    const parsed = parseStatsSnapshotName(file.slice(0, -'.json'.length));
    // No session means a shared snapshot or a foreign file: not a twin, so
    // not retention's to remove. An entry like `watch-.json` (empty session)
    // parses to null and is left alone the same way.
    if (parsed?.session === undefined) continue;
    candidates.push({ file: join(statsDir, file), session: parsed.session });
  }
  return candidates;
}

/**
 * `sessions/<session>.sock` control sockets (#883): one candidate per socket
 * file whose stem is a session name a host could have bound. A host killed
 * uncleanly (SIGKILL, the OOM killer, power loss) never unlinks its socket,
 * and the only other removal path is `pluk attach` re-creating a session of
 * the same name, so a fleet of uniquely named sessions leaks one file per
 * killed host without this sweep.
 */
function socketCandidates(sessionsDir: string, failures: PruneFailure[]): PruneCandidate[] {
  const candidates: PruneCandidate[] = [];
  for (const file of readdirSafe(sessionsDir, failures)) {
    if (!file.endsWith('.sock')) continue;
    const session = file.slice(0, -'.sock'.length);
    if (!isSafeSessionName(session)) continue;
    candidates.push({ file: join(sessionsDir, file), session });
  }
  return candidates;
}

/**
 * What makes a socket file the one that was probed: an inode number alone is
 * not enough, since a filesystem may hand a freed inode straight to the next
 * file created, so a rebind can land on the same `ino`. The timestamps of the
 * new file differ (a fresh socket is never past the cutoff).
 */
function socketIdentity(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
}

/**
 * Sweep the control sockets of killed hosts into `result` (#883). A socket is
 * removed only when it is a real socket (`lstat`, never followed), owned by
 * the invoking user, its mtime is past the cutoff, and it refuses
 * connections: nothing listens on it any more. A socket that answers, times
 * out (a wedged host may still be running), reports an exited session (its
 * host is still up and owns the file), belongs to another user or is too new
 * is kept. The file's identity (inode and timestamps) and its being a socket
 * are checked again just before the unlink, so a new host that rebinds the
 * name between the probe and the removal keeps its socket.
 */
function pruneDeadSockets(runDir: string, cutoff: number, opts: PruneOptions, result: PruneResult): void {
  const uid = process.getuid?.();
  const eligible: Array<PruneCandidate & { identity: string }> = [];
  for (const candidate of socketCandidates(join(runDir, 'sessions'), result.failures)) {
    try {
      const info = lstatSync(candidate.file);
      if (!info.isSocket() || (uid !== undefined && info.uid !== uid) || info.mtimeMs > cutoff) {
        result.kept++;
        continue;
      }
      eligible.push({ ...candidate, identity: socketIdentity(info) });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      result.failures.push({ file: candidate.file, code: (err as NodeJS.ErrnoException).code });
    }
  }
  if (eligible.length === 0) return;

  const refused = controlRefusedSockets(eligible.map(c => c.session), runDir);
  for (const { file, session, identity } of eligible) {
    if (!refused.has(session)) {
      result.kept++;
      continue;
    }
    if (result.dryRun) {
      result.pruned.push(file);
      continue;
    }
    try {
      opts.beforeUnlink?.(file);
      const now = lstatSync(file);
      if (!now.isSocket() || socketIdentity(now) !== identity) {
        // Rebound by a new host since the probe: not the dead socket any more.
        result.kept++;
        continue;
      }
      unlinkSync(file);
      result.pruned.push(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      result.failures.push({ file, code: (err as NodeJS.ErrnoException).code });
    }
  }
}

/**
 * Prune the event logs and per-session stats snapshots of ended sessions
 * (#599, #647), and the control sockets killed hosts left behind (#883).
 *
 * `PLUK_LOG_MAX_BYTES` bounds one session's log, but nothing bounds how many
 * ended sessions' logs stay in `<run-dir>/logs`, and since the per-session
 * twins landed nothing bounds `stats/watch-<session>.json` and
 * `stats/subscribe-<session>.json` either — two more files per monitored
 * session over the run dir's lifetime. This sweep removes
 * `logs/<session>.jsonl` and the per-session stats twins only when **both**
 * guards pass:
 *
 * - the session no longer exists, in tmux or behind a control socket (a live
 *   session's files are never touched, however old their mtime looks), and
 * - the file's mtime is at least `olderThanDays` days old, so a session that
 *   ended moments ago keeps its files for the full retention window.
 *
 * With tmux itself down every tmux session counts as ended, which is the state a
 * `pluk clean` scheduled from cron or a container entrypoint sees between
 * agent fleets; the mtime guard is what keeps such a run from touching
 * anything recent. A tmux server that is wedged rather than down
 * (`list-sessions` times out) is never read as an empty fleet: the error
 * propagates, the sweep removes nothing, and the caller fails loudly (#735).
 * Each entry is `lstat`ed (never followed), so a symlink
 * planted over a swept name is neither read through nor unlinked.
 *
 * Control sockets (`sessions/<session>.sock`) are swept last, under their
 * own guards: see {@link pruneDeadSockets}.
 *
 * Logs that are not `*.jsonl` and stats entries that are not per-session
 * twins are ignored; a file that vanishes mid-run (another sweep racing) is
 * not counted anywhere; a file that cannot be removed is reported in
 * `failures` instead of aborting the sweep.
 */
export function pruneEndedSessionLogs(opts: PruneOptions): PruneResult {
  const runDir = resolveRunDir(opts.runDir);
  const cutoff = Date.now() - opts.olderThanDays * MS_PER_DAY;

  const result: PruneResult = {
    runDir,
    olderThanDays: opts.olderThanDays,
    dryRun: opts.dryRun === true,
    pruned: [],
    kept: 0,
    failures: [],
  };

  // Logs first, then per-session stats snapshots, so `pruned` order is stable.
  const candidates = [
    ...logCandidates(join(runDir, 'logs'), result.failures),
    ...statsCandidates(join(runDir, 'stats'), result.failures),
  ];

  const names = [...new Set(candidates.map(c => c.session))];
  const alive = opts.aliveSessions ?? new Set([...liveTmuxSessions(), ...controlSessionsNotEnded(names, runDir)]);

  for (const { file, session } of candidates) {
    try {
      const info = lstatSync(file);
      if (!info.isFile()) {
        result.kept++;
        continue;
      }
      if (alive.has(session) || info.mtimeMs > cutoff) {
        result.kept++;
        continue;
      }
      if (result.dryRun) {
        result.pruned.push(file);
        continue;
      }
      opts.beforeUnlink?.(file);
      unlinkSync(file);
      result.pruned.push(file);
    } catch (err) {
      // A file that vanished between readdir and unlink is already gone;
      // anything else is reported rather than crashing the sweep.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      result.failures.push({ file, code: (err as NodeJS.ErrnoException).code });
    }
  }

  pruneDeadSockets(runDir, cutoff, opts, result);
  return result;
}
