// Control-socket session names are unique only per run dir, so rationguard
// watchers are reaped and counted per run dir (issue #750).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watcherUsesRunDir } from '../dist/attach.js';
import { countRationguardWatchers, discoverSessions } from '../dist/sessions.js';
import { createAttachHarness } from './helpers/attach-stubs.js';

const scratch = mkdtempSync(join(tmpdir(), 'pluk-rgd-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch);

// A control-socket host in its own process: attach runs synchronously.
async function startHost(t, runDir, session) {
  mkdirSync(join(runDir, 'sessions'), { recursive: true, mode: 0o700 });
  const path = join(runDir, 'sessions', `${session}.sock`);
  const reply = `${JSON.stringify({ ok: true, piped: true, backend: 'libghostty' })}\n`;
  const script = `require('net').createServer(s => s.on('error', () => {}).once('data', () => s.end(${JSON.stringify(reply)}))).listen(${JSON.stringify(path)}, () => console.log('up'))`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
}

// Stand-in watcher whose cmdline matches what attach spawns.
async function startWatcher(t, session, runDir) {
  const child = spawn(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 60000)', 'rationguard', 'watch', session, `--run-dir=${runDir}`, '--cli=claude'],
    { stdio: 'ignore' },
  );
  t.after(() => child.kill());
  await once(child, 'spawn');
  return child;
}

function hasPgrep() {
  try {
    execFileSync('pgrep', ['-f', 'pluk-no-such-process'], { stdio: 'ignore' });
  } catch (err) {
    return err.status === 1;
  }
  return true;
}

test('same-named control sessions in two run dirs keep separate watchers', async t => {
  if (!hasPgrep()) {
    t.skip('pgrep is not available on this host');
    return;
  }
  const session = `rgd-${process.pid}`;
  const dirA = makeRunDir();
  const dirB = makeRunDir();
  await startHost(t, dirA, session);
  await startHost(t, dirB, session);
  const watcherA = await startWatcher(t, session, dirA);
  const watcherB = await startWatcher(t, session, dirB);

  // Capture-mode twins make discoverSessions list the session in each run dir.
  for (const dir of [dirA, dirB]) {
    mkdirSync(join(dir, 'stats'), { recursive: true });
    writeFileSync(join(dir, 'stats', `watch-${session}.json`), '{}');
    const [row] = discoverSessions(dir);
    assert.equal(row.rationguardWatchers, 1, dir);
  }

  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  // Use the real pgrep and kill for the reap.
  rmSync(join(stubs.dir, 'pgrep'));
  rmSync(join(stubs.dir, 'kill'));
  const exitedB = once(watcherB, 'exit');
  const { code, stderr } = runAttach([session, `--run-dir=${dirB}`, '--no-open', '--rationguard'], stubs);
  assert.equal(code, 0, stderr);
  await exitedB;
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(watcherA.signalCode, null, 'the other run dir keeps its watcher');
  assert.equal(watcherA.exitCode, null);
});

test('watcherUsesRunDir compares the resolved --run-dir value', () => {
  const real = join(scratch, 'real dir');
  const link = join(scratch, 'link');
  mkdirSync(real);
  symlinkSync(real, link);
  const uses = args => watcherUsesRunDir('1', real, () => `rationguard watch s ${args}\n`);
  assert.equal(uses(`--run-dir=${real}`), true);
  assert.equal(uses(`--run-dir=${link}/ --cli=claude`), true);
  assert.equal(uses(`--run-dir=${real} other --cli=claude`), false);
  assert.equal(uses('--run-dir=real dir'), false);
  assert.equal(uses('--cli=claude'), false);
});

test('an exited watcher is not counted, and an unusable ps reads as unknown', () => {
  const failing = status => () => { throw Object.assign(new Error('ps failed'), { status }); };
  const pgrep = () => '101\n';
  assert.equal(countRationguardWatchers('s', {}, pgrep, scratch, failing(1)), 0);
  assert.equal(countRationguardWatchers('s', {}, pgrep, scratch, failing(null)), null);
});
