// Covers the long-timer paths in the CLI command modules (src/cli-subscribe.ts,
// src/cli-watch.ts) that no other test reaches
// because they only fire after 60 s (Subscriber file-wait timeout -> the
// cmdSubscribe `sub.on('error')` handler) or every 30 s (cmdWatch's
// log-rotation interval and its never-crash catch, and the session-less
// classify stats publication). The CLI is spawned with
// test/fixtures/fast-timers.mjs preloaded, which clamps those delays to
// milliseconds without touching the production source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const FAST_TIMERS = join(process.cwd(), 'test', 'fixtures', 'fast-timers.mjs');

function makeRunDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function spawnFast(args, env = {}) {
  return spawn(process.execPath, ['--import', FAST_TIMERS, CLI, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
}

function onExit(child) {
  return new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
}

// A watch child that outlives a failed assertion keeps its stdio pipes open
// and so keeps this test process alive forever (CI only ends it via the job
// timeout, hiding the assertion). Always reap it.
function reapOnFailure(t, child) {
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
}

function waitFor(predicate, { timeoutMs = 8000, label = 'condition' } = {}) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`${label} not met within ${timeoutMs}ms`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const sampleLine = i =>
  JSON.stringify({ v: 1, ts: '2026-01-01T00:00:00.000Z', seq: i, pid: 1, session: 's', pane: 'p', source: 't', type: 'raw_output', data: { i } });

// --- subscribe: file-wait timeout reaches the sub.on('error') handler ------------

test('subscribe exits 1 with a timeout error when the log file never appears', () => {
  const dir = makeRunDir('pluk-sub-timeout-');
  try {
    const res = spawnSync(
      process.execPath,
      ['--import', FAST_TIMERS, CLI, 'subscribe', 'never', `--run-dir=${dir}`],
      { encoding: 'utf-8', timeout: 20000, env: { ...process.env, PLUK_TEST_TIMER_CLAMP_MS: '5' } },
    );
    assert.equal(res.signal, null, 'must exit on its own, not be killed by the harness timeout');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Error:.*Timeout waiting for .*never\.jsonl/);
    assert.equal(res.stdout, '', 'no events may be emitted for a session that never logged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- subscribe: always-on stats/subscribe.json snapshot ---------------------------

test('subscribe publishes stats/subscribe.json periodically and on exit without --diagnostics', async t => {
  const dir = makeRunDir('pluk-sub-stats-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, 'logs', 'secret-sub.jsonl');
  // parseEvent requires string data values; sampleLine's numeric data would
  // count as malformed.
  const eventLine = i => JSON.stringify({ v: 1, ts: '2026-01-01T00:00:00.000Z', type: 'raw_output', data: { text: `line ${i}` } });
  writeFileSync(logFile, [0, 1, 2].map(eventLine).join('\n') + '\n');

  const child = spawnFast(['subscribe', 'secret-sub', '--from-beginning', `--run-dir=${dir}`]);
  reapOnFailure(t, child);
  let stdout = '';
  child.stdout.on('data', d => { stdout += d; });

  const statsFile = join(dir, 'stats', 'subscribe.json');
  const sessionStatsFile = join(dir, 'stats', 'subscribe-secret-sub.json');
  const readSnapshot = (file = statsFile) => {
    try {
      return JSON.parse(readFileSync(file, 'utf-8'));
    } catch {
      return null;
    }
  };
  // The initial snapshot is written before any line is read, so a count of 3
  // proves the periodic write ran after the subscriber caught up.
  let snapshot = null;
  await waitFor(() => (snapshot = readSnapshot())?.linesRead === 3, { label: 'linesRead in subscribe.json' });
  assert.equal(snapshot.pluk_stats, 1);
  assert.equal(snapshot.command, 'subscribe');
  assert.equal(snapshot.pid, child.pid);
  assert.equal(snapshot.malformedLines, 0);
  assert.equal(snapshot.rotationGaps, 0);
  assert.ok(!JSON.stringify(snapshot).includes('secret-sub'), 'the snapshot must not carry the session name');

  // The session also attributes a per-session twin (#638): the shared file is
  // replaced by every subscriber in the run dir, so only the twin proves this
  // subscriber is the one alive — mirroring the watch side (#575).
  let attributed = null;
  await waitFor(() => (attributed = readSnapshot(sessionStatsFile))?.linesRead === 3, { label: 'linesRead in subscribe-secret-sub.json' });
  assert.equal(attributed.session, 'secret-sub');
  assert.equal(attributed.command, 'subscribe');
  assert.equal(attributed.pid, child.pid);
  assert.equal(attributed.linesRead, 3);
  assert.equal(attributed.malformedLines, 0);
  assert.equal(statSync(sessionStatsFile).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')).sort(), ['subscribe-secret-sub.json', 'subscribe.json']);

  // A line appended after the last periodic write must still be counted in
  // the final snapshot written on exit.
  writeFileSync(logFile, 'not json\n', { flag: 'a' });
  await waitFor(() => readSnapshot()?.malformedLines === 1, { label: 'malformedLines in subscribe.json' });

  const exit = onExit(child);
  child.kill('SIGINT');
  const { code, signal } = await exit;
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(stdout.trim().split('\n').length, 3, 'stdout stays pure event JSONL');
  const final = readSnapshot();
  assert.equal(final.linesRead, 4);
  assert.equal(final.malformedLines, 1);
  const finalAttributed = readSnapshot(sessionStatsFile);
  assert.equal(finalAttributed.session, 'secret-sub');
  assert.equal(finalAttributed.linesRead, 4);
  assert.equal(finalAttributed.malformedLines, 1);
});

// --- watch: the rotation interval actually rotates the session log ---------------

test('watch rotates an oversized session log on its periodic check', async t => {
  const dir = makeRunDir('pluk-watch-rotate-');
  const logFile = join(dir, 'logs', 'rot.jsonl');
  try {
    const original = [0, 1, 2, 3, 4].map(sampleLine).join('\n') + '\n';
    const expected = [3, 4].map(sampleLine).join('\n') + '\n';
    writeFileSync(logFile, original);

    const child = spawnFast(['watch', 'rot', '--cli=claude', `--run-dir=${dir}`], {
      // Over the cap at 5 lines (~620 B) while the 2 kept lines (~250 B) fit.
      PLUK_LOG_MAX_BYTES: '400',
      PLUK_LOG_KEEP_LINES: '2',
    });
    reapOnFailure(t, child);
    let stderr = '';
    child.stderr.on('data', d => { stderr += d; });

    // rotateLogFileIfNeeded overwrites the start of the file in place and
    // only then truncates, so a poll can observe a partially rewritten file.
    // Wait for the final content rather than "anything changed".
    let rotated = original;
    await waitFor(() => (rotated = readFileSync(logFile, 'utf-8')) === expected, { label: 'log rotation' })
      .catch(err => { throw new Error(`${err.message}; last content: ${JSON.stringify(rotated)}`); });
    assert.equal(rotated, expected, 'only the newest keepLines survive');
    const statsFile = join(dir, 'stats', 'watch.json');
    let snapshot = {};
    await waitFor(() => {
      try {
        snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'));
      } catch {
        return false;
      }
      return snapshot.logRotations >= 1;
    }, { label: 'logRotations in watch.json' });
    assert.equal(snapshot.logRotationFailures, 0, 'a successful rotation is not a failure');

    const exit = onExit(child);
    child.kill('SIGINT');
    const { code, signal } = await exit;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(stderr, '', 'rotation must be silent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session-less watch publishes stats/classify.json but never rotates the placeholder logs/stdin.jsonl', async t => {
  const dir = makeRunDir('pluk-watch-no-session-');
  const logFile = join(dir, 'logs', 'stdin.jsonl');
  try {
    const original = [0, 1, 2].map(sampleLine).join('\n') + '\n';
    writeFileSync(logFile, original);

    const child = spawnFast(['watch', '--cli=claude', `--run-dir=${dir}`], {
      PLUK_LOG_MAX_BYTES: '1',
      PLUK_LOG_KEEP_LINES: '1',
    });
    reapOnFailure(t, child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    child.stdin.write('esc to interrupt\n');
    await waitFor(() => stdout.includes('"type":"state_change"'), { label: 'state_change event' });
    // Without a session the only 30 s interval armed is the classify stats
    // publication (#643): wait for its clamped ticks to republish
    // stats/classify.json. A rotation interval would rewrite the log on its
    // very first tick (PLUK_LOG_MAX_BYTES is 1), so an untouched log after
    // the classify snapshots have been republished is the proof no rotation
    // interval is armed.
    const statsFile = join(dir, 'stats', 'classify.json');
    let snapshot;
    await waitFor(() => {
      try {
        snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'));
      } catch {
        return false;
      }
      return snapshot.linesSeen === 1;
    }, { label: 'classify.json snapshot' });
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(snapshot.command, 'classify');
    assert.ok(!('logRotations' in snapshot) && !('logRotationFailures' in snapshot), 'no rotation counters without a log file');

    const exit = onExit(child);
    child.kill('SIGINT');
    const { code, signal } = await exit;
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(stderr, '');
    assert.equal(readFileSync(logFile, 'utf-8'), original, 'the placeholder log is left untouched');
    assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')), ['classify.json'], 'the session-less pipe writes no shared watch file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch keeps classifying when the rotation check throws', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('read-only file does not block writes for root');
    return;
  }
  const dir = makeRunDir('pluk-watch-rotate-fail-');
  const logFile = join(dir, 'logs', 'rotfail.jsonl');
  const traceFile = join(dir, 'timer-trace.log');
  try {
    const original = [0, 1, 2].map(sampleLine).join('\n') + '\n';
    writeFileSync(logFile, original);
    // stat() and read() succeed, so rotateLogFileIfNeeded gets as far as the
    // rewrite, which EACCES must turn into a throw inside the interval callback.
    chmodSync(logFile, 0o444);

    const child = spawnFast(['watch', 'rotfail', '--cli=claude', `--run-dir=${dir}`], {
      PLUK_LOG_MAX_BYTES: '1',
      PLUK_LOG_KEEP_LINES: '1',
      PLUK_TEST_TIMER_TRACE: traceFile,
    });
    reapOnFailure(t, child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    // Let several (clamped) rotation ticks fail before proving the
    // classifier is still alive. The swallowed throw leaves no trace of its
    // own, so wait for the fixture to record the 30 s interval firing rather
    // than sleeping: under a loaded suite a fixed delay can elapse before the
    // child has even booted, and the catch is then never exercised.
    const rotationTicks = () => {
      try {
        return readFileSync(traceFile, 'utf-8').split('\n').filter(l => l === '30000').length;
      } catch {
        return 0;
      }
    };
    await waitFor(() => rotationTicks() >= 3, { label: 'three rotation ticks' });
    // Silent on stderr, but the snapshot must show the log is not being bounded.
    const statsFile = join(dir, 'stats', 'watch.json');
    let snapshot = {};
    await waitFor(() => {
      try {
        snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'));
      } catch {
        return false;
      }
      return snapshot.logRotationFailures >= 1;
    }, { label: 'logRotationFailures in watch.json' });
    assert.equal(snapshot.logRotations, 0, 'a failed rotation is not counted as done');
    child.stdin.write('esc to interrupt\n');
    await waitFor(() => stdout.includes('"type":"state_change"'), { label: 'state_change event' });

    const exit = onExit(child);
    child.kill('SIGINT');
    const { code, signal } = await exit;
    assert.equal(signal, null, 'a throwing rotation check must never kill watch');
    assert.equal(code, 0);
    assert.equal(stderr, '', 'rotation failures are swallowed, not reported');
    assert.equal(readFileSync(logFile, 'utf-8'), original, 'the unwritable log is left untouched');
  } finally {
    chmodSync(logFile, 0o644);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch counts an unreadable oversized log as logRotationFailures', async t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('unreadable file does not block reads for root');
    return;
  }
  const dir = makeRunDir('pluk-watch-rotate-read-fail-');
  const logFile = join(dir, 'logs', 'rotreadfail.jsonl');
  const traceFile = join(dir, 'timer-trace.log');
  try {
    const original = [0, 1, 2].map(sampleLine).join('\n') + '\n';
    writeFileSync(logFile, original);
    // stat() succeeds (size over PLUK_LOG_MAX_BYTES) but readFileSync fails
    // (mode 000): the read-phase failure rotateLogFileIfNeeded used to
    // swallow with a bare `return false` — the case #544 deferred. Without
    // the rethrow, logRotationFailures stays flat while the log grows
    // without bound (#693).
    chmodSync(logFile, 0o000);

    const child = spawnFast(['watch', 'rotreadfail', '--cli=claude', `--run-dir=${dir}`], {
      PLUK_LOG_MAX_BYTES: '1',
      PLUK_LOG_KEEP_LINES: '1',
      PLUK_TEST_TIMER_TRACE: traceFile,
    });
    reapOnFailure(t, child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });

    // Wait for the fixture to record the (clamped) 30 s interval firing
    // rather than sleeping, exactly like the write-phase test above.
    const rotationTicks = () => {
      try {
        return readFileSync(traceFile, 'utf-8').split('\n').filter(l => l === '30000').length;
      } catch {
        return 0;
      }
    };
    await waitFor(() => rotationTicks() >= 3, { label: 'three rotation ticks' });
    // Silent on stderr, but the snapshot must show the read-phase failure.
    const statsFile = join(dir, 'stats', 'watch.json');
    let snapshot = {};
    await waitFor(() => {
      try {
        snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'));
      } catch {
        return false;
      }
      return snapshot.logRotationFailures >= 1;
    }, { label: 'logRotationFailures in watch.json' });
    assert.equal(snapshot.logRotations, 0, 'a failed rotation is not counted as done');
    child.stdin.write('esc to interrupt\n');
    await waitFor(() => stdout.includes('"type":"state_change"'), { label: 'state_change event' });

    const exit = onExit(child);
    child.kill('SIGINT');
    const { code, signal } = await exit;
    assert.equal(signal, null, 'a throwing rotation check must never kill watch');
    assert.equal(code, 0);
    assert.equal(stderr, '', 'rotation failures are swallowed, not reported');
    // Restore read access first: the test process cannot read a mode-000
    // file either, so checking the contents without it fails with EACCES.
    chmodSync(logFile, 0o644);
    assert.equal(readFileSync(logFile, 'utf-8'), original, 'the unreadable log is left untouched');
  } finally {
    chmodSync(logFile, 0o644);
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- watch: pattern provenance in the stats snapshot -------------------------------

async function watchSnapshot(t, extraArgs, patternsDir) {
  const dir = makeRunDir('pluk-watch-prov-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawnFast(['watch', 'prov', '--cli=claude', `--run-dir=${dir}`, ...extraArgs]);
  reapOnFailure(t, child);
  const statsFile = join(dir, 'stats', 'watch.json');
  let snapshot;
  await waitFor(() => {
    try {
      snapshot = JSON.parse(readFileSync(statsFile, 'utf-8'));
      return true;
    } catch {
      return false;
    }
  }, { label: 'watch.json' });
  const exit = onExit(child);
  child.kill('SIGINT');
  await exit;
  return snapshot;
}

test('watch snapshot reports the bundled set when no patterns-dir is given', async t => {
  const snapshot = await watchSnapshot(t, []);
  assert.equal(snapshot.patternsSource, 'bundled');
  assert.equal(snapshot.detectorsDisabled, 0);
  // #869: without the request flag a bundled set cannot be told from a
  // fallback, so the subscriber's degradation check must not judge it.
  assert.equal(snapshot.patternsRequested, false);
});

test('watch snapshot reports the bundled fallback for a mistyped patterns-dir', async t => {
  const snapshot = await watchSnapshot(t, [`--patterns-dir=${join(tmpdir(), 'pluk-no-such-dir-621')}`]);
  assert.equal(snapshot.patternsSource, 'bundled');
  // The fallback a supervisor can detect: a dir was requested, the bundled
  // set is classifying (#869).
  assert.equal(snapshot.patternsRequested, true);
});

test('watch snapshot counts detectors disabled by an invalid regex', async t => {
  const pdir = mkdtempSync(join(tmpdir(), 'pluk-prov-patterns-'));
  t.after(() => rmSync(pdir, { recursive: true, force: true }));
  writeFileSync(join(pdir, 'claude.patterns'), "IDLE_PATTERN='ok'\nRATE_LIMIT_PATTERN='bad[' \n");
  const snapshot = await watchSnapshot(t, [`--patterns-dir=${pdir}`]);
  assert.equal(snapshot.patternsSource, 'patterns-dir');
  assert.equal(snapshot.detectorsDisabled, 1);
  assert.equal(snapshot.patternsRequested, true);
});
