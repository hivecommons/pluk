import { Classifier, STATE_DEBOUNCE_SECONDS, stripANSI } from './classifier.js';
import { PATTERN_KEYS, type PatternId, type PatternSet, type PatternWarning, getPatterns } from './patterns.js';
import { type PlukEvent, type PlukEventType } from './event.js';
import { controlCapture, hasControlSocket } from './control.js';
import { createInterface } from 'node:readline';
import { type Readable } from 'node:stream';
import { MAX_INTERVAL_MS } from './diagnostics.js';
import { exactTarget, tmuxCapturePane } from './tmux.js';

const DEFAULT_CAPTURE_INTERVAL_MS = 1000;

/**
 * Capture mode: consecutive failed polls after which the watcher gives up on
 * its tmux dependency. At the default 1 s poll interval this is also one
 * minute of continuous failure.
 */
export const CAPTURE_FAILURE_EXIT_COUNT = 60;
/**
 * Capture mode: continuous failure duration after which the watcher gives up,
 * even when each poll fails slowly — a wedged tmux server only surfaces as an
 * `ETIMEDOUT` after the 5 s query bound, so a pure poll count would take
 * minutes to reach the count bound above.
 */
export const CAPTURE_FAILURE_EXIT_MS = 60_000;

/** `value` when it is a positive finite number, else `fallback`. */
function positiveNumberOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Stream mode: how long the EOF flush keep-alive waits after the last line —
 * the state debounce plus a second of slack for the classifier's one-second
 * clock resolution, so a verdict still deferred at stdin EOF is resolved (and
 * delivered) before the process exits (#453).
 */
const STATE_FLUSH_WINDOW_MS = STATE_DEBOUNCE_SECONDS * 1000 + 1000;

/**
 * `PLUK_STATE_FLUSH_MS` overrides {@link STATE_FLUSH_WINDOW_MS} in
 * milliseconds. The window is load-bearing in production, but a test harness
 * that spawns `pluk watch`, feeds it a line and ends stdin otherwise waits
 * out the whole window for the child to exit even when it asserts nothing
 * about the deferred verdict the window exists to deliver (#822); this knob
 * lets those tests opt out. Unset, empty or not a positive integer keeps the
 * default, so production behavior is unchanged. The classifier's own debounce
 * is not affected — a window shorter than the default can simply exit before
 * a deferred verdict resolves, dropping it, which is why the deferred-verdict
 * coverage (test/cli-watch-eof-flush.test.js) stays on the real window.
 */
function stateFlushWindowMs(): number {
  const raw = process.env['PLUK_STATE_FLUSH_MS'];
  if (!raw) return STATE_FLUSH_WINDOW_MS;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : STATE_FLUSH_WINDOW_MS;
}

/**
 * Bounded aggregate health counters for one watcher. Every field is a count
 * over a fixed category — never a session name, raw terminal output, or any
 * other user-provided value — so the snapshot is safe to log locally.
 */
export interface WatchStats {
  /** Stream mode: lines received from the input (before ANSI stripping). */
  linesSeen: number;
  /** Capture mode: `tmux capture-pane` polls attempted. */
  framesPolled: number;
  /** Capture mode: polls that threw (pane gone, tmux unavailable). */
  captureFailures: number;
  /** Lines (stream mode) or frames (capture mode) whose classification threw and were dropped. */
  classifyErrors: number;
  /**
   * Stream mode: input stream 'error' events swallowed. Counted once, on the
   * input stream itself — readline forwards each of its input's 'error'
   * events to the interface as well, and that forwarded copy is swallowed
   * uncounted so one failure advances this by one (#825).
   */
  inputErrors: number;
  /** Events handed to onEvent (after filtering), including ones the callback threw on. */
  eventsEmitted: number;
  /** onEvent sink callbacks that threw; the event was classified but not delivered. */
  emitErrors: number;
  /**
   * Process-level faults the survival guards swallowed: stdout write failures
   * (EPIPE, ENOSPC) and absorbed uncaught exceptions or unhandled rejections.
   * While it rises, events can be lost with every other counter flat (#587).
   */
  outputErrors: number;
  /** Classified events dropped by the --filter set. */
  eventsFiltered: number;
}

export function emptyWatchStats(): WatchStats {
  return {
    linesSeen: 0,
    framesPolled: 0,
    captureFailures: 0,
    classifyErrors: 0,
    inputErrors: 0,
    eventsEmitted: 0,
    emitErrors: 0,
    outputErrors: 0,
    eventsFiltered: 0,
  };
}

export interface ClassificationStats {
  /** Detector matches, including repeated or debounced state evidence. */
  patternMatches: Record<PatternId, number>;
  /** Nonblank input lines matching no detector (capture mode tests only state/modal detectors). */
  classifierMisses: number;
}

/** Shared counter box for swallowed output faults (#587). */
export interface OutputErrorBox {
  count: number;
}

export interface WatchOptions {
  session: string;
  cli?: string;
  patternsDir?: string;
  /** Called with a human-readable warning when a pattern set falls back or a pattern is invalid. */
  onWarn?: PatternWarning;
  input?: Readable;
  filter?: PlukEventType[];
  includeRaw?: boolean;
  /**
   * 'stream' (default): classify stdin line-by-line (pipe-pane).
   * 'capture': poll `tmux capture-pane -p` (or, unless `pane` is set, the
   * session's control socket when it has one) and classify each whole rendered
   * frame at once (state_change, plus raw_output per changed frame with
   * includeRaw). Frame classification is order-immune
   * and also covers TUIs whose pipe-pane byte stream carries no line feeds.
   */
  mode?: 'stream' | 'capture';
  /** tmux pane target for capture mode; defaults to the session name. */
  pane?: string;
  /** Run dir holding the session's control socket, for capture mode. */
  runDir?: string;
  /** Poll interval for capture mode in milliseconds (default 1000). */
  captureIntervalMs?: number;
  /** Capture mode only: consecutive failed polls that end the watcher (default {@link CAPTURE_FAILURE_EXIT_COUNT}). */
  captureFailureExitCount?: number;
  /** Capture mode only: continuous failure duration in milliseconds that ends the watcher (default {@link CAPTURE_FAILURE_EXIT_MS}). */
  captureFailureExitMs?: number;
  /**
   * Capture mode only: called once when the watcher gives up after capture
   * failed continuously for the exit bound above — the pane or tmux server it
   * polls is gone, so no further events can ever flow. After the callback the
   * watcher stops polling, mirroring how stream mode ends at EOF.
   */
  onCaptureFailureExit?: () => void;
  /**
   * Shared counter the CLI's process-level survival guards increment when
   * they swallow a fault (a stdout write failure, an uncaught exception, an
   * unhandled rejection). It is a box rather than a number because those
   * guards are installed before the watcher exists; every stats() snapshot
   * reports its live value as {@link WatchStats.outputErrors} (#587).
   */
  outputErrors?: OutputErrorBox;
  onEvent: (event: PlukEvent) => void;
}

export interface WatchHandle {
  stop: () => void;
  /** Snapshot of the health counters accumulated so far. */
  stats: () => WatchStats;
  /** Bounded detector counters, before filtering and debounce. */
  classificationStats: () => ClassificationStats;
}

export function watch(opts: WatchOptions): WatchHandle {
  const cli = opts.cli ?? 'claude';
  const patterns: PatternSet = getPatterns(cli, opts.patternsDir, opts.onWarn);
  const filterSet = opts.filter ? new Set(opts.filter) : null;
  const stats = emptyWatchStats();
  // #587: the process-level survival guards live in the CLI and are installed
  // before this watcher exists, so they count into a shared box; snapshots
  // report its live value in place of the placeholder zero above.
  const outputErrors = opts.outputErrors ?? { count: 0 };
  const snapshot = (): WatchStats => ({ ...stats, outputErrors: outputErrors.count });
  const classification: ClassificationStats = {
    patternMatches: Object.fromEntries(Object.keys(PATTERN_KEYS).map(id => [id, 0])) as Record<PatternId, number>,
    classifierMisses: 0,
  };
  const onPattern = (id: PatternId | null): void => {
    if (id === null) classification.classifierMisses++;
    else classification.patternMatches[id]++;
  };
  const classificationSnapshot = (): ClassificationStats => ({
    ...classification, patternMatches: { ...classification.patternMatches },
  });
  const emit = (event: PlukEvent): void => {
    if (filterSet && !filterSet.has(event.type)) {
      stats.eventsFiltered++;
      return;
    }
    stats.eventsEmitted++;
    try {
      opts.onEvent(event);
    } catch {
      // A throwing consumer must not crash pipe-pane or be blamed on the classifier.
      stats.emitErrors++;
    }
  };

  if (opts.mode === 'capture') {
    const classifier = new Classifier({
      session: opts.session,
      pane: opts.pane,
      patterns,
      source: 'capture-pane',
      onPattern,
    });
    const target = opts.pane ?? exactTarget(opts.session);
    const intervalMs =
      // Larger delays would become a 1 ms timer, so clamp.
      Math.min(positiveNumberOr(opts.captureIntervalMs, DEFAULT_CAPTURE_INTERVAL_MS), MAX_INTERVAL_MS);

    const includeRaw = opts.includeRaw ?? false;
    let lastRawFrame: string | undefined;

    const exitCount = positiveNumberOr(opts.captureFailureExitCount, CAPTURE_FAILURE_EXIT_COUNT);
    const exitMs = positiveNumberOr(opts.captureFailureExitMs, CAPTURE_FAILURE_EXIT_MS);
    let consecutiveFailures = 0;
    let failureRunStartedAt: number | undefined;

    const onCaptureFailure = (): void => {
      // Pane may be gone or tmux unavailable — keep polling quietly, but
      // count it so --diagnostics can tell a quiet pane from a dead one.
      stats.captureFailures++;
      consecutiveFailures++;
      if (failureRunStartedAt === undefined) failureRunStartedAt = Date.now();
      // A capture-mode watcher exists only to poll tmux. Once that
      // dependency has failed continuously for the exit bound, no event can
      // ever flow again, yet the process would keep rewriting a fresh,
      // alive-looking stats/watch.json — every stated objective green while
      // the pipeline is dead (#570). Stop polling instead (stream mode ends
      // the same way at EOF) so freshness, the pid check and --stall-after
      // can do their job.
      if (consecutiveFailures >= exitCount || Date.now() - failureRunStartedAt >= exitMs) {
        clearInterval(timer);
        try {
          opts.onCaptureFailureExit?.();
        } catch {
          // A throwing exit callback must not crash the host process.
        }
      }
    };
    const onFrame = (frame: string): void => {
      // The host answered: only capture failures count toward the exit bound.
      consecutiveFailures = 0;
      failureRunStartedAt = undefined;
      try {
        const event = classifier.classifyFrame(frame);
        if (event) emit(event);

        // Frames are whole screens: emit raw output once per changed frame.
        if (includeRaw) {
          // Capture mode deliberately emits the ANSI-stripped frame (stream
          // mode emits the unstripped line). stripANSI is line-scoped, so strip
          // per line to keep the screen's line structure.
          const clean = frame.split('\n').map(stripANSI).join('\n');
          if (clean !== lastRawFrame) {
            lastRawFrame = clean;
            if (clean) emit(classifier.rawOutput(clean));
          }
        }
      } catch {
        // Classification trouble is not a tmux failure: keep polling quietly
        // and count it as classifyErrors (which --stall-after and
        // --diagnostics see) without feeding captureFailures or the exit bound.
        stats.classifyErrors++;
      }
    };

    let stopped = false;
    let polling = false;
    const timer = setInterval(() => {
      if (polling) return; // the previous control request is still open
      stats.framesPolled++;
      // Checked on every poll: the session may start after the watcher.
      if (opts.pane === undefined && hasControlSocket(opts.session, opts.runDir)) {
        polling = true;
        void controlCapture(opts.session, opts.runDir)
          .then(frame => { if (!stopped) onFrame(frame); }, (err: NodeJS.ErrnoException) => {
            if (stopped) return;
            // A socket file nothing will ever answer again — the host was
            // killed uncleanly and left `.sock` behind — reads as "no control
            // session", the same as every sibling command, so a live tmux
            // session of the same name is still captured instead of burning
            // the capture-failure exit bound against the dead socket.
            if (err.code !== 'ECONNREFUSED' && err.code !== 'ENOENT') {
              onCaptureFailure();
              return;
            }
            try {
              onFrame(tmuxCapturePane(target));
            } catch {
              onCaptureFailure();
            }
          })
          .finally(() => { polling = false; });
        return;
      }
      let frame: string;
      try {
        // A hung tmux server makes this throw ETIMEDOUT, counted as a capture failure.
        frame = tmuxCapturePane(target);
      } catch {
        onCaptureFailure();
        return;
      }
      onFrame(frame);
    }, intervalMs);

    return {
      stop() {
        stopped = true;
        clearInterval(timer);
      },
      stats: snapshot,
      classificationStats: classificationSnapshot,
    };
  }

  const classifier = new Classifier({
    session: opts.session,
    patterns,
    source: 'watch',
    onPattern,
  });

  const input = opts.input ?? process.stdin;
  const includeRaw = opts.includeRaw ?? false;

  const rl = createInterface({ input, crlfDelay: Infinity });
  let stopped = false;

  // Stream mode has no later input to resolve a debounced verdict, so flush
  // the classifier once the window has elapsed after the last line.
  let flushTimer: NodeJS.Timeout | undefined;
  const armFlush = (): void => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = undefined;
      try {
        const flushed = classifier.flush();
        if (flushed) emit(flushed);
      } catch {
        stats.classifyErrors++;
      }
    }, stateFlushWindowMs());
    flushTimer.unref();
  };

  rl.on('line', (raw: string) => {
    stats.linesSeen++;
    try {
      const clean = stripANSI(raw);
      if (!clean) return;

      const classified = classifier.classify(clean);
      if (classified) emit(classified);

      if (includeRaw) emit(classifier.rawOutput(raw));
    } catch {
      // Never crash on malformed input — pipe-pane dies if we exit
      stats.classifyErrors++;
    }
    armFlush();
  });

  // EOF drains the loop and the flush timer is unref()'d, so a verdict still
  // deferred by the debounce would be lost (#453). Keep the process alive for
  // the bounded remainder of the window; stop() clears the timer first.
  rl.on('close', () => {
    if (!stopped) flushTimer?.ref();
  });

  rl.on('error', () => {
    // Silently swallow the errors readline re-emits on the interface to keep
    // pipe-pane alive — with no listener here an input error would crash the
    // process as an unhandled 'error' event. Do not count: readline only
    // forwards the input stream's own 'error' events, which the listener
    // below already counts once (#825).
  });

  const onInputError = (): void => {
    // Silently handle input stream errors
    stats.inputErrors++;
  };
  input.on('error', onInputError);

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (flushTimer) clearTimeout(flushTimer);
      rl.close();
      input.off('error', onInputError);
    },
    stats: snapshot,
    classificationStats: classificationSnapshot,
  };
}
