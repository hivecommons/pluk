// The one-shot pluk commands: attach, open, sessions, send, patterns and
// clean (#725 split of src/cli.ts). builtinCLIList also serves watch's
// no-pattern fallback message, so it is exported to cli-watch.ts.

import { discoverSessionsWithStatus } from './sessions.js';
import { pruneEndedSessionLogs, logRetentionDays, type PruneResult } from './retention.js';
import { resolveRunDir } from './run-dir.js';
import { attach, SESSION_BACKENDS, splitShellWords } from './attach.js';
import { controlAttach, controlHasSession } from './control.js';
import { tmuxAttach } from './tmux.js';
import { send } from './send.js';
import { ANSI_GREEN, ANSI_CYAN, ANSI_DIM, ANSI_BOLD, paintStdout } from './ansi.js';
import { listAvailableCLIs, bundledPatternsDir, getPatterns, hasAnyPattern, BUILTIN_PATTERNS } from './patterns.js';
import { log } from './diagnostics.js';
import { COMMAND_FLAGS, parseArgs } from './cli-args.js';

export function cmdAttach(args: string[]): void {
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

  if (flags['rationguard'] !== 'true') {
    for (const flag of ['rebuttal', 'rationguard-bin']) {
      if (flags[flag] !== undefined) {
        log('warn', `--${flag} is ignored without --rationguard`);
      }
    }
  }

  const backend = flags['backend'];
  if (backend !== undefined && !(SESSION_BACKENDS as readonly string[]).includes(backend)) {
    log('error', `--backend must be one of: ${SESSION_BACKENDS.join(', ')}`);
    process.exit(2);
  }
  // Same value, same verdict, whichever way it was spelled: an invalid
  // PLUK_SESSION_BACKEND is a usage error (exit 2) like an invalid --backend,
  // not a runtime failure (exit 1) the way a thrown resolveBackend would read.
  const envBackend = process.env['PLUK_SESSION_BACKEND']?.trim();
  if (envBackend !== undefined && envBackend !== '' && !(SESSION_BACKENDS as readonly string[]).includes(envBackend)) {
    log('error', `PLUK_SESSION_BACKEND must be one of: ${SESSION_BACKENDS.join(', ')}`);
    process.exit(2);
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
    requireCapture: flags['require-capture'] === 'true',
    backend,
  });
}

export function cmdOpen(args: string[]): void {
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

export function cmdSessions(args: string[]): void {
  const { flags } = parseArgs(args, COMMAND_FLAGS['sessions']!, 'sessions');
  const runDir = flags['run-dir'] ?? process.env['PLUK_RUN_DIR'];
  const { sessions, logsDirError, tmuxError, controlError } = discoverSessionsWithStatus(runDir, { activeOnly: flags['active'] === 'true' });

  // The runbooks send operators here during incidents, so "cannot read" must
  // not look like "nothing monitored": an unreadable logs dir warns on stderr
  // and exits 1 instead of printing the healthy empty-fleet message. A missing
  // logs dir (nothing attached under this run dir yet) still exits 0. The tmux
  // warning is unconditional: over an empty fleet it would otherwise be
  // reported nowhere at all. It scopes itself to the sessions tmux hosts: a
  // session behind a control socket keeps its real liveness from that socket,
  // so a dead tmux server must not read as "everything died" over a mixed
  // fleet.
  if (tmuxError) {
    log('warn', `tmux list-sessions failed (${tmuxError}); every session on tmux shows as not alive (○)`);
  }

  if (controlError) {
    log('warn', `control-socket hosts unreachable (${controlError}); their sessions can show as not alive (○) while still running`);
  }

  if (flags['json'] === 'true') {
    // Same "cannot read ≠ nothing there" distinction as the logs dir, but in
    // the payload itself: a tmux read failure is a degraded view of the fleet,
    // not an empty or all-dead one, and stderr text is invisible to a consumer
    // that only parses stdout. The key is absent when the read was healthy.
    console.log(JSON.stringify({ sessions, ...(tmuxError ? { tmuxError } : {}), ...(controlError ? { controlError } : {}) }, null, 2));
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
    // 'capture' is a healthy capture-mode watcher (no pipe by design, its own
    // stats twin fresh, #692), so it reads green like 'ok'.
    const monitoringLabel = s.monitoring === 'ok' || s.monitoring === 'capture'
      ? paintStdout(ANSI_GREEN, s.monitoring)
      : paintStdout(ANSI_DIM, s.monitoring);
    const stateColor = s.state === 'working' ? ANSI_GREEN : s.state === 'idle' ? ANSI_CYAN : ANSI_DIM;
    console.log(
      `${s.session.padEnd(COL_SESSION)}${s.cli.padEnd(COL_CLI)}${paintStdout(stateColor, s.state.padEnd(COL_STATE))}${tmuxIcon}${''.padEnd(COL_TMUX - 1)}${s.lastActivityAgo.padEnd(COL_AGO)}${String(s.eventCount).padEnd(COL_EVENTS)}${monitoringLabel}${' '.repeat(COL_MONITORING - s.monitoring.length)}${rgLabel}`,
    );
  }
}

export function builtinCLIList(): string {
  return `${Object.keys(BUILTIN_PATTERNS).join(', ')} (builtin)`;
}

export function cmdPatterns(args: string[]): void {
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

export function cmdSend(args: string[]): void {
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

export function cmdClean(args: string[]): void {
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

  let result: PruneResult;
  try {
    result = pruneEndedSessionLogs({ runDir, olderThanDays, dryRun: flags['dry-run'] === 'true' });
  } catch (err) {
    // A wedged tmux server times out instead of answering "no sessions";
    // reading that as an empty fleet would delete live sessions' files, so
    // the sweep removes nothing and the scheduler that invoked it sees the
    // failure (#735).
    log('error', `could not determine live sessions: ${(err as Error).message}`);
    process.exit(1);
  }

  if (flags['json'] === 'true') {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const verb = result.dryRun ? 'would prune' : 'pruned';
    console.log(
      `${paintStdout(ANSI_BOLD, 'pluk clean:')} ${verb} ${result.pruned.length}, kept ${result.kept}, failed ${result.failures.length}` +
        ` (ended sessions' logs and per-session stats snapshots, and dead control sockets, at least ${result.olderThanDays}d old; run dir ${result.runDir})`,
    );
    for (const failure of result.failures) {
      log('warn', `could not remove or list ${failure.file} (see --json for the errno code)`);
    }
  }
  // A sweep that could not list or remove everything must not report
  // success to the scheduler that invoked it.
  if (result.failures.length > 0) process.exit(1);
}
