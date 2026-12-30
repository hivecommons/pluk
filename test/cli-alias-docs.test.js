// Guards the documented command-alias surface. src/cli.ts dispatches `ls` as
// an alias of `sessions` and `classify` as an alias of `watch`, and `pluk
// send` accepts the session as `--session=` as well as positionally, but none
// of those spellings appeared in the README, `pluk --help` or the bug-report
// form's Command dropdown (#679): a user reading tooling that invokes
// `pluk classify`, `pluk ls` or `pluk send --session=<name>` found no
// documentation for the spelling and could not tell whether it was supported
// surface. This test parses the alias pairs out of the dispatch switch in
// src/cli.ts and fails npm test when one is missing from any of those three
// surfaces (or when the flag form of `send`'s session is missing from the
// README's Send Command section), so the docs and the dispatch cannot drift
// apart again.
//
// Same text-guard approach as test/api-reference.test.js: src/cli.ts is
// instrumented inside Stryker's sandbox (#425), so the src reads are skipped
// there; stryker.config.json sets PLUK_UNDER_STRYKER=1 for its test command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_FLAGS } from '../dist/cli-args.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliSource = readFileSync(join(repoRoot, 'src', 'cli.ts'), 'utf-8');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');
const bugReport = readFileSync(join(repoRoot, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf-8');

const sourceText = {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/cli.ts, which Stryker instruments in its sandbox',
};

// Consecutive `case 'x':` labels in main()'s dispatch switch share a command
// body, so every label after the first of a group is an alias of the first.
function dispatchAliases(source) {
  const aliases = new Map();
  let group = [];
  for (const line of source.split('\n')) {
    const label = line.match(/^\s*case '([a-z][a-z-]*)':\s*$/);
    if (label) {
      group.push(label[1]);
      continue;
    }
    if (group.length > 1) {
      const [canonical, ...rest] = group;
      aliases.set(canonical, rest);
    }
    group = [];
  }
  return aliases;
}

// The usage text a user sees from `pluk --help` is usage()'s template literal
// in src/cli.ts; slice it between its 'Usage:' and 'Examples:' markers so the
// assertions target the help text, not comments elsewhere in the file.
function usageText(source) {
  const start = source.indexOf("'Usage:'");
  const end = source.indexOf("'Examples:'");
  assert.ok(start !== -1 && end > start, 'src/cli.ts should keep the usage template between \'Usage:\' and \'Examples:\'');
  return source.slice(start, end);
}

const aliases = dispatchAliases(cliSource);
const usage = usageText(cliSource);

test('the dispatch switch still pins the documented alias set: sessions←ls, watch←classify', sourceText, () => {
  assert.deepEqual(
    Object.fromEntries(aliases),
    { sessions: ['ls'], watch: ['classify'] },
    'the alias set in src/cli.ts changed: document the new spelling in the README CLI Commands table, ' +
      'the usage() Commands list and the bug-report Command dropdown (and update this pin), ' +
      'or remove the alias if it is not supported surface (see #679)',
  );
});

for (const [canonical, spellings] of aliases) {
  for (const alias of spellings) {
    test(`pluk --help documents the ${alias} alias of ${canonical}`, sourceText, () => {
      assert.ok(
        usage.includes(`alias: ${alias}`),
        `the usage() Commands list in src/cli.ts should name "${alias}" as an alias of "${canonical}"`,
      );
    });

    test(`the README documents the pluk ${alias} alias of pluk ${canonical}`, sourceText, () => {
      assert.ok(
        readme.includes(`\`pluk ${alias}\``),
        `README.md should spell out that \`pluk ${alias}\` is an alias of \`pluk ${canonical}\` (CLI Commands table / Standalone Binaries)`,
      );
    });

    test(`the bug-report Command dropdown offers the ${alias} alias`, sourceText, () => {
      assert.ok(
        new RegExp(`^\\s*- .*\\b${alias}\\b`, 'm').test(bugReport),
        `.github/ISSUE_TEMPLATE/bug_report.yml should list "${alias}" in the Command dropdown options`,
      );
    });
  }
}

test('pluk --help keeps --session= on the send usage line', sourceText, () => {
  assert.match(usage, /pluk send <session> \[--session=<session>\]/);
});

test('the README Send Command section documents the --session= flag form', () => {
  assert.ok(
    COMMAND_FLAGS.send.has('session'),
    'src/cli-args.ts no longer accepts --session= for send; update the README and this test together',
  );
  const start = readme.indexOf('## Send Command');
  assert.ok(start !== -1, 'README.md should keep a "## Send Command" section');
  const end = readme.indexOf('\n## ', start + 1);
  const section = end === -1 ? readme.slice(start) : readme.slice(start, end);
  assert.ok(
    section.includes('pluk send --session='),
    'the Send Command section should show the session passed as --session= instead of a positional (see #679)',
  );
});

test('README help row documents the send -h carve-out (#846)', () => {
  const row = readme.split('\n').find((l) => l.includes('`pluk <command> --help`'));
  assert.ok(row, 'README CLI table has a --help row');
  assert.match(row, /except inside `pluk send`/);
  assert.match(row, /`--help` is always a help request/);
});

test('pluk --help documents the send -h carve-out (#846)', sourceText, () => {
  assert.match(usage, /--help, -h .*in send, -h is message text once the session is known/);
});
