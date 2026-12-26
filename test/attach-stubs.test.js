// Self-tests for the shared attach stub-bin harness (test/helpers/attach-stubs.js).
// The pgrep stub must never report the spawning process's own PID as a stale
// watcher: attach's reap skips its own PID, so a configured literal that
// collides with it would be filtered as "self" and the kill-log assertions in
// the attach tests would see nothing killed. That exact collision flaked the
// `--rationguard` reap test on main once (#756: the attach process happened to
// be PID 4242, the stub's hardcoded stale watcher), so the stub now shifts
// every reported literal off the spawning process's PID and records what it
// emitted in pgrep-pids.log. These tests force the collision deterministically
// by seeding the stub with the spawning test process's own PID.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness } from './helpers/attach-stubs.js';

const scratch = mkdtempSync(join(tmpdir(), 'pluk-attach-stubs-'));
const { makeStubs } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test('the pgrep stub shifts a stale PID that collides with the spawning process PID', () => {
  // The stub runs as a child of this test process, so $PPID is process.pid and
  // a literal equal to it is exactly the collision the shift exists for.
  const stubs = makeStubs({ pgrepPids: `$PPID\n${process.pid}`, pgrepExpandsVars: true });
  const res = spawnSync(join(stubs.dir, 'pgrep'), ['-u', String(process.getuid()), '-f', 'pattern'], {
    encoding: 'utf-8',
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, `${process.pid}\n${process.pid + 1}\n`);
  assert.equal(stubs.log('pgrep-pids').trim(), String(process.pid + 1));
});

test('the pgrep stub reports literal PIDs unchanged when they do not collide', () => {
  const stubs = makeStubs({ pgrepPids: '11111\n22222' });
  const res = spawnSync(join(stubs.dir, 'pgrep'), ['-f', 'pattern'], { encoding: 'utf-8' });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '11111\n22222\n');
  assert.equal(stubs.log('pgrep-pids').trim(), '11111\n22222');
});

test('the pgrep stub exits 1 without reporting anything when no PIDs are configured', () => {
  const stubs = makeStubs({});
  const res = spawnSync(join(stubs.dir, 'pgrep'), ['-f', 'pattern'], { encoding: 'utf-8' });
  assert.equal(res.status, 1);
  assert.equal(res.stdout, '');
});

test('the kill stub applies the same shift to its configured failure PID', () => {
  // Both stubs run as children of the same process, so a killFailPid equal to
  // the spawner's PID shifts exactly like the pgrep literal it mirrors.
  const stubs = makeStubs({ killFailPid: String(process.pid) });
  const shifted = spawnSync(join(stubs.dir, 'kill'), [String(process.pid + 1)], { encoding: 'utf-8' });
  assert.equal(shifted.status, 1, 'the shifted PID must still be emulated as a failed kill');
  assert.match(shifted.stderr, /No such process/);
  const own = spawnSync(join(stubs.dir, 'kill'), [String(process.pid)], { encoding: 'utf-8' });
  assert.equal(own.status, 0, 'the colliding PID itself must not be emulated as failed');
});

test('the kill stub matches its configured PIDs verbatim when they do not collide', () => {
  const stubs = makeStubs({ killFailPid: '11111', killDenyPid: '22222' });
  const fail = spawnSync(join(stubs.dir, 'kill'), ['11111'], { encoding: 'utf-8' });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /No such process/);
  const deny = spawnSync(join(stubs.dir, 'kill'), ['22222'], { encoding: 'utf-8' });
  assert.equal(deny.status, 1);
  assert.match(deny.stderr, /Operation not permitted/);
  const other = spawnSync(join(stubs.dir, 'kill'), ['33333'], { encoding: 'utf-8' });
  assert.equal(other.status, 0, other.stderr);
});
