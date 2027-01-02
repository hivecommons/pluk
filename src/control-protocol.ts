import { connect, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { envPositiveInt } from './env.js';

/** One request to a session's control socket (crux docs/session-control.md). */
export interface ControlRequest {
  op: 'info' | 'type' | 'keys' | 'capture' | 'pipe' | 'attach' | 'resize';
  text?: string;
  keys?: string[];
  command?: string;
  scrollback?: boolean;
  cols?: number;
  rows?: number;
}

export interface ControlReply {
  ok: boolean;
  error?: string;
  /** Set by pluk when the socket could not be used at all (ECONNREFUSED, ...). */
  code?: string;
  id?: string;
  backend?: string;
  exited?: boolean;
  piped?: boolean;
  text?: string;
}

/** Shorter than control.ts's bound on the child process, so one wedged host cannot fail a whole batch. */
const CALL_TIMEOUT_MS = 4000;

/**
 * `PLUK_CONTROL_CALL_TIMEOUT_MS` overrides {@link CALL_TIMEOUT_MS}. The
 * control-client child that runs most requests inherits the environment of
 * the shell that started pluk, so it sees the same setting as the parent.
 * The default stays below control.ts's child-process bound on purpose, and
 * control.ts raises `PLUK_CONTROL_TIMEOUT_MS` to keep that ordering when an
 * inverted pair of overrides would break it.
 *
 * The same bound also covers the `attach` handshake (below), so a host that
 * accepts the socket and never answers `{op: 'attach'}` fails `pluk open`
 * within seconds exactly like every other request.
 */
export function callTimeoutMs(): number {
  return envPositiveInt('PLUK_CONTROL_CALL_TIMEOUT_MS', CALL_TIMEOUT_MS);
}

/**
 * Cap on the bytes one control reply may occupy. The idle timeout above never
 * fires while data keeps arriving, so without a byte cap a host that streams
 * an unending reply grows the caller's memory without bound (#894). The only
 * large honest reply is a `capture`, which is screen-sized; the scrollback
 * capture goes through the batch route in control.ts, whose child process is
 * bounded at 64 MiB.
 */
const REPLY_MAX_BYTES = 4 * 1024 * 1024;

/**
 * `PLUK_CONTROL_MAX_REPLY_BYTES` overrides {@link REPLY_MAX_BYTES}, for the
 * same reason the timeout knobs exist: a test can shrink the bound instead of
 * pushing the production default through a socket. The `attach` handshake's
 * reply header follows the same bound.
 */
export function replyMaxBytes(): number {
  return envPositiveInt('PLUK_CONTROL_MAX_REPLY_BYTES', REPLY_MAX_BYTES);
}

/** Sends one request and resolves its reply line. Rejects when the socket fails, closes early, stays silent or streams past the reply bound. */
export function callSocket(path: string, request: ControlRequest, timeoutMs: number = callTimeoutMs()): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    const maxBytes = replyMaxBytes();
    let data = '';
    let received = 0;
    socket.setTimeout(timeoutMs, () => {
      socket.destroy(Object.assign(new Error('session control timed out'), { code: 'ETIMEDOUT' }));
    });
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      data += chunk;
      received += Buffer.byteLength(chunk);
      if (received > maxBytes) {
        socket.destroy(Object.assign(new Error(`session control reply exceeded ${maxBytes} bytes`), { code: 'ECONTROLTOOBIG' }));
      }
    });
    socket.on('error', reject);
    socket.on('close', () => {
      try {
        resolve(JSON.parse(data) as ControlReply);
      } catch {
        reject(new Error('session closed the connection without a reply'));
      }
    });
  });
}

/** tmux's default prefix, so detaching works the way it does there: C-b d. */
const PREFIX = '\x02';

/** Splits typed input into what the session gets and whether C-b d was pressed. */
export class DetachFilter {
  private pending = false;

  feed(input: string): { text: string; detach: boolean } {
    let text = '';
    for (const char of input) {
      if (this.pending) {
        this.pending = false;
        if (char === 'd') return { text, detach: true };
        // C-b C-b types one C-b; C-b before any other key is passed along.
        text += char === PREFIX ? PREFIX : PREFIX + char;
      } else if (char === PREFIX) {
        this.pending = true;
      } else {
        text += char;
      }
    }
    return { text, detach: false };
  }
}

/** Undoes every mode a session can have set on this terminal, then leaves the alternate screen. */
const RESTORE_TERMINAL =
  '\x1b[?1l\x1b[?66l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?2026l\x1b[0m\x1b[?25h\x1b[?1049l';

/**
 * Connects this terminal to a session until it ends or the user presses
 * C-b d. Resolves with the message to print afterwards.
 */
export function attachTerminal(
  path: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
  handshakeTimeoutMs: number = callTimeoutMs(),
): Promise<string> {
  if (!input.isTTY || !output.isTTY) {
    return Promise.reject(new Error('cannot attach: not a terminal'));
  }
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(path);
    const send = (request: ControlRequest): void => { socket.write(`${JSON.stringify(request)}\n`); };
    const size = (): { cols: number; rows: number } => ({ cols: output.columns, rows: output.rows });
    const maxBytes = replyMaxBytes();
    const decoder = new StringDecoder('utf8');
    const filter = new DetachFilter();
    let head: Buffer | null = Buffer.alloc(0);
    let ending = '[exited]';
    let failure: Error | undefined;
    // Until the reply header arrives this is a one-request wait like
    // callSocket's, so it carries the same wedged-host bound; start() lifts it
    // before the terminal goes raw, because an attached session may sit idle
    // indefinitely.
    socket.setTimeout(handshakeTimeoutMs, () => {
      failure ??= Object.assign(new Error('cannot attach: session control timed out'), { code: 'ETIMEDOUT' });
      socket.destroy();
    });

    const onInput = (chunk: Buffer): void => {
      const { text, detach } = filter.feed(decoder.write(chunk));
      if (text) send({ op: 'type', text });
      if (detach) {
        ending = '[detached]';
        socket.end();
        socket.destroy();
      }
    };
    const onResize = (): void => send({ op: 'resize', ...size() });
    const onSignal = (): void => { ending = '[detached]'; socket.destroy(); };

    const start = (rest: Buffer): void => {
      socket.setTimeout(0);
      input.setRawMode(true);
      output.write('\x1b[?1049h\x1b[2J');
      output.write(rest);
      input.on('data', onInput);
      output.on('resize', onResize);
      for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.on(signal, onSignal);
    };

    socket.on('connect', () => send({ op: 'attach', ...size() }));
    socket.on('data', (chunk: Buffer) => {
      if (head === null) {
        output.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const newline = head.indexOf(0x0a);
      if (newline < 0) {
        // A host that keeps writing but never sends the newline would grow
        // this buffer without bound, and the idle timeout cannot stop it
        // (#894); the handshake header carries callSocket's reply bound.
        if (head.length > maxBytes) {
          failure = Object.assign(new Error('cannot attach: the session sent an oversized reply header'), { code: 'ECONTROLTOOBIG' });
          socket.destroy();
        }
        return;
      }
      let reply: ControlReply;
      try {
        reply = JSON.parse(head.subarray(0, newline).toString()) as ControlReply;
      } catch {
        // A garbage header line must not crash the client (the data event
        // handler throws into the process); callSocket rejects the same case.
        failure = new Error('cannot attach: the session sent a malformed reply');
        socket.destroy();
        return;
      }
      const rest = head.subarray(newline + 1);
      if (!reply.ok) {
        failure = new Error(`cannot attach: ${reply.error}`);
        socket.destroy();
        return;
      }
      head = null;
      start(rest);
    });
    socket.on('error', err => { failure ??= err; });
    socket.on('close', () => {
      if (head !== null) {
        reject(failure ?? new Error('cannot attach: the session closed the connection'));
        return;
      }
      input.off('data', onInput);
      output.off('resize', onResize);
      for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) process.off(signal, onSignal);
      input.setRawMode(false);
      input.pause();
      output.write(RESTORE_TERMINAL);
      resolve(ending);
    });
  });
}
