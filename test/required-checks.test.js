// Keeps CONTRIBUTING.md's "CI checks and branch protection" section in step
// with the Test workflow matrix. Branch protection on `main` requires the
// Test checks by name; the names come from the matrix job's explicit
// `name:` template ("test (<os>, <node-version>)"), so a change to the matrix
// or the template renames the checks while protection keeps requiring the
// old names: every PR then reports merge blocked with all legs green (#555's
// `os` axis did this on 2026-12-21, #619). The docs section is the checklist
// that forces the next matrix change to update branch protection in the same
// PR; this test forces the section's check-name list to match the matrix and
// the template to keep reproducing those names, so the rename cannot land
// silently.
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

// The matrix job's explicit `name:` template. GitHub would auto-derive each
// leg's check-run name from the job id plus the matrix values; pinning the
// same string explicitly decouples the names from the job id and keeps them
// where a matrix editor reads them (#619). Leading whitespace distinguishes
// the job-level key from the workflow-level `name:` and from `- name:` step
// entries, which begin with a dash.
export function jobNameTemplate(workflow) {
  const m = /^[ \t]+name:[ \t]+(.+)$/m.exec(workflow);
  assert.ok(m, 'the Test matrix job must carry an explicit job-level name: line pinning its check-run names');
  const template = m[1].trim();
  assert.match(template, /\$\{\{ matrix\.os \}\}/, 'the job name template must interpolate the os axis');
  assert.match(template, /\$\{\{ matrix\.node-version \}\}/, 'the job name template must interpolate the node-version axis');
  return template;
}

// Expands the `name:` template for one matrix leg. Anything left unexpanded
// is a matrix expression the helper does not know, so the caller fails on it.
export function expandJobName(template, { os, node }) {
  return template
    .replaceAll('${{ matrix.os }}', os)
    .replaceAll('${{ matrix.node-version }}', String(node));
}

test('CONTRIBUTING.md lists exactly the check names the Test matrix reports', () => {
  assert.deepEqual(
    documentedCheckNames(read('CONTRIBUTING.md')),
    checkNames(matrixLegs(read('.github/workflows/test.yml'))),
    'the Test matrix changed; update the check-name list in CONTRIBUTING.md and the required status checks on main in the same PR (see "CI checks and branch protection")',
  );
});

test('the job name template reproduces the check names exactly', () => {
  const workflow = read('.github/workflows/test.yml');
  const template = jobNameTemplate(workflow);
  const legs = matrixLegs(workflow);
  const expanded = legs.map((leg) => expandJobName(template, leg)).sort();
  for (const name of expanded) {
    assert.ok(!name.includes('${{'), `unexpanded matrix expression in the name template: ${name}`);
  }
  assert.deepEqual(
    expanded,
    checkNames(legs),
    'the name: template must keep producing the exact check names branch protection requires; if you are renaming the checks, update the required status checks on main and the list in CONTRIBUTING.md in the same PR (see "CI checks and branch protection")',
  );
});

test('test.yml points matrix changes at the branch-protection coupling', () => {
  const workflow = read('.github/workflows/test.yml');
  // The warning must live in the comment block on the matrix job itself,
  // where the next matrix editor reads, and must name both halves of the
  // coupling: the required checks and the doc section that lists them.
  const block = /((?:[ \t]*#[^\n]*\n)+)[ \t]*name:/m.exec(workflow);
  assert.ok(block, 'test.yml must carry a comment block above the matrix job\'s name: line');
  assert.match(block[1], /branch protection/i);
  assert.match(block[1], /CONTRIBUTING\.md/);
});

test('a matrix rename without a CONTRIBUTING update fails the gate (the #555 drift)', () => {
  const renamed = read('.github/workflows/test.yml').replace('os: [ubuntu-latest]', 'os: [ubuntu-latest, macos-latest]');
  assert.notDeepEqual(documentedCheckNames(read('CONTRIBUTING.md')), checkNames(matrixLegs(renamed)));
  const renumbered = read('.github/workflows/test.yml').replace('node-version: [22, 24, 26]', 'node-version: [22, 24]');
  assert.notDeepEqual(documentedCheckNames(read('CONTRIBUTING.md')), checkNames(matrixLegs(renumbered)));
});

test('a name-template edit that renames the checks fails the gate', () => {
  // Reformatting the template to the issue's illustrative "node <major>"
  // shape renames every check run while the matrix is untouched — the exact
  // #619 failure mode, now caught without a CONTRIBUTING change to compare.
  const retemplated = read('.github/workflows/test.yml').replace(
    'name: test (${{ matrix.os }}, ${{ matrix.node-version }})',
    'name: test (${{ matrix.os }}, node ${{ matrix.node-version }})',
  );
  assert.notEqual(retemplated, read('.github/workflows/test.yml'), 'the replace must hit the real template line');
  const legs = matrixLegs(retemplated);
  assert.notDeepEqual(
    legs.map((leg) => expandJobName(jobNameTemplate(retemplated), leg)).sort(),
    checkNames(legs),
  );
});

test('parsers reject malformed inputs instead of passing vacuously', () => {
  assert.throws(() => matrixLegs('jobs: {}'), /os: \[..\]/);
  assert.throws(() => matrixLegs('        node-version: [22]\n'), /os: \[..\]/);
  assert.throws(() => documentedCheckNames('# Contributing\n\nno such section\n'), /CI checks and branch protection/);
  assert.throws(() => jobNameTemplate('jobs: {}'), /explicit job-level name/);
  assert.throws(() => jobNameTemplate('  name: test (${{ matrix.os }})\n'), /node-version/);
  assert.equal(
    expandJobName(jobNameTemplate('  name: test (${{ matrix.os }}, ${{ matrix.node-version }})\n'), { os: 'macos-latest', node: 24 }),
    'test (macos-latest, 24)',
  );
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
