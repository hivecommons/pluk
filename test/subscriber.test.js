// Tests for src/subscriber.ts — JSONL log tailing.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, statSync,
  openSync, writeSync, closeSync, truncateSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Subscriber, subscribe } from '../dist/subscriber.js';
import { rotateLogFileIfNeeded } from '../dist/run-dir.js';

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

// --- rotation resilience -----------------------------------------------------
// `pluk watch` rotates the log in place (truncate + rewrite of the newest N
// lines). A tailing Subscriber must keep delivering afterwards, exactly once.

function seqLine(seq, type = 'raw_output') {
  return JSON.stringify({
    v: 1, ts: new Date().toISOString(), seq, pid: 1,
    session: 's', pane: 'p', source: 't', type, data: {},
  }) + '\n';
}

async function startTail(dir, session, opts = {}) {
  const events = [];
  const sub = new Subscriber({ session, runDir: dir, ...opts });
  sub.on('event', e => events.push(e));
  const done = sub.start();
  return { sub, events, done };
}

test('rotation: resumes after the last delivered line and never duplicates', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot1.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot1');
  try {
    await waitFor(() => sub.listenerCount('event') === 1);
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 200; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 200);

    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 10_000, keepLines: 50 }), true);
    appendFileSync(log, seqLine(999, 'bypass_permissions'));

    await waitFor(() => events.length >= 201);
    assert.equal(events.length, 201, 'kept lines must not be replayed');
    assert.equal(events[200].type, 'bypass_permissions');
    assert.deepEqual(new Set(events.map(e => e.seq)).size, 201, 'no duplicate events');
    assert.equal(sub.stats().logRotations, 1, 'the rotation resume is counted');
    assert.equal(sub.stats().rotationGaps, 0, 'the marker survived, so nothing was lost');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: lines appended between read and rotation are delivered once', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot2.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot2');
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 100; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 100);

    // Rotation keeps the newest 50 lines: 70..99 already seen + 100..119 unseen.
    let extra = '';
    for (let i = 100; i < 120; i++) extra += seqLine(i);
    appendFileSync(log, extra);
    // Only a synchronous append + rotate (no poll in between) exercises the
    // marker lookup inside the kept window.
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 10_000, keepLines: 50 }), true);

    await waitFor(() => events.length >= 120);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 120);
    assert.deepEqual(events.slice(100).map(e => e.seq), Array.from({ length: 20 }, (_, i) => 100 + i));
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a kept tail larger than the read offset is detected without duplicates or fragments', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-big.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot-big');
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 100; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 100);

    // Rotating down to 90 lines shrinks the file only slightly; the two
    // appended lines push it past our old offset, so no shrink is ever seen.
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 12_000, keepLines: 90 }), true);
    appendFileSync(log, seqLine(100) + seqLine(101));

    await waitFor(() => events.length >= 102);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 102, 'kept lines must not be replayed');
    assert.equal(new Set(events.map(e => e.seq)).size, 102, 'no duplicate events');
    assert.equal(sub.stats().malformedLines, 0, 'no mid-line fragment parsed');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: when the last seen line was trimmed away, the whole kept tail is replayed', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot3.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot3');
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 300; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 300);

    // 100 more lines land and the log is rotated down to the newest 50
    // before the next poll: the last seen line (seq 299) is gone, so every
    // kept line (350..399) is unseen and must be replayed.
    let extra = '';
    for (let i = 300; i < 400; i++) extra += seqLine(i);
    appendFileSync(log, extra);
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 20_000, keepLines: 50 }), true);

    await waitFor(() => events.length >= 350);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 350);
    assert.equal(events[300].seq, 350);
    assert.equal(events[349].seq, 399);
    assert.equal(sub.stats().logRotations, 1);
    assert.equal(sub.stats().rotationGaps, 1, 'seq 300..349 were rotated away unread');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a kept tail spanning several read chunks is read whole and the tail continues after it', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-chunks.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot-chunks');
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 300; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 300);

    // 300 more lines land and the log is rotated down to the newest 500
    // before the next poll. The kept tail (seq 100..599, ~63 KB) is several
    // 16 KiB read chunks long, so the re-read from byte 0 must accumulate
    // every chunk to find the marker (seq 299) and deliver 300..599 once.
    // maxBytes also caps the kept tail, so it sits between the tail (~63 KB)
    // and the full log (~75 KB): rotation fires and all 500 lines survive.
    let extra = '';
    for (let i = 300; i < 600; i++) extra += seqLine(i);
    appendFileSync(log, extra);
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 70_000, keepLines: 500 }), true);
    assert.ok(statSync(log).size > 3 * 16 * 1024, 'kept tail must span several read chunks');

    await waitFor(() => events.length >= 600);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 600, 'kept lines must not be replayed');
    assert.deepEqual(events.slice(300).map(e => e.seq), Array.from({ length: 300 }, (_, i) => 300 + i));
    assert.equal(sub.stats().malformedLines, 0, 'no chunk-boundary fragment parsed');

    // The resumed offset is the end of the kept tail: a later append is tailed, not re-read.
    appendFileSync(log, seqLine(600, 'bypass_permissions'));
    await waitFor(() => events.length >= 601);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 601);
    assert.equal(events[600].seq, 600);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a rotation landing between the head check and the read is detected before the stale chunk is consumed', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-race.jsonl');
  writeFileSync(log, '');
  // The race cannot be forced through the public API: rotate synchronously
  // inside the first tail read issued after arming, i.e. after the
  // subscriber's head check passed but before its pread runs.
  const probe = await open(log, 'r');
  const proto = Object.getPrototypeOf(probe);
  await probe.close();
  const originalRead = proto.read;
  let armed = false;
  proto.read = function (buffer, offset, length, position) {
    if (armed && Buffer.isBuffer(buffer) && buffer.length === 16 * 1024 && typeof position === 'number' && position > 0) {
      armed = false;
      let extra = '';
      for (let i = 300; i < 600; i++) extra += seqLine(i);
      appendFileSync(log, extra);
      assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 70_000, keepLines: 500 }), true);
    }
    return originalRead.apply(this, arguments);
  };
  const { sub, events, done } = await startTail(dir, 'rot-race');
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 300; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 300);

    // The kept tail (seq 100..599, ~63 KB) extends past the old offset
    // (~37 KB), so a read at that offset returns a mid-line chunk of it.
    armed = true;
    await waitFor(() => !armed);

    await waitFor(() => events.length >= 600);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 600, 'no line skipped or replayed');
    assert.deepEqual(events.slice(300).map(e => e.seq), Array.from({ length: 300 }, (_, i) => 300 + i));
    assert.equal(sub.stats().malformedLines, 0, 'no stale mid-line fragment parsed');

    appendFileSync(log, seqLine(600, 'bypass_permissions'));
    await waitFor(() => events.length >= 601);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 601);
    assert.equal(events[600].seq, 600);
  } finally {
    proto.read = originalRead;
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: tailing an existing log without fromBeginning does not replay the kept tail', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot4.jsonl');
  let body = '';
  for (let i = 0; i < 200; i++) body += seqLine(i);
  writeFileSync(log, body);
  const { sub, events, done } = await startTail(dir, 'rot4');
  try {
    await new Promise(r => setTimeout(r, 250));
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 10_000, keepLines: 50 }), true);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(events.length, 0, 'pre-existing lines must not be replayed');

    appendFileSync(log, seqLine(999, 'bypass_permissions'));
    await waitFor(() => events.length >= 1);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'bypass_permissions');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: the resume marker is seeded even when the last complete line exceeds the tail chunk', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot4b.jsonl');
  let body = '';
  for (let i = 0; i < 20; i++) body += seqLine(i);
  // One trailing line larger than the 16 KB tail chunk: the chunk holds at most one newline.
  const big = JSON.stringify({
    v: 1, ts: new Date().toISOString(), seq: 20, pid: 1,
    session: 's', pane: 'p', source: 't', type: 'raw_output', data: { pad: 'x'.repeat(20_000) },
  }) + '\n';
  body += big;
  writeFileSync(log, body);
  const { sub, events, done } = await startTail(dir, 'rot4b');
  try {
    await new Promise(r => setTimeout(r, 250));
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 10_000, keepLines: 10 }), true);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(events.length, 0, 'pre-existing lines must not be replayed');

    appendFileSync(log, seqLine(999, 'bypass_permissions'));
    await waitFor(() => events.length >= 1);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'bypass_permissions');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: before any line was seen, the kept tail is skipped and a trailing partial line is held', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot4.jsonl');
  // Start at EOF of a large file, then rotate without the subscriber ever
  // having consumed a line. The resume marker was seeded from the last
  // complete line at start-up, so nothing already in the file is replayed.
  let body = '';
  for (let i = 0; i < 100; i++) body += seqLine(i);
  writeFileSync(log, body);
  const { sub, events, done } = await startTail(dir, 'rot4');
  try {
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 0);
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 5000, keepLines: 5 }), true);
    // Append a partial line so the resume path must carry it over.
    const half = seqLine(500, 'error');
    appendFileSync(log, half.slice(0, 10));
    await new Promise(r => setTimeout(r, 500));
    assert.equal(events.length, 0, 'kept tail must not be replayed and the partial line must be held');
    appendFileSync(log, half.slice(10));
    await waitFor(() => events.length >= 1);
    await new Promise(r => setTimeout(r, 200));
    assert.equal(events.length, 1);
    assert.equal(events[0].seq, 500);
    assert.equal(events[0].type, 'error');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: with no resume marker at all, every line of the rewritten log is delivered', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-nomarker.jsonl');
  // The log holds only an unterminated line when the subscriber attaches at
  // EOF: there is no complete line to seed the marker from, and nothing is
  // consumed before the rewrite. Everything the rotation writes is therefore
  // newer than anything delivered and must be replayed in full — the
  // marker-less arm of resumeAfterRotation, as opposed to the seeded one.
  writeFileSync(log, 'unterminated-first-line-still-being-written');
  const { sub, events, done } = await startTail(dir, 'rot-nomarker');
  try {
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 0);
    // Rotation rewrites the file in place with a different head.
    writeFileSync(log, Array.from({ length: 5 }, (_, i) => seqLine(10 + i)).join(''));
    await waitFor(() => events.length >= 5);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 5, 'every rewritten line must be delivered exactly once');
    assert.deepEqual(events.map(e => e.seq), [10, 11, 12, 13, 14]);
    assert.equal(sub.stats().rotationGaps, 0, 'no marker means nothing was delivered, so nothing was skipped');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a poll that sees the log empty mid-rotation does not replay the kept tail', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot5.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot5');
  try {
    await new Promise(r => setTimeout(r, 250));
    const sent = Array.from({ length: 100 }, (_, i) => seqLine(i));
    appendFileSync(log, sent.join(''));
    await waitFor(() => events.length === 100);

    // Simulate a reader observing the truncate before the kept tail is
    // written, long enough for the bounded re-reads to give up.
    writeFileSync(log, '');
    await new Promise(r => setTimeout(r, 1200));
    appendFileSync(log, sent.slice(50).join('') + seqLine(100, 'error'));

    await waitFor(() => events.length >= 101);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 101, 'kept tail must not be replayed');
    assert.equal(events[100].seq, 100);
    assert.equal(events[100].type, 'error');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: an empty log that fills within the retry window resumes after the marker', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot6.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot6');
  try {
    await new Promise(r => setTimeout(r, 250));
    const sent = Array.from({ length: 100 }, (_, i) => seqLine(i));
    appendFileSync(log, sent.join(''));
    await waitFor(() => events.length === 100);

    writeFileSync(log, '');
    await new Promise(r => setTimeout(r, 300));
    appendFileSync(log, sent.slice(50).join('') + seqLine(100, 'error'));

    await waitFor(() => events.length >= 101);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 101, 'kept tail must not be replayed');
    assert.equal(events[100].seq, 100);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a resume that reads a half-rotated log (tail written, not yet truncated) is retried', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-half.jsonl');
  writeFileSync(log, '');
  const logged = [];
  const orig = console.error;
  console.error = msg => logged.push(String(msg));
  const { sub, events, done } = await startTail(dir, 'rot-half', { verbose: true });
  try {
    await new Promise(r => setTimeout(r, 250));
    const sent = Array.from({ length: 120 }, (_, i) => seqLine(i));
    appendFileSync(log, sent.slice(0, 100).join(''));
    await waitFor(() => events.length === 100);

    // The subscriber must lag by more than the prefix the rotation drops, or
    // its marker (seq 99) is also the last line of the leftover old bytes and
    // nothing is replayed even without the retry. In one synchronous block,
    // with no yield in between: lines 100..119 are appended, then another
    // process's rotation writes the kept tail (lines 20..119) at offset 0 over
    // the old bytes. The leftover after the tail is old lines 100..119 cut
    // mid-line, and the marker now exists only inside the tail region.
    appendFileSync(log, sent.slice(100).join(''));
    const tail = Buffer.from(sent.slice(20).join(''));
    const fd = openSync(log, 'r+');
    writeSync(fd, tail, 0, tail.length, 0);
    closeSync(fd);

    // The truncate only arrives after the subscriber has noticed the head
    // change and made its resume read of the half-rotated file.
    await waitFor(() => logged.some(m => m.includes('resuming after rotation')));
    await new Promise(r => setTimeout(r, 60));
    truncateSync(log, tail.length);

    await waitFor(() => events.length >= 120);
    await new Promise(r => setTimeout(r, 500));
    assert.equal(sub.stats().malformedLines, 0, 'a leftover line cut mid-way must not be read');
    assert.equal(events.length, 120, 'leftover old bytes must not be replayed');
    assert.deepEqual(events.map(e => e.seq), sent.map((_, i) => i), 'each of 0..119 must be delivered exactly once, in order');
  } finally {
    console.error = orig;
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: a kept tail that preserves the head fingerprint is still detected by the size check', async () => {
  // Every line starts with the same 300-byte prefix (a long session field
  // placed first), so after rotation the leading HEAD_FINGERPRINT_BYTES are
  // byte-identical to the old head and headChanged() reports nothing. Only
  // the "file shrank below our offset" check can notice this rotation; without
  // it the tail stalls forever at the stale offset (#209). Pin that fallback
  // deterministically instead of relying on the poll racing the rewrite.
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-samehead.jsonl');
  const prefixLine = seq => JSON.stringify({
    session: 'x'.repeat(300), v: 1, ts: '2026-01-01T00:00:00.000Z', pid: 1,
    pane: 'p', source: 't', type: 'raw_output', data: {}, seq,
  }) + '\n';
  writeFileSync(log, '');
  const logged = [];
  const orig = console.error;
  console.error = msg => logged.push(String(msg));
  const { sub, events, done } = await startTail(dir, 'rot-samehead', { verbose: true });
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 100; i++) body += prefixLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 100);

    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 20_000, keepLines: 20 }), true);
    await waitFor(() => logged.some(l => l.includes('log file shrank')));
    assert.ok(!logged.some(l => l.includes('head changed')), 'the head fingerprint must not have moved');

    appendFileSync(log, prefixLine(100));
    await waitFor(() => events.length >= 101);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 101, 'kept lines must not be replayed');
    assert.equal(events[100].seq, 100);
    assert.equal(new Set(events.map(e => e.seq)).size, 101, 'no duplicate events');
  } finally {
    console.error = orig;
    sub.stop();
    await done;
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

test('stallAfterMs reports an error when a live publisher keeps failing to classify its input', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: 50, classifyErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    const bump = setTimeout(() => writeSnapshot(dir, snap(2)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps hitting input errors', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: 50, inputErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    const bump = setTimeout(() => writeSnapshot(dir, snap(2)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when classifyErrors and inputErrors are not rising', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), linesSeen: 50, classifyErrors: 3, inputErrors: 2 });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
