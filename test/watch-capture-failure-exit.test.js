// Capture-mode watchers exist only to poll tmux. Before the give-up bound
// landed (#570), a watcher whose pane or tmux server was gone kept polling
// quietly forever: the process stayed alive, stats/watch.json stayed fresh,
// and every stated monitoring objective passed while zero events flowed.
// These tests pin the two exit bounds (consecutive failed polls, continuous
// failure duration), the one-shot exit report, and that a failure run
// shorter than the bound resets instead of accumulating.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Classifier } from '../dist/classifier.js';
import { watch, CAPTURE_FAILURE_EXIT_COUNT, CAPTURE_FAILURE_EXIT_MS } from '../dist/watch.js';

function settle(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A private PATH dir whose `tmux` runs `script`; polls never overlap (execFileSync). */
function fakeTmuxDir(script) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-capture-exit-'));
  writeFileSync(join(dir, 'tmux'), script);
  chmodSync(join(dir, 'tmux'), 0o755);
  return dir;
}

function startWatch(opts) {
  return watch({
    session: 'capture-exit-test',
    cli: 'claude',
    mode: 'capture',
    captureIntervalMs: 20,
    onEvent: () => {},
    ...opts,
  });
}

test('the default exit bounds are 60 consecutive failures or 60 s', () => {
  assert.equal(CAPTURE_FAILURE_EXIT_COUNT, 60);
  assert.equal(CAPTURE_FAILURE_EXIT_MS, 60_000);
});

test('capture mode stops polling and reports once failures reach the count bound', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\nexit 1\n');
  const savedPath = process.env.PATH;
  let exits = 0;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({
      captureFailureExitCount: 5,
      captureFailureExitMs: 60_000, // out of reach so only the count bound can fire
      onCaptureFailureExit: () => { exits++; },
    });
    const started = Date.now();
    while (exits === 0 && Date.now() - started < 5000) await settle(50);
    assert.equal(exits, 1, 'the watcher must report giving up exactly once');
    const stats = handle.stats();
    assert.ok(stats.captureFailures >= 5, `expected the failure run to reach the bound, got ${JSON.stringify(stats)}`);
    assert.ok(stats.framesPolled >= stats.captureFailures, 'every failure is a polled frame');
    // The poll timer is gone: framesPolled must not advance any further.
    const polledAt = handle.stats().framesPolled;
    await settle(200);
    assert.equal(handle.stats().framesPolled, polledAt, 'polling stopped after the watcher gave up');
  } finally {
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture mode stops after the continuous-failure duration bound even when polls fail slowly', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\nexit 1\n');
  const savedPath = process.env.PATH;
  let exits = 0;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    const started = Date.now();
    handle = startWatch({
      captureFailureExitCount: 1000, // out of reach at a 20 ms interval so only the duration bound can fire
      captureFailureExitMs: 300,
      onCaptureFailureExit: () => { exits++; },
    });
    while (exits === 0 && Date.now() - started < 5000) await settle(50);
    const elapsed = Date.now() - started;
    assert.equal(exits, 1, 'the watcher must report giving up exactly once');
    assert.ok(elapsed >= 300, `exited after ${elapsed}ms, before the duration bound`);
    const stats = handle.stats();
    assert.ok(stats.captureFailures < 1000, 'the count bound must stay out of reach so the duration bound is what fired');
  } finally {
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture mode keeps polling through a failure run shorter than the bound', async () => {
  // Fail the first 3 polls, then succeed forever: neither bound is reached
  // and every successful poll resets the run, so the watcher must still be
  // polling (and must not have reported giving up).
  const dir = mkdtempSync(join(tmpdir(), 'pluk-capture-exit-'));
  const calls = join(dir, 'calls');
  writeFileSync(
    join(dir, 'tmux'),
    `#!/bin/sh\nn=$(cat "${calls}" 2>/dev/null || echo 0)\nn=$((n+1))\necho "$n" > "${calls}"\nif [ "$n" -le 3 ]; then exit 1; fi\nprintf 'frame\\n'\n`,
  );
  chmodSync(join(dir, 'tmux'), 0o755);
  const savedPath = process.env.PATH;
  let exits = 0;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({
      captureFailureExitCount: 5,
      captureFailureExitMs: 2000,
      onCaptureFailureExit: () => { exits++; },
    });
    await settle(1000);
    assert.equal(exits, 0, 'a broken run shorter than the bound must not end the watcher');
    const before = handle.stats().framesPolled;
    await settle(250);
    const stats = handle.stats();
    assert.ok(stats.framesPolled > before, 'the watcher is still polling after the run reset');
    assert.equal(stats.captureFailures, 3, `only the first three polls failed, got ${JSON.stringify(stats)}`);
  } finally {
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-positive or non-finite exit bounds fall back to the defaults', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\nexit 1\n');
  const savedPath = process.env.PATH;
  const handles = [];
  const exits = [0, 0, 0, 0];
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    // count = 0 or NaN must fall back to 60 rather than end the watcher on
    // the first failure, so only the 400 ms duration bound can fire.
    handles.push(startWatch({ captureFailureExitCount: 0, captureFailureExitMs: 400, onCaptureFailureExit: () => { exits[0]++; } }));
    handles.push(startWatch({ captureFailureExitCount: NaN, captureFailureExitMs: 400, onCaptureFailureExit: () => { exits[1]++; } }));
    // ms = 0 or NaN must fall back to 60 s rather than end the watcher on
    // the first failure; the count bound stays out of reach in the window.
    handles.push(startWatch({ captureFailureExitCount: 10000, captureFailureExitMs: 0, onCaptureFailureExit: () => { exits[2]++; } }));
    handles.push(startWatch({ captureFailureExitCount: 10000, captureFailureExitMs: NaN, onCaptureFailureExit: () => { exits[3]++; } }));
    const started = Date.now();
    while (Date.now() - started < 1500 && (exits[0] === 0 || exits[1] === 0)) await settle(50);
    assert.ok(exits[0] === 1 && exits[1] === 1, `zero/NaN count bounds must fall back to the default, exits=${exits}`);
    assert.ok(Date.now() - started >= 400, 'the exit fired earlier than the duration bound allows');
    assert.deepEqual(exits.slice(2), [0, 0], 'zero/NaN duration bounds must fall back to the 60 s default');
  } finally {
    for (const h of handles) h.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture mode stops polling with no onCaptureFailureExit callback provided', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\nexit 1\n');
  const savedPath = process.env.PATH;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({ captureFailureExitCount: 3 });
    const started = Date.now();
    let frozen = false;
    while (Date.now() - started < 3000 && !frozen) {
      const polled = handle.stats().framesPolled;
      await settle(250);
      frozen = handle.stats().framesPolled === polled;
    }
    assert.ok(frozen, 'polling must stop even when no exit callback is provided');
    assert.ok(handle.stats().captureFailures >= 3, 'the failure run reached the bound before stopping');
  } finally {
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a throwing onCaptureFailureExit does not escape the poll timer', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\nexit 1\n');
  const savedPath = process.env.PATH;
  let calls = 0;
  let uncaught;
  const onUncaught = (err) => { uncaught = err; };
  process.on('uncaughtException', onUncaught);
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({
      captureFailureExitCount: 3,
      onCaptureFailureExit: () => { calls++; throw new Error('boom'); },
    });
    const started = Date.now();
    while (calls === 0 && Date.now() - started < 3000) await settle(25);
    await settle(100);
    assert.equal(calls, 1);
    assert.equal(uncaught, undefined, 'the exit callback throw must be swallowed');
  } finally {
    process.off('uncaughtException', onUncaught);
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('successful captures never count toward the failure exit bound', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\necho "some frame"\n');
  const savedPath = process.env.PATH;
  let exits = 0;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({ captureFailureExitCount: 2, captureFailureExitMs: 60_000, onCaptureFailureExit: () => { exits++; } });
    await settle(300);
    assert.equal(exits, 0);
    assert.equal(handle.stats().captureFailures, 0);
  } finally {
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture-mode classification throws are counted as classifyErrors, not captureFailures', async () => {
  const dir = fakeTmuxDir('#!/bin/sh\necho "some frame"\n');
  const savedPath = process.env.PATH;
  const original = Classifier.prototype.classifyFrame;
  Classifier.prototype.classifyFrame = () => { throw new Error('classifier bug'); };
  let exits = 0;
  let handle;
  try {
    process.env.PATH = `${dir}:${savedPath}`;
    handle = startWatch({ captureFailureExitCount: 2, captureFailureExitMs: 60_000, onCaptureFailureExit: () => { exits++; } });
    await settle(300);
    const stats = handle.stats();
    assert.ok(stats.classifyErrors > 0, 'a throwing classifier must raise classifyErrors');
    assert.equal(stats.captureFailures, 0, 'classification trouble is not a tmux failure');
    assert.equal(exits, 0, 'classification trouble must not feed the exit bound');
  } finally {
    Classifier.prototype.classifyFrame = original;
    handle?.stop();
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
