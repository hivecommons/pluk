import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir, validateSessionName } from './run-dir.js';

/**
 * Publish the latest process snapshot, never a cross-process aggregate.
 * Fixed filenames and counter keys keep the local scrape surface bounded.
 * Rename a private staging file so readers see complete JSON, and an existing
 * destination symlink is replaced rather than followed or truncated.
 *
 * A session-attributed watcher or subscriber also publishes
 * `stats/<command>-<session>.json` with the same counters plus a dedicated
 * `session` field. The shared `<command>.json` is replaced by every watcher
 * or subscriber in the run dir, so its freshness only proves that *some* one
 * is alive; the per-session file is what lets `subscribe --stall-after`
 * verify the publisher for one session (#575) and lets an operator check one
 * subscriber without a live sibling masking it (#638). The `session` field is
 * an attribution key, not a counter label, and
 * the session name is already a path segment of `logs/<session>.jsonl` in the
 * same private run dir, so it adds no new exposure.
 *
 * `classify` is the session-less watch pipe (`pluk-classify`): it has no
 * session and no log file, so it publishes only the shared
 * `stats/classify.json`. It must never publish `stats/watch.json`: that file
 * is the freshness fallback for session'd watchers, and a session-less writer
 * would keep it fresh while a real watcher is dead (#643).
 */
export function writeLocalStats(
  command: 'watch' | 'send' | 'subscribe' | 'classify',
  counters: object,
  runDir?: string,
  session?: string,
): boolean {
  // The session becomes a snapshot filename segment; reject anything that
  // could traverse out of the private run dir before touching the filesystem.
  if (session !== undefined) validateSessionName(session);
  let staging: string | undefined;
  try {
    const root = resolveRunDir(runDir);
    ensurePrivateDirectory(root);
    const dir = join(root, 'stats');
    ensurePrivateDirectory(dir);
    const stage = mkdtempSync(join(dir, '.snapshot-'));
    staging = stage;
    const publish = (name: string, attribution: object): void => {
      const file = join(stage, 'snapshot.json');
      ensurePrivateLogFile(file);
      writeFileSync(file, JSON.stringify({
        pluk_stats: 1,
        command,
        pid: process.pid,
        updated_at: new Date().toISOString(),
        ...attribution,
        ...counters,
      }) + '\n');
      renameSync(file, join(dir, name));
    };
    publish(`${command}.json`, {});
    if (session !== undefined) publish(`${command}-${session}.json`, { session });
    return true;
  } catch {
    // A read-only or unsafe run dir must never break the event stream or send.
    return false;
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
 * Epoch ms of the `updated_at` in `<run-dir>/stats/<command>.json`, or in the
 * session-attributed `<command>-<session>.json` when `session` is given, or
 * null when the file is missing, unreadable, or carries no parseable timestamp.
 * The per-session snapshot is the only one a sibling watcher or subscriber
 * sharing the run dir cannot rewrite (#575, #630, #634, #638).
 *
 * `classify` reads the session-less classify pipe's shared snapshot the same
 * way (#793): the pipe has no session and no per-session twin, so the
 * freshness objective for stats/classify.json is checkable through this same
 * reader — with the standing bound that concurrent classify pipes sharing a
 * run dir replace the file, so its freshness only proves some pipe is alive.
 */
export function readLocalStatsUpdatedAt(
  command: 'watch' | 'send' | 'subscribe' | 'classify',
  runDir?: string,
  session?: string,
): number | null {
  try {
    // The session is a snapshot filename segment; reject anything that could
    // traverse out of the private run dir, as writeLocalStats does.
    if (session !== undefined) validateSessionName(session);
    const name = session === undefined ? `${command}.json` : `${command}-${session}.json`;
    const raw = readFileSync(join(resolveRunDir(runDir), 'stats', name), 'utf-8');
    const parsed = JSON.parse(raw) as { updated_at?: unknown };
    const ms = typeof parsed.updated_at === 'string' ? Date.parse(parsed.updated_at) : NaN;
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}
