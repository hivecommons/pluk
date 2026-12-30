import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMAND_FLAGS, KNOWN_FLAGS, parseArgs, parseDiagnosticsFlag, parseFilter, parseStallAfterSeconds, MAX_DIAGNOSTICS_SECONDS } from '../dist/cli-args.js';

function parseWithMockedExit(t, command, args) {
  const exit = new Error('parser exit');
  const state = { exitCode: undefined, diagnostic: '', exit };
  t.mock.method(process, 'exit', code => { state.exitCode = code; throw exit; });
  t.mock.method(console, 'error', message => { state.diagnostic += message; });
  state.parse = () => parseArgs(args, COMMAND_FLAGS[command], command);
  return state;
}

for (const flag of ['command', 'cli-args', 'rebuttal']) {
  for (const value of ['', '   ']) {
    test(`attach rejects --${flag}=${JSON.stringify(value)} as an empty value`, t => {
      const s = parseWithMockedExit(t, 'attach', [`--${flag}=${value}`]);
      assert.throws(s.parse, error => error === s.exit);
      assert.equal(s.exitCode, 2);
      assert.ok(s.diagnostic.includes(`--${flag} requires a non-empty value`));
    });
  }
}

const boolFlags = [
  ['attach', 'verbose'], ['attach', 'rationguard'], ['attach', 'no-raw'],
  ['attach', 'no-open'], ['sessions', 'json'], ['send', 'literal'],
];
for (const [command, flag] of boolFlags) {
  test(`${command} rejects --${flag}=yes as a non-boolean value`, t => {
    const s = parseWithMockedExit(t, command, [`--${flag}=yes`]);
    assert.throws(s.parse, error => error === s.exit);
    assert.equal(s.exitCode, 2);
    assert.ok(s.diagnostic.includes(`--${flag} is a boolean flag: use --${flag} or --${flag}=false`));
  });

  test(`${command} accepts --${flag}, --${flag}=true and --${flag}=false`, t => {
    const s = parseWithMockedExit(t, command, []);
    assert.equal(parseArgs([`--${flag}`], COMMAND_FLAGS[command], command).flags[flag], 'true');
    assert.equal(parseArgs([`--${flag}=true`], COMMAND_FLAGS[command], command).flags[flag], 'true');
    assert.equal(parseArgs([`--${flag}=false`], COMMAND_FLAGS[command], command).flags[flag], 'false');
    assert.equal(s.exitCode, undefined);
  });
}

test('KNOWN_FLAGS is the non-empty union of every COMMAND_FLAGS set', () => {
  const union = new Set(Object.values(COMMAND_FLAGS).flatMap(flags => [...flags]));
  assert.ok(KNOWN_FLAGS.size > 0);
  assert.deepEqual([...KNOWN_FLAGS].sort(), [...union].sort());
  for (const flag of ['cli', 'json', 'literal', 'from-beginning', 'patterns-dir']) {
    assert.ok(KNOWN_FLAGS.has(flag), `KNOWN_FLAGS has --${flag}`);
  }
});

// The flag-value helpers the streaming commands share moved into cli-args.ts
// (#868), so their semantics are guarded here alongside the parser. Both
// `subscribe` and `watch` validate --stall-after through the same
// parseStallAfterSeconds, so these asserts are the contract that the two
// commands accept the same range — the invariant the old hand-duplicated
// blocks in the two entry modules stated in a comment but never enforced
// (test/cli-error-paths.test.js exercised only subscribe's copy, and
// nothing compared the two commands' semantic validation).
function mockExit(t) {
  const exit = new Error('validator exit');
  const state = { exitCode: undefined, diagnostic: '', exit };
  t.mock.method(process, 'exit', code => { state.exitCode = code; throw exit; });
  t.mock.method(console, 'error', message => { state.diagnostic += message; });
  return state;
}

test('parseStallAfterSeconds accepts a positive in-range value and returns seconds', t => {
  const s = mockExit(t);
  assert.equal(parseStallAfterSeconds(undefined), undefined);
  assert.equal(parseStallAfterSeconds('30'), 30);
  assert.equal(parseStallAfterSeconds('1.5'), 1.5);
  assert.equal(parseStallAfterSeconds(`${MAX_DIAGNOSTICS_SECONDS}`), MAX_DIAGNOSTICS_SECONDS);
  assert.equal(s.exitCode, undefined);
});

test('parseStallAfterSeconds rejects the same values for both streaming commands', t => {
  for (const bad of ['0', '-1', 'abc', `${MAX_DIAGNOSTICS_SECONDS + 1}`]) {
    const s = mockExit(t);
    assert.throws(() => parseStallAfterSeconds(bad), error => error === s.exit, bad);
    assert.equal(s.exitCode, 2, bad);
    assert.ok(s.diagnostic.includes(`--stall-after expects a positive number of seconds (at most ${MAX_DIAGNOSTICS_SECONDS})`), bad);
  }
});

test('parseDiagnosticsFlag passes a bare flag through and rejects out-of-range values', t => {
  const s = mockExit(t);
  assert.equal(parseDiagnosticsFlag(undefined), undefined);
  assert.equal(parseDiagnosticsFlag('true'), 'true');
  assert.equal(parseDiagnosticsFlag('45'), '45');
  assert.equal(parseDiagnosticsFlag(`${MAX_DIAGNOSTICS_SECONDS}`), `${MAX_DIAGNOSTICS_SECONDS}`);
  assert.equal(s.exitCode, undefined);

  for (const [bad, message] of [
    ['0', '--diagnostics expects a positive number of seconds'],
    ['abc', '--diagnostics expects a positive number of seconds'],
    [`${MAX_DIAGNOSTICS_SECONDS + 1}`, `--diagnostics must be at most ${MAX_DIAGNOSTICS_SECONDS} seconds`],
  ]) {
    const s = mockExit(t);
    assert.throws(() => parseDiagnosticsFlag(bad), error => error === s.exit, bad);
    assert.equal(s.exitCode, 2, bad);
    assert.ok(s.diagnostic.includes(message), bad);
  }
});

test('parseFilter splits a comma list and rejects an unknown event type', t => {
  const s = mockExit(t);
  assert.equal(parseFilter(undefined), undefined);
  assert.deepEqual(parseFilter('raw_output, state_change'), ['raw_output', 'state_change']);
  assert.equal(s.exitCode, undefined);

  const rejected = mockExit(t);
  assert.throws(() => parseFilter('raw_output, nope'), error => error === rejected.exit);
  assert.equal(rejected.exitCode, 2);
  assert.ok(rejected.diagnostic.includes('unknown event type "nope"'));
});
