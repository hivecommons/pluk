import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEvent, type PlukEvent } from './event.js';
import { resolveRunDir } from './run-dir.js';
import { tmuxListSessionNames } from './tmux.js';
import { sanitizeField } from './ansi.js';
import { pgrepUserScope, rationguardWatcherPattern } from './attach.js';

// Re-exported for existing consumers; the sanitizer now lives in ansi.ts so
// every module that prints untrusted log-derived text shares one definition.
export { sanitizeField } from './ansi.js';

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86400;

export interface SessionInfo {
  session: string;
  cli: string;
  state: string;
  lastActivity: string;
  lastActivityAgo: string;
  eventCount: number;
  logFile: string;
  tmuxAlive: boolean;
  /**
   * Running rationguard watcher processes for this session, owned by the
   * invoking user (the pattern `pluk attach --rationguard` reaps with).
   * A `--rationguard` session should have exactly 1; null when pgrep could
   * not be run.
   */
  rationguardWatchers: number | null;
}

const PGREP_TIMEOUT_MS = 2000;

/** Runs pgrep with the given arguments and returns its stdout; throws on a non-zero exit. */
export type PgrepRunner = (args: string[]) => string;

const runPgrep: PgrepRunner = args =>
  execFileSync('pgrep', args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: PGREP_TIMEOUT_MS,
  });

/**
 * Count this user's rationguard watchers for `session`, matching both the
 * default `rationguard` command and a `PLUK_RATIONGUARD_BIN` override, as
 * attach does when it reaps stale watchers. pgrep exits 1 for "no match";
 * any other failure (pgrep missing, timeout) returns null so an unknown
 * state is never reported as 0.
 */
export function countRationguardWatchers(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  pgrep: PgrepRunner = runPgrep,
): number | null {
  const override = (env['PLUK_RATIONGUARD_BIN'] ?? '').trim();
  const patterns = new Set([rationguardWatcherPattern(session)]);
  if (override) patterns.add(rationguardWatcherPattern(session, override));
  const pids = new Set<string>();
  for (const pattern of patterns) {
    let output: string;
    try {
      output = pgrep([...pgrepUserScope(), '-f', pattern]);
    } catch (err) {
      if ((err as { status?: unknown }).status === 1) continue;
      return null;
    }
    for (const pid of output.split('\n')) {
      if (pid.trim()) pids.add(pid.trim());
    }
  }
  return pids.size;
}

function readLastEvents(filePath: string, maxEvents: number): PlukEvent[] {
  const events: PlukEvent[] = [];
  try {
    const content = readFileSync(filePath, 'utf-8');
    const lines = content.split('\n').filter(l => l.trim());
    let sawRaw = false;
    let sawState = false;
    let sawCli = false;

    // raw_output lines (attach --include-raw) carry no state or cli, so they must not
    // push state_change events out of the window; only the newest one is kept for lastActivity.
    // The scan continues past maxEvents until a state_change and a cli marker are found, so a
    // flood of tool events cannot hide them. Past the window only those two markers are kept:
    // collecting everything made the scan quadratic over a rotation-sized log with no
    // state_change (seconds per session instead of milliseconds).
    for (let i = lines.length - 1; i >= 0 && (events.length < maxEvents || !sawState || !sawCli); i--) {
      const event = parseEvent(lines[i]);
      if (!event) continue;
      if (event.type === 'raw_output') {
        if (sawRaw) continue;
        sawRaw = true;
      }
      const isState = event.type === 'state_change';
      const hasCli = Boolean(event.data['cli'] && event.data['cli'] !== 'unknown');
      if (events.length >= maxEvents && !(isState && !sawState) && !(hasCli && !sawCli)) continue;
      if (isState) sawState = true;
      if (hasCli) sawCli = true;
      events.push(event);
    }
  } catch {
    // file unreadable
  }
  // Scanned newest-first; callers expect chronological order.
  return events.reverse();
}

function formatAgo(isoTimestamp: string): string {
  const diff = Math.floor((Date.now() - new Date(isoTimestamp).getTime()) / 1000);
  if (diff < 0) return 'just now';
  if (diff < SECONDS_PER_MINUTE) return `${diff}s ago`;
  if (diff < SECONDS_PER_HOUR) return `${Math.floor(diff / SECONDS_PER_MINUTE)}m ago`;
  if (diff < SECONDS_PER_DAY) return `${Math.floor(diff / SECONDS_PER_HOUR)}h ago`;
  return `${Math.floor(diff / SECONDS_PER_DAY)}d ago`;
}

function getTmuxSessions(): Set<string> {
  const sessions = new Set<string>();
  try {
    for (const name of tmuxListSessionNames()) {
      sessions.add(name);
    }
  } catch {
    // tmux not running or not installed
  }
  return sessions;
}

function countEvents(filePath: string): number {
  try {
    const content = readFileSync(filePath, 'utf-8');
    return content.split('\n').filter(l => l.trim() && parseEvent(l) !== null).length;
  } catch {
    return 0;
  }
}

export function discoverSessions(runDir?: string): SessionInfo[] {
  const dir = resolveRunDir(runDir);
  const logsDir = join(dir, 'logs');

  let files: string[];
  try {
    files = readdirSync(logsDir).filter(f => f.endsWith('.jsonl'));
  } catch {
    return [];
  }

  const tmuxSessions = getTmuxSessions();
  const results: SessionInfo[] = [];
  const MAX_TAIL_EVENTS = 50;

  for (const file of files) {
    const session = sanitizeField(file.replace('.jsonl', ''));
    const filePath = join(logsDir, file);
    const events = readLastEvents(filePath, MAX_TAIL_EVENTS);

    if (events.length === 0) continue;

    let cli = 'unknown';
    let state = 'unknown';
    let lastTs = '';

    for (const e of events) {
      // An unparseable ts would render as "NaNd ago" and outrank valid ones.
      if (!Number.isNaN(Date.parse(e.ts)) && e.ts > lastTs) lastTs = e.ts;

      if (e.data['cli'] && e.data['cli'] !== 'unknown') {
        cli = sanitizeField(e.data['cli']);
      }

      if (e.type === 'state_change') {
        state = sanitizeField(e.data['to'] ?? 'unknown');
      }
    }

    results.push({
      session,
      cli,
      state,
      lastActivity: lastTs,
      lastActivityAgo: lastTs ? formatAgo(lastTs) : 'unknown',
      eventCount: countEvents(filePath),
      logFile: filePath,
      tmuxAlive: tmuxSessions.has(session),
      rationguardWatchers: countRationguardWatchers(session),
    });
  }

  results.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return results;
}
