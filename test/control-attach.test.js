// The interactive half of the control protocol: attachTerminal against a fake
// host and a fake terminal, plus the C-b d filter and one-shot call failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DetachFilter, attachTerminal, callSocket } from '../dist/control-protocol.js';
import { hasControlSocket } from '../dist/control.js';

class Terminal extends EventEmitter {
  isTTY = true;
  columns = 90;
  rows = 30;
  raw = [];
  text = '';
  setRawMode(on) { this.raw.push(on); }
  pause() {}
  write(data) { this.text += data; }
}

async function host(t, onRequest) {
  const dir = mkdtempSync('/tmp/pluk-att-');
  const path = join(dir, 's.sock');
  const requests = [];
  const waiters = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    createInterface({ input: socket }).on('error', () => {}).on('line', line => {
      const request = JSON.parse(line);
      requests.push(request);
      waiters.splice(0).forEach(wake => wake());
      onRequest(request, socket);
    });
  });
  await new Promise(resolve => server.listen(path, resolve));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const received = async count => {
    while (requests.length < count) await new Promise(resolve => waiters.push(resolve));
    return requests;
  };
  return { path, received };
}

const until = async check => { while (!check()) await new Promise(resolve => setTimeout(resolve, 5)); };

// The test runner itself keeps signal listeners; the assertion is that
// attachTerminal's are gone, not that none exist.
const signalBaseline =
  process.listenerCount('SIGTERM') + process.listenerCount('SIGHUP') + process.listenerCount('SIGINT');

test('C-b d detaches, C-b C-b types one C-b, and other prefixes pass through', () => {
  const filter = new DetachFilter();
  assert.deepEqual(filter.feed('ab\x02'), { text: 'ab', detach: false });
  assert.deepEqual(filter.feed('d ignored'), { text: '', detach: true });
  assert.deepEqual(new DetachFilter().feed('\x02\x02x\x02cd'), { text: '\x02x\x02cd', detach: false });
});

test('attach mirrors the screen, forwards typing and resizes, and restores on detach', async t => {
  const { path, received } = await host(t, (request, socket) => {
    // Header split across writes, with the first screen bytes behind it.
    if (request.op === 'attach') {
      socket.write('{"ok":');
      setTimeout(() => socket.write('true}\nSCREEN'), 20);
    }
  });
  const tty = new Terminal();
  const done = attachTerminal(path, tty, tty);
  await until(() => tty.text.includes('SCREEN'));
  assert.deepEqual(tty.raw, [true]);
  const accent = Buffer.from('é');
  tty.emit('data', accent.subarray(0, 1));
  tty.emit('data', accent.subarray(1));
  tty.columns = 100;
  tty.emit('resize');
  await received(3);
  tty.emit('data', Buffer.from('\x02d'));
  assert.equal(await done, '[detached]');
  assert.deepEqual(await received(3), [
    { op: 'attach', cols: 90, rows: 30 },
    { op: 'type', text: 'é' },
    { op: 'resize', cols: 100, rows: 30 },
  ]);
  assert.deepEqual(tty.raw, [true, false]);
  assert.ok(tty.text.endsWith('\x1b[?1049l'), 'leaves the alternate screen last');
  assert.equal(tty.listenerCount('data') + tty.listenerCount('resize'), 0);
  assert.equal(
    process.listenerCount('SIGTERM') + process.listenerCount('SIGHUP') + process.listenerCount('SIGINT'),
    signalBaseline,
    'the signal handlers registered while attached are removed on close');
});

test('attach reports the session ending, and a signal detaches', async t => {
  const ending = await host(t, (_, socket) => socket.end('{"ok":true}\nbye'));
  const tty = new Terminal();
  assert.equal(await attachTerminal(ending.path, tty, tty), '[exited]');
  assert.match(tty.text, /bye/);

  const staying = await host(t, (_, socket) => socket.write('{"ok":true}\nhere'));
  const other = new Terminal();
  const done = attachTerminal(staying.path, other, other);
  await until(() => other.text.includes('here'));
  process.emit('SIGHUP');
  assert.equal(await done, '[detached]');
  assert.deepEqual(other.raw, [true, false]);
});

test('attach failures leave the terminal alone and say why', async t => {
  const refusing = await host(t, (_, socket) => socket.write('{"ok":false,"error":"no terminal state"}\n'));
  const closing = await host(t, (_, socket) => socket.end());
  const garbage = await host(t, (_, socket) => socket.write('not json\n'));
  const tty = new Terminal();
  await assert.rejects(attachTerminal(refusing.path, tty, tty), /cannot attach: no terminal state/);
  await assert.rejects(attachTerminal(closing.path, tty, tty), /the session closed the connection/);
  // A garbage header line is rejected like any other failure, not crashed on
  // inside the data handler.
  await assert.rejects(attachTerminal(garbage.path, tty, tty), /cannot attach: the session sent a malformed reply/);
  await assert.rejects(attachTerminal('/tmp/pluk-no-such.sock', tty, tty), { code: 'ENOENT' });
  assert.deepEqual([tty.raw, tty.text], [[], '']);
  await assert.rejects(attachTerminal(refusing.path, { isTTY: false }, tty), /not a terminal/);
});

// A wedged host accepts the socket and never answers the attach request; the
// handshake must fail like callSocket does instead of hanging forever.
test('attach times out on a host that never answers the handshake', async t => {
  const silent = await host(t, () => {});
  const tty = new Terminal();
  await assert.rejects(attachTerminal(silent.path, tty, tty, 50), err => {
    assert.match(err.message, /cannot attach: session control timed out/);
    assert.equal(err.code, 'ETIMEDOUT');
    return true;
  });
  assert.deepEqual([tty.raw, tty.text], [[], '']);
});

// The handshake's default bound is the same PLUK_CONTROL_CALL_TIMEOUT_MS the
// one-shot calls read (it was a separate fixed 4 s constant that only shared
// the call bound's value): shrinking the knob shortens the handshake too,
// without the caller passing an explicit timeoutMs.
test('the attach handshake bound follows PLUK_CONTROL_CALL_TIMEOUT_MS', async t => {
  const silent = await host(t, () => {});
  const tty = new Terminal();
  const saved = process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
  process.env.PLUK_CONTROL_CALL_TIMEOUT_MS = '150';
  const startedAt = Date.now();
  try {
    await assert.rejects(attachTerminal(silent.path, tty, tty), err => {
      assert.match(err.message, /cannot attach: session control timed out/);
      assert.equal(err.code, 'ETIMEDOUT');
      return true;
    });
    // Well under the 4000 ms default: only the override can have fired.
    assert.ok(Date.now() - startedAt < 2000, 'the handshake must use the override, not the 4 s default');
  } finally {
    if (saved === undefined) delete process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
    else process.env.PLUK_CONTROL_CALL_TIMEOUT_MS = saved;
  }
  assert.deepEqual([tty.raw, tty.text], [[], '']);
});

// The bound covers only request → header reply: once streaming has begun, an
// attached session may sit idle indefinitely without being cut off.
test('the handshake timeout is lifted once the reply header arrives', async t => {
  const staying = await host(t, (_, socket) => socket.write('{"ok":true}\nidle screen'));
  const tty = new Terminal();
  const done = attachTerminal(staying.path, tty, tty, 50);
  await until(() => tty.text.includes('idle screen'));
  assert.deepEqual(tty.raw, [true]);
  // Far longer than the handshake bound with no data from the host.
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(tty.listenerCount('data'), 1, 'still attached after an idle period');
  tty.emit('data', Buffer.from('\x02d'));
  assert.equal(await done, '[detached]');
  assert.deepEqual(tty.raw, [true, false]);
});

test('one-shot calls fail on silence and on a missing reply', async t => {
  const silent = await host(t, () => {});
  const closing = await host(t, (_, socket) => socket.end());
  await assert.rejects(callSocket(silent.path, { op: 'info' }, 50), { code: 'ETIMEDOUT' });
  await assert.rejects(callSocket(closing.path, { op: 'info' }), /without a reply/);
});

// A host that keeps streaming never trips the idle timeout, so the byte bound
// is what stops it (#894). PLUK_CONTROL_MAX_REPLY_BYTES shrinks the cap instead
// of pushing the 4 MiB production default through the socket; that default is
// pinned by test/timeout-env-overrides.test.js.
test('one-shot calls fail when a reply grows past the byte bound, and a reply under it still parses', async t => {
  const streaming = await host(t, (_, socket) => socket.write('x'.repeat(4096)));
  const honest = await host(t, (_, socket) => socket.end(`{"ok":true,"text":"${'x'.repeat(1000)}"}\n`));
  const saved = process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
  process.env.PLUK_CONTROL_MAX_REPLY_BYTES = '2048';
  try {
    await assert.rejects(callSocket(streaming.path, { op: 'info' }), err => {
      assert.match(err.message, /session control reply exceeded 2048 bytes/);
      assert.equal(err.code, 'ECONTROLTOOBIG');
      return true;
    });
    // The bound is a cap, not a buffer size: a reply that fits still resolves.
    assert.equal((await callSocket(honest.path, { op: 'capture' })).text.length, 1000);
  } finally {
    if (saved === undefined) delete process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
    else process.env.PLUK_CONTROL_MAX_REPLY_BYTES = saved;
  }
});

// The handshake header grows only until its newline; a host that never sends
// one would grow it without bound under the idle timeout (#894).
test('attach fails when the reply header grows past the byte bound', async t => {
  const streaming = await host(t, (_, socket) => socket.write('x'.repeat(4096)));
  const tty = new Terminal();
  const saved = process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
  process.env.PLUK_CONTROL_MAX_REPLY_BYTES = '2048';
  try {
    await assert.rejects(attachTerminal(streaming.path, tty, tty), err => {
      assert.match(err.message, /cannot attach: the session sent an oversized reply header/);
      assert.equal(err.code, 'ECONTROLTOOBIG');
      return true;
    });
  } finally {
    if (saved === undefined) delete process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
    else process.env.PLUK_CONTROL_MAX_REPLY_BYTES = saved;
  }
  assert.deepEqual([tty.raw, tty.text], [[], '']);
});

test('names tmux allows but a socket cannot have are never looked up', () => {
  assert.equal(hasControlSocket('../../etc/x'), false);
  assert.equal(hasControlSocket('two words'), false);
});

test('the attach client works on a real pseudo-terminal', { skip: process.platform !== 'linux' && 'needs util-linux script' }, async t => {
  const { path } = await host(t, (_, socket) => socket.end('{"ok":true}\nFRAME'));
  const client = new URL('../dist/control-client.js', import.meta.url).pathname;
  const child = spawn('script', ['-qec', `'${process.execPath}' '${client}' attach '${path}'`, '/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', data => { out += data; });
  assert.equal(await new Promise(resolve => child.on('exit', resolve)), 0);
  assert.match(out, /FRAME[^]*\[exited\]/);
});
