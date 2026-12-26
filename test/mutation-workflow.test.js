import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';
import { step, outputs } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/mutation.yml', import.meta.url), 'utf8');

// Execute the actual workflow shell against a scratch git repository.
const isolatedEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: isolatedEnv });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function commitAll(cwd, message) {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
}

// The mutation run is advisory and nightly-only (see the workflow header), so
// the select step always lists every tracked source file from scratch; there is
// no pull-request diff to build a base against.
// Two sources, one nested source, one test file, one non-src file.
function repo() {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-mutation-select-'));
  git(cwd, 'init', '-q', '-b', 'main');
  mkdirSync(join(cwd, 'src', 'nested'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(cwd, 'src', 'b.ts'), 'export const b = 1;\n');
  writeFileSync(join(cwd, 'src', 'a.test.ts'), 'a\n');
  writeFileSync(join(cwd, 'src', 'nested', 'deep.ts'), 'export const d = 1;\n');
  writeFileSync(join(cwd, 'README.md'), 'base\n');
  commitAll(cwd, 'base');
  return cwd;
}

function select(cwd) {
  const output = join(cwd, 'github-output');
  writeFileSync(output, '');
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', step(workflow, 'Select files to mutate (one matrix entry per file)')], {
    cwd,
    env: { ...isolatedEnv, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  const out = outputs(output);
  assert.ok(out.files, `files output missing: ${r.stdout}`);
  return { files: JSON.parse(out.files), stdout: r.stdout };
}

// The `on:` block runs from its own line to the next line that starts in
// column 0, and its trigger names are the two-space-indented keys.
function onTriggerNames(text) {
  const start = text.indexOf('\non:\n');
  assert.notEqual(start, -1, 'workflow must declare an on: block');
  const block = text.slice(start + 'on:\n'.length).split(/^\S/m)[0];
  return [...block.matchAll(/^  ([a-z_]+):/gm)].map((m) => m[1]);
}

test('mutation workflow runs nightly and on manual dispatch only, never on a pull request', () => {
  // A pull_request trigger is not advisory in practice: a Prow/Tide status
  // requires every context on the head until it is declared optional, so the
  // 40-60 minute shards blocked admission on a report-only check.
  assert.deepEqual(onTriggerNames(workflow), ['schedule', 'workflow_dispatch']);
  assert.match(workflow, /^on:\n  schedule:\n    - cron: "0 5 \* \* \*"\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /pull_request/);
});

test('mutation run stays advisory: continue-on-error on every Stryker job and a null break threshold', () => {
  // Removing the PR trigger must not quietly turn a report into a gate.
  assert.equal(
    workflow.match(/^\s+continue-on-error: true$/gm)?.length,
    3,
    'the mutation job, its Stryker step and the summary job artifact download must stay continue-on-error',
  );
  const { thresholds } = JSON.parse(readFileSync(new URL('../stryker.config.json', import.meta.url), 'utf8'));
  assert.equal(thresholds.break, null);
});

test('mutation select step is the single nightly path: no pull-request selection logic left behind', () => {
  const script = step(workflow, 'Select files to mutate (one matrix entry per file)');
  assert.doesNotMatch(script, /EVENT_NAME|BASE_REF|pull_request|git diff/);
  assert.doesNotMatch(workflow, /EVENT_NAME|BASE_REF/);
  assert.match(script, /git ls-files 'src\/\*\.ts' 'src\/\*\*\/\*\.ts'/);
});

test('mutation select step: lists every tracked src file, sorted, without test or non-src files', () => {
  const cwd = repo();
  try {
    const { files, stdout } = select(cwd);
    assert.deepEqual(files, ['src/a.ts', 'src/b.ts', 'src/nested/deep.ts']);
    assert.match(stdout, /Mutating: \["src\/a\.ts","src\/b\.ts","src\/nested\/deep\.ts"\]/);
    assert.doesNotMatch(stdout, /skipping mutation run/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('mutation select step: when no src file is tracked it emits [] and the skip notice', () => {
  const cwd = repo();
  try {
    rmSync(join(cwd, 'src'), { recursive: true, force: true });
    commitAll(cwd, 'drop src');
    const { files, stdout } = select(cwd);
    assert.deepEqual(files, []);
    assert.match(stdout, /No tracked src files; skipping mutation run\./);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('mutation select step: splits src/subscriber.ts into two line-range matrix entries', () => {
  const cwd = repo();
  try {
    writeFileSync(join(cwd, 'src', 'subscriber.ts'), 'export const sub = 1;\n\n// mutation-shard-cut\nexport const sub2 = 2;\n');
    commitAll(cwd, 'touch subscriber');
    const { files } = select(cwd);
    assert.deepEqual(files, [
      'src/a.ts',
      'src/b.ts',
      'src/nested/deep.ts',
      'src/subscriber.ts:1-3',
      'src/subscriber.ts:4-9999',
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('mutation select step: a file without a mutation-shard-cut comment is listed whole', () => {
  // The cut is opt-in per source file: only a file that carries the comment
  // is split, so deleting a comment silently un-splits its file -- which the
  // pinned-marker test below catches for the files too big for one shard.
  const cwd = repo();
  try {
    writeFileSync(join(cwd, 'src', 'subscriber.ts'), 'export const sub = 1;\n');
    commitAll(cwd, 'subscriber without cut');
    const { files } = select(cwd);
    assert.deepEqual(files, ['src/a.ts', 'src/b.ts', 'src/nested/deep.ts', 'src/subscriber.ts']);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('mutation select step: splits a file at every mutation-shard-cut comment (two cuts, three shards)', () => {
  const cwd = repo();
  try {
    writeFileSync(join(cwd, 'src', 'multi.ts'), 'export const a = 1;\n// mutation-shard-cut\nexport const b = 1;\n// mutation-shard-cut\nexport const c = 1;\n');
    commitAll(cwd, 'touch multi');
    const { files } = select(cwd);
    assert.deepEqual(files, [
      'src/a.ts',
      'src/b.ts',
      'src/multi.ts:1-2',
      'src/multi.ts:3-4',
      'src/multi.ts:5-9999',
      'src/nested/deep.ts',
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('mutation job only runs when the select step produced files', () => {
  assert.match(workflow, /\n  mutation:\n    needs: select\n    if: needs\.select\.outputs\.files != '\[\]'\n/);
  assert.match(workflow, /file: \$\{\{ fromJSON\(needs\.select\.outputs\.files\) \}\}/);
});

// The per-shard jobs are continue-on-error, so a shard killed at the step
// timeout still ends "success"; the run level needs its own count of how many
// shards were actually measured (#662).
test('mutation workflow records each shard outcome for a run-level summary job', () => {
  assert.match(workflow, /\n  summary:\n    needs: \[select, mutation\]\n    if: \$\{\{ !cancelled\(\) && needs\.select\.outputs\.files != '\[\]' \}\}\n/);
  const record = step(workflow, 'Record shard outcome');
  assert.match(record, /mkdir -p shard-outcome/);
  assert.match(record, /printf '%s\\t%s\\n' "\$OUTCOME" "\$FILE"/);
  assert.match(workflow, /name: mutation-outcome-\$\{\{ github\.run_id \}\}-\$\{\{ strategy\.job-index \}\}/);
  assert.match(workflow, /pattern: mutation-outcome-\$\{\{ github\.run_id \}\}-\*/);
});

function runSummaryStep(dir, files) {
  const summaryFile = join(dir, 'summary.md');
  writeFileSync(summaryFile, '');
  const r = spawnSync('bash', ['-euo', 'pipefail', '-c', step(workflow, 'Run-level mutation summary')], {
    cwd: dir,
    env: { ...isolatedEnv, FILES: JSON.stringify(files), GITHUB_STEP_SUMMARY: summaryFile },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  return readFileSync(summaryFile, 'utf8');
}

function outcomeDir(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-mutation-summary-'));
  mkdirSync(join(dir, 'shard-outcomes'));
  for (const [index, outcome, file] of entries) {
    writeFileSync(join(dir, 'shard-outcomes', index), `${outcome}\t${file}\n`);
  }
  return dir;
}

test('run-level summary step counts shards whose Stryker step did not succeed', () => {
  const dir = outcomeDir([
    ['0', 'success', 'src/a.ts'],
    ['1', 'success', 'src/b.ts'],
    ['2', 'failure', 'src/cli.ts:1-446'],
  ]);
  try {
    const text = runSummaryStep(dir, ['src/a.ts', 'src/b.ts', 'src/cli.ts:1-446']);
    assert.match(text, /1 of 3 shards not measured/);
    assert.match(text, /`src\/cli\.ts:1-446`: Stryker exited `failure`; no score reported/);
    assert.doesNotMatch(text, /recorded no outcome/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-level summary step reports a fully measured run', () => {
  const dir = outcomeDir([
    ['0', 'success', 'src/a.ts'],
    ['1', 'success', 'src/b.ts'],
  ]);
  try {
    const text = runSummaryStep(dir, ['src/a.ts', 'src/b.ts']);
    assert.match(text, /All 2 shards measured\./);
    assert.doesNotMatch(text, /not measured/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run-level summary step counts shards whose job died before recording an outcome', () => {
  const dir = outcomeDir([
    ['0', 'success', 'src/a.ts'],
    ['1', 'failure', 'src/b.ts'],
  ]);
  try {
    const text = runSummaryStep(dir, ['src/a.ts', 'src/b.ts', 'src/cli.ts:447-9999']);
    assert.match(text, /2 of 3 shards not measured/);
    assert.match(text, /1 shard\(s\) recorded no outcome at all/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Stryker only mutates a node that lies entirely inside one --mutate line
// range, so a statement or class member crossing a range boundary would lose
// its mutants from every shard without any signal.
// The select step cuts after the line holding the mutation-shard-cut comment.
function lineRangeBoundaries(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line, i) => (line.includes('mutation-shard-cut') ? [i + 1] : []));
}

function straddlingNodes(path, boundaries) {
  const sf = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const found = [];
  const check = (node) => {
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const end = sf.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    for (const b of boundaries) {
      if (start <= b && end > b) {
        if (ts.isClassLike(node)) node.members.forEach(check);
        else found.push(`${ts.SyntaxKind[node.kind]} at lines ${start}-${end} straddles the cut after line ${b}`);
      }
    }
  };
  sf.statements.forEach(check);
  return found;
}

// Inside Stryker's sandbox the src/ files are instrumented copies, whose
// line layout differs from the real source, so the cut appears to straddle a
// member and the dry run aborts before any mutant is measured. A text guard
// cannot kill a mutant anyway; `npm test` still runs it (#425).
test('mutation select step: the cut comment generalizes to any src file, and no cut splits a statement or class member', {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/, which Stryker instruments in its sandbox',
}, () => {
  const script = step(workflow, 'Select files to mutate (one matrix entry per file)');
  // The split mechanism must not hardcode a file list: any tracked source
  // file carrying the comment is split at its own cut lines.
  assert.match(script, /grep -q 'mutation-shard-cut'/);
  assert.doesNotMatch(script, /subscriber\.ts/);

  // These files provably cannot fit one runner window as a single shard
  // (src/attach.ts needed 116 minutes and src/subscriber.ts never completed
  // whole at all on the 2026-12-21 nightly), so each must keep at least one
  // cut -- deleting the comment would silently put the shard back over the
  // bound (#662). src/cli.ts needed 158 minutes whole until #725 split it
  // into cli.ts, cli-subscribe.ts, cli-watch.ts and cli-commands.ts; each
  // piece fits a runner window, so it deliberately carries no cut and must
  // not be added back to this list unless a piece outgrows its window.
  for (const rel of ['src/attach.ts', 'src/subscriber.ts']) {
    const path = new URL(`../${rel}`, import.meta.url).pathname;
    const boundaries = lineRangeBoundaries(path);
    assert.ok(boundaries.length >= 1, `${rel} must carry a mutation-shard-cut comment: whole, its shard exceeds the runner window`);
    assert.deepEqual(
      straddlingNodes(path, boundaries),
      [],
      `Stryker drops mutants for nodes crossing a --mutate line range; move the mutation-shard-cut comment in ${rel} to a gap between members`,
    );
  }

  // Any other src file may carry cuts too; the straddle rule holds for all
  // of them.
  const srcDir = new URL('../src/', import.meta.url).pathname;
  for (const name of readdirSync(srcDir, { recursive: true, encoding: 'utf8' })) {
    if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue;
    const path = join(srcDir, name);
    const boundaries = lineRangeBoundaries(path);
    if (boundaries.length === 0) continue;
    assert.deepEqual(
      straddlingNodes(path, boundaries),
      [],
      `Stryker drops mutants for nodes crossing a --mutate line range; move the mutation-shard-cut comment in ${name} to a gap between members`,
    );
  }
});

test('line-range guard flags a node that crosses the cut', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-mutation-straddle-'));
  try {
    const file = join(dir, 'x.ts');
    writeFileSync(file, 'class A {\n  m() {\n    return 1;\n  }\n  n() {}\n}\n');
    assert.deepEqual(straddlingNodes(file, [4]), []);
    assert.equal(straddlingNodes(file, [3]).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// #669: every job in this workflow is advisory or continue-on-error, so a
// nightly that measures nothing used to finish green with no durable signal
// (the silent-death mode of #425, #462 and #496). #752 extended the gate: a
// scheduled run that measures only part of the tree must not finish green
// either. The notify job must follow the fossa/auto-release
// search-then-create convention for exactly the shapes that leave the
// nightly short of a full report — select failed, no shard produced a
// measurement, or fewer shards reported than were selected — and stay quiet
// on the known non-failures: a fully measured run, a run cancelled
// mid-flight, and an empty selection. Mutation scores stay advisory: a
// measured shard with a low score never alerts.
test('mutation notify job waits for every shard and can write issues', () => {
  assert.match(workflow, /\n  notify:\n    name: [^\n]*\n    needs: \[select, mutation\]\n    if: always\(\)\n/);
  assert.match(workflow, /SELECT_RESULT: \$\{\{ needs\.select\.result \}\}/);
  assert.match(workflow, /FILES: \$\{\{ needs\.select\.outputs\.files \}\}/);
  const notify = workflow.split('\n  notify:')[1];
  assert.match(notify, /issues: write/);
  assert.match(notify, /actions: read/);
});

test('mutation notify step alerts on total failure and stays quiet on degraded states', () => {
  const script = step(workflow, 'Alert that the nightly did not measure every selected shard');
  const baseEnv = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk',
    GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'Mutation (advisory)',
    GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  // Mock `gh`: `api` answers the artifacts and jobs listings by path, `issue
  // list` echoes the existing tracking issue number (or nothing), and every
  // other `issue` subcommand is recorded on stdout for the assertions.
  const quoted = (lines) => lines.map((l) => `'${l}'`).join(' ');
  const run = ({ select, files = '["src/a.ts"]', artifacts = ['mutation-report-7-0'], cancelled = [], existing = '' }) =>
    spawnSync('bash', ['-e', '-c', `
      gh() {
        case "$1" in
          api)
            case "$3" in
              *artifacts) printf '%s\\n' ${quoted(artifacts)};;
              *jobs) printf '%s\\n' ${quoted(cancelled)};;
            esac ;;
          issue)
            if [ "$2" = list ]; then
              printf '%s\\n' '${existing}'
            else
              printf 'gh %s\\n' "$*"
            fi ;;
        esac
      }
      ${script}
    `], { env: { ...baseEnv, SELECT_RESULT: select, FILES: files }, encoding: 'utf8' });

  // select failed: alert, comment on an open tracking issue instead of
  // duplicating it, and fail red so the run is not silently green.
  for (const [existing, verb] of [['', 'create'], ['42', 'comment 42']]) {
    const r = run({ select: 'failure', artifacts: [], existing });
    assert.notEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `, 'm'));
    assert.match(r.stdout, /runbooks\/mutation-nightly-failure\.md/);
    assert.match(r.stdout, /actions\/runs\/7/);
  }

  // select succeeded and every selected shard measured: quiet and green.
  // The count is of reports, not scores, so a low score on a measured shard
  // never alerts.
  let r = run({ select: 'success' });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /gh issue/);
  assert.match(r.stdout, /All 1 selected shard\(s\) produced a report/);

  // A multi-shard selection fully measured: quiet and green.
  r = run({
    select: 'success',
    files: '["src/a.ts", "src/b.ts", "src/cli.ts:1-446"]',
    artifacts: ['mutation-report-7-0', 'mutation-report-7-1', 'mutation-report-7-2'],
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /gh issue/);
  assert.match(r.stdout, /All 3 selected shard\(s\) produced a report/);

  // Nothing to mutate, and a run stopped before selection finished: quiet.
  for (const args of [{ select: 'success', files: '[]' }, { select: 'cancelled' }]) {
    r = run(args);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /gh issue/);
  }

  // No shard measured, but jobs were cancelled (run cancelled mid-flight):
  // quiet, the next nightly re-measures.
  r = run({ select: 'success', artifacts: [], cancelled: ['mutation (src/a.ts)', 'mutation (src/cli.ts)'] });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /gh issue/);

  // #752: only some selected shards produced a report. The run must not
  // finish green: alert on a distinct tracking issue, commenting when one is
  // already open instead of duplicating it, and fail red.
  for (const [existing, verb] of [['', 'create'], ['42', 'comment 42']]) {
    r = run({
      select: 'success',
      files: '["src/a.ts", "src/b.ts", "src/cli.ts:1-446"]',
      artifacts: ['mutation-report-7-0'],
      existing,
    });
    assert.notEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `, 'm'));
    if (existing === '') assert.match(r.stdout, /--title Mutation nightly produced an incomplete report/);
    assert.match(r.stdout, /only 1 of 3 selected shards/);
    assert.match(r.stdout, /::error::/);
  }

  // A partial result caused by cancellation (manual dispatch sharing the
  // concurrency group) is not a green run and the next nightly re-measures:
  // quiet.
  r = run({
    select: 'success',
    files: '["src/a.ts", "src/b.ts", "src/cli.ts:1-446"]',
    artifacts: ['mutation-report-7-0'],
    cancelled: ['mutation (src/b.ts)', 'mutation (src/cli.ts:1-446)'],
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /gh issue/);

  // No shard measured and nothing was cancelled: total failure, alert and
  // fail red — commenting when a tracking issue is already open.
  for (const [existing, verb] of [['', 'create'], ['42', 'comment 42']]) {
    r = run({ select: 'success', artifacts: [], existing });
    assert.notEqual(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `, 'm'));
    assert.match(r.stdout, /::error::/);
  }

  // Only mutation-report-* artifacts count as a measurement. Every shard
  // uploads a mutation-outcome-<run>-<index> artifact even when Stryker
  // fails, so a regression that loosens the grep prefix would count those,
  // silence the alert and pass the cases above — reintroducing the exact
  // silent-death mode of #669. Pin the prefix.
  r = run({ select: 'success', artifacts: ['mutation-outcome-7-0', 'mutation-outcome-7-1'] });
  assert.notEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /^gh issue create /m);
  assert.match(r.stdout, /::error::/);
});
