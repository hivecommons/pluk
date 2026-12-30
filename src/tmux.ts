import { execFileSync } from 'node:child_process';
import { envPositiveInt } from './run-dir.js';

/**
 * Shared seam for every synchronous `tmux` invocation in pluk.
 *
 * Before this module existed, attach.ts, sessions.ts, watch.ts, and send.ts
 * each called `execFileSync('tmux', ...)` directly, and each picked its own
 * stdio/encoding/timeout options independently. Routing every call through
 * here keeps the per-command options in one place and makes the tmux dependency explicit
 * and swappable (e.g. for testing) rather than duplicated ad hoc.
 */

// The read-only queries (list-sessions, capture-pane), send-keys and the
// one-shot wiring commands (has-session, new-session -d, pipe-pane) are
// bounded so a hung tmux server throws ETIMEDOUT instead of blocking the
// caller indefinitely — attach wires a session in stages, and an unbounded
// call could freeze it between side effects, leaving a session that exists
// but has no capture and no CLI. Only the interactive `attach` command is
// deliberately left unbounded.
const TMUX_QUERY_TIMEOUT_MS = 5000;

/**
 * `PLUK_TMUX_QUERY_TIMEOUT_MS` overrides {@link TMUX_QUERY_TIMEOUT_MS} when set
 * to a positive integer, so a test (or an operator with a slow or wedged
 * server) can shrink the bound instead of waiting out the production default.
 * Read per call, not at import, so an in-process consumer such as the watch
 * capture loop picks up a change made mid-run.
 */
export function tmuxQueryTimeoutMs(): number {
  return envPositiveInt('PLUK_TMUX_QUERY_TIMEOUT_MS', TMUX_QUERY_TIMEOUT_MS);
}

/**
 * tmux resolves a bare `-t name` by prefix and fnmatch, and reads `a.b` as
 * window.pane. A leading `=` forces an exact session-name match, and the
 * trailing `:` makes pane-type commands (send-keys, pipe-pane, capture-pane)
 * accept it too; session-type commands (has-session, attach) accept it as well.
 */
export function exactTarget(session: string): string {
  return `=${session}:`;
}

/**
 * A wedged tmux server must not be misread as "session absent", which would
 * send attach down the create path against a server that never answers: the
 * timeout is rethrown. Every other failure (no server, no such session)
 * still answers false.
 */
export function tmuxHasSession(session: string, timeoutMs: number = tmuxQueryTimeoutMs()): boolean {
  try {
    execFileSync('tmux', ['has-session', '-t', exactTarget(session)], { stdio: 'ignore', timeout: timeoutMs });
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'ETIMEDOUT') throw err;
    return false;
  }
}

/**
 * tmux format-expands the `-c` start directory, so an unescaped `#` in it
 * (`C#Sharp`, where `#S` is the session name) names a directory that does not
 * exist, and tmux silently starts the session somewhere else. `#(...)` would
 * even run as a shell command. No strftime here, so `%` needs no escaping.
 */
export function tmuxNewSession(session: string, workDir: string, timeoutMs: number = tmuxQueryTimeoutMs()): void {
  // Same hash escaping as assertPipePaneCommandFits.
  const literalDir = workDir.replace(/#\[|#/g, token => (token === '#[' ? '#{l:#[}' : '##'));
  execFileSync('tmux', ['new-session', '-d', '-s', session, '-c', literalDir], { stdio: 'inherit', timeout: timeoutMs });
}

/** Runs an arbitrary `send-keys`-style argv with output passed through to the parent. */
export function tmuxRunInherited(args: string[], timeoutMs: number = tmuxQueryTimeoutMs()): void {
  execFileSync('tmux', args, { stdio: 'inherit', timeout: timeoutMs });
}

/** Size of tmux's strftime buffer in format_expand1 (format.c `expanded[8192]`), 3.0 through 3.5a. */
export const TMUX_FORMAT_BUFFER_BYTES = 8192;

/**
 * Replaces any pipe already open on the pane with `pipeCmd`.
 *
 * Deliberately no `-o`: tmux's `-o` is a toggle ("only open a new pipe if
 * no previous pipe exists"), and tmux always closes the existing pipe
 * first. On a pane that `pluk attach` already piped, `-o` would therefore
 * close the running `pluk watch` and open nothing, silently turning event
 * logging off on every second attach. Without it the old pipe is closed
 * and the new one opened, so a repeat attach is idempotent.
 *
 * tmux applies format_expand_time before passing the command to sh -c.
 * Shell quoting alone cannot protect literal formats such as #{...}, #(...),
 * #S, or strftime directives. Escape that outer layer here, exactly once,
 * so callers can supply ordinary shell commands with literal data.
 *
 * format_expand_time runs strftime into a fixed 8192-byte buffer and
 * expands a command that does not fit to "", which pipe-pane treats as
 * "close the pipe": event logging would stop without any error. tmux 3.2+
 * skips strftime when the command has no '%', but 3.0/3.1 always run it,
 * so the limit applies to every command. Throw instead of piping nothing.
 */
export function assertPipePaneCommandFits(pipeCmd: string): string {
  // ## escapes hashes except before '[', where tmux preserves hash runs as
  // style syntax. Emit that pair through the literal modifier, available on
  // tmux 3.0/3.1 too (unlike a:). Results are not recursively expanded.
  // Match source tokens once so generated formats stay intact; %% survives
  // strftime as '%'.
  const literalCmd = pipeCmd.replace(/#\[|#|%/g, token =>
    token === '#[' ? '#{l:#[}' : token === '#' ? '##' : '%%');
  // strftime output: every '%' in literalCmd is part of a '%%' pair.
  const strftimeBytes = Buffer.byteLength(literalCmd.replaceAll('%%', '%'));
  if (strftimeBytes >= TMUX_FORMAT_BUFFER_BYTES) {
    throw new Error(
      `pipe-pane command is ${strftimeBytes} bytes after tmux format escaping; `
      + `tmux drops commands of ${TMUX_FORMAT_BUFFER_BYTES} bytes or more and would `
      + 'silently turn event logging off. Shorten PLUK_LOG_MAX_BYTES / PLUK_LOG_KEEP_LINES '
      + '(the inputs most likely to overflow it), the run directory, session name, '
      + 'CLI name or log path.',
    );
  }
  return literalCmd;
}

export function tmuxPipePane(session: string, pipeCmd: string, timeoutMs: number = tmuxQueryTimeoutMs()): void {
  const literalCmd = assertPipePaneCommandFits(pipeCmd);
  execFileSync('tmux', ['pipe-pane', '-t', exactTarget(session), literalCmd], { stdio: 'inherit', timeout: timeoutMs });
}

/** Interactive: deliberately unbounded, unlike every one-shot command here. */
export function tmuxAttach(session: string): void {
  execFileSync('tmux', ['attach', '-t', exactTarget(session)], { stdio: 'inherit' });
}

/** Runs a `send-keys`-style argv with stdio captured (not shown to the user). */
export function tmuxSendKeys(args: string[], timeoutMs: number = tmuxQueryTimeoutMs()): void {
  execFileSync('tmux', args, { stdio: 'pipe', timeout: timeoutMs });
}

export function tmuxListSessionNames(): string[] {
  const output = execFileSync('tmux', ['list-sessions', '-F', '#{session_name}'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: tmuxQueryTimeoutMs(),
  });
  return output
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

/**
 * True when any pane of the session has a pipe-pane open (`#{pane_pipe}` is 1).
 * Throws when tmux cannot answer (missing session, hung server after the query timeout).
 */
export function tmuxPanePipeActive(session: string): boolean {
  const output = execFileSync('tmux', ['list-panes', '-t', exactTarget(session), '-F', '#{pane_pipe}'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: tmuxQueryTimeoutMs(),
  });
  return output.split('\n').some(line => line.trim() === '1');
}

export function tmuxCapturePane(target: string, timeoutMs: number = tmuxQueryTimeoutMs()): string {
  return execFileSync('tmux', ['capture-pane', '-p', '-t', target], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: timeoutMs,
  });
}
