import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEvent, type PlukEvent } from './event.js';
import { controlSessions } from './control.js';
import type { ControlReply } from './control-protocol.js';
import { resolveRunDir, validateSessionName } from './run-dir.js';
import { tmuxListSessionNames, tmuxPanePipeActive } from './tmux.js';
import { LOCAL_STATS_INTERVAL_MS, parseStatsSnapshotName, readLocalStatsUpdatedAt } from './local-stats.js';
import { sanitizeField } from './ansi.js';
import {
  companionWatcherPattern,
  companionWatcherSignature,
  pgrepUserScope,
  rationguardCompanionSpec,
  type CompanionSpec,
} from './attach.js';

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
   * exists, for watchers too old to write one); capture: tmux alive without a
   * pipe but the session's own snapshot fresh — a capture-mode watcher, which
   * polls tmux and opens no pipe-pane; no-pipe: tmux alive without a pipe and
   * no fresh snapshot of the session's own; stale: pipe open but the snapshot
   * that applies (the session's own, else the shared fallback) missing or
   * older than 2x the 30s cadence; dead: no tmux session.
   */
  monitoring: 'ok' | 'capture' | 'no-pipe' | 'stale' | 'dead';
  /**
   * Running rationguard watcher processes for this session, owned by the
   * invoking user (the pattern `pluk attach --rationguard` reaps with; on a
   * control socket, only those of this run dir). A derived view over the
   * generic companion count ({@link countCompanionWatchers} over the
   * rationguard specs): a session attached with a different companion
   * reports 0 here.
   * A `--rationguard` session should have exactly 1; null when pgrep could
   * not be run.
   */
  rationguardWatchers: number | null;
}

function isPanePiped(session: string): boolean {
  try {
    return tmuxPanePipeActive(session);
  } catch {
    return false;
  }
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
 * Count this user's processes running any of the given companion specs'
 * commands for `session`, the counting half of the companion mechanism
 * `pluk attach` spawns and reaps with (#845). Every spec's pattern (the
 * spec's bin + head + session, as attach spawns it) is pgrep'd; identical
 * patterns are asked once. pgrep exits 1 for "no match"; any other failure
 * (pgrep missing, timeout) returns null so an unknown state is never
 * reported as 0. When no pattern matches but a process still shows the
 * first spec's `<head> <session> --run-dir=` signature (its bin dropped, so
 * it matches a companion of any binary), the answer is unknown (null), not
 * 0: that signature cannot be told apart from `pluk watch`, so it is never
 * counted, only used to veto a false 0. `runDir` limits all of this to
 * watchers of that run dir, as attach does for a session on a control
 * socket. An empty spec list counts nothing: 0.
 */
export function countCompanionWatchers(
  session: string,
  specs: readonly CompanionSpec[],
  pgrep: PgrepRunner = runPgrep,
  runDir?: string,
): number | null {
  if (specs.length === 0) return 0;
  const patterns = [...new Set(specs.map(spec => companionWatcherPattern(spec, session, runDir)))];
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
  if (pids.size === 0) {
    const signature = companionWatcherSignature(specs[0]!, session, runDir);
    try {
      if (pgrep([...pgrepUserScope(), '-f', signature]).trim()) return null;
    } catch (err) {
      if ((err as { status?: unknown }).status !== 1) return null;
    }
  }
  return pids.size;
}

/**
 * Count this user's rationguard watchers for `session` — the derived view
 * over {@link countCompanionWatchers} the rationguard specs build: the
 * default `rationguard` command plus a `PLUK_RATIONGUARD_BIN` override, as
 * attach does when it reaps stale watchers. A watcher started with a custom
 * `--rationguard-bin` (or an env var only the attaching shell had) matches
 * neither pattern, and its binary is unknowable here.
 */
export function countRationguardWatchers(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  pgrep: PgrepRunner = runPgrep,
  runDir?: string,
): number | null {
  const override = (env['PLUK_RATIONGUARD_BIN'] ?? '').trim();
  const specs = [rationguardCompanionSpec()];
  if (override) specs.push(rationguardCompanionSpec({ bin: override }));
  return countCompanionWatchers(session, specs, pgrep, runDir);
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
  /**
   * A control-socket host did not answer, or the hosts could not be asked at
   * all, so those sessions can read as not alive while still running.
   */
  controlError?: string;
}

export interface DiscoverSessionsOptions {
  /**
   * `pluk sessions --active`: list only sessions that are still running, on
   * tmux or behind a control socket. Ended sessions' logs are skipped before their content is read,
   * so a run dir holding hundreds of stale capped logs costs one readdir
   * instead of a full-archive read.
   */
  activeOnly?: boolean;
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
 * Sessions with a per-session watcher snapshot (`stats/watch-<session>.json`)
 * — the capture-mode discovery path (#692). A session'd `pluk watch
 * --capture` polls tmux and never writes `logs/<session>.jsonl` (only stream
 * mode's pipe-pane `>>` redirection appends to it), yet it publishes the same
 * 30 s snapshot a stream watcher does, so the twin is the only on-disk proof
 * the session is monitored. Only `watch-` twins are scanned: the shared
 * `watch.json` names no session, and a `subscribe-` twin names a subscriber's
 * target, not a watcher of its own. The `<command>-<session>` stems are
 * parsed by local-stats.ts's {@link parseStatsSnapshotName} — the single
 * owner of the snapshot filename grammar (#841) — so this scan cannot drift
 * from what `writeLocalStats` publishes. Names are guarded with the same
 * `validateSessionName` retention applies to the twins it prunes, so a stray
 * `stats/watch-*.json` cannot become an unsafe row label.
 */
function watchTwinSessions(statsDir: string): Set<string> {
  const sessions = new Set<string>();
  let files: string[];
  try {
    files = readdirSync(statsDir);
  } catch {
    // No stats dir (or unreadable): no twins to discover, and the freshness
    // checks below already read each snapshot independently.
    return sessions;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const parsed = parseStatsSnapshotName(file.slice(0, -'.json'.length));
    // Only a `watch` twin names a watcher of its own: the shared `watch`
    // snapshot parses with no session, and a `subscribe` twin names a
    // subscriber's target. A name that fails the safe-name check cannot have
    // been published by a session'd watcher, so it names no session here.
    if (parsed?.command !== 'watch' || parsed.session === undefined) continue;
    try {
      validateSessionName(parsed.session);
    } catch {
      continue;
    }
    sessions.add(parsed.session);
  }
  return sessions;
}

/**
 * Discovers sessions plus the status of the reads behind them.
 *
 * A log file that exists but contains no parseable events is listed with
 * state `no events` rather than omitted: during a dead-capture or failed-start
 * incident — and for an attached-but-quiet session — an absent row would read
 * as "never attached", which is a different answer than "present but
 * eventless". Sessions with no log at all are listed too when a
 * `stats/watch-<session>.json` twin proves a watcher is (or was) publishing
 * for them — the capture-mode shape, whose events go to stdout (#692).
 */
export function discoverSessionsWithStatus(runDir?: string, opts: DiscoverSessionsOptions = {}): SessionDiscovery {
  const dir = resolveRunDir(runDir);
  const logsDir = join(dir, 'logs');
  const twinSessions = watchTwinSessions(join(dir, 'stats'));

  let files: string[];
  try {
    files = readdirSync(logsDir).filter(f => f.endsWith('.jsonl'));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // A missing logs dir is the "nothing has attached under this run dir yet"
    // state for stream mode, not a read failure — but a capture-only run dir
    // never creates logs/ (its watcher writes no log), so the stats twins
    // still decide whether the fleet is empty before concluding it is (#692).
    if (code === 'ENOENT') {
      if (twinSessions.size === 0) return { sessions: [], logsDir };
      files = [];
    } else {
      return {
        sessions: [],
        logsDir,
        logsDirError: `cannot read logs dir ${logsDir}: ${(err as Error).message}`,
      };
    }
  }

  // Names a control socket may answer for: the log-derived ones, plus the
  // capture-mode twins, whose watcher polls a socket session that has no log.
  const names = [...new Set([...files.map(f => f.replace('.jsonl', '')), ...twinSessions])];
  let controlled = new Map<string, ControlReply>();
  let controlError: string | undefined;
  try {
    const { live, unanswered } = controlSessions(names, runDir);
    controlled = live;
    if (unanswered.length > 0) controlError = `no answer in time from: ${unanswered.join(', ')}`;
  } catch (err) {
    // The client process failed as a whole: fall back to what tmux knows.
    controlError = `could not ask any host: ${(err as Error).message}`;
  }
  // tmux being absent is no fault when nothing here needs it. The empty-fleet
  // case still asks tmux (the first disjunct, not implied by the second when
  // names is empty) so a broken tmux server is reported over "No active pluk
  // sessions found." instead of silently reading as an empty fleet.
  const needsTmux = controlled.size === 0 || controlled.size < names.length;
  const { sessions: tmuxSessions, error: tmuxError } = needsTmux ? getTmuxSessions() : { sessions: new Set<string>(), error: undefined };
  const results: SessionInfo[] = [];
  // The shared snapshot is rewritten by every watcher in the run dir, so its
  // freshness only proves some watcher is alive; each row is judged on the
  // session's own snapshot when one exists, and only falls back to the shared
  // file for a watcher too old to write per-session snapshots (#634).
  const sharedWatchUpdatedAt = readLocalStatsUpdatedAt('watch', runDir);
  const ownWatchUpdatedAt = (session: string): number | null =>
    readLocalStatsUpdatedAt('watch', runDir, session);
  const freshAt = (updatedAt: number | null): boolean =>
    updatedAt !== null && Date.now() - updatedAt <= 2 * LOCAL_STATS_INTERVAL_MS;
  const ownWatchFresh = (session: string): boolean => freshAt(ownWatchUpdatedAt(session));
  const watchFreshFor = (session: string): boolean =>
    freshAt(ownWatchUpdatedAt(session) ?? sharedWatchUpdatedAt);
  const MAX_TAIL_EVENTS = 50;

  // An unpiped pane is broken wiring only when nothing of the session's own
  // says otherwise: a capture-mode watcher polls tmux and opens no pipe-pane,
  // but it does keep the session's own snapshot fresh, so that snapshot —
  // never the shared one, which any sibling watcher rewrites — promotes the
  // row from `no-pipe` to `capture` (#692).
  const monitoringFor = (session: string, tmuxAlive: boolean, panePiped: boolean): SessionInfo['monitoring'] => {
    if (!tmuxAlive) return 'dead';
    if (!panePiped) return ownWatchFresh(session) ? 'capture' : 'no-pipe';
    return watchFreshFor(session) ? 'ok' : 'stale';
  };

  // A name is unique per tmux server but only per run dir on a control socket (#750).
  const watchersFor = (session: string): number | null =>
    countRationguardWatchers(session, process.env, runPgrep, controlled.has(session) ? dir : undefined);

  for (const file of files) {
    const session = sanitizeField(file.replace('.jsonl', ''));
    const filePath = join(logsDir, file);
    const control = controlled.get(session);
    const tmuxAlive = control !== undefined || tmuxSessions.has(session);
    // --active skips ended sessions before reading their logs; the name is
    // derived from the filename, so liveness is known without that I/O.
    if (opts.activeOnly === true && !tmuxAlive) continue;
    const events = readLastEvents(filePath, MAX_TAIL_EVENTS);
    const panePiped = control ? control.piped === true : tmuxAlive && isPanePiped(session);
    const backend = control ? { backend: control.backend ?? 'unknown' } : tmuxAlive ? { backend: 'tmux' } : {};
    const monitoring = monitoringFor(session, tmuxAlive, panePiped);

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
        rationguardWatchers: watchersFor(session),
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
      rationguardWatchers: watchersFor(session),
    });
  }

  // Capture-mode sessions (#692): a `stats/watch-<session>.json` twin with no
  // log still gets a row, so a live capture watcher's session stops reading
  // as "never attached under this run dir". Its events go to stdout, so the
  // row reports no events and points `logFile` at the path a log would
  // occupy; the snapshot's `updated_at` — the same signal `subscribe
  // --stall-after` and `attach`'s capture verification read — is the last
  // activity shown.
  const listed = new Set(results.map(r => r.session));
  for (const session of twinSessions) {
    if (listed.has(session)) continue;
    // --active skips ended sessions here too; socket and tmux membership are
    // both known without reading anything else.
    const control = controlled.get(session);
    const tmuxAlive = control !== undefined || tmuxSessions.has(session);
    if (opts.activeOnly === true && !tmuxAlive) continue;
    const panePiped = control ? control.piped === true : tmuxAlive && isPanePiped(session);
    const backend = control ? { backend: control.backend ?? 'unknown' } : tmuxAlive ? { backend: 'tmux' } : {};
    const updatedAt = ownWatchUpdatedAt(session);
    const lastActivity = updatedAt !== null ? new Date(updatedAt).toISOString() : '';
    results.push({
      session,
      cli: 'unknown',
      state: 'no events',
      lastActivity,
      lastActivityAgo: lastActivity ? formatAgo(lastActivity) : 'unknown',
      eventCount: 0,
      logFile: join(logsDir, `${session}.jsonl`),
      tmuxAlive,
      ...backend,
      panePiped,
      monitoring: monitoringFor(session, tmuxAlive, panePiped),
      rationguardWatchers: watchersFor(session),
    });
  }

  results.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return {
    sessions: results,
    logsDir,
    ...(tmuxError ? { tmuxError } : {}),
    ...(controlError ? { controlError } : {}),
  };
}

/**
 * Discovers monitored sessions. Read failures of the logs dir are swallowed
 * here (an empty list is returned) to keep the library contract stable; use
 * {@link discoverSessionsWithStatus} to tell "nothing monitored" from "cannot
 * read the run dir".
 */
export function discoverSessions(runDir?: string, opts: DiscoverSessionsOptions = {}): SessionInfo[] {
  return discoverSessionsWithStatus(runDir, opts).sessions;
}
