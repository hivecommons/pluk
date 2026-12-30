import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { COMMAND_FLAGS, EMPTY_VALUE_MEANS_DEFAULT, KNOWN_FLAGS, VALUE_FLAGS, parseArgs } from '../dist/cli-args.js';

const CLI = new URL('../dist/cli.js', import.meta.url);
function run(...args) {
  const result = spawnSync(process.execPath, [CLI.pathname, ...args], {
    encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(result.error);
  return result;
}

// Read only the Usage block, not examples or the implementation allowlists.
const help = run('--help');
assert.equal(help.status, 0);
const usage = help.stdout.split('Usage:')[1].split('Commands:')[0];
const documented = new Map([...usage.matchAll(/^  pluk (\w+)(.*)$/gm)].map(([, command, flags]) => [
  command, new Set([...flags.matchAll(/--([a-z][a-z-]*)/g)].map(([, flag]) => flag)),
]));

test('Usage lists every canonical command in the parser contract', () => {
  assert.deepEqual([...documented.keys()].sort(), Object.keys(COMMAND_FLAGS).sort());
});

// Include both unions: removing the final implementation of a documented flag
// (or adding a new implementation without help) must still fail the contract.
const union = new Set([...KNOWN_FLAGS, ...[...documented.values()].flatMap(flags => [...flags])]);
for (const [command, flags] of documented) {
  for (const flag of union) {
    test(`${command} ${flags.has(flag) ? 'accepts' : 'rejects'} --${flag}`, t => {
      const exit = new Error('parser exit');
      let exitCode;
      let diagnostic = '';
      t.mock.method(process, 'exit', code => { exitCode = code; throw exit; });
      t.mock.method(console, 'error', message => { diagnostic += message; });
      // =true is syntactically valid for every flag kind. Semantic validation
      // belongs to the command; this test stops at parsing, with no tmux, file
      // writes, timers, or network calls.
      const parse = () => parseArgs([`--${flag}=true`], COMMAND_FLAGS[command], command);
      if (flags.has(flag)) {
        assert.equal(parse().flags[flag], 'true');
        assert.equal(exitCode, undefined);
      } else {
        assert.throws(parse, error => error === exit);
        assert.equal(exitCode, 2);
        assert.ok(diagnostic.includes(`unknown flag --${flag} for "pluk ${command}" (see pluk ${command} --help)`));
      }
    });
  }
}

for (const [command, flags] of Object.entries(COMMAND_FLAGS)) {
  for (const flag of flags) {
    if (!VALUE_FLAGS.has(flag)) continue;
    if (EMPTY_VALUE_MEANS_DEFAULT.has(flag)) {
      test(`${command} treats an empty --${flag}= as the default`, t => {
        t.mock.method(process, 'exit', code => { throw new Error(`unexpected exit ${code}`); });
        assert.equal(parseArgs([`--${flag}=`], flags, command).flags[flag], '');
      });
    } else {
      for (const value of ['', ' ', '\t', '\r\n', ' \t\n ', '\u00a0']) {
        test(`${command} rejects blank --${flag}=${JSON.stringify(value)}`, t => {
          const exit = new Error('parser exit');
          let exitCode;
          let diagnostic = '';
          t.mock.method(process, 'exit', code => { exitCode = code; throw exit; });
          t.mock.method(console, 'error', message => { diagnostic += message; });
          assert.throws(() => parseArgs([`--${flag}=${value}`], flags, command), error => error === exit);
          assert.equal(exitCode, 2);
          assert.ok(diagnostic.includes(`--${flag} requires a non-empty value`));
        });
      }
    }
  }
}

test('parser preserves surrounding whitespace in nonblank values', () => {
  for (const [command, flags] of Object.entries(COMMAND_FLAGS)) {
    for (const flag of flags) {
      if (!VALUE_FLAGS.has(flag)) continue;
      const value = ' \tvalue with spaces\n ';
      assert.equal(parseArgs([`--${flag}=${value}`], flags, command).flags[flag], value);
    }
  }
});

test('CLI rejects whitespace-only executable overrides and pane targets before doing work', () => {
  for (const args of [
    ['attach', 's', '--rationguard-bin= '],
    ['watch', 's', '--capture', '--pane=\t'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /--(?:rationguard-bin|pane) requires a non-empty value/);
  }
});

test('pluk sessions --run-dir= still falls back to the default run dir', () => {
  const result = run('sessions', '--run-dir=');
  assert.notEqual(result.status, 2, result.stderr);
});

test('pluk watch --cli= exits 2 through the CLI', () => {
  const result = run('watch', 's', '--cli=');
  assert.equal(result.status, 2);
  assert.ok(result.stderr.includes('--cli requires a non-empty value'));
});

test('CLI dispatch enforces command allowlists before doing work (including aliases)', () => {
  for (const command of [...documented.keys(), 'ls', 'classify']) {
    const flag = ['attach', 'watch', 'classify', 'patterns'].includes(command) ? 'enter' : 'cli';
    for (const arg of [`--${flag}`, `--${flag}=true`, '--not-a-pluk-flag']) {
      const result = run(command, arg);
      assert.equal(result.status, 2, `${command} ${arg}: ${result.stderr}`);
      const canonical = { ls: 'sessions', classify: 'watch' }[command] ?? command;
      assert.ok(result.stderr.includes(`for "pluk ${canonical}" (see pluk ${canonical} --help)`));
    }
  }
});

test('help remains available on every subcommand', () => {
  for (const command of documented.keys()) {
    const result = run(command, '--help');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /Usage:/);
  }
});

test('subscribe and watch take their shared flag helpers from cli-args, not from each other', async () => {
  const { readFileSync } = await import('node:fs');
  const watchSrc = readFileSync(new URL('../src/cli-watch.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(watchSrc, /from '\.\/cli-subscribe\.js'/);
  const args = await import('../dist/cli-args.js');
  for (const name of ['parseFilter', 'parseDiagnosticsFlag', 'parseStallAfterSeconds']) {
    assert.equal(typeof args[name], 'function', name);
  }
  assert.equal(args.parseStallAfterSeconds('30'), 30);
  assert.equal(typeof args.MAX_DIAGNOSTICS_SECONDS, 'number');
  assert.equal(typeof args.LOG_ROTATE_CHECK_INTERVAL_MS, 'number');
});
