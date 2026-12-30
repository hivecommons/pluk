// Where the tmux and control-socket paths meet, and what pluk says when a
// session host misbehaves.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { controlBackend, controlCall, controlCapture, controlClearStaleSocket, controlHasSession, controlNewSession, controlSessions, controlSessionsNotEnded } from '../dist/control.js';
import { discoverSessions, discoverSessionsWithStatus, watch } from '../dist/index.js';
import { Subscriber } from '../dist/subscriber.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
let scratch;
const hosts = [];

before(() => { scratch = mkdtempSync('/tmp/pluk-edge-'); });
after(() => {
  hosts.forEach(host => host.kill());
  rmSync(scratch, { recursive: true, force: true });
});

function runDir() {
  const dir = mkdtempSync(join(scratch, 'r'));
  mkdirSync(join(dir, 'sessions'));
  mkdirSync(join(dir, 'logs'));
  return dir;
}

/** A host in its own process (the sync helpers block this one) that gives every request the same answer. */
async function cannedHost(dir, name, reply) {
  const path = join(dir, 'sessions', `${name}.sock`);
  const script = `require('net').createServer(s => s.on('error', () => {}).once('data', () => s.end(${JSON.stringify(reply)}))).listen(${JSON.stringify(path)}, () => console.log('up'))`;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  hosts.push(child);
  await new Promise(resolve => child.stdout.once('data', resolve));
}

/**
 * A stub-bin dir whose `tmux` runs `body`. It also shadows `pgrep` (no
 * watchers) and `kill` (records, signals nothing): `attach --rationguard` reaps
 * stale watchers with `pgrep -u <uid> -f <pattern>` then `kill <pid>`, and under
 * a Stryker mutant that empties or widens the pattern the real pair kills every
 * process of the test's user -- on CI that is the runner agent itself, which
 * cancels the shard before it can write a report (#764). A test that needs a
 * process table overwrites these stubs in the same dir.
 */
function stubTmux(body) {
  const bin = mkdtempSync(join(scratch, 'b'));
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> '${bin}/log'\n${body}\n`);
  writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit 1\n');
  writeFileSync(join(bin, 'kill'), `#!/bin/sh\necho "$1" >> '${bin}/killed'\n`);
  for (const name of ['tmux', 'pgrep', 'kill']) chmodSync(join(bin, name), 0o755);
  return { bin, log: () => readFileSync(join(bin, 'log'), 'utf-8') };
}

function pluk(args, bin, extra = {}) {
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...extra };
  delete env.TMUX;
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', env, timeout: 20_000 });
}

test('open attaches to a tmux session and passes on its exit status', () => {
  const dir = runDir();
  const ok = stubTmux('exit 0');
  assert.equal(pluk(['open', 'mine', `--run-dir=${dir}`], ok.bin).status, 0);
  assert.match(ok.log(), /attach.* =mine/);
  assert.equal(pluk(['open', 'mine', `--run-dir=${dir}`], stubTmux('exit 3').bin).status, 3);
  const none = pluk(['open', 'mine', `--run-dir=${dir}`], '/nonexistent', { PATH: '/nonexistent' });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /tmux/);
});

test('attach --backend=libghostty leaves an existing tmux session on tmux', () => {
  const tmux = stubTmux('exit 0'); // has-session succeeds
  const r = pluk(['attach', 'old', '--backend=libghostty', '--no-open', `--run-dir=${runDir()}`], tmux.bin);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /--backend=libghostty was set but session already exists on tmux; it stays there/);
  assert.match(r.stderr, /Attaching to existing tmux session: old/);
  assert.doesNotMatch(tmux.log(), /new-session/);
});

test('attach to a host whose pipe cannot be confirmed warns', async () => {
  const dir = runDir();
  await cannedHost(dir, 'mute', '{"ok":true,"exited":false}\n');
  const { bin } = stubTmux('exit 1');
  writeFileSync(join(bin, 'pluk'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(bin, 'pluk'), 0o755);
  writeFileSync(join(bin, 'rationguard'), '#!/bin/sh\necho "rg run dir: $PLUK_RUN_DIR"\n');
  chmodSync(join(bin, 'rationguard'), 0o755);
  // macOS would open a real terminal window.
  writeFileSync(join(bin, 'osascript'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(bin, 'osascript'), 0o755);
  // With rationguard and no window to open, attach prints how to connect.
  // The host never confirms its pipe, so the test would wait out the 3 s
  // capture-verify window; PLUK_VERIFY_TIMEOUT_MS shrinks it instead (#823),
  // the default value being pinned by test/timeout-env-overrides.test.js.
  const r = pluk(['attach', 'mute', '--rationguard', `--run-dir=${dir}`], bin, { TERM_PROGRAM: '', PLUK_VERIFY_TIMEOUT_MS: '250' });
  assert.match(r.stderr, /capture for mute was not confirmed/);
  assert.match(r.stderr, new RegExp(`To interact with the agent: pluk open mute '--run-dir=${dir}'`));
  assert.match(r.stdout, new RegExp(`rg run dir: ${dir}`), 'rebuttals must find the session by run dir');
});

// Session names are unique per run dir on a control socket but per server on tmux (#750).
test('same-named sessions in two run dirs keep and count their own rationguard watcher', async () => {
  const [a, b] = [runDir(), runDir()];
  for (const dir of [a, b]) {
    await cannedHost(dir, 'agent', '{"ok":true,"exited":false,"backend":"libghostty","piped":true}\n');
    writeFileSync(join(dir, 'logs', 'agent.jsonl'), '');
  }
  const { bin } = stubTmux('exit 1');
  const onTmux = stubTmux('[ "$1" = list-sessions ] && echo agent; exit 0').bin;
  const stub = (dir, name, body) => {
    writeFileSync(join(dir, name), body);
    chmodSync(join(dir, name), 0o755);
  };
  // pgrep over a fixed process table, so the test needs no real watchers.
  const processes = watchers => {
    const table = watchers.map(([pid, dir, name = 'rationguard']) => [pid, `node /opt/${name} watch agent --run-dir=${dir} --cli=claude`]);
    for (const dir of [bin, onTmux]) {
      stub(dir, 'pgrep', `#!${process.execPath}
const hits = ${JSON.stringify(table)}.filter(([, args]) => new RegExp(process.argv.at(-1)).test(args));
hits.forEach(([pid]) => console.log(pid));
process.exit(hits.length ? 0 : 1);
`);
    }
  };
  for (const dir of [bin, onTmux]) {
    stub(dir, 'pluk', '#!/bin/sh\nexit 0\n');
    stub(dir, 'rationguard', '#!/bin/sh\nexit 0\n');
    stub(dir, 'kill', `#!/bin/sh\necho "$1" >> '${dir}/killed'\n`);
  }
  const extra = { PLUK_RATIONGUARD_BIN: '' };
  const attach = (dir, path) => pluk(['attach', 'agent', '--rationguard', '--no-open', `--run-dir=${dir}`], path, extra);
  const count = (args, env = {}) => JSON.parse(pluk(['sessions', '--json', ...args], bin, { ...extra, ...env }).stdout).sessions[0].rationguardWatchers;

  processes([['101', a], ['202', b]]);
  assert.equal(attach(b, bin).status, 0);
  assert.equal(readFileSync(join(bin, 'killed'), 'utf-8'), '202\n', 'only the watcher of the same run dir is stale');
  assert.equal(count([`--run-dir=${a}`]), 1);

  processes([['202', b]]);
  assert.equal(count([`--run-dir=${a}`]), 0, 'the loss must show');
  assert.equal(count([], { PLUK_RUN_DIR: a }), 0, 'also when the run dir comes from the environment');
  assert.equal(count([`--run-dir=${b}`]), 1);
  processes([['303', b, 'custom-guard']]);
  assert.equal(count([`--run-dir=${a}`]), 0, 'a custom watcher elsewhere says nothing about this run dir');
  assert.equal(count([`--run-dir=${b}`]), null);

  // On tmux it is one session, so a re-attach under a new run dir replaces the old watcher.
  processes([['101', a]]);
  assert.equal(attach(runDir(), onTmux).status, 0);
  assert.equal(readFileSync(join(onTmux, 'killed'), 'utf-8'), '101\n');
});

test('sessions mixes hosts and warns only about the ones on tmux', async () => {
  const dir = runDir();
  await cannedHost(dir, 'here', '{"ok":true,"exited":false,"backend":"libghostty","piped":false}\n');
  await cannedHost(dir, 'ended', '{"ok":true,"exited":true}\n');
  for (const name of ['here', 'ended', 'onmux']) writeFileSync(join(dir, 'logs', `${name}.jsonl`), '');
  const rows = r => Object.fromEntries(JSON.parse(r.stdout).sessions.map(s => [s.session, [s.backend, s.monitoring]]));
  const up = pluk(['sessions', '--json', `--run-dir=${dir}`], stubTmux('[ "$1" = list-sessions ] && echo onmux; exit 0').bin);
  assert.deepEqual(rows(up), { here: ['libghostty', 'no-pipe'], ended: [undefined, 'dead'], onmux: ['tmux', 'no-pipe'] });
  const down = pluk(['sessions', `--run-dir=${dir}`], stubTmux('exit 1').bin);
  assert.match(down.stderr, /every session on tmux shows as not alive/);
});

test('clean and sessions --active know sessions behind a control socket', async () => {
  const dir = runDir();
  await cannedHost(dir, 'here', '{"ok":true,"exited":false,"backend":"libghostty"}\n');
  await cannedHost(dir, 'ended', '{"ok":true,"exited":true}\n');
  await cannedHost(dir, 'garbled', 'not json\n');
  const old = new Date(Date.now() - 30 * 86_400_000);
  for (const name of ['here', 'ended', 'garbled', 'gone']) {
    const log = join(dir, 'logs', `${name}.jsonl`);
    writeFileSync(log, '');
    utimesSync(log, old, old);
  }
  const { bin } = stubTmux('exit 1');
  const active = pluk(['sessions', '--active', '--json', `--run-dir=${dir}`], bin);
  assert.deepEqual(JSON.parse(active.stdout).sessions.map(s => s.session), ['here']);
  pluk(['clean', '--older-than=7', `--run-dir=${dir}`], bin);
  // A host that is there but gives no usable answer may still be running.
  assert.deepEqual(readdirSync(join(dir, 'logs')).sort(), ['garbled.jsonl', 'here.jsonl']);
  assert.deepEqual([...controlSessionsNotEnded(['here', 'ended', 'none'], dir)], ['here']);
});

test('when hosts cannot be asked at all, sessions falls back to tmux and clean keeps their logs', async () => {
  const dir = runDir();
  await cannedHost(dir, 'here', '{"ok":true,"exited":false}\n');
  writeFileSync(join(dir, 'logs', 'here.jsonl'), '');
  const execPath = process.execPath;
  process.execPath = '/nonexistent/node';
  try {
    assert.deepEqual([...controlSessionsNotEnded(['here', 'none'], dir)], ['here']);
    assert.deepEqual(discoverSessions(dir).map(s => [s.session, s.tmuxAlive]), [['here', false]]);
    assert.match(discoverSessionsWithStatus(dir).controlError, /could not ask any host/);
  } finally {
    process.execPath = execPath;
  }
});

test('sessions says so when a host does not answer, instead of only showing it dead', async () => {
  const dir = runDir();
  // Accepts the connection and never replies, like a wedged host.
  const path = join(dir, 'sessions', 'wedged.sock');
  const child = spawn(process.execPath, ['-e', `require('net').createServer(s => s.on('error', () => {})).listen(${JSON.stringify(path)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  hosts.push(child);
  await new Promise(resolve => child.stdout.once('data', resolve));
  writeFileSync(join(dir, 'logs', 'wedged.jsonl'), '');
  const { bin } = stubTmux('exit 0');

  // The wedged host runs into the client's own per-request idle bound, so
  // PLUK_CONTROL_CALL_TIMEOUT_MS shrinks it instead of waiting out the 4 s
  // production default, whose value test/timeout-env-overrides.test.js pins
  // (#823); it stays under the child-process bound control.ts enforces.
  const json = pluk(['sessions', '--json', `--run-dir=${dir}`], bin, { PLUK_CONTROL_CALL_TIMEOUT_MS: '250' });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).controlError, 'no answer in time from: wedged');
  assert.match(json.stderr, /control-socket hosts unreachable \(no answer in time from: wedged\)/);
});

test('controlBackend reports undefined when the session cannot be asked', async () => {
  const dir = runDir();
  await cannedHost(dir, 'garbled', 'not json\n');
  assert.equal(controlBackend('here', dir), undefined, 'no socket at all');
  assert.equal(controlBackend('garbled', dir), undefined, 'a host that gives no usable answer');
  const dir2 = runDir();
  await cannedHost(dir2, 'named', '{"ok":true,"exited":false,"backend":"libghostty"}\n');
  assert.equal(controlBackend('named', dir2), 'libghostty');
});

test('host errors are passed on, with a fallback when there is no text', async () => {
  const dir = runDir();
  await cannedHost(dir, 'refuses', '{"ok":false,"error":"session exited"}\n');
  await cannedHost(dir, 'vague', '{"ok":false}\n');
  await cannedHost(dir, 'garbled', 'not json\n');
  assert.throws(() => controlCall('refuses', { op: 'info' }, dir), /session exited/);
  assert.throws(() => controlCall('vague', { op: 'info' }, dir), /session control failed/);
  assert.throws(() => controlCall('garbled', { op: 'info' }, dir), /without a reply/);
  assert.equal(controlHasSession('refuses', dir), false);
  assert.equal(controlSessions(['refuses', 'garbled', 'none'], dir).live.size, 0);
  assert.equal(controlSessions([], dir).live.size, 0);
});

test('a session host that cannot be run at all is reported', () => {
  const bin = join(scratch, 'not-executable');
  writeFileSync(bin, '');
  const saved = process.env.PLUK_CRUX_SESSION_BIN;
  process.env.PLUK_CRUX_SESSION_BIN = bin;
  try {
    assert.throws(() => controlNewSession('x', scratch, scratch, 'libghostty'), /could not start a libghostty session: .*EACCES/);
  } finally {
    if (saved === undefined) delete process.env.PLUK_CRUX_SESSION_BIN;
    else process.env.PLUK_CRUX_SESSION_BIN = saved;
  }
});

test('capture reads the screen, and an ended or failing session counts as a failed poll', async t => {
  const dir = runDir();
  let reply = { ok: true, text: 'hello frame' };
  const server = createServer(s => s.on('error', () => {}).once('data', () => s.end(`${JSON.stringify(reply)}\n`)));
  await new Promise(resolve => server.listen(join(dir, 'sessions', 'cap.sock'), resolve));
  t.after(() => server.close());
  assert.equal(await controlCapture('cap', dir), 'hello frame');
  reply = { ok: true };
  assert.equal(await controlCapture('cap', dir), '');
  reply = { ok: false, error: 'boom' };
  await assert.rejects(controlCapture('cap', dir), /boom/);
  reply = { ok: true, exited: true };
  await assert.rejects(controlCapture('cap', dir), /session exited/);
  // The watcher gives up after the bound, as it does when a pane is gone.
  let handle;
  await new Promise(resolve => {
    handle = watch({ session: 'cap', cli: 'claude', mode: 'capture', runDir: dir, captureIntervalMs: 5, captureFailureExitCount: 3, onCaptureFailureExit: resolve });
  });
  assert.equal(handle.stats().captureFailures, 3);
  handle.stop();
});

test('watch --capture falls back to tmux when a dead socket shadows the session', async () => {
  const dir = runDir();
  // A socket file nothing will ever answer again: bind it, then kill the
  // holder without cleanup, exactly as an uncleanly killed host leaves it.
  const path = join(dir, 'sessions', 'shadow.sock');
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  assert.ok(readdirSync(join(dir, 'sessions')).includes('shadow.sock'));
  // tmux still serves a session of the same name, so capture-pane works.
  const tmux = stubTmux('case "$1" in capture-pane) printf "tmux frame\\n"; exit 0;; esac\nexit 1');
  const watcher = spawn(process.execPath, [CLI, 'watch', 'shadow', '--capture=50', '--include-raw', `--run-dir=${dir}`],
    { env: { ...process.env, PATH: `${tmux.bin}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let out = '';
    watcher.stdout.on('data', d => { out += d; });
    // Without the fallback every poll counts as a capture failure against the
    // dead socket and the watcher exits after the bound having emitted
    // nothing; with it the live tmux session is captured instead.
    const deadline = Date.now() + 10_000;
    while (!out.includes('tmux frame')) {
      assert.notEqual(watcher.exitCode, 1, `watcher gave up on capture:\n${out}`);
      assert.ok(Date.now() < deadline, `timed out waiting for a tmux frame:\n${out}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    watcher.kill();
  }
});

test('watch --capture gives up when a dead socket shadows the session and tmux cannot capture it either', async (t) => {
  const dir = runDir();
  const path = join(dir, 'sessions', 'gone.sock');
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  const tmux = stubTmux('exit 1');
  const savedPath = process.env.PATH;
  process.env.PATH = `${tmux.bin}:${savedPath}`;
  let handle;
  t.after(() => { handle?.stop(); process.env.PATH = savedPath; });
  // The fallback's own failure must count toward the exit bound, or the
  // watcher polls a session nobody serves forever while looking healthy.
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('watcher never gave up')), 10_000);
    handle = watch({ session: 'gone', cli: 'claude', mode: 'capture', runDir: dir, captureIntervalMs: 5, captureFailureExitCount: 3,
      onCaptureFailureExit: () => { clearTimeout(timeout); resolve(); } });
  });
  assert.equal(handle.stats().captureFailures, 3);
  assert.match(tmux.log(), /capture-pane/, 'the tmux fallback was tried');
});

test('controlClearStaleSocket removes only a socket that refuses connections', async () => {
  const dir = runDir();
  const path = join(dir, 'sessions', 'dead.sock');
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  assert.ok(readdirSync(join(dir, 'sessions')).includes('dead.sock'));
  assert.equal(controlClearStaleSocket('dead', dir), true);
  assert.ok(!readdirSync(join(dir, 'sessions')).includes('dead.sock'));
  assert.equal(controlClearStaleSocket('dead', dir), false, 'nothing left to clear');
  await cannedHost(dir, 'live', JSON.stringify({ ok: true, exited: false }) + '\n');
  assert.equal(controlClearStaleSocket('live', dir), false);
  assert.ok(readdirSync(join(dir, 'sessions')).includes('live.sock'), 'a live host keeps its socket');
});

/** Stall errors from a silent log whose publisher is otherwise healthy, with tmux answering from `bin`. */
async function stallErrors(dir, name, bin, waitMs) {
  mkdirSync(join(dir, 'stats'));
  writeFileSync(join(dir, 'stats', `watch-${name}.json`), JSON.stringify({ session: name, pid: process.pid, updated_at: new Date().toISOString() }));
  writeFileSync(join(dir, 'logs', `${name}.jsonl`), '');
  const sub = new Subscriber({ session: name, runDir: dir, stallAfterMs: 50 });
  const errors = [];
  sub.on('error', err => errors.push(err.message));
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  const done = sub.start(); // settles only once stopped
  try {
    const deadline = Date.now() + waitMs;
    while (errors.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  } finally {
    sub.stop();
    await done;
    process.env.PATH = oldPath;
  }
  return errors;
}

test('subscribe --stall-after reports a control session whose host has no pipe open', async () => {
  const dir = runDir();
  await cannedHost(dir, 'bare', '{"ok":true,"exited":false,"piped":false}\n');
  const errors = await stallErrors(dir, 'bare', stubTmux('exit 1').bin, 10_000);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /session host is alive but has no pipe open/);
});

test('subscribe --stall-after ignores an unpiped tmux session shadowed by a control session', async () => {
  // Piped; no usable answer; an answer that does not say.
  for (const reply of ['{"ok":true,"exited":false,"piped":true}\n', 'not json\n', '{"ok":true,"exited":false}\n']) {
    const dir = runDir();
    await cannedHost(dir, 'shadow', reply);
    const tmux = stubTmux('echo 0');
    assert.deepEqual(await stallErrors(dir, 'shadow', tmux.bin, 1500), [], reply);
    assert.throws(tmux.log, { code: 'ENOENT' }, 'tmux is never asked');
  }
});

test('subscribe --stall-after asks tmux when the control session has ended', async () => {
  const dir = runDir();
  await cannedHost(dir, 'ended', '{"ok":true,"exited":true}\n');
  const errors = await stallErrors(dir, 'ended', stubTmux('echo 0').bin, 10_000);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /no pipe-pane is open/);
});
