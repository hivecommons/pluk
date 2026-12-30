import { type FileHandle, open, readFile, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { type PlukEvent, type PlukEventType, classifyLine, EVENT_VERSION } from './event.js';
import { resolveRunDir, validateSessionName } from './run-dir.js';
import { sanitizeField } from './ansi.js';
import { log } from './diagnostics.js';
import { controlPipeDetached } from './control.js';
import { statsSnapshotName } from './local-stats.js';
import { tmuxPanePipeActive } from './tmux.js';

const POLL_INTERVAL_MS = 200;
const READ_CHUNK_BYTES = 16384;
const FILE_WAIT_TIMEOUT_MS = 60_000;
const FILE_WAIT_POLL_MS = 1_000;
/** Re-reads of a rotated log that still has no complete line before giving up. */
const ROTATION_RETRY_LIMIT = 3;
/** Leading bytes of the log remembered to recognise an in-place rewrite. */
const HEAD_FINGERPRINT_BYTES = 256;
/** `stats/watch-<session>.json` (or the shared `stats/watch.json`) is rewritten every 30 s; two missed writes mean the publisher is gone. */
const PUBLISHER_STALE_MS = 60_000;
const SNAPSHOT_STALE_REASON = 'stale or missing publisher snapshot (stats/watch-<session>.json or stats/watch.json)';
const SNAPSHOT_OTHER_SESSION_REASON = 'the publisher snapshot is attributed to another session';
const PATTERN_DRIFT_REASON = 'input is flowing but no pattern matches — the monitored CLI output format may have drifted';
const SNAPSHOT_NO_PID_REASON = 'the publisher snapshot has no pid';
const NO_PIPE_REASON = 'the tmux session is alive but no pipe-pane is open on its pane, so no input can ever reach the watcher — re-run pluk attach';
const NO_HOST_PIPE_REASON = 'the session host is alive but has no pipe open, so no input can ever reach the watcher — re-run pluk attach';
/**
 * How often the stall loop re-reads the publisher snapshot for the pattern-set
 * degradation checks ({@link Subscriber.publisherDegradedReason}): the
 * publisher rewrites the snapshot every 30 s, so this only bounds how soon
 * after a rewrite a degraded set is noticed. Pure small-file reads, the same
 * rate the session-less pipe's stall monitor polls its own counters (#793).
 */
const DEGRADATION_CHECK_INTERVAL_MS = 1_000;
/**
 * The publisher snapshot fields the stall checks read from
 * `stats/watch-<session>.json` (falling back to the shared
 * `stats/watch.json`): the liveness and counter keys every check shares, plus
 * the pattern-set provenance keys `pluk watch` publishes (#621) —
 * `detectorsDisabled` (detectors whose regex failed to compile),
 * `patternsSource` (which set is classifying) and `patternsRequested`
 * (whether a `--patterns-dir` was passed, without which a fallback cannot be
 * told from a legitimately bundled set, #869).
 */
type PublisherSnapshot = {
  pid?: unknown;
  updated_at?: unknown;
  session?: unknown;
  linesSeen?: unknown;
  framesPolled?: unknown;
  patternMatches?: unknown;
  detectorsDisabled?: unknown;
  patternsSource?: unknown;
  patternsRequested?: unknown;
} & Partial<Record<PublisherHealthCounter, unknown>>;
/**
 * Failed capture polls in an unbroken run before `captureFailures` counts as a
 * dead publisher. The run only grows across snapshot reads in which nearly
 * every polled frame failed ({@link CAPTURE_FAILURE_RATIO}) and resets as soon
 * as a read shows the watcher polling successfully, so scattered transient
 * failures over a long idle window never add up; a watcher that truly cannot
 * read its pane fails every poll and crosses this within seconds.
 */
const CAPTURE_FAILURE_RISE_MIN = 10;
/** Share of the polls between two snapshot reads that must have failed for the interval to extend the failure run. */
const CAPTURE_FAILURE_RATIO = 0.9;
/**
 * Watcher health counters whose steady rise means no events can flow even
 * though the watcher process itself stays alive: its tmux capture keeps
 * throwing (`captureFailures`), its event sink keeps throwing (`emitErrors`),
 * its classifier keeps throwing (`classifyErrors`), its input stream keeps
 * erroring (`inputErrors`), its output survival guards keep swallowing faults
 * (`outputErrors`, #587), or its session log can no longer be rotated
 * (`logRotationFailures` — the log grows without bound past
 * `PLUK_LOG_MAX_BYTES`).
 */
const PUBLISHER_HEALTH_COUNTERS = ['captureFailures', 'emitErrors', 'classifyErrors', 'inputErrors', 'outputErrors', 'logRotationFailures'] as const;
type PublisherHealthCounter = (typeof PUBLISHER_HEALTH_COUNTERS)[number];
const RISING_REASONS: Record<PublisherHealthCounter, string> = {
  captureFailures: 'its capture-mode watcher cannot read the tmux pane',
  emitErrors: 'its event sink keeps throwing',
  classifyErrors: 'its classifier keeps throwing',
  inputErrors: 'its input stream keeps erroring',
  outputErrors: 'its output survival guards keep swallowing faults',
  logRotationFailures: 'its session log can no longer be rotated and grows without bound',
};

/**
 * Bounded aggregate health counters for one subscriber: fixed categories
 * only, no session names or event payloads.
 */
export interface SubscriberStats extends SubscriberRotationStats {
  /** Non-blank lines read from the log file. */
  linesRead: number;
  /** Lines that were not a well-formed pluk event and were skipped. */
  malformedLines: number;
  /**
   * Well-formed events skipped because their envelope schema version (`v`) is
   * newer than this build understands — a newer `pluk watch` sharing the run
   * dir. The subscriber warns once on stderr and keeps tailing.
   */
  unknownVersionLines: number;
  /** Well-formed events dropped by the --filter set. */
  eventsFiltered: number;
  /** Events emitted to listeners. */
  eventsEmitted: number;
  /**
   * Delivery lag: bytes written to the log but not yet read, sampled when
   * the snapshot is taken (the 30 s stats tick and every `--diagnostics`
   * line). 0 when caught up; null before the tail has started or when the
   * log cannot be stat'd. A subscriber that stays alive but perpetually
   * behind the writer is otherwise indistinguishable from a healthy one —
   * every other counter keeps advancing while events are delivered
   * arbitrarily late.
   */
  bytesBehindTail: number | null;
}

export interface SubscriberOptions {
  session: string;
  runDir?: string;
  filter?: PlukEventType[];
  fromBeginning?: boolean;
  verbose?: boolean;
  /** How long start() waits for the log file to appear. Defaults to 60s. */
  fileWaitTimeoutMs?: number;
  /**
   * Report an error when no bytes arrive for this long and the publisher's
   * `stats/watch-<session>.json` (falling back to the shared
   * `stats/watch.json`) is stale or its pid is not running, or the publisher
   * is discarding its input (rising capture/emit/classify/input errors, or
   * input flowing while no pattern matches for a further full stall window,
   * unlike the error counters, where one rise between reads is enough), or
   * the session is alive with no pipe open, as reported by its control-socket
   * host or, when it has none running, by tmux (a stream-mode watcher stays
   * fresh and error-free in that state, yet no input can ever reach it) — or
   * when lines keep arriving for this long but none are well-formed pluk
   * events (`malformedLines` rising: a corrupt or interleaved log), or when
   * every arriving line is from a newer schema version
   * (`unknownVersionLines` rising with no well-formed event this build can
   * read in between: the subscriber is older than the watcher writing the
   * log), or when the publisher's snapshot shows a degraded pattern set —
   * `detectorsDisabled` above 0, or a `patternsSource` fallback from a
   * `--patterns-dir` the snapshot says was requested — that has persisted
   * for this long, judged on its own tick whether or not bytes are arriving
   * (a busy session never reaches the silence-gated checks, #869). Off by
   * default.
   */
  stallAfterMs?: number;
  /**
   * Report an error and stop the tail when a log rotation gets ahead of the
   * subscriber: its last delivered line is no longer in the kept tail, so the
   * lines in between were never delivered (`rotationGaps` rises). Off by
   * default.
   */
  exitOnRotationGap?: boolean;
  /**
   * Report an error and stop the tail when `bytesBehindTail` stays above this
   * many bytes for {@link exitOnLagSustainMs} without dropping back to it:
   * the subscriber is alive but draining slower than the writer, so events
   * are delivered ever later until the lag passes the kept rotation tail and
   * becomes loss. A null reading (tail not started, log not stat-able) never
   * counts. Off by default.
   */
  exitOnLagBytes?: number;
  /** How long the lag must stay above {@link exitOnLagBytes} to breach; defaults to 30 s. */
  exitOnLagSustainMs?: number;
}

/** Default window the lag must stay above `--exit-on-lag` before it breaches. */
export const LAG_SUSTAIN_MS = 30_000;

export class Subscriber extends EventEmitter {
  private session: string;
  private runDir: string;
  private filterSet: Set<PlukEventType> | null;
  private fromBeginning: boolean;
  private aborted = false;
  private verbose: boolean;
  private fileWaitTimeoutMs: number;
  private stallAfterMs: number | undefined;
  private exitOnRotationGap: boolean;
  private exitOnLagBytes: number | undefined;
  private exitOnLagSustainMs: number;
  /** When the lag first rose above the threshold in the current unbroken run; undefined while at or below it. */
  private lagSince: number | undefined;
  private counters: Omit<SubscriberStats, 'bytesBehindTail'> = { linesRead: 0, malformedLines: 0, unknownVersionLines: 0, eventsFiltered: 0, eventsEmitted: 0, logRotations: 0, rotationGaps: 0 };
  /**
   * The tail's current byte offset into the log, null until the tail
   * starts. Mirrors the local `position` of {@link start} so {@link stats}
   * can sample the delivery lag at any time.
   */
  private readPosition: number | null = null;
  private eventCount = 0;
  /**
   * Last non-blank line consumed — the resume marker after a rotation. When
   * tailing an existing log without fromBeginning it is seeded with the last
   * complete line already in the file, so a rotation before the first new
   * line does not replay the kept tail.
   */
  private lastLine = '';
  /**
   * Values of the {@link PUBLISHER_HEALTH_COUNTERS} from the previous
   * publisher snapshot read, to spot a publisher that keeps failing at one
   * stage of its pipeline.
   */
  private lastPublisherCounters: Partial<Record<PublisherHealthCounter, number>> = {};
  /** Failed polls in the current unbroken run of all-failing snapshot intervals; reset by a healthy interval or by data arriving. */
  private captureFailureRun = 0;
  /** `framesPolled` from the previous snapshot read, to turn the `captureFailures` delta into a failure rate. */
  private lastFramesPolled: number | undefined;
  /** `linesSeen` from the previous publisher snapshot read, to spot input that keeps flowing while nothing classifies. */
  private lastLinesSeen: number | undefined;
  /** Total detector matches from the previous publisher snapshot read, to spot a pattern set that no longer fits the CLI. */
  private lastPatternMatches: number | undefined;
  /** When input first advanced against a flat match total; cleared once matches rise. Drift must persist a further stall window before it counts. */
  private driftSince: number | undefined;
  /** `updated_at` of the last snapshot the drift check judged, so a re-read of the same snapshot is not mistaken for idle input. */
  private lastSnapshotAt: number | undefined;
  /** When the pattern-set degradation check last read the publisher snapshot; 0 forces the first check on the loop's first poll. */
  private degradationCheckedAt = 0;
  /** First observation of a degraded pattern set in a fresh publisher snapshot; undefined while the set is healthy or unreadable. */
  private degradedSince: number | undefined;
  /** `updated_at` of the last snapshot the degradation check judged, so a re-read of the same snapshot is not a new observation of the degradation. */
  private lastProvenanceSnapshotAt: number | undefined;
  /**
   * `updated_at` of the last snapshot the pane-pipe check queried tmux for.
   * The check runs at most once per snapshot: a live publisher rewrites it
   * every 30 s, so a detached pipe is still caught within one cadence, while
   * a healthy quiet session — the steady state of a supervised idle agent —
   * does not spawn tmux on every 200 ms poll of the stall window.
   */
  private pipeCheckedSnapshotAt: number | undefined;
  /**
   * Set when a rotation re-read found no complete line yet: the next bytes
   * that show up must go through the resume path again so the kept tail is
   * still checked against {@link lastLine} rather than replayed from byte 0.
   */
  private resumePending = false;
  /** First bytes of the log as last seen; a change while tailing means it was rewritten. */
  private head: Buffer = Buffer.alloc(0);
  /**
   * Wall-clock of the first and the most recent malformed (non-pluk-event)
   * line consumed since the last well-formed event line, 0 when there is none.
   * Lines that keep arriving without ever being pluk events silently drop any
   * events they carry; a single stray line followed by silence is not that.
   */
  private malformedFirstAt = 0;
  private malformedLastAt = 0;
  /**
   * Wall-clock of the first and the most recent newer-schema line consumed
   * since the last well-formed event line this build could read, 0 when
   * there is none. Newer-version lines that keep arriving with no readable
   * event between them silently drop every event they carry (the subscriber
   * is older than the watcher writing the log); skipped lines interleaved
   * with readable ones — a bump's overlap window — are not that.
   */
  private unknownFirstAt = 0;
  private unknownLastAt = 0;
  /** Schema version of the most recently skipped newer line, for the breach message. */
  private skippedVersion = 0;

  /** Snapshot of the health counters accumulated so far, plus the delivery lag sampled now. */
  stats(): SubscriberStats {
    return { ...this.counters, bytesBehindTail: this.sampleBytesBehindTail() };
  }

  /**
   * Bytes written to the log but not yet read: the log's current size minus
   * the tail's read position, sampled at call time. Null before the tail
   * has started or when the log cannot be stat'd (deleted mid-tail, run dir
   * gone): no lag reading is better than a wrong one.
   */
  private sampleBytesBehindTail(): number | null {
    if (this.readPosition === null) return null;
    try {
      // An in-place rotation can leave the file momentarily shorter than
      // the stale offset; that is caught up, not negative lag.
      return Math.max(0, statSync(this.logFile).size - this.readPosition);
    } catch {
      return null;
    }
  }

  constructor(opts: SubscriberOptions) {
    super();
    // The session becomes a path segment of logFile — reject anything that
    // could traverse out of the private run dir (e.g. "../../etc/foo").
    validateSessionName(opts.session);
    this.session = opts.session;
    this.runDir = resolveRunDir(opts.runDir);
    this.filterSet = opts.filter ? new Set(opts.filter) : null;
    this.fromBeginning = opts.fromBeginning ?? false;
    this.verbose = opts.verbose ?? false;
    this.fileWaitTimeoutMs = opts.fileWaitTimeoutMs ?? FILE_WAIT_TIMEOUT_MS;
    this.stallAfterMs = opts.stallAfterMs;
    this.exitOnRotationGap = opts.exitOnRotationGap ?? false;
    this.exitOnLagBytes = opts.exitOnLagBytes;
    this.exitOnLagSustainMs = opts.exitOnLagSustainMs ?? LAG_SUSTAIN_MS;
  }

  /**
   * Returns a breach message once the delivery lag has stayed above the
   * `exitOnLagBytes` threshold for the sustain window, else null. Any reading
   * at or below the threshold, or no reading, restarts the window.
   */
  private lagBreach(now: number): string | null {
    if (this.exitOnLagBytes === undefined) return null;
    const lag = this.sampleBytesBehindTail();
    if (lag === null || lag <= this.exitOnLagBytes) {
      this.lagSince = undefined;
      return null;
    }
    this.lagSince ??= now;
    if (now - this.lagSince < this.exitOnLagSustainMs) return null;
    return `Subscriber for ${this.session} is ${lag} bytes behind the log tail (above --exit-on-lag=${this.exitOnLagBytes}) for ${Math.round((now - this.lagSince) / 1000)}s — events are delivered late and lines are lost once the lag passes the kept rotation tail; consume faster or restart the consumer`;
  }

  private log(msg: string): void {
    if (this.verbose) {
      log('info', msg, '[pluk:sub]');
    }
  }

  /** Emits 'error' only if someone listens; an unlistened 'error' would throw and crash the host. */
  reportError(err: unknown): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err);
    } else {
      log('error', err instanceof Error ? err.message : String(err), '[pluk:sub]');
    }
  }

  get logFile(): string {
    return join(this.runDir, 'logs', `${this.session}.jsonl`);
  }

  async start(): Promise<void> {
    const path = this.logFile;
    this.log(`waiting for log file: ${path}`);

    const deadline = Date.now() + this.fileWaitTimeoutMs;
    // A log that did not exist at start holds only new lines: read all of it.
    let fromStart = this.fromBeginning;
    while (!this.aborted) {
      try {
        const info = await stat(path);
        this.log(`log file found (${info.size} bytes)`);
        break;
      } catch {
        fromStart = true;
        this.log('log file not there yet');
        if (Date.now() > deadline) {
          this.reportError(new Error(`Timeout waiting for ${path}`));
          return;
        }
        await sleep(FILE_WAIT_POLL_MS);
      }
    }

    if (this.aborted) return;

    const fh = await open(path, 'r');
    try {
      if (!fromStart) {
        const info = await fh.stat();
        await fh.read({ position: info.size, buffer: Buffer.alloc(0) });
      }

      let position = fromStart ? 0 : (await fh.stat()).size;
      let partial = '';
      // Holds an incomplete multi-byte sequence across read boundaries.
      let decoder = new StringDecoder('utf8');
      this.head = await readHead(fh);
      if (!fromStart && position > 0) position = await this.seedResumeMarker(fh, position);
      this.readPosition = position;
      let lastDataAt = Date.now();
      this.log(`tailing from position ${position}${this.filterSet ? ` (filter: ${[...this.filterSet].join(',')})` : ''}`);

      while (!this.aborted) {
        // A degraded pattern set is the one breach a busy session never
        // reaches: the publisher checks below are gated on the log having
        // been silent for a whole stall window, and the drift check needs
        // the *total* match count flat, so surviving detectors keep a
        // partially degraded set reading green (#869). The publisher does
        // publish the degradation (detectorsDisabled, patternsSource, #621);
        // judge it on its own tick, whether or not bytes are arriving.
        if (this.stallAfterMs !== undefined && Date.now() - this.degradationCheckedAt >= DEGRADATION_CHECK_INTERVAL_MS) {
          this.degradationCheckedAt = Date.now();
          const degradedReason = await this.publisherDegradedReason(Date.now());
          if (degradedReason !== null) {
            this.reportError(new Error(degradedReason));
            return;
          }
        }
        // A log that keeps receiving lines none of which are pluk events is
        // the log-content equivalent of a rising publisher health counter:
        // the publisher stays healthy (its snapshot counters are flat) and
        // bytes keep flowing (so the silence stall below never fires), yet
        // no event reaches consumers. Breach it on the same error-exit path.
        if (this.stallAfterMs !== undefined && this.logCorruptFor(this.stallAfterMs)) {
          this.reportError(new Error(`No well-formed pluk events for ${Math.round((Date.now() - this.malformedFirstAt) / 1000)}s while lines kept arriving for ${this.session} (${this.counters.malformedLines} malformed lines skipped — rising malformedLines: the log is corrupt or interleaved by another writer)`));
          return;
        }
        // A log whose arriving lines are all from a newer schema version is
        // the version-skew sibling of the corrupt log above: the publisher
        // stays healthy, bytes keep flowing (so the silence stall never
        // fires) and every line parses (so malformedLines stays flat — the
        // version is read before envelope validation), yet no event reaches
        // consumers because this build skips each one. Breach it on the same
        // error-exit path.
        if (this.stallAfterMs !== undefined && this.versionSkewFor(this.stallAfterMs)) {
          this.reportError(new Error(`No well-formed pluk events for ${Math.round((Date.now() - this.unknownFirstAt) / 1000)}s while newer-schema lines kept arriving for ${this.session} (${this.counters.unknownVersionLines} lines skipped with schema version v=${this.skippedVersion}, this pluk reads v=${EVENT_VERSION} — rising unknownVersionLines: the subscriber is older than the watcher writing the log; upgrade pluk to read them)`));
          return;
        }
        // A lagging subscriber reads bytes on every poll, so neither the
        // silence stall nor the rotation-gap exit sees it until lines are
        // already lost; breach the sustained lag before that conversion.
        const lagMessage = this.lagBreach(Date.now());
        if (lagMessage !== null) {
          this.reportError(new Error(lagMessage));
          return;
        }
        // Rotation rewrites the file in place, so a kept tail larger than our
        // offset never shrinks the file below it: a size check alone would
        // read mid-way through the new tail. Detect the rewrite by identity.
        if (position > 0 && !this.resumePending && (await this.headChanged(fh))) {
          this.log('log file head changed; resuming after rotation');
          ({ position, partial, decoder } = await this.resumeAfterRotation(fh));
          continue;
        }
        const buf = Buffer.alloc(READ_CHUNK_BYTES);
        const { bytesRead } = await fh.read(buf, 0, buf.length, position);

        if (bytesRead === 0) {
          // `pluk watch` rotates the log in place (truncate + rewrite of the
          // last N lines), so the file can shrink below our offset. A read
          // at a stale offset returns nothing forever and the tail silently
          // stalls — every later event, including the ones a rationguard
          // watcher exists to catch, is lost with no error. Detect the
          // shrink and resume from the kept tail, skipping lines already
          // delivered.
          const size = (await fh.stat()).size;
          if (size < position) {
            this.log(`log file shrank (${position} → ${size} bytes); resuming after rotation`);
            ({ position, partial, decoder } = await this.resumeAfterRotation(fh));
            continue;
          }
          if (this.stallAfterMs !== undefined && Date.now() - lastDataAt >= this.stallAfterMs) {
            const deadReason = await this.publisherDeadReason();
            if (deadReason !== null) {
              this.reportError(new Error(`No new data for ${Math.round((Date.now() - lastDataAt) / 1000)}s and the publisher for ${this.session} is not running (${deadReason})`));
              return;
            }
          }
          await sleep(POLL_INTERVAL_MS);
          continue;
        }
        lastDataAt = Date.now();
        // Data is flowing, so the publisher can poll its pane: forget any
        // failure baseline so old, recovered failures never count toward a
        // later stall.
        this.lastPublisherCounters = {};
        this.captureFailureRun = 0;
        this.lastFramesPolled = undefined;

        if (this.resumePending) {
          ({ position, partial, decoder } = await this.resumeAfterRotation(fh));
          continue;
        }

        // The head check above and this read are not atomic: a rotation
        // landing between them leaves a chunk of the new file read at a stale
        // offset, mid-way through the kept tail. Discard it — the resume path
        // replays from the last consumed line, so nothing is lost.
        if (position > 0 && (await this.headChanged(fh))) {
          this.log('log file head changed during read; resuming after rotation');
          ({ position, partial, decoder } = await this.resumeAfterRotation(fh));
          continue;
        }

        // The first chunk read from offset 0 is the head: fingerprint it from
        // the same read so no rotation can slip in between the data and the
        // head check (a lazily adopted head would baseline the rotated file).
        if (position === 0 && this.head.length === 0) {
          this.head = Buffer.from(buf.subarray(0, Math.min(bytesRead, HEAD_FINGERPRINT_BYTES)));
        }
        position += bytesRead;
        this.readPosition = position;
        const chunk = partial + decoder.write(buf.subarray(0, bytesRead));
        const lines = chunk.split('\n');
        partial = lines.pop() ?? '';

        for (const line of lines) this.consumeLine(line);
      }
    } finally {
      await fh.close();
    }
  }

  // mutation-shard-cut: mutation.yml splits this file into two Stryker shards after this line.
  /**
   * Re-read a rotated log from the start and deliver only what follows the
   * last line this subscriber already consumed. Rotation keeps the newest N
   * lines, so that line is normally still present; if it is not (the
   * subscriber lagged by more than N lines) everything in the file is newer
   * than anything delivered, and it is all replayed.
   *
   * A file with no complete line yet is treated as a rotation still in
   * progress: it is re-read a bounded number of times, and if it is still
   * empty the resume is deferred until content appears, so the kept tail is
   * never replayed from byte 0 without the marker check. A read that the file
   * shrank or was rewritten under (a cross-process rotation not yet truncated)
   * is retried the same bounded number of times.
   *
   * The marker is the last consumed line, or — if nothing was consumed yet —
   * the line seeded by {@link seedResumeMarker} at start-up.
   */
  private async resumeAfterRotation(fh: FileHandle): Promise<{ position: number; partial: string; decoder: StringDecoder }> {
    let position: number;
    let text: Buffer;
    for (let attempt = 0; ; attempt++) {
      this.head = await readHead(fh);
      ({ position, text } = await readFromStart(fh));
      if (attempt >= ROTATION_RETRY_LIMIT || this.aborted) break;
      await sleep(POLL_INTERVAL_MS);
      // A rotation in another process writes the kept tail over the old bytes
      // and truncates last, so a read inside that window ends with leftover
      // old bytes. Accept it only once the file is still at least as long as
      // what was read and its head is unchanged.
      if (text.includes('\n') && (await fh.stat()).size >= position && !(await this.headChanged(fh))) break;
    }
    this.readPosition = position;

    const decoder = new StringDecoder('utf8');
    const lines = decoder.write(text).split('\n');
    const partial = lines.pop() ?? '';
    this.resumePending = lines.length === 0;
    if (this.resumePending) {
      this.log('rotated log has no complete line yet; deferring resume');
      return { position, partial: '', decoder: new StringDecoder('utf8') };
    }
    const marker = this.lastLine ? lines.lastIndexOf(this.lastLine) : -1;
    this.counters.logRotations++;
    const gap = this.lastLine !== '' && marker === -1;
    if (gap) this.counters.rotationGaps++;
    for (const line of lines.slice(marker + 1)) this.consumeLine(line);
    if (gap && this.exitOnRotationGap) {
      // The kept tail has been delivered above; the lines between the last
      // delivered one and it are gone for good. Breach instead of tailing on:
      // a supervisor can restart the consumer — `--from-beginning` replays
      // the whole log — or alert on the loss.
      this.aborted = true;
      this.reportError(new Error(`Rotation gap on ${this.session}: the last delivered line is no longer in the kept tail, so the lines between it and the tail were never delivered (rotationGaps=${this.counters.rotationGaps}). Restart the subscriber with --from-beginning to replay the log, or consume faster / raise PLUK_LOG_KEEP_LINES`));
    }
    return { position, partial, decoder };
  }

  /**
   * Seed {@link lastLine} with the last complete (newline-terminated)
   * non-blank line in the first `size` bytes, without consuming or emitting
   * anything. Reads only the final chunk unless it holds fewer than two
   * newlines (a mid-file chunk needs one to cut the leading partial line and
   * one to terminate a complete line). Returns the byte offset after the last
   * newline, so an unfinished final line is read in full once completed.
   */
  private async seedResumeMarker(fh: FileHandle, size: number): Promise<number> {
    let start = Math.max(0, size - READ_CHUNK_BYTES);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    let tail: Buffer = buf.subarray(0, bytesRead);
    if (start > 0 && tail.indexOf(0x0a) === tail.lastIndexOf(0x0a)) {
      tail = (await readFromStart(fh)).text.subarray(0, size);
      start = 0;
    }
    const position = start + tail.lastIndexOf(0x0a) + 1;
    const lines = tail.toString('utf8').split('\n');
    lines.pop();
    // The first line of a mid-file chunk may be cut; only trust it when the chunk starts at byte 0.
    if (start > 0) lines.shift();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].trim()) {
        this.lastLine = lines[i];
        break;
      }
    }
    return position;
  }

  /**
   * Reads and validates the publisher snapshot the stall checks judge: the
   * session's own `stats/watch-<session>.json`, falling back to the shared
   * `stats/watch.json` when no per-session snapshot exists (a publisher too
   * old to write one — the shared file keeps today's whole-run-dir
   * semantics, #575). A snapshot that cannot be read or parsed, is
   * attributed to another session, or is older than
   * {@link PUBLISHER_STALE_MS} returns the reason it is unusable, so the
   * silence-gated checks report it while {@link publisherDegradedReason}
   * treats the same conditions as no evidence: a dead publisher is the
   * silence stall's breach, not the degradation check's.
   */
  private async readPublisherSnapshot(): Promise<{ snap: PublisherSnapshot; updated: number } | { error: string }> {
    let raw: string;
    try {
      raw = await readFile(join(this.runDir, 'stats', statsSnapshotName('watch', this.session)), 'utf8');
    } catch (err) {
      // An unreadable per-session snapshot counts as dead, like the shared one.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { error: SNAPSHOT_STALE_REASON };
      // No per-session snapshot: an older publisher only writes the shared file.
      try {
        raw = await readFile(join(this.runDir, 'stats', statsSnapshotName('watch')), 'utf8');
      } catch {
        return { error: SNAPSHOT_STALE_REASON };
      }
    }
    let snap: PublisherSnapshot;
    try {
      snap = JSON.parse(raw);
    } catch {
      return { error: SNAPSHOT_STALE_REASON };
    }
    if (typeof snap.session === 'string' && snap.session !== this.session) return { error: SNAPSHOT_OTHER_SESSION_REASON };
    const updated = typeof snap.updated_at === 'string' ? Date.parse(snap.updated_at) : NaN;
    if (!Number.isFinite(updated) || Date.now() - updated > PUBLISHER_STALE_MS) return { error: SNAPSHOT_STALE_REASON };
    return { snap, updated };
  }

  /**
   * True when the publisher snapshot for this session is missing, stale, names
   * a pid that is not running, or shows a watcher whose
   * {@link PUBLISHER_HEALTH_COUNTERS} keep rising: a capture watcher that can no
   * longer see its pane (`captureFailures`), an event sink that throws
   * (`emitErrors`), a classifier that throws (`classifyErrors`), a broken
   * input stream (`inputErrors`), output survival guards that swallow faults
   * (`outputErrors`, #587), or a session log that can no longer be rotated
   * (`logRotationFailures`); in every case either no events will flow or the
   * log's size objective is breached. It also
   * fails when input keeps flowing while the total detector match count stays
   * flat across snapshots for a further stall window (a monitored CLI changed
   * its output format, so the bundled patterns match nothing and the log goes
   * silent while the publisher stays fresh, live and error-free). Anything
   * unreadable counts as dead: the caller only asks after the log has already
   * been silent for the stall window. Finally, with the snapshot otherwise
   * healthy, it fails when the session is alive with no pipe open, as
   * reported by its control-socket host or, when it has none running, by tmux
   * ({@link publisherPipeDetached}): a stream-mode watcher is
   * healthy-but-inputless in that state, so the log would stay silent forever
   * with every check above green.
   *
   * The session's own `stats/watch-<session>.json` is preferred: the shared
   * `stats/watch.json` is replaced by every watcher in the run dir, so a live
   * sibling watcher would otherwise mask a dead publisher (#575). A snapshot
   * attributed to a different session is no evidence for this one. With no
   * per-session snapshot (a publisher too old to write one) the shared file
   * keeps today's whole-run-dir semantics.
   */
  private async publisherDeadReason(): Promise<string | null> {
    const read = await this.readPublisherSnapshot();
    if ('error' in read) return read.error;
    const { snap, updated } = read;
    if (typeof snap.pid !== 'number') return SNAPSHOT_NO_PID_REASON;
    try {
      process.kill(snap.pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') return `pid ${snap.pid} is not running`;
    }
    let rising: string | null = null;
    for (const key of PUBLISHER_HEALTH_COUNTERS) {
      const value = snap[key];
      if (typeof value !== 'number') continue;
      const previous = this.lastPublisherCounters[key];
      this.lastPublisherCounters[key] = value;
      if (key === 'captureFailures') {
        // Judge the failure rate per interval, not a running total: only an
        // unbroken run of (nearly) all-failing intervals is a dead pane.
        const frames = typeof snap.framesPolled === 'number' ? snap.framesPolled : undefined;
        const previousFrames = this.lastFramesPolled;
        this.lastFramesPolled = frames;
        if (previous !== undefined) {
          const failed = value - previous;
          const polled = frames !== undefined && previousFrames !== undefined ? frames - previousFrames : undefined;
          if (failed > 0) {
            if (polled === undefined || failed >= polled * CAPTURE_FAILURE_RATIO) this.captureFailureRun += failed;
            else this.captureFailureRun = 0;
          } else if (polled !== undefined && polled > 0) {
            this.captureFailureRun = 0;
          }
        }
        if (this.captureFailureRun < CAPTURE_FAILURE_RISE_MIN) continue;
      }
      if (previous === undefined || value <= previous || rising !== null) continue;
      rising = `${key} still rising in the publisher snapshot — ${RISING_REASONS[key]}`;
    }
    // Pattern drift: input advances between two snapshots while the total
    // match count does not: the classifier runs fine but no pattern fits
    // this CLI any more, so no event will ever flow. The match total, not
    // the miss count, carries the check: arbitrary tool output legitimately
    // matches no detector, so only a flat total *with* advancing input is
    // a breach. Missing counters (an older publisher) leave the previous
    // values in place and never fire. The breach must also be sustained for
    // a stall window, so a brief burst of unmatched output stays green. A
    // new snapshot showing input standing still ends the burst and clears
    // the clock, so two bursts separated by a quiet gap never add up.
    const matches = sumPatternMatches(snap.patternMatches);
    if (matches !== undefined) {
      const previousMatches = this.lastPatternMatches;
      this.lastPatternMatches = matches;
      const previousLines = this.lastLinesSeen;
      const lines = typeof snap.linesSeen === 'number' ? snap.linesSeen : undefined;
      this.lastLinesSeen = lines;
      const freshSnapshot = updated !== this.lastSnapshotAt;
      this.lastSnapshotAt = updated;
      // Only stream-mode `linesSeen` proves input arrived. Capture-mode
      // `framesPolled` rises on every poll tick whether or not the pane
      // changed, so a parked agent on a screen no detector matches would
      // look like drift; capture mode is therefore never judged for drift.
      const inputAdvanced = lines !== undefined && previousLines !== undefined && lines > previousLines;
      if (previousMatches !== undefined && matches !== previousMatches) {
        this.driftSince = undefined;
      } else if (previousMatches !== undefined && inputAdvanced) {
        // A long tool run can emit plenty of output that matches no detector
        // while the publisher is healthy, so a single flat interval is not
        // proof: input must still be advancing against the flat total a
        // full stall window after the drift was first seen (on top of the
        // silence that got us here) before it counts.
        const now = Date.now();
        this.driftSince ??= now;
        if (now - this.driftSince >= (this.stallAfterMs ?? 0)) rising ??= PATTERN_DRIFT_REASON;
      } else if (freshSnapshot) {
        this.driftSince = undefined;
      }
    }
    // The one dependency every check above skips: the pipe-pane itself. A
    // detached (or never-installed) pipe leaves the watcher perfectly healthy
    // — fresh snapshot, live pid, flat counters, no drift (drift needs
    // *advancing* input) — while no input can ever arrive, so the silence
    // stall would poll green forever (#695). Only ask once the snapshot is
    // otherwise healthy, and only a positive answer from the session's host
    // (its control socket, else tmux) counts.
    if (rising === null && updated !== this.pipeCheckedSnapshotAt) {
      this.pipeCheckedSnapshotAt = updated;
      return this.publisherPipeDetached(snap);
    }
    return rising;
  }

  /**
   * The breach reason when the publisher's snapshot shows it classifying
   * with a degraded pattern set that has persisted for the whole stall
   * window, else null: `detectorsDisabled` above 0 (that many detectors'
   * regexes failed to compile, so events of their type are never emitted
   * while every other objective stays green — the log stays fresh and busy,
   * the pid is live, every failure counter is flat), or a `patternsSource`
   * fallback from a `--patterns-dir` the snapshot says was requested
   * (`patternsRequested`, without which a bundled set cannot be told from a
   * fallback). Both fields have been published since #621, but the fallback
   * warning goes to stderr, which tmux pipe-pane discards, so the snapshot
   * is the only durable signal — and until #869 nothing automated read it
   * on the session'd path. Mirrors the session-less pipe's stall monitor
   * (#793): the degradation is fixed for the life of the watcher, so the
   * stall window is the supervisor's restart debounce, and a snapshot that
   * stops showing it (a restarted, repaired watcher) clears the clock.
   *
   * Only a fresh, newly rewritten snapshot counts as an observation, so a
   * file a dead publisher left behind never accumulates evidence — that
   * publisher is the silence stall's breach — and an unreadable or stale
   * snapshot proves nothing either way.
   */
  private async publisherDegradedReason(now: number): Promise<string | null> {
    const read = await this.readPublisherSnapshot();
    if ('error' in read) return null;
    const { snap, updated } = read;
    if (updated === this.lastProvenanceSnapshotAt) return null;
    this.lastProvenanceSnapshotAt = updated;
    const disabled = typeof snap.detectorsDisabled === 'number' ? snap.detectorsDisabled : undefined;
    const source = typeof snap.patternsSource === 'string' ? snap.patternsSource : undefined;
    const fallback = snap.patternsRequested === true && source !== undefined && source !== 'patterns-dir';
    if ((disabled === undefined || disabled <= 0) && !fallback) {
      this.degradedSince = undefined;
      return null;
    }
    this.degradedSince ??= now;
    if (now - this.degradedSince < (this.stallAfterMs ?? 0)) return null;
    if (disabled !== undefined && disabled > 0) {
      return `the publisher for ${this.session} is classifying with a degraded pattern set (detectorsDisabled=${disabled} in its snapshot) — those detectors never match, so events of their type are never emitted while every other objective stays green`;
    }
    return `the publisher for ${this.session} fell back to the ${source} pattern set although --patterns-dir was given (patternsSource='${source}') — the configured set is not the one classifying, so events only its detectors would catch are missed`;
  }

  /**
   * The breach reason when the session has no pipe open while the publisher
   * snapshot describes a stream-mode watcher, else null: no input can ever
   * reach it, so for delivery purposes the publisher is dead even though it
   * keeps republishing a fresh, healthy snapshot. As for the MONITORING
   * column of `pluk sessions` (`no-pipe`), a live control socket is asked in
   * preference to a tmux session of the same name.
   *
   * A capture-mode watcher (`framesPolled` above zero) is exempt: it polls
   * `tmux capture-pane` and never has a pipe-pane, so a missing pipe is its
   * healthy state, not a breach. A control host that does not answer proves
   * nothing, and tmux is not asked in its place. A query tmux cannot answer —
   * no tmux installed, no such session, a wedged server after the query
   * timeout — throws and proves nothing (a gone session already breaches the
   * freshness and liveness objectives once the watcher's EOF'd stdin ends
   * it), so only a live session reported as unpiped counts.
   */
  private publisherPipeDetached(snap: { framesPolled?: unknown }): string | null {
    if (typeof snap.framesPolled === 'number' && snap.framesPolled > 0) return null;
    try {
      const hostDetached = controlPipeDetached(this.session, this.runDir);
      if (hostDetached !== undefined) return hostDetached ? NO_HOST_PIPE_REASON : null;
      return tmuxPanePipeActive(this.session) ? null : NO_PIPE_REASON;
    } catch {
      return null;
    }
  }

  /**
   * True when malformed lines have been arriving, with no well-formed pluk
   * event line between them, for the whole stall window and one arrived
   * within the last window: lines keep arriving but none of them are pluk
   * events (a corrupt log, or a second writer interleaving it), so every event
   * they might carry is dropped with no other signal — the publisher can be
   * perfectly healthy and the log never goes silent. A stray malformed line
   * followed by silence is not a breach (the silence stall covers a dead
   * publisher; a healthy quiet one must not trip it).
   */
  private logCorruptFor(ms: number): boolean {
    if (this.malformedFirstAt === 0) return false;
    const now = Date.now();
    return now - this.malformedFirstAt >= ms && now - this.malformedLastAt < ms;
  }

  /**
   * True when newer-schema lines have been arriving, with no well-formed
   * event line this build can read between them, for the whole stall window
   * and one arrived within the last window: the subscriber is older than the
   * watcher writing the log, so every event those lines carry is dropped
   * while the publisher stays healthy and the log never goes silent. A
   * readable event between the skips — a bump's overlap window, where v:1
   * and newer lines flow in one log — restarts the window, so delivery of
   * the readable lines is never stopped. A stray skipped line followed by
   * silence is not a breach (the silence stall covers a dead publisher; a
   * healthy quiet one must not trip it).
   */
  private versionSkewFor(ms: number): boolean {
    if (this.unknownFirstAt === 0) return false;
    const now = Date.now();
    return now - this.unknownFirstAt >= ms && now - this.unknownLastAt < ms;
  }

  /** True when the log's leading bytes differ from those remembered. */
  private async headChanged(fh: FileHandle): Promise<boolean> {
    const current = await readHead(fh);
    if (this.head.length === 0) {
      this.head = current;
      return false;
    }
    return !current.subarray(0, this.head.length).equals(this.head);
  }

  private consumeLine(line: string): void {
    if (!line.trim()) return;
    this.lastLine = line;
    this.counters.linesRead++;
    const parsed = classifyLine(line);
    if (parsed.kind === 'malformed') {
      this.counters.malformedLines++;
      this.malformedLastAt = Date.now();
      if (this.malformedFirstAt === 0) this.malformedFirstAt = this.malformedLastAt;
      return;
    }
    // A line that parses proves the log's integrity, filtered or not: it
    // restarts the malformed-lines breach window.
    this.malformedFirstAt = 0;
    this.malformedLastAt = 0;
    // A line from a newer schema version cannot be delivered safely: a
    // breaking bump may have renamed or re-typed fields a v:1 consumer
    // dereferences — including the envelope fields v:1 validation checks,
    // which is why classifyLine reads `v` before validating the envelope
    // rather than letting such a line count as malformed. Skip it and
    // count it instead — the same alerting surface `malformedLines` gives
    // for unreadable lines — warn once on stderr, and keep tailing: during
    // a bump's overlap window v:1 and newer lines flow in the same log, so
    // a newer emitter sharing the run dir must not stop delivery of the
    // v:1 lines around it (README, "Schema version bumps"). A missing or
    // non-numeric `v` is not a newer version; it keeps today's permissive
    // envelope validation.
    if (parsed.kind === 'newer') {
      this.counters.unknownVersionLines++;
      this.unknownLastAt = Date.now();
      if (this.unknownFirstAt === 0) this.unknownFirstAt = this.unknownLastAt;
      this.skippedVersion = parsed.v;
      if (this.counters.unknownVersionLines === 1) {
        log('warn', `skipping events with schema version v=${parsed.v} (this pluk reads v=${EVENT_VERSION}); upgrade pluk to read them — further skips counted in unknownVersionLines`, '[pluk:sub]');
      }
      return;
    }
    // A well-formed line this build can read — filtered or not — proves the
    // overlap window is still delivering the readable lines around the
    // skipped newer ones: it restarts the version-skew breach window.
    this.unknownFirstAt = 0;
    this.unknownLastAt = 0;
    const event = parsed.event;
    if (this.filterSet && !this.filterSet.has(event.type)) {
      this.counters.eventsFiltered++;
      return;
    }
    this.eventCount++;
    this.counters.eventsEmitted++;
    if (this.eventCount <= 3 || this.eventCount % 100 === 0) {
      // `data.to` is agent-controlled for model_changed events (it is the
      // raw terminal line), so never echo it to the terminal unsanitised.
      const to = event.data['to'];
      this.log(`event #${this.eventCount}: ${sanitizeField(event.type)}${to ? ` → ${sanitizeField(to)}` : ''}`);
    }
    this.emit('event', event);
  }

  stop(): void {
    this.aborted = true;
  }
}

/**
 * Rotation counters of {@link SubscriberStats}. Declared here, after the
 * class, so the line-range cut that splits this file for mutation testing
 * (.github/workflows/mutation.yml) still falls between class members.
 */
export interface SubscriberRotationStats {
  /** In-place log rotations the tail resumed after. */
  logRotations: number;
  /**
   * Rotation resumes whose last consumed line was no longer in the kept tail:
   * the subscriber lagged by more than the kept lines, so lines between it
   * and the kept tail were never delivered.
   */
  rotationGaps: number;
}

async function readHead(fh: FileHandle): Promise<Buffer> {
  const buf = Buffer.alloc(HEAD_FINGERPRINT_BYTES);
  const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
  return buf.subarray(0, bytesRead);
}

async function readFromStart(fh: FileHandle): Promise<{ position: number; text: Buffer }> {
  // Bounded by the size at entry as well as by an empty read. With the empty
  // read as the only exit, a single flipped comparison (or `+=` → `-=` on the
  // offset) spins at EOF allocating a chunk per iteration and holding every
  // one in `chunks`; that is off-heap memory no V8 heap limit caps, and it
  // exhausts the host faster than any test timeout can fire (#479). Bytes
  // appended after the stat are picked up by the caller's next read from
  // the returned position, exactly as before.
  const { size } = await fh.stat();
  const chunks: Buffer[] = [];
  let position = 0;
  while (position < size) {
    const buf = Buffer.alloc(READ_CHUNK_BYTES);
    const { bytesRead } = await fh.read(buf, 0, buf.length, position);
    if (bytesRead === 0) break;
    chunks.push(buf.subarray(0, bytesRead));
    position += bytesRead;
  }
  return { position, text: Buffer.concat(chunks) };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Total detector matches in a `stats/watch.json` `patternMatches` record
 * (the watch snapshot stores one counter per detector). Undefined when the
 * field is missing or not a record of numbers — an older publisher that
 * does not write classification stats. A counter that overflows to
 * `Infinity` (`JSON.parse('1e400')`) passes the number check; a stable
 * `Infinity` total reads as flat, which is harmless here.
 */
function sumPatternMatches(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  let total = 0;
  for (const count of Object.values(value as Record<string, unknown>)) {
    if (typeof count !== 'number') return undefined;
    total += count;
  }
  return total;
}

export function subscribe(
  session: string,
  callback: (event: PlukEvent) => void,
  opts?: Omit<SubscriberOptions, 'session'>,
): Subscriber {
  const sub = new Subscriber({ session, ...opts });
  sub.on('event', callback);
  sub.start().catch(err => sub.reportError(err));
  return sub;
}
