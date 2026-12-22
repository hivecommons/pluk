// Covers the two cli.ts contracts that no other suite exercises end to end:
//
//   1. The pipe-pane survival guards in cmdWatch. `pluk watch` is the one
//      process tmux keeps alive for a whole session, so a closed stdout
//      reader (EPIPE) must never take it down — the stdout/stdin 'error'
//      no-ops and installPipePaneErrorHandlers exist for exactly that.
//      Without them the process dies with "Unhandled 'error' event: write
//      EPIPE" (verified by removing the handlers from dist/cli.js).
//   2. The --diagnostics flag plumbing for both commands: the snapshot
//      closures passed to startDiagnostics (watcher.stats / sub.stats), the
//      periodic tick, and the final summary written on exit/SIGINT. The
//      diagnostics module itself is unit-tested in test/diagnostics.test.js;
//      this pins that the CLI wires it to real counters and to stderr only.
//
// Same spawn harness style as test/cli-error-paths.test.js.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

let scratch; // per-run temp root
let stubBin; // dir holding a fake tmux so sessions/has-session never hit a real server

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-cli-guards-'));
  stubBin = join(scratch, 'bin');
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(join(stubBin, 'tmux'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(stubBin, 'tmux'), 0o755);
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function spawnCli(args) {
  return spawn(process.execPath, [CLI, ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` },
  });
}

function onExit(child) {
  return new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
}

/** Resolve once `predicate(accumulated)` holds for the given stream; reject on timeout. */
function waitFor(stream, predicate, label, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(
      () => reject(new Error(`${label} not seen within ${timeoutMs}ms; got: ${buf}`)),
      timeoutMs,
    );
    stream.on('data', d => {
      buf += d;
      if (predicate(buf)) {
        clearTimeout(timer);
        resolve(buf);
      }
    });
  });
}

function diagnosticsLines(stderr) {
  return stderr
    .split('\n')
    .filter(l => l.startsWith('{"pluk_diagnostics"'))
    .map(l => JSON.parse(l));
}

function makeRunDir() {
  const dir = mkdtempSync(join(scratch, 'run-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function eventLine({ ts, type = 'raw_output', data = {} }) {
  return JSON.stringify({
    v: 1, ts, seq: 0, pid: 1, session: 's', pane: 'p', source: 't', type, data,
  });
}

// --- 1. pipe-pane survival: stdout reader goes away mid-stream -------------------

test('watch survives EPIPE on stdout, counts it, and still exits 0 when stdin ends', async () => {
  const dir = makeRunDir();
  const child = spawnCli(['watch', 'epipe-watch', '--cli=claude', '--include-raw', `--run-dir=${dir}`]);
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });

  const firstEvent = waitFor(child.stdout, out => out.includes('"type":'), 'first event');
  child.stdin.write('esc to interrupt\n');
  await firstEvent;

  // Close our end of the pipe: the next stdout write in the child fails with
  // EPIPE. Keep feeding input afterwards so the child actually attempts
  // further writes (enough volume to defeat any kernel pipe buffering).
  child.stdout.destroy();
  for (let i = 0; i < 200; i++) {
    child.stdin.write(`esc to interrupt\n${'x'.repeat(2000)}\n`);
  }
  child.stdin.end();

  const { code, signal } = await onExit(child);
  assert.equal(signal, null, 'must not die from a signal');
  assert.equal(code, 0, `expected clean exit, stderr: ${stderr}`);
  assert.ok(!/EPIPE/.test(stderr), `EPIPE must be swallowed, got: ${stderr}`);
  assert.ok(!/Unhandled 'error' event/.test(stderr), `no unhandled error, got: ${stderr}`);
  // Survival alone is not delivery: the swallowed write failures must be
  // counted (#587), or every event after the reader goes away is lost with
  // every objective green. The exit-time snapshot carries the counter.
  const snap = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
  assert.ok(snap.outputErrors >= 1, `expected outputErrors >= 1 after EPIPE, got ${JSON.stringify(snap)}`);
});

test('subscribe exits 0 without a stack trace when its stdout reader goes away', async () => {
  // `pluk subscribe s | head -n1`: once the reader closes the pipe, the next
  // event write fails with EPIPE. Without a stdout 'error' handler in
  // cmdSubscribe the process dies with "Unhandled 'error' event".
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'epipe-sub.jsonl');
  writeFileSync(log, eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n');
  const child = spawnCli(['subscribe', 'epipe-sub', `--run-dir=${dir}`, '--from-beginning']);
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });

  await waitFor(child.stdout, out => out.includes('"type":'), 'first event');
  child.stdout.destroy();
  // Append enough events that the child attempts writes past any pipe buffering.
  const more = [];
  for (let i = 0; i < 200; i++) {
    more.push(eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'raw_output', data: { line: 'x'.repeat(2000) } }));
  }
  appendFileSync(log, more.join('\n') + '\n');

  const { code, signal } = await onExit(child);
  assert.equal(signal, null, 'must not die from a signal');
  assert.equal(code, 0, `expected clean exit, stderr: ${stderr}`);
  assert.ok(!/Unhandled 'error' event/.test(stderr), `no unhandled error, got: ${stderr}`);
  assert.ok(!/EPIPE/.test(stderr), `EPIPE must not surface, got: ${stderr}`);
});

// --- 2. --diagnostics wiring: watch -------------------------------------------------

test('watch --diagnostics writes a final watch summary to stderr only', async () => {
  const child = spawnCli(['watch', 'diag-watch', '--cli=claude', '--diagnostics']);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });

  child.stdin.write('esc to interrupt\n');
  child.stdin.write('this line matches nothing\n');
  child.stdin.end();

  const { code } = await onExit(child);
  assert.equal(code, 0);

  // Stdout carries only events — never a diagnostics line.
  const outLines = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(outLines.length >= 1, `expected events on stdout, got: ${stdout}`);
  assert.ok(outLines.every(l => l.pluk_diagnostics === undefined), 'diagnostics must not leak to stdout');

  // Exactly one final summary, carrying the live watcher counters.
  const diags = diagnosticsLines(stderr);
  assert.equal(diags.length, 1, `expected one final summary, got: ${stderr}`);
  const [final] = diags;
  assert.equal(final.command, 'watch');
  assert.equal(final.final, true);
  assert.equal(final.linesSeen, 2, 'watcher.stats() must be the live snapshot');
  assert.equal(final.eventsEmitted, outLines.length);
  for (const key of ['framesPolled', 'captureFailures', 'classifyErrors', 'emitErrors', 'outputErrors', 'inputErrors', 'eventsFiltered', 'diagnosticsWriteFailures']) {
    assert.equal(typeof final[key], 'number', `missing watch counter ${key}`);
  }
  assert.ok(!('session' in final), 'summary must not name the session');
});

// --- 2. --diagnostics wiring: subscribe --------------------------------------------

test('subscribe --diagnostics=<seconds> emits periodic ticks and a final summary on SIGINT', async () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'diag-sub.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }),
      'not json at all',
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'raw_output', data: { text: 'x' } }),
    ].join('\n') + '\n',
  );
  const child = spawnCli([
    'subscribe', 'diag-sub', `--run-dir=${dir}`, '--from-beginning',
    '--filter=state_change', '--diagnostics=1',
  ]);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });

  // A periodic (final:false) tick proves the interval fires with the
  // subscriber's own counters, not a static snapshot.
  await waitFor(
    child.stderr,
    s => { stderr = s; return /"final":false/.test(s); },
    'periodic diagnostics tick',
    15000,
  );
  child.stderr.on('data', d => { stderr += d; });
  const exit = onExit(child);
  child.kill('SIGINT');
  const { code, signal } = await exit;
  assert.equal(signal, null);
  assert.equal(code, 0);

  const diags = diagnosticsLines(stderr);
  const tick = diags.find(d => d.final === false);
  const final = diags.find(d => d.final === true);
  assert.ok(tick, `no periodic tick in: ${stderr}`);
  assert.ok(final, `no final summary in: ${stderr}`);
  for (const d of [tick, final]) {
    assert.equal(d.command, 'subscribe');
    assert.equal(d.linesRead, 3, 'sub.stats() must be the live snapshot');
    assert.equal(d.malformedLines, 1);
    assert.equal(d.eventsFiltered, 1);
    assert.equal(d.eventsEmitted, 1);
    assert.equal(d.diagnosticsWriteFailures, 0, 'a healthy stderr must report no diagnostics write failures');
    assert.ok(!('session' in d), 'summary must not name the session');
  }
  // Diagnostics never reach stdout, which carries only the filtered event.
  const outLines = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(outLines.length, 1);
  assert.equal(outLines[0].type, 'state_change');
});

test('subscribe --diagnostics emits a final summary on SIGTERM', async () => {
  // The standard operator stop signal (`kill <pid>`, systemd, container
  // stop): without a SIGTERM handler Node's default disposition kills the
  // process with a signal death and the final summary is silently lost.
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'diag-sub-term.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n',
  );
  const child = spawnCli([
    'subscribe', 'diag-sub-term', `--run-dir=${dir}`, '--from-beginning',
    '--diagnostics=1',
  ]);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  // The replayed event proves the tail loop is live and the signal handlers
  // are installed before the signal is delivered.
  await waitFor(child.stdout, out => out.includes('"type":"state_change"'), 'replayed event');
  const exit = onExit(child);
  child.kill('SIGTERM');
  const { code, signal } = await exit;
  assert.equal(signal, null, 'handler must catch SIGTERM, not die from it');
  assert.equal(code, 0);

  const final = diagnosticsLines(stderr).find(d => d.final === true);
  assert.ok(final, `no final summary in: ${stderr}`);
  assert.equal(final.command, 'subscribe');
  assert.equal(final.linesRead, 1, 'sub.stats() must be the live snapshot');
  // Diagnostics never reach stdout, which carries only the replayed event.
  const outLines = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(outLines.length, 1);
  assert.equal(outLines[0].type, 'state_change');
});

// --- 3. stderr reader goes away: the health channel must not kill or darken silently --
//
// The --diagnostics lines (and every log() warning) are written to stderr with
// only a synchronous try/catch around them, but a dead stderr reader surfaces
// as an asynchronous 'error' event on the stream. Pre-fix, that event was an
// uncaught exception in subscribe (crash, exit 1, trace lost to the dead pipe)
// and was absorbed into outputErrors in watch — misattributed as event loss
// per the #587 semantics. Both must instead count it into the fixed
// `diagnosticsWriteFailures` category (#649) and keep running.

test('watch survives a dead stderr reader, counts it in its own category, and keeps classifying', async t => {
  const dir = makeRunDir();
  const child = spawnCli(['watch', 'stderr-gone-watch', '--cli=claude', '--include-raw', `--run-dir=${dir}`, '--diagnostics=1']);
  // A failed assertion must not orphan the watcher (open pipes keep the
  // test runner's event loop alive).
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  child.stdout.on('data', d => { stdout += d; });

  const firstEvent = waitFor(child.stdout, out => out.includes('"type":'), 'first event');
  child.stdin.write('esc to interrupt\n');
  await firstEvent;

  // Close our end of the stderr pipe: every later --diagnostics tick (1 s
  // period) fails with EPIPE inside the child.
  child.stderr.destroy();
  // Let at least one diagnostics tick fail against the closed pipe, then
  // prove the watcher is still classifying.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(child.exitCode, null, 'watcher must survive a dead stderr reader');
  child.stdin.write('this line matches nothing\n');
  await waitFor(child.stdout, out => out.includes('"type":'), 'event after stderr death');

  const exit = onExit(child);
  child.kill('SIGINT');
  const { code, signal } = await exit;
  assert.equal(signal, null, 'must not die from a signal');
  assert.equal(code, 0);
  // The exit-time snapshot must name the channel that died — and must not
  // fold it into outputErrors, which would read as event loss.
  const snap = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
  assert.ok(snap.diagnosticsWriteFailures >= 1, `expected diagnosticsWriteFailures >= 1 after the stderr reader died, got ${JSON.stringify(snap)}`);
  assert.equal(snap.outputErrors, 0, `a dead stderr reader must not count as outputErrors, got ${JSON.stringify(snap)}`);
});

test('subscribe survives a dead stderr reader, keeps delivering, and counts it', async t => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'stderr-gone-sub.jsonl');
  writeFileSync(log, eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n');
  const child = spawnCli(['subscribe', 'stderr-gone-sub', `--run-dir=${dir}`, '--from-beginning', '--diagnostics=1']);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  child.stdout.on('data', d => { stdout += d; });

  await waitFor(child.stdout, out => out.includes('"type":'), 'first event');
  child.stderr.destroy();

  // Let at least one --diagnostics tick (1 s period) fail against the closed
  // pipe, then prove the subscriber is still tailing: pre-fix the unhandled
  // stderr 'error' event crashed it with exit 1 and no output.
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(child.exitCode, null, 'subscriber must survive a dead stderr reader');
  appendFileSync(log, eventLine({ ts: '2026-01-01T00:00:02.000Z', type: 'state_change', data: { to: 'working' } }) + '\n');
  await waitFor(child.stdout, out => out.includes('"to":"working"'), 'event delivered after stderr death');

  const exit = onExit(child);
  child.kill('SIGTERM');
  const { code, signal } = await exit;
  assert.equal(signal, null, 'must not die from a signal');
  assert.equal(code, 0);
  // The exit-time snapshot names the dark channel the subscriber survived.
  const snap = JSON.parse(readFileSync(join(dir, 'stats', 'subscribe.json'), 'utf8'));
  assert.ok(snap.diagnosticsWriteFailures >= 1, `expected diagnosticsWriteFailures >= 1 after the stderr reader died, got ${JSON.stringify(snap)}`);
});
