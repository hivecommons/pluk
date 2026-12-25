import { execFileSync, spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir, validateSessionName } from './run-dir.js';
import { log as diagnosticLog } from './diagnostics.js';
import { readLocalStatsUpdatedAt } from './local-stats.js';
import { assertPipePaneCommandFits, exactTarget, tmuxAttach, tmuxHasSession, tmuxNewSession, tmuxPanePipeActive, tmuxPipePane, tmuxRunInherited } from './tmux.js';
import { controlAttach, controlBackend, controlCall, controlClearStaleSocket, controlHasSession, controlNewSession } from './control.js';
import { runWithSendStats, sendControl } from './send.js';
import { plukPackageSpec } from './version.js';

// Re-exported for existing consumers; the validator lives with the other
// path-safety helpers in run-dir.ts.
export { validateSessionName } from './run-dir.js';

export interface AttachOptions {
  session: string;
  cli?: string;
  cliCommand?: string;
  cliArgs?: string;
  runDir?: string;
  rationguard?: boolean;
  rebuttal?: 'log' | 'send';
  noRaw?: boolean;
  workDir?: string;
  noOpen?: boolean;
  verbose?: boolean;
  dangerouslySkipPermissions?: boolean;
  /** Explicit rationguard command (shell words); overrides PATH lookup. */
  rationguardBin?: string;
  /**
   * Extra arguments appended to the spawned rationguard watcher command,
   * after `watch`, the session name and pluk's own flags. Lets a programmatic
   * caller forward watcher flags (e.g. `--diagnostics`, `--log-format`)
   * without composing them into {@link rationguardBin}: the stale-watcher
   * reap pattern is built from the bin's words immediately followed by
   * `watch <session>`, so flags spliced into the bin hide the watcher from
   * the reap (#748). Omitting the field keeps today's command line.
   */
  rationguardArgs?: string[];
  /**
   * Exit 1 when capture is not confirmed (the post-wire verification failed,
   * or no pluk binary was found so the pipe-pane was never wired) instead of
   * warning and exiting 0 (#696). For scripted callers that check the exit
   * status; the default keeps the interactive behavior.
   */
  requireCapture?: boolean;
  /** What hosts a new session: `tmux` (default) or `libghostty`. Falls back to `PLUK_SESSION_BACKEND`. An existing session keeps its host. */
  backend?: string;
}

export const SESSION_BACKENDS = ['tmux', 'libghostty'] as const;

function resolveBackend(option?: string): string {
  const backend = option || process.env['PLUK_SESSION_BACKEND']?.trim() || 'tmux';
  if (!(SESSION_BACKENDS as readonly string[]).includes(backend)) {
    throw new Error(`unknown session backend "${backend}" (want ${SESSION_BACKENDS.join(' or ')})`);
  }
  return backend;
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the pgrep -f ERE that matches ONLY this session's rationguard
 * watcher. pgrep -f does an unanchored regex substring match, so a bare
 * `rationguard watch <session>` prefix-matches every session whose name
 * starts with ours (attaching "agent" would kill — and silently disable —
 * the rationguard watcher of "agent-2"). Dots in session names are regex
 * wildcards with the same overmatch effect. Escape them and require a
 * word boundary (a space — pgrep renders cmdline arg separators as
 * spaces — or end-of-cmdline) after the session name.
 */
export function rationguardWatcherPattern(session: string, rgBin?: string): string {
  const escaped = session.replace(/\./g, '\\.');
  const prefix = rgBin
    ? splitShellWords(rgBin).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(' ')
    : 'rationguard';
  return `${prefix} watch ${escaped}( |$)`;
}

/**
 * `pgrep -f` alone matches every process on the host, whoever owns it. A
 * foreign process whose cmdline happens to match the watcher pattern would
 * land in the kill list, `kill` would fail on it with EPERM, and the attach
 * would abort after the session and pipe-pane were wired but before the
 * watcher started. Restrict the reap to the invoking user's processes; the
 * uid form of `-u` is accepted by both procps and BSD/macOS pgrep.
 */
export function pgrepUserScope(getuid: (() => number) | null | undefined = process.getuid): string[] {
  return typeof getuid === 'function' ? ['-u', String(getuid())] : [];
}

/** Returns a process's command line as `ps` prints it; throws on a non-zero exit. */
export type PsRunner = (pid: string) => string;

const PS_TIMEOUT_MS = 2000;

const runPs: PsRunner = pid =>
  execFileSync('ps', ['-ww', '-o', 'args=', '-p', pid], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: PS_TIMEOUT_MS,
  });

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Whether the watcher process `pid` was started with a `--run-dir=` that
 * resolves to `runDir`. Control-socket session names are unique only per run
 * dir, so the session name alone would match a namesake's watcher (#750). A
 * missing or relative value proves nothing (it depends on the watcher's own
 * environment or cwd) and does not match, nor does a process that has exited.
 * Throws when `ps` itself cannot run.
 */
export function watcherUsesRunDir(pid: string, runDir: string, ps: PsRunner = runPs): boolean {
  let args: string;
  try {
    args = ps(pid);
  } catch (err) {
    if ((err as { status?: unknown }).status === 1) return false;
    throw err;
  }
  const value = / --run-dir=(.*)/.exec(args.replace(/\n+$/, ''))?.[1];
  if (value === undefined) return false;
  const target = canonicalDir(runDir);
  // ps joins arguments with spaces and a path may hold spaces too, so try
  // each place where the next flag could start.
  const parts = value.split(' --');
  return parts.some((_, i) => {
    const candidate = parts.slice(0, i + 1).join(' --');
    return isAbsolute(candidate) && canonicalDir(candidate) === target;
  });
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let current = '';
  let started = false;
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const char of input) {
    if (escaping) {
      escaping = false;
      // POSIX line continuation: backslash-newline is removed entirely,
      // both outside quotes and inside double quotes.
      if (char === '\n') continue;
      if (quote === '"' && !'$`"\\'.includes(char)) current += '\\';
      current += char;
      started = true;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if ((char === '"' || char === "'") && quote === null) {
      quote = char;
      started = true;
      continue;
    }
    if (char === quote) {
      quote = null;
      continue;
    }
    if (/\s/.test(char) && quote === null) {
      if (started) {
        words.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    current += char;
    started = true;
  }

  if (escaping) {
    current += '\\';
    started = true;
  }
  if (quote) throw new Error('Unterminated quote in command arguments');
  if (started) words.push(current);
  return words;
}

export function buildCliCommand(cliCommand: string, cliArgs?: string): string {
  const words = [...splitShellWords(cliCommand), ...(cliArgs ? splitShellWords(cliArgs) : [])];
  if (words.length === 0) throw new Error('CLI command cannot be empty');
  return words.map(shellQuote).join(' ');
}

/**
 * Logging preferences the pipe-pane watcher reads from its own environment. tmux
 * runs the pipe-pane command in a shell spawned by the tmux server, which
 * does not inherit the attaching client's environment, so these must be
 * prefixed onto the command (like `PLUK_RUN_DIR`) for them to take effect.
 */
const FORWARDED_WATCH_ENV = ['PLUK_LOG_MAX_BYTES', 'PLUK_LOG_KEEP_LINES', 'PLUK_LOG_FORMAT'] as const;

export function buildPipePaneCommand(opts: {
  runDir: string;
  plukBin: string;
  session: string;
  cli: string;
  includeRaw: boolean;
  logFile: string;
  /** Environment to forward {@link FORWARDED_WATCH_ENV} from; unset or empty values are omitted. */
  env?: NodeJS.ProcessEnv;
}): string {
  const plukWords = splitShellWords(opts.plukBin);
  if (plukWords.length === 0) throw new Error('pluk command cannot be empty');

  const forwarded = FORWARDED_WATCH_ENV.flatMap(name => {
    const value = opts.env?.[name];
    return value ? [`${name}=${shellQuote(value)}`] : [];
  });

  return [
    `PLUK_RUN_DIR=${shellQuote(opts.runDir)}`,
    ...forwarded,
    ...plukWords.map(shellQuote),
    'watch',
    shellQuote(opts.session),
    `--cli=${shellQuote(opts.cli)}`,
    opts.includeRaw ? '--include-raw' : '',
    '>>',
    shellQuote(opts.logFile),
  ].filter(Boolean).join(' ');
}

function findExecutable(candidates: string[]): string {
  for (const candidate of candidates) {
    try {
      return execFileSync('which', [candidate], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      // try next candidate
    }
  }
  return '';
}

function resolveCliCommand(cli: string): string {
  const CLI_COMMANDS: Record<string, string> = {
    claude: 'claude',
    copilot: 'copilot',
    gemini: 'gemini',
    goose: 'goose session',
    codex: 'codex',
    aider: 'aider',
    omp: 'omp',
    bob: 'bob',
  };
  return CLI_COMMANDS[cli] ?? cli;
}

function resolveDangerousFlag(cli: string): string {
  const DANGEROUS_FLAGS: Record<string, string> = {
    claude: '--dangerously-skip-permissions',
    copilot: '--allow-all-tools',
    codex: '--full-auto',
    omp: '--approval-mode yolo',
    bob: '--approval-mode yolo',
    gemini: '--yolo',
    aider: '--yes-always',
  };
  return DANGEROUS_FLAGS[cli] ?? '';
}

// Env-var prefixes for CLIs whose auto-approve switch is a setting, not a flag.
function resolveDangerousEnv(cli: string): string {
  const DANGEROUS_ENV: Record<string, string> = {
    goose: 'GOOSE_MODE=auto',
  };
  return DANGEROUS_ENV[cli] ?? '';
}

/**
 * Budget for the `npx --yes <spec> version` probe in {@link resolvePlukBin}.
 * Much larger than the tmux bound because a legitimate probe downloads the
 * package from the registry; a stalled network still must not hang attach
 * indefinitely — the probe is abandoned and the pipe-pane skipped with a
 * warning instead.
 */
const NPX_PROBE_TIMEOUT_MS = 60_000;

/**
 * Resolve the pluk binary for the pipe-pane command: a `pluk`/`pluk-classify`
 * already on PATH, else the running release via `npx --yes <spec>`, else ''.
 * `npxProbeTimeoutMs` and `lookup` are injection seams for tests.
 */
export function resolvePlukBin(
  npxProbeTimeoutMs: number = NPX_PROBE_TIMEOUT_MS,
  lookup: (candidates: string[]) => string = findExecutable,
): string {
  const path = lookup(['pluk', 'pluk-classify']);
  if (path) return shellQuote(path);

  // Pin to the running release: the pipe-pane must run the same pluk that
  // performed the attach, not whatever `latest` the registry serves.
  const spec = plukPackageSpec();
  try {
    execFileSync('npx', ['--yes', spec, 'version'], { stdio: 'ignore', timeout: npxProbeTimeoutMs });
    return `npx --yes ${spec}`;
  } catch {
    // not available (or the probe timed out on a stalled network)
  }

  return '';
}

/**
 * Resolve the rationguard command without ever fetching it implicitly.
 *
 * The old `npx --yes @hivecommons/rationguard` fallback ran whatever
 * `latest` the registry served at attach time — a process that reads the
 * private session log and, with `--rebuttal=send`, types into the agent's
 * tmux session. Only an explicit override (`--rationguard-bin` /
 * `PLUK_RATIONGUARD_BIN`) or a binary already on PATH is accepted; the
 * caller decides the version, not the registry's `latest` tag.
 */
export function resolveRationguardBin(
  override?: string,
  env: NodeJS.ProcessEnv = process.env,
  lookup: (candidates: string[]) => string = findExecutable,
): string {
  const explicit = (override ?? env['PLUK_RATIONGUARD_BIN'] ?? '').trim();
  if (explicit) {
    const [first] = splitShellWords(explicit);
    if (!first || !lookup([first])) {
      throw new Error(
        `--rationguard-bin / PLUK_RATIONGUARD_BIN command not found or not executable: ${explicit}`,
      );
    }
    return explicit;
  }
  const found = lookup(['rationguard']);
  if (found) return shellQuote(found);
  throw new Error(
    'rationguard not found on PATH. Install it (npm install -g @hivecommons/rationguard) ' +
      'or pass --rationguard-bin=COMMAND (also PLUK_RATIONGUARD_BIN).',
  );
}

function detectTerminal(): 'iterm2' | 'terminal' | 'unknown' {
  const termProgram = process.env['TERM_PROGRAM'] ?? '';
  if (termProgram === 'iTerm.app') return 'iterm2';
  if (termProgram === 'Apple_Terminal') return 'terminal';
  if (process.platform === 'darwin') return 'terminal';
  return 'unknown';
}

function resolveTmuxPath(): string {
  return findExecutable(['tmux']) || 'tmux';
}

function openInNewWindow(session: string, hostLabel: string, attachCommand: string, hint: string): void {
  const terminal = detectTerminal();

  switch (terminal) {
    case 'iterm2':
      try {
        execFileSync(
          'osascript',
          ['-e', `tell application "iTerm2" to create window with default profile command ${appleScriptString(attachCommand)}`],
          { stdio: 'ignore' },
        );
        diagnosticLog('info', `Opened iTerm2 window attached to ${hostLabel} session: ${session}`, '');
        return;
      } catch {
        // fall through
      }
      break;

    case 'terminal':
      try {
        execFileSync(
          'osascript',
          ['-e', `tell application "Terminal" to do script ${appleScriptString(attachCommand)}`],
          { stdio: 'ignore' },
        );
        diagnosticLog('info', `Opened Terminal window attached to ${hostLabel} session: ${session}`, '');
        return;
      } catch {
        // fall through
      }
      break;
  }

  diagnosticLog('info', `To interact with the agent: ${hint}`, '');
}

// mutation-shard-cut: mutation.yml splits this file into two Stryker shards after this line.
const VERIFY_TIMEOUT_MS = 3000;
const VERIFY_POLL_MS = 100;

// attach is fully synchronous (execFileSync); Atomics.wait is Node's only
// synchronous sleep, so do not swap it for setTimeout.
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Bounded post-wire check: the pane pipe is open and this session's watcher
 * published its per-session stats/watch-<session>.json snapshot after `since`.
 * The shared stats/watch.json is rewritten by every watcher in the run dir, so
 * reading it would let a live sibling mask a watcher that never started
 * (#630). Returns false on timeout; never throws.
 */
function verifyCapture(session: string, runDir: string, since: number, isPiped: () => boolean): boolean {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS;
  for (;;) {
    let piped = false;
    try {
      piped = isPiped();
    } catch {
      // the session host could not answer; treated as not verified
    }
    const updatedAt = readLocalStatsUpdatedAt('watch', runDir, session);
    if (piped && updatedAt !== null && updatedAt >= since) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(VERIFY_POLL_MS);
  }
}

export function attach(opts: AttachOptions): void {
  const session = opts.session;
  validateSessionName(session);
  const cli = opts.cli ?? 'claude';
  const cliCmd = opts.cliCommand ?? resolveCliCommand(cli);
  // The pipe-pane shell runs in the tmux server's cwd, so a relative run dir
  // must be pinned to pluk's cwd before it is written into that command.
  const runDir = resolve(resolveRunDir(opts.runDir));
  // tmux silently falls back to $HOME when chdir fails, so check an explicit
  // --dir up front; resolve() pins a relative path to pluk's cwd, not tmux's.
  let workDir = process.cwd();
  if (opts.workDir !== undefined) {
    if (opts.workDir === '') throw new Error('--dir requires a non-empty path');
    workDir = resolve(opts.workDir);
    let isDir = false;
    try {
      isDir = statSync(workDir).isDirectory();
    } catch {
      // missing or unreadable: reported below
    }
    if (!isDir) throw new Error(`--dir is not a directory: ${opts.workDir}`);
  }
  const backend = resolveBackend(opts.backend);
  const verbose = opts.verbose ?? false;

  const log = verbose
    ? (msg: string) => diagnosticLog('info', msg)
    : (_msg: string) => {};

  log(`session=${session} cli=${cli} runDir=${runDir} workDir=${workDir}`);

  // Resolve before any tmux side effect so a missing rationguard fails the
  // attach cleanly instead of leaving a half-wired session behind.
  const rgBin = opts.rationguard ? resolveRationguardBin(opts.rationguardBin) : '';
  if (rgBin) log(`rationguard binary: ${rgBin}`);

  const logsDir = join(runDir, 'logs');
  log(`Securing run directory: ${runDir}`);
  ensurePrivateDirectory(runDir);
  log(`Securing logs directory: ${logsDir}`);
  ensurePrivateDirectory(logsDir);

  const plukBin = resolvePlukBin();
  log(`pluk binary: ${plukBin || '(not found)'}`);
  const logFile = join(logsDir, `${session}.jsonl`);
  log(`log file: ${logFile}`);
  ensurePrivateLogFile(logFile);

  // Build and size-check before any tmux side effect so an oversized command
  // fails the attach instead of orphaning a freshly created session.
  const pipeCmd = plukBin
    ? buildPipePaneCommand({
      runDir,
      plukBin,
      session,
      cli,
      includeRaw: !opts.noRaw,
      logFile,
      env: process.env,
    })
    : '';

  // A session on a control socket is found first, whichever backend a new one
  // would get, so a repeat attach never creates a namesake on tmux.
  const controlExists = controlHasSession(session, runDir);
  const sessionExists = controlExists || tmuxHasSession(session);
  const controlled = controlExists || (!sessionExists && backend !== 'tmux');
  const hostLabel = controlled ? (controlExists ? (controlBackend(session, runDir) ?? 'unknown') : backend) : 'tmux';
  if (sessionExists && !controlExists && backend !== 'tmux') {
    diagnosticLog('warn', `--backend=${backend} was set but session already exists on tmux; it stays there.`);
  }
  const reattachHint = controlled
    ? `pluk open ${session} ${shellQuote(`--run-dir=${runDir}`)}`
    : `tmux attach -t ${session}`;
  if (pipeCmd && !controlled) assertPipePaneCommandFits(pipeCmd);

  let wireStartedAt = 0;
  const wirePipePane = (): void => {
    if (pipeCmd) {
      wireStartedAt = Date.now();
      log(`pipe-pane command: ${pipeCmd}`);
      diagnosticLog('info', `Attaching pluk pipe-pane: ${cli}`, '');
      if (controlled) {
        controlCall(session, { op: 'pipe', command: pipeCmd }, runDir);
      } else {
        log(`pipe-pane target: ${exactTarget(session)}`);
        tmuxPipePane(session, pipeCmd);
      }
      log('pipe-pane attached successfully');
    } else {
      diagnosticLog('warn', 'pluk binary not found, skipping pipe-pane attachment');
      diagnosticLog('info', 'Install globally: npm install -g @hivecommons/pluk', '');
    }
  };

  log(`${hostLabel} session "${session}" exists: ${sessionExists}`);

  if (!sessionExists) {
    let fullCmd = buildCliCommand(cliCmd, opts.cliArgs);
    if (opts.dangerouslySkipPermissions) {
      const dangerFlag = resolveDangerousFlag(cli);
      const dangerEnv = resolveDangerousEnv(cli);
      if (dangerEnv) fullCmd = `${dangerEnv} ${fullCmd}`;
      if (dangerFlag) {
        // Word-split: some flags are two tokens (omp's `--approval-mode yolo`),
        // and a single shellQuote() would hand the CLI one argv entry.
        fullCmd += ` ${splitShellWords(dangerFlag).map(shellQuote).join(' ')}`;
      } else if (!dangerEnv) {
        diagnosticLog('warn', `--dangerous has no known auto-approve flag for cli=${cli}; starting without it`);
      }
    }
    diagnosticLog('info', `Creating ${hostLabel} session: ${session}`, '');
    if (controlled) {
      // A socket left by a killed host reads as absent everywhere else, so it
      // must not stop a new host of that name from binding its path.
      controlClearStaleSocket(session, runDir);
      controlNewSession(session, workDir, runDir, backend);
    } else {
      log(`execFile: tmux new-session -d -s ${shellQuote(session)} -c ${shellQuote(workDir)}`);
      tmuxNewSession(session, workDir);
    }
    wirePipePane();

    diagnosticLog('info', `Starting ${cli}: ${fullCmd}`, '');
    if (controlled) {
      sendControl({ session, text: fullCmd, enter: true, runDir });
    } else {
      const sendArgs = ['send-keys', '-t', exactTarget(session), '--', fullCmd, 'Enter'];
      log(`execFile: tmux ${sendArgs.map(shellQuote).join(' ')}`);
      runWithSendStats(sendArgs, tmuxRunInherited, runDir);
    }
  } else {
    diagnosticLog('info', `Attaching to existing ${hostLabel} session: ${session}`, '');
    if (opts.dangerouslySkipPermissions) {
      const dangerFlag = resolveDangerousFlag(cli);
      const dangerEnv = resolveDangerousEnv(cli);
      if (dangerFlag || dangerEnv) {
        const label = [dangerEnv, dangerFlag].filter(Boolean).join(' ');
        let restartCmd = buildCliCommand(cliCmd, opts.cliArgs);
        if (dangerFlag) {
          restartCmd += ` ${splitShellWords(dangerFlag).map(shellQuote).join(' ')}`;
        }
        if (dangerEnv) restartCmd = `${dangerEnv} ${restartCmd}`;
        diagnosticLog('warn', `--dangerous was set but session already exists. The CLI may not have ${label} enabled.`);
        const restart = controlled
          ? `pluk send ${session} C-c --run-dir=${shellQuote(runDir)} && pluk send ${session} --run-dir=${shellQuote(runDir)} --enter --text=${shellQuote(restartCmd)}`
          : `pluk send ${session} C-c && tmux send-keys -t ${shellQuote(exactTarget(session))} -- ${shellQuote(restartCmd)} Enter`;
        diagnosticLog('info', `To restart with permissions skipped: ${restart}`, '');
      }
    }
    if (opts.cliCommand !== undefined) {
      diagnosticLog('warn', '--command was set but session already exists; the running CLI was not restarted.');
    }
    if (opts.cliArgs !== undefined) {
      diagnosticLog('warn', '--cli-args was set but session already exists; the running CLI was not restarted.');
    }
    if (opts.workDir !== undefined) {
      diagnosticLog('warn', '--dir was set but session already exists; the working directory of the existing session was not changed.');
    }
    wirePipePane();
  }

  diagnosticLog('info', `Pluk logs: ${logFile}`, '');

  // Without a pipe command the missing-binary warning above already said capture is off.
  const isPiped = controlled
    ? (): boolean => controlCall(session, { op: 'info' }, runDir).piped === true
    : (): boolean => tmuxPanePipeActive(session);
  const captureVerified = pipeCmd ? verifyCapture(session, runDir, wireStartedAt, isPiped) : true;
  if (!captureVerified) {
    diagnosticLog('warn', `capture for ${session} was not confirmed (the pane pipe is not open on its host or stats/watch-${session}.json did not appear); the session may be unmonitored. See runbooks/attach-failure.md`);
  }
  // A scripted caller (a hive agent wiring a monitored session) cannot read
  // the stderr warnings above, so --require-capture turns them into the
  // process's exit status: the session runs unmonitored and attach says so
  // with exit 1 (#696). Checked before the rationguard spawn: a watcher
  // reading a log nothing writes is not a session worth keeping, and before
  // the tmux attach so a supervisor's terminal is not taken over first.
  if (opts.requireCapture && (!pipeCmd || !captureVerified)) {
    diagnosticLog('error', `--require-capture: ${pipeCmd
      ? `capture for ${session} was not confirmed (the pane pipe is not open on its host or stats/watch-${session}.json did not appear)`
      : 'no pluk binary was found, so the pipe-pane was not wired'}; the session is running unmonitored. See runbooks/attach-failure.md`);
    process.exit(1);
  }

  if (opts.rationguard) {
    if (!opts.noOpen) {
      const attachCommand = controlled
        ? `${plukBin || 'pluk'} open ${session} ${shellQuote(`--run-dir=${runDir}`)}`
        : `${shellQuote(resolveTmuxPath())} attach -t ${shellQuote(exactTarget(session))}`;
      log(`opening terminal window (command=${attachCommand}, terminal=${detectTerminal()})`);
      openInNewWindow(session, hostLabel, attachCommand, reattachHint);
    } else {
      log('skipping terminal window (--no-open)');
    }

    // Both patterns may match the same process; collect PIDs once so kill never sees duplicates.
    const patterns = new Set([rationguardWatcherPattern(session, rgBin), rationguardWatcherPattern(session)]);
    const pids = new Set<string>();
    for (const pattern of patterns) {
      try {
        const existing = execFileSync('pgrep', [...pgrepUserScope(), '-f', pattern], {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        for (const p of existing.split('\n')) {
          if (!p || p === String(process.pid)) continue;
          // A same-named session in another run dir keeps its watcher.
          if (controlled && !watcherUsesRunDir(p, runDir)) continue;
          pids.add(p);
        }
      } catch {
        // no existing watchers for this pattern, or ps cannot tell whose they are
      }
    }
    if (pids.size > 0) {
      const list = [...pids];
      log(`killing ${list.length} existing rationguard watcher(s) for ${session}: ${list.join(', ')}`);
      // Reap per PID: a watcher that exited since pgrep must not abort a half-wired attach.
      for (const pid of list) {
        try {
          execFileSync('kill', [pid], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8' });
        } catch (err) {
          const stderrText = String((err as { stderr?: unknown }).stderr ?? '');
          if (/no such process/i.test(stderrText)) {
            log(`watcher ${pid} already exited; nothing to kill`);
          } else {
            diagnosticLog('warn', `could not kill stale rationguard watcher ${pid}; continuing`);
          }
        }
      }
    }

    const rgArgs = [
      ...splitShellWords(rgBin),
      'watch',
      session,
      `--run-dir=${runDir}`,
      `--cli=${cli}`,
      ...(opts.rebuttal ? [`--rebuttal=${opts.rebuttal}`] : []),
      ...(verbose ? ['--verbose'] : []),
      ...(opts.rationguardArgs ?? []),
    ];
    log(`rationguard command: ${rgArgs.map(shellQuote).join(' ')}`);

    diagnosticLog('info', `Starting rationguard watcher in this terminal...`, '');
    diagnosticLog('info', `Detections will appear here. Ctrl+C to stop.\n`, '');

    const [cmd, ...args] = rgArgs;
    // Register before spawning: the watcher can signal readiness (and a SIGINT
    // can arrive) the instant it starts, and an unhandled SIGINT would kill us
    // with the default disposition instead of reaping the watcher and exiting 0.
    // `watcher` is assigned right after the spawn; a signal in the gap has
    // nothing to reap yet and just exits.
    // A pid-targeted SIGTERM (a bare `kill <pid>`, pkill, systemd, container
    // stop) does not reach the spawned watcher either, and Node's default SIGTERM
    // disposition would orphan a watcher that keeps reading the session log and,
    // with --rebuttal=send, keeps typing rebuttals into the agent's terminal
    // after pluk is gone. Handle both so the watcher dies with attach.
    let watcher: ReturnType<typeof spawn> | undefined;
    const stopWithWatcher = (): void => {
      watcher?.kill();
      process.exit(0);
    };
    process.on('SIGINT', stopWithWatcher);
    process.on('SIGTERM', stopWithWatcher);
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      detached: false,
      // Its rebuttals go through pluk-send, which finds a controlled session
      // by run dir.
      env: { ...process.env, PLUK_RUN_DIR: runDir },
    });
    watcher = child;

    child.on('error', err => {
      diagnosticLog('error', `Failed to start rationguard (${cmd}): ${err.message}`, '');
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      process.exit(code ?? (signal ? 1 : 0));
    });
  } else {
    if (!opts.noOpen) {
      diagnosticLog('info', `\nAttaching to ${hostLabel} session...`, '');
      try {
        if (controlled) controlAttach(session, runDir);
        else tmuxAttach(session);
      } catch {
        diagnosticLog('info', `Session detached. To reattach: ${reattachHint}`, '');
      }
    } else if (captureVerified) {
      diagnosticLog('info', `\nSession ready. To interact: ${reattachHint}`, '');
      diagnosticLog('info', `To monitor: pluk subscribe ${session} --run-dir=${runDir}`, '');
    }
  }
}
