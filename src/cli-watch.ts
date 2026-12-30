// The `pluk watch` command (alias: `classify`) and its pipe-pane survival
// guards (#725 split of src/cli.ts). The flag-value helpers and the rotation
// cadence it shares with subscribe come from cli-args.ts, beside the shared
// flag grammar (#868).

import { join } from 'node:path';
import { watch, CAPTURE_FAILURE_EXIT_COUNT, CAPTURE_FAILURE_EXIT_MS, type OutputErrorBox } from './watch.js';
import { startDiagnostics, log, MAX_INTERVAL_MS } from './diagnostics.js';
import { listAvailableCLIs, bundledPatternsDir, getPatternsWithProvenance, hasAnyPattern } from './patterns.js';
import { ensurePrivateDirectory, isRefusalError, resolveRunDir, rotateLogFileIfNeeded, validateSessionName } from './run-dir.js';
import { writeLocalStats } from './local-stats.js';
import { COMMAND_FLAGS, parseArgs, parseDiagnosticsFlag, parseFilter, parseStallAfterSeconds, LOG_ROTATE_CHECK_INTERVAL_MS } from './cli-args.js';
import { builtinCLIList } from './cli-commands.js';
import { ClassifyStallMonitor, CLASSIFY_STALL_POLL_MS } from './classify-stall.js';

function installPipePaneErrorHandlers(outputErrors: OutputErrorBox): void {
  // Survival stays the point — pipe-pane must not lose its watcher over a
  // swallowed exception — but the fault is counted (#587): an absorbed
  // uncaughtException or unhandledRejection otherwise leaves the watcher
  // running in an undefined state with no signal in any counter.
  process.on('uncaughtException', () => { outputErrors.count++; });
  process.on('unhandledRejection', () => { outputErrors.count++; });
}

export function cmdWatch(args: string[]): void {
  // Faults the survival guards swallow are counted into the watcher's
  // outputErrors (#587): a broken output sink (full disk, closed pipe) or an
  // absorbed exception otherwise drops every event while stats/watch.json
  // stays fresh with a live pid and flat failure counters.
  const outputErrors = { count: 0 };
  installPipePaneErrorHandlers(outputErrors);

  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['watch']!, 'watch');
  const session = positional[0] ?? 'stdin';
  const cli = flags['cli'] ?? 'claude';

  const filter = parseFilter(flags['filter']);
  const diagnosticsFlag = parseDiagnosticsFlag(flags['diagnostics']);

  // #793: the session-less classify pipe's objectives are otherwise poll-only
  // — a degraded run keeps exiting 0 — so `--stall-after` gives it the same
  // alarm exit subscribe gives the session'd pipeline. It monitors the pipe
  // itself, so it only exists on the session-less path: a session'd watcher
  // is judged by its subscriber, and the checks that need the session (the
  // pipe-installed objective, per-session snapshot freshness) cannot be
  // self-performed anyway. The range check itself is the shared one
  // (cli-args.ts, #868); only the session-positional rejection below is
  // watch's own.
  const stallAfterSeconds = parseStallAfterSeconds(flags['stall-after']);
  let stallAfterMs: number | undefined;
  if (stallAfterSeconds !== undefined) {
    if (positional[0] !== undefined) {
      log('error', `--stall-after monitors the session-less classify pipe (pluk watch with no session positional, or the pluk-classify bin); for a session'd watcher run "pluk subscribe <session> --stall-after=<secs>" instead`);
      process.exit(2);
    }
    stallAfterMs = stallAfterSeconds * 1000;
  }

  const provenance = getPatternsWithProvenance(cli, flags['patterns-dir'], msg => log('info', msg));
  const noPatternSet = !hasAnyPattern(provenance.patterns);
  if (noPatternSet) {
    log('info', `no pattern set for --cli=${cli} (bundled: ${listAvailableCLIs(bundledPatternsDir()).join(', ') || builtinCLIList()}); only raw_output will be emitted`);
  }

  // Prevent crash on stdout write errors (EPIPE when pipe-pane closes) and
  // count them (#587): the try/catch around console.log in the onEvent
  // callback below cannot see asynchronous stream write failures, which
  // surface here as 'error' events instead.
  process.stdout.on('error', () => { outputErrors.count++; });
  // stdin errors are already counted as inputErrors by the watcher itself.
  process.stdin.on('error', () => {});
  // stderr carries the --diagnostics health lines and log() warnings. Its
  // write failures surface as asynchronous 'error' events, never as the
  // synchronous throw the try/catch in startDiagnostics guards against;
  // without a listener the survival guards absorb them into outputErrors,
  // which misattributes the health channel's death to event loss (#587)
  // while the diagnostics lines silently stop arriving. Count them under
  // their own fixed category so a dead diagnostics channel is a
  // distinguishable signal instead (#649). Declared before the stats and
  // diagnostics closures below so every reader sees the same counter.
  let diagnosticsWriteFailures = 0;
  process.stderr.on('error', () => { diagnosticsWriteFailures++; });

  const capture = flags['capture'];
  let captureIntervalMs: number | undefined;
  if (flags['pane'] !== undefined && !capture) {
    log('warn', '--pane is ignored without --capture');
  }
  if (capture !== undefined && capture !== 'true') {
    captureIntervalMs = Number(capture);
    if (!Number.isInteger(captureIntervalMs) || captureIntervalMs <= 0) {
      log('error', `--capture expects a positive integer number of milliseconds`);
      process.exit(2);
    }
    if (captureIntervalMs > MAX_INTERVAL_MS) {
      log('error', `--capture must be at most ${MAX_INTERVAL_MS} milliseconds`);
      process.exit(2);
    }
  }

  const watcher = watch({
    session,
    cli,
    patternsDir: flags['patterns-dir'],
    filter,
    includeRaw: flags['include-raw'] === 'true' || noPatternSet,
    mode: capture ? 'capture' : 'stream',
    pane: flags['pane'],
    runDir: flags['run-dir'],
    captureIntervalMs,
    // A capture watcher that can no longer poll its session's host is a dead
    // pipeline with a live pid: report it once and exit 1 so a supervisor —
    // or an operator reading the runbook — sees the dependency failure
    // instead of a healthy quiet session (#570).
    onCaptureFailureExit() {
      log('error', `capture-pane has failed continuously (${CAPTURE_FAILURE_EXIT_COUNT} polls in a row or ${Math.round(CAPTURE_FAILURE_EXIT_MS / 1000)}s, whichever comes first) — the pane, its session or its host is gone, so no events can flow; exiting (see runbooks/session-monitoring-failure.md)`);
      process.exit(1);
    },
    outputErrors,
    onEvent(event) {
      try {
        console.log(JSON.stringify(event));
      } catch {
        // Swallow write errors to keep pipe-pane alive
      }
    },
  });

  // `pluk watch` is the one process alive for the whole tmux pipe-pane
  // session; the JSONL log itself is appended by the shell's `>>`
  // redirection, so this is the only place that can bound its growth for a
  // long-running session. Guard the session name the same way `attach`
  // does before deriving a log path from it.

  // Declared outside the arming block so the diagnostics closure can read
  // it; the counting rationale is at reportStats below.
  let statsWriteFailures = 0;
  // #793: when the pipe monitors itself (--stall-after on the session-less
  // path), "its own snapshot going stale" is judged from when a stats write
  // last actually landed — the pipe is the writer, so an in-process record
  // of the last successful write is the freshness of stats/classify.json.
  // Undefined until one lands; the stall monitor treats that as stale.
  let lastStatsWriteOkAt: number | undefined;

  // Two no-log paths, only one of which is silent about rotation. Without a
  // session positional the "stdin" label is only a placeholder: this watch is
  // not writing to any <run-dir>/logs file, so it must not rotate one and the
  // skip stays quiet — but it still publishes a snapshot, under the dedicated
  // stats/classify.json (#643, see the block below). An unsafe session label
  // is different: this watch is meant to pair with a log file, so skipping
  // rotation and stats/watch.json publication is a real degradation — without
  // a warning, `pluk sessions` reports the watcher as stale forever while
  // events keep flowing, and the log grows past PLUK_LOG_MAX_BYTES with
  // nothing explaining either. The skip itself stays: an unsafe label must not
  // become a path segment.
  let logPathArmed = false;
  if (positional[0] !== undefined) {
    try {
      validateSessionName(session);
      logPathArmed = true;
    } catch (err) {
      log('warn', `session label is not safe for a log path: ${(err as Error).message}. Log rotation and stats/watch.json publication are skipped, so "pluk sessions" reports this watcher as stale.`);
    }
  }

  if (logPathArmed) {
    // Arming is best-effort: a run dir that cannot be resolved or used must
    // not kill a pipe-pane watcher that would otherwise keep classifying, so
    // any setup failure here skips rotation and stats exactly as before.
    try {
      const runDir = resolveRunDir(flags['run-dir']);
      // A refused run dir (foreign-owned, symlinked, or a non-directory —
      // e.g. `/tmp/pluk-<uid>` pre-created by root via `sudo`) fails every
      // stats write inside writeLocalStats, which swallows the reason, so
      // the only symptoms would be a missing stats/watch-<session>.json and
      // a `pluk sessions` row that reads stale forever while events keep
      // flowing. Probe the guard once and say why, mirroring the
      // unsafe-label warning above; arming itself is unchanged, so
      // statsWriteFailures keeps counting in --diagnostics and writes
      // recover if the dir is later fixed. Generic write failures (an
      // unreadable or read-only run dir that passes the guard) stay silent
      // as before — those can recover on their own.
      try {
        ensurePrivateDirectory(runDir);
      } catch (err) {
        if (isRefusalError(err)) {
          log('warn', `${(err as Error).message}. Stats publication cannot succeed while the guard trips, so "pluk sessions" reports this watcher as stale while events keep flowing (see runbooks/run-dir-refused.md).`);
        }
      }
      const logFile = join(runDir, 'logs', `${session}.jsonl`);
      // A failed rotation stays off stderr (pipe-pane must not get noisy), so
      // count it here: an unwritable log would otherwise grow without bound
      // with nothing in the snapshot to show it. rotateLogFileIfNeeded also
      // rethrows stat/read failures other than ENOENT (an unreadable log, or
      // one past Node's read-buffer limit), so those count too (#693).
      let logRotations = 0;
      let logRotationFailures = 0;
      // A failed stats write is swallowed too, so count it: otherwise a healthy
      // watcher with an unwritable run dir looks like a dead one (stale file).
      // The session attributes the per-session snapshot (stats/watch-<session>.json)
      // that `subscribe --stall-after` checks, so a sibling watcher sharing the
      // run dir cannot mask this watcher's death (#575).
      const reportStats = (): void => {
        if (!writeLocalStats('watch', {
          ...watcher.stats(), ...watcher.classificationStats(), logRotations, logRotationFailures,
          statsWriteFailures, diagnosticsWriteFailures,
          patternsSource: provenance.source, detectorsDisabled: provenance.detectorsDisabled,
          // #869: patternsSource alone cannot prove a fallback — the
          // subscriber judging this watcher needs to know a --patterns-dir
          // was requested at all, the fact the session-less stall monitor
          // gets from its own patternsDir option.
          patternsRequested: flags['patterns-dir'] !== undefined,
        }, runDir, session)) statsWriteFailures++;
      };
      reportStats();
      const rotateInterval = setInterval(() => {
        try {
          if (rotateLogFileIfNeeded(logFile)) logRotations++;
        } catch {
          // Never let rotation crash pipe-pane
          logRotationFailures++;
        }
        reportStats();
      }, LOG_ROTATE_CHECK_INTERVAL_MS);
      rotateInterval.unref();

      process.on('exit', () => {
        clearInterval(rotateInterval);
        reportStats();
      });
    } catch {
      // Skip rotation/stats publication; the event stream keeps flowing.
    }
  } else if (positional[0] === undefined) {
    // The session-less classify pipe (`pluk-classify`, `pluk watch` with no
    // session positional) writes no log file, so there is nothing to rotate —
    // but its health counters still need a durable home (#643). A consumer
    // that reads only stdout, which is exactly how rationguard uses this
    // pipe, cannot see the stderr warnings for a patterns-dir fallback, a
    // detector disabled by an invalid regex, or events lost to a closed
    // output pipe, and the process still exits 0 — so publish the same
    // counters a session'd watcher publishes, on the same 30 s cadence, under
    // the dedicated stats/classify.json. Never stats/watch.json: that file is
    // the freshness fallback for session'd watchers, and a session-less
    // writer would mask a dead watcher there. Best-effort like the armed
    // block: an unusable run dir must not kill a pipe that keeps classifying.
    try {
      const runDir = resolveRunDir(flags['run-dir']);
      const reportStats = (): void => {
        if (writeLocalStats('classify', {
          ...watcher.stats(), ...watcher.classificationStats(), statsWriteFailures, diagnosticsWriteFailures,
          patternsSource: provenance.source, detectorsDisabled: provenance.detectorsDisabled,
          patternsRequested: flags['patterns-dir'] !== undefined,
        }, runDir)) lastStatsWriteOkAt = Date.now();
        else statsWriteFailures++;
      };
      reportStats();
      const statsInterval = setInterval(reportStats, LOG_ROTATE_CHECK_INTERVAL_MS);
      statsInterval.unref();
      process.on('exit', () => {
        clearInterval(statsInterval);
        reportStats();
      });
    } catch {
      // Skip stats publication; the event stream keeps flowing.
    }
  }

  // #793: the stall monitor for the session-less classify pipe. Armed
  // outside the stats block above so a run dir that cannot be resolved at
  // all still leaves the pipe supervised — the counters are in-process, and
  // a snapshot that can never be written is itself the breach the monitor
  // reports. Mirrors the capture-mode alarm exit: report once on stderr and
  // exit 1, so a stdout-only supervisor can restart the pipe on exit
  // status. Unref'd like the stats interval: it must not keep a pipe alive
  // after its stdin has ended.
  if (stallAfterMs !== undefined && positional[0] === undefined) {
    const monitor = new ClassifyStallMonitor({ stallAfterMs, provenance, patternsDir: flags['patterns-dir'] });
    const stallInterval = setInterval(() => {
      const reason = monitor.observe(watcher.stats(), lastStatsWriteOkAt, Date.now());
      if (reason === null) return;
      clearInterval(stallInterval);
      log('error', `classify pipe breached its --stall-after window (${Math.round(stallAfterMs / 1000)}s): ${reason}; exiting 1 so a supervisor can restart it (see runbooks/session-monitoring-failure.md)`);
      process.exit(1);
    }, CLASSIFY_STALL_POLL_MS);
    stallInterval.unref();
  }

  // The session-less classify pipe (`pluk-classify`, `pluk watch` with no
  // session positional) must name itself in the --diagnostics health lines:
  // the same condition that selects stats/classify.json (#643). A health line
  // saying "watch" would attribute the pipe's health to a watcher that does
  // not exist — and mask a dead watcher's silence during timeline alignment
  // (#653).
  // Classification coverage (#655): the stats snapshots above deliberately
  // include ...watcher.classificationStats() because a watcher whose patterns
  // stop matching stays green on every other stated objective — linesSeen
  // rises, every failure counter stays flat — and the stderr health stream is
  // what an operator actually reads during an incident. Without these keys
  // here, spotting pattern drift means polling the stats file separately.
  // Same fixed keys as the stats publication, bounded by PATTERN_KEYS.
  const stopDiagnostics = startDiagnostics(positional[0] === undefined ? 'classify' : 'watch', () => ({
    ...watcher.stats(), ...watcher.classificationStats(), statsWriteFailures, diagnosticsWriteFailures,
  }), diagnosticsFlag);
  process.on('exit', stopDiagnostics);

  // Same as subscribe: a SIGTERM from an operator or supervisor must run the
  // final stats write and --diagnostics summary, which Node's default
  // disposition would skip (death by signal, no 'exit' handlers).
  const shutdown = (): void => {
    watcher.stop();
    stopDiagnostics();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
