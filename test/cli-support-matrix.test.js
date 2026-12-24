// Guards the CLI support matrix: every CLI a user can select with
// `pluk attach --cli=<name>` must have a bundled patterns/<name>.patterns
// file, otherwise getPatterns() returns an all-null PatternSet and the
// classifier silently emits nothing for that session. That is exactly how
// codex/aider shipped broken (#135): attach.ts offered them in CLI_COMMANDS
// while patterns/ had no file for either, and no test tied the two together.
//
// CLI_COMMANDS and DANGEROUS_FLAGS are function-local constants in
// src/attach.ts, so this test extracts their keys from the source text the
// same way the BUILTIN_PATTERNS drift guard compares inline constants to the
// bundled files.
//
// Inside Stryker's sandbox src/attach.ts is instrumented, so those literals
// no longer match and the dry run aborts before any mutant is tested
// (#425). stryker.config.json sets PLUK_UNDER_STRYKER=1 for its test
// command; the tests that read the source text are skipped there. A text
// guard never executes attach.ts, so it could not kill a mutant anyway, and
// `npm test` on every push and PR still runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listAvailableCLIs, bundledPatternsDir, getPatterns, BUILTIN_PATTERNS } from '../dist/patterns.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const attachSource = readFileSync(join(repoRoot, 'src', 'attach.ts'), 'utf-8');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

const sourceText = {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/attach.ts, which Stryker instruments in its sandbox',
};

// Keys of a `const NAME: Record<string, string> = { key: 'value', ... }`
// literal in attach.ts.
function recordKeys(source, name) {
  const re = new RegExp(`const ${name}: Record<string, string> = \\{([\\s\\S]*?)\\};`);
  const m = source.match(re);
  assert.ok(m, `src/attach.ts should still declare ${name} as a Record<string, string> literal`);
  const keys = [...m[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*:/gm)].map((k) => k[1]);
  assert.ok(keys.length > 0, `${name} should declare at least one CLI`);
  return keys;
}

// CLI names from the README option table row `| \`--cli=claude\` | CLI type: \`a\`, \`b\` ... |`.
function readmeCliNames(text) {
  const row = text.split('\n').find((l) => l.startsWith('| `--cli=') && /CLI type:/.test(l));
  assert.ok(row, 'README.md should document the --cli option in the options table');
  const after = row.slice(row.indexOf('CLI type:'));
  const names = [...after.matchAll(/`([a-z0-9-]+)`/g)].map((m) => m[1]);
  assert.ok(names.length > 0, 'README --cli row should list at least one CLI');
  return names;
}

const bundled = listAvailableCLIs(bundledPatternsDir()).sort();

test('every CLI attach can launch (CLI_COMMANDS) has a bundled patterns file', sourceText, () => {
  const launchable = recordKeys(attachSource, 'CLI_COMMANDS');
  for (const cli of launchable) {
    assert.ok(
      bundled.includes(cli),
      `attach.ts offers --cli=${cli} but patterns/${cli}.patterns is missing; ` +
        `pluk watch would classify nothing for that session (see #135)`,
    );
  }
});

test('every CLI attach can launch has a non-empty idle pattern through getPatterns', sourceText, () => {
  // The bundled file existing is not enough — it must actually resolve to a
  // usable PatternSet, since an empty or comment-only file also yields nulls.
  for (const cli of recordKeys(attachSource, 'CLI_COMMANDS')) {
    const p = getPatterns(cli);
    assert.ok(p.idle instanceof RegExp, `${cli}: idle pattern should resolve from bundled patterns`);
    assert.ok(p.error instanceof RegExp, `${cli}: error pattern should resolve from bundled patterns`);
  }
});

test('every CLI with a --dangerous flag or env is also launchable via CLI_COMMANDS', sourceText, () => {
  const launchable = recordKeys(attachSource, 'CLI_COMMANDS');
  for (const cli of recordKeys(attachSource, 'DANGEROUS_FLAGS')) {
    assert.ok(launchable.includes(cli), `DANGEROUS_FLAGS has ${cli} but CLI_COMMANDS does not`);
  }
  for (const cli of recordKeys(attachSource, 'DANGEROUS_ENV')) {
    assert.ok(launchable.includes(cli), `DANGEROUS_ENV has ${cli} but CLI_COMMANDS does not`);
  }
});

test('every CLI the README advertises for --cli has a bundled patterns file', () => {
  for (const cli of readmeCliNames(readme)) {
    assert.ok(bundled.includes(cli), `README advertises --cli=${cli} but patterns/${cli}.patterns is missing`);
  }
});

test('package.json keywords include every bundled CLI', () => {
  const { keywords } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8'));
  for (const cli of bundled) {
    assert.ok(
      keywords.includes(cli),
      `package.json keywords should include "${cli}" (patterns/${cli}.patterns is bundled)`,
    );
  }
});

test('README --cli row, CLI_COMMANDS, and bundled patterns agree on the supported set', sourceText, () => {
  const launchable = recordKeys(attachSource, 'CLI_COMMANDS').sort();
  assert.deepEqual(readmeCliNames(readme).sort(), launchable, 'README --cli row should list exactly the CLIs attach can launch');
  assert.deepEqual(bundled, launchable, 'patterns/ should bundle exactly the CLIs attach can launch');
  assert.deepEqual(Object.keys(BUILTIN_PATTERNS).sort(), launchable, 'BUILTIN_PATTERNS should cover exactly the CLIs attach can launch');
});

// --- --dangerous flag documentation ------------------------------------------------
//
// The README `--dangerous` row names the exact flag each CLI gets. #225 added
// `omp: '--approval-mode yolo'` to DANGEROUS_FLAGS without touching that row,
// so the docs advertised three CLIs while attach knew four. Pin the row to the
// source the same way the `--cli` row is pinned to CLI_COMMANDS above.

// Entries of a `const NAME: Record<string, string> = { key: 'value', ... }`
// literal in attach.ts as a { key: value } object.
function recordEntries(source, name) {
  const re = new RegExp(`const ${name}: Record<string, string> = \\{([\\s\\S]*?)\\};`);
  const m = source.match(re);
  assert.ok(m, `src/attach.ts should still declare ${name} as a Record<string, string> literal`);
  const entries = {};
  for (const e of m[1].matchAll(/^\s*([A-Za-z0-9_-]+)\s*:\s*'([^']*)'/gm)) entries[e[1]] = e[2];
  assert.ok(Object.keys(entries).length > 0, `${name} should declare at least one CLI`);
  return entries;
}

// { cli: flag } pairs from the README row `| \`--dangerous\` | ... (\`flag\` for cli, ...) |`.
function readmeDangerousFlags(text) {
  const row = text.split('\n').find((l) => l.startsWith('| `--dangerous`'));
  assert.ok(row, 'README.md should document the --dangerous option in the attach flags table');
  const pairs = {};
  for (const m of row.matchAll(/`([^`]+)` for ([a-z0-9-]+)/g)) pairs[m[2]] = m[1];
  assert.ok(Object.keys(pairs).length > 0, 'README --dangerous row should list at least one `flag` for cli pair');
  return pairs;
}

test('README --dangerous row lists every DANGEROUS_FLAGS or DANGEROUS_ENV entry with its exact flag', sourceText, () => {
  const flags = { ...recordEntries(attachSource, 'DANGEROUS_FLAGS'), ...recordEntries(attachSource, 'DANGEROUS_ENV') };
  const documented = readmeDangerousFlags(readme);
  for (const [cli, flag] of Object.entries(flags)) {
    assert.equal(
      documented[cli],
      flag,
      `README --dangerous row should say \`${flag}\` for ${cli} (attach.ts DANGEROUS_FLAGS); ` +
        `got ${documented[cli] === undefined ? 'no entry' : `\`${documented[cli]}\``}`,
    );
  }
  assert.deepEqual(
    Object.keys(documented).sort(),
    Object.keys(flags).sort(),
    'README --dangerous row should list exactly the CLIs DANGEROUS_FLAGS knows',
  );
});

test('every builtin and bundled CLI has a non-empty DANGEROUS_FLAGS or DANGEROUS_ENV entry', sourceText, () => {
  const flags = { ...recordEntries(attachSource, 'DANGEROUS_FLAGS'), ...recordEntries(attachSource, 'DANGEROUS_ENV') };
  for (const cli of new Set([...Object.keys(BUILTIN_PATTERNS), ...bundled])) {
    assert.ok(flags[cli], `neither DANGEROUS_FLAGS nor DANGEROUS_ENV has an entry for ${cli}; attach --dangerous would silently no-op (#360)`);
  }
});

// --- Prose lists of bundled CLIs ---------------------------------------------
//
// ROADMAP.md "Recently shipped" and the README pattern-files sentence each
// name every bundled CLI in prose. The ROADMAP line drifted three times
// (#276, #316, #521: codex/aider, then omp, then bob were bundled without it),
// so both lines are pinned to patterns/ here.

// Names a prose list may use for a CLI. A CLI not in this map must appear
// under its own name; add an entry when its display name differs.
const PROSE_NAMES = {
  claude: ['Claude'],
  copilot: ['Copilot'],
  gemini: ['Gemini'],
  goose: ['Goose'],
  codex: ['Codex'],
  aider: ['Aider'],
  omp: ['Oh My Pi', '`omp`'],
  bob: ['IBM Bob', '`bob`'],
};

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// proseNames reports whether line names cli under any of its accepted names,
// as a whole word and case-insensitively.
function proseNames(line, cli) {
  return (PROSE_NAMES[cli] ?? [cli]).some((name) =>
    new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(name)}($|[^A-Za-z0-9])`, 'i').test(line),
  );
}

function lineStartingWith(text, prefix, file) {
  const line = text.split('\n').find((l) => l.startsWith(prefix));
  assert.ok(line, `${file} should still have a line starting "${prefix}"`);
  return line;
}

const roadmap = readFileSync(join(repoRoot, 'ROADMAP.md'), 'utf-8');

for (const [file, text, prefix] of [
  ['ROADMAP.md', roadmap, '- Built-in pattern sets for'],
  ['README.md', readme, 'Built-in event-classification pattern files exist for:'],
]) {
  test(`${file} prose list of built-in pattern sets names every bundled CLI`, () => {
    const line = lineStartingWith(text, prefix, file);
    for (const cli of bundled) {
      assert.ok(
        proseNames(line, cli),
        `${file} "${prefix}" line should name ${cli} (patterns/${cli}.patterns is bundled); ` +
          `accepted names: ${(PROSE_NAMES[cli] ?? [cli]).join(', ')}`,
      );
    }
  });
}

test('the prose-list matcher rejects a line that omits a CLI', () => {
  const line = '- Built-in pattern sets for Claude, Copilot, and Oh My Pi (`omp`).';
  assert.ok(proseNames(line, 'claude'));
  assert.ok(proseNames(line, 'omp'));
  assert.equal(proseNames(line, 'bob'), false, 'a line without IBM Bob or `bob` must not pass for bob');
  assert.equal(proseNames('Built-in sets for Claudette', 'claude'), false, 'a CLI name inside another word must not count');
  assert.equal(proseNames('Built-in sets for newclix', 'newcli'), false, 'an unmapped CLI name inside another word must not count');
  assert.ok(proseNames('Built-in sets for newcli', 'newcli'), 'an unmapped CLI matches under its own name');
});

// The bug report form (.github/ISSUE_TEMPLATE/bug_report.yml) offers the CLI
// and command dropdowns as structured routing; keep them in step with the
// code so a new CLI or command cannot leave the form behind (#678).
const bugForm = readFileSync(join(repoRoot, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf-8');
const cliSource = readFileSync(join(repoRoot, 'src', 'cli.ts'), 'utf-8');

function dropdownOptions(id) {
  const lines = bugForm.split('\n');
  const start = lines.findIndex((l) => l.trim() === `id: ${id}`);
  assert.ok(start >= 0, `bug_report.yml should declare a dropdown with id ${id}`);
  const opts = [];
  let inOptions = false;
  for (const l of lines.slice(start + 1)) {
    if (/^\s*options:\s*$/.test(l)) {
      inOptions = true;
      continue;
    }
    if (!inOptions) continue;
    const m = l.match(/^\s*-\s+(.*\S)\s*$/);
    if (!m) break;
    opts.push(m[1]);
  }
  assert.ok(opts.length > 0, `dropdown ${id} should list options`);
  return opts;
}

test('bug report form --cli dropdown lists every bundled CLI', () => {
  const offered = dropdownOptions('cli')
    .map((o) => o.split(' ')[0])
    .filter((o) => bundled.includes(o))
    .sort();
  assert.deepEqual(offered, bundled);
});

test('bug report form Command dropdown lists every dispatched command', {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/cli.ts, which Stryker instruments in its sandbox',
}, () => {
  const words = new Set(dropdownOptions('command').flatMap((o) => [...o.matchAll(/[a-z]+/g)].map((m) => m[0])));
  const dispatched = [...cliSource.matchAll(/^\s*case '([a-z]+)':/gm)].map((m) => m[1]);
  assert.ok(dispatched.includes('clean'), 'src/cli.ts should still dispatch commands through case labels');
  for (const cmd of dispatched.filter((c) => c !== 'version')) {
    assert.ok(words.has(cmd), `bug_report.yml Command dropdown should offer \`${cmd}\` (dispatched in src/cli.ts)`);
  }
});
