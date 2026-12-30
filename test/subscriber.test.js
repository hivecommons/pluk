// Tests for src/subscriber.ts — error emission: verbose output, start()
// failures, and the stallAfterMs watchdog.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, appendFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Subscriber, subscribe } from '../dist/subscriber.js';

// Mirrors POLL_INTERVAL_MS in src/subscriber.ts (not exported). The stall
// watchdog only checks at these 200 ms boundaries, so a false stall fires at
// the first empty poll after the stall window; a few polls of margin is
// enough to prove the watchdog stays quiet, no need to burn a fixed 1.5 s.
const POLL_INTERVAL_MS = 200;
// Mirrors FILE_WAIT_POLL_MS in src/subscriber.ts (not exported). start()'s
// wait-for-the-log loop re-checks the fileWaitTimeoutMs deadline only after
// one of these 1 s sleeps, so however small the deadline is, the timeout
// error fires at ~1 s — a wait sized against POLL_INTERVAL_MS would stop
// before that path ever runs.
const FILE_WAIT_POLL_MS = 1000;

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
    // The wait must cover the ~1 s firing of the "Timeout waiting for" error
    // (deadline re-checked only after a FILE_WAIT_POLL_MS sleep) or the
    // no-listener reportError path this test exists to cover never runs.
    await new Promise(resolve => setTimeout(resolve, 50 + FILE_WAIT_POLL_MS + POLL_INTERVAL_MS));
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

// Publish atomically (stage + rename), exactly like the production writer in
// src/local-stats.ts: writeFileSync truncates in place, so a Subscriber whose
// async snapshot read is in flight on the threadpool can observe the file
// empty or half-written and fail the whole test with a bogus "stale snapshot"
// stall error. A runner preemption between writeFileSync's truncate and write
// widens that window arbitrarily.
function writeSnapshotAtomic(file, snap) {
  mkdirSync(dirname(file), { recursive: true });
  const stage = join(dirname(file), `.snapshot-${process.pid}-${Math.random().toString(36).slice(2)}`);
  writeFileSync(stage, JSON.stringify(snap));
  renameSync(stage, file);
}

function writeSnapshot(dir, snap) {
  writeSnapshotAtomic(join(dir, 'stats', 'watch.json'), snap);
}

function writeSessionSnapshot(dir, session, snap) {
  writeSnapshotAtomic(join(dir, 'stats', `watch-${session}.json`), snap);
}

async function stallError(dir, ...rest) {
  // An explicit `undefined` must reach the Subscriber, so don't use a default parameter.
  const stallAfterMs = rest.length ? rest[0] : 50;
  // Optional explicit wait for tests whose scenario needs the watchdog to
  // observe a long window (many ticks, a late second burst).
  // The default must outlast the slowest breach driven on it. The accumulating
  // paths — a captureFailures run reaching CAPTURE_FAILURE_RISE_MIN, a pattern
  // drift sustained for the window — only fire at the *third* watchdog check:
  // the first check baselines the counters, the second and third each observe
  // a rise. The snapshot rewrites that drive them are on their own ~200 ms
  // timers, which can phase against the polls and push the firing check one
  // poll later still, so the default covers that fourth check: the stall
  // window plus five polls, the last one margin for the file I/O each cycle
  // does on top of its 200 ms sleep.
  const waitMs = rest[1] ?? (stallAfterMs ?? 50) + 5 * POLL_INTERVAL_MS;
  writeFileSync(join(dir, 'logs', 's.jsonl'), eventLine('idle'));
  const sub = new Subscriber({ session: 's', runDir: dir, stallAfterMs });
  const errors = [];
  sub.on('error', e => errors.push(e));
  const done = sub.start();
  await Promise.race([done, new Promise(r => setTimeout(r, waitMs))]);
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

// A capture-mode publisher can be alive with a fresh snapshot yet unable to
// poll its pane: only a rising captureFailures discriminates that state from
// an idle agent (#570), so the stall exit must treat it as dead.
test('stallAfterMs reports an error when the publisher\'s captureFailures is still rising', async () => {
  const dir = makeRunDir();
  // Rewrite the snapshot with a higher captureFailures every 200 ms, so any
  // two stall checks (200 ms apart) eventually observe a rise regardless of
  // how the first read races the first rewrite.
  let count = 0;
  const bump = setInterval(() => {
    count += 5;
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: count });
  }, 200);
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: 0 });
    const errors = await stallError(dir);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /captureFailures still rising/);
  } finally {
    clearInterval(bump);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stallAfterMs ignores a single transient capture failure', async () => {
  const dir = makeRunDir();
  let count = 0;
  const snap = () => writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: count });
  // Refresh the snapshot so it stays fresh; bump the count exactly once.
  const tick = setInterval(snap, 200);
  setTimeout(() => { count = 1; snap(); }, 300);
  try {
    snap();
    assert.equal((await stallError(dir)).length, 0);
  } finally {
    clearInterval(tick);
    rmSync(dir, { recursive: true, force: true });
  }
});

// Scattered failures between many successful polls are a healthy watcher: the
// total drifts past the run threshold over a long idle window but no interval
// is mostly-failing, so the subscription must survive (#574 review).
test('stallAfterMs ignores slow scattered capture failures that add up over a long idle window', async () => {
  const dir = makeRunDir();
  let failures = 0;
  let frames = 0;
  const snap = () => writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: failures, framesPolled: frames });
  // Every 100 ms: 20 polls, 1 of them failed. 30 ticks would be +30 failures.
  const tick = setInterval(() => { frames += 20; failures += 1; snap(); }, 100);
  try {
    snap();
    assert.equal((await stallError(dir, 50, 1500)).length, 0);
    assert.ok(failures >= 10, `the cumulative total must pass the run threshold, got ${failures}`);
  } finally {
    clearInterval(tick);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stallAfterMs reports an error when nearly every polled frame fails', async () => {
  const dir = makeRunDir();
  let failures = 0;
  let frames = 0;
  const tick = setInterval(() => {
    frames += 5; failures += 5;
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: failures, framesPolled: frames });
  }, 200);
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: 0, framesPolled: 0 });
    const errors = await stallError(dir);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /captureFailures still rising/);
  } finally {
    clearInterval(tick);
    rmSync(dir, { recursive: true, force: true });
  }
});

// The run of failing intervals must be unbroken: an interval in which the
// watcher polled with no failure at all ends it. Driven read by read, because
// timer-driven snapshots cannot guarantee that exact interval is observed.
test('a failure-free polling interval ends the capture failure run', async () => {
  const dir = makeRunDir();
  const sub = new Subscriber({ session: 's1', runDir: dir, stallAfterMs: 1000 });
  const read = (captureFailures, framesPolled) => {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures, framesPolled });
    return sub.publisherDeadReason();
  };
  try {
    assert.equal(await read(0, 0), null);
    assert.equal(await read(6, 6), null, 'six failed polls are below the run threshold');
    assert.equal(await read(6, 26), null, 'the pane was polled with no failure');
    assert.equal(await read(12, 32), null, 'six more after a recovery must not add to the earlier six');
    // Without a recovery in between, the same failures do cross the threshold.
    assert.match(await read(18, 38), /captureFailures still rising/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet while a healthy publisher\'s captureFailures is flat', async () => {
  const dir = makeRunDir();
  try {
    // A nonzero but stable count (failures happened, then the pane recovered)
    // must not read as dead: only a rise between two reads does.
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), captureFailures: 7 });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps dropping events to a throwing sink', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), eventsEmitted: 50, emitErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    let n = 1;
    const bump = setInterval(() => writeSnapshot(dir, snap(++n)), 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Real snapshots write one patternMatches counter per detector; only the
// total across detectors carries the classification coverage objective.
const MATCHES = { IDLE_PATTERN: 3, WORKING_PATTERNS: 0, RATE_LIMIT_PATTERN: 0, LOGIN_PATTERN: 0, TRUST_DIALOG_PATTERN: 0, BYPASS_PATTERN: 0, TOOL_START_PATTERN: 0, TOOL_END_PATTERN: 0, ERROR_PATTERN: 0, MODEL_PATTERN: 0, SESSION_END_PATTERN: 0 };

test('stallAfterMs reports an error when a live publisher sees input that matches no pattern', async () => {
  const dir = makeRunDir();
  // The pattern-drift signature: linesSeen advances between two snapshots
  // while the total patternMatches stays flat (classifierMisses corroborates).
  const snap = (lines, misses) => ({
    pid: process.pid, updated_at: new Date().toISOString(),
    linesSeen: lines, patternMatches: MATCHES, classifierMisses: misses,
  });
  try {
    let n = 0;
    writeSnapshot(dir, snap(100, 200));
    const bump = setInterval(() => { n += 40; writeSnapshot(dir, snap(100 + n, 200 + 2 * n)); }, 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /no pattern matches/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when unmatched input is only seen briefly (long tool run)', async () => {
  const dir = makeRunDir();
  // Input advances against a flat match total, but only for less than a full
  // stall window after the silence began: a healthy publisher mid tool run.
  const snap = (lines) => ({
    pid: process.pid, updated_at: new Date().toISOString(),
    linesSeen: lines, patternMatches: MATCHES,
  });
  try {
    writeSnapshot(dir, snap(100));
    const bump = setTimeout(() => writeSnapshot(dir, snap(140)), 1100);
    const errors = await stallError(dir, 900);
    clearTimeout(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when a second brief unmatched burst follows a quiet gap', async () => {
  const dir = makeRunDir();
  // burst -> quiet (fresh snapshots, input standing still) -> burst: the quiet
  // gap ends the first burst, so the two never add up to a sustained window.
  const snap = (lines) => ({
    pid: process.pid, updated_at: new Date().toISOString(),
    linesSeen: lines, patternMatches: MATCHES,
  });
  try {
    let tick = 0;
    let lines = 100;
    writeSnapshot(dir, snap(lines));
    const bump = setInterval(() => {
      tick += 1;
      // publisherDead only runs once the log has been silent for the stall
      // window (200ms), so the bursts sit after it. Each burst is a single
      // tick (one 200ms poll sees it at most once, so it can never look
      // sustained on its own) and the quiet gap of ticks 4-9 (600ms) spans
      // several polls, so timer jitter on a slow runner cannot hide it.
      if (tick === 3 || tick === 10) lines += 40;
      writeSnapshot(dir, snap(lines));
    }, 100);
    // The second burst lands at tick 10 (~1 s) and must be followed by its
    // quiet tail; the default wait (stall window + 5 polls = 1200 ms) would
    // stop inside that tail, degrading this into the single-burst case the
    // preceding test already covers, so wait explicitly past both.
    const errors = await stallError(dir, 200, 1500);
    clearInterval(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet for a capture publisher polling a static pane that matches no pattern', async () => {
  const dir = makeRunDir();
  // Capture mode: framesPolled rises on every poll tick even when the pane is
  // unchanged, so it is not evidence of input and must not arm the drift check.
  const snap = (frames) => ({
    pid: process.pid, updated_at: new Date().toISOString(),
    framesPolled: frames, patternMatches: MATCHES,
  });
  try {
    let n = 0;
    writeSnapshot(dir, snap(50));
    const bump = setInterval(() => { n += 40; writeSnapshot(dir, snap(50 + n)); }, 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps failing to classify its input', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: 50, classifyErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    let n = 1;
    const bump = setInterval(() => writeSnapshot(dir, snap(++n)), 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps hitting input errors', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: 50, inputErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    let n = 1;
    const bump = setInterval(() => writeSnapshot(dir, snap(++n)), 100);
    const errors = await stallError(dir);
    clearInterval(bump);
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

test('stallAfterMs stays quiet when pattern matches advance with the input', async () => {
  const dir = makeRunDir();
  const snap = (lines, matches) => ({
    pid: process.pid, updated_at: new Date().toISOString(),
    linesSeen: lines, framesPolled: 0, patternMatches: { ...MATCHES, IDLE_PATTERN: matches },
  });
  try {
    writeSnapshot(dir, snap(100, 3));
    const bump = setTimeout(() => writeSnapshot(dir, snap(140, 9)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when input and matches are both flat (idle agent)', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, {
      pid: process.pid, updated_at: new Date().toISOString(),
      linesSeen: 100, framesPolled: 50, patternMatches: MATCHES,
    });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #869: a degraded pattern set — `detectorsDisabled` above 0, or a fallback
// from a requested `--patterns-dir` — is invisible to every silence-gated
// check: the log never goes silent, and the surviving detectors keep the
// `patternMatches` total rising, while events of the disabled detector's
// type are never emitted. The publisher already publishes the fields (#621);
// the stall watchdog must read them on its own tick. The snapshots rewrite
// with a fresh `updated_at` exactly as a live publisher does every 30 s,
// because the check judges each rewrite, not a re-read of the same file.
const degradedSnap = (extra) => ({ pid: process.pid, updated_at: new Date().toISOString(), ...extra });

test('stallAfterMs reports an error when the publisher classifies with disabled detectors', async () => {
  const dir = makeRunDir();
  try {
    const degraded = { patternsSource: 'patterns-dir', detectorsDisabled: 2 };
    writeSnapshot(dir, degradedSnap(degraded));
    const bump = setInterval(() => writeSnapshot(dir, degradedSnap(degraded)), 200);
    const errors = await stallError(dir, 50, 2500);
    clearInterval(bump);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /detectorsDisabled=2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a requested patterns-dir is not the set classifying', async () => {
  const dir = makeRunDir();
  try {
    // The snapshot cannot lie about the request: patternsRequested says a
    // --patterns-dir was passed, and patternsSource says it is not in use.
    const degraded = { patternsSource: 'bundled', detectorsDisabled: 0, patternsRequested: true };
    writeSnapshot(dir, degradedSnap(degraded));
    const bump = setInterval(() => writeSnapshot(dir, degradedSnap(degraded)), 200);
    const errors = await stallError(dir, 50, 2500);
    clearInterval(bump);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /patternsSource='bundled'/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The issue's own scenario: a busy session whose watcher carries one bad
// regex never goes silent, so the silence-gated publisher checks never run
// for it at all — only the degradation tick can see the breach.
test('stallAfterMs reports degraded detectors while events keep arriving (busy session)', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 's.jsonl');
  try {
    const degraded = { patternsSource: 'patterns-dir', detectorsDisabled: 1 };
    writeSnapshot(dir, degradedSnap(degraded));
    writeFileSync(log, eventLine('idle'));
    const sub = new Subscriber({ session: 's', runDir: dir, fromBeginning: true, stallAfterMs: 50 });
    const errors = [];
    const events = [];
    sub.on('error', e => errors.push(e));
    sub.on('event', e => events.push(e));
    const done = sub.start();
    try {
      await waitFor(() => events.length >= 1);
      // Well-formed events keep arriving, so the log is never silent and
      // lastDataAt keeps refreshing: only the degradation tick can error.
      const feed = setInterval(() => appendFileSync(log, eventLine('idle')), 100);
      const bump = setInterval(() => writeSnapshot(dir, degradedSnap(degraded)), 200);
      await new Promise(r => setTimeout(r, 2500));
      clearInterval(feed);
      clearInterval(bump);
      assert.equal(errors.length, 1);
      assert.match(errors[0].message, /detectorsDisabled=1/);
      assert.ok(events.length > 1, 'the log stayed busy throughout');
    } finally {
      sub.stop();
      await done;
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when the bundled set is classifying and none was requested', async () => {
  const dir = makeRunDir();
  try {
    // patternsSource 'bundled' with no patternsRequested is the healthy
    // no---patterns-dir run; only a requested dir makes a fallback a breach.
    const healthy = { patternsSource: 'bundled', detectorsDisabled: 0 };
    writeSnapshot(dir, degradedSnap(healthy));
    const bump = setInterval(() => writeSnapshot(dir, degradedSnap(healthy)), 200);
    const errors = await stallError(dir, 50, 1500);
    clearInterval(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when the requested patterns-dir is the set classifying', async () => {
  const dir = makeRunDir();
  try {
    const healthy = { patternsSource: 'patterns-dir', detectorsDisabled: 0, patternsRequested: true };
    writeSnapshot(dir, degradedSnap(healthy));
    const bump = setInterval(() => writeSnapshot(dir, degradedSnap(healthy)), 200);
    const errors = await stallError(dir, 50, 1500);
    clearInterval(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when a degraded publisher is repaired before the window elapses', async () => {
  const dir = makeRunDir();
  try {
    // The first snapshot is degraded, every rewrite after it is healthy —
    // a watcher restarted on a fixed pattern set — so the clock the first
    // observation started never reaches the stall window.
    writeSnapshot(dir, degradedSnap({ patternsSource: 'patterns-dir', detectorsDisabled: 3 }));
    const bump = setInterval(() => {
      writeSnapshot(dir, degradedSnap({ patternsSource: 'patterns-dir', detectorsDisabled: 0, patternsRequested: true }));
    }, 200);
    const errors = await stallError(dir, 50, 2500);
    clearInterval(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when a degraded snapshot is never rewritten', async () => {
  const dir = makeRunDir();
  try {
    // A snapshot a dead or hung publisher left behind stays readable (and
    // fresh for 60 s) but is re-read, not rewritten: only a live publisher's
    // rewrites accumulate evidence, and the dead publisher itself is the
    // silence stall's breach, not this check's.
    writeSnapshot(dir, degradedSnap({ patternsSource: 'patterns-dir', detectorsDisabled: 2 }));
    const errors = await stallError(dir, 50, 1500);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #575: the shared stats/watch.json is replaced by every watcher in the run
// dir, so a live sibling masked a dead publisher. The per-session
// stats/watch-<session>.json is the evidence the stall check must use.
test('stallAfterMs reports an error when only a sibling watcher keeps the shared snapshot fresh', async () => {
  const dir = makeRunDir();
  try {
    // The subscribed session's own watcher died after writing its per-session
    // snapshot; a sibling watcher in the same run dir keeps watch.json fresh.
    writeSessionSnapshot(dir, 's', { pid: process.pid, updated_at: new Date(Date.now() - 120_000).toISOString() });
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString() });
    const errors = await stallError(dir);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /publisher for s is not running/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet on a fresh session snapshot even when the shared one is stale', async () => {
  const dir = makeRunDir();
  try {
    // The sibling's shared snapshot went stale; this session's publisher is alive.
    writeSessionSnapshot(dir, 's', { pid: process.pid, updated_at: new Date().toISOString() });
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date(Date.now() - 120_000).toISOString() });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when advancing input carries no patternMatches at all (older publisher)', async () => {
  const dir = makeRunDir();
  const snap = (lines) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: lines });
  try {
    writeSnapshot(dir, snap(100));
    const bump = setTimeout(() => writeSnapshot(dir, snap(140)), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when patternMatches is unreadable while input advances', async () => {
  const dir = makeRunDir();
  // A snapshot whose patternMatches is not a record of numbers cannot carry
  // the objective; the stall check must not fire on input advance alone.
  const snap = (lines, matches) => ({ pid: process.pid, updated_at: new Date().toISOString(), linesSeen: lines, patternMatches: matches });
  try {
    writeSnapshot(dir, snap(100, null));
    const bump = setTimeout(() => writeSnapshot(dir, snap(140, { idle: 'many' })), 300);
    const errors = await stallError(dir);
    clearTimeout(bump);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #695: a detached (or never-installed) pipe-pane leaves the watcher itself
// healthy — fresh snapshot, live pid, flat counters, no drift (drift needs
// advancing input) — while nothing can ever reach its stdin, so the silence
// stall polled green forever. The check asks tmux the same pane-pipe question
// the MONITORING column of `pluk sessions` asks, so these tests put a fake
// tmux on PATH: 'piped' answers pane_pipe 1, 'unpiped' answers 0, and
// 'no-answer' exits 1 the way a missing session, a missing tmux server or a
// wedged server after the query timeout does.
async function stallErrorWithTmux(dir, behavior, snap) {
  // Every pipe-check test needs an otherwise-healthy publisher: fresh
  // snapshot, live pid, flat counters.
  writeSnapshot(dir, snap ?? { pid: process.pid, updated_at: new Date().toISOString() });
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tmux = join(bin, 'tmux');
  const panePipe = behavior === 'piped' ? 1 : 0;
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-panes) ${behavior === 'no-answer' ? 'exit 1' : `echo ${panePipe}`} ;;
esac
exit 0
`);
  chmodSync(tmux, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    return await stallError(dir);
  } finally {
    process.env.PATH = oldPath;
  }
}

test('stallAfterMs reports an error when the tmux session is alive but no pipe-pane is open', async () => {
  const dir = makeRunDir();
  try {
    // The publisher is healthy on every snapshot signal; only tmux answering
    // "session alive, pane_pipe 0" exposes that no input can ever arrive.
    const errors = await stallErrorWithTmux(dir, 'unpiped');
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /publisher for s is not running/);
    assert.match(errors[0].message, /no pipe-pane is open/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when the pane pipe is open', async () => {
  const dir = makeRunDir();
  try {
    assert.equal((await stallErrorWithTmux(dir, 'piped')).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when tmux cannot answer for the session', async () => {
  const dir = makeRunDir();
  try {
    // A query tmux cannot answer proves nothing: the publisher must not be
    // flagged on a missing session, a missing tmux or a wedged server.
    assert.equal((await stallErrorWithTmux(dir, 'no-answer')).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet for a capture-mode publisher polling without a pipe', async () => {
  const dir = makeRunDir();
  try {
    // A capture-mode watcher polls `tmux capture-pane` and never has a
    // pipe-pane, so framesPolled above 0 exempts it: tmux answering
    // pane_pipe 0 must not flag a healthy quiet capture session.
    const errors = await stallErrorWithTmux(dir, 'unpiped', {
      pid: process.pid, updated_at: new Date().toISOString(), framesPolled: 42,
    });
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The malformed-lines breach: the publisher passes every objective (fresh
// snapshot, live pid) and one good line has already been consumed, so the
// silence stall above can never fire — any error these tests see comes from
// the log-integrity signal alone.
async function corruptLogError(dir, append, stallAfterMs = 50) {
  writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString() });
  const log = join(dir, 'logs', 's.jsonl');
  writeFileSync(log, eventLine('idle'));
  const sub = new Subscriber({ session: 's', runDir: dir, fromBeginning: true, stallAfterMs });
  const errors = [];
  const events = [];
  sub.on('error', e => errors.push(e));
  sub.on('event', e => events.push(e));
  const done = sub.start();
  try {
    await waitFor(() => events.length >= 1);
    await append(log);
    await new Promise(r => setTimeout(r, 600));
    return errors;
  } finally {
    sub.stop();
    await done;
  }
}

test('stallAfterMs reports an error when lines keep arriving but none are well-formed pluk events', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, async log => {
      for (let i = 0; i < 20; i++) {
        appendFileSync(log, `garbage ${i}\n`);
        await new Promise(r => setTimeout(r, 20));
      }
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /malformedLines/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when one stray malformed line is followed by silence from a healthy publisher', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, log => appendFileSync(log, 'not a pluk event\n'));
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when a stray malformed line is followed by well-formed events', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, log => appendFileSync(log, 'not a pluk event\n' + eventLine('error')));
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet while malformed lines interleave with well-formed events inside the window', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, async log => {
      for (let i = 0; i < 5; i++) {
        appendFileSync(log, `garbage ${i}\n` + eventLine('error'));
        await new Promise(r => setTimeout(r, 100));
      }
    }, 500);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The version-skew breach (#785) shares the corrupt-log helper's setup: the
// publisher passes every objective (fresh snapshot, live pid) and one good
// line has already been consumed, so the silence stall above can never fire
// — any error these tests see comes from the schema-compatibility signal
// alone.
function versionedLine(v, type, data = {}) {
  return JSON.stringify({
    v, ts: new Date().toISOString(), seq: 0, pid: 1,
    session: 's', pane: 'p', source: 't', type, data,
  }) + '\n';
}

test('stallAfterMs reports an error when lines keep arriving but all are from a newer schema version', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, async log => {
      for (let i = 0; i < 20; i++) {
        appendFileSync(log, versionedLine(2, 'error', { line: `from a newer pluk ${i}` }));
        await new Promise(r => setTimeout(r, 20));
      }
    });
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /unknownVersionLines/);
    assert.match(errors[0].message, /v=2/, 'the breach names the unread version');
    assert.match(errors[0].message, /older than the watcher/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when one stray newer-version line is followed by silence from a healthy publisher', async () => {
  const dir = makeRunDir();
  try {
    const errors = await corruptLogError(dir, log => appendFileSync(log, versionedLine(2, 'error')));
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet while newer-schema lines interleave with well-formed events inside the window', async () => {
  const dir = makeRunDir();
  try {
    // The overlap window README "Schema version bumps" promises: v:1 and
    // newer lines flow in one log, so readable events between the skips
    // must keep the version-skew breach from ever firing.
    const errors = await corruptLogError(dir, async log => {
      for (let i = 0; i < 5; i++) {
        appendFileSync(log, versionedLine(2, 'error', { line: `newer ${i}` }) + eventLine('error'));
        await new Promise(r => setTimeout(r, 100));
      }
    }, 500);
    assert.equal(errors.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when the session snapshot pid is not running', async () => {
  const dir = makeRunDir();
  try {
    writeSessionSnapshot(dir, 's', { pid: 2 ** 22 + 12345, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when the session snapshot is not valid JSON', async () => {
  const dir = makeRunDir();
  try {
    mkdirSync(join(dir, 'stats'), { recursive: true });
    writeFileSync(join(dir, 'stats', 'watch-s.json'), 'not json');
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when the session snapshot cannot be read', async () => {
  const dir = makeRunDir();
  try {
    // A directory at the snapshot path makes the read fail with EISDIR, not ENOENT.
    mkdirSync(join(dir, 'stats', 'watch-s.json'), { recursive: true });
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when the shared fallback snapshot names another session', async () => {
  const dir = makeRunDir();
  try {
    // No per-session snapshot (older publisher), and the shared file is
    // attributed to a sibling: no evidence for this session's publisher.
    writeSnapshot(dir, { session: 'sibling', pid: process.pid, updated_at: new Date().toISOString() });
    assert.equal((await stallError(dir)).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #587: a watcher whose survival guards keep swallowing output faults (broken
// stdout sink, absorbed exception) stays fresh with a live pid and flat
// emitErrors — only a rising outputErrors tells a silent delivery outage apart
// from a quiet session, so --stall-after must treat it as a dead publisher.
test('stallAfterMs reports an error when a live publisher keeps swallowing output faults', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), eventsEmitted: 50, outputErrors: n });
  try {
    writeSnapshot(dir, snap(1));
    let n = 1;
    const bump = setInterval(() => writeSnapshot(dir, snap(++n)), 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when outputErrors is not rising', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), eventsEmitted: 50, outputErrors: 3 });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs reports an error when a live publisher keeps failing to rotate its log', async () => {
  const dir = makeRunDir();
  const snap = (n) => ({ pid: process.pid, updated_at: new Date().toISOString(), logRotations: 5, logRotationFailures: n });
  try {
    writeSnapshot(dir, snap(1));
    let n = 1;
    const bump = setInterval(() => writeSnapshot(dir, snap(++n)), 100);
    const errors = await stallError(dir);
    clearInterval(bump);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /logRotationFailures/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stallAfterMs stays quiet when logRotationFailures is not rising', async () => {
  const dir = makeRunDir();
  try {
    writeSnapshot(dir, { pid: process.pid, updated_at: new Date().toISOString(), logRotations: 5, logRotationFailures: 2 });
    assert.equal((await stallError(dir)).length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
