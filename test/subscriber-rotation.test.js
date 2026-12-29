// Tests for src/subscriber.ts — rotation resilience.
// `pluk watch` rotates the log in place (truncate + rewrite of the newest N
// lines). A tailing Subscriber must keep delivering afterwards, exactly once.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, statSync,
  openSync, writeSync, closeSync, truncateSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Subscriber } from '../dist/subscriber.js';
import { rotateLogFileIfNeeded } from '../dist/run-dir.js';

function makeRunDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-sub-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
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

test('rotation: exitOnRotationGap reports an error and stops the tail when the marker is rotated away', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-gap-exit.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot-gap-exit', { exitOnRotationGap: true });
  const errors = [];
  sub.on('error', e => errors.push(e));
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 300; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 300);

    // Same gap as the rot3 test above: the marker (seq 299) is rotated away.
    let extra = '';
    for (let i = 300; i < 400; i++) extra += seqLine(i);
    appendFileSync(log, extra);
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 20_000, keepLines: 50 }), true);

    await waitFor(() => errors.length === 1);
    await done;
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /Rotation gap on rot-gap-exit/);
    assert.match(errors[0].message, /rotationGaps=1/);
    assert.equal(events.length, 350, 'the kept tail is delivered before the breach');
    assert.equal(events[349].seq, 399);
    assert.equal(sub.stats().rotationGaps, 1);

    // The breach aborted the tail: appended lines after it are not delivered.
    appendFileSync(log, seqLine(1000));
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 350);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rotation: exitOnRotationGap stays quiet when the marker survives the rotation', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'rot-gap-quiet.jsonl');
  writeFileSync(log, '');
  const { sub, events, done } = await startTail(dir, 'rot-gap-quiet', { exitOnRotationGap: true });
  const errors = [];
  sub.on('error', e => errors.push(e));
  try {
    await new Promise(r => setTimeout(r, 250));
    let body = '';
    for (let i = 0; i < 200; i++) body += seqLine(i);
    appendFileSync(log, body);
    await waitFor(() => events.length === 200);

    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 10_000, keepLines: 50 }), true);
    appendFileSync(log, seqLine(999, 'bypass_permissions'));

    await waitFor(() => events.length >= 201);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(events.length, 201, 'kept lines must not be replayed');
    assert.equal(events[200].type, 'bypass_permissions');
    assert.equal(sub.stats().rotationGaps, 0);
    assert.deepEqual(errors, [], 'a rotation that keeps the marker must not breach');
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

test('lag: exitOnLagBytes reports an error when the lag stays above the threshold', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'lag-exit.jsonl');
  writeFileSync(log, '');
  const { sub, done } = await startTail(dir, 'lag-exit', { exitOnLagBytes: 10, exitOnLagSustainMs: 100 });
  const errors = [];
  sub.on('error', e => errors.push(e));
  await new Promise(r => setTimeout(r, 250));
  // A partial line is read but never completes, and the writer keeps ahead:
  // append faster than one chunk per poll so the lag stays above 10 bytes.
  const big = 'x'.repeat(64 * 1024);
  const writer = setInterval(() => appendFileSync(log, big), 50);
  try {
    await done;
  } finally {
    clearInterval(writer);
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /bytes behind the log tail.*--exit-on-lag=10/);
});

test('lag: exitOnLagBytes stays quiet when the subscriber keeps up, and without the option', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'lag-quiet.jsonl');
  writeFileSync(log, '');
  const { sub, events } = await startTail(dir, 'lag-quiet', { exitOnLagBytes: 0, exitOnLagSustainMs: 50 });
  const errors = [];
  sub.on('error', e => errors.push(e));
  try {
    await new Promise(r => setTimeout(r, 250));
    appendFileSync(log, seqLine(1));
    await waitFor(() => events.length === 1);
    await new Promise(r => setTimeout(r, 400));
    assert.deepEqual(errors, []);
  } finally {
    sub.stop?.();
  }
});
