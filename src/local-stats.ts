import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir, validateSessionName } from './run-dir.js';

/**
 * Commands that publish a local stats snapshot (#841). This module is the
 * single owner of the snapshot filename grammar
 * `<run-dir>/stats/<command>-<session>.json` (plus the shared
 * `<command>.json` fallback): every other module builds or parses those
 * names through {@link statsSnapshotName} and {@link parseStatsSnapshotName}
 * instead of re-encoding the grammar by hand.
 */
export const LOCAL_STATS_COMMANDS = ['watch', 'send', 'subscribe', 'classify'] as const;

/** A command that publishes a local stats snapshot. */
export type LocalStatsCommand = (typeof LOCAL_STATS_COMMANDS)[number];

/**
 * Commands whose session-attributed publishers write a per-session stats
 * twin (`stats/<command>-<session>.json`): `watch` and `subscribe` run for
 * one session, while `send` is run-dir-wide and `classify` is the
 * session-less pipe (it must never write `stats/watch.json`, #643). A new
 * command added here is pruned by `pluk clean` and parsed as a twin the
 * moment it goes through the same parser; a session'd command missing from
 * this list is the unbounded-growth regression of #599/#647 again.
 */
export const SESSION_STATS_COMMANDS = ['watch', 'subscribe'] as const;

/** A command whose session-attributed publishers write a per-session stats twin. */
export type SessionStatsCommand = (typeof SESSION_STATS_COMMANDS)[number];

/** A parsed stats snapshot filename stem: a command plus, on a twin, its session. */
export interface StatsSnapshotName {
  command: LocalStatsCommand;
  /** Present only on a per-session twin; never empty. */
  session?: string;
}

/**
 * The snapshot filename for `command`, shared (`<command>.json`) or
 * session-attributed (`<command>-<session>.json`). The single builder of
 * both shapes; writers and readers must not spell the name inline.
 */
export function statsSnapshotName(command: LocalStatsCommand, session?: string): string {
  return session === undefined ? `${command}.json` : `${command}-${session}.json`;
}

/**
 * Parse a `stats/` entry's stem (the filename minus `.json`) back into its
 * command and session, or null when the stem is not a name this grammar
 * owns (an unknown command, a twin of a command that has none, or an empty
 * session like `watch-`). The single parser of both shapes; scans of the
 * stats dir (`pluk clean`, `pluk sessions`) must not re-derive the
 * `<command>-` prefix by hand.
 */
export function parseStatsSnapshotName(stem: string): StatsSnapshotName | null {
  for (const command of LOCAL_STATS_COMMANDS) {
    if (stem === command) return { command };
  }
  for (const command of SESSION_STATS_COMMANDS) {
    if (!stem.startsWith(`${command}-`)) continue;
    const session = stem.slice(command.length + 1);
    return session.length === 0 ? null : { command, session };
  }
  return null;
}

/** Prefix of the private staging directory each publish creates inside `stats/`. */
export const STATS_STAGING_PREFIX = '.snapshot-';

/**
 * Age past which a `stats/.snapshot-*` staging directory is garbage from a
 * killed publisher (#872). A publish holds its staging directory for
 * milliseconds and removes it in a `finally`; only an uncatchable death
 * (SIGKILL, the OOM killer, power loss on a persistent run dir) mid-publish
 * leaves one behind. The bound is generous so a live publisher that is merely
 * slow is never reaped; one that is reaped anyway just fails that write, which
 * `writeLocalStats` already reports as `false` without breaking the stream.
 */
export const STATS_STAGING_STALE_MS = 60_000;

/**
 * Remove `stats/.snapshot-*` staging directories older than `staleMs` — the
 * same lazy steal-and-remove recovery `acquireStatsLock` gives a dead
 * holder's lock directory, so a killed publisher's leftover is reclaimed by
 * the next publish instead of accumulating for the life of the run dir (#872).
 * Entries are `lstat`ed, never followed: only a real directory carrying the
 * staging prefix is removed. Best effort: every failure is ignored, because an
 * unsafe or unwritable run dir must never break the event stream. Returns the
 * names removed.
 */
export function reapStaleStatsStaging(statsDir: string, staleMs = STATS_STAGING_STALE_MS, now = Date.now()): string[] {
  const reaped: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(statsDir);
  } catch {
    return reaped;
  }
  for (const name of entries) {
    if (!name.startsWith(STATS_STAGING_PREFIX)) continue;
    const path = join(statsDir, name);
    try {
      const info = lstatSync(path);
      if (!info.isDirectory() || now - info.mtimeMs <= staleMs) continue;
      rmSync(path, { recursive: true, force: true });
      reaped.push(name);
    } catch {
      // Vanished (a racing reaper or its own publisher) or unremovable: skip.
    }
  }
  return reaped;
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
 *
 * Before staging, stale staging directories a killed publisher left behind
 * are reaped ({@link reapStaleStatsStaging}, #872).
 */
export function writeLocalStats(
  command: LocalStatsCommand,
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
    reapStaleStatsStaging(dir);
    const stage = mkdtempSync(join(dir, STATS_STAGING_PREFIX));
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
  command: LocalStatsCommand,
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
