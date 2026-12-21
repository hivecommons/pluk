import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEvent, type PlukEvent } from './event.js';
import { resolveRunDir } from './run-dir.js';
import { tmuxListSessionNames, tmuxPanePipeActive } from './tmux.js';
import { LOCAL_STATS_INTERVAL_MS, readLocalStatsUpdatedAt } from './local-stats.js';
import { sanitizeField } from './ansi.js';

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
  /** Whether a pipe-pane is open on the session (false when tmux is not alive or cannot answer). */
  panePiped: boolean;
  /**
   * ok: pipe open and stats/watch.json fresh; no-pipe: tmux alive without a pipe;
   * stale: pipe open but stats/watch.json missing or older than 2x the 30s cadence;
   * dead: no tmux session.
   */
  monitoring: 'ok' | 'no-pipe' | 'stale' | 'dead';
}

function isPanePiped(session: string): boolean {
  try {
    return tmuxPanePipeActive(session);
  } catch {
    return false;
  }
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
  const watchUpdatedAt = readLocalStatsUpdatedAt('watch', runDir);
  const watchFresh = watchUpdatedAt !== null && Date.now() - watchUpdatedAt <= 2 * LOCAL_STATS_INTERVAL_MS;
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

    const tmuxAlive = tmuxSessions.has(session);
    const panePiped = tmuxAlive && isPanePiped(session);

    results.push({
      session,
      cli,
      state,
      lastActivity: lastTs,
      lastActivityAgo: lastTs ? formatAgo(lastTs) : 'unknown',
      eventCount: countEvents(filePath),
      logFile: filePath,
      tmuxAlive,
      panePiped,
      monitoring: !tmuxAlive ? 'dead' : !panePiped ? 'no-pipe' : watchFresh ? 'ok' : 'stale',
    });
  }

  results.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return results;
}
