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

// --- Bug report form dropdowns ------------------------------------------------
//
// The bug report form routes reports by CLI and by command, so its two
// dropdowns must track the shipped surface. Both drifted when 0.12.0 landed:
// `bob` shipped as a bundled pattern set (#400) and `clean` as a dispatched
// command without the form following, which forced users filing those bugs
// into "custom pattern set" / "other" and lost the structured routing the
// form exists to provide (#678). Pin the form to patterns/ and the cli.ts
// dispatch switch here, the same way the README rows above are pinned.

const bugReportForm = readFileSync(join(repoRoot, '.github', 'ISSUE_TEMPLATE', 'bug_report.yml'), 'utf-8');
const cliSource = readFileSync(join(repoRoot, 'src', 'cli.ts'), 'utf-8');

// Options of the dropdown with the given id in bug_report.yml. In a dropdown
// block, 8-space-indented `- ` lines only appear under `options:`, so every
// one between the block header and the next block is an option.
function dropdownOptions(text, id) {
  const lines = text.split('\n');
  const start = lines.findIndex((l, i) => l === '  - type: dropdown' && lines[i + 1] === `    id: ${id}`);
  assert.ok(start !== -1, `bug_report.yml should still have a dropdown with id ${id}`);
  const options = [];
  for (const line of lines.slice(start + 2)) {
    if (/^  - type: /.test(line)) break;
    const m = line.match(/^        - (.+)$/);
    if (m) options.push(m[1]);
  }
  assert.ok(options.length > 0, `bug_report.yml dropdown "${id}" should list at least one option`);
  return options;
}

test('bug report form CLI dropdown offers exactly the bundled CLIs', () => {
  // A plain single-word option names a CLI; the two qualified catch-alls
  // ("custom pattern set (`--patterns-dir`)" and "not applicable") do not.
  const formClis = dropdownOptions(bugReportForm, 'cli').filter((o) => /^[a-z0-9-]+$/.test(o));
  assert.deepEqual(
    formClis.sort(),
    bundled,
    'the Agent CLI dropdown should list exactly the bundled pattern-set CLIs ' +
      '(plus the "custom pattern set" and "not applicable" catch-alls)',
  );
});

// Commands main() dispatches in src/cli.ts. Case labels that are aliases of
// another command (`ls` shares cmdSessions, `classify` shares cmdWatch) are
// mapped to the command users know; add an entry when a new alias lands.
const COMMAND_ALIASES = { ls: 'sessions', classify: 'watch' };

function dispatchedCommands(source) {
  const m = source.match(/switch \(command\) \{([\s\S]*?)\n    \}/);
  assert.ok(m, 'src/cli.ts should still dispatch commands through a switch (command)');
  const labels = [...m[1].matchAll(/case '([a-z0-9-]+)':/g)].map((c) => c[1]);
  assert.ok(labels.length > 0, 'the cli.ts dispatch switch should declare at least one case');
  return [...new Set(labels.map((l) => COMMAND_ALIASES[l] ?? l))].sort();
}

test('bug report form Command dropdown offers every command cli.ts dispatches', sourceText, () => {
  const options = dropdownOptions(bugReportForm, 'command');
  const dispatched = dispatchedCommands(cliSource);
  for (const command of dispatched) {
    assert.ok(options.includes(command), `bug_report.yml Command dropdown should offer "${command}"`);
  }
  // "library API (...)" and "other" are catch-alls, not commands, so every
  // plain single-word option should be a command pluk actually dispatches.
  const plain = options.filter((o) => /^[a-z0-9-]+$/.test(o) && o !== 'other');
  assert.deepEqual(plain.sort(), dispatched, 'every plain Command option should be a command cli.ts dispatches');
});
