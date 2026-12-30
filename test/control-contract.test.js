// pluk against a session on a control socket instead of tmux, through the
// real CLI. PATH holds a `tmux` that fails the test when run, so nothing here
// can pass by falling back to it.
//
// Default host: test/helpers/fake-crux-session.js. To run against the real
// one: PLUK_CRUX_SESSION_BIN=/path/to/crux-session (built with
// -tags libghostty) node --test test/control-contract.test.js
//
// A plain `go build ./cmd/crux-session` serves the same control socket over
// its tmux backend. Add PLUK_CONTRACT_BACKEND=tmux to check the protocol
// against that build, which needs no libghostty.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const REAL_HOST = process.env.PLUK_CRUX_SESSION_BIN || join(process.cwd(), 'test', 'helpers', 'fake-crux-session.js');
// What the host reports about itself; pluk is always asked for libghostty.
const BACKEND = process.env.PLUK_CONTRACT_BACKEND || 'libghostty';
let host = REAL_HOST;

let scratch; // short: socket paths are limited to ~100 bytes
let bin;

before(() => {
  scratch = realpathSync(mkdtempSync('/tmp/pluk-ctl-'));
  bin = join(scratch, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh\necho "$*" >> '${scratch}/tmux.log'\nexit 1\n`);
  chmodSync(join(bin, 'tmux'), 0o755);
  writeFileSync(join(bin, 'pluk'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`);
  chmodSync(join(bin, 'pluk'), 0o755);
  if (BACKEND === 'tmux') {
    // The host needs a real tmux on a server of its own; pluk still gets the
    // failing one above.
    const tmuxBin = join(scratch, 'tmux-bin');
    mkdirSync(tmuxBin);
    symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf-8' }).trim(), join(tmuxBin, 'tmux'));
    host = join(bin, 'crux-session-tmux');
    writeFileSync(host, `#!/bin/sh
for a in "$@"; do shift; [ "$a" = --backend=libghostty ] && a=--backend=tmux; set -- "$@" "$a"; done
PATH='${tmuxBin}':"$PATH" TMUX_TMPDIR='${scratch}' exec '${REAL_HOST}' "$@"
`);
    chmodSync(host, 0o755);
  }
  // An "agent CLI": prints what the claude patterns classify, then echoes.
  writeFileSync(join(bin, 'agent'), `#!/bin/sh
echo "$PPID" >> '${scratch}/shells'
echo "Error: startup-line args:$*"
while read -r l; do [ "$l" = quit ] && exit; echo "heard:$l"; done
`);
  chmodSync(join(bin, 'agent'), 0o755);
});

after(async () => {
  // A host leaves when its shell does.
  for (const pid of readFileSync(join(scratch, 'shells'), 'utf-8').trim().split('\n')) {
    try { process.kill(Number(pid), 'SIGKILL'); } catch { /* already gone */ }
  }
  // Watchers write a last snapshot at EOF, which would recreate the directory.
  await sleep(1000);
  rmSync(scratch, { recursive: true, force: true });
});

function env(extra = {}) {
  const e = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/sh', PLUK_CRUX_SESSION_BIN: host, ...extra };
  for (const k of ['TMUX', 'PLUK_RUN_DIR', 'PLUK_SESSION_BACKEND']) if (!(k in extra)) delete e[k];
  return e;
}

function pluk(args, extra) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf-8', env: env(extra), timeout: 30_000 });
}

async function eventually(what, check) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await sleep(50);
  }
}

function start(name, args = [], extra) {
  const runDir = mkdtempSync(join(scratch, 'r'));
  const r = pluk(['attach', name, '--backend=libghostty', '--command=agent', '--no-open', `--run-dir=${runDir}`, ...args], extra);
  assert.equal(r.status, 0, r.stderr);
  const log = join(runDir, 'logs', `${name}.jsonl`);
  return { runDir, r, log: () => readFileSync(log, 'utf-8'), list: () => JSON.parse(pluk(['sessions', '--json', `--run-dir=${runDir}`]).stdout).sessions };
}

test('attach --backend=libghostty creates, captures from start-up, and confirms capture', async () => {
  const s = start('created', ['--cli-args=--flag "two words"']);
  assert.match(s.r.stderr, /Creating libghostty session: created/);
  assert.match(s.r.stderr, /Session ready\. To interact: pluk open created/);
  assert.doesNotMatch(s.r.stderr, /was not confirmed/);
  await eventually('start-up output', () => s.log().includes('startup-line args:--flag two words'));
  await eventually('a classified error', () => s.log().split('\n').some(l => l && JSON.parse(l).type === 'error'));
});

test('PLUK_SESSION_BACKEND selects the backend', () => {
  const runDir = mkdtempSync(join(scratch, 'r'));
  const r = pluk(['attach', 'byenv', '--command=agent', '--no-open', `--run-dir=${runDir}`], { PLUK_SESSION_BACKEND: 'libghostty' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Creating libghostty session/);
  const bad = pluk(['attach', 'x', '--no-open', `--run-dir=${runDir}`], { PLUK_SESSION_BACKEND: 'screen' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /PLUK_SESSION_BACKEND must be one of/);
});

test('send types literally, presses Enter and counts into the run dir stats', async () => {
  const s = start('sender');
  await eventually('agent up', () => s.log().includes('startup-line'));
  const text = '-n $HOME `id` "q" \'s\' ; Enter é;';
  const r = pluk(['send', 'sender', `--text=${text}`, '--enter', `--run-dir=${s.runDir}`]);
  assert.equal(r.status, 0, r.stderr);
  await eventually('the text back', () => s.log().includes(JSON.stringify(`heard:${text}`).slice(1, -1)));
  const stats = JSON.parse(readFileSync(join(s.runDir, 'stats', 'send.json'), 'utf-8'));
  assert.equal(stats.sendAttemptsTotal, 4); // launch text + Enter, then text + Enter
  assert.equal(stats.sendFailuresTotal, 0);
  // rationguard's form: the pluk-send bin, run dir from the environment.
  const viaEnv = pluk(['send', '--session=sender', '--text=rebuttal', '--enter'], { PLUK_RUN_DIR: s.runDir });
  assert.equal(viaEnv.status, 0, viaEnv.stderr);
  await eventually('the rebuttal', () => s.log().includes('heard:rebuttal'));
  // Without --enter or --literal a key name is a key.
  pluk(['send', 'sender', '--text=by-key', '--literal', `--run-dir=${s.runDir}`]);
  pluk(['send', 'sender', '--text=Enter', `--run-dir=${s.runDir}`]);
  await eventually('the Enter key', () => s.log().includes('heard:by-key'));
});

test('sessions reports the live session, its backend and its pipe', async () => {
  const s = start('listed');
  const [row] = s.list();
  assert.equal(row.session, 'listed');
  assert.equal(row.tmuxAlive, true);
  assert.equal(row.backend, BACKEND);
  assert.equal(row.panePiped, true);
  assert.equal(row.monitoring, 'ok');
  const table = pluk(['sessions', `--run-dir=${s.runDir}`]);
  assert.match(table.stdout, /listed .*●.*ok/);
  assert.equal(table.stderr, '', 'no tmux warning when nothing is on tmux');
});

test('a repeat attach re-wires the running session instead of creating another', async () => {
  const s = start('again');
  await eventually('agent up', () => s.log().includes('startup-line'));
  // No --backend: the running session is found anyway.
  const r = pluk(['attach', 'again', '--command=agent', '--dangerous', '--no-open', `--run-dir=${s.runDir}`]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, new RegExp(`Attaching to existing ${BACKEND} session: again`));
  assert.match(r.stderr, /To restart with permissions skipped: pluk send again C-c --run-dir=/);
  assert.doesNotMatch(r.stderr, BACKEND === 'tmux' ? /was not confirmed/ : /tmux|was not confirmed/);
  pluk(['send', 'again', '--text=after', '--enter', `--run-dir=${s.runDir}`]);
  await eventually('events after re-attach', () => s.log().includes('heard:after'));
  const heard = s.log().split('\n').filter(l => l.includes('"raw_output"') && l.includes('heard:after'));
  assert.equal(heard.length, 1, 'the old watcher must be gone');
});

test('watch --capture polls the rendered screen', async () => {
  const s = start('polled');
  const watcher = spawn(process.execPath, [CLI, 'watch', 'polled', '--capture=100', '--include-raw', `--run-dir=${s.runDir}`],
    { env: env(), stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    let out = '';
    watcher.stdout.on('data', d => { out += d; });
    await eventually('a frame', () => out.includes('startup-line'));
    const event = out.split('\n').map(l => l && JSON.parse(l)).find(e => e && e.type === 'raw_output' && e.data.line?.includes('startup-line') || e?.source === 'capture-pane');
    assert.ok(event, out);
  } finally {
    watcher.kill();
  }
});

test('open and attach need a terminal and say so', () => {
  const s = start('noterm');
  const r = pluk(['open', 'noterm', `--run-dir=${s.runDir}`]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /cannot attach: not a terminal/);
  const missing = pluk(['open']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /session name is required/);
  // attach without --no-open reports the way back in, as with tmux.
  const again = pluk(['attach', 'noterm', '--command=agent', `--run-dir=${s.runDir}`]);
  assert.match(again.stderr, /Session detached\. To reattach: pluk open noterm/);
});

test('when the CLI and shell exit the session reads as dead', async () => {
  const s = start('ends');
  await eventually('agent up', () => s.log().includes('startup-line'));
  pluk(['send', 'ends', '--text=quit', '--enter', `--run-dir=${s.runDir}`]);
  pluk(['send', 'ends', '--text=exit', '--enter', `--run-dir=${s.runDir}`]);
  await eventually('the host to leave', () => !existsSync(join(s.runDir, 'sessions', 'ends.sock')));
  const [row] = s.list();
  assert.equal(row.monitoring, 'dead');
  assert.equal(row.backend, undefined);
});

test('a socket left by a killed host reads as absent', async () => {
  const runDir = mkdtempSync(join(scratch, 'r'));
  mkdirSync(join(runDir, 'sessions'));
  mkdirSync(join(runDir, 'logs'));
  writeFileSync(join(runDir, 'logs', 'stale.jsonl'), '');
  const path = join(runDir, 'sessions', 'stale.sock');
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`]);
  await new Promise(resolve => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.once('exit', resolve));
  assert.ok(existsSync(path));
  const [row] = JSON.parse(pluk(['sessions', '--json', `--run-dir=${runDir}`]).stdout).sessions;
  assert.equal(row.monitoring, 'dead');
  const r = pluk(['send', 'stale', '--text=x', `--run-dir=${runDir}`]);
  assert.equal(r.status, 1, 'falls through to tmux, which has no such session');
});

test('one wedged host fails its own send and does not hide other sessions', async () => {
  const s = start('healthy');
  writeFileSync(join(s.runDir, 'logs', 'wedged.jsonl'), '');
  const server = createServer(() => {}); // accepts, never answers
  await new Promise(resolve => server.listen(join(s.runDir, 'sessions', 'wedged.sock'), resolve));
  // The client's own socket bound (control-protocol.ts) is what a wedged host
  // runs into, twice — once for the listing, once for the send. Shrunk via
  // PLUK_CONTROL_CALL_TIMEOUT_MS so the test does not wait out the 4 s
  // production default, whose value test/timeout-env-overrides.test.js pins
  // (#823); it stays well under the 5 s bound control.ts gives the client
  // child, so the child still answers its own failure.
  const fast = { PLUK_CONTROL_CALL_TIMEOUT_MS: '250' };
  try {
    // The server lives in this process, which spawnSync blocks: exactly a wedge.
    const rows = Object.fromEntries(
      JSON.parse(pluk(['sessions', '--json', `--run-dir=${s.runDir}`], fast).stdout).sessions
        .map(r => [r.session, r.monitoring]),
    );
    assert.deepEqual(rows, { healthy: 'ok', wedged: 'dead' });
    const r = pluk(['send', 'wedged', '--text=x', `--run-dir=${s.runDir}`], fast);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /timed out/);
  } finally {
    server.close();
  }
});

test('a missing or failing crux-session is explained and leaves no half-made session', () => {
  const runDir = mkdtempSync(join(scratch, 'r'));
  const args = ['attach', 'nohost', '--backend=libghostty', '--no-open', `--run-dir=${runDir}`];
  const missing = pluk(args, { PLUK_CRUX_SESSION_BIN: join(scratch, 'absent') });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /needs crux-session on PATH.*-tags libghostty/);
  const failing = join(scratch, 'failing');
  writeFileSync(failing, '#!/bin/sh\necho "crux-session: session backend not built in" >&2\nexit 1\n');
  chmodSync(failing, 0o755);
  const failed = pluk(args, { PLUK_CRUX_SESSION_BIN: failing });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /could not start a libghostty session: crux-session: session backend not built in/);
  const badFlag = pluk(['attach', 'x', '--backend=screen']);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /--backend must be one of: tmux, libghostty/);
});
