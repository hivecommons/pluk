// Branch-coverage tests for the CLI command modules' (src/cli-*.ts) flag
// plumbing that test/cli.test.js and
// test/cli-error-paths.test.js leave unexercised: positional-text `send`, the
// pluk-send --session + positional-text split, the "stdin" default session and
// --patterns-dir in `watch`, the --pane target in capture mode, the live-tmux
// (green dot) sessions-table row, and PLUK_RUN_DIR as the subscribe run dir.
// Same harness style as test/cli.test.js: spawn dist/cli.js with stub tmux.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
let stubBin; // dir holding fake tmux (has-session fails => not alive)
let aliveBin; // dir holding fake tmux that reports live sessions
let tmuxLog; // file where the fake tmuxes record their argv

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-cli-br-'));
  stubBin = join(scratch, 'bin');
  aliveBin = join(scratch, 'bin-alive');
  tmuxLog = join(scratch, 'tmux-args.log');
  mkdirSync(stubBin, { recursive: true });
  mkdirSync(aliveBin, { recursive: true });

  // Fake tmux: records argv lines; knows no sessions.
  writeFileSync(
    join(stubBin, 'tmux'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${tmuxLog}'
[ "$1" = "has-session" ] && exit 1
[ "$1" = "list-sessions" ] && exit 1
exit 0
`,
  );
  // Fake tmux that reports agent-live as a running session and serves frames.
  writeFileSync(
    join(aliveBin, 'tmux'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${tmuxLog}'
[ "$1" = "list-sessions" ] && { echo agent-live; exit 0; }
[ "$1" = "capture-pane" ] && { echo 'esc to interrupt'; exit 0; }
exit 0
`,
  );
  for (const f of [join(stubBin, 'tmux'), join(aliveBin, 'tmux')]) {
    chmodSync(f, 0o755);
  }
});

after(() => {
  // maxRetries covers a straggling child still flushing into scratch.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// SIGINT a spawned CLI and wait for it to exit, so nothing is still writing
// under scratch when the `after` hook removes it.
function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const force = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGINT');
  });
}

function runCli(args, { argv1 = CLI, env = {}, bin = stubBin, input } = {}) {
  const res = spawnSync(process.execPath, [argv1, ...args], {
    encoding: 'utf-8',
    input,
    timeout: 15000,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TERM_PROGRAM: '',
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

// --- send: positional text ------------------------------------------------------

test('send joins positional words as the text when --text is absent', () => {
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['send', 'my-agent', 'hello', 'there']);
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  // No --enter and no --literal: bare send-keys, no -l, and no Enter keypress.
  assert.deepEqual(calls, ['send-keys -t =my-agent: -- hello there']);
});

test('pluk-send --session takes all positional args as text', () => {
  const link = join(scratch, 'pluk-send');
  try { symlinkSync(CLI, link); } catch {}
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['--session=agent-q', 'ping', 'pong'], { argv1: link });
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, ['send-keys -t =agent-q: -- ping pong']);
});

test('send --session keeps a positional text word equal to the session name', () => {
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['send', '--session=foo', 'foo', 'bar']);
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, ['send-keys -t =foo: -- foo bar']);
});

test('pluk-send --session sends a single positional word equal to the session name', () => {
  const link = join(scratch, 'pluk-send');
  try { symlinkSync(CLI, link); } catch {}
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['--session=foo', 'foo'], { argv1: link });
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, ['send-keys -t =foo: -- foo']);
});

// --- watch: default session, --patterns-dir ------------------------------------

test('watch without a session labels events "stdin" and honors --patterns-dir', () => {
  const patternsDir = join(scratch, 'patterns');
  mkdirSync(patternsDir, { recursive: true });
  writeFileSync(
    join(patternsDir, 'testcli.patterns'),
    "WORKING_PATTERNS='CUSTOM_BUSY_MARKER'\n",
  );
  const { code, stdout } = runCli(
    ['watch', '--cli=testcli', `--patterns-dir=${patternsDir}`],
    { input: 'CUSTOM_BUSY_MARKER\n' },
  );
  assert.equal(code, 0);
  const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
  for (const ev of events) {
    assert.equal(ev.session, 'stdin');
  }
  assert.ok(
    events.some(ev => ev.type === 'state_change' && ev.data.to === 'working'),
    `custom pattern should classify working, got: ${stdout}`,
  );
});

test('patterns honors --patterns-dir and lists its CLIs', () => {
  const patternsDir = join(scratch, 'patterns-cmd');
  mkdirSync(patternsDir, { recursive: true });
  writeFileSync(
    join(patternsDir, 'testcli.patterns'),
    "WORKING_PATTERNS='CUSTOM_BUSY_MARKER'\n",
  );
  const { code, stdout, stderr } = runCli(
    ['patterns', '--cli=testcli', `--patterns-dir=${patternsDir}`],
  );
  assert.equal(code, 0);
  const working = stdout.split('\n').find(l => l.includes('working'));
  assert.ok(working && working.includes('CUSTOM_BUSY_MARKER'), `got: ${stdout}`);
  assert.ok(!stdout.includes('no pattern set') && !stderr.includes('no pattern set'));
  const avail = stdout.split('\n').find(l => l.includes('Available CLIs:'));
  assert.ok(avail && avail.includes('testcli'), `got: ${stdout}`);
});

test('patterns --patterns-dir overrides a bundled CLI and lists it once', () => {
  const patternsDir = join(scratch, 'patterns-override');
  mkdirSync(patternsDir, { recursive: true });
  // Shadow the bundled claude set: custom dir must win and the name must not
  // be listed twice (custom + bundled are unioned by name).
  writeFileSync(
    join(patternsDir, 'claude.patterns'),
    "WORKING_PATTERNS='OVERRIDE_BUSY_MARKER'\n",
  );
  const { code, stdout } = runCli(['patterns', '--cli=claude', `--patterns-dir=${patternsDir}`]);
  assert.equal(code, 0);
  const working = stdout.split('\n').find(l => l.includes('working'));
  assert.ok(working && working.includes('OVERRIDE_BUSY_MARKER'), `got: ${stdout}`);
  const avail = stdout.split('\n').find(l => l.includes('Available CLIs:'));
  assert.ok(avail, `got: ${stdout}`);
  const names = avail.replace(/\x1b\[[0-9;]*m/g, '').replace('Available CLIs: ', '').split(', ');
  assert.equal(names.filter(n => n === 'claude').length, 1, `claude listed twice: ${avail}`);
  assert.ok(names.includes('copilot'), `bundled CLIs still listed: ${avail}`);
});

test('patterns --patterns-dir with an unknown CLI warns and still lists both dirs', () => {
  const patternsDir = join(scratch, 'patterns-unknown');
  mkdirSync(patternsDir, { recursive: true });
  writeFileSync(join(patternsDir, 'customcli.patterns'), "IDLE_PATTERNS='zzz'\n");
  const { code, stdout, stderr } = runCli(
    ['patterns', '--cli=nonesuch', `--patterns-dir=${patternsDir}`],
  );
  assert.equal(code, 0);
  assert.match(stderr, /no pattern set for nonesuch; available CLIs: customcli, .*claude/);
  assert.match(stdout, /Available CLIs: customcli, /);
});

test('patterns --patterns-dir pointing at a missing dir falls back to bundled', () => {
  const missing = join(scratch, 'patterns-does-not-exist');
  const { code, stdout, stderr } = runCli(['patterns', '--cli=claude', `--patterns-dir=${missing}`]);
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /no pattern set/);
  assert.match(stdout, /Available CLIs: .*claude/);
  assert.doesNotMatch(stdout, /Available CLIs: ,/);
});

// --- watch: capture mode --pane target ------------------------------------------

test('watch --capture polls the pane named by --pane, not the session', async () => {
  rmSync(tmuxLog, { force: true });
  const child = spawn(
    process.execPath,
    [CLI, 'watch', 'cap-sess', '--cli=claude', '--capture=50', '--pane=%7'],
    { env: { ...process.env, PATH: `${aliveBin}:${process.env.PATH}`, TERM_PROGRAM: '' } },
  );
  let out = '';
  child.stdout.on('data', d => { out += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }).finally(() => stopChild(child));
  const calls = readFileSync(tmuxLog, 'utf-8');
  assert.match(calls, /capture-pane -p -t %7/);
  assert.ok(!calls.includes('-t cap-sess'), `pane target must win: ${calls}`);
  const ev = JSON.parse(out.trim().split('\n')[0]);
  assert.equal(ev.session, 'cap-sess');
  assert.equal(ev.pane, '%7');
  assert.equal(ev.data.to, 'working');
});

// --- sessions: live tmux row (filled dot + working state, no ANSI when piped) ----

test('sessions table marks a live tmux session with a filled dot and carries no ESC bytes when stdout is piped', () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'agent-live.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'copilot' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'working' } }),
    ].join('\n') + '\n',
  );
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`], { bin: aliveBin });
  assert.equal(code, 0);
  assert.match(stdout, /agent-live\s+copilot\s+.*working/);
  assert.ok(stdout.includes('\u25CF'), `expected live dot ●, got: ${stdout}`);
  assert.ok(!stdout.includes('\x1b'), `piped stdout must carry no ANSI: ${stdout}`);
});

// --- subscribe: PLUK_RUN_DIR fallback --------------------------------------------

test('subscribe resolves the run dir from PLUK_RUN_DIR when --run-dir is absent', async () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'env-sub.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n',
  );
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'env-sub', '--from-beginning'],
    {
      env: {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH}`,
        PLUK_RUN_DIR: dir,
        TERM_PROGRAM: '',
      },
    },
  );
  let out = '';
  child.stdout.on('data', d => { out += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no event seen; got: ${out}`)), 10000);
    child.stdout.on('data', () => {
      if (out.includes('"type":"state_change"')) {
        clearTimeout(timer);
        resolve();
      }
    });
  }).finally(() => stopChild(child));
  const ev = JSON.parse(out.trim().split('\n')[0]);
  assert.equal(ev.type, 'state_change');
  assert.equal(ev.data.to, 'idle');
});
