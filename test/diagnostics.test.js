// Tests for the opt-in, local-only health diagnostics (#102): bounded
// counters on watch()/Subscriber and the --diagnostics stderr summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watch, emptyWatchStats } from '../dist/watch.js';
import { Classifier, STATE_DEBOUNCE_SECONDS } from '../dist/classifier.js';
import { Subscriber } from '../dist/subscriber.js';
import { startDiagnostics, log } from '../dist/diagnostics.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const settle = (ms = 60) => new Promise(r => setTimeout(r, ms));

test('watch stats start at zero and count lines, emitted and filtered events', async () => {
  const input = new PassThrough();
  const events = [];
  const handle = watch({ session: 'dtest', cli: 'claude', input, filter: ['error'], onEvent: e => events.push(e) });
  assert.deepEqual(handle.stats(), emptyWatchStats());

  input.write('Error: something exploded\n');
  input.write('esc to interrupt\n'); // classifies as a non-error event → filtered
  input.write('\n');
  await settle();
  handle.stop();

  const s = handle.stats();
  assert.equal(s.linesSeen, 3);
  assert.equal(s.eventsEmitted, events.length);
  assert.ok(s.eventsEmitted >= 1);
  assert.ok(s.eventsFiltered >= 1, `expected a filtered event, got ${JSON.stringify(s)}`);
  assert.equal(s.classifyErrors, 0);
  assert.equal(s.inputErrors, 0);
  // Snapshot, not a live reference.
  s.linesSeen = 999;
  assert.equal(handle.stats().linesSeen, 3);
});

test('watch counts swallowed input errors and classification failures instead of hiding them', async () => {
  const input = new PassThrough();
  const handle = watch({
    session: 'dtest', cli: 'claude', input,
    onEvent: () => { throw new Error('consumer blew up'); },
  });
  input.write('Error: boom\n');
  input.emit('error', new Error('EIO'));
  await settle();
  handle.stop();
  const s = handle.stats();
  assert.equal(s.emitErrors, 1, 'onEvent throwing is swallowed and counted as a sink failure');
  assert.equal(s.classifyErrors, 0, 'a sink failure is not a classifier failure');
  // Exactly one: readline forwards the input stream's 'error' to the
  // interface too, and a second listener on the interface used to double the
  // count (#825).
  assert.equal(s.inputErrors, 1, 'input error is swallowed and counted once');
});

test('watch still counts classifier failures as classifyErrors', async () => {
  const original = Classifier.prototype.classify;
  Classifier.prototype.classify = () => { throw new Error('classifier blew up'); };
  try {
    const input = new PassThrough();
    const handle = watch({ session: 'dtest', cli: 'claude', input, onEvent: () => {} });
    input.write('Error: boom\n');
    await settle();
    handle.stop();
    const s = handle.stats();
    assert.equal(s.classifyErrors, 1);
    assert.equal(s.emitErrors, 0);
  } finally {
    Classifier.prototype.classify = original;
  }
});

test('watch counts a classifier flush failure as classifyErrors instead of throwing from the timer', async t => {
  // The deferred-verdict flush runs from a setTimeout callback (#419), and
  // since #453 that timer is ref()'d at EOF. A throw escaping it is an
  // uncaught exception in the timer — the process (and pipe-pane with it)
  // dies — so it must land in classifyErrors like a throw from classify().
  const original = Classifier.prototype.flush;
  Classifier.prototype.flush = () => { throw new Error('flush blew up'); };
  t.after(() => { Classifier.prototype.flush = original; });

  // Mock only setTimeout so the flush window can be advanced without a
  // multi-second wait; readline delivers 'line' via the stream's nextTick,
  // which is unaffected, so one setImmediate turn is enough to arm the timer.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const input = new PassThrough();
  const events = [];
  const handle = watch({ session: 'dtest', cli: 'claude', input, onEvent: e => events.push(e) });
  input.write('esc to interrupt\n');
  await new Promise(r => setImmediate(r));
  assert.equal(handle.stats().linesSeen, 1, 'line was processed and armed the flush timer');
  assert.equal(handle.stats().classifyErrors, 0, 'classify() itself did not fail');

  // Firing the timer with a throwing flush() must not propagate out of tick().
  const emittedBeforeFlush = events.length;
  t.mock.timers.tick(STATE_DEBOUNCE_SECONDS * 1000 + 1000);

  handle.stop();
  const s = handle.stats();
  assert.equal(s.classifyErrors, 1, 'the flush failure is counted');
  assert.equal(s.emitErrors, 0, 'a classifier failure is not blamed on the sink');
  assert.equal(events.length, emittedBeforeFlush, 'no verdict is emitted from a failed flush');
});

test('capture mode counts polls and failures when tmux is unavailable', async () => {
  const handle = watch({
    session: 'no-such-pluk-pane', cli: 'claude', mode: 'capture', captureIntervalMs: 10,
    onEvent: () => {},
  });
  await settle(80);
  handle.stop();
  const s = handle.stats();
  assert.ok(s.framesPolled >= 2, `expected polls, got ${JSON.stringify(s)}`);
  assert.equal(s.captureFailures, s.framesPolled, 'every poll against a missing pane is a counted failure');
  assert.equal(s.eventsEmitted, 0);
});

test('Subscriber stats count malformed and filtered lines', async () => {
  const runDir = mkdtempSync(join(tmpdir(), 'pluk-diag-'));
  try {
    mkdirSync(join(runDir, 'logs'));
    const good = JSON.stringify({ type: 'error', ts: new Date().toISOString(), session: 's', source: 'watch', data: {} });
    const other = JSON.stringify({ type: 'state_change', ts: new Date().toISOString(), session: 's', source: 'watch', data: { to: 'idle' } });
    writeFileSync(join(runDir, 'logs', 's.jsonl'), `${good}\nnot json\n{"type":"x"}\n${other}\n\n`);
    const sub = new Subscriber({ session: 's', runDir, fromBeginning: true, filter: ['error'] });
    assert.deepEqual(sub.stats(), { linesRead: 0, malformedLines: 0, unknownVersionLines: 0, eventsFiltered: 0, eventsEmitted: 0, logRotations: 0, rotationGaps: 0, bytesBehindTail: null });
    const got = [];
    sub.on('event', e => got.push(e));
    const started = sub.start();
    await settle(400);
    sub.stop();
    await started;
    assert.equal(got.length, 1);
    assert.deepEqual(sub.stats(), { linesRead: 4, malformedLines: 2, unknownVersionLines: 0, eventsFiltered: 1, eventsEmitted: 1, logRotations: 0, rotationGaps: 0, bytesBehindTail: 0 });
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test('startDiagnostics is a no-op without the flag', () => {
  const lines = [];
  const stop = startDiagnostics('watch', () => ({ a: 1 }), undefined, l => lines.push(l));
  stop();
  assert.deepEqual(lines, []);
});

for (const [flag, expectedMs] of [
  ['true', 60_000],
  ['1', 1000],
  ['0.02', 20],
  ['2147483', 2_147_483_000],
  ['2147483.647', 2_147_483_647],
  ['2147483.648', 2_147_483_647],
  ['2147484', 2_147_483_647],
  ['1e308', 2_147_483_647], // Finite seconds can overflow when converted to milliseconds.
  // Library callers bypass the CLI's validation: a non-positive or non-finite
  // period must fall back to the 60 s default, never a 0 ms (busy-loop) timer.
  ['0', 60_000],
  ['-5', 60_000],
  ['abc', 60_000],
  ['Infinity', 60_000],
]) {
  test(`startDiagnostics uses a safe delay for period ${flag}`, t => {
    const interval = t.mock.method(globalThis, 'setInterval');
    const lines = [];
    const stop = startDiagnostics('watch', () => ({ linesSeen: 0 }), flag, l => lines.push(l));
    try {
      assert.equal(interval.mock.callCount(), 1);
      const { arguments: args, result: timer } = interval.mock.calls[0];
      assert.equal(args[1], expectedMs);
      assert.equal(timer.hasRef(), false, 'diagnostics must not keep the process alive');
    } finally {
      stop();
    }
    stop(); // idempotent
    assert.equal(lines.length, 1, 'stopping emits exactly one final summary');
    assert.equal(JSON.parse(lines[0]).final, true);
  });
}

test('startDiagnostics writes periodic and final JSON lines with fixed keys only', async () => {
  const lines = [];
  let n = 0;
  const stop = startDiagnostics('subscribe', () => ({ linesRead: ++n }), '0.02', l => lines.push(l));
  await settle(70);
  stop();
  stop(); // idempotent
  assert.ok(lines.length >= 2, `expected periodic + final, got ${lines.length}`);
  const parsed = lines.map(l => JSON.parse(l));
  for (const p of parsed) {
    assert.equal(p.pluk_diagnostics, 1);
    assert.equal(p.command, 'subscribe');
    assert.equal(typeof p.uptime_s, 'number');
    // Wall-clock ts (#606): ISO 8601 with millisecond precision, like event.ts.
    assert.match(p.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'diagnostics lines carry a wall-clock ts');
    assert.ok(!Number.isNaN(Date.parse(p.ts)));
    // The reporting process's pid (#694): matches the stats snapshots, so
    // interleaved health lines from sibling pluk processes can be attributed.
    assert.equal(p.pid, process.pid, 'diagnostics lines carry the reporting process pid');
    assert.deepEqual(Object.keys(p).sort(), ['command', 'final', 'linesRead', 'pid', 'pluk_diagnostics', 'ts', 'uptime_s']);
  }
  assert.equal(parsed.at(-1).final, true);
  assert.ok(parsed.slice(0, -1).every(p => p.final === false));
});

test('startDiagnostics falls back to the default period for a bad value and survives a throwing writer', async () => {
  const lines = [];
  const stop = startDiagnostics('watch', () => ({ x: 1 }), 'nope', l => { lines.push(l); throw new Error('stderr gone'); });
  await settle(30);
  stop();
  assert.equal(lines.length, 1, 'bad period means no periodic line within 30ms, only the final one');
});

test('pluk watch --diagnostics prints a final summary on stderr and keeps stdout pure JSONL', () => {
  // This spawned watcher asserts nothing about the deferred idle verdict, so
  // shrink its EOF flush window (#822) — per spawn, because the in-process
  // flush-timer test above must keep exercising the real window.
  const res = spawnSync(process.execPath, [CLI, 'watch', 'diag-cli', '--cli=claude', '--diagnostics'], {
    encoding: 'utf-8', timeout: 30000, input: 'Error: one\nplain line\n',
    env: { ...process.env, PLUK_STATE_FLUSH_MS: '50' },
  });
  assert.equal(res.status, 0, res.stderr);
  const events = res.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(events.every(e => typeof e.type === 'string'), 'stdout carries only events');
  const diag = res.stderr.trim().split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l));
  assert.equal(diag.length, 1, `expected one final summary, stderr: ${res.stderr}`);
  assert.equal(diag[0].command, 'watch');
  assert.equal(diag[0].final, true);
  assert.equal(diag[0].pid, res.pid, 'the summary names the process that wrote it, joinable with its stats snapshot');
  assert.match(diag[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'final summary carries a wall-clock ts');
  assert.equal(diag[0].linesSeen, 2);
  assert.equal(diag[0].eventsEmitted, events.length);
  assert.ok(!('session' in diag[0]), 'summary never names the session');
  assert.ok(!res.stderr.includes('diag-cli'), 'summary never includes the session name');
});

test('log() tags error and info lines and colours only on a TTY without NO_COLOR', () => {
  const desc = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const prevNoColor = process.env.NO_COLOR;
  const origError = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    process.stderr.isTTY = true;
    delete process.env.NO_COLOR;
    log('error', 'boom');
    log('info', 'started');
    assert.equal(lines.length, 2);
    assert.ok(lines[0].includes('\x1b[31mError:\x1b[0m boom'), `expected red Error tag, got ${JSON.stringify(lines[0])}`);
    assert.ok(lines[1].includes('\x1b[2m[pluk]\x1b[0m started'), `expected dim [pluk] tag, got ${JSON.stringify(lines[1])}`);

    lines.length = 0;
    process.env.NO_COLOR = '1';
    log('error', 'boom');
    log('info', 'started');
    assert.deepEqual(lines, ['Error: boom', '[pluk] started']);
    assert.ok(lines.every(l => !l.includes('\x1b')), 'NO_COLOR output must carry no ESC bytes');
  } finally {
    console.error = origError;
    if (desc) Object.defineProperty(process.stderr, 'isTTY', desc); else delete process.stderr.isTTY;
    if (prevNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = prevNoColor;
  }
});
