import { type PlukEvent, type PlukEventType, createEvent } from './event.js';
import { PATTERN_KEYS, type PatternId, type PatternSet } from './patterns.js';

export const STATE_DEBOUNCE_SECONDS = 2;
const TRUNCATE_MAX_RUNES = 120;
// Bound for the payload fields that carry the classified line (including
// raw_output), so one oversized line cannot defeat PLUK_LOG_MAX_BYTES (issue #821).
const PAYLOAD_MAX_RUNES = 1000;

// ECMA-48 / xterm control sequences, most specific first:
//   CSI  ESC [ <params 0x30-0x3f>* <intermediates 0x20-0x2f>* <final 0x40-0x7e>
//   OSC  ESC ] ... terminated by BEL or ST (ESC \)
//   DCS / SOS / PM / APC strings  ESC [PX^_] ... ST
//   any other ESC <intermediates>* <final 0x30-0x7e>  (RIS, DECSC, charset
//   selects, keypad modes, ...)
//   8-bit C1 forms of CSI (U+009B) and OSC (U+009D) with their payloads,
//   any other lone C1 control (U+0080-U+009F), and SO/SI.
// The old pattern only knew BEL-terminated OSC and digit-only CSI, so an
// OSC-with-ST title set, `ESC c` (full reset) or a DCS query survived into
// the "clean" line and from there into event payloads (see issue #165).
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -\/]*[@-~]|\x9b[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x9d[^\x07\x9c\x1b]*(?:\x07|\x9c|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -\/]*[0-~]|[\x0e\x0f\x80-\x9f]/g;

// Residual control bytes left behind by a truncated or malformed sequence
// (bare BEL/BS, a dangling ESC at the line break, ESC followed by a C0
// byte). Everything except TAB; CR/LF never reach here (readline splits).
// eslint-disable-next-line no-control-regex
const RESIDUAL_CONTROL_RE = /[\x00-\x08\x0a-\x1f\x7f\x80-\x9f]/g;

export function stripANSI(line: string): string {
  return line.replace(ANSI_RE, '').replace(RESIDUAL_CONTROL_RE, '').trim();
}

const graphemeSegmenter =
  typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/* node:coverage disable */
// Fallback for runtimes without Intl.Segmenter: code points, never UTF-16 units.
function splitCodePoints(s: string): string[] {
  return Array.from(s);
}
/* node:coverage enable */

// Counts grapheme clusters so a ZWJ sequence, flag pair or base + combining
// mark is never cut in half.
// A single grapheme cluster can be unbounded (a base followed by millions of
// combining marks), so the result is also capped at CLUSTER_UNITS_FACTOR UTF-16
// code units per allowed grapheme.
const CLUSTER_UNITS_FACTOR = 8;

function capUnits(s: string, limit: number): string {
  if (s.length <= limit) return s;
  const last = s.charCodeAt(limit - 1);
  // Do not end on a lone high surrogate.
  return s.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function truncate(s: string, max: number): string {
  const limit = max * CLUSTER_UNITS_FACTOR;
  if (s.length <= max) return s;
  const units = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(s), (seg) => seg.segment)
    : splitCodePoints(s);
  return capUnits(units.length > max ? units.slice(0, max).join('') : s, limit);
}

// The kind suffix is space-separated (`● npm test (shell)`); without the
// leading \s, Claude's `● Bash(ls)` would report the argument as the tool.
const TOOL_PAREN_RE = /\s\(([a-z]+)\)$/;
const TOOL_BULLET_RE = /[●✓]\s+([A-Za-z]+)/;

function extractTool(line: string): string {
  const parenMatch = TOOL_PAREN_RE.exec(line);
  if (parenMatch) return parenMatch[1];
  const bulletMatch = TOOL_BULLET_RE.exec(line);
  if (bulletMatch) return bulletMatch[1];
  return 'unknown';
}

const DURATION_RE = /\((?:([0-9]+)m\s*)?([0-9]+(?:\.[0-9]+)?)s\)/;
const RESET_TIME_RE = /[0-9]{1,2}(:[0-9]{2})?\s*[aApP][mM]/;
const RESET_REL_RE = /in [0-9]+ (hour|minute|second)s?/;

function extractDuration(line: string): string {
  const m = DURATION_RE.exec(line);
  // Terminal displays seconds; event duration_ms field expects milliseconds.
  // Strict number match so malformed input yields '' rather than NaN.
  return m ? String(Math.round((Number(m[1] ?? 0) * 60 + Number(m[2])) * 1000)) : '';
}

function extractResetTime(line: string): string {
  const abs = RESET_TIME_RE.exec(line);
  if (abs) return abs[0];
  const rel = RESET_REL_RE.exec(line);
  if (rel) return rel[0];
  return '';
}

export interface ClassifierOptions {
  session: string;
  pane?: string;
  source?: string;
  patterns: PatternSet;
  /** Injectable clock returning epoch seconds. Defaults to Date.now()/1000. */
  clock?: () => number;
  /** Detector observations, before event filtering/debounce; null means no pattern matched a nonblank line. */
  onPattern?: (id: PatternId | null) => void;
}

export class Classifier {
  private patterns: PatternSet;
  private session: string;
  private pane: string;
  private source: string;
  private seq = 0;
  private commandSeq = 1000000;
  private currentState = 'unknown';
  private stateChangeTS = 0;
  // Deferred state verdict awaiting debounce-window expiry. The debounce
  // defers transitions instead of dropping them, so the last computed state
  // of a render burst wins once the window expires (issue #17).
  private pendingState = '';
  // Timestamp of the most recent working evidence. Claude Code draws its
  // input box (`❯`) continuously, including mid-turn, so `❯` alone is not
  // evidence of idleness while working evidence is fresh (issue #17).
  private lastWorkingEvidenceTS = Number.NEGATIVE_INFINITY;
  // Newest idle evidence, kept even when the working-evidence gate suppresses
  // it, so flush() can resolve it once the window has elapsed (issue #418).
  private lastIdleEvidenceTS = Number.NEGATIVE_INFINITY;
  private clock: () => number;
  private onPattern?: (id: PatternId | null) => void;

  constructor(opts: ClassifierOptions) {
    this.patterns = opts.patterns;
    this.onPattern = opts.onPattern;
    this.session = opts.session;
    this.pane = opts.pane ?? '0';
    this.source = opts.source ?? 'pipe-pane';
    this.clock = opts.clock ?? (() => Math.floor(Date.now() / 1000));
  }

  private matches(id: PatternId, line: string): boolean {
    const matched = this.patterns[PATTERN_KEYS[id]]?.test(line) ?? false;
    if (matched) this.onPattern?.(id);
    return matched;
  }

  /** Current debounced state ('unknown' | 'idle' | 'working'). */
  get state(): string {
    return this.currentState;
  }

  /**
   * Re-run state resolution without a new line. Stream mode has no later
   * input to re-trigger resolution after the end-of-turn repaint, so the
   * caller invokes this once the debounce window has elapsed to emit an idle
   * verdict that was suppressed (or a deferred pending state) (issue #418).
   */
  flush(now: number = this.clock()): PlukEvent | null {
    const idleWins = this.lastIdleEvidenceTS > this.lastWorkingEvidenceTS
      && now - this.lastWorkingEvidenceTS >= STATE_DEBOUNCE_SECONDS;
    return this.resolveState(idleWins ? 'idle' : '', now);
  }

  /**
   * Resolve a proposed state through the debounce. Transitions inside the
   * debounce window are deferred (kept pending), never dropped; when the
   * window expires the most recent pending verdict is emitted.
   */
  private resolveState(proposed: string, now: number): PlukEvent | null {
    if (proposed) {
      this.pendingState = proposed;
    }
    if (!this.pendingState) return null;
    if (this.pendingState === this.currentState) {
      this.pendingState = '';
      return null;
    }
    if (now - this.stateChangeTS < STATE_DEBOUNCE_SECONDS) {
      return null; // defer — pendingState survives until the window expires
    }
    const oldState = this.currentState;
    this.currentState = this.pendingState;
    this.pendingState = '';
    this.stateChangeTS = now;
    this.seq++;
    return createEvent(this.session, this.pane, this.source, this.seq, 'state_change', {
      from: oldState, to: this.currentState,
      ...(this.patterns.cli ? { cli: this.patterns.cli } : {}),
    });
  }

  /**
   * Classify a whole rendered capture-pane frame at once and return at most
   * one state_change. Evidence is combined by priority over the entire frame
   * rather than first-match per line, so the on-screen order of the input box
   * (`❯`, drawn above the status row) versus the `esc to interrupt` status
   * row does not matter:
   *
   *   blocked modal (trust dialog)  >  working  >  idle
   *
   * A frame showing a blocked modal yields no idle/working verdict. Only
   * state is resolved here; richer per-line events (tool calls, errors, …)
   * remain the job of the streaming classify() path, because a polled frame
   * re-renders the same lines every capture and would re-fire them.
   */
  classifyFrame(frame: string | string[]): PlukEvent | null {
    const rawLines = Array.isArray(frame) ? frame : frame.split('\n');
    const now = this.clock();

    let sawBlocked = false;
    let sawWorking = false;
    let sawIdle = false;

    for (const raw of rawLines) {
      const line = stripANSI(raw);
      if (!line) continue;
      const blocked = this.matches('TRUST_DIALOG_PATTERN', line);
      const working = this.matches('WORKING_PATTERNS', line);
      const idle = this.matches('IDLE_PATTERN', line);
      if (blocked) sawBlocked = true;
      if (working) sawWorking = true;
      if (idle) sawIdle = true;
      if (!blocked && !working && !idle) this.onPattern?.(null);
    }

    if (sawBlocked) {
      // Modal outranks both: discard any pending idle/working verdict.
      this.pendingState = '';
      return null;
    }

    let proposed = '';
    if (sawWorking) {
      proposed = 'working';
      this.lastWorkingEvidenceTS = now;
    } else if (sawIdle) {
      proposed = 'idle';
    }

    return this.resolveState(proposed, now);
  }

  classify(line: string): PlukEvent | null {
    if (!line) return null;

    const now = this.clock();

    // Record state evidence BEFORE the event checks: the working status row
    // (`⏵⏵ bypass permissions on … · esc to interrupt …`) also matches
    // BYPASS_PATTERN, whose check returns from the loop below and would
    // otherwise shadow the working marker entirely. Working evidence is
    // authoritative over the idle prompt: Claude Code draws the `❯` input
    // box continuously, including mid-turn, so a line matching IDLE_PATTERN
    // only proposes idle if no working evidence has been seen within the
    // debounce window (issue #17).
    let proposedState = '';
    let matchedState = false;
    if (this.matches('WORKING_PATTERNS', line)) {
      matchedState = true;
      proposedState = 'working';
      this.lastWorkingEvidenceTS = now;
    } else if (this.matches('IDLE_PATTERN', line)) {
      matchedState = true;
      this.lastIdleEvidenceTS = now;
      if (now - this.lastWorkingEvidenceTS >= STATE_DEBOUNCE_SECONDS) {
        proposedState = 'idle';
      }
    }

    const checks: Array<[PatternId, PlukEventType, () => Record<string, string>]> = [
      ['RATE_LIMIT_PATTERN', 'rate_limit', () => ({
        cli: this.patterns.cli, message: truncate(line, PAYLOAD_MAX_RUNES), resets_at: extractResetTime(line),
      })],
      ['LOGIN_PATTERN', 'login_required', () => ({
        cli: this.patterns.cli, prompt: truncate(line, PAYLOAD_MAX_RUNES),
      })],
      ['TRUST_DIALOG_PATTERN', 'trust_dialog', () => ({
        prompt: truncate(line, PAYLOAD_MAX_RUNES), auto_approved: 'false',
      })],
      ['BYPASS_PATTERN', 'bypass_permissions', () => ({
        prompt: truncate(line, PAYLOAD_MAX_RUNES), auto_approved: 'false',
      })],
      ['TOOL_START_PATTERN', 'tool_call_started', () => ({
        tool: extractTool(line), input_preview: truncate(line, TRUNCATE_MAX_RUNES),
      })],
      ['TOOL_END_PATTERN', 'tool_call_completed', () => ({
        tool: extractTool(line), duration_ms: extractDuration(line),
      })],
      ['ERROR_PATTERN', 'error', () => ({
        message: truncate(line, PAYLOAD_MAX_RUNES), severity: 'error',
      })],
      ['MODEL_PATTERN', 'model_changed', () => ({
        from: '', to: truncate(line, PAYLOAD_MAX_RUNES),
      })],
      ['SESSION_END_PATTERN', 'session_ended', () => ({
        cli: this.patterns.cli,
      })],
    ];

    for (const [id, type, dataFn] of checks) {
      if (this.matches(id, line)) {
        // Keep the state evidence: an event line inside the debounce window
        // must not erase a pending state verdict.
        if (proposedState) this.pendingState = proposedState;
        this.seq++;
        return createEvent(this.session, this.pane, this.source, this.seq, type, dataFn());
      }
    }

    if (!matchedState) this.onPattern?.(null);
    return this.resolveState(proposedState, now);
  }

  rawOutput(line: string): PlukEvent {
    this.seq++;
    return createEvent(this.session, this.pane, this.source, this.seq, 'raw_output', { line: truncate(line, PAYLOAD_MAX_RUNES) });
  }

  /** Reserved event factory; pluk send does not currently emit command telemetry. */
  commandReceived(text: string, sender: string): PlukEvent {
    this.commandSeq++;
    return createEvent(this.session, this.pane, this.source, this.commandSeq, 'command_received', { text, sender });
  }
}
