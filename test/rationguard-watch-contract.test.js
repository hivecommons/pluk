// Contract test for the rationguard watcher command line (#832). attach
// spawns the watcher with `rationguardWatcherArgs`, and three matchers read
// that same line as `pgrep -f` renders it: attach's stale-watcher reap
// pattern (with and without a run-dir scope), `runDirArgPattern`, and the
// `sessions.ts` fallback signature that vetoes a false "0 watchers". Each of
// those used to be tested against its own hand-written literals, so
// reordering or reshaping the spawn kept every test green while the reap
// silently stopped finding the watchers attach itself had spawned — the
// duplicate-watcher class of #260 and #750. This test builds the line
// through attach's own builder and asserts every matcher still matches it,
// the way test/patterns.test.js ties the inline builtin patterns to the
// bundled pattern files.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  rationguardWatcherArgs,
  rationguardWatcherPattern,
  runDirArgPattern,
  shellQuote,
} from '../dist/attach.js';
import { rationguardWatcherFallbackSignature } from '../dist/sessions.js';

// pgrep -f renders a process's cmdline with the argv joined by single spaces.
const cmdline = args => args.join(' ');

// One shape per way the spawn can vary: the default PATH-resolved bin, a
// multi-word override carrying forwarded flags, and a quoted bin path with
// spaces watching a dotted session under a run dir that contains a space.
// `defaultPrefixMatches` says whether the bare `rationguard` prefix pattern
// (what sessions counts with when PLUK_RATIONGUARD_BIN is unset) also
// matches: it does unless the bin's last word has a suffix after
// "rationguard", as an npx package spec does.
const shapes = [
  {
    name: 'default bin, no optional flags',
    rgBin: shellQuote('rationguard'),
    session: 'agent',
    runDir: '/run/pluk',
    cli: 'claude',
    defaultPrefixMatches: true,
  },
  {
    name: 'multi-word bin override with forwarded flags',
    rgBin: 'npx --yes @hivecommons/rationguard@0.11.0',
    session: 'SESSION',
    runDir: '/run/x',
    cli: 'gemini',
    rebuttal: 'log',
    verbose: true,
    rationguardArgs: ['--diagnostics=30', '--log-format=json'],
    defaultPrefixMatches: false,
  },
  {
    name: 'quoted bin path with spaces, dotted session, run dir with a space',
    rgBin: shellQuote('/opt/my tools/bin/rationguard'),
    session: 'a.b',
    runDir: '/run/a.b c',
    cli: 'codex',
    rebuttal: 'send',
    defaultPrefixMatches: true,
  },
];

test('the watcher line attach spawns matches every matcher that reads it', () => {
  for (const shape of shapes) {
    const line = cmdline(rationguardWatcherArgs(shape));
    // attach's reap, tmux scope: the session name is unique on the server.
    assert.ok(
      new RegExp(rationguardWatcherPattern(shape.session, shape.rgBin)).test(line),
      `reap pattern (tmux scope) must match the spawned line for "${shape.name}": ${line}`,
    );
    // attach's reap, control-socket scope: the session name is unique only
    // within the run dir, so the same pattern narrowed by --run-dir.
    assert.ok(
      new RegExp(rationguardWatcherPattern(shape.session, shape.rgBin, shape.runDir)).test(line),
      `reap pattern (run-dir scope) must match the spawned line for "${shape.name}": ${line}`,
    );
    // The run-dir tail on its own.
    assert.ok(
      new RegExp(runDirArgPattern(shape.runDir)).test(line),
      `runDirArgPattern must match the spawned line for "${shape.name}": ${line}`,
    );
    // sessions.ts's cannot-count veto signature.
    assert.ok(
      new RegExp(rationguardWatcherFallbackSignature(shape.session, shape.runDir)).test(line),
      `sessions fallback signature must match the spawned line for "${shape.name}": ${line}`,
    );
    // sessions.ts counting with no PLUK_RATIONGUARD_BIN override.
    const defaultPrefix = new RegExp(rationguardWatcherPattern(shape.session));
    assert.equal(
      defaultPrefix.test(line),
      shape.defaultPrefixMatches,
      `default-bin reap pattern must ${shape.defaultPrefixMatches ? 'match' : 'not match'} the spawned line for "${shape.name}": ${line}`,
    );
  }
});

test('no matcher reads another session or another run dir off the spawned line', () => {
  const line = cmdline(rationguardWatcherArgs({
    rgBin: shellQuote('rationguard'),
    session: 'a.b',
    runDir: '/run/a.b c',
    cli: 'claude',
  }));
  // A session whose name merely starts with ours, or that ours starts to
  // spell, must not be reaped or counted off this line.
  for (const other of ['a.b2', 'a.b-c', 'a', 'aXb']) {
    assert.ok(
      !new RegExp(rationguardWatcherPattern(other)).test(line),
      `pattern for session "${other}" must not match a watcher of "a.b"`,
    );
  }
  // A watcher of this session under a different run dir must survive a
  // scoped reap (the control-socket scope of #750).
  for (const other of ['/run/a.b', '/run/a.b c/d', '/run/a.b c2', '/x/run/a.b c']) {
    assert.ok(
      !new RegExp(rationguardWatcherPattern('a.b', undefined, other)).test(line),
      `run-dir scoped pattern for "${other}" must not match a watcher of "/run/a.b c"`,
    );
    assert.ok(
      !new RegExp(rationguardWatcherFallbackSignature('a.b', other)).test(line),
      `fallback signature scoped to "${other}" must not match a watcher of "/run/a.b c"`,
    );
  }
});

test('the spawned line keeps the literal shape the matchers are built around', () => {
  // The matchers anchor on `watch <session>` followed by `--run-dir=` before
  // any forwarded flag, so pin the order itself, not just the matches above:
  // a flag moved between the bin and the session, or a `--run-dir` written
  // another way, must fail here even if some matcher still matches.
  assert.deepEqual(
    rationguardWatcherArgs({
      rgBin: shellQuote('rationguard'),
      session: 'agent',
      runDir: '/run/pluk',
      cli: 'claude',
      rebuttal: 'log',
      verbose: true,
      rationguardArgs: ['--diagnostics=30'],
    }),
    ['rationguard', 'watch', 'agent', '--run-dir=/run/pluk', '--cli=claude', '--rebuttal=log', '--verbose', '--diagnostics=30'],
  );
  // A multi-word or quoted bin contributes its shell words, never the raw
  // string, so the spawned argv and the reap prefix stay one space-joined
  // line.
  assert.deepEqual(
    rationguardWatcherArgs({
      rgBin: shellQuote('/opt/my tools/bin/rationguard'),
      session: 's',
      runDir: '/run',
      cli: 'claude',
    }),
    ['/opt/my tools/bin/rationguard', 'watch', 's', '--run-dir=/run', '--cli=claude'],
  );
});
