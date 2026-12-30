// Guards the Programmatic API reference in README.md: every name exported
// by src/index.ts must appear in the "### API reference" subsection of the
// README's "## Programmatic API" section. The issue that motivated this
// (#661) found the section documented 7 of roughly 30 exports: parseEvent,
// pruneEndedSessionLogs and the whole pattern-loading API had no reference
// at all, so a library consumer importing @hivecommons/pluk had to read the
// source to use them. This test parses the export names out of src/index.ts
// the same way test/cli-support-matrix.test.js extracts constants from
// src/attach.ts, so a new export cannot ship without a reference entry and
// a removed export cannot leave a stale one undocumented-by-accident.
//
// Each option table must also cover the fields of its interface (#806).
// Inside Stryker's sandbox the TypeScript sources are instrumented, so their
// text can change and the dry run can abort before any mutant is tested (#425).
// stryker.config.json sets PLUK_UNDER_STRYKER=1 for its test command; the
// tests that read source text are skipped there. A text guard never executes
// the source, so it could not kill a mutant anyway, and `npm test` on every
// push and PR still runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexSource = readFileSync(join(repoRoot, 'src', 'index.ts'), 'utf-8');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

const sourceText = {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/, which Stryker instruments in its sandbox',
};

// Identifiers re-exported by src/index.ts, including `type X` pieces.
function exportedNames(source) {
  const names = [];
  for (const m of source.matchAll(/^export \{([^}]+)\} from '[^']+';$/gm)) {
    for (const piece of m[1].split(',')) {
      const name = piece.trim().replace(/^type\s+/, '');
      if (name) names.push(name);
    }
  }
  // A silent collapse of src/index.ts to fewer exports would make this test
  // pass vacuously, so pin a floor close to today's surface.
  assert.ok(names.length >= 30, `src/index.ts should re-export a full public surface, found only ${names.length}`);
  return names;
}

// The "### API reference" subsection of "## Programmatic API", ending at the
// next "## " heading. The worked example above it is not a reference: a name
// appearing only in example code has no signature or purpose entry.
function apiReferenceSection(text) {
  const sectionStart = text.indexOf('## Programmatic API');
  assert.ok(sectionStart !== -1, 'README.md should keep a "## Programmatic API" section');
  const afterSection = text.slice(sectionStart);
  const sectionEnd = afterSection.indexOf('\n## ', 1);
  const section = sectionEnd === -1 ? afterSection : afterSection.slice(0, sectionEnd);
  const refStart = section.indexOf('### API reference');
  assert.ok(refStart !== -1, 'the Programmatic API section should contain an "### API reference" subsection');
  return section.slice(refStart);
}

test('every src/index.ts export has an entry in the README API reference', sourceText, () => {
  const reference = apiReferenceSection(readme);
  const missing = exportedNames(indexSource).filter((name) => !new RegExp(`\\b${name}\\b`).test(reference));
  assert.deepEqual(
    missing,
    [],
    `README.md "### API reference" is missing entries for: ${missing.join(', ')}. ` +
      'Every public export needs a one-line entry so the reference cannot drift from src/index.ts (see #661).',
  );
});

function optionFields(name, file) {
  const path = join(repoRoot, 'src', file);
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const declaration = source.statements.find((node) => ts.isInterfaceDeclaration(node) && node.name.text === name);
  assert.ok(declaration, `Expected interface ${name} in src/${file}`);
  return declaration.members.map((member) => member.name.getText(source));
}

for (const [name, file] of Object.entries({
  AttachOptions: 'attach.ts',
  SendOptions: 'send.ts',
  SubscriberOptions: 'subscriber.ts',
  WatchOptions: 'watch.ts',
  PruneOptions: 'retention.ts',
})) {
  test(`the README API reference documents every ${name} field in its table`, sourceText, () => {
    const reference = apiReferenceSection(readme);
    const marker = `\`${name}\` fields:`;
    const start = reference.indexOf(marker);
    assert.ok(start !== -1, `README "### API reference" should keep a "${marker}" table`);

    // Only the first column of this table counts, even if a field also
    // appears in another row's description or another option table.
    const [table] = reference.slice(start + marker.length).trimStart().split(/\r?\n\r?\n/);
    const documented = new Set(Array.from(table.matchAll(/^\| `([^`]+)` \|/gm), (row) => row[1]));
    const missing = optionFields(name, file).filter((field) => !documented.has(field));
    assert.deepEqual(missing, [], `README ${name} table is missing fields: ${missing.join(', ')}`);
  });
}

// The reference rows carry signatures, not only names, and the export-name
// check above cannot see a signature drift: the startDiagnostics row kept
// `'watch' | 'subscribe'` and `Record<string, number>` after #653 and #655
// widened both (#819). Pin that row's parameter types to src/diagnostics.ts.
test('the README startDiagnostics row matches its parameter types in src/diagnostics.ts', sourceText, () => {
  const path = join(repoRoot, 'src', 'diagnostics.ts');
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const fn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'startDiagnostics');
  assert.ok(fn, 'Expected function startDiagnostics in src/diagnostics.ts');
  const row = apiReferenceSection(readme).split(/\r?\n/).find((line) => line.startsWith('| `startDiagnostics` |'));
  assert.ok(row, 'README "### API reference" should keep a startDiagnostics row');
  const signature = row.split(' | ')[1].replace(/\\\|/g, '|');
  for (const param of fn.parameters.slice(0, 2)) {
    const documented = `${param.name.getText(source)}: ${param.type.getText(source)}`;
    assert.ok(signature.includes(documented), `README startDiagnostics row should document \`${documented}\`, found ${signature}`);
  }
});
