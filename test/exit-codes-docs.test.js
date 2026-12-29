// Guards the README's "Exit codes" section (#700): the exit-code contract —
// an unknown command exits 1 while an unknown flag exits 2 — lived only in
// src/cli.ts, so a wrapper-script author had to read the source to tell a
// mistyped command from a mistyped flag, and the per-command semantics were
// scattered across flag rows. The section is the contract's one home (next
// to the `pluk --help` text pinned in cli.test.js); these checks fail
// `npm test` if it stops covering a code, so the documented contract cannot
// silently disappear or shrink back to piecemeal mentions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

function exitCodesSection() {
  const start = readme.indexOf('### Exit codes');
  assert.notEqual(start, -1, 'README must have an "### Exit codes" section');
  const end = readme.indexOf('\n### ', start + 1);
  return readme.slice(start, end === -1 ? undefined : end);
}

test('README documents all three exit codes with their conditions', () => {
  const section = exitCodesSection();
  for (const code of [0, 1, 2]) {
    assert.match(section, new RegExp(`^\\| ${code} \\|`, 'm'), `exit ${code} must have a table row`);
  }
});

test('README says an unknown command exits 1, distinct from the exit 2 of a bad flag', () => {
  const section = exitCodesSection();
  assert.match(section, /\| 1 \| Unknown command/, 'the unknown-command exit 1 must be a table row');
  assert.match(section, /not 2, so a wrapper can tell a mistyped command from a mistyped flag/);
  assert.match(section, /\| 2 \| Unknown, misspelled, or wrong-subcommand `--flag`/);
});

test('pluk --help names the same missing-<session> commands as the README table (#801)', () => {
  const row = exitCodesSection().match(/^\| 1 \| Missing required positional: (.*?) without a session/m);
  assert.ok(row, 'the README must keep the missing-positional row');
  const documented = [...row[1].matchAll(/`([a-z]+)`/g)].map((m) => m[1]);

  const help = spawnSync(process.execPath, [join(repoRoot, 'dist', 'cli.js'), '--help'], { encoding: 'utf-8' });
  const list = help.stdout.match(/missing <session> \(([^)]*)\)/);
  assert.ok(list, 'the --help exit-code summary must list the commands that require <session>');

  assert.deepEqual(list[1].split('/').sort(), documented.sort());
});

test('README keeps the unknown-command paragraph next to the exit-2 flag paragraphs', () => {
  // The paragraph ties the exit-1 command case to the flag paragraphs above
  // it; losing it leaves the table without its "why" and the CLI Commands
  // intro incomplete.
  assert.match(
    readme,
    /exits \*\*1\*\*[^\n]*different code than the exit 2 an unknown flag produces/,
  );
});
