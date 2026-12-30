// Contract test tying the rationguard watcher command line to the pgrep
// matchers that must find it again (issue #832). The spawn (src/attach.ts),
// the attach reap pattern, the `pluk sessions` count pattern and the
// sessions cannot-count veto each used to encode the command line by hand,
// and every other test asserted each side against its own literals — so
// reshaping the spawn (a flag before the session name, `--run-dir` written
// as two words) kept the suite green while the matchers silently stopped
// matching real watchers: the reap swallowed pgrep's exit 1 as "no existing
// watchers" and attach spawned a duplicate (#260, #750), and `pluk sessions`
// reported 0 watchers for a live session.
//
// This file builds the command line through attach's own code paths — a
// stubbed `pluk attach --rationguard` run for the real spawn, and the
// exported watcherCommandArgs builder for the option shapes the CLI cannot
// reach — and asserts every matcher attach and sessions use still matches
// it, in the style of the "inline builtin patterns match the bundled
// pattern files" test in patterns.test.js.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness } from './helpers/attach-stubs.js';
import {
  rationguardWatcherPattern,
  rationguardWatcherSignature,
  shellQuote,
  splitShellWords,
  watcherCommandArgs,
} from '../dist/attach.js';

const scratch = mkdtempSync(join(tmpdir(), 'pluk-watcher-contract-'));
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// Every pgrep -f matcher that must recognize a watcher pluk spawned. The
// pattern built from the spawn's own bin always applies (it is what the
// attach reap and the `pluk sessions` count run for a resolved or
// overridden bin), as does the sessions cannot-count veto, each with and
// without the run-dir scope of a control-socket session. The default-command
// pattern (`rationguard ...`, run alongside the bin pattern to catch watchers
// of the plain PATH binary) only applies when the spawned bin IS the default
// command — a custom-bin watcher is not supposed to match it.
function assertEveryMatcherMatches(cmdLine, session, bin, runDir) {
  const matchers = {
    'reap/count pattern, spawn bin': rationguardWatcherPattern(session, bin),
    'reap/count pattern, spawn bin, run-dir scoped': rationguardWatcherPattern(session, bin, runDir),
    'sessions cannot-count veto': rationguardWatcherSignature(session),
    'sessions cannot-count veto, run-dir scoped': rationguardWatcherSignature(session, runDir),
  };
  const lastBinWord = splitShellWords(bin).at(-1) ?? '';
  if (lastBinWord === 'rationguard' || lastBinWord.endsWith('/rationguard')) {
    matchers['reap/count pattern, default command'] = rationguardWatcherPattern(session);
    matchers['reap/count pattern, default command, run-dir scoped'] = rationguardWatcherPattern(session, undefined, runDir);
  }
  for (const [label, pattern] of Object.entries(matchers)) {
    assert.ok(
      new RegExp(pattern).test(cmdLine),
      `${label} no longer matches the spawned watcher command line.\n` +
        `  pattern: ${pattern}\n  command: ${cmdLine}\n` +
        'The spawn and the matchers drifted apart; update them together (see watcherCommandArgs, #832).',
    );
  }
}

// A stubbed attach run is the real spawn path: resolveRationguardBin finds
// the stub on PATH, and the stub records the argv it was spawned with. The
// kernel-visible command line pgrep matches is that argv prefixed with the
// spawned binary's own words, which the stub cannot log about itself.
function spawnedCommandLine(stubs, bin) {
  const logged = stubs.log('rationguard').trim();
  assert.notEqual(logged, '', 'the rationguard stub must have run');
  return `${splitShellWords(bin).join(' ')} ${logged}`;
}

test('the watcher spawned by attach matches every reap/count matcher (spawn contract)', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const runDir = makeRunDir();
  const session = 'agent-contract';
  const { code, stderr } = runAttach(
    [session, '--cli=claude', `--run-dir=${runDir}`, '--no-open',
     '--rationguard', '--rebuttal=log', '--verbose'],
    stubs,
  );
  assert.equal(code, 0, stderr);
  // The bin attach resolved and spawned: the which stub echoes its own
  // absolute path, and resolveRationguardBin shell-quotes it.
  const rgBin = shellQuote(join(stubs.dir, 'rationguard'));
  assertEveryMatcherMatches(spawnedCommandLine(stubs, rgBin), session, rgBin, runDir);
});

test('the watcher spawned with an explicit --rationguard-bin matches every matcher (spawn contract)', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const runDir = makeRunDir();
  const session = 'agent-explicit-bin';
  const { code, stderr } = runAttach(
    [session, `--run-dir=${runDir}`, '--no-open',
     '--rationguard', '--rationguard-bin=rationguard'],
    stubs,
  );
  assert.equal(code, 0, stderr);
  assertEveryMatcherMatches(spawnedCommandLine(stubs, 'rationguard'), session, 'rationguard', runDir);
});

// The option shapes the CLI flags cannot reach (programmatic
// AttachOptions.rationguardArgs, multi-word bins) go through the exported
// builder the spawn site itself uses.
for (const [label, shape] of Object.entries({
  'default flags': {},
  'forwarded rationguardArgs': { options: { extraArgs: ['--diagnostics', '--log-format=json'] } },
  'multi-word bin': { bin: 'npx --yes @hivecommons/rationguard@0.11.0' },
  'quoted bin path with a space': { bin: shellQuote('/opt/my tools/bin/rationguard') },
  'run dir with regex metachars': { runDir: '/run/a.b' },
  'rebuttal and verbose': { options: { rebuttal: 'send', verbose: true } },
})) {
  test(`watcherCommandArgs output matches every matcher (${label})`, () => {
    const session = 'agent-builder';
    const { bin = 'rationguard', runDir = '/run/pluk-contract', options = {} } = shape;
    const cmdLine = watcherCommandArgs(bin, session, runDir, 'claude', options).join(' ');
    assertEveryMatcherMatches(cmdLine, session, bin, runDir);
  });
}

// The contract must have teeth: this is the drift the four hand-encoded
// sites allowed (a flag moved before the session name — every existing
// literal-based test stayed green, the reap went blind). If a matcher ever
// matches this reshaped line, the tests above no longer guard anything.
test('a reshaped spawn (flag before the session name) fails the matchers', () => {
  const reshaped = ['rationguard', 'watch', '--run-dir=/run/pluk-contract', '--cli=claude', 'agent'].join(' ');
  assert.ok(!new RegExp(rationguardWatcherPattern('agent')).test(reshaped));
  assert.ok(!new RegExp(rationguardWatcherSignature('agent')).test(reshaped));
});
