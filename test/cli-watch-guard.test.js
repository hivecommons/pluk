// Covers the cmdWatch rotation-skip guard and the run-tests.mjs main() entry
// path, which test/cli.test.js and test/run-tests-runner.test.js leave
// unexercised: a session name that fails validateSessionName must skip log
// rotation (never derive a log path from it) while classification keeps
// working — and must say so on stderr, because a watcher that silently never
// writes stats/watch.json reads as a dead one during triage — while the
// "stdin" placeholder (no session positional) skips quietly. The same
// explainability rule covers a run dir refused by the ownership/symlink
// guard (#640): writeLocalStats swallows the refusal, so the watcher must
// warn once at startup, while a generic (recoverable) write failure stays
// silent. Also pins the npm-test runner propagating the child suite's exit
// status and refusing an empty test directory. Same spawn harness style as
// test/cli.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const RUNNER = join(process.cwd(), 'scripts', 'run-tests.mjs');

// No watcher spawned below asserts the deferred idle verdict the EOF flush
// window exists to deliver, so shrink it from the 3 s default so children
// exit at stdin EOF in milliseconds instead of waiting the window out
// (#822). Set at module load, before any child spawns.
// test/cli-watch-eof-flush.test.js keeps the real window.
process.env.PLUK_STATE_FLUSH_MS = '50';

function run(argv0, args, opts = {}) {
  const res = spawnSync(process.execPath, [argv0, ...args], {
    encoding: 'utf-8',
    timeout: 30000,
    ...opts,
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

// --- watch: unsafe session name skips rotation, keeps classifying ------------------

test('watch with a traversal session name skips rotation but still emits events', () => {
  const runDir = mkdtempSync(join(tmpdir(), 'pluk-watch-guard-'));
  try {
    const { code, stdout } = run(
      CLI,
      ['watch', '../evil', '--cli=claude', '--include-raw', `--run-dir=${runDir}`],
      { input: 'esc to interrupt\n' },
    );
    // The guard must swallow the unsafe name instead of crashing watch.
    assert.equal(code, 0);
    const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
    assert.ok(events.every(ev => ev.session === '../evil'));
    // No log path may be derived from the unsafe name: neither inside the
    // run dir nor traversed out beside it.
    assert.deepEqual(readdirSync(runDir), [], 'no log path derived inside the run dir');
    assert.ok(
      !readdirSync(join(runDir, '..')).includes('evil.jsonl'),
      'no traversed log file beside the run dir',
    );
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// --- watch: unsafe session label warns while skipping rotation --------------------

test('watch with a space in the session name warns that rotation and stats publication are skipped (#625)', () => {
  const runDir = mkdtempSync(join(tmpdir(), 'pluk-watch-warn-'));
  try {
    // tmux allows session names containing spaces; pluk's safe-name check
    // does not, so this is the shape a hand-wired pipe-pane can really hit.
    const { code, stdout, stderr } = run(
      CLI,
      ['watch', 'has space', '--cli=claude', '--include-raw', `--run-dir=${runDir}`],
      { input: 'esc to interrupt\n' },
    );
    assert.equal(code, 0);
    // Classification keeps working on the unsafe label.
    const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
    assert.ok(events.every(ev => ev.session === 'has space'));
    // The skip must be explainable during triage: one warning names why
    // stats/watch.json and rotation are missing for this watcher.
    assert.match(stderr, /Warning: session label is not safe for a log path/);
    assert.match(stderr, /Unsafe session name "has space"/);
    assert.match(stderr, /Log rotation and stats\/watch\.json publication are skipped/);
    // And no log path may be derived from the unsafe name.
    assert.deepEqual(readdirSync(runDir), [], 'no log path derived inside the run dir');
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test('watch with no session positional stays silent about the skipped rotation', () => {
  const { code, stderr } = run(
    CLI,
    ['watch', '--cli=claude', '--include-raw'],
    { input: 'esc to interrupt\n' },
  );
  // The "stdin" placeholder writes to no log file, so the skip is intended:
  // it must not warn like an unsafe label does.
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /not safe for a log path/);
});

// --- watch: refused run dir warns while stats publication keeps failing ------------

// writeLocalStats swallows the guard's refusal (a foreign-owned, symlinked,
// or non-directory run dir), so without a startup warning the only symptoms
// are a missing stats/watch-<session>.json and a `pluk sessions` row that
// reads stale forever while events keep flowing (#640). The warning mirrors
// the unsafe-label one above; the watcher itself must stay alive.

test('watch with a non-directory run dir warns that the run dir was refused (#640)', () => {
  const base = mkdtempSync(join(tmpdir(), 'pluk-watch-refused-'));
  try {
    // A regular file where the run dir should be is one of the guard's
    // refusals (runbooks/run-dir-refused.md) and needs no second user.
    const runDir = join(base, 'pluk-run');
    writeFileSync(runDir, 'not a directory');
    const { code, stdout, stderr } = run(
      CLI,
      ['watch', 'sess', '--cli=claude', '--include-raw', `--run-dir=${runDir}`],
      { input: 'esc to interrupt\n' },
    );
    // The guard must not kill the watcher: classification keeps working.
    assert.equal(code, 0);
    const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
    assert.ok(events.every(ev => ev.session === 'sess'));
    // The refusal must be explainable during triage: one warning names the
    // guard's reason and the runbook.
    assert.match(stderr, /Warning: Refusing to use non-directory path/);
    assert.match(stderr, /run-dir-refused\.md/);
    // The refusal is durable: no stats snapshot can appear, and nothing else
    // may be derived inside the base dir either.
    assert.deepEqual(readdirSync(base), ['pluk-run'], 'no stats dir appeared beside the refused path');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('watch with a symlinked run dir warns that the run dir was refused (#640)', () => {
  const base = mkdtempSync(join(tmpdir(), 'pluk-watch-refused-link-'));
  try {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    const { code, stdout, stderr } = run(
      CLI,
      ['watch', 'sess', '--cli=claude', '--include-raw', `--run-dir=${link}`],
      { input: 'esc to interrupt\n' },
    );
    assert.equal(code, 0);
    const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
    assert.match(stderr, /Warning: Refusing to use symlinked directory/);
    assert.match(stderr, /run-dir-refused\.md/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('watch with a usable run dir does not warn about a refused run dir', () => {
  const runDir = mkdtempSync(join(tmpdir(), 'pluk-watch-armed-'));
  try {
    const { code, stderr } = run(
      CLI,
      ['watch', 'sess', '--cli=claude', '--include-raw', `--run-dir=${runDir}`],
      { input: 'esc to interrupt\n' },
    );
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /Refusing to use/);
    assert.doesNotMatch(stderr, /run-dir-refused\.md/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test('watch with an unreachable run dir path stays silent: that is not a guard refusal', (t) => {
  // A generic failure (EACCES reaching the dir) can recover on its own and
  // statsWriteFailures already counts it, so unlike a refusal it must not
  // warn. chmod is advisory for root, so the branch cannot be reached there.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod 000 does not make the parent dir unsearchable');
    return;
  }
  const base = mkdtempSync(join(tmpdir(), 'pluk-watch-eacces-'));
  const parent = join(base, 'noaccess');
  try {
    mkdirSync(parent);
    chmodSync(parent, 0o000);
    const { code, stderr } = run(
      CLI,
      ['watch', 'sess', '--cli=claude', '--include-raw', `--run-dir=${join(parent, 'run')}`],
      { input: 'esc to interrupt\n' },
    );
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /Refusing to use/);
  } finally {
    // Restore access first: rmSync cannot remove a 000 dir's contents (EACCES/ENOTEMPTY).
    chmodSync(parent, 0o700);
    rmSync(base, { recursive: true, force: true });
  }
});

// --- run-tests.mjs main(): empty dir refusal and exit-status propagation -----------

test('run-tests.mjs exits 1 with a message when the test dir has no test files', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-runner-empty-'));
  try {
    mkdirSync(join(cwd, 'test'));
    const { code, stderr } = run(RUNNER, [], { cwd });
    assert.equal(code, 1);
    assert.match(stderr, /no test\/\*\.test\.js files found/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('run-tests.mjs propagates the child suite exit status', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-runner-fail-'));
  try {
    mkdirSync(join(cwd, 'test'));
    writeFileSync(
      join(cwd, 'test', 'boom.test.js'),
      "const { test } = require('node:test');\n" +
        "const assert = require('node:assert');\n" +
        "test('always fails', () => { assert.fail('boom'); });\n",
    );
    // Strip the outer test-runner's NODE_TEST_* / NODE_OPTIONS context so the
    // nested `node --test` run behaves like a top-level `npm test`.
    const { code } = run(RUNNER, [], { cwd, env: { PATH: process.env.PATH } });
    assert.notEqual(code, 0, 'failing child suite must fail the runner');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// --- watch: invalid --capture interval is rejected -------------------------------

for (const bad of ['0', '-5', 'abc', '', '1.5']) {
  test(`watch --capture=${bad} exits 2 with a usage error`, () => {
    const { code, stderr } = run(CLI, ['watch', 'x', `--capture=${bad}`]);
    assert.equal(code, 2);
    assert.match(stderr, /--capture expects a positive integer/);
  });
}

test('watch --capture=2147483648 exits 2 with a usage error', () => {
  const { code, stderr } = run(CLI, ['watch', 'x', '--capture=2147483648']);
  assert.equal(code, 2);
  assert.match(stderr, /--capture must be at most 2147483647 milliseconds/);
  assert.doesNotMatch(stderr, /TimeoutOverflowWarning/);
});

// --- watch/subscribe: invalid --diagnostics value is rejected ---------------------

for (const cmd of ['watch', 'subscribe']) {
  for (const bad of ['abc', '0', '-5', '5min', 'false']) {
    test(`${cmd} --diagnostics=${bad} exits 2 with a usage error`, () => {
      const { code, stderr } = run(CLI, [cmd, 'x', `--diagnostics=${bad}`]);
      assert.equal(code, 2);
      assert.match(stderr, /--diagnostics expects a positive number of seconds/);
    });
  }

  test(`${cmd} --diagnostics above the setInterval limit exits 2 with a usage error`, () => {
    const { code, stderr } = run(CLI, [cmd, 'x', '--diagnostics=2147484']);
    assert.equal(code, 2);
    assert.match(stderr, /--diagnostics must be at most 2147483 seconds/);
    assert.doesNotMatch(stderr, /TimeoutOverflowWarning/);
  });
}

test('watch rejects a bad --diagnostics value before consuming stdin or logging', () => {
  const { code, stderr } = run(CLI, ['watch', 'x', '--cli=claude', '--diagnostics=0'], { input: 'hello\n' });
  assert.equal(code, 2);
  assert.doesNotMatch(stderr, /pluk_diagnostics/);
});

test('watch --pane without --capture warns that --pane is ignored', () => {
  const { code, stderr } = run(CLI, ['watch', 'x', '--pane=%1'], { input: '' });
  assert.equal(code, 0);
  assert.match(stderr, /Warning: --pane is ignored without --capture/);
});

test('--pane= (empty) is rejected instead of capturing an arbitrary pane (#435)', () => {
  const { code, stderr } = run(CLI, ['watch', 'x', '--capture', '--pane=']);
  assert.equal(code, 2);
  assert.match(stderr, /--pane requires a non-empty value/);
});

// --- --filter validation ---------------------------------------------------------

for (const cmd of ['watch', 'subscribe']) {
  for (const bad of ['rate-limit', 'rate_limit,', 'error,,state_change', 'RATE_LIMIT']) {
    test(`${cmd} --filter=${bad} exits 2 naming the unknown type`, () => {
      const { code, stderr } = run(CLI, [cmd, 'x', `--filter=${bad}`]);
      assert.equal(code, 2);
      assert.match(stderr, /unknown event type "[^"]*" \(valid: raw_output, state_change, /);
    });
  }
}

for (const cmd of ['watch', 'subscribe']) {
  test(`${cmd} --filter= (empty value) exits 2 asking for an event type`, () => {
    const { code, stderr } = run(CLI, [cmd, 'x', '--filter=']);
    assert.equal(code, 2);
    assert.match(stderr, /--filter requires a non-empty value/);
  });
}

test('watch --filter with valid types is not rejected as a usage error', () => {
  const { code, stderr } = run(CLI, ['watch', 'x', '--filter=rate_limit, error', '--capture=0']);
  assert.equal(code, 2);
  assert.doesNotMatch(stderr, /unknown event type/);
  assert.match(stderr, /--capture expects/);
});
