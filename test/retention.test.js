// Tests for src/retention.ts — pruning the event logs of ended sessions (#599).
// The alive-set and before-unlink seams keep these hermetic: no real tmux
// server is needed except for the default-seam test, which stubs `tmux` on
// PATH the same way test/cli-branches.test.js does for spawned CLIs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  lutimesSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logRetentionDays, pruneEndedSessionLogs } from '../dist/retention.js';

const DAY_MS = 86_400_000;

function makeRunDir() {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-ret-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function writeLog(dir, name, ageDays = 0) {
  const file = join(dir, 'logs', name);
  writeFileSync(file, '{"v":1}\n');
  if (ageDays > 0) {
    const old = new Date(Date.now() - ageDays * DAY_MS);
    utimesSync(file, old, old);
  }
  return file;
}

function writeStats(dir, name, ageDays = 0) {
  const statsDir = join(dir, 'stats');
  mkdirSync(statsDir, { recursive: true });
  const file = join(statsDir, name);
  writeFileSync(file, '{"pluk_stats":1}\n');
  if (ageDays > 0) {
    const old = new Date(Date.now() - ageDays * DAY_MS);
    utimesSync(file, old, old);
  }
  return file;
}

// --- PLUK_LOG_RETENTION_DAYS -----------------------------------------------------

test('logRetentionDays accepts a positive integer and treats anything else as off', () => {
  const original = process.env.PLUK_LOG_RETENTION_DAYS;
  try {
    const cases = [
      [undefined, undefined],
      ['', undefined],
      ['7', 7],
      ['1', 1],
      ['0', undefined],
      ['-3', undefined],
      ['2.5', undefined],
      ['soon', undefined],
    ];
    for (const [raw, expected] of cases) {
      if (raw === undefined) delete process.env.PLUK_LOG_RETENTION_DAYS;
      else process.env.PLUK_LOG_RETENTION_DAYS = raw;
      assert.equal(logRetentionDays(), expected, `PLUK_LOG_RETENTION_DAYS=${raw}`);
    }
  } finally {
    if (original === undefined) delete process.env.PLUK_LOG_RETENTION_DAYS;
    else process.env.PLUK_LOG_RETENTION_DAYS = original;
  }
});

// --- pruneEndedSessionLogs -------------------------------------------------------

test('pruneEndedSessionLogs returns an empty result when the logs dir does not exist', () => {
  assert.deepEqual(pruneEndedSessionLogs({ runDir: '/nonexistent/pluk-retention', olderThanDays: 7 }), {
    runDir: '/nonexistent/pluk-retention',
    olderThanDays: 7,
    dryRun: false,
    pruned: [],
    kept: 0,
    failures: [],
  });
});

test('pruneEndedSessionLogs removes the log of an ended session past the retention age', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'dead.jsonl', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result, {
      runDir: dir,
      olderThanDays: 7,
      dryRun: false,
      pruned: [log],
      kept: 0,
      failures: [],
    });
    assert.equal(existsSync(log), false, 'the stale log must be removed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a session still alive in tmux is never pruned, however old its log is', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'alive.jsonl', 365);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(['alive']) });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 1);
    assert.deepEqual(result.failures, []);
    assert.equal(existsSync(log), true, 'a live session log must never be touched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a log newer than the retention age is kept even for an ended session', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'recent.jsonl', 1);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 1);
    assert.equal(existsSync(log), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entries that are not .jsonl logs are ignored entirely', () => {
  const dir = makeRunDir();
  try {
    const txt = writeLog(dir, 'noise.txt', 100);
    const rotated = writeLog(dir, 'rotated.jsonl.1', 100);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0, 'non-log entries are not counted as kept logs');
    assert.equal(existsSync(txt), true);
    assert.equal(existsSync(rotated), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a symlink or directory over a log name is kept, never followed or unlinked', () => {
  const dir = makeRunDir();
  try {
    const target = join(dir, 'target.jsonl');
    writeFileSync(target, '{"v":1}\n');
    const old = new Date(Date.now() - 100 * DAY_MS);
    utimesSync(target, old, old);
    const link = join(dir, 'logs', 'link.jsonl');
    symlinkSync(target, link);
    // Age the link itself (utimesSync would follow it) so only the isFile guard keeps it.
    // lutimesSync timestamps the link without dereferencing it, unlike `touch -h -d`
    // which only understands GNU relative dates and exits 1 under BSD touch on macOS.
    lutimesSync(link, old, old);
    const asDir = join(dir, 'logs', 'dir.jsonl');
    mkdirSync(asDir);
    utimesSync(asDir, old, old);

    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 2);
    assert.equal(existsSync(link), true, 'the symlink itself must remain');
    assert.equal(existsSync(target), true, 'the symlink target must not be removed through the link');
    assert.equal(existsSync(asDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry run reports the logs a real run would remove and deletes nothing', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'dead.jsonl', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(), dryRun: true });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.pruned, [log]);
    assert.equal(existsSync(log), true, 'a dry run must not remove anything');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a log that vanishes before the unlink is not counted anywhere', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'raced.jsonl', 10);
    const result = pruneEndedSessionLogs({
      runDir: dir,
      olderThanDays: 7,
      aliveSessions: new Set(),
      // Another sweep (or the operator) removes it first: unlink then hits ENOENT.
      beforeUnlink: file => rmSync(file, { force: true }),
    });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0);
    assert.deepEqual(result.failures, []);
    assert.equal(existsSync(log), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a log that cannot be unlinked is reported as a failure, not a crash', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'stuck.jsonl', 10);
    const result = pruneEndedSessionLogs({
      runDir: dir,
      olderThanDays: 7,
      aliveSessions: new Set(),
      // unlink(2) on a directory fails (EISDIR on Linux, EPERM on darwin).
      beforeUnlink: file => {
        rmSync(file, { force: true });
        mkdirSync(file);
      },
    });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].file, log);
    assert.equal(typeof result.failures[0].code, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a mixed run dir is split into pruned and kept by the two guards', () => {
  const dir = makeRunDir();
  try {
    const pruned = writeLog(dir, 'old-dead.jsonl', 30);
    writeLog(dir, 'old-alive.jsonl', 30);
    writeLog(dir, 'new-dead.jsonl', 1);
    writeLog(dir, 'noise.txt', 30);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(['old-alive']) });
    assert.deepEqual(result.pruned, [pruned]);
    assert.equal(result.kept, 2);
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('without an alive set the sweep queries tmux for live sessions', () => {
  // Stub `tmux` on PATH (in-process, like the spawned-CLI stubs elsewhere):
  // list-sessions reports pluk-ret-alive, everything else is ended.
  const bin = mkdtempSync(join(tmpdir(), 'pluk-ret-bin-'));
  const stub = join(bin, 'tmux');
  writeFileSync(stub, '#!/bin/sh\necho pluk-ret-alive\n');
  chmodSync(stub, 0o755);
  const dir = makeRunDir();
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  try {
    const aliveLog = writeLog(dir, 'pluk-ret-alive.jsonl', 10);
    const deadLog = writeLog(dir, 'pluk-ret-dead.jsonl', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7 });
    assert.deepEqual(result.pruned, [deadLog]);
    assert.equal(result.kept, 1);
    assert.equal(existsSync(aliveLog), true);
  } finally {
    process.env.PATH = previousPath;
    rmSync(bin, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a wedged tmux server fails the sweep instead of reading as no live sessions', () => {
  // Stub `tmux` on PATH that never answers: execFileSync kills it at the
  // query bound and raises ETIMEDOUT, which the sweep rethrows as a
  // descriptive Error (#736). Before #735 that error was swallowed as "no
  // session is alive", so a live but idle session's log was deleted from
  // under its open pipe-pane. The bound is shrunk via the env override so the
  // timeout path is asserted without waiting out the 5 s default (#823).
  const bin = mkdtempSync(join(tmpdir(), 'pluk-ret-bin-'));
  const stub = join(bin, 'tmux');
  writeFileSync(stub, '#!/bin/sh\nsleep 30\n');
  chmodSync(stub, 0o755);
  const dir = makeRunDir();
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  const savedTimeout = process.env.PLUK_TMUX_QUERY_TIMEOUT_MS;
  process.env.PLUK_TMUX_QUERY_TIMEOUT_MS = '250';
  try {
    const log = writeLog(dir, 'wedged-live.jsonl', 10);
    assert.throws(
      () => pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7 }),
      /timed out, so live sessions are unknown; nothing was removed/,
      'the list-sessions timeout must propagate, not read as an empty fleet',
    );
    assert.equal(existsSync(log), true, 'a sweep that could not ask tmux must remove nothing');
  } finally {
    process.env.PATH = previousPath;
    if (savedTimeout === undefined) delete process.env.PLUK_TMUX_QUERY_TIMEOUT_MS;
    else process.env.PLUK_TMUX_QUERY_TIMEOUT_MS = savedTimeout;
    rmSync(bin, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a tmux that is merely absent still prunes as before', () => {
  // No `tmux` anywhere on PATH: the spawn fails ENOENT, which is "not
  // installed", not "wedged" — the sweep must run exactly as it does for a
  // down server (the state a cron or entrypoint run sees between fleets).
  const bin = mkdtempSync(join(tmpdir(), 'pluk-ret-bin-'));
  const dir = makeRunDir();
  const previousPath = process.env.PATH;
  process.env.PATH = bin;
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7 });
    assert.deepEqual(result.pruned, [log]);
    assert.equal(existsSync(log), false);
  } finally {
    process.env.PATH = previousPath;
    rmSync(bin, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- per-session stats snapshots (#647) -------------------------------------------

test('the per-session stats twins of an ended session past the retention age are removed beside its log', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const watchTwin = writeStats(dir, 'watch-gone.json', 10);
    const subTwin = writeStats(dir, 'subscribe-gone.json', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    // readdir order is filesystem-defined, so compare the swept set, not order.
    assert.deepEqual([...result.pruned].sort(), [log, watchTwin, subTwin].sort());
    assert.equal(result.kept, 0);
    assert.deepEqual(result.failures, []);
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(watchTwin), false);
    assert.equal(existsSync(subTwin), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a twin of a session still alive in tmux is never pruned, however old it is', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'watch-alive.json', 365);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(['alive']) });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 1);
    assert.equal(existsSync(twin), true, 'a live session twin must never be touched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a twin newer than the retention age is kept even for an ended session', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'subscribe-recent.json', 1);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 1);
    assert.equal(existsSync(twin), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared per-command snapshots and non-twin stats entries are never touched', () => {
  const dir = makeRunDir();
  try {
    const shared = [
      writeStats(dir, 'watch.json', 100),
      writeStats(dir, 'subscribe.json', 100),
      writeStats(dir, 'send.json', 100),
      writeStats(dir, 'classify.json', 100),
      // `watch-.json` names no session (a real session is never empty).
      writeStats(dir, 'watch-.json', 100),
      // Not a .json snapshot at all.
      writeStats(dir, 'noise.txt', 100),
    ];
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0, 'non-twin stats entries are not counted as kept');
    assert.deepEqual(result.failures, []);
    for (const file of shared) assert.equal(existsSync(file), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a hyphenated session name is parsed whole, not split on its own dashes', () => {
  const dir = makeRunDir();
  try {
    const deadTwin = writeStats(dir, 'watch-alpha-beta.json', 10);
    const liveTwin = writeStats(dir, 'subscribe-live-hyphen.json', 10);
    const result = pruneEndedSessionLogs({
      runDir: dir,
      olderThanDays: 7,
      aliveSessions: new Set(['live-hyphen']),
    });
    assert.deepEqual(result.pruned, [deadTwin]);
    assert.equal(result.kept, 1);
    assert.equal(existsSync(liveTwin), true, 'the twin of live-hyphen must parse as that session');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dry run reports the twins a real run would remove and deletes nothing', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'watch-gone.json', 10);
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(), dryRun: true });
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.pruned, [twin]);
    assert.equal(existsSync(twin), true, 'a dry run must not remove anything');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a symlink or directory over a twin name is kept, never followed or unlinked', () => {
  const dir = makeRunDir();
  try {
    const target = join(dir, 'target.json');
    writeFileSync(target, '{"pluk_stats":1}\n');
    const old = new Date(Date.now() - 100 * DAY_MS);
    utimesSync(target, old, old);
    const link = join(dir, 'stats', 'watch-link.json');
    mkdirSync(join(dir, 'stats'), { recursive: true });
    symlinkSync(target, link);
    // Age the link itself (utimesSync would follow it) so only the isFile guard keeps it.
    // lutimesSync timestamps the link without dereferencing it, unlike `touch -h -d`
    // which only understands GNU relative dates and exits 1 under BSD touch on macOS.
    lutimesSync(link, old, old);
    const asDir = join(dir, 'stats', 'subscribe-dir.json');
    mkdirSync(asDir);
    utimesSync(asDir, old, old);

    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 2);
    assert.equal(existsSync(link), true, 'the symlink itself must remain');
    assert.equal(existsSync(target), true, 'the symlink target must not be removed through the link');
    assert.equal(existsSync(asDir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a twin that cannot be unlinked is reported as a failure, not a crash', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'watch-stuck.json', 10);
    const result = pruneEndedSessionLogs({
      runDir: dir,
      olderThanDays: 7,
      aliveSessions: new Set(),
      beforeUnlink: file => {
        rmSync(file, { force: true });
        mkdirSync(file);
      },
    });
    assert.deepEqual(result.pruned, []);
    assert.equal(result.kept, 0);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].file, twin);
    assert.equal(typeof result.failures[0].code, 'string');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a logs or stats path that cannot be listed is a failure, not an empty sweep', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-ret-'));
  try {
    // A regular file where the directory belongs fails readdir for root too.
    writeFileSync(join(dir, 'logs'), '');
    writeFileSync(join(dir, 'stats'), '');
    const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
    assert.deepEqual(result.failures, [
      { file: join(dir, 'logs'), code: 'ENOTDIR' },
      { file: join(dir, 'stats'), code: 'ENOTDIR' },
    ]);
    assert.deepEqual(result.pruned, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- control sockets of killed hosts (#883) ---------------------------------------

/** A run dir under /tmp: a unix socket path must stay short (104 bytes on darwin). */
function makeSocketRunDir() {
  const dir = mkdtempSync('/tmp/pluk-ret-sock-');
  mkdirSync(join(dir, 'sessions'));
  return dir;
}

function age(file, ageDays) {
  const old = new Date(Date.now() - ageDays * DAY_MS);
  utimesSync(file, old, old);
}

/** Bind `sessions/<name>.sock` in a child, then SIGKILL it: the file an uncleanly killed host leaves. */
async function deadSocket(dir, name, ageDays = 0) {
  const path = join(dir, 'sessions', `${name}.sock`);
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  if (ageDays > 0) age(path, ageDays);
  return path;
}

/** A host in its own process that answers every request with `reply` (or never, when reply is null). */
async function liveSocket(t, dir, name, reply, ageDays = 0) {
  const path = join(dir, 'sessions', `${name}.sock`);
  const handler = reply === null ? 's => s.on(\'error\', () => {})' : `s => s.on('error', () => {}).once('data', () => s.end(${JSON.stringify(JSON.stringify(reply) + '\n')}))`;
  const host = spawn(process.execPath, ['-e', `require('net').createServer(${handler}).listen(${JSON.stringify(path)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => host.kill());
  await new Promise(resolve => host.stdout.once('data', resolve));
  if (ageDays > 0) age(path, ageDays);
  return path;
}

test('a dead control socket past the retention age is pruned; a live one is kept', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dead = await deadSocket(dir, 'killed', 10);
  const live = await liveSocket(t, dir, 'running', { ok: true, exited: false }, 10);
  const exited = await liveSocket(t, dir, 'exited', { ok: true, exited: true }, 10);
  const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
  assert.deepEqual(result.pruned, [dead]);
  assert.equal(result.kept, 2, 'a host that answers, even to say its session exited, keeps its socket');
  assert.deepEqual(result.failures, []);
  assert.equal(existsSync(dead), false);
  assert.equal(existsSync(live), true);
  assert.equal(existsSync(exited), true);
});

test('a dead control socket is pruned whatever the alive set says, and a new one is kept', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = await deadSocket(dir, 'same-name', 10);
  const fresh = await deadSocket(dir, 'fresh');
  // A tmux session of the same name says nothing about the socket's host.
  const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(['same-name']) });
  assert.deepEqual(result.pruned, [old]);
  assert.equal(result.kept, 1, 'a socket newer than the retention age is kept');
  assert.equal(existsSync(fresh), true);
});

test('a control socket whose host does not answer is kept, not guessed dead', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const saved = process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
  process.env.PLUK_CONTROL_CALL_TIMEOUT_MS = '200';
  t.after(() => {
    if (saved === undefined) delete process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
    else process.env.PLUK_CONTROL_CALL_TIMEOUT_MS = saved;
  });
  const wedged = await liveSocket(t, dir, 'wedged', null, 10);
  const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
  assert.deepEqual(result.pruned, []);
  assert.equal(result.kept, 1);
  assert.equal(existsSync(wedged), true);
});

test('non-socket and non-session entries in sessions/ are never touched', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plain = join(dir, 'sessions', 'plain.sock');
  writeFileSync(plain, '');
  age(plain, 10);
  const target = await deadSocket(dir, 'target', 10);
  const link = join(dir, 'sessions', 'link.sock');
  symlinkSync(target, link);
  const other = join(dir, 'sessions', 'notes.txt');
  writeFileSync(other, '');
  const unsafe = join(dir, 'sessions', '.sock');
  writeFileSync(unsafe, '');
  const result = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set(), dryRun: true });
  assert.deepEqual(result.pruned, [target], 'dry run reports the dead socket only');
  assert.equal(result.kept, 2, 'a regular file and a symlink over a socket name are kept');
  for (const file of [plain, target, link, other, unsafe]) assert.equal(existsSync(file), true);
});

test('a socket rebound by a new host between the probe and the unlink is kept', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = await deadSocket(dir, 'rebound', 10);
  const result = pruneEndedSessionLogs({
    runDir: dir,
    olderThanDays: 7,
    aliveSessions: new Set(),
    // A new host unlinks the stale file and binds its own: a new inode.
    beforeUnlink: file => {
      rmSync(file, { force: true });
      writeFileSync(file, '');
    },
  });
  assert.deepEqual(result.pruned, []);
  assert.equal(result.kept, 1);
  assert.equal(existsSync(path), true);
});

test('a dead socket that vanishes or cannot be removed is not a crash', async t => {
  const dir = makeSocketRunDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await deadSocket(dir, 'raced', 10);
  const raced = pruneEndedSessionLogs({
    runDir: dir, olderThanDays: 7, aliveSessions: new Set(), beforeUnlink: file => rmSync(file, { force: true }),
  });
  assert.deepEqual([raced.pruned, raced.kept, raced.failures], [[], 0, []]);

  const stuck = await deadSocket(dir, 'stuck', 10);
  const sessions = join(dir, 'sessions');
  const failed = pruneEndedSessionLogs({
    runDir: dir,
    olderThanDays: 7,
    aliveSessions: new Set(),
    // The directory itself is replaced by a file: the re-check fails ENOTDIR.
    beforeUnlink: () => {
      rmSync(sessions, { recursive: true, force: true });
      writeFileSync(sessions, '');
    },
  });
  assert.deepEqual(failed.pruned, []);
  assert.deepEqual(failed.failures, [{ file: stuck, code: 'ENOTDIR' }]);
  // And a sessions path that cannot be listed is a failure too.
  const unlisted = pruneEndedSessionLogs({ runDir: dir, olderThanDays: 7, aliveSessions: new Set() });
  assert.deepEqual(unlisted.failures, [{ file: sessions, code: 'ENOTDIR' }]);
});
