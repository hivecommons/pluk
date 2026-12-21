import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir } from './run-dir.js';

/**
 * Publish the latest process snapshot, never a cross-process aggregate.
 * Fixed filenames and counter keys keep the local scrape surface bounded.
 * Rename a private staging file so readers see complete JSON, and an existing
 * destination symlink is replaced rather than followed or truncated.
 */
export function writeLocalStats(
  command: 'watch' | 'send' | 'subscribe',
  counters: object,
  runDir?: string,
): void {
  let staging: string | undefined;
  try {
    const root = resolveRunDir(runDir);
    ensurePrivateDirectory(root);
    const dir = join(root, 'stats');
    ensurePrivateDirectory(dir);
    staging = mkdtempSync(join(dir, '.snapshot-'));
    const file = join(staging, 'snapshot.json');
    ensurePrivateLogFile(file);
    writeFileSync(file, JSON.stringify({
      pluk_stats: 1,
      command,
      pid: process.pid,
      updated_at: new Date().toISOString(),
      ...counters,
    }) + '\n');
    renameSync(file, join(dir, `${command}.json`));
  } catch {
    // A read-only or unsafe run dir must never break the event stream or send.
  } finally {
    if (staging) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup, including when the run dir disappears mid-write.
      }
    }
  }
}

/**
 * Cadence at which `pluk watch` republishes stats/watch.json (its rotation
 * check tick in cli.ts reuses this constant, so the two cannot drift).
 */
export const LOCAL_STATS_INTERVAL_MS = 30_000;

/**
 * Epoch ms of the `updated_at` in `<run-dir>/stats/<command>.json`, or null
 * when the file is missing, unreadable, or carries no parseable timestamp.
 */
export function readLocalStatsUpdatedAt(command: 'watch' | 'send', runDir?: string): number | null {
  try {
    const raw = readFileSync(join(resolveRunDir(runDir), 'stats', `${command}.json`), 'utf-8');
    const parsed = JSON.parse(raw) as { updated_at?: unknown };
    const ms = typeof parsed.updated_at === 'string' ? Date.parse(parsed.updated_at) : NaN;
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}
