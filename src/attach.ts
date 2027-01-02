import { execFileSync, spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateLogFile, resolveRunDir, validateSessionName } from './run-dir.js';
import { log as diagnosticLog } from './diagnostics.js';
import { readLocalStatsUpdatedAt } from './local-stats.js';
import { assertPipePaneCommandFits, exactTarget, tmuxAttach, tmuxHasSession, tmuxNewSession, tmuxPanePipeActive, tmuxPipePane, tmuxRunInherited } from './tmux.js';
import { controlAttach, controlBackend, controlCall, controlClearStaleSocket, controlHasSession, controlNewSession } from './control.js';
import { envPositiveInt } from './env.js';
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
  /**
   * A generic companion command pluk spawns, reaps and counts for the
   * session instead of the rationguard watcher — the mechanism
   * `--rationguard` is the sugar for (#845). Mutually exclusive with the
   * rationguard options ({@link rationguard}, {@link rationguardBin},
   * {@link rationguardArgs}, {@link rebuttal}): those are the thin wrapper
   * that builds the rationguard {@link CompanionSpec}.
   */
  companion?: CompanionSpec;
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
 * A companion command pluk spawns, reaps and counts per session — the
 * generic mechanism `--rationguard` is the sugar for (#845). The command
 * line pluk builds from a spec is
 *
 *   <bin words> <head words> <session> --run-dir=<runDir> <args...>
 *
 * and every pgrep matcher that must find the spawned process again (the
 * attach reap, the `pluk sessions` count and its cannot-count veto) is
 * derived from the same spec, so the spawn and the matchers cannot drift
 * apart (#832). The bin words and the head identify the companion on the
 * process table, the session name makes the match per-session, and the
 * `--run-dir=` flag pluk itself appends narrows it to one run dir for a
 * session on a control socket (#750).
 */
export interface CompanionSpec {
  /**
   * The command to spawn, as shell words: a bare name is looked up on PATH,
   * extra words become leading arguments (e.g. `'npx --yes pkg'`). Omitted
   * means the spec describes the command's shape only: a pattern built from
   * it matches a command of ANY binary with that head — what the sessions
   * veto uses — so it cannot count (it cannot be told apart from pluk's own
   * `watch`). A spec passed to {@link attach} must carry one.
   */
  bin?: string;
  /**
   * The leading argv between the bin words and the session name — the
   * companion's subcommand, e.g. `['watch']` for the rationguard watcher.
   */
  head: string[];
  /**
   * Extra arguments appended after pluk's own `--run-dir=` flag, the
   * forwarding path for companion-specific flags (see
   * {@link AttachOptions.rationguardArgs} for why flags must not be spliced
   * into the bin).
   */
  args?: string[];
}

/**
 * The rationguard watcher's {@link CompanionSpec}: the sugar behind
 * `--rationguard` / `--rationguard-bin` / `--rationguard-args` /
 * `--rebuttal` (#845). `bin` defaults to the plain `rationguard` PATH
 * command, so a spec built without one matches watchers of the default
 * command — what the reap and the sessions count run alongside the
 * resolved command, so a watcher spawned under one form is still found
 * after the other is configured.
 */
export function rationguardCompanionSpec(
  opts: {
    bin?: string;
    cli?: string;
    rebuttal?: 'log' | 'send';
    verbose?: boolean;
    extraArgs?: string[];
  } = {},
): CompanionSpec {
  return {
    bin: opts.bin ?? 'rationguard',
    head: ['watch'],
    args: [
      ...(opts.cli === undefined ? [] : [`--cli=${opts.cli}`]),
      ...(opts.rebuttal === undefined ? [] : [`--rebuttal=${opts.rebuttal}`]),
      ...(opts.verbose ? ['--verbose'] : []),
      ...(opts.extraArgs ?? []),
    ],
  };
}

/**
 * The leading argv of a companion's command line: the bin's words, the
 * spec's head, then the session name. The spawn site, the reap/count
 * pattern ({@link companionWatcherPattern}) and the `pluk sessions` veto
 * signature ({@link companionWatcherSignature}) all derive from this head,
 * so the command order is encoded once instead of being re-encoded at four
 * sites that could drift apart (#832). A spec without a {@link
 * CompanionSpec.bin} yields the head of a command of any binary.
 */
export function companionCommandHead(spec: CompanionSpec, session: string): string[] {
  return [...(spec.bin === undefined ? [] : splitShellWords(spec.bin)), ...spec.head, session];
}

/**
 * Build the pgrep -f ERE that matches ONLY this session's companion
 * watchers, from the spec pluk spawns them with. pgrep -f does an
 * unanchored regex substring match, so a bare `<bin> <head> <session>`
 * prefix-matches every session whose name starts with ours (attaching
 * "agent" would kill — and silently disable — the companion watcher of
 * "agent-2"). Dots in session names are regex wildcards with the same
 * overmatch effect. Escape them and require a word boundary (a space —
 * pgrep renders cmdline arg separators as spaces — or end-of-cmdline)
 * after the session name.
 *
 * The prefix comes from {@link companionCommandHead}, the same head the
 * spawn uses, so a reshaped spawn argument order cannot silently hide a
 * live watcher from the reap (#832).
 *
 * `runDir` narrows the match to watchers of that run dir. Pass it for a
 * session on a control socket, whose name is only unique within its run dir
 * (#750); leave it out for tmux, where the name is unique on the server and a
 * re-attach under another run dir must still find the old watcher.
 */
export function companionWatcherPattern(spec: CompanionSpec, session: string, runDir?: string): string {
  const prefix = companionCommandHead(spec, session)
    .map(escapeRegex)
    .join(' ');
  if (runDir !== undefined) return `${prefix}${runDirArgPattern(runDir)}`;
  return `${prefix}( |$)`;
}

/**
 * The `pgrep -f` signature `pluk sessions` uses as its cannot-count veto: a
 * companion's `<head> <session> --run-dir=` tail with the bin dropped, so
 * it matches a watcher of any binary — including `pluk watch`, which is why
 * sessions.ts only vetoes a count of 0 with it and never counts by it. The
 * head is the same one the spawn uses ({@link companionCommandHead}), so
 * the veto cannot drift from real watcher command lines (#832).
 */
export function companionWatcherSignature(spec: CompanionSpec, session: string, runDir?: string): string {
  const escaped = [...spec.head, session].map(escapeRegex).join(' ');
  return `${escaped}${runDir === undefined ? ' --run-dir=' : runDirArgPattern(runDir)}`;
}

/**
 * The leading argv of every rationguard watcher command pluk spawns, as the
 * rationguard {@link CompanionSpec} builds it. Kept for existing consumers;
 * the spec-driven builders are {@link companionCommandHead} and its
 * siblings.
 */
export function watcherCommandHead(rgBin: string, session: string): string[] {
  return companionCommandHead(rationguardCompanionSpec({ bin: rgBin }), session);
}

/**
 * The pgrep -f reap/count pattern for this session's rationguard watchers —
 * {@link companionWatcherPattern} over the rationguard {@link
 * CompanionSpec}. `rgBin` defaults to the plain `rationguard` command, so
 * the pattern also finds watchers spawned without an override.
 */
export function rationguardWatcherPattern(session: string, rgBin?: string, runDir?: string): string {
  return companionWatcherPattern(rationguardCompanionSpec({ bin: rgBin }), session, runDir);
}

/**
 * The `pgrep -f` cannot-count veto for rationguard watchers — {@link
 * companionWatcherSignature} over the rationguard {@link CompanionSpec}.
 */
export function rationguardWatcherSignature(session: string, runDir?: string): string {
  return companionWatcherSignature(rationguardCompanionSpec(), session, runDir);
}

/** Optional flags of the spawned watcher command ({@link watcherCommandArgs}). */
export interface WatcherCommandOptions {
  rebuttal?: 'log' | 'send';
  verbose?: boolean;
  /** Forwarded watcher flags, appended after pluk's own (see {@link AttachOptions.rationguardArgs}). */
  extraArgs?: string[];
}

/**
 * The argv `pluk attach --rationguard` spawns: the head from
 * {@link companionCommandHead}, then pluk's own flags — `--run-dir=` first,
 * spelled with `=` — then the watcher flags the rationguard sugar forwards.
 * The matchers that find the watcher again (the attach reap, the `pluk
 * sessions` count and its veto) all assume this order;
 * test/watcher-contract.test.js builds this argv through attach's own code
 * path and fails CI when a reshape breaks them (#832).
 */
export function watcherCommandArgs(
  rgBin: string,
  session: string,
  runDir: string,
  cli: string,
  options: WatcherCommandOptions = {},
): string[] {
  return companionCommandArgs(
    rationguardCompanionSpec({
      bin: rgBin,
      cli,
      rebuttal: options.rebuttal,
      verbose: options.verbose,
      extraArgs: options.extraArgs,
    }),
    session,
    runDir,
  );
}

/**
 * The argv pluk spawns for a companion: the head from {@link
 * companionCommandHead}, then pluk's own `--run-dir=` flag — spelled with
 * `=`, and the anchor the run-dir-scoped reap pattern matches — then the
 * spec's forwarded args. The matchers that find the companion again (the
 * attach reap, the `pluk sessions` count and its veto) all assume this
 * order.
 */
export function companionCommandArgs(spec: CompanionSpec, session: string, runDir: string): string[] {
  return [...companionCommandHead(spec, session), `--run-dir=${runDir}`, ...(spec.args ?? [])];
}

/**
 * Escape literal text for the `pgrep -f` patterns built here. Exported so a
 * consumer that builds its own pattern escapes the same characters.
 */
export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * ERE for the `--run-dir=` argument of a watcher, resolved the way attach
 * writes it. A run dir may contain spaces, so only a following flag or the end
 * of the command line ends it: `/run/a` must not match `/run/a b`.
 */
export function runDirArgPattern(runDir: string): string {
  return `( .*)? --run-dir=${escapeRegex(resolve(runDir))}( -|$)`;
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

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Split a command string into words the way attach() splits
 * `rationguardBin` and a companion's `bin`: POSIX quoting and backslash
 * escapes, no expansion.
 */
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
 * Knobs the pipe-pane watcher reads from its own environment: the logging
 * preferences, plus the two timeout bounds its capture polls honor (the tmux
 * queries of `tmuxCapturePane` and the per-request bound of `controlCapture`).
 * tmux runs the pipe-pane command in a shell spawned by the tmux server, which
 * does not inherit the attaching client's environment, so these must be
 * prefixed onto the command (like `PLUK_RUN_DIR`) for them to take effect —
 * without the two timeout knobs here, an operator shortening pluk's bounded
 * waits would shorten its own polls but leave the watcher's at the defaults.
 * `PLUK_CONTROL_TIMEOUT_MS` (the batch helper `watch` never spawns) and
 * `PLUK_STATE_FLUSH_MS` (a test knob that can drop a deferred verdict) stay
 * unforwarded.
 */
const FORWARDED_WATCH_ENV = [
  'PLUK_LOG_MAX_BYTES',
  'PLUK_LOG_KEEP_LINES',
  'PLUK_LOG_FORMAT',
  'PLUK_CONTROL_CALL_TIMEOUT_MS',
  'PLUK_CONTROL_MAX_REPLY_BYTES',
  'PLUK_TMUX_QUERY_TIMEOUT_MS',
] as const;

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

/**
 * Validate a generic {@link CompanionSpec} before any session side effect,
 * the way {@link resolveRationguardBin} does for the sugar: the spec must
 * name a bin command, and its first word must exist on PATH (extra words
 * are leading arguments, not a path of their own). Unlike the sugar there
 * is no implicit fetch and no env override — the caller names the exact
 * command, so a missing one is the caller's error, not something to look
 * up. `lookup` is an injection seam for tests.
 */
export function resolveCompanionSpec(
  spec: CompanionSpec,
  lookup: (candidates: string[]) => string = findExecutable,
): CompanionSpec {
  if (spec.bin === undefined || spec.bin.trim() === '') {
    throw new Error('companion spec requires a bin command to spawn (shell words, e.g. "mywatcher" or "npx --yes mywatcher")');
  }
  const [first] = splitShellWords(spec.bin);
  if (!first || !lookup([first])) {
    throw new Error(`companion command not found or not executable: ${spec.bin}`);
  }
  return spec;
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

/**
 * Budget for the `osascript` window opener in {@link openInNewWindow} — the
 * last external call in the attach wiring path that was unbounded (#805):
 * on the first attach macOS can hold the Apple event while the Automation
 * permission dialog ("...wants to control iTerm2") waits for the user, and
 * an unresponsive terminal app may never accept the event at all. Generous,
 * like the npx probe's bound, because answering that dialog legitimately
 * takes time; but bounded, because the watcher, not the window, is the
 * feature: a stalled opener is abandoned with the window-open warning and
 * attach goes on to start the watcher.
 */
const WINDOW_OPEN_TIMEOUT_MS = 60_000;

// Without a reason, a refused automation permission looks like attach never
// tried to open a window. stderr only: err.message repeats the whole command.
// A timed-out osascript carries neither stderr nor an exit status (Node kills
// the child with SIGTERM), so name the bound instead of reporting a bare
// `ETIMEDOUT` code the operator cannot act on.
function warnWindowNotOpened(terminal: string, err: unknown, timeoutMs: number): void {
  const { stderr, code, status } = err as { stderr?: unknown; code?: string; status?: number };
  const reason = code === 'ETIMEDOUT'
    ? `osascript did not answer within ${timeoutMs / 1000} s (a pending Automation permission dialog, or a terminal app that never responded); the window opener was abandoned`
    : String(stderr ?? '').trim() || code || `osascript exited with status ${status}`;
  diagnosticLog('warn', `could not open a ${terminal} window: ${reason}`);
}

/**
 * Open the attach command in a new terminal window (macOS only). `timeoutMs`
 * is an injection seam for tests; the production default bounds the
 * `osascript` call (see {@link WINDOW_OPEN_TIMEOUT_MS}). On timeout or
 * failure only the window is lost: the warning fires with a reason and the
 * caller goes on to start the watcher.
 */
export function openInNewWindow(
  session: string,
  hostLabel: string,
  attachCommand: string,
  hint: string,
  timeoutMs: number = WINDOW_OPEN_TIMEOUT_MS,
): void {
  const terminal = detectTerminal();

  switch (terminal) {
    case 'iterm2':
      try {
        execFileSync(
          'osascript',
          ['-e', `tell application "iTerm2" to create window with default profile command ${appleScriptString(attachCommand)}`],
          { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8', timeout: timeoutMs },
        );
        diagnosticLog('info', `Opened iTerm2 window attached to ${hostLabel} session: ${session}`, '');
        return;
      } catch (err) {
        warnWindowNotOpened('iTerm2', err, timeoutMs);
        // fall through
      }
      break;

    case 'terminal':
      try {
        execFileSync(
          'osascript',
          ['-e', `tell application "Terminal" to do script ${appleScriptString(attachCommand)}`],
          { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8', timeout: timeoutMs },
        );
        diagnosticLog('info', `Opened Terminal window attached to ${hostLabel} session: ${session}`, '');
        return;
      } catch (err) {
        warnWindowNotOpened('Terminal', err, timeoutMs);
        // fall through
      }
      break;
  }

  diagnosticLog('info', `To interact with the agent: ${hint}`, '');
}

// mutation-shard-cut: mutation.yml splits this file into two Stryker shards after this line.
const VERIFY_TIMEOUT_MS = 3000;
const VERIFY_POLL_MS = 100;

/**
 * `PLUK_VERIFY_TIMEOUT_MS` overrides {@link VERIFY_TIMEOUT_MS} when set to a
 * positive integer, so a test asserting the not-confirmed path does not wait
 * out the 3 s production window. Read per call, inside verifyCapture.
 */
export function verifyTimeoutMs(): number {
  return envPositiveInt('PLUK_VERIFY_TIMEOUT_MS', VERIFY_TIMEOUT_MS);
}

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
  const deadline = Date.now() + verifyTimeoutMs();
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

  // A companion is resolved before any tmux side effect so a missing command
  // fails the attach cleanly instead of leaving a half-wired session behind.
  // The rationguard options are sugar over the generic spec: passing both
  // shapes at once is a caller error, not something to merge silently.
  if (opts.companion !== undefined &&
      (opts.rationguard || opts.rationguardBin !== undefined || opts.rationguardArgs !== undefined || opts.rebuttal !== undefined)) {
    throw new Error('pass either companion or the rationguard options (--rationguard, --rationguard-bin, --rationguard-args, --rebuttal), not both');
  }
  let companionSpec: CompanionSpec | undefined;
  // Every spec whose watchers the reap must find: the spawn spec plus, for
  // the rationguard sugar, the default PATH command's — a watcher spawned
  // under one form must still be reaped after the other is configured.
  const reapSpecs: CompanionSpec[] = [];
  // The companion's name in progress and warning lines: the last word of its
  // command, so the rationguard sugar's messages keep their exact wording
  // ("rationguard watcher") and a generic companion is named by its own
  // binary instead of by rationguard's.
  let companionLabel = 'companion';
  if (opts.companion !== undefined) {
    companionSpec = resolveCompanionSpec(opts.companion);
    reapSpecs.push(companionSpec);
    companionLabel = splitShellWords(companionSpec.bin ?? '').at(-1) || 'companion';
  } else if (opts.rationguard) {
    const rgBin = resolveRationguardBin(opts.rationguardBin);
    log(`rationguard binary: ${rgBin}`);
    companionSpec = rationguardCompanionSpec({
      bin: rgBin,
      cli,
      rebuttal: opts.rebuttal,
      verbose,
      extraArgs: opts.rationguardArgs,
    });
    reapSpecs.push(companionSpec, rationguardCompanionSpec());
    companionLabel = 'rationguard';
  }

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

  if (companionSpec) {
    if (!opts.noOpen) {
      const attachCommand = controlled
        ? `${plukBin || 'pluk'} open ${session} ${shellQuote(`--run-dir=${runDir}`)}`
        : `${shellQuote(resolveTmuxPath())} attach -t ${shellQuote(exactTarget(session))}`;
      log(`opening terminal window (command=${attachCommand}, terminal=${detectTerminal()})`);
      openInNewWindow(session, hostLabel, attachCommand, reattachHint);
    } else {
      log('skipping terminal window (--no-open)');
    }

    // Patterns of different specs (the resolved command and the default one)
    // may match the same process; collect PIDs once so kill never sees duplicates.
    // A control-socket session shares its name with sessions in other run dirs, whose watchers must live.
    const scope = controlled ? runDir : undefined;
    const patterns = new Set(reapSpecs.map(spec => companionWatcherPattern(spec, session, scope)));
    const pids = new Set<string>();
    for (const pattern of patterns) {
      try {
        const existing = execFileSync('pgrep', [...pgrepUserScope(), '-f', pattern], {
          encoding: 'utf-8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        for (const p of existing.split('\n')) {
          if (p && p !== String(process.pid)) pids.add(p);
        }
      } catch {
        // no existing watchers for this pattern
      }
    }
    if (pids.size > 0) {
      const list = [...pids];
      log(`killing ${list.length} existing ${companionLabel} watcher(s) for ${session}: ${list.join(', ')}`);
      // Reap per PID: a watcher that exited since pgrep must not abort a half-wired attach.
      for (const pid of list) {
        try {
          execFileSync('kill', [pid], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf-8' });
        } catch (err) {
          const stderrText = String((err as { stderr?: unknown }).stderr ?? '');
          if (/no such process/i.test(stderrText)) {
            log(`watcher ${pid} already exited; nothing to kill`);
          } else {
            diagnosticLog('warn', `could not kill stale ${companionLabel} watcher ${pid}; continuing`);
          }
        }
      }
    }

    const companionArgv = companionCommandArgs(companionSpec, session, runDir);
    log(`${companionLabel} command: ${companionArgv.map(shellQuote).join(' ')}`);

    diagnosticLog('info', `Starting ${companionLabel} watcher in this terminal...`, '');
    diagnosticLog('info', `Detections will appear here. Ctrl+C to stop.\n`, '');

    const [cmd, ...args] = companionArgv;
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
      diagnosticLog('error', `Failed to start ${companionLabel} (${cmd}): ${err.message}`, '');
      process.exit(1);
    });
    child.on('exit', (code, signal) => {
      // stdio is inherited, so a watcher that fails on its own may say why, but
      // one killed by a signal (OOM, or a second attach reaping it) says nothing.
      if (signal || code) {
        diagnosticLog('warn', `${companionLabel} watcher for ${session} ${signal ? `was killed by ${signal}` : `exited with status ${code}`}; it is no longer watching the session`, '');
      }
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
