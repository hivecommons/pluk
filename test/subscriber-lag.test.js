// Tests for the subscriber delivery-lag signal (#684): stats().bytesBehindTail
// must expose a subscriber that is alive but behind the writer. In that state
// every other counter keeps advancing (linesRead, eventsEmitted), the stats
// snapshot stays fresh and --stall-after never fires on total silence, so
// nothing else distinguishes it from a healthy one while events are delivered
// arbitrarily late.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Subscriber } from '../dist/subscriber.js';

function makeRunDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-sub-lag-'));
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

// Blocks the thread for the given milliseconds. Attached as a (synchronous)
// 'event' listener it slows the tail loop's drain, the way a slow consumer or
// a writer outpacing the reader would, so a lag sample can land mid-replay.
const blockMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test('bytesBehindTail is null before the tail has started', () => {
  const dir = makeRunDir();
  try {
    const sub = new Subscriber({ session: 'lag-start', runDir: dir });
    assert.equal(sub.stats().bytesBehindTail, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytesBehindTail is 0 once the subscriber is caught up with the writer', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'lag-caught-up.jsonl');
  writeFileSync(log, eventLine('error', { line: 'old' }));

  const events = [];
  const sub = new Subscriber({ session: 'lag-caught-up', runDir: dir });
  sub.on('event', e => events.push(e));
  const done = sub.start();
  try {
    // Let the tail reach its steady state before appending, as the other
    // tail-mode tests do, so the append is new content rather than pre-seek.
    await new Promise(r => setTimeout(r, 300));
    appendFileSync(log, eventLine('rate_limit'));
    await waitFor(() => events.length >= 1);
    assert.equal(sub.stats().bytesBehindTail, 0);
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytesBehindTail is above 0 while the subscriber drains slower than the writer', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'lag-behind.jsonl');
  // Enough lines to span several 16 KiB read chunks; the blocking listener
  // keeps each chunk's emit slow, so the samples below land mid-replay with
  // the writer (the pre-written log) ahead of the reader.
  const lines = Array.from({ length: 2000 }, () => eventLine('raw_output', { line: 'x' }));
  writeFileSync(log, lines.join(''));

  const events = [];
  const sub = new Subscriber({ session: 'lag-behind', runDir: dir, fromBeginning: true });
  sub.on('event', e => { events.push(e); blockMs(1); });
  const done = sub.start();
  try {
    await waitFor(() => sub.stats().bytesBehindTail > 0, 10_000);
    assert.ok(events.length < lines.length, 'the lag sample must land before the replay finishes');
    await waitFor(() => events.length >= lines.length, 30_000);
    assert.equal(sub.stats().bytesBehindTail, 0, 'a fully drained log reads as caught up');
  } finally {
    sub.stop();
    await done;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bytesBehindTail reports bytes appended after the tail stopped, and null once the log is gone', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'lag-frozen.jsonl');
  writeFileSync(log, eventLine('error', { line: 'old' }));

  const events = [];
  const sub = new Subscriber({ session: 'lag-frozen', runDir: dir });
  sub.on('event', e => events.push(e));
  const done = sub.start();
  try {
    await new Promise(r => setTimeout(r, 300));
    sub.stop();
    await done;
    // The tail is frozen at the end of the log: every byte appended after it
    // is unread backlog, exactly the live-but-behind state a stopped drain
    // degenerates into.
    const appended = eventLine('rate_limit') + eventLine('state_change', { to: 'idle' });
    appendFileSync(log, appended);
    assert.equal(sub.stats().bytesBehindTail, Buffer.byteLength(appended));
    rmSync(log);
    assert.equal(sub.stats().bytesBehindTail, null, 'a log that cannot be stat\'d has no lag reading');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
