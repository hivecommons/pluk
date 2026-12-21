// Keeps CONTRIBUTING.md's "CI checks and branch protection" section in step
// with the Test workflow matrix. Branch protection on `main` requires the
// Test checks by name, and GitHub derives each name from the matrix
// ("test (<os>, <node-version>)"), so a matrix change renames the checks
// while protection keeps requiring the old names: every PR then reports
// merge blocked with all legs green (#555's `os` axis did this on 2026-12-21,
// #619). The docs section is the checklist that forces the next matrix change
// to update branch protection in the same PR; this test forces the section's
// check-name list to match the matrix, so the rename cannot land silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const unquote = (s) => s.replace(/^['"]|['"]$/g, '');

// Every (os, node-version) leg the Test workflow runs: the cross product of
// the two matrix axes plus each `include:` entry.
export function matrixLegs(workflow) {
  const axis = (key) => {
    const m = new RegExp(`^\\s*${key}:\\s*\\[([^\\]]+)\\]\\s*$`, 'm').exec(workflow);
    assert.ok(m, `test.yml must declare a ${key}: [..] matrix axis`);
    return m[1].split(',').map((s) => unquote(s.trim()));
  };
  const osAxis = axis('os');
  const nodeAxis = axis('node-version').map(Number);
  const legs = [];
  for (const os of osAxis) for (const node of nodeAxis) legs.push({ os, node });
  const includeRe = /^[ \t]*-[ \t]+os:[ \t]*(\S+)[ \t]*\r?\n[ \t]+node-version:[ \t]*(\d+)[ \t]*$/gm;
  for (const m of workflow.matchAll(includeRe)) legs.push({ os: unquote(m[1]), node: Number(m[2]) });
  return legs;
}

export function checkNames(legs) {
  return legs.map(({ os, node }) => `test (${os}, ${node})`).sort();
}

// The check names CONTRIBUTING.md lists in its branch-protection section.
export function documentedCheckNames(contributing) {
  const m = /^## CI checks and branch protection$/m.exec(contributing);
  assert.ok(m, 'CONTRIBUTING.md must have a "## CI checks and branch protection" section');
  const body = contributing.slice(m.index).split(/\r?\n(?=## )/)[0];
  return [...body.matchAll(/^- `test \(([^,]+), (\d+)\)`$/gm)].map((x) => `test (${x[1]}, ${x[2]})`).sort();
}

test('CONTRIBUTING.md lists exactly the check names the Test matrix reports', () => {
  assert.deepEqual(
    documentedCheckNames(read('CONTRIBUTING.md')),
    checkNames(matrixLegs(read('.github/workflows/test.yml'))),
    'the Test matrix changed; update the check-name list in CONTRIBUTING.md and the required status checks on main in the same PR (see "CI checks and branch protection")',
  );
});

test('test.yml points matrix changes at the branch-protection coupling', () => {
  const workflow = read('.github/workflows/test.yml');
  // The warning must live in the comment block on the matrix job itself,
  // where the next matrix editor reads, and must name both halves of the
  // coupling: the required checks and the doc section that lists them.
  const block = /((?:[ \t]*#[^\n]*\n)+)[ \t]*runs-on:/m.exec(workflow);
  assert.ok(block, 'test.yml must carry a comment block above the matrix job\'s runs-on');
  assert.match(block[1], /branch protection/i);
  assert.match(block[1], /CONTRIBUTING\.md/);
});

test('a matrix rename without a CONTRIBUTING update fails the gate (the #555 drift)', () => {
  const renamed = read('.github/workflows/test.yml').replace('os: [ubuntu-latest]', 'os: [ubuntu-latest, macos-latest]');
  assert.notDeepEqual(documentedCheckNames(read('CONTRIBUTING.md')), checkNames(matrixLegs(renamed)));
  const renumbered = read('.github/workflows/test.yml').replace('node-version: [22, 24, 26]', 'node-version: [22, 24]');
  assert.notDeepEqual(documentedCheckNames(read('CONTRIBUTING.md')), checkNames(matrixLegs(renumbered)));
});

test('parsers reject malformed inputs instead of passing vacuously', () => {
  assert.throws(() => matrixLegs('jobs: {}'), /os: \[..\]/);
  assert.throws(() => matrixLegs('        node-version: [22]\n'), /os: \[..\]/);
  assert.throws(() => documentedCheckNames('# Contributing\n\nno such section\n'), /CI checks and branch protection/);
  assert.deepEqual(checkNames(matrixLegs('  os: [ubuntu-latest, macos-latest]\n  node-version: [24]\n')), [
    'test (macos-latest, 24)',
    'test (ubuntu-latest, 24)',
  ]);
  assert.deepEqual(
    matrixLegs('  os: [ubuntu-latest]\n  node-version: [24]\n  include:\n    - os: macos-latest\n      node-version: 24\n'),
    [{ os: 'ubuntu-latest', node: 24 }, { os: 'macos-latest', node: 24 }],
  );
  assert.deepEqual(documentedCheckNames('## CI checks and branch protection\n\n- `test (ubuntu-latest, 22)`\n\n## Next\n'), [
    'test (ubuntu-latest, 22)',
  ]);
});
