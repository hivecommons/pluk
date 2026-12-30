// Guards the label-helper permission gate (#849). `issue_comment` fires for
// any GitHub user on any open issue or PR, so a workflow triggered by it runs
// for commenters with no relationship to the repository at all. The reusable
// workflow label-helper.yml delegates to (SHA-pinned in hivecommons/infra)
// turns `/help-wanted`, `/good-first-issue` and `/hacktober-fest` comments
// into `issues.addLabels` with no permission check of its own — its only
// authorization is a bot-name exclusion — so before #849 any GitHub account
// could label arbitrary issues and PRs, including the `help wanted` and
// `good first issue` lists CONTRIBUTING.md points new contributors at, and
// the downstream `add-help-wanted.yml` automation (which runs on
// `issues: [labeled]`) cannot tell an outside-applied label from a
// maintainer's. The gate must live on the caller's job: it is evaluated
// before the reusable workflow is invoked, so the write path never runs for
// an untrusted commenter. The associations are the same
// OWNER/MEMBER/COLLABORATOR set ai-fix.yml and copilot-automation.yml use
// for their label-driven trust. The scan covers every workflow file, so a
// future workflow delegating to the same reusable inherits the constraint.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const workflows = readdirSync(new URL('../.github/workflows/', import.meta.url))
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => [name, readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')]);

const labelHelper = readFileSync(new URL('../.github/workflows/label-helper.yml', import.meta.url), 'utf8');

// Every job block that delegates to the reusable label helper.
const labelHelperJobs = workflows.flatMap(([name, workflow]) =>
  [...workflow.matchAll(/^ {2}([A-Za-z0-9_-]+):\n((?: {4}.+\n?)+)/gm)]
    .filter(([, , body]) => /^ {4}uses: hivecommons\/infra\/\.github\/workflows\/reusable-label-helper\.yml@[0-9a-f]{40}/m.test(body))
    .map(([job, id, body]) => ({ name, job, id, body })));

// Evaluates the job's `if:` gate for a given comment author_association, so
// the test checks the expression's actual behavior (which associations pass)
// rather than a literal string a reformat could silently satisfy.
const gateFor = (job, association) => {
  const gate = job.body.match(/^ {4}if: contains\(fromJSON\('(.+?)'\), github\.event\.comment\.author_association\)$/m);
  assert.ok(
    gate,
    `${job.name}: the '${job.id}' job calls reusable-label-helper with no if: gate on github.event.comment.author_association — issue_comment fires for any GitHub user, and the reusable adds labels with no permission check of its own (#849)`,
  );
  const allowed = JSON.parse(gate[1]);
  return { allowed, passes: allowed.includes(association) };
};

test('label-helper still runs on issue comments and delegates to the SHA-pinned reusable', () => {
  assert.match(labelHelper, /^ {2}issue_comment:\n {4}types: \[created\]\n/m);
  assert.match(labelHelper, /^ {4}uses: hivecommons\/infra\/\.github\/workflows\/reusable-label-helper\.yml@[0-9a-f]{40}/m);
});

test('every job delegating to reusable-label-helper gates on the commenter association', () => {
  // The workflow exists to serve comment commands; removing the delegation
  // entirely would also close #849, but then this test's subject is gone and
  // the change should say so in the PR body instead of keeping a stale guard.
  assert.ok(labelHelperJobs.length > 0, 'no workflow delegates to reusable-label-helper.yml anymore');
  for (const job of labelHelperJobs) {
    const { allowed } = gateFor(job, 'OWNER');
    assert.deepEqual(
      allowed,
      ['OWNER', 'MEMBER', 'COLLABORATOR'],
      `${job.name}: the '${job.id}' job's association gate must be the OWNER/MEMBER/COLLABORATOR set ai-fix.yml and copilot-automation.yml use for label-driven trust`,
    );
  }
});

test('the gate passes for trusted associations and blocks everyone else', () => {
  const job = labelHelperJobs.find((j) => j.name === 'label-helper.yml');
  assert.ok(job, 'label-helper.yml must gate its own delegation');
  for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
    assert.equal(gateFor(job, association).passes, true, `${association} commenters must still be able to use the label commands`);
  }
  // CONTRIBUTOR, FIRST_TIME_CONTRIBUTOR, FIRST_TIMER, NONE and NONE_PROVIDED
  // are the associations GitHub reports for outside commenters; an undefined
  // association (a future trigger whose payload carries no comment) must not
  // pass either.
  for (const association of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE', 'NONE_PROVIDED', 'MANNEQUIN', undefined]) {
    assert.equal(gateFor(job, association).passes, false, `a ${association} commenter must not reach the label-adding reusable`);
  }
});

test('the gate list matches the association gate ai-fix.yml already trusts', () => {
  const aiFix = readFileSync(new URL('../.github/workflows/ai-fix.yml', import.meta.url), 'utf8');
  const aiFixList = JSON.parse(aiFix.match(/fromJSON\('(\["OWNER"[^\n]*?)'\)/)[1]);
  const job = labelHelperJobs.find((j) => j.name === 'label-helper.yml');
  assert.deepEqual(gateFor(job, 'OWNER').allowed, aiFixList, 'the two gates must stay in sync so a label command and an ai-fix run trust the same set of people');
});
