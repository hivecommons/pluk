import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ControlRequest } from './control-protocol.js';
import { log } from './diagnostics.js';
import { statsSnapshotName, writeLocalStats } from './local-stats.js';
import { controlCall, controlHasSession } from './control.js';
import { resolveRunDir } from './run-dir.js';
import { acquireStatsLock } from './stats-lock.js';
import { exactTarget, tmuxSendKeys } from './tmux.js';

export interface SendOptions {
  session: string;
  text: string;
  enter?: boolean;
  literal?: boolean;
  /** Run dir holding the session's control socket and `stats/send.json`; resolved as `--run-dir` > `PLUK_RUN_DIR` > default. */
  runDir?: string;
}

/**
 * Build the tmux argv list(s) for a send. Exported for unit testing.
 *
 * Text is sent literally (`-l`) whenever `literal` or `enter` is set —
 * matching the previous behaviour, where only the bare no-flag form kept
 * tmux key-name lookup (so `pluk send s C-c` still sends the key). The
 * Enter keypress is always a separate non-literal send-keys call so it is
 * interpreted as the key, never typed as the word "Enter".
 */
export function buildSendCommands(opts: SendOptions): string[][] {
  const { session, text, enter = false, literal = false } = opts;
  const args = ['send-keys'];
  if (literal || enter) args.push('-l');
  // `--` ends option parsing so text starting with '-' is never read as a flag.
  // tmux's argv parser treats an argument ending in ';' as a command separator
  // and strips it (dropping the argument if it becomes empty); only a trailing
  // '\;' survives as a literal ';'. -l and `--` do not disable this.
  const safeText = text.endsWith(';') ? text.slice(0, -1) + '\\;' : text;
  args.push('-t', exactTarget(session), '--', safeText);

  const commands = [args];
  if (enter) {
    commands.push(['send-keys', '-t', exactTarget(session), 'Enter']);
  }
  return commands;
}

let tmuxSendFailures = 0;

/**
 * Failed writes of `stats/send.json` in this process. A one-shot `pluk send`
 * cannot count the failure in the snapshot it just failed to write, so the
 * failure is also announced on stderr (#628); the next successful write in
 * the same process (attach's launch keys, the Enter keypress of `--enter`)
 * carries the count, like `tmuxSendFailures` does.
 */
let statsWriteFailures = 0;

/**
 * Send totals updates that ran without the stats lock in this process, because
 * `acquireStatsLock` gave up (bounded wait elapsed, nothing to wait for, or the
 * stats dir could not be probed). The update still runs — the counters are
 * advisory — but it is unserialized, exactly the #613 interleaving, so the
 * give-up is counted here and announced on stderr like a stats-write failure
 * (#628): a snapshot written without mutual exclusion reads identically to a
 * correct one, and the next successful write in the same process carries the
 * count.
 */
let lockGiveups = 0;

interface PriorTotals {
  sendAttemptsTotal: number;
  sendFailuresTotal: number;
  /**
   * True when a snapshot exists but could not be read or parsed. Starting from
   * 0 is then a reset, not a continuation, and the next snapshot says so with
   * `sendTotalsReset` — otherwise a transient read failure silently zeroes the
   * history and the transport-health objective reads green.
   */
  unreadable: boolean;
}

/** Cumulative totals already persisted in this run dir's `stats/send.json`; 0 when absent (clean start) or unreadable (reset). */
function priorTotals(runDir?: string): PriorTotals {
  let raw: string;
  try {
    raw = readFileSync(join(resolveRunDir(runDir), 'stats', statsSnapshotName('send')), 'utf8');
  } catch (err) {
    // A missing snapshot is a clean start, not a reset of existing history.
    return { sendAttemptsTotal: 0, sendFailuresTotal: 0, unreadable: (err as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
  try {
    const snap = JSON.parse(raw) as Record<string, unknown>;
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
    const attempts = num(snap?.sendAttemptsTotal);
    const failures = num(snap?.sendFailuresTotal);
    if (attempts === undefined || failures === undefined) throw new Error('not a send snapshot');
    return { sendAttemptsTotal: attempts, sendFailuresTotal: failures, unreadable: false };
  } catch {
    return { sendAttemptsTotal: 0, sendFailuresTotal: 0, unreadable: true };
  }
}

/**
 * Runs one tmux call and, for `send-keys`, counts a failure and publishes the
 * `send` stats snapshot. Both pluk send and attach's launch keys use this
 * process-local counter, so the transport seam in tmux.ts stays a pure wrapper.
 *
 * The cumulative totals are a cross-process read-modify-write, so the update
 * runs under a short-lived stats lock: two overlapping senders (a rationguard
 * rebuttal racing a manual `pluk send`, or attach typing its launch keys) both
 * read the same prior totals and the last rename wins — silently dropping the
 * other's attempt and, when it failed, its failure. The lock is held only
 * around the totals update, never around the tmux call, and gives way rather
 * than hanging (see stats-lock.ts). A give-up is not silent: the update that
 * ran unserialized is marked with `lockGiveups` and a stderr warning, so the
 * totals are a visible lower bound rather than a green-looking one.
 */
export function runWithSendStats(
  args: string[],
  run: (args: string[]) => void,
  runDir?: string,
  /** Test seam: invoked after the prior totals are read, before the snapshot is written (while the lock is held). */
  onPriorRead?: () => void,
): void {
  let failed = false;
  try {
    run(args);
  } catch (err) {
    failed = true;
    if (args[0] === 'send-keys') tmuxSendFailures++;
    throw err;
  } finally {
    if (args[0] === 'send-keys') {
      const lock = acquireStatsLock('send', runDir);
      if (!lock.held) {
        // The update below runs unserialized (the #613 interleaving), but it
        // is still written — and now visibly marked as a lower bound, the same
        // bounded, local-only way a failed write is (#628).
        lockGiveups++;
        log('warn', 'could not acquire the stats lock; this totals update ran unserialized, so send totals may be a lower bound');
      }
      try {
        // The latest-invocation counter resets with each process; the totals
        // carry over via the previous snapshot so a period's failures stay countable.
        const prior = priorTotals(runDir);
        onPriorRead?.();
        const written = writeLocalStats('send', {
          tmuxSendFailures,
          sendAttemptsTotal: prior.sendAttemptsTotal + 1,
          sendFailuresTotal: prior.sendFailuresTotal + (failed ? 1 : 0),
          statsWriteFailures,
          lockGiveups,
          ...(prior.unreadable ? { sendTotalsReset: true } : {}),
        }, runDir);
        if (!written) {
          // The send's own status is unaffected (the snapshot is best-effort),
          // but a supervisor capturing this process's stderr must be able to
          // tell a stale snapshot from transport health (#628).
          statsWriteFailures++;
          log('warn', 'could not write stats/send.json; the send snapshot is stale (check the run dir is writable)');
        }
      } finally {
        lock.release();
      }
    }
  }
}

/** The same send as {@link buildSendCommands}, for a session behind a control socket. */
export function sendControl(opts: SendOptions): void {
  const { session, text, enter = false, literal = false, runDir } = opts;
  const requests: ControlRequest[] = [literal || enter ? { op: 'type', text } : { op: 'keys', keys: [text] }];
  if (enter) requests.push({ op: 'keys', keys: ['Enter'] });
  for (const request of requests) {
    runWithSendStats(['send-keys'], () => { controlCall(session, request, runDir); }, runDir);
  }
}

export function send(opts: SendOptions): void {
  if (controlHasSession(opts.session, opts.runDir)) {
    sendControl(opts);
    return;
  }
  // execFileSync passes argv directly — no shell, so no escaping and no
  // corruption of characters like `!`, `$`, backslash, or quotes, and a
  // session name with spaces or metacharacters cannot break the command.
  for (const args of buildSendCommands(opts)) {
    runWithSendStats(args, tmuxSendKeys, opts.runDir);
  }
}
