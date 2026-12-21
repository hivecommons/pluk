// Tests for src/subscriber.ts — JSONL log tailing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Subscriber, subscribe } from '../dist/subscriber.js';

function makeRunDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-sub-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function eventLine(type, data = {}) {
  return JSON.stringify({
    v: 1, ts: new Date().toISOString(), seq: 0, pid: 1,
    session: 's', pane: 'p', source: 't', type, data,
  }) + '\n';
}

function waitFor(predicate, timeoutMs = 5000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      if (predicate()) { clearInterval(timer); resolve(); }
      else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('waitFor timeout')); }
    }, intervalMs);
  });
}

test('logFile getter derives path from runDir and session', () => {
  const sub = new Subscriber({ session: 'agent7', runDir: '/some/run' });
  assert.equal(sub.logFile, join('/some/run', 'logs', 'agent7.jsonl'));
});

test('fromBeginning replays existing events then picks up appended lines', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's1.jsonl');
  writeFileSync(log, eventLine('state_change', { to: 'working' }) + eventLine('error', { line: 'boom' }));

  const events = [];
  const sub = new Subscriber({ session: 's1', runDir: dir, fromBeginning: true });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    await waitFor(() => events.length >= 2);
    assert.deepEqual(events.map(e => e.type), ['state_change', 'error']);

    appendFileSync(log, eventLine('rate_limit'));
    await waitFor(() => events.length >= 3);
    assert.equal(events[2].type, 'rate_limit');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('multi-byte characters straddling the 16 KiB read boundary are preserved', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's1.jsonl');
  const probe = eventLine('error', { line: '' });
  const pad = 16384 - Buffer.byteLength(probe) - 1; // '✻' (3 bytes) then spans bytes 16383..16385
  const line = 'x'.repeat(pad) + '✻ Brewed';
  writeFileSync(log, eventLine('error', { line }));

  const events = [];
  const sub = new Subscriber({ session: 's1', runDir: dir, fromBeginning: true });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].data.line, line);
    assert.ok(!events[0].data.line.includes('\uFFFD'));
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default (tail) mode skips pre-existing events', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's2.jsonl');
  writeFileSync(log, eventLine('error', { line: 'old' }));

  const events = [];
  const sub = new Subscriber({ session: 's2', runDir: dir });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    // give the tail loop a moment to reach steady state, then append
    await new Promise(r => setTimeout(r, 300));
    appendFileSync(log, eventLine('state_change', { to: 'idle' }));
    await waitFor(() => events.length >= 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'state_change');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const { name, prefix, padding } of [
  { name: 'first line', prefix: '', padding: '' },
  { name: 'after complete lines', prefix: eventLine('rate_limit'), padding: '' },
  { name: 'large log tail chunk', prefix: eventLine('rate_limit').repeat(200), padding: '' },
  { name: 'partial line larger than a chunk', prefix: eventLine('rate_limit'), padding: 'x'.repeat(20000) },
]) {
  test(`tail mode preserves an unfinished startup record: ${name}`, async () => {
    const dir = makeRunDir();
    const log = join(dir, 'logs', 'partial.jsonl');
    const message = padding + '✻ complete';
    const line = Buffer.from(eventLine('error', { line: message }));
    // Split inside a UTF-8 character: rewinding must use bytes, not characters.
    const split = line.indexOf(Buffer.from('✻')) + 1;
    writeFileSync(log, Buffer.concat([Buffer.from(prefix), line.subarray(0, split)]));

    const events = [];
    const sub = new Subscriber({ session: 'partial', runDir: dir });
    sub.on('event', e => events.push(e));
    // Observe startup without timing the append against an arbitrary delay.
    let tailing = false;
    sub.log = msg => { if (msg.startsWith('tailing from position')) tailing = true; };
    const done = sub.start();
    try {
      await waitFor(() => tailing);
      assert.equal(events.length, 0, 'complete old records must be skipped');
      appendFileSync(log, line.subarray(split, line.length - 1));
      await new Promise(r => setTimeout(r, 300));
      assert.equal(events.length, 0, 'an event needs its terminating newline');
      appendFileSync(log, '\n' + eventLine('state_change', { to: 'idle' }));
      await waitFor(() => events.length >= 2);
      assert.deepEqual(events.map(e => e.type), ['error', 'state_change']);
      assert.equal(events[0].data.line, message);
      assert.equal(sub.stats().malformedLines, 0);
    } finally {
      sub.stop();
      await done;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('tail mode reads a log created while waiting from the first byte', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'late.jsonl');

  const events = [];
  const lines = [];
  const orig = console.error;
  console.error = msg => lines.push(String(msg));
  const sub = new Subscriber({ session: 'late', runDir: dir, verbose: true });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    // The first stat runs on the threadpool and can land after a write made
    // right away, so create the log only once start() has reported it missing.
    await waitFor(() => lines.some(l => l.includes('log file not there yet')));
    writeFileSync(log, eventLine('rate_limit') + eventLine('error', { line: 'early' }));
    await waitFor(() => events.length >= 2);
    appendFileSync(log, eventLine('state_change', { to: 'idle' }));
    await waitFor(() => events.length >= 3);
    assert.deepEqual(events.map(e => e.type), ['rate_limit', 'error', 'state_change']);
  } finally {
    console.error = orig;
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('filter drops non-matching event types', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's3.jsonl');
  writeFileSync(log,
    eventLine('raw_output', { line: 'noise' }) +
    eventLine('rate_limit') +
    eventLine('raw_output', { line: 'noise2' }) +
    eventLine('error', { line: 'boom' }));

  const events = [];
  const sub = new Subscriber({ session: 's3', runDir: dir, fromBeginning: true, filter: ['rate_limit', 'error'] });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    await waitFor(() => events.length >= 2);
    assert.deepEqual(events.map(e => e.type), ['rate_limit', 'error']);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('malformed and blank lines are skipped without stopping the tail', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's4.jsonl');
  writeFileSync(log, 'not json\n\n' + eventLine('error') + '{"broken":\n' + eventLine('rate_limit'));

  const events = [];
  const sub = new Subscriber({ session: 's4', runDir: dir, fromBeginning: true });
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    await waitFor(() => events.length >= 2);
    assert.deepEqual(events.map(e => e.type), ['error', 'rate_limit']);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() before the log file appears aborts the wait loop', async () => {
  const dir = makeRunDir();
  const sub = new Subscriber({ session: 'never-appears', runDir: dir });
  let errored = false;
  sub.on('error', () => { errored = true; });
  const done = sub.start();
  sub.stop();
  await done;
  assert.equal(errored, false);
  rmSync(dir, { recursive: true, force: true });
});

test('subscribe() helper wires the callback and returns a running Subscriber', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's5.jsonl');
  writeFileSync(log, eventLine('state_change', { to: 'working' }));

  const events = [];
  const sub = subscribe('s5', e => events.push(e), { runDir: dir, fromBeginning: true });
  try {
    assert.ok(sub instanceof Subscriber);
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].type, 'state_change');
  } finally {
    sub.stop();
    await new Promise(r => setTimeout(r, 250));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Subscriber rejects session names that traverse out of the run dir', () => {
  for (const session of ['../escape', '../../etc/passwd', 'a/b', 'a b', '']) {
    assert.throws(() => new Subscriber({ session }), /Unsafe session name/);
  }
});

test('subscribe() helper rejects traversal session names before starting', () => {
  assert.throws(() => subscribe('../../evil', () => {}), /Unsafe session name/);
});

test('subscribe() helper surfaces a start() rejection as an error event', async () => {
  const dir = makeRunDir();
  // A directory at the log path passes the stat() wait but makes the first
  // read() reject with EISDIR, so start() itself rejects — the helper must
  // turn that into an 'error' event rather than an unhandled rejection.
  mkdirSync(join(dir, 'logs', 's6.jsonl'));

  const sub = subscribe('s6', () => {}, { runDir: dir, fromBeginning: true });
  try {
    const err = await new Promise(resolve => sub.once('error', resolve));
    assert.ok(err instanceof Error);
    assert.equal(err.code, 'EISDIR');
  } finally {
    sub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verbose log never echoes control characters from event fields to the terminal', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'hostile.jsonl');
  // `data.to` of a model_changed event is the agent's own terminal line;
  // seed it with an OSC title set (ST-terminated), RIS, an 8-bit CSI and a DCS.
  const hostile = 'model claude-sonnet \x1b]0;PWNED\x1b\\ \x1bc \x9b2J \x1bP+q\x1b\\';
  writeFileSync(log, eventLine('model_changed', { from: '', to: hostile }));

  const lines = [];
  const orig = console.error;
  console.error = (msg) => lines.push(String(msg));
  const sub = new Subscriber({ session: 'hostile', runDir: dir, fromBeginning: true, verbose: true });
  const events = [];
  sub.on('event', e => events.push(e));
  const done = sub.start();

  try {
    await waitFor(() => events.length >= 1);
    const eventLog = lines.find(l => l.includes('event #1'));
    assert.ok(eventLog, 'verbose event line was logged');
    assert.ok(eventLog.includes('model_changed'));
    assert.ok(eventLog.includes('PWNED'), 'printable payload text is kept');
    // Only pluk's own dim/reset prefix may contain ESC — the payload must not.
    const payload = eventLog.slice(eventLog.indexOf('event #1'));
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(payload, /[\u0000-\u001f\u007f-\u009f]/);
    // The emitted event itself is untouched: consumers get the original data.
    assert.equal(events[0].data.to, hostile);
  } finally {
    console.error = orig;
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subscribe() does not raise unhandledRejection when the log never appears and no error listener is attached', async () => {
  const dir = makeRunDir();
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on('unhandledRejection', onRejection);
  try {
    const sub = subscribe('never-appears', () => {}, { runDir: dir, fileWaitTimeoutMs: 50 });
    await new Promise(resolve => setTimeout(resolve, 1500));
    sub.stop();
    assert.deepEqual(rejections, []);
  } finally {
    process.off('unhandledRejection', onRejection);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start() still emits error on log-file timeout when a listener is attached', async () => {
  const dir = makeRunDir();
  try {
    const sub = new Subscriber({ session: 'never-appears', runDir: dir, fileWaitTimeoutMs: 50 });
    const errors = [];
    sub.on('error', (e) => errors.push(e));
    await sub.start();
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Timeout waiting for/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeSnapshot(dir, snap) {
  mkdirSync(join(dir, 'stats'), { recursive: true });
  writeFileSync(join(dir, 'stats', 'watch.json'), JSON.stringify(snap));
}

async function stallError(dir, ...rest) {
  // An explicit `undefined` must reach the Subscriber, so don't use a default parameter.
  const stallAfterMs = rest.length ? rest[0] : 50;
  writeFileSync(join(dir, 'logs', 's.jsonl'), eventLine('idle'));
  const sub = new Subscriber({ session: 's', runDir: dir, stallAfterMs });
  const errors = [];
  sub.on('error', e => errors.push(e));
  const done = sub.start();
  await Promise.race([done, new Promise(r => setTimeout(r, 1500))]);
  sub.stop();
  await done;
  return errors;
}

test('stallAfterMs reports an error when the log is silent and watch.json is missing', async () => {
  const dir = makeRunDir();
  try {
    const errors = await stallError(dir);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /publisher for s is not running/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when watch.json is stale', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date(Date.now() - 120_000).toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when the publisher pid is not running', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: 2 ** 22 + 12345, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet while the publisher is fresh and alive', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('without stallAfterMs a silent log never errors', async () => {
  const dir = makeRunDir();
  try {
    assert.equal((await stallError(dir, undefined)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps failing capture polls', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), framesPolled: 50, captureFailures: n });
  try {
    writeSnapshot(dir, snap(1));
    const bump = setTimeout(() => writeSnapshot(dir, snap(2)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when captureFailures is not rising', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), framesPolled: 50, captureFailures: 3 });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps dropping events to a throwing sink', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), eventsEmitted: 50, emitErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    const bump = setTimeout(() => writeSnapshot(dir, snap(2)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
