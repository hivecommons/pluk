import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEvent, type PlukEvent } from './event.js';
import { controlSessions } from './control.js';
import type { ControlReply } from './control-protocol.js';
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
  /** Whether the session is running, on tmux or behind a control socket (the name predates the latter). */
  tmuxAlive: boolean;
  /** What hosts the running session: `tmux`, or the backend its control socket reports (`libghostty`). Absent when it is not running. */
  backend?: string;
  /** Whether a pipe-pane is open on the session (false when tmux is not alive or cannot answer). */
  panePiped: boolean;
  /**
   * ok: pipe open and the session's own stats/watch-<session>.json fresh
   * (falling back to the shared stats/watch.json when no per-session snapshot
   * exists, for watchers too old to write one); no-pipe: tmux alive without a
   * pipe; stale: pipe open but the snapshot that applies (the session's own,
   * else the shared fallback) missing or older than 2x the 30s cadence; dead:
   * no tmux session.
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

/**
 * Result of session discovery, distinguishing "nothing is monitored" from
 * "the run dir cannot be read" — the two states `pluk sessions` used to
 * report identically as an empty list with exit 0.
 */
export interface SessionDiscovery {
  sessions: SessionInfo[];
  /** The resolved `<runDir>/logs` directory that was listed. */
  logsDir: string;
  /**
   * The logs dir exists but could not be read (permissions, a foreign-owned
   * path, ...). A missing dir is NOT an error: it is the normal state of a
   * run dir nothing has attached under yet.
   */
  logsDirError?: string;
  /**
   * `tmux list-sessions` failed (tmux missing or the server down), so every
   * session without a live control socket reads as not alive. Not set when
   * there is no such session. The session list itself is still valid.
   */
  tmuxError?: string;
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

function getTmuxSessions(): { sessions: Set<string>; error?: string } {
  try {
    return { sessions: new Set(tmuxListSessionNames()) };
  } catch (err) {
    // tmux not running or not installed: every session reads as not
    // tmux-alive, but the caller can now say so instead of implying it.
    return { sessions: new Set<string>(), error: (err as Error).message };
  }
}

function countEvents(filePath: string): number {
  try {
    const content = readFileSync(filePath, 'utf-8');
    return content.split('\n').filter(l => l.trim() && parseEvent(l) !== null).length;
  } catch {
    return 0;
  }
}

/**
 * Discovers sessions plus the status of the reads behind them.
 *
 * A log file that exists but contains no parseable events is listed with
 * state `no events` rather than omitted: during a dead-capture or failed-start
 * incident — and for an attached-but-quiet session — an absent row would read
 * as "never attached", which is a different answer than "present but
 * eventless".
 */
export function discoverSessionsWithStatus(runDir?: string): SessionDiscovery {
  const dir = resolveRunDir(runDir);
  const logsDir = join(dir, 'logs');

  let files: string[];
  try {
    files = readdirSync(logsDir).filter(f => f.endsWith('.jsonl'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A missing logs dir is the "nothing has attached under this run dir yet"
    // state, not a read failure.
    if (code === 'ENOENT') {
      return { sessions: [], logsDir };
    }
    return {
      sessions: [],
      logsDir,
      logsDirError: `cannot read logs dir ${logsDir}: ${(err as Error).message}`,
    };
  }

  let controlled = new Map<string, ControlReply>();
  try {
    controlled = controlSessions(files.map(f => f.replace('.jsonl', '')), runDir);
  } catch {
    // The client process failed as a whole: fall back to what tmux knows.
  }
  // tmux being absent is no fault when nothing here needs it.
  const needsTmux = controlled.size === 0 || controlled.size < files.length;
  const { sessions: tmuxSessions, error: tmuxError } = needsTmux ? getTmuxSessions() : { sessions: new Set<string>(), error: undefined };
  const results: SessionInfo[] = [];
  // The shared snapshot is rewritten by every watcher in the run dir, so its
  // freshness only proves some watcher is alive; each row is judged on the
  // session's own snapshot when one exists, and only falls back to the shared
  // file for a watcher too old to write per-session snapshots (#634).
  const sharedWatchUpdatedAt = readLocalStatsUpdatedAt('watch', runDir);
  const watchFreshFor = (session: string): boolean => {
    const updatedAt = readLocalStatsUpdatedAt('watch', runDir, session) ?? sharedWatchUpdatedAt;
    return updatedAt !== null && Date.now() - updatedAt <= 2 * LOCAL_STATS_INTERVAL_MS;
  };
  const MAX_TAIL_EVENTS = 50;

  for (const file of files) {
    const session = sanitizeField(file.replace('.jsonl', ''));
    const filePath = join(logsDir, file);
    const events = readLastEvents(filePath, MAX_TAIL_EVENTS);
    const control = controlled.get(session);
    const tmuxAlive = control !== undefined || tmuxSessions.has(session);
    const panePiped = control ? control.piped === true : tmuxAlive && isPanePiped(session);
    const backend = control ? { backend: control.backend ?? 'unknown' } : tmuxAlive ? { backend: 'tmux' } : {};
    const monitoring = !tmuxAlive ? 'dead' : !panePiped ? 'no-pipe' : watchFreshFor(session) ? 'ok' : 'stale';

    if (events.length === 0) {
      // Zero parseable events in the tail window means zero in the whole
      // file (the scan walks every line), so eventCount is 0 without a
      // second read.
      results.push({
        session,
        cli: 'unknown',
        state: 'no events',
        lastActivity: '',
        lastActivityAgo: 'unknown',
        eventCount: 0,
        logFile: filePath,
        tmuxAlive,
        ...backend,
        panePiped,
        monitoring,
      });
      continue;
    }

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
      tmuxAlive,
      ...backend,
      panePiped,
      monitoring,
    });
  }

  results.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return {
    sessions: results,
    logsDir,
    ...(tmuxError ? { tmuxError } : {}),
  };
}

/**
 * Discovers monitored sessions. Read failures of the logs dir are swallowed
 * here (an empty list is returned) to keep the library contract stable; use
 * {@link discoverSessionsWithStatus} to tell "nothing monitored" from "cannot
 * read the run dir".
 */
export function discoverSessions(runDir?: string): SessionInfo[] {
  return discoverSessionsWithStatus(runDir).sessions;
}
