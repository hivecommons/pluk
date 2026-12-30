import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir, validateSessionName } from './run-dir.js';

/**
 * A command that publishes a snapshot in `<run-dir>/stats/` through
 * {@link writeLocalStats}. This type is the writer's side of the snapshot
 * filename grammar; the reader side lives in {@link statsSnapshotName} and
 * {@link parseStatsSnapshotName} below, so a new command cannot be written
 * without the shared name and parser following it.
 */
export type StatsCommand = 'watch' | 'send' | 'subscribe' | 'classify';

/**
 * The commands whose publishers are session-attributed and write a
 * per-session twin `stats/<command>-<session>.json` next to the shared
 * `stats/<command>.json` (#575, #638). `send` totals are run-dir-wide and
 * `classify` is the session-less watch pipe, so neither has a twin.
 *
 * This list is the single owner of "which commands have per-session twins":
 * `parseStatsSnapshotName` accepts exactly these stems, and the retention
 * sweep (`pluk clean`) and `pluk sessions` twin discovery both parse through
 * it — a command that starts publishing a twin must be added here (and to
 * {@link StatsCommand}) or its twins are neither pruned nor discovered, the
 * drift issue #841 filed this grammar's single ownership for.
 */
export const SESSION_STATS_COMMANDS = ['watch', 'subscribe'] as const satisfies readonly StatsCommand[];

/** A command whose publishers write a per-session stats twin. */
export type SessionStatsCommand = (typeof SESSION_STATS_COMMANDS)[number];

/** A per-session stats twin, as parsed from a `stats/` entry by {@link parseStatsSnapshotName}. */
export interface ParsedStatsSnapshotName {
  command: SessionStatsCommand;
  session: string;
}

/**
 * Filename of a stats snapshot in `<run-dir>/stats/`: the shared
 * `<command>.json`, or the session-attributed twin `<command>-<session>.json`
 * when `session` is given. Every site that reads or writes a snapshot builds
 * its name here — `writeLocalStats` and `readLocalStatsUpdatedAt` in this
 * module, the subscribe stall monitor's publisher check, `send`'s prior
 * totals — so the grammar has one owner (#841) and a naming change cannot
 * compile clean while a reader keeps the old name.
 */
export function statsSnapshotName(command: StatsCommand, session?: string): string {
  return session === undefined ? `${command}.json` : `${command}-${session}.json`;
}

/**
 * Parse a `stats/` directory entry back into its twin, the inverse of
 * {@link statsSnapshotName}: `watch-agent1.json` is the `watch` twin of
 * session `agent1`. Returns null for the shared `<command>.json` stems
 * (they name no session), for commands without per-session twins (`send`,
 * `classify`), and for anything else in `stats/`.
 *
 * Session names may contain dashes (`validateSessionName` allows them), so
 * only the leading `<command>-` prefix is taken as the command: the first
 * entry of {@link SESSION_STATS_COMMANDS} whose prefix matches wins, so
 * `watch-subscribe-x.json` is the watch twin of session `subscribe-x`, never
 * the subscribe twin of `watch-x`. That makes the list's order part of the
 * grammar; keep it stable.
 */
export function parseStatsSnapshotName(name: string): ParsedStatsSnapshotName | null {
  if (!name.endsWith('.json')) return null;
  const stem = name.slice(0, -'.json'.length);
  for (const command of SESSION_STATS_COMMANDS) {
    if (!stem.startsWith(`${command}-`)) continue;
    return { command, session: stem.slice(command.length + 1) };
  }
  return null;
}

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
  command: StatsCommand,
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
    publish(statsSnapshotName(command), {});
    if (session !== undefined) publish(statsSnapshotName(command, session), { session });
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
  command: StatsCommand,
  runDir?: string,
  session?: string,
): number | null {
  try {
    // The session is a snapshot filename segment; reject anything that could
    // traverse out of the private run dir, as writeLocalStats does.
    if (session !== undefined) validateSessionName(session);
    const name = statsSnapshotName(command, session);
    const raw = readFileSync(join(resolveRunDir(runDir), 'stats', name), 'utf-8');
    const parsed = JSON.parse(raw) as { updated_at?: unknown };
    const ms = typeof parsed.updated_at === 'string' ? Date.parse(parsed.updated_at) : NaN;
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}
