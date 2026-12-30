// The `pluk subscribe` command (#725 split of src/cli.ts). The flag-value
// helpers and cadence constant it shares with `watch` live in cli-args.ts,
// beside the shared flag grammar (#868).

import { Subscriber } from './subscriber.js';
import { startDiagnostics, log } from './diagnostics.js';
import { writeLocalStats } from './local-stats.js';
import { COMMAND_FLAGS, parseArgs, parseFilter, parseDiagnosticsFlag, parseStallAfterSeconds, LOG_ROTATE_CHECK_INTERVAL_MS } from './cli-args.js';

export function cmdSubscribe(args: string[]): void {
  const { positional, flags } = parseArgs(args, COMMAND_FLAGS['subscribe']!, 'subscribe');
  const session = positional[0];

  if (!session) {
    log('error', `session name is required`);
    log('info', '  pluk subscribe <session>', '');
    process.exit(1);
  }

  const filter = parseFilter(flags['filter']);
  const diagnosticsFlag = parseDiagnosticsFlag(flags['diagnostics']);
  const stallAfterSeconds = parseStallAfterSeconds(flags['stall-after']);
  const stallAfterMs = stallAfterSeconds === undefined ? undefined : stallAfterSeconds * 1000;

  const exitOnLag = flags['exit-on-lag'];
  let exitOnLagBytes: number | undefined;
  if (exitOnLag !== undefined) {
    const bytes = Number(exitOnLag);
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      log('error', '--exit-on-lag expects a non-negative whole number of bytes');
      process.exit(2);
    }
    exitOnLagBytes = bytes;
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
    exitOnLagBytes,
    exitOnLagSustainMs: stallAfterMs,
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
