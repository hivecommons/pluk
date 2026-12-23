/**
 * Child process behind the synchronous helpers in control.ts, which cannot
 * use a socket themselves. Two modes:
 *
 *   control-client.js call              stdin: [{path, request}, ...]
 *                                       stdout: one reply per entry, in order
 *   control-client.js attach <path>     connect this terminal to a session
 *
 * Always started as `node control-client.js ...` (never executed directly),
 * so it carries no shebang.
 */
import { attachTerminal, callSocket, type ControlReply, type ControlRequest } from './control-protocol.js';

async function call(): Promise<void> {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const calls = JSON.parse(input) as Array<{ path: string; request: ControlRequest }>;
  const replies: ControlReply[] = await Promise.all(calls.map(({ path, request }) =>
    callSocket(path, request).catch((err: NodeJS.ErrnoException) =>
      ({ ok: false, error: err.message, code: err.code ?? 'ECONTROL' }))));
  process.stdout.write(JSON.stringify(replies));
}

const [mode, path] = process.argv.slice(2);
if (mode === 'attach' && path) {
  attachTerminal(path).then(
    message => { console.log(message); process.exit(0); },
    (err: Error) => { console.error(err.message); process.exit(1); },
  );
} else {
  await call();
}
