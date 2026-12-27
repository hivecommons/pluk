// Branch-gap tests for src/attach.ts — the arms attach-orchestration.test.js
// and cli.test.js still leave untaken (78.72% branch coverage):
//   - splitShellWords: trailing backslash, unterminated quote
//   - buildCliCommand: empty command throw, cliArgs merge
//   - buildPipePaneCommand: empty pluk command throw, includeRaw off
//   - resolveCliCommand fallback for a CLI with no known command mapping
//   - resolveRationguardBin fail-closed / override arms when `which rationguard` fails
//   - detectTerminal with TERM_PROGRAM absent from the environment
//   - resolveTmuxPath 'tmux' fallback when `which tmux` fails
//   - attach() cli default ('claude') when the option is omitted entirely —
//     cli.js always passes a cli, so only a direct call reaches this arm
//   - attach() with an explicit workDir (`--dir`)
// The darwin-only detectTerminal arm (process.platform === 'darwin' with no
// TERM_PROGRAM match) runs on the macOS leg of the Test workflow; the
// missing-TERM_PROGRAM test below asserts the darwin outcome there.
// Child-process tests reuse the stub-bin PATH pattern from
// attach-orchestration.test.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness, writeStub } from './helpers/attach-stubs.js';
import { splitShellWords, buildCliCommand, buildPipePaneCommand, resolveRationguardBin, attach } from '../dist/attach.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const ATTACH = join(process.cwd(), 'dist', 'attach.js');
const scratch = mkdtempSync(join(tmpdir(), 'pluk-attach-gaps-'));
// Unlike the other attach files, its fake npx succeeds and `which` resolves stub paths.
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch, { npxOk: true, whichEchoesStubPaths: true });

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// --- splitShellWords edge arms -------------------------------------------------------

test('splitShellWords preserves a trailing backslash as a literal', () => {
  assert.deepEqual(splitShellWords('foo\\'), ['foo\\']);
});

test('splitShellWords throws on an unterminated quote', () => {
  assert.throws(() => splitShellWords("claude 'unterminated"), /Unterminated quote/);
  assert.throws(() => splitShellWords('claude "unterminated'), /Unterminated quote/);
});

test('splitShellWords returns no words for blank input', () => {
  assert.deepEqual(splitShellWords(''), []);
  assert.deepEqual(splitShellWords('   '), []);
});

test('splitShellWords keeps explicitly empty quoted words', () => {
  assert.deepEqual(splitShellWords('""'), ['']);
  assert.deepEqual(splitShellWords("''"), ['']);
  assert.deepEqual(splitShellWords('a "" b'), ['a', '', 'b']);
  assert.deepEqual(splitShellWords('--flag ""'), ['--flag', '']);
});

test('buildCliCommand emits an empty quoted argument', () => {
  assert.ok(buildCliCommand('claude', '--x ""').endsWith(" ''"));
});

// --- buildCliCommand / buildPipePaneCommand throw arms -------------------------------

test('buildCliCommand rejects an empty command', () => {
  assert.throws(() => buildCliCommand(''), /CLI command cannot be empty/);
  assert.throws(() => buildCliCommand('   '), /CLI command cannot be empty/);
});

test('buildCliCommand merges cliArgs into the quoted command', () => {
  assert.equal(buildCliCommand('gh copilot', '--model gpt'), "'gh' 'copilot' '--model' 'gpt'");
  assert.equal(buildCliCommand('claude'), "'claude'");
});

test('buildPipePaneCommand rejects an empty pluk command', () => {
  assert.throws(
    () => buildPipePaneCommand({
      runDir: '/run', plukBin: '  ', session: 's', cli: 'claude',
      includeRaw: true, logFile: '/run/logs/s.jsonl',
    }),
    /pluk command cannot be empty/,
  );
});

test('buildPipePaneCommand omits --include-raw when includeRaw is false', () => {
  const cmd = buildPipePaneCommand({
    runDir: '/run', plukBin: 'pluk', session: 's', cli: 'claude',
    includeRaw: false, logFile: '/run/logs/s.jsonl',
  });
  assert.ok(!cmd.includes('--include-raw'), cmd);
  assert.ok(cmd.includes("watch 's'"), cmd);
});

// --- resolveCliCommand fallback ------------------------------------------------------

test('an unmapped --cli name is used verbatim as the command', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-fb', '--cli=somecli', `--run-dir=${makeRunDir()}`, '--no-open'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Starting somecli: 'somecli'/);
  assert.match(stubs.log('tmux'), /send-keys -t =agent-fb: -- 'somecli' Enter/);
});

// --- resolveRationguardBin: no implicit registry fetch ---------------------------------

test('attach --rationguard fails closed when rationguard is not on PATH (no npx fetch)', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-rg', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard'],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 1);
  assert.match(stderr, /rationguard not found on PATH/);
  assert.match(stderr, /--rationguard-bin=/);
  assert.equal(stubs.log('npx'), '', 'npx must never be invoked for rationguard');
  // Resolved before any tmux side effect: no session was created.
  assert.equal(stubs.log('tmux'), '', 'tmux must not run when rationguard is missing');
});

test('--rationguard-bin runs the operator-chosen command verbatim', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'npx'] });
  const { code, stderr } = runAttach(
    ['agent-rgb', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard',
      '--rationguard-bin=npx --yes @hivecommons/rationguard@0.11.0'],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 0);
  assert.match(stderr, /Starting rationguard watcher/);
  assert.match(stubs.log('npx'), /^--yes @hivecommons\/rationguard@0\.11\.0 watch agent-rgb /m);
});

test('a rationguard that cannot be spawned exits non-zero with a clear error', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', '/nonexistent/rg'] });
  const { code, stderr } = runAttach(
    ['agent-enoent', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard', '--rationguard-bin=/nonexistent/rg'],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 1);
  assert.match(stderr, /Failed to start rationguard/);
});

test('the rationguard exit code is propagated', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  writeStub(stubs.dir, 'rationguard', '#!/bin/sh\nexit 3\n');
  const { code, stderr } = runAttach(
    ['agent-exit', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard', `--rationguard-bin=${stubs.dir}/rationguard`],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 3);
  assert.match(stderr, /rationguard watcher for agent-exit exited with status 3/);
});

test('a rationguard killed by a signal is reported', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  writeStub(stubs.dir, 'rationguard', '#!/bin/sh\nkill -KILL $$\n');
  const { code, stderr } = runAttach(
    ['agent-killed', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard', `--rationguard-bin=${stubs.dir}/rationguard`],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 1);
  assert.match(stderr, /rationguard watcher for agent-killed was killed by SIGKILL/);
});

test('PLUK_RATIONGUARD_BIN is honoured when rationguard is not on PATH', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-rge', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard'],
    stubs,
    { PLUK_RATIONGUARD_BIN: `${stubs.dir}/rationguard` },
  );
  assert.equal(code, 0);
  assert.match(stderr, /Starting rationguard watcher/);
  assert.match(stubs.log('rationguard'), /^watch agent-rge /m);
  assert.equal(stubs.log('npx'), '');
});

test('resolveRationguardBin prefers the explicit override over PATH and env', () => {
  assert.equal(resolveRationguardBin('/opt/rg', { PLUK_RATIONGUARD_BIN: '/env/rg' }, () => '/path/rg'), '/opt/rg');
  assert.equal(resolveRationguardBin(undefined, { PLUK_RATIONGUARD_BIN: '/env/rg' }, () => '/path/rg'), '/env/rg');
  assert.equal(resolveRationguardBin('  ', {}, () => '/path/rg'), "'/path/rg'");
  assert.throws(() => resolveRationguardBin(undefined, {}, () => ''), /rationguard not found on PATH/);
});

test('resolveRationguardBin validates an explicit override with the same lookup', () => {
  const seen = [];
  const lookup = c => { seen.push(c); return c[0] === 'npx' ? '/bin/npx' : ''; };
  assert.equal(resolveRationguardBin('npx --yes rationguard@1', {}, lookup), 'npx --yes rationguard@1');
  assert.deepEqual(seen, [['npx']]);
  assert.throws(() => resolveRationguardBin('/nope/rg', {}, lookup), /not found or not executable/);
  assert.throws(() => resolveRationguardBin(undefined, { PLUK_RATIONGUARD_BIN: 'missing-rg' }, lookup), /not found or not executable/);
});

test('attach --rationguard-bin with a missing binary fails before any tmux call', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-bad', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard', '--rationguard-bin=/nonexistent/rg'],
    stubs,
    { PLUK_RATIONGUARD_BIN: undefined },
  );
  assert.equal(code, 1);
  assert.match(stderr, /not found or not executable/);
  assert.equal(stubs.log('tmux'), '', 'tmux must not run when the override is invalid');
});

// --- detectTerminal / resolveTmuxPath fallbacks --------------------------------------

test('a missing TERM_PROGRAM opens Terminal on macOS and prints the plain attach hint elsewhere', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const { code, stderr } = runAttach(
    ['agent-nt', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
    { TERM_PROGRAM: undefined },
  );
  assert.equal(code, 0);
  if (process.platform === 'darwin') {
    assert.match(stderr, /Opened Terminal window attached to tmux session: agent-nt/);
    const call = stubs.log('osascript');
    assert.match(call, /tell application "Terminal" to do script/);
    assert.ok(call.includes(`attach -t '=agent-nt:'`), call);
  } else {
    assert.match(stderr, /To interact with the agent: tmux attach -t agent-nt/);
    assert.equal(stubs.log('osascript'), '', 'osascript must not run off-mac');
  }
});

test('resolveTmuxPath falls back to a bare tmux when `which tmux` fails', () => {
  const stubs = makeStubs({ which: ['pluk', 'rationguard'] });
  const { code, stderr } = runAttach(
    ['agent-wt', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
  );
  assert.equal(code, 0);
  if (process.platform === 'darwin') {
    // darwin opens a Terminal window; the fallback shows up as the bare
    // `tmux` in the osascript attach command instead of a resolved path.
    assert.match(stderr, /Opened Terminal window attached to tmux session: agent-wt/);
    const call = stubs.log('osascript');
    assert.ok(call.includes(`'tmux' attach -t '=agent-wt:'`), call);
  } else {
    assert.match(stderr, /To interact with the agent: tmux attach -t agent-wt/);
  }
});

// --- attach() option defaults --------------------------------------------------------

test('attach() defaults the cli to claude when the option is omitted', () => {
  // cli.js always passes a cli (flags.cli ?? 'claude'), so the option-level
  // default is only reachable through a direct attach() call.
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  const script = `import { attach } from ${JSON.stringify(ATTACH)};
attach({ session: 'agent-def', runDir: ${JSON.stringify(runDir)}, noOpen: true });`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 15000,
    env: { ...process.env, PATH: `${stubs.dir}:${process.env.PATH}` },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /Starting claude: 'claude'/);
});

test('--dir sets the tmux new-session working directory', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const workDir = mkdtempSync(join(scratch, 'work-'));
  const { code } = runAttach(
    ['agent-wd', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', `--dir=${workDir}`],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stubs.log('tmux'), new RegExp(`new-session -d -s agent-wd -c ${workDir}`));
});

test('--dir rejects a missing path before any tmux new-session', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-nodir', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', `--dir=${join(scratch, 'does-not-exist')}`],
    stubs,
  );
  assert.equal(code, 1);
  assert.match(stderr, /--dir is not a directory/);
  assert.doesNotMatch(stubs.log('tmux'), /new-session/);
});

test('--dir= (empty) is rejected instead of silently using cwd (#433)', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-emptydir', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', '--dir='],
    stubs,
  );
  assert.equal(code, 2);
  assert.match(stderr, /--dir requires a non-empty value/);
  assert.doesNotMatch(stubs.log('tmux'), /new-session/);
});

test('--dir rejects a regular file before any tmux new-session', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const file = join(scratch, 'not-a-dir.txt');
  writeFileSync(file, 'x');
  const { code, stderr } = runAttach(
    ['agent-filedir', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', `--dir=${file}`],
    stubs,
  );
  assert.equal(code, 1);
  assert.match(stderr, /--dir is not a directory/);
  assert.doesNotMatch(stubs.log('tmux'), /new-session/);
});

test('attach() builds the CLI command before new-session so a bad --cli-args leaves no tmux session (#372)', () => {
  // cli.js pre-validates --cli-args, so the CLI-level test cannot tell whether
  // attach() itself still orders buildCliCommand() before tmux new-session.
  // Call attach() directly to pin that ordering: has-session is the only tmux
  // call allowed before the throw, and no new-session/pipe-pane may follow.
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  const script = `import { attach } from ${JSON.stringify(ATTACH)};
attach({ session: 'agent-badargs', runDir: ${JSON.stringify(runDir)}, noOpen: true, cliArgs: "--model 'unterminated" });`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 15000,
    env: { ...process.env, PATH: `${stubs.dir}:${process.env.PATH}` },
  });
  assert.notEqual(res.status, 0, 'attach() must throw on an unterminated quote');
  assert.match(res.stderr, /Unterminated quote in command arguments/);
  const tmuxCalls = stubs.log('tmux').trim().split('\n').filter(Boolean);
  assert.deepEqual(tmuxCalls, ['has-session -t =agent-badargs:'],
    'only the existence probe may run before the command is validated');
});

// The CLI validates --backend itself, so only a programmatic caller reaches this.
test('attach() rejects an unknown session backend', () => {
  assert.throws(
    () => attach({ session: 'agent-backend', backend: 'screen', runDir: makeRunDir(), noOpen: true }),
    /unknown session backend "screen" \(want tmux or libghostty\)/,
  );
});
