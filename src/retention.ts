import { readdirSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { controlSessionsNotEnded } from './control.js';
import { resolveRunDir } from './run-dir.js';
import { tmuxListSessionNames } from './tmux.js';

const MS_PER_DAY = 86_400_000;

/** Commands whose session-attributed publishers write a per-session stats twin. */
const SESSION_STATS_COMMANDS = ['watch', 'subscribe'] as const;

/** A file that retention could not remove; `code` is the errno code when one was reported. */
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
  /** Files that could not be removed. */
  failures: PruneFailure[];
}

export interface PruneOptions {
  runDir?: string;
  /** Remove the file of an ended session whose mtime is at least this many days old. */
  olderThanDays: number;
  /** Report what a real run would remove, without removing anything. */
  dryRun?: boolean;
  /** Sessions considered alive; defaults to asking tmux and the run dir's control sockets. */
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
    // A wedged tmux server answers `list-sessions` with ETIMEDOUT after
    // TMUX_QUERY_TIMEOUT_MS. Reading that as "no session is alive" would
    // count every live session as ended, so — exactly as `tmuxHasSession`
    // rethrows for the same reason — the timeout propagates and the sweep
    // never runs. tmux not running or not installed still means no session
    // is alive, which cron and entrypoint runs rely on (#735).
    if ((err as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw err;
    return new Set();
  }
}

/** A file the sweep may remove, with the session it is attributed to. */
interface PruneCandidate {
  file: string;
  session: string;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    // No such directory (or unreadable): nothing to prune in it.
    return [];
  }
}

/** `logs/<session>.jsonl`: one candidate per session event log. */
function logCandidates(logsDir: string): PruneCandidate[] {
  const candidates: PruneCandidate[] = [];
  for (const file of readdirSafe(logsDir)) {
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
 * are ignored, as is anything else in `stats/`. Session names may contain
 * dashes (`validateSessionName` allows them), so only the leading
 * `<command>-` prefix is stripped: `watch-subscribe-x.json` is the watch
 * twin of session `subscribe-x`.
 */
function statsCandidates(statsDir: string): PruneCandidate[] {
  const candidates: PruneCandidate[] = [];
  for (const file of readdirSafe(statsDir)) {
    if (!file.endsWith('.json')) continue;
    const stem = file.slice(0, -'.json'.length);
    const command = SESSION_STATS_COMMANDS.find(c => stem.startsWith(`${c}-`));
    if (command === undefined) continue;
    const session = stem.slice(command.length + 1);
    // A real session is never empty (validateSessionName rejects ""), so an
    // entry like `watch-.json` names no session; leave it alone.
    if (session.length === 0) continue;
    candidates.push({ file: join(statsDir, file), session });
  }
  return candidates;
}

/**
 * Prune the event logs and per-session stats snapshots of ended sessions
 * (#599, #647).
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
    ...logCandidates(join(runDir, 'logs')),
    ...statsCandidates(join(runDir, 'stats')),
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

  return result;
}
