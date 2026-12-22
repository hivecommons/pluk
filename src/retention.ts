import { readdirSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { controlSessionsNotEnded } from './control.js';
import { resolveRunDir } from './run-dir.js';
import { tmuxListSessionNames } from './tmux.js';

const MS_PER_DAY = 86_400_000;

/** A log that retention could not remove; `code` is the errno code when one was reported. */
export interface PruneFailure {
  file: string;
  code?: string;
}

export interface PruneResult {
  runDir: string;
  olderThanDays: number;
  dryRun: boolean;
  /** Log files removed (on a dry run: the ones a real run would remove). */
  pruned: string[];
  /** Log files inspected and deliberately left in place. */
  kept: number;
  /** Log files that could not be removed. */
  failures: PruneFailure[];
}

export interface PruneOptions {
  runDir?: string;
  /** Remove the log of an ended session whose mtime is at least this many days old. */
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
  } catch {
    // tmux not running or not installed: no session is alive.
    return new Set();
  }
}

/**
 * Prune the event logs of ended sessions (#599).
 *
 * `PLUK_LOG_MAX_BYTES` bounds one session's log, but nothing bounds how many
 * ended sessions' logs stay in `<run-dir>/logs`. This sweep removes
 * `logs/<session>.jsonl` only when **both** guards pass:
 *
 * - the session no longer exists, in tmux or behind a control socket (a live
 *   session's log is never touched, however old its mtime looks), and
 * - the log's mtime is at least `olderThanDays` days old, so a session that
 *   ended moments ago keeps its log for the full retention window.
 *
 * With tmux itself down every tmux session counts as ended, which is the state a
 * `pluk clean` scheduled from cron or a container entrypoint sees between
 * agent fleets; the mtime guard is what keeps such a run from touching
 * anything recent. Each entry is `lstat`ed (never followed), so a symlink
 * planted over a log name is neither read through nor unlinked.
 *
 * Files that are not `*.jsonl` are ignored; a log that vanishes mid-run
 * (another sweep racing) is not counted anywhere; a log that cannot be
 * removed is reported in `failures` instead of aborting the sweep.
 */
export function pruneEndedSessionLogs(opts: PruneOptions): PruneResult {
  const runDir = resolveRunDir(opts.runDir);
  const logsDir = join(runDir, 'logs');
  const cutoff = Date.now() - opts.olderThanDays * MS_PER_DAY;

  const result: PruneResult = {
    runDir,
    olderThanDays: opts.olderThanDays,
    dryRun: opts.dryRun === true,
    pruned: [],
    kept: 0,
    failures: [],
  };

  let files: string[];
  try {
    files = readdirSync(logsDir);
  } catch {
    // No logs dir (or unreadable): nothing to prune.
    return result;
  }

  files = files.filter(file => file.endsWith('.jsonl'));
  const names = files.map(file => file.slice(0, -'.jsonl'.length));
  const alive = opts.aliveSessions ?? new Set([...liveTmuxSessions(), ...controlSessionsNotEnded(names, runDir)]);

  for (const file of files) {
    const logFile = join(logsDir, file);
    const session = file.slice(0, -'.jsonl'.length);
    try {
      const info = lstatSync(logFile);
      if (!info.isFile()) {
        result.kept++;
        continue;
      }
      if (alive.has(session) || info.mtimeMs > cutoff) {
        result.kept++;
        continue;
      }
      if (result.dryRun) {
        result.pruned.push(logFile);
        continue;
      }
      opts.beforeUnlink?.(logFile);
      unlinkSync(logFile);
      result.pruned.push(logFile);
    } catch (err) {
      // A log that vanished between readdir and unlink is already gone;
      // anything else is reported rather than crashing the sweep.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      result.failures.push({ file: logFile, code: (err as NodeJS.ErrnoException).code });
    }
  }

  return result;
}
