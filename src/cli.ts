#!/usr/bin/env node

import { basename, join } from 'node:path';
import { Subscriber } from './subscriber.js';
import { watch, CAPTURE_FAILURE_EXIT_COUNT, CAPTURE_FAILURE_EXIT_MS, type OutputErrorBox } from './watch.js';
import { startDiagnostics, log, MAX_INTERVAL_MS } from './diagnostics.js';
import { PLUK_EVENT_TYPES, type PlukEventType } from './event.js';
import { listAvailableCLIs, bundledPatternsDir, getPatterns, getPatternsWithProvenance, hasAnyPattern, BUILTIN_PATTERNS } from './patterns.js';
import { discoverSessionsWithStatus } from './sessions.js';
import { pruneEndedSessionLogs, logRetentionDays } from './retention.js';
import { ensurePrivateDirectory, isRefusalError, resolveRunDir, rotateLogFileIfNeeded, validateSessionName } from './run-dir.js';
import { attach, SESSION_BACKENDS, splitShellWords } from './attach.js';
import { controlAttach, controlHasSession } from './control.js';
import { tmuxAttach } from './tmux.js';
import { send } from './send.js';
import { ANSI_GREEN, ANSI_CYAN, ANSI_DIM, ANSI_BOLD, ANSI_RESET, paintStdout } from './ansi.js';
import { LOCAL_STATS_INTERVAL_MS, writeLocalStats } from './local-stats.js';
import { packageVersion } from './version.js';
import { COMMAND_FLAGS, parseArgs } from './cli-args.js';

/**
 * How often a running `pluk watch` checks its log file for rotation. The same
 * tick republishes stats/watch.json (stats/classify.json for the session-less
 * pipe), so it is tied to the cadence that `pluk sessions` uses for its
 * freshness threshold.
 */
const LOG_ROTATE_CHECK_INTERVAL_MS = LOCAL_STATS_INTERVAL_MS;

function usage(): void {
  console.log(`${paintStdout(ANSI_BOLD, 'pluk')} — structured events from AI agent terminal output

${paintStdout(ANSI_CYAN, 'Usage:')}
  pluk attach <session> [--cli=claude] [--rationguard] [--rationguard-bin=<cmd>] [--rebuttal=send] [--dangerous] [--verbose] [--command=<cmd>] [--cli-args=<args>] [--run-dir=<path>] [--no-raw] [--dir=<path>] [--no-open] [--backend=tmux|libghostty]
  pluk open <session> [--run-dir=<path>]
  pluk sessions [--run-dir=<path>] [--json] [--active]
  pluk subscribe <session> [--run-dir=<path>] [--filter=type1,type2] [--from-beginning] [--verbose] [--diagnostics[=secs]] [--stall-after=<secs>] [--exit-on-gap]
  pluk watch <session> [--cli=claude] [--filter=type1,type2] [--include-raw] [--capture[=ms]] [--diagnostics[=secs]] [--patterns-dir=<dir>] [--pane=<pane>] [--run-dir=<path>]
  pluk send <session> [--session=<session>] --text="<text>" [--enter] [--literal] [--run-dir=<path>]
  pluk clean [--older-than=<days>] [--dry-run] [--run-dir=<path>] [--json]
  pluk patterns [--cli=claude] [--patterns-dir=<dir>]
  pluk version

${paintStdout(ANSI_CYAN, 'Commands:')}
  attach      Create tmux (or libghostty) session, start AI CLI, wire pluk + rationguard
  open        Connect this terminal to a running session (C-b d detaches)
  sessions    List active pluk-monitored sessions
  subscribe   Tail a pluk JSONL log file (from pluk watch or any other publisher)
  watch       Classify stdin line-by-line, or poll whole rendered frames (--capture)
  send        Send text to a session (inject rebuttals, commands)
  clean       Prune ended sessions' logs and per-session stats snapshots older than a retention age
  patterns    Show loaded patterns for a CLI
  version     Print version
  --help, -h  Show this usage (also works after a subcommand)

${paintStdout(ANSI_CYAN, 'Exit codes:')}
  0  success — also watch/subscribe stopped by SIGINT or SIGTERM, and a
     subscribe whose stdout reader closed the pipe (EPIPE)
  1  runtime failure, or a bad invocation the flag parser cannot see:
     unknown command, missing <session> (attach/subscribe/send) or --text
     (send), unreadable logs/ (sessions), failed tmux send (send), sustained
     capture-pane failure (watch --capture), --stall-after breach or
     --exit-on-gap rotation gap (subscribe), files that could not be pruned (clean)
  2  usage error in the flags themselves: unknown or wrong-subcommand flag,
     missing, empty or invalid flag value, or clean without a retention age

${paintStdout(ANSI_CYAN, 'Examples:')}
  ${paintStdout(ANSI_DIM, '# One command: tmux + claude + pluk + rationguard')}
  pluk attach my-agent --cli=claude --rationguard --rebuttal=send

  ${paintStdout(ANSI_DIM, '# Just tmux + pluk (no rationguard)')}
  pluk attach my-agent --cli=claude

  ${paintStdout(ANSI_DIM, '# Attach to existing tmux session')}
  pluk attach my-agent --cli=goose --rationguard

  ${paintStdout(ANSI_DIM, "# See what's running")}
  pluk sessions

  ${paintStdout(ANSI_DIM, '# Subscribe to events from a running pluk publisher')}
  pluk subscribe my-agent --filter=rate_limit,error,state_change

  ${paintStdout(ANSI_DIM, '# Manual: pipe agent output through the classifier')}
  tmux pipe-pane -t my-agent "PLUK_RUN_DIR=\$PLUK_RUN_DIR pluk watch my-agent --cli=claude >> \$PLUK_RUN_DIR/logs/my-agent.jsonl"
`);
}

function installPipePaneErrorHandlers(outputErrors: OutputErrorBox): void {
  // Survival stays the point — pipe-pane must not lose its watcher over a
  // swallowed exception — but the fault is counted (#587): an absorbed
  // uncaughtException or unhandledRejection otherwise leaves the watcher
  // running in an undefined state with no signal in any counter.
  process.on('uncaughtException', () => { outputErrors.count++; });
  process.on('unhandledRejection', () => { outputErrors.count++; });
}

function parseFilter(raw: string | undefined): PlukEventType[] | undefined {
  if (raw === undefined) return undefined;
  const types = raw.split(',').map(t => t.trim());
  for (const t of types) {
    if (!(PLUK_EVENT_TYPES as readonly string[]).includes(t)) {
      log('error', `unknown event type "${t}" (valid: ${PLUK_EVENT_TYPES.join(', ')})`);
      process.exit(2);
    }
  }
  return types as PlukEventType[];
}

// Keep the CLI's whole-second maximum within the shared timer limit.
const MAX_DIAGNOSTICS_SECONDS = Math.floor(MAX_INTERVAL_MS / 1000);

function parseDiagnosticsFlag(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === 'true') return raw;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    log('error', `--diagnostics expects a positive number of seconds (or a bare --diagnostics for the 60s default)`);
    process.exit(2);
  }
  if (seconds > MAX_DIAGNOSTICS_SECONDS) {
    log('error', `--diagnostics must be at most ${MAX_DIAGNOSTICS_SECONDS} seconds`);
    process.exit(2);
  }
  return raw;
}

function cmdSubscribe(args: string[]): void {
  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['subscribe']!, 'subscribe');
  const session = positional[0];

  if (!session) {
    log('error', `session name is required`);
    log('info', '  pluk subscribe <session>', '');
    process.exit(1);
  }

  const filter = parseFilter(flags['filter']);
  const diagnosticsFlag = parseDiagnosticsFlag(flags['diagnostics']);
  const stallAfter = flags['stall-after'];
  let stallAfterMs: number | undefined;
  if (stallAfter !== undefined) {
    const seconds = Number(stallAfter);
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_DIAGNOSTICS_SECONDS) {
      log('error', `--stall-after expects a positive number of seconds (at most ${MAX_DIAGNOSTICS_SECONDS})`);
      process.exit(2);
    }
    stallAfterMs = seconds * 1000;
  }

  const runDir = flags['run-dir'] ?? process.env['PLUK_RUN_DIR'];
  const sub = new Subscriber({
    session,
    runDir,
    filter,
    fromBeginning: flags['from-beginning'] === 'true',
    verbose: flags['verbose'] === 'true',
    stallAfterMs,
    exitOnRotationGap: flags['exit-on-gap'] === 'true',
  });

  sub.on('event', event => {
    console.log(JSON.stringify(event));
  });

  // Mirror watch: a failed stats write is swallowed, so count it — otherwise
  // a healthy subscriber with an unwritable run dir looks like a stuck one
  // (a present-but-stale file with flat counters). Declared before the
  // diagnostics closure so both readers see the same counter (#628).
  let statsWriteFailures = 0;
  // A dead stderr reader is counted here (#649), for the same reason and in
  // the same place: the stderr 'error' listener below increments it, and the
  // diagnostics and stats closures must both see the same counter.
  let diagnosticsWriteFailures = 0;
  const stopDiagnostics = startDiagnostics('subscribe', () => ({ ...sub.stats(), statsWriteFailures, diagnosticsWriteFailures }), diagnosticsFlag);

  // A subscriber is often started by another process (a hive agent, a
  // wrapper, a service manager) whose stderr the operator cannot see, so its
  // counters must be inspectable without restarting it with --diagnostics.
  // Mirror watch: an initial snapshot, one every 30 s, and a final one on exit.
  // The session attributes the per-session twin (stats/subscribe-<session>.json)
  // so a live sibling subscriber sharing the run dir cannot mask this one's
  // death in the shared file (#638), exactly as watch's session does (#575).
  const reportStats = (): void => {
    if (!writeLocalStats('subscribe', { ...sub.stats(), statsWriteFailures, diagnosticsWriteFailures }, runDir, session)) statsWriteFailures++;
  };
  reportStats();
  const statsInterval = setInterval(reportStats, LOG_ROTATE_CHECK_INTERVAL_MS);
  statsInterval.unref();
  process.on('exit', () => {
    clearInterval(statsInterval);
    reportStats();
  });

  sub.on('error', err => {
    log('error', `${(err as Error).message}`);
    stopDiagnostics();
    process.exit(1);
  });

  // A consumer that stops reading (`pluk subscribe s | head -n1`) closes the
  // pipe, and the next event write fails with EPIPE. Unhandled, that 'error'
  // crashes the process with a stack trace; there is no one left to deliver
  // to, so stop tailing and exit cleanly like any other filter in a pipeline.
  process.stdout.on('error', err => {
    sub.stop();
    stopDiagnostics();
    if ((err as NodeJS.ErrnoException).code === 'EPIPE') process.exit(0);
    log('error', `stdout: ${err.message}`);
    process.exit(1);
  });

  // A dead stderr reader — the wrapper, service manager or log shipper that
  // spawned this subscriber went away — surfaces as an asynchronous 'error'
  // event on the stream, never as the synchronous throw the try/catch in
  // startDiagnostics guards against. Subscribe installs no survival guards
  // (only watch does), so without a listener here it is an uncaught exception
  // that kills the subscriber mid-tail, with its crash trace written to the
  // very pipe that is gone. Count it under its own fixed category and keep
  // tailing: the event stream on stdout is unaffected (#649).
  process.stderr.on('error', () => { diagnosticsWriteFailures++; });

  // SIGTERM is the signal an operator or supervisor actually stops pluk with
  // (a bare `kill`, pkill, systemd, container stop). Node's default SIGTERM
  // disposition terminates the process without running 'exit' handlers, so
  // without a handler the final --diagnostics summary is silently lost.
  const shutdown = (): void => {
    sub.stop();
    stopDiagnostics();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  sub.start().catch(err => {
    log('error', `${(err as Error).message}`);
    process.exit(1);
  });
}

function cmdWatch(args: string[]): void {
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
    // A capture watcher that can no longer poll tmux is a dead pipeline with
    // a live pid: report it once and exit 1 so a supervisor — or an operator
    // reading the runbook — sees the dependency failure instead of a healthy
    // quiet session (#570).
    onCaptureFailureExit() {
      log('error', `capture-pane has failed continuously (${CAPTURE_FAILURE_EXIT_COUNT} polls in a row or ${Math.round(CAPTURE_FAILURE_EXIT_MS / 1000)}s, whichever comes first) — the pane, its session or the tmux server is gone, so no events can flow; exiting (see runbooks/session-monitoring-failure.md)`);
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
        if (!writeLocalStats('classify', {
          ...watcher.stats(), ...watcher.classificationStats(), statsWriteFailures, diagnosticsWriteFailures,
          patternsSource: provenance.source, detectorsDisabled: provenance.detectorsDisabled,
        }, runDir)) statsWriteFailures++;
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

// mutation-shard-cut: mutation.yml splits this file into two Stryker shards after this line.
function cmdAttach(args: string[]): void {
  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['attach']!, 'attach');
  const session = positional[0];

  if (!session) {
    log('error', `session name is required`);
    log('info', '  pluk attach my-agent --cli=claude --rationguard', '');
    process.exit(1);
  }

  const rebuttal = flags['rebuttal'];
  if (rebuttal !== undefined && rebuttal !== 'log' && rebuttal !== 'send') {
    log('error', `--rebuttal must be one of: log, send`);
    process.exit(2);
  }

  for (const flag of ['command', 'cli-args']) {
    const value = flags[flag];
    if (value === undefined) continue;
    try {
      splitShellWords(value);
    } catch (err) {
      log('error', `--${flag}: ${(err as Error).message}`);
      process.exit(2);
    }
  }

  const backend = flags['backend'];
  if (backend !== undefined && !(SESSION_BACKENDS as readonly string[]).includes(backend)) {
    log('error', `--backend must be one of: ${SESSION_BACKENDS.join(', ')}`);
    process.exit(2);
  }

  if (flags['rationguard'] !== 'true') {
    for (const flag of ['rebuttal', 'rationguard-bin']) {
      if (flags[flag] !== undefined) {
        log('warn', `--${flag} is ignored without --rationguard`);
      }
    }
  }

  attach({
    session,
    cli: flags['cli'] ?? 'claude',
    cliCommand: flags['command'],
    cliArgs: flags['cli-args'],
    runDir: flags['run-dir'],
    rationguard: flags['rationguard'] === 'true',
    rebuttal,
    noRaw: flags['no-raw'] === 'true',
    workDir: flags['dir'],
    noOpen: flags['no-open'] === 'true',
    verbose: flags['verbose'] === 'true',
    dangerouslySkipPermissions: flags['dangerous'] === 'true',
    rationguardBin: flags['rationguard-bin'],
    backend,
  });
}

function cmdOpen(args: string[]): void {
  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['open']!, 'open');
  const session = positional[0];
  if (!session) {
    log('error', `session name is required`);
    log('info', '  pluk open <session>', '');
    process.exit(1);
  }
  try {
    if (controlHasSession(session, flags['run-dir'])) controlAttach(session, flags['run-dir']);
    else tmuxAttach(session);
  } catch (err) {
    // The client already printed why on this terminal; pass its status on.
    const { status } = err as { status?: number | null };
    if (typeof status === 'number') process.exit(status);
    throw err;
  }
}

function cmdSessions(args: string[]): void {
  const { flags } = parseArgs(args, COMMAND_FLAGS['sessions']!, 'sessions');
  const runDir = flags['run-dir'] ?? process.env['PLUK_RUN_DIR'];
  const { sessions, logsDirError, tmuxError } = discoverSessionsWithStatus(runDir, { activeOnly: flags['active'] === 'true' });

  // The runbooks send operators here during incidents, so "cannot read" must
  // not look like "nothing monitored": an unreadable logs dir warns on stderr
  // and exits 1 instead of printing the healthy empty-fleet message. A missing
  // logs dir (nothing attached under this run dir yet) still exits 0. The tmux
  // warning is unconditional: over an empty fleet it would otherwise be
  // reported nowhere at all.
  if (tmuxError) {
    log('warn', `tmux list-sessions failed (${tmuxError}); every session on tmux shows as not alive (○)`);
  }

  if (flags['json'] === 'true') {
    // Same "cannot read ≠ nothing there" distinction as the logs dir, but in
    // the payload itself: a tmux read failure is a degraded view of the fleet,
    // not an empty or all-dead one, and stderr text is invisible to a consumer
    // that only parses stdout. The key is absent when the read was healthy.
    console.log(JSON.stringify({ sessions, ...(tmuxError ? { tmuxError } : {}) }, null, 2));
    if (logsDirError) {
      log('warn', `${logsDirError} (nothing can be listed until it is readable; see runbooks/run-dir-refused.md)`);
      process.exit(1);
    }
    return;
  }

  if (logsDirError) {
    log('warn', `${logsDirError} (nothing can be listed until it is readable; see runbooks/run-dir-refused.md)`);
    process.exit(1);
  }

  if (sessions.length === 0) {
    console.log(paintStdout(ANSI_DIM, 'No active pluk sessions found.'));
    console.log(paintStdout(ANSI_DIM, `Run dir: ${resolveRunDir(runDir)}`));
    return;
  }

  const COL_SESSION = Math.max(17, ...sessions.map((s) => s.session.length + 1));
  const COL_CLI = Math.max(10, ...sessions.map((s) => s.cli.length + 1));
  const COL_STATE = 10;
  const COL_TMUX = 6;
  const COL_AGO = 14;
  const COL_EVENTS = 8;
  const COL_MONITORING = 12;

  console.log(
    paintStdout(
      ANSI_BOLD,
      `${'SESSION'.padEnd(COL_SESSION)}${'CLI'.padEnd(COL_CLI)}${'STATE'.padEnd(COL_STATE)}${'TMUX'.padEnd(COL_TMUX)}${'LAST ACTIVITY'.padEnd(COL_AGO)}${'EVENTS'.padEnd(COL_EVENTS)}${'MONITORING'.padEnd(COL_MONITORING)}RATIONGUARD`,
    ),
  );

  for (const s of sessions) {
    const tmuxIcon = s.tmuxAlive ? paintStdout(ANSI_GREEN, '●') : paintStdout(ANSI_DIM, '○');
    // 1 is the healthy count for a --rationguard session; 0 is normal without it.
    const watchers = s.rationguardWatchers;
    const rgLabel = watchers === null
      ? paintStdout(ANSI_DIM, '?')
      : paintStdout(watchers === 1 ? ANSI_GREEN : ANSI_DIM, String(watchers));
    const monitoringLabel = s.monitoring === 'ok'
      ? paintStdout(ANSI_GREEN, 'ok')
      : paintStdout(ANSI_DIM, s.monitoring);
    const stateColor = s.state === 'working' ? ANSI_GREEN : s.state === 'idle' ? ANSI_CYAN : ANSI_DIM;
    console.log(
      `${s.session.padEnd(COL_SESSION)}${s.cli.padEnd(COL_CLI)}${paintStdout(stateColor, s.state.padEnd(COL_STATE))}${tmuxIcon}${''.padEnd(COL_TMUX - 1)}${s.lastActivityAgo.padEnd(COL_AGO)}${String(s.eventCount).padEnd(COL_EVENTS)}${monitoringLabel}${' '.repeat(COL_MONITORING - s.monitoring.length)}${rgLabel}`,
    );
  }
}

function builtinCLIList(): string {
  return `${Object.keys(BUILTIN_PATTERNS).join(', ')} (builtin)`;
}

function cmdPatterns(args: string[]): void {
  const { flags } = parseArgs(args, COMMAND_FLAGS['patterns']!, 'patterns');
  const cli = flags['cli'] ?? 'claude';

  const patternsDir = flags['patterns-dir'];
  const patterns = getPatterns(cli, patternsDir, msg => log('info', msg));
  const names = [
    ...(patternsDir ? listAvailableCLIs(patternsDir) : []),
    ...listAvailableCLIs(bundledPatternsDir()),
  ];
  const available = [...new Set(names)].join(', ') || builtinCLIList();
  if (!hasAnyPattern(patterns)) {
    log('info', `no pattern set for ${cli}; available CLIs: ${available}`);
  }
  console.log(`${paintStdout(ANSI_BOLD, `Patterns for ${cli}:`)}\n`);

  const fields: Array<[string, RegExp | null]> = [
    ['idle', patterns.idle],
    ['working', patterns.working],
    ['rateLimit', patterns.rateLimit],
    ['login', patterns.login],
    ['trustDialog', patterns.trustDialog],
    ['bypass', patterns.bypass],
    ['toolStart', patterns.toolStart],
    ['toolEnd', patterns.toolEnd],
    ['error', patterns.error],
    ['model', patterns.model],
    ['sessionEnd', patterns.sessionEnd],
  ];

  for (const [name, re] of fields) {
    const val = re ? paintStdout(ANSI_GREEN, re.source) : paintStdout(ANSI_DIM, '(none)');
    console.log(`  ${name.padEnd(14)} ${val}`);
  }

  console.log(`\n${paintStdout(ANSI_DIM, `Available CLIs: ${available}`)}`);
}

function cmdSend(args: string[]): void {
  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['send']!, 'send');
  // The leading positional is the session only when --session was not given;
  // deciding by value would drop a text word that happens to equal the name.
  const sessionFromFlag = flags['session'] !== undefined;
  const session = sessionFromFlag ? flags['session'] : positional[0];
  const text = flags['text'] ?? positional.slice(sessionFromFlag ? 0 : 1).join(' ');

  if (!session) {
    log('error', `session name is required`);
    log('info', '  pluk send <session> --text="hello"', '');
    log('info', '  pluk-send --session=my-agent --text="hello" --enter', '');
    process.exit(1);
  }

  if (!text) {
    log('error', `text is required`);
    log('info', '  pluk send <session> --text="hello"', '');
    process.exit(1);
  }

  try {
    send({
      session,
      text,
      enter: flags['enter'] === 'true',
      literal: flags['literal'] === 'true',
      runDir: flags['run-dir'],
    });
  } catch (err) {
    log('error', `failed to send to session "${session}": ${(err as Error).message}`);
    process.exit(1);
  }
}

function cmdClean(args: string[]): void {
  const { flags } = parseArgs(args, COMMAND_FLAGS['clean']!, 'clean');
  const runDir = flags['run-dir'] ?? process.env['PLUK_RUN_DIR'];

  let olderThanDays: number | undefined;
  if (flags['older-than'] !== undefined) {
    olderThanDays = Number(flags['older-than']);
    if (!Number.isInteger(olderThanDays) || olderThanDays <= 0) {
      log('error', `--older-than expects a positive integer number of days`);
      process.exit(2);
    }
  } else {
    olderThanDays = logRetentionDays();
  }
  if (olderThanDays === undefined) {
    log('error', `pluk clean needs a retention age: pass --older-than=<days> or set PLUK_LOG_RETENTION_DAYS to a positive integer`);
    process.exit(2);
  }

  const result = pruneEndedSessionLogs({ runDir, olderThanDays, dryRun: flags['dry-run'] === 'true' });

  if (flags['json'] === 'true') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const verb = result.dryRun ? 'would prune' : 'pruned';
    console.log(
      `${paintStdout(ANSI_BOLD, 'pluk clean:')} ${verb} ${result.pruned.length}, kept ${result.kept}, failed ${result.failures.length}` +
        ` (ended sessions, logs and per-session stats snapshots at least ${result.olderThanDays}d old; run dir ${result.runDir})`,
    );
    for (const failure of result.failures) {
      log('warn', `could not remove ${failure.file} (see --json for the errno code)`);
    }
  }
  // A sweep that could not remove everything it selected must not report
  // success to the scheduler that invoked it.
  if (result.failures.length > 0) process.exit(1);
}

// Dedicated bin names are pinned to one subcommand; the generic `pluk` bin
// reads it from argv. Keep this the only place that mapping lives.
const BIN_COMMANDS: Record<string, string> = {
  'pluk-send': 'send',
  'pluk-subscribe': 'subscribe',
  'pluk-classify': 'classify',
};

function resolveCommand(bin: string, args: string[]): { command: string | undefined; rest: string[] } {
  const pinned = BIN_COMMANDS[bin];
  return pinned !== undefined
    ? { command: pinned, rest: args }
    : { command: args[0], rest: args.slice(1) };
}

// `--help` is always a flag to parseArgs, but `-h` is a positional, so inside
// `send` it is message text once the session is known — either from the
// leading positional or from `--session=` (mirrors cmdSend's split).
function wantsHelp(command: string | undefined, rest: string[]): boolean {
  if (command === '--help' || command === '-h') return true;
  const isSend = command === 'send';
  let sessionKnown = isSend && rest.some((arg) => arg.startsWith('--session='));
  for (const arg of rest) {
    if (arg === '--help') return true;
    if (arg === '-h' && !sessionKnown) return true;
    if (isSend && !arg.startsWith('--')) sessionKnown = true;
  }
  return false;
}

function main(): void {
  const bin = basename(process.argv[1] ?? '');
  const args = process.argv.slice(2);
  const { command, rest } = resolveCommand(bin, args);

  if (wantsHelp(command, rest)) {
    usage();
    return;
  }

  try {
    switch (command) {
      case 'attach':
        cmdAttach(rest);
        break;
      case 'open':
        cmdOpen(rest);
        break;
      case 'sessions':
      case 'ls':
        cmdSessions(rest);
        break;
      case 'subscribe':
        cmdSubscribe(rest);
        break;
      case 'watch':
      case 'classify':
        cmdWatch(rest);
        break;
      case 'send':
        cmdSend(rest);
        break;
      case 'clean':
        cmdClean(rest);
        break;
      case 'patterns':
        cmdPatterns(rest);
        break;
      case 'version':
        parseArgs(rest, COMMAND_FLAGS['version']!, 'version');
        console.log(`@hivecommons/pluk ${packageVersion()}`);
        break;
      case undefined:
        usage();
        break;
      default:
        log('error', `Unknown command: ${command}`, '');
        usage();
        process.exit(1);
    }
  } catch (err) {
    log('error', `${(err as Error).message}`);
    process.exit(1);
  }
}

main();
