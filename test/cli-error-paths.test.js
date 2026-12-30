// Error-path and signal-handling tests for the pluk CLI (src/cli.ts and its
// command modules), plus the branches of
// sessions.ts / watch.ts they exercise end-to-end. Complements test/cli.test.js,
// which covers the happy paths: here we pin the version fallback, subscribe
// failure exits, SIGINT handlers, capture-mode polling, and the sessions
// command's degraded modes (tmux missing, unreadable log file).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

// No watcher spawned below asserts the deferred idle verdict the EOF flush
// window exists to deliver, so shrink it from the 3 s default so children
// exit at stdin EOF in milliseconds instead of waiting the window out
// (#822). Set at module load, before any child spawns.
// test/cli-watch-eof-flush.test.js keeps the real window.
process.env.PLUK_STATE_FLUSH_MS = '50';

let scratch; // per-run temp root
let stubBin; // dir holding fake tmux (capture-pane variant)

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-cli-err-'));
  stubBin = join(scratch, 'bin');
  mkdirSync(stubBin, { recursive: true });

  // Fake tmux: capture-pane prints a frame the claude patterns classify as
  // "working"; list-sessions prints nothing; everything else succeeds.
  writeFileSync(
    join(stubBin, 'tmux'),
    `#!/bin/sh
if [ "$1" = "capture-pane" ]; then
  printf 'esc to interrupt\\n'
fi
exit 0
`,
  );
  chmodSync(join(stubBin, 'tmux'), 0o755);
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function runCli(args, { argv1 = CLI, env = {}, input } = {}) {
  const res = spawnSync(process.execPath, [argv1, ...args], {
    encoding: 'utf-8',
    input,
    timeout: 15000,
    env: {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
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

function eventLine({ ts, type = 'raw_output', data = {} }) {
  return JSON.stringify({
    v: 1, ts, seq: 0, pid: 1, session: 's', pane: 'p', source: 't', type, data,
  });
}

/**
 * Spawn the CLI, wait until `predicate(stdout)` holds, then SIGINT it and
 * resolve with { code, signal, stdout }. Rejects if the predicate never holds.
 */
function spawnUntil(args, predicate, { timeoutMs = 10000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH}`,
        ...env,
      },
    });
    let out = '';
    let settledExit;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`condition not met within ${timeoutMs}ms; got: ${out}`));
    }, timeoutMs);
    child.stdout.on('data', d => {
      out += d;
      if (predicate(out) && !settledExit) {
        settledExit = true;
        child.kill('SIGINT');
      }
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (settledExit) {
        resolve({ code, signal, stdout: out });
      } else {
        reject(new Error(`exited early (code=${code}, signal=${signal}); got: ${out}`));
      }
    });
  });
}

// --- version fallback ----------------------------------------------------------

test('version falls back to "unknown" when package.json is missing', () => {
  // Copy dist/ somewhere with no adjacent package.json so packageVersion()
  // takes its catch branch instead of silently reporting a wrong version.
  const isolated = join(scratch, 'no-pkg');
  cpSync(join(process.cwd(), 'dist'), join(isolated, 'dist'), { recursive: true });
  const { code, stdout } = runCli(['version'], { argv1: join(isolated, 'dist', 'cli.js') });
  assert.equal(code, 0);
  assert.equal(stdout.trim(), '@hivecommons/pluk unknown');
});

// --- subscribe failure exits -----------------------------------------------------

test('subscribe rejects a path-traversal session name and exits 1', () => {
  const dir = makeRunDir();
  const { code, stderr } = runCli(['subscribe', '../evil', `--run-dir=${dir}`]);
  assert.equal(code, 1);
  assert.match(stderr, /Error:/);
  assert.match(stderr, /session name/i);
});

test('subscribe exits 1 when the log path exists but cannot be opened', () => {
  // A directory where the .jsonl file should be: stat() succeeds, so the
  // file-wait loop ends immediately, then open() fails (EISDIR) and the
  // start().catch handler must report it and exit non-zero.
  const dir = makeRunDir();
  mkdirSync(join(dir, 'logs', 'trap.jsonl'));
  const { code, stderr } = runCli(['subscribe', 'trap', `--run-dir=${dir}`]);
  assert.equal(code, 1);
  assert.match(stderr, /Error:/);
});

test('subscribe --verbose --filter replays matching events and logs progress', async () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'filt.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'raw_output', data: { line: 'noise' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'idle' } }),
    ].join('\n') + '\n',
  );
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'filt', `--run-dir=${dir}`, '--from-beginning',
      '--filter=state_change', '--verbose'],
    { env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } },
  );
  let out = '';
  let errOut = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { errOut += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }).finally(() => child.kill('SIGINT'));
  const lines = out.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(lines.every(ev => ev.type === 'state_change'), `raw_output leaked: ${out}`);
  assert.match(errOut, /\[pluk:sub\]/, 'verbose progress log expected on stderr');
});

test('subscribe exits 0 on SIGINT while tailing', async () => {
  // Pins cmdSubscribe's SIGINT handler (sub.stop() + exit 0): without it the
  // default disposition would kill the process with a non-zero signal death.
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'sig-sub.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n',
  );
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'sig-sub', `--run-dir=${dir}`, '--from-beginning'],
    { env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } },
  );
  let out = '';
  child.stdout.on('data', d => { out += d; });
  // Wait until the replayed event proves the tail loop is live (and the
  // SIGINT handler is installed) before delivering the signal.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGINT');
  const { code, signal } = await exit;
  assert.equal(signal, null, 'handler must catch SIGINT, not die from it');
  assert.equal(code, 0);
});

test('subscribe exits 0 on SIGTERM while tailing', async () => {
  // Pins cmdSubscribe's SIGTERM handler: `kill <pid>` is the standard stop
  // signal, and Node's default disposition would kill the process with a
  // signal death (status 143) without running the shutdown path.
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'term-sub.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n',
  );
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'term-sub', `--run-dir=${dir}`, '--from-beginning'],
    { env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } },
  );
  let out = '';
  child.stdout.on('data', d => { out += d; });
  // Wait until the replayed event proves the tail loop is live (and the
  // signal handlers are installed) before delivering the signal.
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const { code, signal } = await exit;
  assert.equal(signal, null, 'handler must catch SIGTERM, not die from it');
  assert.equal(code, 0);
});

// --- watch signal handling and capture mode --------------------------------------

test('watch (stream) exits 0 on SIGINT', async () => {
  const child = spawn(process.execPath, [CLI, 'watch', 'sig-stream', '--cli=claude'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  // cmdWatch installs its SIGINT handler synchronously after wiring the
  // stdin watcher, so the first classified event on stdout proves the
  // handler is live. Wait for it instead of a fixed sleep, which raced the
  // handler on a loaded host and let the default disposition kill the
  // child with SIGINT.
  child.stdin.write('esc to interrupt\n');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }).finally(() => child.kill('SIGINT'));
  const { code, signal } = await exit;
  assert.equal(signal, null, 'handler must catch SIGINT, not die from it');
  assert.equal(code, 0);
});

test('watch (stream) exits 0 on SIGTERM', async () => {
  // Same pin as the SIGINT test above, for the standard stop signal: without
  // a handler Node's default disposition kills the watcher with a signal
  // death and the final stats/diagnostics write never runs.
  const child = spawn(process.execPath, [CLI, 'watch', 'term-stream', '--cli=claude'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` },
  });
  let out = '';
  child.stdout.on('data', d => { out += d; });
  const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  // The first classified event on stdout proves the handlers are live (see
  // the SIGINT test for why a fixed sleep is not enough).
  child.stdin.write('esc to interrupt\n');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }).finally(() => child.kill('SIGTERM'));
  const { code, signal } = await exit;
  assert.equal(signal, null, 'handler must catch SIGTERM, not die from it');
  assert.equal(code, 0);
});

test('watch --capture=<ms> polls tmux frames, classifies them, and stops on SIGINT', async () => {
  const { code, signal, stdout } = await spawnUntil(
    ['watch', 'cap-sess', '--cli=claude', '--capture=50'],
    out => out.includes('"type":"state_change"'),
  );
  assert.equal(signal, null);
  assert.equal(code, 0);
  const ev = JSON.parse(stdout.trim().split('\n')[0]);
  assert.equal(ev.type, 'state_change');
  assert.equal(ev.session, 'cap-sess');
  assert.equal(ev.data.to, 'working', 'the "esc to interrupt" frame means working');
  assert.equal(ev.source, 'capture-pane');
});

test('watch --capture without a value uses the default poll interval', async () => {
  const { code, stdout } = await spawnUntil(
    ['watch', 'cap-default', '--cli=claude', '--capture'],
    out => out.includes('"type":"state_change"'),
  );
  assert.equal(code, 0);
  const ev = JSON.parse(stdout.trim().split('\n')[0]);
  assert.equal(ev.session, 'cap-default');
});

// A capture watcher whose tmux dependency is gone used to poll quietly
// forever with a live pid and a fresh stats/watch.json (#570). It must exit 1
// with an error on stderr once the failure run reaches the count bound (60
// polls — about 3 s at --capture=50), and its final snapshot must record the
// failures so the runbook's triage can see them.
test('watch --capture exits 1 after sustained capture failures', async () => {
  const failBin = mkdtempSync(join(scratch, 'failbin-'));
  writeFileSync(join(failBin, 'tmux'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(failBin, 'tmux'), 0o755);
  const dir = makeRunDir();
  const child = spawn(process.execPath, [CLI, 'watch', 'cap-dead', '--cli=claude', '--capture=50', `--run-dir=${dir}`], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${failBin}:${process.env.PATH}` },
  });
  let err = '';
  child.stderr.on('data', d => { err += d; });
  const exited = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  try {
    const { code, signal } = await exited;
    assert.equal(signal, null, `must not die from a signal; stderr: ${err}`);
    assert.equal(code, 1, `expected exit 1 after the capture failure run; stderr: ${err}`);
    assert.match(err, /capture-pane/, `the exit must say why; stderr: ${err}`);
    const snap = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
    assert.ok(snap.captureFailures >= 60, `final snapshot must record the failure run, got ${JSON.stringify(snap)}`);
  } finally {
    clearTimeout(timer);
    rmSync(failBin, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- sessions degraded modes -------------------------------------------------------

test('sessions reports tmuxAlive=false when tmux is not installed (PLUK_RUN_DIR)', () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'ghost.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'idle' } }),
    ].join('\n') + '\n',
  );
  const { code, stdout } = runCli(['sessions', '--json'], {
    env: { PATH: '/nonexistent-dir', PLUK_RUN_DIR: dir }, // no tmux anywhere
  });
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  const sessions = parsed.sessions;
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].session, 'ghost');
  assert.equal(sessions[0].tmuxAlive, false);
  // pgrep is not on PATH either: the watcher count is unknown, not 0.
  assert.equal(sessions[0].rationguardWatchers, null);
  // The failed tmux read is in the payload (#654), not only on stderr.
  assert.equal(typeof parsed.tmuxError, 'string');
  assert.ok(parsed.tmuxError.length > 0, `tmuxError carries the failure message: ${stdout}`);
});

test('sessions table shows ? in RATIONGUARD when pgrep cannot run', () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'ghost.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { cli: 'claude', to: 'idle' } }) + '\n',
  );
  const { code, stdout } = runCli(['sessions'], {
    env: { PATH: '/nonexistent-dir', PLUK_RUN_DIR: dir, NO_COLOR: '1' },
  });
  assert.equal(code, 0);
  const row = stdout.split('\n').find(l => l.startsWith('ghost'));
  assert.match(row, /\?$/);
});

test('sessions lists a log file it cannot read as "no events" instead of crashing', t => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod 000 still readable');
    return;
  }
  const dir = makeRunDir();
  const good = join(dir, 'logs', 'ok.jsonl');
  const bad = join(dir, 'logs', 'locked.jsonl');
  writeFileSync(good, eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }) + '\n');
  writeFileSync(bad, eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'goose' } }) + '\n');
  chmodSync(bad, 0o000);
  try {
    const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
    assert.equal(code, 0);
    const sessions = JSON.parse(stdout).sessions;
    // The unreadable log is still a monitored session: present-but-eventless
    // sorts after the readable one rather than being omitted (#588).
    assert.deepEqual(sessions.map(s => s.session), ['ok', 'locked']);
    assert.equal(sessions[1].state, 'no events');
    assert.equal(sessions[1].eventCount, 0);
  } finally {
    chmodSync(bad, 0o600); // let cleanup remove it
  }
});

test('watch with an unknown --cli warns once on stderr, exits 0 and still emits raw_output', () => {
  const r = spawnSync(process.execPath, [CLI, 'watch', 's', '--cli=nonesuch', '--include-raw'], {
    input: 'Error: 429 rate limit\n',
    encoding: 'utf-8',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stderr.match(/no pattern set for --cli=nonesuch/g)?.length, 1);
  assert.match(r.stdout, /raw_output/);
});

test('watch with a bundled --cli does not warn', () => {
  const r = spawnSync(process.execPath, [CLI, 'watch', 's', '--cli=omp'], { input: '╰─\n', encoding: 'utf-8' });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /no pattern set/);
});

test('patterns --cli=unknown warns on stderr and lists available CLIs', () => {
  const r = spawnSync(process.execPath, [CLI, 'patterns', '--cli=nonesuch'], { encoding: 'utf-8' });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /no pattern set for nonesuch; available CLIs: .*omp/);
  assert.match(r.stdout, /Patterns for nonesuch:/);
});

test('bare value-taking flags exit 2 with a --flag=<value> hint', () => {
  for (const [args, flag] of [
    [['send', 's', '--text', 'hello'], 'text'],
    [['attach', 's', '--run-dir', '/x'], 'run-dir'],
    [['subscribe', 's', '--filter', 'rate_limit'], 'filter'],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, new RegExp(`--${flag} requires a value: use --${flag}=<value>`));
  }
});

test('bare boolean switches are still accepted', () => {
  const r = spawnSync(process.execPath, [CLI, 'sessions', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` },
  });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stderr, /requires a value/);
});

test('unknown or misspelled --flags exit 2 with an unknown-flag error', () => {
  for (const [args, flag] of [
    [['watch', 's', '--captur=50'], 'captur'],
    [['send', 's', '--text=hi', '--entr'], 'entr'],
    [['watch', 's', '--'], ''],
    [['watch', 's', '--=x'], ''],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, new RegExp(`unknown flag --${flag}`));
  }
});

test('subscribe rejects a non-positive --stall-after', async () => {
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, 'subscribe', 's', '--stall-after=0'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--stall-after expects a positive number/);
});

test('subscribe rejects an invalid --exit-on-lag', async () => {
  const { spawnSync } = await import('node:child_process');
  for (const bad of ['-1', '1.5', 'abc']) {
    const r = spawnSync(process.execPath, [new URL('../dist/cli.js', import.meta.url).pathname, 'subscribe', 's', `--exit-on-lag=${bad}`], { encoding: 'utf8', timeout: 5000 });
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /--exit-on-lag expects a non-negative whole number of bytes/);
  }
});
