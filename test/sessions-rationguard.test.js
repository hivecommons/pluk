// Rationguard watcher liveness in `pluk sessions` (issue #566): sessions reports how many
// rationguard watchers run for each session, using the user-scoped pattern attach reaps with.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { countRationguardWatchers, discoverSessions } from '../dist/sessions.js';
import { pgrepUserScope, rationguardWatcherPattern } from '../dist/attach.js';

function exitError(status) {
  return Object.assign(new Error(`pgrep exited ${status}`), { status });
}

test('countRationguardWatchers returns 0 when pgrep finds no match (exit 1)', () => {
  const calls = [];
  const count = countRationguardWatchers('agent', {}, args => {
    calls.push(args);
    throw exitError(1);
  });
  assert.equal(count, 0);
  assert.deepEqual(calls, [
    [...pgrepUserScope(), '-f', rationguardWatcherPattern('agent')],
    [...pgrepUserScope(), '-f', 'watch agent --run-dir='],
  ]);
});

test('countRationguardWatchers reports unknown, not 0, when only a custom-bin watcher signature matches', () => {
  const count = countRationguardWatchers('agent', {}, args => {
    if (args.at(-1) === 'watch agent --run-dir=') return '303\n';
    throw exitError(1);
  });
  assert.equal(count, null);
});

test('countRationguardWatchers escapes dots in the fallback signature and returns null if it cannot run', () => {
  const seen = [];
  countRationguardWatchers('a.b', {}, args => { seen.push(args.at(-1)); throw exitError(1); });
  assert.equal(seen.at(-1), 'watch a\\.b --run-dir=');
  assert.equal(countRationguardWatchers('agent', {}, args => {
    if (args.at(-1).endsWith('--run-dir=')) throw exitError(2);
    throw exitError(1);
  }), null);
});

test('countRationguardWatchers counts the pids pgrep prints, ignoring blank lines', () => {
  assert.equal(countRationguardWatchers('agent', {}, () => '101\n\n'), 1);
  assert.equal(countRationguardWatchers('agent', {}, () => '101\n102\n'), 2);
});

test('countRationguardWatchers also matches a PLUK_RATIONGUARD_BIN override and counts each pid once', () => {
  const seen = [];
  const count = countRationguardWatchers('agent', { PLUK_RATIONGUARD_BIN: ' node /opt/rg.js ' }, args => {
    const pattern = args[args.length - 1];
    seen.push(pattern);
    return pattern === rationguardWatcherPattern('agent') ? '101\n' : '101\n202\n';
  });
  assert.equal(count, 2);
  assert.deepEqual(seen, [rationguardWatcherPattern('agent'), rationguardWatcherPattern('agent', 'node /opt/rg.js')]);
});

test('countRationguardWatchers checks once when the override is the default command', () => {
  let calls = 0;
  countRationguardWatchers('agent', { PLUK_RATIONGUARD_BIN: 'rationguard' }, () => {
    calls++;
    return '101\n';
  });
  assert.equal(calls, 1);
});

test('countRationguardWatchers returns null when pgrep cannot run, so unknown is never shown as 0', () => {
  const missing = Object.assign(new Error('spawn pgrep ENOENT'), { code: 'ENOENT' });
  assert.equal(countRationguardWatchers('agent', {}, () => { throw missing; }), null);
  assert.equal(countRationguardWatchers('agent', {}, () => { throw exitError(2); }), null);
});

test('discoverSessions reports a live watcher for its exact session only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-run-rg-'));
  const session = `rg-live-${process.pid}`;
  mkdirSync(join(dir, 'logs'), { recursive: true });
  const line = JSON.stringify({
    v: 1, ts: '2026-01-01T00:00:00.000Z', seq: 0, pid: 1, session, pane: 'p', source: 't',
    type: 'state_change', data: { cli: 'claude', to: 'idle' },
  });
  writeFileSync(join(dir, 'logs', `${session}.jsonl`), line + '\n');
  // A session whose name extends ours must not be credited with our watcher.
  writeFileSync(join(dir, 'logs', `${session}-2.jsonl`), line + '\n');

  // Stand-in watcher: its cmdline contains `rationguard watch <session>` like the real one.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'rationguard', 'watch', session], {
    stdio: 'ignore',
  });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });

  const before = countRationguardWatchers(session);
  if (before === null) {
    t.skip('pgrep is not available on this host');
    return;
  }
  const byName = Object.fromEntries(discoverSessions(dir).map(s => [s.session, s.rationguardWatchers]));
  assert.equal(byName[session], 1);
  assert.equal(byName[`${session}-2`], 0);
});
