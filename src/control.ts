import { execFileSync } from 'node:child_process';
import { lstatSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { callSocket, callTimeoutMs, type ControlReply, type ControlRequest } from './control-protocol.js';
import { log } from './diagnostics.js';
import { envPositiveInt } from './env.js';
import { isSafeSessionName, resolveRunDir } from './run-dir.js';

/**
 * Sessions that do not live on a tmux server. Their host (crux with the
 * libghostty backend) serves `<run-dir>/sessions/<name>.sock`, and pluk
 * drives them through it exactly where it would otherwise run tmux. A session
 * with a live control socket always wins over a tmux session of that name.
 */

const CONTROL_TIMEOUT_MS = 5000;

/**
 * Start-up and reply margin the child-process backstop keeps above the
 * per-request idle bound of control-protocol.ts (the gap between the two
 * production defaults, 5000 − 4000).
 */
const CONTROL_MARGIN_MS = 1000;

/** Whether the inverted-bounds warning has been emitted, so it warns once per process. */
let warnedInvertedControlTimeout = false;

/**
 * `PLUK_CONTROL_TIMEOUT_MS` overrides {@link CONTROL_TIMEOUT_MS} when set to a
 * positive integer. The bound is a backstop that only fires when the client
 * child itself hangs, so it is enforced above `PLUK_CONTROL_CALL_TIMEOUT_MS`
 * (control-protocol.ts): an override that would sit within the margin of the
 * call bound is raised to call + margin, so the parent never kills the client
 * child before it can report a host's own failure. A raised bound warns once
 * per process (#823).
 */
export function controlTimeoutMs(): number {
  const bound = envPositiveInt('PLUK_CONTROL_TIMEOUT_MS', CONTROL_TIMEOUT_MS);
  const call = callTimeoutMs();
  const minimum = call + CONTROL_MARGIN_MS;
  if (bound >= minimum) return bound;
  if (!warnedInvertedControlTimeout) {
    warnedInvertedControlTimeout = true;
    log('warn', `PLUK_CONTROL_TIMEOUT_MS (${bound} ms) does not sit ${CONTROL_MARGIN_MS} ms above PLUK_CONTROL_CALL_TIMEOUT_MS (${call} ms); using ${minimum} ms so the client child can report a host's own failure`);
  }
  return minimum;
}

/** A capture with scrollback or a long typed text exceeds execFileSync's 1 MiB default. */
const CONTROL_MAX_BUFFER = 64 * 1024 * 1024;

const CLIENT = fileURLToPath(new URL('./control-client.js', import.meta.url));

/** Absolute, so commands built from it work from any directory. */
export function controlSocketPath(session: string, runDir?: string): string {
  return join(resolve(resolveRunDir(runDir)), 'sessions', `${session}.sock`);
}

/**
 * True when a control socket this user may trust exists for the session.
 * Whoever owns the socket receives what pluk types and supplies what it
 * captures, so in a shared run dir another user's socket is ignored.
 */
export function hasControlSocket(session: string, runDir?: string): boolean {
  // The same rule as validateSessionName, without throwing: tmux allows
  // names that can never have a socket.
  if (!isSafeSessionName(session)) return false;
  try {
    const info = lstatSync(controlSocketPath(session, runDir));
    return info.isSocket() && (process.getuid === undefined || info.uid === process.getuid());
  } catch {
    return false;
  }
}

/** Runs several requests in one child process; failures come back as `ok: false`. */
function controlCalls(calls: Array<{ path: string; request: ControlRequest }>): ControlReply[] {
  const out = execFileSync(process.execPath, [CLIENT, 'call'], {
    input: JSON.stringify(calls),
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'ignore'],
    timeout: controlTimeoutMs(),
    maxBuffer: CONTROL_MAX_BUFFER,
  });
  return JSON.parse(out) as ControlReply[];
}

/** Runs one request against a session, throwing when it fails. */
export function controlCall(session: string, request: ControlRequest, runDir?: string): ControlReply {
  const [reply] = controlCalls([{ path: controlSocketPath(session, runDir), request }]);
  if (!reply!.ok) throw new Error(reply!.error ?? 'session control failed');
  return reply!;
}

function controlInfo(names: string[], runDir?: string): Map<string, ControlReply> {
  const candidates = names.filter(name => hasControlSocket(name, runDir));
  if (candidates.length === 0) return new Map();
  const replies = controlCalls(candidates.map(name => ({ path: controlSocketPath(name, runDir), request: { op: 'info' } })));
  return new Map(candidates.map((name, i) => [name, replies[i]!]));
}

/**
 * State of each named session that is alive behind a control socket, and the
 * names whose host did not answer in time. Those may well be running.
 */
export function controlSessions(names: string[], runDir?: string): { live: Map<string, ControlReply>; unanswered: string[] } {
  const replies = [...controlInfo(names, runDir)];
  return {
    live: new Map(replies.filter(([, reply]) => reply.ok && !reply.exited)),
    unanswered: replies.filter(([, reply]) => reply.code === 'ETIMEDOUT').map(([name]) => name),
  };
}

/** A reply that proves the session is gone: it exited, or nothing listens on its socket any more. */
function hasEnded({ ok, exited, code }: ControlReply): boolean {
  return ok ? exited === true : code === 'ECONNREFUSED' || code === 'ENOENT';
}

/**
 * The named sessions not known to have ended: the ones that answer, and the
 * ones whose host exists but did not. For callers that delete an ended
 * session's data, where a host that is only slow must not read as ended.
 */
export function controlSessionsNotEnded(names: string[], runDir?: string): Set<string> {
  try {
    return new Set([...controlInfo(names, runDir)].filter(([, reply]) => !hasEnded(reply)).map(([name]) => name));
  } catch {
    return new Set(names.filter(name => hasControlSocket(name, runDir)));
  }
}

/**
 * Whether the session's host says no pipe is open. Undefined when no control
 * session of that name is running, so the caller can ask tmux instead. A host
 * that is there but gives no usable answer proves nothing and reads as false.
 */
export function controlPipeDetached(session: string, runDir?: string): boolean | undefined {
  const reply = controlInfo([session], runDir).get(session);
  if (reply === undefined || hasEnded(reply)) return undefined;
  return reply.ok && reply.piped === false;
}

/**
 * True when the session is alive behind a control socket. A socket left by a
 * killed host refuses connections and reads as absent; a host that does not
 * answer throws, like tmuxHasSession on a wedged server.
 */
export function controlHasSession(session: string, runDir?: string): boolean {
  const reply = controlInfo([session], runDir).get(session);
  if (reply?.code === 'ETIMEDOUT') throw new Error(`session "${session}": ${reply.error}`);
  return reply !== undefined && reply.ok && !reply.exited;
}

/**
 * The backend a live control session reports for itself (for example
 * `libghostty`), or undefined when it does not say or cannot be asked. Used
 * for labels, so a session on a socket is named by its own backend instead
 * of a generic one.
 */
export function controlBackend(session: string, runDir?: string): string | undefined {
  try {
    return controlCall(session, { op: 'info' }, runDir).backend;
  } catch {
    return undefined;
  }
}

/** The visible screen, as `tmux capture-pane -p` prints it. Asynchronous: capture mode polls it every second. */
export async function controlCapture(session: string, runDir?: string): Promise<string> {
  const reply = await callSocket(controlSocketPath(session, runDir), { op: 'capture' });
  if (!reply.ok) throw new Error(reply.error);
  if (reply.exited) throw new Error('session exited');
  return reply.text ?? '';
}

/** Interactive, like tmuxAttach: returns when the user detaches or the session ends. */
export function controlAttach(session: string, runDir?: string): void {
  execFileSync(process.execPath, [CLIENT, 'attach', controlSocketPath(session, runDir)], { stdio: 'inherit' });
}

/**
 * The named sessions whose control socket is ours and refuses connections:
 * the file a host killed uncleanly leaves behind. A socket that answers,
 * times out or reports an exit is not in the set, since its host may still be
 * running, and when the probe itself fails nothing is reported refused.
 */
export function controlRefusedSockets(names: string[], runDir?: string): Set<string> {
  try {
    return new Set([...controlInfo(names, runDir)].filter(([, reply]) => !reply.ok && reply.code === 'ECONNREFUSED').map(([name]) => name));
  } catch {
    return new Set();
  }
}

/**
 * Removes a control socket left by a host that was killed uncleanly, so a new
 * host of the same name can bind it. Only a socket that is ours and refuses
 * connections is removed; one that answers, times out or reports an exit is
 * left alone, since its host may still be running.
 */
export function controlClearStaleSocket(session: string, runDir?: string): boolean {
  const reply = controlInfo([session], runDir).get(session);
  if (reply === undefined || reply.ok || reply.code !== 'ECONNREFUSED') return false;
  try {
    unlinkSync(controlSocketPath(session, runDir));
    return true;
  } catch {
    return false;
  }
}

/** Starting a host includes the session's process, not only a socket call. */
const HOST_START_TIMEOUT_MS = 15_000;

/** Starts a detached crux-session host running the user's shell, like `tmux new-session -d`. */
export function controlNewSession(session: string, workDir: string, runDir: string, backend: string): void {
  try {
    execFileSync(
      process.env['PLUK_CRUX_SESSION_BIN'] || 'crux-session',
      ['--detach', `--name=${session}`, `--dir=${workDir}`, `--run-dir=${runDir}`, `--backend=${backend}`],
      { encoding: 'utf-8', stdio: ['ignore', 'ignore', 'pipe'], timeout: HOST_START_TIMEOUT_MS },
    );
  } catch (err) {
    const { code, stderr } = err as { code?: string; stderr?: string };
    if (code === 'ENOENT') {
      throw new Error(
        `--backend=${backend} needs crux-session on PATH (or PLUK_CRUX_SESSION_BIN), built from hivecommons/crux with -tags libghostty`,
      );
    }
    throw new Error(`could not start a ${backend} session: ${stderr?.trim() || (err as Error).message}`);
  }
}
