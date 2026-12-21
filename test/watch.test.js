// Tests for src/watch.ts — stream-mode classification of piped terminal output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watch } from '../dist/watch.js';

function collect(opts = {}) {
  const input = new PassThrough();
  const events = [];
  const handle = watch({
    session: 'wtest',
    cli: 'claude',
    input,
    onEvent: e => events.push(e),
    ...opts,
  });
  return { input, events, handle };
}

function settle(ms = 50) {
  return new Promise(r => setTimeout(r, ms));
}

test('stream mode emits events for classified lines', async () => {
  const { input, events, handle } = collect();
  input.write('Error: something exploded\n');
  await settle();
  handle.stop();

  assert.ok(events.length >= 1, 'expected at least one event');
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].session, 'wtest');
  assert.equal(events[0].source, 'watch');
});

test('ANSI escape codes are stripped before classification', async () => {
  const { input, events, handle } = collect();
  input.write('\x1b[31mError:\x1b[0m red alert\n');
  await settle();
  handle.stop();

  assert.equal(events[0].type, 'error');
});

test('filter suppresses non-matching classified events', async () => {
  const { input, events, handle } = collect({ filter: ['rate_limit'] });
  input.write('Error: dropped by filter\n');
  input.write('Claude usage limit reached\n');
  await settle();
  handle.stop();

  assert.deepEqual(events.map(e => e.type), ['rate_limit']);
});

test('includeRaw emits raw_output events alongside classified ones', async () => {
  const { input, events, handle } = collect({ includeRaw: true });
  input.write('plain unclassified chatter\n');
  await settle();
  handle.stop();

  const raw = events.filter(e => e.type === 'raw_output');
  assert.equal(raw.length, 1);
  assert.equal(raw[0].data['line'], 'plain unclassified chatter');
});

test('includeRaw respects the filter for raw_output', async () => {
  const { input, events, handle } = collect({ includeRaw: true, filter: ['error'] });
  input.write('plain chatter\n');
  input.write('Error: kept\n');
  await settle();
  handle.stop();

  assert.deepEqual(events.map(e => e.type), ['error']);
});

test('blank/whitespace-only lines never emit events', async () => {
  const { input, events, handle } = collect({ includeRaw: true });
  input.write('\n');
  input.write('   \n');
  await settle();
  handle.stop();

  assert.equal(events.length, 0);
});

test('input stream errors do not crash the watcher', async () => {
  const { input, events, handle } = collect();
  input.emit('error', new Error('pipe broke'));
  input.write('Error: still classified\n');
  await settle();
  handle.stop();

  assert.equal(events[0].type, 'error');
});

test('stop() ends line processing', async () => {
  const { input, events, handle } = collect();
  handle.stop();
  input.write('Error: after stop\n');
  await settle();

  assert.equal(events.length, 0);
});

test('a custom patternsDir drives classification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-watch-'));
  try {
    writeFileSync(join(dir, 'mycli.patterns'), "ERROR_PATTERN='^KABOOM'\n");
    const { input, events, handle } = collect({ cli: 'mycli', patternsDir: dir });
    input.write('KABOOM at line 3\n');
    await settle();
    handle.stop();

    assert.equal(events[0].type, 'error');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture mode returns a stop handle and never throws without tmux', async () => {
  const events = [];
  const handle = watch({
    session: 'no-such-tmux-session',
    cli: 'claude',
    mode: 'capture',
    captureIntervalMs: 20,
    onEvent: e => events.push(e),
  });
  await settle(80);
  handle.stop();
  // No pane exists, so polling must stay silent rather than crash.
  assert.deepEqual(events, []);
});

test('capture mode emits raw_output per changed frame when includeRaw is set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-capture-'));
  const oldPath = process.env.PATH;
  let handle;
  try {
    const frameFile = join(dir, 'frame.txt');
    writeFileSync(frameFile, '\x1b[32mhello screen\x1b[0m\n');
    const tmux = join(dir, 'tmux');
    writeFileSync(tmux, `#!/bin/sh\ncat "${frameFile}"\n`, { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`;

    const events = [];
    handle = watch({
      session: 'wcapture',
      cli: 'claude',
      mode: 'capture',
      captureIntervalMs: 30,
      includeRaw: true,
      onEvent: e => events.push(e),
    });
    await settle(250);
    const raw = () => events.filter(e => e.type === 'raw_output');
    // An unchanged frame is emitted once, not once per interval.
    assert.equal(raw().length, 1);
    assert.equal(raw()[0].data.line, 'hello screen\n');

    writeFileSync(frameFile, 'a different screen\n');
    await settle(250);
    assert.equal(raw().length, 2);
    assert.equal(raw()[1].data.line, 'a different screen\n');
  } finally {
    handle?.stop();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture mode emits no raw_output without includeRaw', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-capture-'));
  const oldPath = process.env.PATH;
  let handle;
  try {
    const tmux = join(dir, 'tmux');
    writeFileSync(tmux, '#!/bin/sh\necho plain chatter\n', { mode: 0o755 });
    process.env.PATH = `${dir}:${oldPath}`;
    const events = [];
    handle = watch({
      session: 'wcapture2',
      cli: 'claude',
      mode: 'capture',
      captureIntervalMs: 30,
      onEvent: e => events.push(e),
    });
    await settle(120);
    assert.equal(events.filter(e => e.type === 'raw_output').length, 0);
  } finally {
    handle?.stop();
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

// #587: the CLI's process-level survival guards count the faults they swallow
// into a shared box handed to watch() — it exists before the watcher does —
// and every stats() snapshot must report its live value as outputErrors.
test('survival faults counted into the shared box are reported as outputErrors', async () => {
  const outputErrors = { count: 0 };
  const { input, handle } = collect({ outputErrors });
  assert.equal(handle.stats().outputErrors, 0);

  outputErrors.count = 1;
  assert.equal(handle.stats().outputErrors, 1, 'the live box value must reach the snapshot');

  input.write('Error: classification is unaffected\n');
  await settle();
  handle.stop();
  assert.equal(handle.stats().outputErrors, 1);
});

test('stats() reports outputErrors without a shared box', async () => {
  const { input, handle } = collect();
  input.write('Error: something exploded\n');
  await settle();
  handle.stop();
  assert.equal(handle.stats().outputErrors, 0);
});

test('an onEvent callback that throws does not kill the line loop', async () => {
  const input = new PassThrough();
  const seen = [];
  let calls = 0;
  const handle = watch({
    session: 'wthrow',
    cli: 'claude',
    input,
    includeRaw: true,
    onEvent: e => {
      calls++;
      if (calls === 1) throw new Error('consumer exploded');
      seen.push(e);
    },
  });
  input.write('plain chatter that only raw_output sees\n');
  await settle();
  // The throw above must be swallowed; the next line must still be delivered.
  input.write('Error: second line still classified\n');
  await settle();
  handle.stop();

  assert.ok(calls >= 2, `onEvent should keep being called after a throw (calls=${calls})`);
  assert.ok(seen.some(e => e.type === 'error'), 'later classified event must still arrive');
});

test('stop() removes the input error listener and is idempotent', () => {
  const input = new PassThrough();
  const before = input.listenerCount('error');
  const warnings = [];
  const onWarning = w => warnings.push(w);
  process.on('warning', onWarning);
  try {
    for (let i = 0; i < 12; i++) {
      const handle = watch({ session: 'wtest', cli: 'claude', input, onEvent: () => {} });
      assert.ok(input.listenerCount('error') > before);
      handle.stop();
      assert.equal(input.listenerCount('error'), before);
    }
    const handle = watch({ session: 'wtest', cli: 'claude', input, onEvent: () => {} });
    handle.stop();
    assert.doesNotThrow(() => handle.stop());
    assert.equal(input.listenerCount('error'), before);
  } finally {
    process.off('warning', onWarning);
  }
  assert.equal(warnings.filter(w => w.name === 'MaxListenersExceededWarning').length, 0);
});
