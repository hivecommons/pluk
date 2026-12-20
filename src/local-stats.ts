import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir } from './run-dir.js';

/**
 * Publish the latest process snapshot, never a cross-process aggregate.
 * Fixed filenames and counter keys keep the local scrape surface bounded.
 * Rename a private staging file so readers see complete JSON, and an existing
 * destination symlink is replaced rather than followed or truncated.
 */
export function writeLocalStats(
  command: 'watch' | 'send',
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
 * Read one non-negative integer counter from a previously published snapshot.
 * Anything missing, unsafe (symlink, non-file) or malformed reads as 0 so a
 * damaged snapshot restarts the total instead of breaking the caller.
 */
export function readLocalStatCounter(command: 'watch' | 'send', key: string, runDir?: string): number {
  try {
    const file = join(resolveRunDir(runDir), 'stats', `${command}.json`);
    if (!lstatSync(file).isFile()) return 0;
    const value = (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}
