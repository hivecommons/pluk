import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, resolveRunDir } from './run-dir.js';

/**
 * A cross-process mutual-exclusion lock for read-modify-write cycles over the
 * `stats/` snapshots, claimed with an atomic `mkdir` (the lock is a directory
 * named `.<command>-lock` inside `stats/`, so it never adds a scrapeable file).
 *
 * The lock is best effort, like the snapshots it guards: acquisition never
 * throws and never blocks longer than `timeoutMs`. A holder that crashed
 * mid-update leaves the lock behind; a waiter steals it once it is older than
 * `staleMs`, and a waiter that cannot acquire or even see the lock within
 * `timeoutMs` proceeds without it rather than hanging the command. A stolen
 * lock is simply removed — the counters are advisory health signals, not
 * transactional state, so a rare overlapping write after a steal is the same
 * lower bound the unlocked code already allowed.
 */
export interface StatsLockOptions {
  /** A lock older than this is considered abandoned and is stolen. */
  staleMs?: number;
  /** Total time to wait before giving up and proceeding without the lock. */
  timeoutMs?: number;
  /** Delay between acquisition attempts. */
  retryDelayMs?: number;
  /** Test seam: replaces the synchronous wait between retries. */
  sleep?: (ms: number) => void;
}

export interface StatsLockHandle {
  /** False when the lock could not be claimed; `release` is then a no-op. */
  readonly held: boolean;
  release(): void;
}

/** Default {@link StatsLockOptions.staleMs}: a holder survives this only if the process died. */
export const STATS_LOCK_STALE_MS = 2000;
/** Default {@link StatsLockOptions.timeoutMs}: the bound a crashed or stuck holder can delay a caller. */
export const STATS_LOCK_TIMEOUT_MS = 4000;
const RETRY_DELAY_MS = 10;

function sleepSync(ms: number): void {
  // Atomics.wait is the only synchronous sleep Node offers; allowed on the
  // main thread here (unlike browsers).
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireStatsLock(command: string, runDir?: string, opts: StatsLockOptions = {}): StatsLockHandle {
  const staleMs = opts.staleMs ?? STATS_LOCK_STALE_MS;
  const timeoutMs = opts.timeoutMs ?? STATS_LOCK_TIMEOUT_MS;
  const retryDelayMs = Math.max(0, opts.retryDelayMs ?? RETRY_DELAY_MS);
  const sleep = opts.sleep ?? sleepSync;
  try {
    const dir = join(resolveRunDir(runDir), 'stats');
    ensurePrivateDirectory(dir);
    const lockPath = join(dir, `.${command}-lock`);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        mkdirSync(lockPath);
        return {
          held: true,
          release: () => {
            try {
              rmSync(lockPath, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup, including when the run dir disappears mid-update.
            }
          },
        };
      } catch {
        if (!existsSync(lockPath)) {
          // The claim failed and left nothing behind (unwritable directory, or
          // a dangling symlink where the lock would be): nothing to wait for.
          return { held: false, release: () => {} };
        }
      }
      sleep(retryDelayMs);
      let mtimeMs: number;
      try {
        mtimeMs = statSync(lockPath).mtimeMs;
      } catch {
        // The holder released between the failed claim and the stat: re-claim.
        continue;
      }
      if (Date.now() - mtimeMs > staleMs) {
        try {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        } catch {
          // An unremovable stale lock falls through to the deadline below.
        }
      }
      if (Date.now() >= deadline) return { held: false, release: () => {} };
    }
  } catch {
    // An unsafe or unwritable run dir must never break the event stream or send.
    return { held: false, release: () => {} };
  }
}
