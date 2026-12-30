// Orchestration tests for src/attach.ts — the branches cli.test.js's single
// happy-path attach run never reaches (previously 56.6% line coverage):
//   - existing-session path, incl. the --dangerous "already exists" warning
//   - --dangerous with a CLI that has no known auto-flag
//   - pluk binary resolution: npx fallback (hit and miss)
//   - rationguard branch: pgrep/kill of stale watchers, watcher spawn args,
//     SIGINT forwarding to the spawned watcher
//   - openTmuxInNewWindow: iTerm2/Terminal osascript paths (+ AppleScript
//     string escaping) and the plain-hint fallback
//   - final `tmux attach` (success and detached-session catch)
//   - splitShellWords backslash escaping
// Each test spawns dist/cli.js with a per-test stub-bin directory on PATH,
// the same pattern cli.test.js uses.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createAttachHarness } from './helpers/attach-stubs.js';
import { openInNewWindow, resolvePlukBin, splitShellWords } from '../dist/attach.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const pkgVersion = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8')).version;
const scratch = mkdtempSync(join(tmpdir(), 'pluk-attach-'));
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// --- rationguard flag validation ---------------------------------------------------

// An empty --rebuttal= is rejected centrally by parseArgs (test/cli-flag-contract.test.js).
for (const rebuttal of ['auto', 'SEND', 'true']) {
  for (const rationguard of [false, true]) {
    test(`attach rejects --rebuttal=${rebuttal} with rationguard=${rationguard} before touching tmux`, () => {
      const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
      const { code, stderr } = runAttach([
        'invalid-rebuttal', `--run-dir=${makeRunDir()}`, '--no-open',
        ...(rationguard ? ['--rationguard'] : []), `--rebuttal=${rebuttal}`,
      ], stubs);
      assert.equal(code, 2);
      assert.match(stderr, /--rebuttal must be one of: log, send/);
      assert.equal(stubs.log('tmux'), '', 'validation must precede all tmux calls');
      assert.equal(stubs.log('rationguard'), '', 'invalid values must not reach rationguard');
    });
  }
}

for (const flags of [
  ['--rebuttal=log'],
  ['--rebuttal=send'],
  ['--rationguard-bin=missing-command'],
  ['--rebuttal=send', '--rationguard-bin=missing-command'],
]) {
  test(`attach warns and continues without a watcher for orphaned ${flags.join(' ')}`, () => {
    const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
    const { code, stderr } = runAttach([
      'orphaned-flags', `--run-dir=${makeRunDir()}`, '--no-open', ...flags,
    ], stubs);
    assert.equal(code, 0);
    assert.deepEqual(
      stderr.split('\n').filter(line => line.startsWith('Warning:') && !line.startsWith('Warning: capture for ')),
      flags.map(flag => `Warning: ${flag.split('=')[0]} is ignored without --rationguard`),
    );
    assert.match(stubs.log('tmux'), /^new-session /m);
    assert.match(stubs.log('tmux'), /^pipe-pane /m);
    assert.equal(stubs.log('rationguard'), '', 'orphaned flags must not start a watcher');
  });
}

for (const rebuttal of ['log', 'send']) {
  test(`attach forwards --rebuttal=${rebuttal} with --rationguard without warnings`, () => {
    const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
    const { code, stderr } = runAttach([
      'valid-rebuttal', `--run-dir=${makeRunDir()}`, '--no-open',
      '--rationguard', '--rationguard-bin=rationguard', `--rebuttal=${rebuttal}`,
    ], stubs);
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /Warning:/);
    assert.match(stubs.log('rationguard'), new RegExp(`^watch valid-rebuttal .*--rebuttal=${rebuttal}(?: |$)`, 'm'));
  });
}

// The pipe-pane shell runs in the tmux server's cwd, not the attaching shell's.
for (const source of ['--run-dir', 'PLUK_RUN_DIR']) {
  test(`attach pins a relative ${source} to an absolute path in the pipe-pane command`, () => {
    const stubs = makeStubs({ which: ['tmux', 'pluk'] });
    const runDir = makeRunDir();
    const rel = relative(process.cwd(), runDir);
    const flag = source === '--run-dir';
    const { code } = runAttach(
      ['relative-run-dir', '--no-open', ...(flag ? [`--run-dir=${rel}`] : [])],
      stubs,
      flag ? {} : { PLUK_RUN_DIR: rel },
    );
    assert.equal(code, 0);
    const pipe = stubs.log('tmux').split('\n').find(line => line.startsWith('pipe-pane '));
    assert.ok(pipe.includes(`PLUK_RUN_DIR='${runDir}'`), pipe);
    assert.ok(pipe.includes(`>> '${join(runDir, 'logs', 'relative-run-dir.jsonl')}'`), pipe);
  });
}

test('fresh session wires pipe-pane before send-keys so start-up output is captured', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code } = runAttach(['order-check', `--run-dir=${makeRunDir()}`, '--no-open'], stubs);
  assert.equal(code, 0);
  const lines = stubs.log('tmux').split('\n');
  const newSession = lines.findIndex(l => l.startsWith('new-session '));
  const pipePane = lines.findIndex(l => l.startsWith('pipe-pane '));
  const startCli = lines.findIndex(l => l.startsWith('send-keys ') && /Enter$/.test(l));
  assert.ok(newSession >= 0 && pipePane >= 0 && startCli >= 0, `missing tmux calls: ${lines.join('\n')}`);
  assert.ok(newSession < pipePane, 'new-session must precede pipe-pane');
  assert.ok(pipePane < startCli, 'pipe-pane must precede the send-keys that starts the CLI');
});

// Guards the wiring bound end-to-end: attach's first wiring call is bounded
// at the seam's default, so a wedged tmux server — one that accepts the
// socket but never answers — fails the attach with ETIMEDOUT instead of
// hanging it forever and leaving a half-wired session (#576). The bound is
// shrunk via PLUK_TMUX_QUERY_TIMEOUT_MS so the test does not wait out the
// 5 s production default, whose value test/timeout-env-overrides.test.js
// pins (#823); runAttach caps the child at 15 s, so a dropped bound still
// surfaces here as a timeout kill, not a green run.
test('a wedged tmux server fails attach with ETIMEDOUT instead of hanging it', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'], tmuxHangs: true });
  const { code, stderr } = runAttach(['agent-w', `--run-dir=${makeRunDir()}`, '--no-open'], stubs, {
    PLUK_TMUX_QUERY_TIMEOUT_MS: '250',
  });
  assert.equal(code, 1);
  assert.match(stderr, /ETIMEDOUT/);
  assert.doesNotMatch(stubs.log('tmux'), /^new-session /m, 'the wedged server must fail attach before any session is created');
});

test('attach fails the pipe-pane size guard before creating the tmux session', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(['size-guard', `--run-dir=${makeRunDir()}`, '--no-open'], stubs, {
    PLUK_LOG_MAX_BYTES: '9'.repeat(8200),
  });
  assert.notEqual(code, 0);
  assert.match(stderr, /pipe-pane command is \d+ bytes/);
  assert.match(stderr, /PLUK_LOG_MAX_BYTES \/ PLUK_LOG_KEEP_LINES/);
  assert.doesNotMatch(stubs.log('tmux'), /^new-session /m, 'new-session must not run');
});

test('attach rejects unterminated quote in --cli-args before creating tmux session', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach([
    'bad-args', `--run-dir=${makeRunDir()}`, '--no-open',
    "--cli-args=--model 'unterminated",
  ], stubs);
  assert.equal(code, 2);
  assert.match(stderr, /Unterminated quote/);
  assert.equal(stubs.log('tmux'), '', 'validation must precede all tmux calls');
});

test('attach rejects unterminated quote in --command as a usage error before any tmux call', () => {
  // The preflight loop in cmdAttach covers both --command and --cli-args; the
  // test above only reaches the --cli-args arm, so dropping 'command' from the
  // loop went unnoticed. Pin the --command arm independently.
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach([
    'bad-cmd', `--run-dir=${makeRunDir()}`, '--no-open',
    "--command=claude --model 'unterminated",
  ], stubs);
  assert.equal(code, 2);
  assert.match(stderr, /--command: Unterminated quote/);
  assert.equal(stubs.log('tmux'), '', 'validation must precede all tmux calls');
});

// --- existing-session path ---------------------------------------------------------

test('attach to an existing session skips create/send-keys and warns about --dangerous', () => {
  const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-e', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Attaching to existing tmux session: agent-e/);
  assert.match(stderr, /--dangerous was set but session already exists/);
  assert.match(stderr, /--dangerously-skip-permissions/);
  const tmuxCalls = stubs.log('tmux');
  assert.ok(!tmuxCalls.includes('new-session'), `unexpected create: ${tmuxCalls}`);
  assert.ok(!tmuxCalls.includes('send-keys'), `unexpected send-keys: ${tmuxCalls}`);
});

test('attach to an existing goose session with --dangerous warns and hints GOOSE_MODE=auto restart', () => {
  const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-g', '--cli=goose', `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /--dangerous was set but session already exists\. The CLI may not have GOOSE_MODE=auto enabled/);
  // buildCliCommand shell-quotes each argv token, so the hint body is `GOOSE_MODE=auto 'goose' 'session'`.
  const hint = stderr.split('\n').find(l => l.startsWith('To restart with permissions skipped:'));
  assert.ok(hint, `missing restart hint in: ${stderr}`);
  assert.match(hint, /send-keys -t '=agent-g:' -- 'GOOSE_MODE=auto .*goose.* .*session.*' Enter$/);
  assert.doesNotMatch(stderr, /--non-interactive/);
  const tmuxCalls = stubs.log('tmux');
  assert.ok(!tmuxCalls.includes('new-session'), `unexpected create: ${tmuxCalls}`);
  assert.ok(!tmuxCalls.includes('send-keys'), `unexpected send-keys: ${tmuxCalls}`);
});

test('attach to an existing session with --dangerous and --cli-args includes --cli-args in the restart hint', () => {
  const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-x', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous', '--cli-args=--model opus'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /--dangerous was set but session already exists\. The CLI may not have --dangerously-skip-permissions enabled/);
  const hint = stderr.split('\n').find(l => l.startsWith('To restart with permissions skipped:'));
  assert.ok(hint, `missing restart hint in: ${stderr}`);
  assert.match(hint, /--model/);
  assert.match(hint, /opus/);
  assert.match(hint, /--dangerously-skip-permissions/);
  const tmuxCalls = stubs.log('tmux');
  assert.ok(!tmuxCalls.includes('new-session'), `unexpected create: ${tmuxCalls}`);
  assert.ok(!tmuxCalls.includes('send-keys'), `unexpected send-keys: ${tmuxCalls}`);
});

test('re-attaching to an existing session replaces the pipe instead of toggling it off with -o', () => {
  const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-r', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Attaching to existing tmux session: agent-r/);
  assert.match(stderr, /Attaching pluk pipe-pane: claude/);
  const pipeCall = stubs.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(pipeCall, 'pipe-pane should run on the existing-session path');
  assert.match(pipeCall, /^pipe-pane -t =agent-r: PLUK_RUN_DIR=/);
  // tmux `pipe-pane -o` only opens a pipe when none exists and closes an
  // existing one otherwise, so on a second attach it would silently stop
  // event logging. The pipe command must be passed without -o.
  assert.ok(!/ -o /.test(pipeCall), `pipe-pane must not use the -o toggle: ${pipeCall}`);
});

test('attach forwards PLUK_LOG_MAX_BYTES/PLUK_LOG_KEEP_LINES to the pipe-pane watcher only when set', () => {
  // pipe-pane runs under the tmux server's environment, not attach's, so the
  // rotation limits only reach the watcher if they are on the command line.
  const set = makeStubs({ which: ['tmux', 'pluk'] });
  const withLimits = runAttach(
    ['agent-l', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'],
    set,
    { PLUK_LOG_MAX_BYTES: '1000', PLUK_LOG_KEEP_LINES: '10' },
  );
  assert.equal(withLimits.code, 0, withLimits.stderr);
  const pipeCall = set.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(pipeCall, 'pipe-pane should run');
  assert.match(pipeCall, /^pipe-pane -t =agent-l: PLUK_RUN_DIR='[^']*' PLUK_LOG_MAX_BYTES='1000' PLUK_LOG_KEEP_LINES='10' '[^']*pluk' watch /);

  const unset = makeStubs({ which: ['tmux', 'pluk'] });
  const withoutLimits = runAttach(
    ['agent-u', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'],
    unset,
    { PLUK_LOG_MAX_BYTES: undefined, PLUK_LOG_KEEP_LINES: undefined },
  );
  assert.equal(withoutLimits.code, 0, withoutLimits.stderr);
  const bareCall = unset.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(bareCall, 'pipe-pane should run');
  assert.doesNotMatch(bareCall, /PLUK_LOG_/);
});

test('attach forwards the watcher-relevant timeout knobs to the pipe-pane watcher only when set', () => {
  // The watcher's capture polls read PLUK_CONTROL_CALL_TIMEOUT_MS (per
  // control request) and PLUK_TMUX_QUERY_TIMEOUT_MS (tmux queries) in its
  // own process, so an operator shortening the bounds in the attaching
  // shell only reaches the watcher through the command line. PLUK_CONTROL_
  // TIMEOUT_MS (batch helper the watcher never spawns) and PLUK_VERIFY_
  // TIMEOUT_MS (read by attach itself) must stay unforwarded.
  const set = makeStubs({ which: ['tmux', 'pluk'] });
  const withBounds = runAttach(
    ['agent-t', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'],
    set,
    {
      PLUK_LOG_MAX_BYTES: undefined,
      PLUK_LOG_KEEP_LINES: undefined,
      PLUK_LOG_FORMAT: undefined,
      PLUK_CONTROL_CALL_TIMEOUT_MS: '250',
      PLUK_TMUX_QUERY_TIMEOUT_MS: '300',
      PLUK_CONTROL_TIMEOUT_MS: '400',
      PLUK_VERIFY_TIMEOUT_MS: '500',
    },
  );
  assert.equal(withBounds.code, 0, withBounds.stderr);
  const pipeCall = set.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(pipeCall, 'pipe-pane should run');
  assert.match(pipeCall, /^pipe-pane -t =agent-t: PLUK_RUN_DIR='[^']*' PLUK_CONTROL_CALL_TIMEOUT_MS='250' PLUK_TMUX_QUERY_TIMEOUT_MS='300' '[^']*pluk' watch /);
  assert.doesNotMatch(pipeCall, /PLUK_CONTROL_TIMEOUT_MS|PLUK_VERIFY_TIMEOUT_MS|PLUK_LOG_/);

  const unset = makeStubs({ which: ['tmux', 'pluk'] });
  const withoutBounds = runAttach(
    ['agent-v', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'],
    unset,
    {
      PLUK_LOG_MAX_BYTES: undefined,
      PLUK_LOG_KEEP_LINES: undefined,
      PLUK_LOG_FORMAT: undefined,
      PLUK_CONTROL_CALL_TIMEOUT_MS: undefined,
      PLUK_TMUX_QUERY_TIMEOUT_MS: undefined,
    },
  );
  assert.equal(withoutBounds.code, 0, withoutBounds.stderr);
  const bareCall = unset.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(bareCall, 'pipe-pane should run');
  assert.doesNotMatch(bareCall, /PLUK_(LOG_|CONTROL_|TMUX_QUERY_|VERIFY_)/);
});

test('attach --dangerous with a CLI that has no auto-flag warns without --verbose and sends the bare command', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-a', '--cli=nosuchcli', `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Warning: --dangerous has no known auto-approve flag for cli=nosuchcli; starting without it/);
  assert.match(stubs.log('tmux'), /send-keys -t =agent-a: -- 'nosuchcli' Enter/);
});

test('attach --dangerous passes --yolo to gemini and --yes-always to aider', () => {
  for (const [cli, flag] of [['gemini', '--yolo'], ['aider', '--yes-always']]) {
    const stubs = makeStubs({ which: ['tmux', 'pluk'] });
    const { code, stderr } = runAttach(
      [`agent-${cli}`, `--cli=${cli}`, `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous'],
      stubs,
    );
    assert.equal(code, 0);
    assert.ok(!/no known auto-approve flag/.test(stderr), stderr);
    assert.match(stubs.log('tmux'), new RegExp(`send-keys -t =agent-${cli}: -- '${cli}' '${flag}' Enter`));
  }
});

test('attach --dangerous launches goose with GOOSE_MODE=auto and no --non-interactive', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-goose', '--cli=goose', `--run-dir=${makeRunDir()}`, '--no-open', '--dangerous'],
    stubs,
  );
  assert.equal(code, 0);
  assert.ok(!/no known auto-approve flag/.test(stderr), stderr);
  assert.match(stubs.log('tmux'), /send-keys -t =agent-goose: -- GOOSE_MODE=auto 'goose' 'session' Enter/);
  assert.ok(!/--non-interactive/.test(stubs.log('tmux')));
});

// --- pluk binary resolution --------------------------------------------------------

test('when pluk is not on PATH the npx fallback is probed and used for pipe-pane', () => {
  const stubs = makeStubs({ which: ['tmux'], npxOk: true });
  const { code, stderr } = runAttach(
    ['agent-n', `--run-dir=${makeRunDir()}`, '--no-open', '--no-raw'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Attaching pluk pipe-pane/);
  // The fallback must be pinned to this package's own version so the
  // pipe-pane never runs whatever `latest` the registry happens to serve.
  const spec = `@hivecommons/pluk@${pkgVersion}`;
  assert.match(stubs.log('npx'), new RegExp(`--yes ${spec.replace(/[.@/]/g, '\\$&')} version`));
  assert.ok(!stubs.log('npx').includes('--yes @hivecommons/pluk version'), stubs.log('npx'));
  const pipeCall = stubs.log('tmux').split('\n').find(l => l.startsWith('pipe-pane'));
  assert.ok(pipeCall.includes(`'npx' '--yes' '${spec}' watch 'agent-n'`), pipeCall);
  assert.ok(!pipeCall.includes('--include-raw'), `--no-raw ignored: ${pipeCall}`);
});

test('when pluk and the npx fallback are both unavailable, pipe-pane is skipped with a warning', () => {
  const stubs = makeStubs({ which: ['tmux'], npxOk: false });
  const { code, stderr } = runAttach(
    ['agent-m', `--run-dir=${makeRunDir()}`, '--no-open'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /pluk binary not found, skipping pipe-pane/);
  assert.match(stderr, /npm install -g @hivecommons\/pluk/);
  assert.ok(!stubs.log('tmux').includes('pipe-pane'), 'pipe-pane should not run');
});

// The probe runs during attach whenever pluk is not on PATH; a stalled
// registry or network must not hang the attach indefinitely (#576).
test('resolvePlukBin abandons a stalled npx probe instead of hanging attach', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-npx-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'npx'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'npx'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    const started = Date.now();
    assert.equal(resolvePlukBin(50, () => ''), '');
    assert.ok(Date.now() - started < 10_000, 'the stalled probe must be abandoned, not waited out');
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- rationguard branch ------------------------------------------------------------

test('--rationguard kills stale watchers and spawns rationguard with rebuttal/verbose flags', () => {
  const stubs = makeStubs({
    which: ['tmux', 'pluk', 'rationguard'],
    pgrepPids: '11111\n22222',
  });
  const runDir = makeRunDir();
  const { code, stderr } = runAttach(
    ['agent-r', '--cli=claude', `--run-dir=${runDir}`, '--no-open',
     '--rationguard', '--rebuttal=log', '--verbose'],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /killing 2 existing rationguard watcher\(s\) for agent-r/);
  // The stub records the PIDs it actually reported (shifted off the attach
  // process's PID on collision, #756); the reap must have killed exactly those.
  assert.equal(stubs.log('kill').trim(), stubs.log('pgrep-pids').trim());
  // The reap must only ever see the invoking user's processes (#322).
  const pgrepCalls = stubs.log('pgrep').trim().split('\n');
  assert.ok(pgrepCalls.length >= 1, 'pgrep should have run');
  for (const call of pgrepCalls) {
    assert.ok(
      call.startsWith(`-u ${process.getuid()} -f `),
      `pgrep must be scoped to uid ${process.getuid()}: ${call}`,
    );
  }
  assert.match(stderr, /Starting rationguard watcher in this terminal/);
  assert.equal(
    stubs.log('rationguard').trim(),
    `watch agent-r --run-dir=${runDir} --cli=claude --rebuttal=log --verbose`,
  );
});

test('--rationguard keeps attaching when a stale watcher PID vanished before kill', () => {
  const stubs = makeStubs({
    which: ['tmux', 'pluk', 'rationguard'],
    pgrepPids: '11111\n22222',
    killFailPid: '11111',
  });
  const runDir = makeRunDir();
  const { code, stderr } = runAttach(
    ['agent-v', `--run-dir=${runDir}`, '--no-open', '--rationguard', '--verbose'],
    stubs,
  );
  assert.equal(code, 0);
  assert.equal(stubs.log('kill').trim(), stubs.log('pgrep-pids').trim(), 'remaining PIDs are still reaped');
  const vanished = stubs.log('pgrep-pids').trim().split('\n')[0];
  assert.match(stderr, new RegExp(`watcher ${vanished} already exited`));
  assert.match(stderr, /Starting rationguard watcher in this terminal/);
  assert.match(stubs.log('rationguard'), /^watch agent-v /m);
});

test('--rationguard warns and keeps attaching when a stale watcher cannot be killed', () => {
  const stubs = makeStubs({
    which: ['tmux', 'pluk', 'rationguard'],
    pgrepPids: '11111\n22222',
    killDenyPid: '11111',
  });
  const runDir = makeRunDir();
  const { code, stderr } = runAttach(
    ['agent-p', `--run-dir=${runDir}`, '--no-open', '--rationguard', '--verbose'],
    stubs,
  );
  assert.equal(code, 0);
  assert.equal(stubs.log('kill').trim(), stubs.log('pgrep-pids').trim(), 'remaining PIDs are still reaped');
  const denied = stubs.log('pgrep-pids').trim().split('\n')[0];
  assert.match(stderr, new RegExp(`Warning: could not kill stale rationguard watcher ${denied}; continuing`));
  assert.doesNotMatch(stderr, new RegExp(`watcher ${denied} already exited`));
  assert.match(stderr, /Starting rationguard watcher in this terminal/);
  assert.match(stubs.log('rationguard'), /^watch agent-p /m);
});

test('--rationguard without --no-open on a non-mac terminal prints the plain attach hint', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const { code, stderr } = runAttach(
    ['agent-u', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
  );
  assert.equal(code, 0);
  if (process.platform === 'darwin') {
    // An unrecognised TERM_PROGRAM still opens Terminal.app on macOS.
    assert.match(stderr, /Opened Terminal window attached to tmux session: agent-u/);
    assert.match(stubs.log('osascript'), /tell application "Terminal" to do script/);
  } else {
    assert.match(stderr, /To interact with the agent: tmux attach -t agent-u/);
    assert.equal(stubs.log('osascript'), '', 'osascript must not run off-mac');
  }
});

test('SIGINT while the rationguard watcher runs kills it and exits 0', async () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'], rgSleep: 10 });
  const child = spawn(
    process.execPath,
    [CLI, 'attach', 'agent-s', `--run-dir=${makeRunDir()}`, '--no-open', '--rationguard'],
    {
      encoding: 'utf-8',
      env: { ...process.env, PATH: `${stubs.dir}:${process.env.PATH}`, TERM_PROGRAM: '' },
    },
  );
  let out = '';
  child.stderr.on('data', d => { out += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`watcher never started; got: ${out}`)), 10000);
    child.stderr.on('data', () => {
      if (out.includes('Ctrl+C to stop')) {
        clearTimeout(timer);
        // Give the sleep-based stub a moment to be spawned before interrupting.
        setTimeout(resolve, 200);
      }
    });
  });
  const exitCode = await new Promise(resolve => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.on('exit', code => resolve(code));
    child.kill('SIGINT');
  });
  assert.equal(exitCode, 0);
});

// --- openTmuxInNewWindow (osascript) -------------------------------------------------

test('iTerm2 window is opened via osascript with the attach command quoted for AppleScript', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const { code, stderr } = runAttach(
    ['agent-i', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
    { TERM_PROGRAM: 'iTerm.app' },
  );
  assert.equal(code, 0);
  assert.match(stderr, /Opened iTerm2 window attached to tmux session: agent-i/);
  const call = stubs.log('osascript');
  assert.match(call, /tell application "iTerm2" to create window/);
  // appleScriptString must escape the double quotes around the shell-quoted command
  assert.ok(call.includes(`attach -t '=agent-i:'`), call);
});

test('Apple_Terminal window is opened via osascript do script', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const { code, stderr } = runAttach(
    ['agent-t', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
    { TERM_PROGRAM: 'Apple_Terminal' },
  );
  assert.equal(code, 0);
  assert.match(stderr, /Opened Terminal window attached to tmux session: agent-t/);
  assert.match(stubs.log('osascript'), /tell application "Terminal" to do script/);
});

test('Apple_Terminal osascript failure falls back to the plain attach hint', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'], osascriptOk: false });
  const { code, stderr } = runAttach(
    ['agent-tf', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
    { TERM_PROGRAM: 'Apple_Terminal' },
  );
  assert.equal(code, 0);
  assert.ok(!stderr.includes('Opened Terminal window'), stderr);
  assert.match(stderr, /could not open a Terminal window: execution error: Not authorized/);
  assert.match(stderr, /To interact with the agent: tmux attach -t agent-tf/);
});

test('osascript failure falls back to the plain attach hint', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'], osascriptOk: false });
  const { code, stderr } = runAttach(
    ['agent-f', `--run-dir=${makeRunDir()}`, '--rationguard'],
    stubs,
    { TERM_PROGRAM: 'iTerm.app' },
  );
  assert.equal(code, 0);
  assert.ok(!stderr.includes('Opened iTerm2 window'), stderr);
  assert.match(stderr, /could not open a iTerm2 window: execution error: Not authorized/);
  assert.match(stderr, /To interact with the agent: tmux attach -t agent-f/);
});

// The osascript window opener was the last unbounded external call in the
// attach wiring path (#805): macOS can hold the Apple event while the
// Automation permission dialog waits for the user, and an unresponsive
// terminal app may never accept it — a hang with no signal at all, before
// the rationguard watcher is spawned. The production default (60 s, like
// the npx probe's bound) is far above runAttach's 15 s cap, so the bound is
// exercised directly at openInNewWindow's timeoutMs seam: an opener that
// never answers must be abandoned with the warning (its reason naming the
// timeout, since a killed osascript carries neither stderr nor an exit
// status) and the plain hint, so attach goes on to start the watcher.
for (const [termProgram, terminal] of [['iTerm.app', 'iTerm2'], ['Apple_Terminal', 'Terminal']]) {
  test(`a ${terminal} window opener that never answers is abandoned with a timeout warning, not a hang`, { timeout: 10_000 }, () => {
    const stubs = makeStubs({ osascriptHangs: true });
    const lines = [];
    const realError = console.error;
    console.error = msg => { lines.push(String(msg)); };
    const prevPath = process.env.PATH;
    const prevTermProgram = process.env.TERM_PROGRAM;
    process.env.PATH = `${stubs.dir}:${process.env.PATH}`;
    process.env.TERM_PROGRAM = termProgram;
    try {
      const startedAt = Date.now();
      openInNewWindow('agent-h', 'tmux', `tmux attach -t '=agent-h:'`, 'tmux attach -t agent-h', 500);
      assert.ok(Date.now() - startedAt < 9000, 'the window opener must be abandoned, not waited on');
      assert.match(
        stubs.log('osascript'),
        terminal === 'iTerm2' ? /create window with default profile/ : /tell application "Terminal" to do script/,
        'the hanging osascript stub was reached',
      );
      const all = lines.join('\n');
      assert.match(all, new RegExp(`could not open a ${terminal} window: osascript did not answer within 0\\.5 s`));
      assert.match(all, /pending Automation permission dialog/);
      assert.match(all, /To interact with the agent: tmux attach -t agent-h/);
      assert.ok(!lines.some(line => line.includes('Opened')), 'no window may be reported opened');
    } finally {
      process.env.PATH = prevPath;
      process.env.TERM_PROGRAM = prevTermProgram;
      console.error = realError;
    }
  });
}

// --- final tmux attach -------------------------------------------------------------

test('without --no-open and without rationguard, attach execs tmux attach', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-o', `--run-dir=${makeRunDir()}`],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Attaching to tmux session\.\.\./);
  assert.match(stubs.log('tmux'), /^attach -t =agent-o:$/m);
  assert.ok(!stderr.includes('Session detached'), stderr);
});

test('a failing tmux attach is caught and prints the reattach hint', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'], tmuxAttachOk: false });
  const { code, stderr } = runAttach(
    ['agent-d', `--run-dir=${makeRunDir()}`],
    stubs,
  );
  assert.equal(code, 0);
  assert.match(stderr, /Session detached\. To reattach: tmux attach -t agent-d/);
});

// --- splitShellWords escaping ------------------------------------------------------

test('splitShellWords honors backslash escapes outside single quotes', () => {
  assert.deepEqual(splitShellWords('a\\ b c'), ['a b', 'c']);
  assert.deepEqual(splitShellWords('"a\\"b"'), ['a"b']);
  assert.deepEqual(splitShellWords("'a\\b'"), ['a\\b']);
  // trailing backslash is preserved literally
  assert.deepEqual(splitShellWords('x\\'), ['x\\']);
});

test('splitShellWords keeps backslashes before ordinary characters inside double quotes', () => {
  assert.deepEqual(splitShellWords('"a\\q"'), ['a\\q']);
  assert.deepEqual(splitShellWords('"C:\\Users\\me"'), ['C:\\Users\\me']);
  assert.deepEqual(splitShellWords('"\\d+"'), ['\\d+']);
  assert.deepEqual(splitShellWords('"a\\\\b"'), ['a\\b']);
  assert.deepEqual(splitShellWords('"$x\\$y"'), ['$x$y']);
});

test('splitShellWords treats backslash-newline as a line continuation', () => {
  assert.deepEqual(splitShellWords('x\\\ny'), ['xy']);
  assert.deepEqual(splitShellWords('"x\\\ny"'), ['xy']);
  assert.deepEqual(splitShellWords('a \\\n b'), ['a', 'b']);
  assert.deepEqual(splitShellWords('\\\n'), []);
  // single quotes keep both characters literally
  assert.deepEqual(splitShellWords("'x\\\ny'"), ['x\\\ny']);
});

for (const [flag, text] of [
  ['--command=claude', /--command was set but session already exists; the running CLI was not restarted/],
  ['--cli-args=--model opus', /--cli-args was set but session already exists; the running CLI was not restarted/],
  ['--dir=/', /--dir was set but session already exists; the working directory of the existing session was not changed/],
]) {
  test(`attach to an existing session warns that ${flag.split('=')[0]} is ignored`, () => {
    const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
    const { code, stderr } = runAttach(['agent-ign', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', flag], stubs);
    assert.equal(code, 0);
    assert.match(stderr, text);
  });
}

test('attach to an existing session without --command/--cli-args/--dir emits no ignored-flag warning', () => {
  const stubs = makeStubs({ hasSession: true, which: ['tmux', 'pluk'] });
  const { stderr } = runAttach(['agent-noign', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open'], stubs);
  assert.doesNotMatch(stderr, /but session already exists/);
});

test('attach to a new session does not warn about --command/--cli-args/--dir', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const { code, stderr } = runAttach(
    ['agent-newok', '--cli=claude', `--run-dir=${makeRunDir()}`, '--no-open', '--command=claude', '--cli-args=--x', '--dir=/'],
    stubs,
  );
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /but session already exists/);
});
