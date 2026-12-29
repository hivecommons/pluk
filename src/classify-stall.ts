// The breach monitor behind `pluk watch --stall-after=<secs>` on the
// session-less classify pipe (`pluk watch` with no session positional, the
// `pluk-classify` bin). Every objective the pipe publishes to
// stats/classify.json is otherwise poll-only: a degraded run — input or
// classification throwing, events lost to a closed output pipe, a degraded
// pattern set, a snapshot that can no longer be written — keeps exiting 0,
// so a stdout-only supervisor like the rationguard watcher cannot tell it
// from a healthy one (#793). The session'd pipeline solved this with
// `pluk subscribe --stall-after`; this monitor gives the session-less pipe
// the same alarm exit, judged on the pipe's own in-process counters instead
// of a publisher snapshot (the pipe is the publisher).
//
// Kept as a small pure class so the semantics are unit-testable without a
// live pipe: observe() takes a counter snapshot, the timestamp of the last
// successful stats write, and the current time, and returns the breach
// reason or null.

import { type PatternsProvenance } from './patterns.js';
import { LOCAL_STATS_INTERVAL_MS } from './local-stats.js';

/**
 * How often the running pipe samples its own counters for the stall check.
 * Pure in-memory work, so a short tick keeps the alarm's latency close to
 * the stall window without costing anything.
 */
export const CLASSIFY_STALL_POLL_MS = 1000;

/**
 * A snapshot older than this is stale, independently of the operator's
 * stall window: the pipe rewrites stats/classify.json every
 * {@link LOCAL_STATS_INTERVAL_MS}, so this is two missed writes — the same
 * freshness bound the runbook states for the classify pipe and the same
 * 60 s `PUBLISHER_STALE_MS` the subscriber applies to a publisher. A
 * shorter --stall-after must not fire between two healthy 30 s writes.
 */
export const CLASSIFY_STATS_STALE_MS = 2 * LOCAL_STATS_INTERVAL_MS;

/**
 * The error counters the monitor judges, all fixed categories published to
 * stats/classify.json. `statsWriteFailures` and `diagnosticsWriteFailures`
 * are deliberately absent: a failed stats write is judged by the staleness
 * rule below (a recovered blip must not restart the pipe), and a dead
 * stderr reader does not affect the stdout event stream the supervisor
 * depends on.
 */
export interface ClassifyStallCounters {
  classifyErrors: number;
  inputErrors: number;
  emitErrors: number;
  outputErrors: number;
}

const COUNTER_REASONS: Record<keyof ClassifyStallCounters, string> = {
  classifyErrors: 'lines arrived but their classification threw and they were dropped',
  inputErrors: 'the input stream is failing, so lines are being lost',
  emitErrors: 'events were classified but the stdout sink threw on delivering them',
  outputErrors: 'process-level faults were swallowed (a closed output pipe, a full disk, an absorbed exception), so events can be lost',
};

export interface ClassifyStallOptions {
  /** Breach persistence window, in milliseconds. */
  stallAfterMs: number;
  /** The pattern set the pipe actually loaded at startup. */
  provenance: PatternsProvenance;
  /** The --patterns-dir the operator asked for, when one was given. */
  patternsDir?: string;
}

/**
 * Decides, from one observation to the next, whether the session-less
 * classify pipe has breached its own objectives long enough to alarm.
 *
 * The rules mirror `subscribe --stall-after`'s publisher checks as closely
 * as a self-check allows:
 *
 * - An error counter that **rose over a stall window** breaches, one rise
 *   between window-scale reads being enough — the same standard the
 *   subscriber applies to a publisher's counters. Counters are compared at
 *   stall-window boundaries, not on every poll.
 * - A degraded pattern set (`detectorsDisabled` above 0, or a fallback from
 *   the configured `--patterns-dir`) breaches once it has persisted for a
 *   stall window; it cannot recover on its own, so the window is the
 *   supervisor's restart debounce.
 * - A stats snapshot the pipe has been unable to rewrite for
 *   {@link CLASSIFY_STATS_STALE_MS} breaches once that has persisted for a
 *   stall window: the durable signal is gone, so a supervisor polling
 *   stats/classify.json would read a dead pipe into health it does not
 *   have. Recovery (a write landing again) clears the clock.
 *
 * Nothing here looks at input volume or event output: a quiet agent is the
 * steady state of a healthy pipe, and the conditions above are degradations
 * independent of how much input arrives.
 */
export class ClassifyStallMonitor {
  private stallAfterMs: number;
  private provenance: PatternsProvenance;
  private patternsDir: string | undefined;
  /** Counter values at the last window-boundary read; undefined until then. */
  private baseline: ClassifyStallCounters | undefined;
  /** When the baseline was taken. */
  private baselineAt = 0;
  /** First observation of the degraded pattern set; undefined when healthy. */
  private degradedSince: number | undefined;
  /** First observation of a stale snapshot; undefined while writes land. */
  private staleSince: number | undefined;

  constructor(opts: ClassifyStallOptions) {
    this.stallAfterMs = opts.stallAfterMs;
    this.provenance = opts.provenance;
    this.patternsDir = opts.patternsDir;
  }

  /**
   * Record one observation and return the breach reason when the pipe has
   * been degraded long enough to alarm, else null. `lastStatsWriteOkAt` is
   * the time of the pipe's last successful stats snapshot write, undefined
   * when none has ever landed.
   */
  observe(counters: ClassifyStallCounters, lastStatsWriteOkAt: number | undefined, now: number): string | null {
    // Error counters: compare against the sample taken one full stall window
    // ago, exactly as the subscriber compares a publisher's counters between
    // stall checks. One rise inside that window is a breach.
    if (this.baseline === undefined) {
      this.baseline = { ...counters };
      this.baselineAt = now;
    } else if (now - this.baselineAt >= this.stallAfterMs) {
      for (const key of Object.keys(COUNTER_REASONS) as (keyof ClassifyStallCounters)[]) {
        if (counters[key] > this.baseline[key]) {
          return `${key} rose from ${this.baseline[key]} to ${counters[key]} over the stall window — ${COUNTER_REASONS[key]}`;
        }
      }
      this.baseline = { ...counters };
      this.baselineAt = now;
    }

    // Pattern-set provenance: static for the life of the pipe, so the breach
    // is simply how long the degraded set has been the one classifying.
    if (this.provenance.detectorsDisabled > 0 || (this.patternsDir !== undefined && this.provenance.source !== 'patterns-dir')) {
      this.degradedSince ??= now;
      if (now - this.degradedSince >= this.stallAfterMs) {
        if (this.provenance.detectorsDisabled > 0) {
          return `detectorsDisabled is ${this.provenance.detectorsDisabled} — that many detectors never match because their regex failed to compile, so the pipe is classifying with a degraded set`;
        }
        return `patternsSource is '${this.provenance.source}' although --patterns-dir=${this.patternsDir} was given — the configured set is not the one classifying`;
      }
    } else {
      this.degradedSince = undefined;
    }

    // Snapshot freshness: the pipe rewrites stats/classify.json on a fixed
    // cadence, so a write that long ago (or none at all) means the durable
    // signal is stale while the process keeps running.
    const stale = lastStatsWriteOkAt === undefined || now - lastStatsWriteOkAt >= CLASSIFY_STATS_STALE_MS;
    if (stale) {
      this.staleSince ??= now;
      if (now - this.staleSince >= this.stallAfterMs) {
        return lastStatsWriteOkAt === undefined
          ? `stats/classify.json has never been writable — the pipe's durable health signal cannot exist, so a poller reads a dead pipe into health it does not have`
          : `stats/classify.json has not been rewritable for ${Math.round((now - lastStatsWriteOkAt) / 1000)}s — the pipe's durable health signal is stale while it keeps running`;
      }
    } else {
      this.staleSince = undefined;
    }

    return null;
  }
}
