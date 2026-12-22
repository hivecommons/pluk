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
// Inside Stryker's sandbox src/index.ts is instrumented, so its text no
// longer matches and the dry run aborts before any mutant is tested (#425).
// stryker.config.json sets PLUK_UNDER_STRYKER=1 for its test command; the
// tests that read source text are skipped there. A text guard never executes
// index.ts, so it could not kill a mutant anyway, and `npm test` on every
// push and PR still runs it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const indexSource = readFileSync(join(repoRoot, 'src', 'index.ts'), 'utf-8');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

const sourceText = {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/index.ts, which Stryker instruments in its sandbox',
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

test('the README API reference documents the option objects of the four main entry points', sourceText, () => {
  const reference = apiReferenceSection(readme);
  // The worked example alone shows fragments of these option objects; the
  // reference must document their fields in full (attach/send/subscribe/
  // watch are the entry points the example drives).
  for (const marker of [
    '`AttachOptions` fields',
    '`SendOptions` fields',
    '`SubscriberOptions` fields',
    '`WatchOptions` fields',
  ]) {
    assert.ok(reference.includes(marker), `README "### API reference" should keep a "${marker}" table`);
  }
});
