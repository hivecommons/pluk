// End-to-end tests for the retention CLI surface of #599: `pluk clean` and
// `pluk sessions --active`. Same harness style as test/cli-branches.test.js:
// spawn dist/cli.js with a stub `tmux` on PATH, one that knows no sessions
// and one that reports agent-live as running.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

let scratch;
let deadBin; // dir holding fake tmux that knows no sessions
let aliveBin; // dir holding fake tmux that reports agent-live
let hungBin; // dir holding fake tmux that never answers (wedged server)

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-clean-'));
  deadBin = join(scratch, 'bin-dead');
  aliveBin = join(scratch, 'bin-alive');
  hungBin = join(scratch, 'bin-hung');
  mkdirSync(deadBin, { recursive: true });
  mkdirSync(aliveBin, { recursive: true });
  mkdirSync(hungBin, { recursive: true });

  writeFileSync(join(deadBin, 'tmux'), '#!/bin/sh\n[ "$1" = "list-sessions" ] && exit 1\nexit 0\n');
  writeFileSync(join(aliveBin, 'tmux'), '#!/bin/sh\n[ "$1" = "list-sessions" ] && { echo agent-live; exit 0; }\nexit 0\n');
  // Longer than the query bound the wedged-server tests set through
  // PLUK_TMUX_QUERY_TIMEOUT_MS: execFileSync kills the stub and raises
  // ETIMEDOUT, the shape a wedged tmux server produces (#735).
  writeFileSync(join(hungBin, 'tmux'), '#!/bin/sh\nsleep 30\n');
  for (const f of [join(deadBin, 'tmux'), join(aliveBin, 'tmux'), join(hungBin, 'tmux')]) {
    chmodSync(f, 0o755);
  }
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function runCli(args, { bin = deadBin, env = {} } = {}) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf-8',
    timeout: 15000,
    env: {
      ...process.env,
      NO_COLOR: '1',
      // Neutralize a host-side retention age so the no-age paths test what
      // they claim (an empty value reads as unset).
      PLUK_LOG_RETENTION_DAYS: '',
      PATH: `${bin}:${process.env.PATH}`,
      ...env,
    },
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function makeRunDir() {
  const dir = mkdtempSync(join(scratch, 'run-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function writeLog(dir, name, ageDays = 0) {
  const file = join(dir, 'logs', name);
  writeFileSync(file, eventLine('2026-01-01T00:00:00.000Z') + '\n');
  if (ageDays > 0) {
    const old = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(file, old, old);
  }
  return file;
}

function eventLine(ts) {
  return JSON.stringify({
    v: 1, ts, seq: 0, pid: 1, session: 's', pane: 'p', source: 't', type: 'raw_output', data: {},
  });
}

// --- unanswered or absent tmux (#735) ---------------------------------------------

test('pluk clean removes nothing and exits 1 when tmux list-sessions times out', () => {
  const hungBin = mkdtempSync(join(scratch, 'bin-hung-'));
  writeFileSync(join(hungBin, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
  chmodSync(join(hungBin, 'tmux'), 0o755);
  const dir = makeRunDir();
  const log = writeLog(dir, 'agent-idle.jsonl', 30);

  // The stub outlives the bound either way; shrinking it via the env override
  // keeps the timeout path asserted without waiting out the 5 s default (#823).
  const { code, stdout, stderr } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`], {
    bin: hungBin,
    env: { PLUK_TMUX_QUERY_TIMEOUT_MS: '250' },
  });

  assert.equal(code, 1);
  assert.match(stderr, /tmux list-sessions timed out, so live sessions are unknown; nothing was removed/);
  assert.equal(stdout, '');
  assert.equal(existsSync(log), true, 'an unanswered liveness query must not delete anything');
});

test('pluk clean still prunes when tmux is not installed', () => {
  const emptyBin = mkdtempSync(join(scratch, 'bin-none-'));
  const dir = makeRunDir();
  const log = writeLog(dir, 'agent-gone.jsonl', 30);

  const { code } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`], { env: { PATH: emptyBin } });

  assert.equal(code, 0);
  assert.equal(existsSync(log), false);
});

// --- flag validation --------------------------------------------------------------

test('pluk clean without an age exits 2 and names both ways to give one', () => {
  const { code, stderr } = runCli(['clean']);
  assert.equal(code, 2);
  assert.match(stderr, /pluk clean needs a retention age: pass --older-than=<days> or set PLUK_LOG_RETENTION_DAYS/);
});

test('pluk clean rejects non-positive, fractional and non-numeric --older-than', () => {
  for (const value of ['0', '-1', '2.5', 'soon']) {
    const { code, stderr } = runCli(['clean', `--older-than=${value}`]);
    assert.equal(code, 2, `--older-than=${value}`);
    assert.match(stderr, /--older-than expects a positive integer number of days/);
  }
});

test('pluk clean rejects a bare or empty --older-than', () => {
  for (const args of [['clean', '--older-than'], ['clean', '--older-than=']]) {
    const { code, stderr } = runCli(args);
    assert.equal(code, 2, args.join(' '));
    assert.match(stderr, /--older-than requires a/);
  }
});

// --- pruning ----------------------------------------------------------------------

test('pluk clean removes ended sessions logs past the age and exits 0', () => {
  const dir = makeRunDir();
  try {
    const old1 = writeLog(dir, 'gone1.jsonl', 10);
    const old2 = writeLog(dir, 'gone2.jsonl', 30);
    const fresh = writeLog(dir, 'recent.jsonl', 1);

    const { code, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /pruned 2, kept 1/);
    assert.equal(existsSync(old1), false);
    assert.equal(existsSync(old2), false);
    assert.equal(existsSync(fresh), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean never removes the log of a session still alive in tmux', () => {
  const dir = makeRunDir();
  try {
    const live = writeLog(dir, 'agent-live.jsonl', 365);
    const dead = writeLog(dir, 'agent-gone.jsonl', 10);

    const { code, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`], { bin: aliveBin });
    assert.equal(code, 0, stdout);
    assert.match(stdout, /pruned 1, kept 1/);
    assert.equal(existsSync(live), true, 'a live session log must never be pruned');
    assert.equal(existsSync(dead), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean --dry-run reports what would go and removes nothing', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const { code, stdout } = runCli(['clean', '--older-than=7', '--dry-run', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /would prune 1, kept 0/);
    assert.equal(existsSync(log), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean --json reports the sweep result', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const { code, stdout } = runCli(['clean', '--older-than=7', '--json', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    const result = JSON.parse(stdout);
    assert.equal(result.runDir, dir);
    assert.equal(result.olderThanDays, 7);
    assert.equal(result.dryRun, false);
    assert.deepEqual(result.pruned, [log]);
    assert.equal(result.kept, 0);
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean takes its age from PLUK_LOG_RETENTION_DAYS when the flag is absent', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const ok = runCli(['clean', `--run-dir=${dir}`], { env: { PLUK_LOG_RETENTION_DAYS: '7' } });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, /pruned 1/);
    assert.equal(existsSync(log), false);

    // An invalid value is "off", so clean demands an explicit age again.
    const bad = runCli(['clean', `--run-dir=${dir}`], { env: { PLUK_LOG_RETENTION_DAYS: 'soon' } });
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /needs a retention age/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean on a run dir without a logs dir is a successful no-op', () => {
  const dir = mkdtempSync(join(scratch, 'empty-'));
  try {
    const { code, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /pruned 0, kept 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean exits 1 and warns when a selected log cannot be removed', t => {
  // chmod is advisory for root, which can unlink from a read-only directory.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: unlink cannot be made to fail via directory mode');
    return;
  }
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'stuck.jsonl', 10);
    const logs = join(dir, 'logs');
    chmodSync(logs, 0o500); // readable and searchable, but not writable
    const { code, stderr, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`]);
    chmodSync(logs, 0o700);
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, new RegExp(`could not remove or list ${escapeRegExp(log)}`));
    assert.equal(existsSync(log), true);
  } finally {
    chmodSync(join(dir, 'logs'), 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean on a wedged tmux server removes nothing and exits 1 with a message', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'agent-live.jsonl', 365);
    const twin = writeStats(dir, 'watch-agent-live.json', 365);
    const { code, stdout, stderr } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`], {
      bin: hungBin,
      env: { PLUK_TMUX_QUERY_TIMEOUT_MS: '250' },
    });
    assert.equal(code, 1, stdout + stderr);
    assert.match(stderr, /could not determine live sessions: tmux list-sessions timed out/);
    assert.equal(existsSync(log), true, 'a live session log must never be pruned on a failed liveness read');
    assert.equal(existsSync(twin), true, 'a live session twin must never be pruned on a failed liveness read');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- per-session stats snapshots (#647) -------------------------------------------

function writeStats(dir, name, ageDays = 0) {
  const statsDir = join(dir, 'stats');
  mkdirSync(statsDir, { recursive: true });
  const file = join(statsDir, name);
  writeFileSync(file, '{"pluk_stats":1}\n');
  if (ageDays > 0) {
    const old = new Date(Date.now() - ageDays * 86_400_000);
    utimesSync(file, old, old);
  }
  return file;
}

test('pluk clean removes ended sessions per-session stats snapshots beside their logs', () => {
  const dir = makeRunDir();
  try {
    const log = writeLog(dir, 'gone.jsonl', 10);
    const watchTwin = writeStats(dir, 'watch-gone.json', 10);
    const subTwin = writeStats(dir, 'subscribe-gone.json', 10);
    const shared = writeStats(dir, 'watch.json', 10);

    const { code, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /pruned 3, kept 0/);
    assert.equal(existsSync(log), false);
    assert.equal(existsSync(watchTwin), false);
    assert.equal(existsSync(subTwin), false);
    assert.equal(existsSync(shared), true, 'the shared per-command snapshot is never removed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean never removes the stats twin of a session still alive in tmux', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'watch-agent-live.json', 365);
    const { code, stdout } = runCli(['clean', '--older-than=7', `--run-dir=${dir}`], { bin: aliveBin });
    assert.equal(code, 0, stdout);
    assert.match(stdout, /pruned 0, kept 1/);
    assert.equal(existsSync(twin), true, 'a live session twin must never be pruned');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk clean --json reports the swept stats twins in pruned', () => {
  const dir = makeRunDir();
  try {
    const twin = writeStats(dir, 'subscribe-gone.json', 10);
    const { code, stdout } = runCli(['clean', '--older-than=7', '--json', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    const result = JSON.parse(stdout);
    assert.deepEqual(result.pruned, [twin]);
    assert.equal(result.kept, 0);
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- sessions --active ------------------------------------------------------------

test('pluk sessions --active lists only sessions still alive in tmux', () => {
  const dir = makeRunDir();
  try {
    writeLog(dir, 'agent-live.jsonl');
    writeLog(dir, 'agent-gone.jsonl');

    const active = runCli(['sessions', '--active', '--json', `--run-dir=${dir}`], { bin: aliveBin });
    assert.equal(active.code, 0, active.stderr);
    assert.deepEqual(JSON.parse(active.stdout).sessions.map(s => s.session), ['agent-live']);

    // Without --active the listing (and its semantics) is unchanged.
    const all = runCli(['sessions', '--json', `--run-dir=${dir}`], { bin: aliveBin });
    assert.deepEqual(JSON.parse(all.stdout).sessions.map(s => s.session).sort(), ['agent-gone', 'agent-live']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pluk sessions --active with no live tmux sessions lists nothing', () => {
  const dir = makeRunDir();
  try {
    writeLog(dir, 'agent-gone.jsonl');
    const { code, stdout } = runCli(['sessions', '--active', `--run-dir=${dir}`]);
    assert.equal(code, 0, stdout);
    assert.match(stdout, /No active pluk sessions found\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- helpers ----------------------------------------------------------------------

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
