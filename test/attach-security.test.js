import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildCliCommand,
  buildPipePaneCommand,
  rationguardWatcherPattern,
  pgrepUserScope,
  shellQuote,
  splitShellWords,
  validateSessionName,
} from '../dist/attach.js';
import {
  defaultRunDir,
  ensurePrivateDirectory,
  ensurePrivateLogFile,
  resolveRunDir,
} from '../dist/run-dir.js';

const scratch = join(process.cwd(), '.pluk-test-run');

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

test('session names reject shell metacharacters, traversal, quotes, and spaces', () => {
  for (const session of ['ok', 'agent_1-2-3']) {
    assert.doesNotThrow(() => validateSessionName(session));
  }

  for (const session of ['bad; rm -rf .', 'bad$(id)', '../escape', 'has space', 'quote"', 'a.b', 'a:b', 'agent.0']) {
    assert.throws(() => validateSessionName(session), /Unsafe session name/);
  }
});

test('CLI commands and args are parsed and shell-quoted before tmux sends them', () => {
  const cmd = buildCliCommand('gh copilot', '--repo "owner/repo with spaces" ; rm -rf . $(id) "quoted value"');

  assert.equal(
    cmd,
    "'gh' 'copilot' '--repo' 'owner/repo with spaces' ';' 'rm' '-rf' '.' '$(id)' 'quoted value'",
  );
});

test('pipe-pane shell command quotes PLUK_RUN_DIR, pluk command, session, cli, and log file', () => {
  const cmd = buildPipePaneCommand({
    runDir: "run dir/$(id)'x",
    plukBin: 'npx --yes @hivecommons/pluk',
    session: 'agent_1',
    cli: 'claude',
    includeRaw: true,
    logFile: "logs/agent one'; rm.jsonl",
  });

  assert.equal(
    cmd,
    "PLUK_RUN_DIR='run dir/$(id)'\\''x' 'npx' '--yes' '@hivecommons/pluk' watch 'agent_1' --cli='claude' --include-raw >> 'logs/agent one'\\''; rm.jsonl'",
  );
});

test('pipe-pane shell command forwards and quotes the log rotation limits set in env', () => {
  const cmd = buildPipePaneCommand({
    runDir: '/run',
    plukBin: 'pluk',
    session: 's',
    cli: 'claude',
    includeRaw: false,
    logFile: '/run/logs/s.jsonl',
    env: { PLUK_LOG_MAX_BYTES: "1000; rm -rf '$(id)'", PLUK_LOG_KEEP_LINES: '10', PLUK_OTHER: 'x' },
  });

  assert.equal(
    cmd,
    "PLUK_RUN_DIR='/run' PLUK_LOG_MAX_BYTES='1000; rm -rf '\\''$(id)'\\''' PLUK_LOG_KEEP_LINES='10' 'pluk' watch 's' --cli='claude' >> '/run/logs/s.jsonl'",
  );
});

test('pipe-pane shell command omits log rotation limits that are unset or empty', () => {
  const cmd = buildPipePaneCommand({
    runDir: '/run',
    plukBin: 'pluk',
    session: 's',
    cli: 'claude',
    includeRaw: false,
    logFile: '/run/logs/s.jsonl',
    env: { PLUK_LOG_MAX_BYTES: '' },
  });

  assert.equal(cmd, "PLUK_RUN_DIR='/run' 'pluk' watch 's' --cli='claude' >> '/run/logs/s.jsonl'");
});

test('shellQuote handles hostile strings without leaving unquoted metacharacters', () => {
  assert.equal(shellQuote("a b'; rm -rf .; echo '$(id)"), "'a b'\\''; rm -rf .; echo '\\''$(id)'");
});

test('splitShellWords preserves quoted spaces and hostile literals', () => {
  assert.deepEqual(splitShellWords('cmd "two words" \'$(id)\' semi;colon'), [
    'cmd',
    'two words',
    '$(id)',
    'semi;colon',
  ]);
});

test('default run dir is per-user under XDG_RUNTIME_DIR when available', () => {
  const old = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(scratch, 'xdg runtime');
  try {
    assert.equal(defaultRunDir(), join(scratch, 'xdg runtime', 'pluk'));
    assert.equal(resolveRunDir(), join(scratch, 'xdg runtime', 'pluk'));
  } finally {
    if (old === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = old;
  }
});

test('run and logs directories are created or repaired to mode 0700', () => {
  const dir = join(scratch, 'mode-dir');
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  ensurePrivateDirectory(dir);
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
});

test('symlinked run directories and log files are refused', () => {
  const target = join(scratch, 'target');
  const dirLink = join(scratch, 'dir-link');
  mkdirSync(target, { recursive: true, mode: 0o700 });
  symlinkSync(target, dirLink, 'dir');
  assert.throws(() => ensurePrivateDirectory(dirLink), /symlinked directory/);

  const logTarget = join(scratch, 'target.jsonl');
  const logLink = join(scratch, 'log-link.jsonl');
  writeFileSync(logTarget, '');
  symlinkSync(logTarget, logLink);
  assert.throws(() => ensurePrivateLogFile(logLink), /symlinked log file/);
});

test('transcripts are created or repaired to mode 0600', () => {
  const dir = join(scratch, 'logs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'agent.jsonl');
  ensurePrivateLogFile(file);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);

  writeFileSync(file, '{}\n');
  chmodSync(file, 0o644);
  ensurePrivateLogFile(file);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
});

test('rationguardWatcherPattern requires a word boundary after the session name', () => {
  const re = new RegExp(rationguardWatcherPattern('agent'));
  assert.ok(re.test('node rationguard watch agent --run-dir=/run/pluk'));
  assert.ok(re.test('rationguard watch agent'));
  // Must NOT match a different session that merely starts with ours.
  assert.ok(!re.test('node rationguard watch agent-2 --run-dir=/run/pluk'));
  assert.ok(!re.test('rationguard watch agentx'));
});

test('rationguardWatcherPattern escapes regex dots in session names', () => {
  const re = new RegExp(rationguardWatcherPattern('a.b'));
  assert.ok(re.test('rationguard watch a.b --cli=claude'));
  assert.ok(!re.test('rationguard watch aXb --cli=claude'));
});

test('rationguardWatcherPattern matches watchers started with an explicit --rationguard-bin', () => {
  const bin = 'npx --yes @hivecommons/rationguard@0.11.0';
  const re = new RegExp(rationguardWatcherPattern('SESSION', bin));
  assert.ok(re.test('npx --yes @hivecommons/rationguard@0.11.0 watch SESSION --run-dir=/x'));
  assert.ok(re.test('npx --yes @hivecommons/rationguard@0.11.0 watch SESSION'));
  assert.ok(!re.test('npx --yes @hivecommons/rationguard@0.11.0 watch SESSION2 --run-dir=/x'));
  assert.ok(!re.test('npx --yes @hivecommons/rationguardX0Y11Z0 watch SESSION'));
});

test('rationguardWatcherPattern matches a watcher spawned with extra rationguardArgs', () => {
  // attach() appends AttachOptions.rationguardArgs after its own flags, so a
  // watcher carrying forwarded flags must still match the reap pattern built
  // from the bin alone — that is what lets a wrapper pass rationguardArgs
  // instead of splicing the flags into the bin, where the reap cannot see
  // them (#748).
  const re = new RegExp(rationguardWatcherPattern('agent'));
  assert.ok(re.test('rationguard watch agent --run-dir=/run --cli=claude --diagnostics=30 --log-format=json'));
  const bin = 'node /opt/rationguard/cli.js';
  const reBin = new RegExp(rationguardWatcherPattern('agent', bin));
  assert.ok(reBin.test('node /opt/rationguard/cli.js watch agent --run-dir=/run --diagnostics'));
  // A flagged watcher of a different session is still not reaped.
  assert.ok(!re.test('rationguard watch agent-2 --run-dir=/run --diagnostics=30'));
});

test('rationguardWatcherPattern with a run dir matches only watchers of that run dir', () => {
  const re = new RegExp(rationguardWatcherPattern('agent', undefined, '/run/a.b/'));
  assert.ok(re.test('rationguard watch agent --run-dir=/run/a.b --cli=claude'));
  assert.ok(re.test('rationguard watch agent --cli=claude --run-dir=/run/a.b'));
  for (const other of ['/run/aXb', '/run/a.b2', '/run/a.b/c', '/run/a.b c', '/x/run/a.b']) {
    assert.ok(!re.test(`rationguard watch agent --run-dir=${other} --cli=claude`), other);
  }
  assert.ok(!re.test('rationguard watch agent-2 --run-dir=/run/a.b'));
  assert.ok(!re.test('rationguard watch agent'));
});

test('resolveRationguardBin keeps a which-resolved path with spaces as one word', async () => {
  const { resolveRationguardBin } = await import('../dist/attach.js');
  const result = resolveRationguardBin(undefined, {}, () => '/opt/my tools/bin/rationguard');
  assert.deepEqual(splitShellWords(result), ['/opt/my tools/bin/rationguard']);
});

test('buildPipePaneCommand keeps a quoted pluk path with spaces as one word', () => {
  const cmd = buildPipePaneCommand({
    runDir: '/run',
    plukBin: shellQuote('/opt/my tools/bin/pluk'),
    session: 's',
    cli: 'claude',
    includeRaw: false,
    logFile: '/run/logs/s.jsonl',
  });
  assert.ok(cmd.includes("'/opt/my tools/bin/pluk'"));
  assert.ok(!cmd.includes("'/opt/my' 'tools/bin/pluk'"));
});

test('rationguardWatcherPattern treats a quoted path with spaces as one word', () => {
  const pattern = rationguardWatcherPattern('s', shellQuote('/opt/my tools/bin/rationguard'));
  assert.ok(pattern.startsWith('/opt/my tools/bin/rationguard watch s( |$)'));
});

test('pgrepUserScope restricts the watcher reap to the invoking uid', () => {
  assert.deepEqual(pgrepUserScope(() => 1234), ['-u', '1234']);
  assert.deepEqual(pgrepUserScope(), ['-u', String(process.getuid())]);
});

test('pgrepUserScope adds nothing on runtimes without getuid', () => {
  assert.deepEqual(pgrepUserScope(null), []);
});
