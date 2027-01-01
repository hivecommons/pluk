// #793: the session-less classify pipe (`pluk watch` with no session
// positional, the `pluk-classify` bin) published its objectives to
// stats/classify.json but nothing ever alarmed on them — a degraded run
// kept exiting 0, so a stdout-only supervisor like the rationguard watcher
// could not tell it from a healthy one. These tests pin the alarm:
//
//   - the ClassifyStallMonitor semantics (what breaches, after how long,
//     and what a healthy quiet pipe never triggers), unit-tested without a
//     live pipe;
//   - the CLI surface (flag validation, the session'd rejection with its
//     pointer to subscribe, the exit-1 breach path with a real injected
//     fault, and the healthy control that stays exit-0).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClassifyStallMonitor, CLASSIFY_STATS_STALE_MS, CLASSIFY_STALL_POLL_MS } from '../dist/classify-stall.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const FAST_TIMERS = join(process.cwd(), 'test', 'fixtures', 'fast-timers.mjs');
const INJECT_FAULT = join(process.cwd(), 'test', 'fixtures', 'inject-fault.mjs');

const WINDOW_MS = 30_000;
const healthyProvenance = { patterns: {}, source: 'bundled', detectorsDisabled: 0 };
const flatCounters = { classifyErrors: 0, inputErrors: 0, emitErrors: 0, outputErrors: 0 };

function monitor(overrides = {}) {
  return new ClassifyStallMonitor({
    stallAfterMs: WINDOW_MS,
    provenance: healthyProvenance,
    patternsDir: undefined,
    ...overrides,
  });
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-classify-stall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the snapshot freshness bound is two missed 30 s writes', () => {
  assert.equal(CLASSIFY_STATS_STALE_MS, 60_000);
  // The monitor polls its own in-memory counters; a short tick keeps the
  // alarm's latency near the stall window.
  assert.equal(CLASSIFY_STALL_POLL_MS, 1000);
});

test('a healthy quiet pipe never breaches, however long it runs', () => {
  const m = monitor();
  const lastOk = 1_000_000;
  for (let t = 0; t <= WINDOW_MS * 10; t += WINDOW_MS / 2) {
    assert.equal(m.observe(flatCounters, lastOk + t, t), null, `breached at t=${t}`);
  }
});

test('the first observation only baselines and never breaches', () => {
  const m = monitor();
  // Everything is already degraded at t=0 — the window still must elapse
  // first, so a supervisor gets its debounce.
  assert.equal(
    m.observe({ ...flatCounters, inputErrors: 5 }, undefined, 0),
    null,
  );
});

test('an error counter that rose over the stall window breaches, one rise being enough', () => {
  const m = monitor();
  assert.equal(m.observe(flatCounters, 0, 0), null);
  const reason = m.observe({ ...flatCounters, inputErrors: 1 }, 0, WINDOW_MS);
  assert.match(reason, /inputErrors rose from 0 to 1 over the stall window/);
  assert.match(reason, /input stream is failing/);
});

test('a rise inside the window does not breach before the window elapses', () => {
  const m = monitor();
  assert.equal(m.observe(flatCounters, 0, 0), null);
  assert.equal(m.observe({ ...flatCounters, emitErrors: 3 }, 0, WINDOW_MS / 2), null);
  // ...but the same rise is caught at the window boundary.
  assert.match(m.observe({ ...flatCounters, emitErrors: 3 }, 0, WINDOW_MS), /emitErrors rose from 0 to 3/);
});

test('a clean window resets the baseline, so only later rises breach', () => {
  const m = monitor();
  assert.equal(m.observe({ ...flatCounters, classifyErrors: 2 }, 0, 0), null);
  // The startup errors were baselined; a flat window after them is healthy.
  assert.equal(m.observe({ ...flatCounters, classifyErrors: 2 }, 0, WINDOW_MS), null);
  assert.match(
    m.observe({ ...flatCounters, classifyErrors: 3, outputErrors: 1 }, 0, 2 * WINDOW_MS),
    /classifyErrors rose from 2 to 3/,
  );
});

test('detectorsDisabled above 0 breaches once it has persisted for the window', () => {
  const m = monitor({ provenance: { patterns: {}, source: 'patterns-dir', detectorsDisabled: 2 } });
  assert.equal(m.observe(flatCounters, 0, 0), null);
  assert.match(m.observe(flatCounters, 0, WINDOW_MS), /detectorsDisabled is 2/);
});

test('a patternsSource fallback from the configured --patterns-dir breaches after the window', () => {
  const m = monitor({ provenance: { patterns: {}, source: 'bundled', detectorsDisabled: 0 }, patternsDir: '/cfg/patterns' });
  assert.equal(m.observe(flatCounters, 0, 0), null);
  const reason = m.observe(flatCounters, 0, WINDOW_MS);
  assert.match(reason, /patternsSource is 'bundled' although --patterns-dir=\/cfg\/patterns was given/);
});

test('a configured --patterns-dir that actually loads is not a breach', () => {
  const m = monitor({ provenance: { patterns: {}, source: 'patterns-dir', detectorsDisabled: 0 }, patternsDir: '/cfg/patterns' });
  for (let t = 0; t <= WINDOW_MS * 3; t += WINDOW_MS) {
    assert.equal(m.observe(flatCounters, t, t), null);
  }
});

test('the bundled set without --patterns-dir is not a breach', () => {
  const m = monitor();
  for (let t = 0; t <= WINDOW_MS * 3; t += WINDOW_MS) {
    assert.equal(m.observe(flatCounters, t, t), null);
  }
});

test('a snapshot that was never writable breaches after the window', () => {
  const m = monitor();
  assert.equal(m.observe(flatCounters, undefined, 0), null);
  assert.match(m.observe(flatCounters, undefined, WINDOW_MS), /stats\/classify\.json has never been writable/);
});

test('a snapshot stale past two missed writes breaches after the window', () => {
  const m = monitor();
  const lastOk = 500_000;
  // Under the bound is fresh...
  assert.equal(m.observe(flatCounters, lastOk, lastOk + CLASSIFY_STATS_STALE_MS - 1), null);
  // ...past it is stale, and breaches once that has persisted for the window.
  assert.equal(m.observe(flatCounters, lastOk, lastOk + CLASSIFY_STATS_STALE_MS), null);
  assert.match(
    m.observe(flatCounters, lastOk, lastOk + CLASSIFY_STATS_STALE_MS + WINDOW_MS),
    /stats\/classify\.json has not been rewritable for 90s/,
  );
});

test('a stats write landing again clears the staleness clock', () => {
  const m = monitor();
  assert.equal(m.observe(flatCounters, undefined, 0), null);
  // The run dir becomes writable mid-window: the next write lands.
  const recoveredAt = WINDOW_MS / 2;
  assert.equal(m.observe(flatCounters, recoveredAt, recoveredAt), null);
  // The earlier staleness must not fire once the snapshot is fresh again.
  assert.equal(m.observe(flatCounters, recoveredAt + 1000, WINDOW_MS), null);
});

test('watch rejects a non-positive --stall-after', () => {
  const r = spawnSync(process.execPath, [CLI, 'watch', '--stall-after=0'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--stall-after expects a positive number/);
});

test('watch rejects --stall-after on a session positional and points at subscribe', () => {
  const r = spawnSync(process.execPath, [CLI, 'watch', 's', '--stall-after=1'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--stall-after monitors the session-less classify pipe/);
  assert.match(r.stderr, /pluk subscribe <session> --stall-after/);
});

// The breach exit, end to end: a real session-less pipe whose input stream
// fails (the inject-fault preload emits an 'error' event on stdin, exactly
// the EIO a dying pane produces) must exit 1 with the stall reason on
// stderr instead of running on with exit 0. fast-timers compresses the
// stall window; the fault is armed on SIGUSR2 so it lands well after the
// monitor's first baseline, never before it (a rise the baseline absorbed
// would be indistinguishable from a healthy start).
test('a session-less classify pipe exits 1 when its input errors rise under --stall-after', async t => {
  const dir = scratch(t);
  const child = spawn(
    process.execPath,
    ['--import', FAST_TIMERS, '--import', INJECT_FAULT, CLI, 'watch', '--cli=claude', '--stall-after=3', `--run-dir=${dir}`],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PLUK_TEST_TIMER_CLAMP_MS: '20',
        PLUK_TEST_FAULT: 'stdin-error',
        PLUK_TEST_FAULT_ON_SIGNAL: 'SIGUSR2',
      },
    },
  );
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });

  // Wait for the initial snapshot (written synchronously before the monitor
  // is armed), then let several stall windows elapse under the compressed
  // clock so the baseline is settled before the fault lands.
  const file = join(dir, 'stats', 'classify.json');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { JSON.parse(readFileSync(file, 'utf8')); break; } catch { /* not written yet */ }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(JSON.parse(readFileSync(file, 'utf8')), 'the classify pipe did not publish its snapshot');
  await new Promise(resolve => setTimeout(resolve, 300));
  child.kill('SIGUSR2');

  const exit = new Promise(resolve => child.on('exit', code => resolve(code)));
  const code = await Promise.race([
    exit,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`pipe did not exit; stderr: ${stderr}`)), 8000)),
  ]);
  assert.equal(code, 1);
  assert.match(stderr, /classify pipe breached its --stall-after window/);
  // The injected stdin error is counted by both the watcher's input handler
  // and readline's own forwarding, so the exact count is 1 or 2 — what is
  // pinned is that inputErrors is the counter the alarm names.
  assert.match(stderr, /inputErrors rose from 0 to \d+ over the stall window/);
  assert.match(stderr, /session-monitoring-failure\.md/);
});

// The control: the same pipe, the same window, no fault — a quiet classify
// pipe is its steady state and must keep running (exit 0 only when the test
// ends it), proving the monitor alarms on degradation, not on silence.
test('a healthy session-less classify pipe keeps running under --stall-after', { timeout: 10_000 }, async t => {
  const dir = scratch(t);
  const traceFile = join(dir, 'timer-trace.log');
  writeFileSync(traceFile, '');
  const child = spawn(
    process.execPath,
    ['--import', FAST_TIMERS, CLI, 'watch', '--cli=claude', '--stall-after=3', `--run-dir=${dir}`],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        PLUK_TEST_TIMER_CLAMP_MS: '20',
        PLUK_TEST_TIMER_TRACE: traceFile,
      },
    },
  );
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  child.stdin.write('Error: still classifying\n');
  // Wait for the first observation and at least one full stall window.
  // A fixed delay can expire before a loaded runner has even started the CLI.
  const deadline = Date.now() + 8000;
  let stallPolls = 0;
  while (stallPolls < 5) {
    assert.equal(child.exitCode, null, `the healthy pipe exited early: ${stderr}`);
    assert.equal(child.signalCode, null, 'the healthy pipe was killed early');
    assert.ok(Date.now() < deadline, `the stall monitor did not poll five times: ${stderr}`);
    await new Promise(resolve => setTimeout(resolve, 20));
    const trace = readFileSync(traceFile, 'utf8');
    stallPolls = trace.split('\n').filter(line => line === String(CLASSIFY_STALL_POLL_MS)).length;
  }
  const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  assert.ok(child.kill('SIGINT'), `could not stop the healthy pipe: ${stderr}`);
  const { code, signal } = await exit;
  assert.equal(signal, null, `the healthy pipe was killed by ${signal}: ${stderr}`);
  assert.equal(code, 0, stderr);
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'classify.json'), 'utf8'));
  assert.equal(snapshot.linesSeen, 1);
  assert.equal(snapshot.inputErrors, 0);
});
