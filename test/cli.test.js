// End-to-end tests for src/cli.ts — the bin dispatch layer (previously 0% covered).
// Each test spawns dist/cli.js as a subprocess, the same way npm bin stubs invoke it.
// A stub `tmux` (and `which`/`pgrep`) directory is prepended to PATH so commands
// that shell out to tmux are exercised without a real tmux server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import {
  appendFileSync,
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
import { HEALTHY_CAPTURE_TMUX_SNIPPET } from './helpers/attach-stubs.js';
import { rotateLogFileIfNeeded } from '../dist/run-dir.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8'));

// No watcher spawned below asserts the deferred idle verdict the EOF flush
// window exists to deliver, so shrink it from the 3 s default so children
// exit at stdin EOF in milliseconds instead of waiting the window out
// (#822). Set at module load, before any child spawns.
// test/cli-watch-eof-flush.test.js keeps the real window.
process.env.PLUK_STATE_FLUSH_MS = '50';

let scratch; // per-run temp root
let stubBin; // dir holding fake tmux/which/pgrep
let tmuxLog; // file where the fake tmux records its argv

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-cli-'));
  stubBin = join(scratch, 'bin');
  tmuxLog = join(scratch, 'tmux-args.log');
  mkdirSync(stubBin, { recursive: true });

  // Fake tmux: records argv lines; `has-session` fails so attach takes the
  // create-session path; everything else succeeds.
  writeFileSync(
    join(stubBin, 'tmux'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${tmuxLog}'
[ "$1" = "has-session" ] && exit 1
${HEALTHY_CAPTURE_TMUX_SNIPPET}exit 0
`,
  );
  // Fake which: resolves only tmux and pluk to our stubs, fails otherwise
  // (so resolveRationguardBin falls back without probing npx).
  writeFileSync(
    join(stubBin, 'which'),
    `#!/bin/sh
case "$1" in
  tmux|pluk) echo '${stubBin}'/"$1"; exit 0 ;;
  *) exit 1 ;;
esac
`,
  );
  writeFileSync(join(stubBin, 'pluk'), '#!/bin/sh\nexit 0\n');
  writeFileSync(join(stubBin, 'pgrep'), '#!/bin/sh\nexit 1\n');
  for (const f of ['tmux', 'which', 'pluk', 'pgrep']) {
    chmodSync(join(stubBin, f), 0o755);
  }
});

after(() => {
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function runCli(args, { argv1 = CLI, env = {}, input } = {}) {
  const res = spawnSync(process.execPath, [argv1, ...args], {
    encoding: 'utf-8',
    input,
    timeout: 15000,
    env: {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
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

// --- version / help / dispatch ------------------------------------------------

test('version prints the package version from package.json', () => {
  const { code, stdout } = runCli(['version']);
  assert.equal(code, 0);
  assert.equal(stdout.trim(), `@hivecommons/pluk ${pkg.version}`);
});

test('no arguments prints usage and exits 0', () => {
  const { code, stdout } = runCli([]);
  assert.equal(code, 0);
  assert.match(stdout, /Usage:/);
  assert.match(stdout, /pluk attach <session>/);
});

test('--help and -h print usage and exit 0', () => {
  for (const flag of ['--help', '-h']) {
    const { code, stdout } = runCli([flag]);
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
    assert.doesNotMatch(stdout, /pipe-pane[^\n]* -o /);
    assert.match(stdout, /pipe-pane[^\n]*PLUK_RUN_DIR=/);
  }
});

test('--help documents the exit-code contract (unknown command 1, bad flags 2)', () => {
  // An unknown command exits 1 while an unknown flag exits 2 (#700); the
  // usage text must say both, so a wrapper author can tell a mistyped
  // command from a mistyped flag without reading src/cli.ts.
  const { code, stdout } = runCli(['--help']);
  assert.equal(code, 0);
  assert.match(stdout, /Exit codes:/);
  assert.match(stdout, /0  success/);
  assert.match(stdout, /1  runtime failure[\s\S]*?unknown command/);
  assert.match(stdout, /2  usage error[\s\S]*?unknown or wrong-subcommand flag/);
});

test('--help and -h after a subcommand print usage and exit 0 without touching tmux', () => {
  for (const argv of [['watch'], ['attach', 'my-agent'], ['subscribe'], ['send'], ['send', 'my-agent'], ['sessions']]) {
    for (const flag of ['--help', '-h']) {
      // `send my-agent -h` is message text, covered by the test below.
      if (flag === '-h' && argv[0] === 'send' && argv.length > 1) continue;
      rmSync(tmuxLog, { force: true });
      const { code, stdout } = runCli([...argv, flag]);
      assert.equal(code, 0, `${argv.join(' ')} ${flag}`);
      assert.match(stdout, /Usage:/);
      assert.throws(() => readFileSync(tmuxLog), /ENOENT/, `tmux must not be invoked for ${argv.join(' ')} ${flag}`);
    }
  }
});

test('a bare -h word inside send text is forwarded, not treated as help', () => {
  rmSync(tmuxLog, { force: true });
  const { code, stdout } = runCli(['send', 'my-agent', 'run', 'ls', '-h']);
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /Usage:/);
  assert.match(readFileSync(tmuxLog, 'utf-8'), /run ls -h/);
});

test('a bare -h after --session= is send text, matching cmdSend\'s split', () => {
  rmSync(tmuxLog, { force: true });
  const { code, stdout } = runCli(['send', '--session=my-agent', '-h']);
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /Usage:/);
  assert.match(readFileSync(tmuxLog, 'utf-8'), /send-keys.*-h/);
});

test('an unknown command prints an error plus usage and exits 1', () => {
  const { code, stdout, stderr } = runCli(['frobnicate']);
  assert.equal(code, 1);
  assert.match(stderr, /Unknown command:.*frobnicate/s);
  assert.match(stdout, /Usage:/);
});

// --- patterns ------------------------------------------------------------------

test('patterns lists every pattern field for the chosen CLI', () => {
  const { code, stdout } = runCli(['patterns', '--cli=claude']);
  assert.equal(code, 0);
  assert.match(stdout, /Patterns for claude:/);
  for (const field of ['idle', 'working', 'rateLimit', 'login', 'trustDialog',
    'bypass', 'toolStart', 'toolEnd', 'error', 'model', 'sessionEnd']) {
    assert.match(stdout, new RegExp(`^  ${field}\\b`, 'm'), `missing field ${field}`);
  }
  assert.match(stdout, /Available CLIs: .*claude/);
});

// --- sessions ------------------------------------------------------------------

test('sessions --json prints {"sessions":[]} for an empty run dir', () => {
  const dir = makeRunDir();
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(stdout), { sessions: [] });
});

test('sessions prints a friendly message when nothing is found', () => {
  const dir = makeRunDir();
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  assert.match(stdout, /No active pluk sessions found\./);
});

test('sessions prints resolved run dir when --run-dir is whitespace-only', () => {
  // Isolate the default run dir: other test files start watchers that
  // register in the shared default dir, which `sessions` now lists.
  const xdg = mkdtempSync(join(scratch, 'xdg-'));
  const { code, stdout } = runCli(['sessions', '--run-dir=  '], {
    env: { XDG_RUNTIME_DIR: xdg, PLUK_RUN_DIR: '' },
  });
  assert.equal(code, 0);
  assert.match(stdout, /No active pluk sessions found\./);
  // The hint should print the resolved default, not the whitespace value
  assert.match(stdout, /Run dir: /);
  // Verify it doesn't print just whitespace
  const lines = stdout.split('\n');
  const runDirLine = lines.find(l => l.includes('Run dir:'));
  assert.ok(runDirLine);
  // After stripping ANSI codes, the run dir line should have actual path content after "Run dir: "
  const stripped = runDirLine.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(stripped, /Run dir: \//, 'Run dir hint should show resolved path starting with /');
});

test('sessions renders a table row per discovered session (ls alias)', () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'agent-a.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'idle' } }),
    ].join('\n') + '\n',
  );
  const { code, stdout } = runCli(['ls', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  assert.match(stdout, /SESSION\s+CLI\s+STATE\s+TMUX\s+LAST ACTIVITY\s+EVENTS\s+MONITORING\s+RATIONGUARD/);
  assert.match(stdout, /agent-a\s+claude\s+.*idle/);

  // Verify column alignment by checking header and row positions
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = stdout.split('\n');
  const header = stripAnsi(lines[0]);
  const row = stripAnsi(lines.find(l => l.includes('agent-a')));

  assert.ok(row, 'row with agent-a found');
  assert.equal(header.indexOf('TMUX'), row.search(/[●○]/), 'TMUX header aligns with icon');
  assert.equal(header.indexOf('LAST ACTIVITY'), row.search(/\d+[smhd] ago/), 'LAST ACTIVITY header aligns with time');
  assert.equal(header.indexOf('EVENTS'), row.search(/\d+(?=\s+\S+\s+\S+$)/), 'EVENTS header aligns with event count');
  assert.equal(header.indexOf('MONITORING'), row.search(/(ok|stale|no-pipe|dead)\s+(\d+|\?)$/), 'MONITORING header aligns with label');
  assert.equal(header.indexOf('RATIONGUARD'), row.search(/(\d+|\?)$/), 'RATIONGUARD header aligns with watcher count');
});

test('sessions keeps columns aligned when session and CLI names exceed the minimum widths', () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'agent-a.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'idle' } }),
    ].join('\n') + '\n',
  );
  writeFileSync(
    join(dir, 'logs', 'hive-scanner-worker-01.jsonl'),
    [
      eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'copilot-cli' } }),
      eventLine({ ts: '2026-01-01T00:00:01.000Z', type: 'state_change', data: { to: 'idle' } }),
    ].join('\n') + '\n',
  );
  const { code, stdout } = runCli(['ls', `--run-dir=${dir}`]);
  assert.equal(code, 0);

  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const lines = stdout.split('\n').map(stripAnsi);
  const header = lines[0];
  for (const name of ['agent-a', 'hive-scanner-worker-01']) {
    const row = lines.find((l) => l.startsWith(name));
    assert.ok(row, `row for ${name} found`);
    assert.equal(header.indexOf('CLI'), row.search(/claude|copilot-cli/), `${name}: CLI aligns`);
    assert.equal(header.indexOf('STATE'), row.indexOf('idle'), `${name}: STATE aligns`);
    assert.equal(header.indexOf('TMUX'), row.search(/[●○]/), `${name}: TMUX aligns`);
    assert.equal(header.indexOf('LAST ACTIVITY'), row.search(/\d+[smhd] ago/), `${name}: LAST ACTIVITY aligns`);
    assert.equal(header.indexOf('EVENTS'), row.search(/\d+(?=\s+\S+\s+\S+$)/), `${name}: EVENTS aligns`);
    assert.equal(header.indexOf('MONITORING'), row.search(/(ok|stale|no-pipe|dead)\s+(\d+|\?)$/), `${name}: MONITORING aligns`);
    assert.equal(header.indexOf('RATIONGUARD'), row.search(/(\d+|\?)$/), `${name}: RATIONGUARD aligns`);
  }
});

test('sessions renders a capture row for a stats twin with no log (#692)', () => {
  const dir = makeRunDir();
  mkdirSync(join(dir, 'stats'), { recursive: true });
  // A session'd `pluk watch --capture` publishes the twin but never writes
  // logs/<session>.jsonl; the row must come from the twin.
  writeFileSync(join(dir, 'stats', 'watch-cap1.json'),
    JSON.stringify({ pluk_stats: 1, session: 'cap1', updated_at: new Date().toISOString() }) + '\n');
  // A stub tmux ahead of the shared one: cap1 is alive with no pipe-pane
  // (capture mode polls tmux and opens no pipe-pane). The shared stubBin
  // stays on PATH for pgrep.
  const bin = join(scratch, 'cap-bin');
  mkdirSync(bin, { recursive: true });
  const tmux = join(bin, 'tmux');
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-sessions) printf '%s\\n' 'cap1' ;;
  list-panes) echo 0 ;;
esac
exit 0
`);
  chmodSync(tmux, 0o755);
  const { code, stdout } = runCli(
    ['sessions', `--run-dir=${dir}`],
    { env: { PATH: `${bin}:${stubBin}:${process.env.PATH}` } },
  );
  assert.equal(code, 0);
  const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  const row = stripAnsi(stdout.split('\n').find((l) => l.includes('cap1')));
  assert.ok(row, 'the capture session is rendered');
  assert.match(row, /no events/, 'state is no events');
  assert.match(row, /capture\s+0/, 'MONITORING reads capture');
  assert.match(row, /\d+s ago/, 'LAST ACTIVITY is the snapshot age, not unknown');
});

// --- send ----------------------------------------------------------------------

test('send without a session exits 1 with guidance', () => {
  const { code, stderr } = runCli(['send']);
  assert.equal(code, 1);
  assert.match(stderr, /session name is required/);
});

test('send without text exits 1 with guidance', () => {
  const { code, stderr } = runCli(['send', 'my-agent']);
  assert.equal(code, 1);
  assert.match(stderr, /text is required/);
});

test('send --text --enter issues a literal send-keys plus a separate Enter key', () => {
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['send', 'my-agent', '--text=hello world', '--enter']);
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, [
    'send-keys -l -t =my-agent: -- hello world',
    'send-keys -t =my-agent: Enter',
  ]);
});

test('send reports a tmux failure and exits 1', () => {
  const { code, stderr } = runCli(['send', 'my-agent', '--text=hi'], {
    env: { PATH: '/nonexistent-dir' }, // no tmux anywhere
  });
  assert.equal(code, 1);
  assert.match(stderr, /failed to send to session "my-agent"/);
});

// --- subscribe / attach argument validation -------------------------------------

test('subscribe without a session exits 1 with guidance', () => {
  const { code, stderr } = runCli(['subscribe']);
  assert.equal(code, 1);
  assert.match(stderr, /session name is required/);
});

test('attach without a session exits 1 with guidance', () => {
  const { code, stderr } = runCli(['attach']);
  assert.equal(code, 1);
  assert.match(stderr, /session name is required/);
});

test('attach rejects unsafe session names before touching tmux', () => {
  rmSync(tmuxLog, { force: true });
  const { code, stdout, stderr } = runCli(['attach', 'bad;name']);
  assert.equal(code, 1);
  assert.match(stderr, /Unsafe session name/);
  assert.doesNotMatch(stderr, /Creating tmux session/);
  assert.throws(() => readFileSync(tmuxLog), /ENOENT/, 'tmux must not be invoked');
});

// --- attach happy path (stubbed tmux) --------------------------------------------

test('attach --no-open creates the session, starts the CLI, and wires pipe-pane', () => {
  rmSync(tmuxLog, { force: true });
  const runDir = makeRunDir();
  const { code, stderr } = runCli([
    'attach', 'agent-x', '--cli=claude', `--run-dir=${runDir}`, '--no-open', '--verbose',
  ]);
  assert.equal(code, 0);
  assert.match(stderr, /Creating tmux session: agent-x/);
  assert.match(stderr, /Starting claude: 'claude'/);
  assert.match(stderr, /Attaching pluk pipe-pane: claude/);
  assert.match(stderr, /Session ready\. To interact: tmux attach -t agent-x/);

  const calls = readFileSync(tmuxLog, 'utf-8');
  assert.match(calls, /^has-session -t =agent-x:$/m);
  assert.match(calls, /^new-session -d -s agent-x -c /m);
  assert.match(calls, /^send-keys -t =agent-x: -- 'claude' Enter$/m);
  assert.match(calls, /^pipe-pane -t =agent-x: PLUK_RUN_DIR=/m);
  // `-o` makes pipe-pane a toggle that closes an existing pipe without
  // opening a new one; it must never be passed.
  assert.ok(!/^pipe-pane .* -o /m.test(calls), `pipe-pane must not toggle with -o: ${calls}`);
});

test('attach --dangerous appends the per-CLI danger flag to the start command', () => {
  rmSync(tmuxLog, { force: true });
  const runDir = makeRunDir();
  const { code, stderr } = runCli([
    'attach', 'agent-y', '--cli=claude', `--run-dir=${runDir}`, '--no-open', '--dangerous',
  ]);
  assert.equal(code, 0);
  assert.match(stderr, /--dangerously-skip-permissions/);
  const calls = readFileSync(tmuxLog, 'utf-8');
  assert.match(calls, /^send-keys -t =agent-y: -- 'claude' '--dangerously-skip-permissions' Enter$/m);
});

test('attach --dangerous word-splits a multi-token danger flag (omp)', () => {
  rmSync(tmuxLog, { force: true });
  const runDir = makeRunDir();
  const { code } = runCli([
    'attach', 'agent-omp', '--cli=omp', `--run-dir=${runDir}`, '--no-open', '--dangerous',
  ]);
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8');
  assert.match(calls, /^send-keys -t =agent-omp: -- 'omp' '--approval-mode' 'yolo' Enter$/m);
});

// --- watch over stdin -------------------------------------------------------------

test('watch classifies stdin lines and emits JSONL events', () => {
  const { code, stdout } = runCli(
    ['watch', 'stdin-e2e', '--cli=claude', '--include-raw'],
    { input: 'esc to interrupt\n' },
  );
  assert.equal(code, 0);
  const events = stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(events.length >= 1, `expected events, got: ${stdout}`);
  for (const ev of events) {
    assert.equal(ev.session, 'stdin-e2e');
    assert.equal(ev.v, 1);
  }
  assert.ok(events.some(ev => ev.type === 'raw_output'), 'raw_output expected with --include-raw');
});

test('watch --filter drops events outside the filter', () => {
  const { code, stdout } = runCli(
    ['watch', 's', '--cli=claude', '--include-raw', '--filter=rate_limit'],
    { input: 'plain line of output\n' },
  );
  assert.equal(code, 0);
  assert.equal(stdout.trim(), '');
});

// --- bin-name dispatch (pluk-send / pluk-classify / pluk-subscribe) ---------------

test('pluk-send bin name dispatches straight to send', () => {
  const link = join(scratch, 'pluk-send');
  try { symlinkSync(CLI, link); } catch {}
  rmSync(tmuxLog, { force: true });
  const { code } = runCli(['--session=agent-z', '--text=hi', '--enter'], { argv1: link });
  assert.equal(code, 0);
  const calls = readFileSync(tmuxLog, 'utf-8').trim().split('\n');
  assert.deepEqual(calls, [
    'send-keys -l -t =agent-z: -- hi',
    'send-keys -t =agent-z: Enter',
  ]);
});

test('pluk-classify bin name dispatches straight to watch', () => {
  const link = join(scratch, 'pluk-classify');
  try { symlinkSync(CLI, link); } catch {}
  const { code, stdout } = runCli(
    ['stdin-bin', '--cli=claude', '--include-raw'],
    { argv1: link, input: 'hello\n' },
  );
  assert.equal(code, 0);
  assert.ok(stdout.includes('"session":"stdin-bin"'), `unexpected output: ${stdout}`);
});

test('pluk-subscribe bin name dispatches straight to subscribe (arg validation)', () => {
  const link = join(scratch, 'pluk-subscribe');
  try { symlinkSync(CLI, link); } catch {}
  const { code, stderr } = runCli([], { argv1: link });
  assert.equal(code, 1);
  assert.match(stderr, /session name is required/);
});

test('--help and -h on the pinned bin names print usage and exit 0 without touching tmux', () => {
  for (const binName of ['pluk-send', 'pluk-classify', 'pluk-subscribe']) {
    const link = join(scratch, binName);
    try { symlinkSync(CLI, link); } catch {}
    for (const flag of ['--help', '-h']) {
      rmSync(tmuxLog, { force: true });
      const { code, stdout, stderr } = runCli([flag], { argv1: link });
      assert.equal(code, 0, `${binName} ${flag}: ${stderr}`);
      assert.match(stdout, /Usage:/, `${binName} ${flag}`);
      assert.throws(() => readFileSync(tmuxLog), /ENOENT/, `tmux must not be invoked for ${binName} ${flag}`);
    }
  }
});

test('pluk-send treats a bare -h after the session as message text, but --help as help', () => {
  const link = join(scratch, 'pluk-send');
  try { symlinkSync(CLI, link); } catch {}

  rmSync(tmuxLog, { force: true });
  let res = runCli(['my-agent', '-h'], { argv1: link });
  assert.equal(res.code, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /Usage:/);
  assert.match(readFileSync(tmuxLog, 'utf-8'), /send-keys.*-h/);

  rmSync(tmuxLog, { force: true });
  res = runCli(['--session=my-agent', '-h'], { argv1: link });
  assert.equal(res.code, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /Usage:/);
  assert.match(readFileSync(tmuxLog, 'utf-8'), /send-keys.*-h/);

  rmSync(tmuxLog, { force: true });
  res = runCli(['my-agent', '--help'], { argv1: link });
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /Usage:/);
  assert.throws(() => readFileSync(tmuxLog), /ENOENT/, 'tmux must not be invoked for pluk-send my-agent --help');
});

// --- subscribe end-to-end -----------------------------------------------------------

test('subscribe --from-beginning replays events from an existing log then is stopped', async () => {
  const dir = makeRunDir();
  writeFileSync(
    join(dir, 'logs', 'sub-e2e.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', type: 'state_change', data: { to: 'idle' } }) + '\n',
  );
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'sub-e2e', `--run-dir=${dir}`, '--from-beginning'],
    { env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } },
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
  }).finally(() => child.kill('SIGINT'));
  const ev = JSON.parse(out.trim().split('\n')[0]);
  assert.equal(ev.type, 'state_change');
  assert.equal(ev.session, 's');
});

test('subscribe --exit-on-gap exits 1 when a rotation gets ahead of the subscriber', async () => {
  const dir = makeRunDir();
  const log = join(dir, 'logs', 'gap-e2e.jsonl');
  const line = (i) => JSON.stringify({
    v: 1, ts: '2026-01-01T00:00:00.000Z', seq: i, pid: 1,
    session: 's', pane: 'p', source: 't', type: 'state_change', data: { to: 'idle' },
  }) + '\n';
  writeFileSync(log, Array.from({ length: 100 }, (_, i) => line(i)).join(''));
  const child = spawn(
    process.execPath,
    [CLI, 'subscribe', 'gap-e2e', `--run-dir=${dir}`, '--from-beginning', '--exit-on-gap'],
    { env: { ...process.env, PATH: `${stubBin}:${process.env.PATH}` } },
  );
  let out = '';
  let stderr = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { stderr += d; });
  const exit = new Promise(resolve => child.on('exit', code => resolve(code)));
  // Pipe data can outlive the 'exit' event; drain before parsing stdout.
  const stdoutEnd = new Promise(resolve => child.stdout.on('end', resolve));
  try {
    // Wait for the replay of the 100 existing lines, then freeze the
    // subscriber so it cannot poll while 100 more lines land and the log
    // rotates down to the newest 50: its last delivered line (seq 99) is
    // rotated away, so the resume finds a gap and the process must exit 1.
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no events seen; got: ${out}`)), 10000);
      child.stdout.on('data', () => {
        if (out.split('\n').length - 1 >= 100) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    child.kill('SIGSTOP');
    appendFileSync(log, Array.from({ length: 100 }, (_, i) => line(100 + i)).join(''));
    assert.equal(rotateLogFileIfNeeded(log, { maxBytes: 20_000, keepLines: 50 }), true);
  } finally {
    child.kill('SIGCONT');
  }
  const withTimeout = (promise, message) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 10000);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  let code;
  try {
    code = await withTimeout(exit, `subscriber did not exit; out: ${out}; stderr: ${stderr}`);
    await withTimeout(stdoutEnd, 'subscriber stdout did not end');
  } finally {
    // A no-op once the child has exited; on a timeout it prevents a leak.
    child.kill('SIGKILL');
  }
  assert.equal(code, 1);
  assert.match(stderr, /Rotation gap on gap-e2e/);
  assert.match(stderr, /rotationGaps=1/);
  // The 100 replayed lines arrived before the rotation; the 50 kept lines
  // (seq 150..199) are delivered before the breach exit wherever the pipe
  // flushed them (the in-process subscriber tests pin that exactly).
  const delivered = out.split('\n').filter(l => l.trim()).map(l => JSON.parse(l).seq);
  assert.deepEqual(delivered.slice(0, 100), Array.from({ length: 100 }, (_, i) => i));
  assert.ok(delivered.length >= 100 && delivered.length <= 150, `unexpected delivered count: ${delivered.length}`);
  for (const seq of delivered.slice(100)) {
    assert.ok(seq >= 150 && seq <= 199, `only kept-tail lines may follow the replay, got seq ${seq}`);
  }
});
