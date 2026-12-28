// #613: the cumulative send totals are a cross-process read-modify-write.
// These tests hold the lock to its guarantees (mutual exclusion, stale-claim
// recovery, bounded wait) and reproduce the losing interleaving itself: writer
// A reads the prior totals, writer B — a real second process — performs its
// own counted updates inside that window, then A writes. Without the lock the
// last rename wins and B's attempts and failures vanish from the snapshot.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithSendStats } from '../dist/send.js';
import { acquireStatsLock } from '../dist/stats-lock.js';

const WRITER = join(process.cwd(), 'test', 'fixtures', 'send-stats-writer.mjs');
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-send-stats-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const sendOnce = (runDir, failed, onPriorRead) => {
  try {
    runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], () => {
      if (failed) throw new Error('injected send failure');
    }, runDir, onPriorRead);
  } catch (err) {
    if (!failed) throw err;
  }
};

const snapshot = (runDir) => JSON.parse(readFileSync(join(runDir, 'stats', 'send.json'), 'utf8'));

test('the stats lock excludes a second claim until the holder releases it', t => {
  const dir = scratch(t);
  const first = acquireStatsLock('send', dir);
  assert.equal(first.held, true);
  // The injected wait releases the holder mid-retry: the claim must then
  // succeed on the next attempt, not treat the vanished lock as contention.
  let releasedFirst = false;
  const second = acquireStatsLock('send', dir, {
    retryDelayMs: 0,
    sleep: () => { if (!releasedFirst) { releasedFirst = true; first.release(); } },
  });
  assert.equal(second.held, true);
  assert.equal(existsSync(join(dir, 'stats', '.send-lock')), true);
  second.release();
  assert.deepEqual(readdirSync(join(dir, 'stats')), []);
});

test('a stale lock is stolen so a crashed holder cannot block later updates', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats', '.send-lock'), { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(dir, 'stats', '.send-lock'), old, old);
  const lock = acquireStatsLock('send', dir, { retryDelayMs: 1, staleMs: 10 });
  assert.equal(lock.held, true);
  lock.release();
  assert.deepEqual(readdirSync(join(dir, 'stats')), []);
});

// #779: a failed steal used to retry without ever reaching the deadline.
test('a stale lock that cannot be removed is given up after a bounded wait', t => {
  const dir = scratch(t);
  const lockPath = join(dir, 'stats', '.send-lock');
  mkdirSync(lockPath, { recursive: true });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  // Fail the removal itself: directory permissions would not stop a root runner.
  const originalRm = fs.rmSync;
  const restore = () => { fs.rmSync = originalRm; syncBuiltinESMExports(); };
  t.after(restore);
  let removals = 0;
  fs.rmSync = () => {
    removals++;
    throw Object.assign(new Error('read-only file system'), { code: 'EROFS' });
  };
  syncBuiltinESMExports();
  // If the deadline is never reached, let the steal succeed after 5s so a
  // regression fails the assertion below instead of hanging the suite.
  const hung = Date.now() + 5000;
  const lock = acquireStatsLock('send', dir, {
    timeoutMs: 50,
    staleMs: 10,
    sleep: () => { sleepSync(2); if (Date.now() > hung) restore(); },
  });
  restore();
  assert.equal(lock.held, false, 'the wait must be bounded by timeoutMs');
  assert.ok(removals > 0, 'the stale lock must have been tried');
  assert.equal(existsSync(lockPath), true);
});

test('a young lock is given up after a bounded wait instead of hanging the caller', t => {
  const dir = scratch(t);
  const holder = acquireStatsLock('send', dir);
  assert.equal(holder.held, true);
  const start = Date.now();
  const waiter = acquireStatsLock('send', dir, { retryDelayMs: 2, timeoutMs: 50, staleMs: 60_000 });
  assert.equal(waiter.held, false);
  assert.ok(Date.now() - start < 5000, 'the wait must be bounded by timeoutMs');
  waiter.release(); // no-op: nothing was claimed, the holder keeps its lock
  assert.equal(existsSync(join(dir, 'stats', '.send-lock')), true);
  holder.release();
  assert.deepEqual(readdirSync(join(dir, 'stats')), []);
});

test('an unusable run dir yields an unlocked handle instead of throwing', t => {
  const dir = scratch(t);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const lock = acquireStatsLock('send', blocked);
  assert.equal(lock.held, false);
  assert.doesNotThrow(() => lock.release());
});

test('a lock path that cannot be created or seen yields an unlocked handle', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'), { recursive: true });
  symlinkSync(join(dir, 'nowhere'), join(dir, 'stats', '.send-lock'));
  const lock = acquireStatsLock('send', dir);
  assert.equal(lock.held, false);
});

// #658: a give-up is a supported state (asserted above at the lock seam), so
// the totals update that then runs unserialized must be distinguishable from a
// locked one — a snapshot written without mutual exclusion reads identically
// to a correct one, silently restoring the #613 undercount.
test('a lock give-up is counted as lockGiveups and warned on stderr instead of passing silently', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'), { recursive: true });
  // A dangling symlink where the lock would be: the claim fails with nothing
  // to wait for, so acquisition gives up at once.
  symlinkSync(join(dir, 'nowhere'), join(dir, 'stats', '.send-lock'));
  const warnings = [];
  const originalError = console.error;
  console.error = (line) => { warnings.push(String(line)); };
  try {
    sendOnce(dir, true);
  } finally {
    console.error = originalError;
  }
  const snap = snapshot(dir);
  // The update still runs (the counters are advisory), but visibly marked.
  assert.equal(snap.sendAttemptsTotal, 1);
  assert.equal(snap.sendFailuresTotal, 1);
  assert.equal(snap.statsWriteFailures, 0, 'the snapshot write itself succeeded');
  assert.equal(snap.lockGiveups, 1, 'the unserialized update is counted');
  assert.ok(
    warnings.some(w => w.includes('could not acquire the stats lock')),
    `no stats-lock warning on stderr: ${warnings.join('\n')}`,
  );
  // The next locked update in the same process carries the count, like
  // statsWriteFailures does.
  rmSync(join(dir, 'stats', '.send-lock'));
  sendOnce(dir, false);
  const next = snapshot(dir);
  assert.equal(next.lockGiveups, 1);
  assert.equal(next.sendAttemptsTotal, 2);
  assert.equal(next.sendFailuresTotal, 1);
});

test('two interleaved writers lose no attempt and no failure', async t => {
  const dir = scratch(t);
  // Writer B: a real second process, booted and parked on the `go` file.
  const child = spawn(process.execPath, [WRITER, dir, '5', '3'], { stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  // Writer A reads the prior totals, then lets B run inside the window between
  // that read and A's own snapshot write — the exact interleaving that lost
  // counts when the read-modify-write was unsynchronized.
  sendOnce(dir, true, () => {
    const boot = Date.now() + 10_000;
    while (!existsSync(join(dir, 'b-ready'))) {
      if (Date.now() > boot) throw new Error('writer B never became ready');
      sleepSync(10);
    }
    writeFileSync(join(dir, 'go'), '');
    // Without the lock B finishes all of its updates inside this window; with
    // the lock B cannot, so bound the wait and let A complete its own update.
    const deadline = Date.now() + 300;
    while (Date.now() < deadline && !existsSync(join(dir, 'b-done'))) sleepSync(5);
  });
  const exited = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('writer B never exited')), 10_000);
    child.on('exit', () => { clearTimeout(timer); resolve(); });
  });
  await exited;
  const snap = snapshot(dir);
  assert.equal(snap.sendAttemptsTotal, 6, '1 attempt from A + 5 from B');
  assert.equal(snap.sendFailuresTotal, 4, '1 failure from A + 3 from B');
  assert.deepEqual(readdirSync(join(dir, 'stats')), ['send.json'], 'the lock is released, not left behind');
});

test('a missing prior snapshot is a clean start, not a reset', t => {
  const dir = scratch(t);
  sendOnce(dir, true);
  const snap = snapshot(dir);
  assert.equal(snap.sendAttemptsTotal, 1);
  assert.equal(snap.sendFailuresTotal, 1);
  assert.ok(!('sendTotalsReset' in snap));
});

test('an unreadable prior snapshot surfaces sendTotalsReset instead of silently zeroing history', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'), { recursive: true });
  // Reading through a symlink to a directory fails (EISDIR) even for root, and
  // the snapshot write replaces the symlink, so the marker stays observable.
  symlinkSync(dir, join(dir, 'stats', 'send.json'));
  sendOnce(dir, true);
  const snap = snapshot(dir);
  assert.equal(snap.sendTotalsReset, true);
  assert.equal(snap.sendAttemptsTotal, 1);
  assert.equal(snap.sendFailuresTotal, 1);
  // The next update reads the fresh snapshot and continues from it.
  sendOnce(dir, false);
  const next = snapshot(dir);
  assert.ok(!('sendTotalsReset' in next));
  assert.equal(next.sendAttemptsTotal, 2);
  assert.equal(next.sendFailuresTotal, 1);
});

test('an unparseable prior snapshot surfaces sendTotalsReset', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'), { recursive: true });
  writeFileSync(join(dir, 'stats', 'send.json'), 'not json');
  sendOnce(dir, false);
  assert.equal(snapshot(dir).sendTotalsReset, true);
});

test('a prior snapshot with invalid totals fields surfaces sendTotalsReset', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'), { recursive: true });
  writeFileSync(join(dir, 'stats', 'send.json'), JSON.stringify({ sendAttemptsTotal: 'many', sendFailuresTotal: -1 }));
  sendOnce(dir, false);
  assert.equal(snapshot(dir).sendTotalsReset, true);
});
