// Guards the release-train check (#682): the inverse of a failed release —
// no version bump at all, so merges accumulate unreleased on main — had no
// signal until this workflow. The measure step must turn "days since the
// latest v* tag" and "waiting changelog.d/ fragments" into an idle verdict at
// the #682 thresholds (14 days or 20 fragments), and fail rather than guess
// when no tag exists. The alert step must follow the auto-release.yml/fossa.yml
// search-then-create convention, but on the stable "Release train idle:" title
// prefix (the counts in the title move with every run, so an exact-title
// search would open a duplicate issue per new count), and stay green: an idle
// train is a maintainer process condition, not an infrastructure fault.
//
// The notify/close-alert pair (#786) guards the detector itself: the scheduled
// run is triggered by the Actions bot, so GitHub's failure emails have no
// recipient, and the runbooks index's symptom for this workflow is the
// "Release train idle:" issue it opens — a red run left no durable signal at
// all. A failed scheduled run must search-then-create (or comment on) a
// "Release train check failed" issue and any successful run must close it
// (#677 convention), on a title that cannot collide with the idle tracker.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { step, outputs } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/release-train.yml', import.meta.url), 'utf8');
const measure = step(workflow, 'Measure the unreleased backlog');
const alert = step(workflow, 'Alert that the release train is idle');

// Run the measure step's actual shell in a temp checkout with a changelog.d/
// of `fragments` fragment files (plus the exempt README.md), a git mock whose
// latest tag is v0.13.0 dated MOCK_DAYS days ago, and 41 commits since. The
// tag's commit date is a %ct epoch computed here in JS: the mock must not call
// `date` itself, because the macOS runners' BSD date accepts neither -Is nor
// -d, and the step's shell runs verbatim on those hosts.
const runMeasure = ({ days, fragments }) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-release-train-'));
  const output = join(cwd, 'github-output');
  mkdirSync(join(cwd, 'changelog.d'));
  for (let i = 0; i < fragments; i += 1) writeFileSync(join(cwd, 'changelog.d', `fixed-${i}.md`), '- x\n');
  writeFileSync(join(cwd, 'changelog.d', 'README.md'), 'exempt\n');
  writeFileSync(output, '');
  const tagEpoch = Math.floor((Date.now() - days * 86_400_000) / 1000);
  const result = spawnSync('bash', ['-c', `
    git() {
      case "$1 $2" in
        'tag --list'*) printf 'v0.13.0\\nv0.12.0\\n';;
        'log -1'*) echo ${tagEpoch};;
        'rev-list'*) echo 41;;
        *) echo "unexpected git call: $*" >&2; return 99;;
      esac
    }
    ${measure}
  `], { cwd, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(cwd, 'summary') }, encoding: 'utf8' });
  try {
    return { result, out: outputs(output) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test('the release train is idle once the age or fragment threshold is exceeded', () => {
  for (const [days, fragments] of [[20, 2], [3, 25], [14, 20], [30, 0]]) {
    const { result, out } = runMeasure({ days, fragments });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(out, { tag: 'v0.13.0', days: String(days), fragments: String(fragments), commits: '41', idle: 'true' }, `${days}d/${fragments}f`);
  }
});

test('a recent tag with few fragments is not idle', () => {
  for (const [days, fragments] of [[3, 2], [13, 19], [0, 0]]) {
    const { result, out } = runMeasure({ days, fragments });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(out.idle, 'false', `${days}d/${fragments}f`);
    assert.equal(out.tag, 'v0.13.0');
  }
});

test('a repository with no v* tag fails the measurement instead of guessing', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-release-train-'));
  const output = join(cwd, 'github-output');
  mkdirSync(join(cwd, 'changelog.d'));
  writeFileSync(output, '');
  try {
    const result = spawnSync('bash', ['-c', `
      git() {
        case "$1 $2" in
          'tag --list'*) return 0;;
          *) echo "unexpected git call: $*" >&2; return 99;;
        esac
      }
      ${measure}
    `], { cwd, env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(cwd, 'summary') }, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /::error::No v\* tag exists/);
    assert.deepEqual(outputs(output), {});
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('the idle alert comments on an open tracker or creates one, and stays green', () => {
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /if: steps\.train\.outputs\.idle == 'true'/);
  const env = {
    ...process.env,
    TAG: 'v0.13.0', DAYS: '20', FRAGMENTS: '24', COMMITS: '41',
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'Release train check', GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${alert}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(result.stdout, /hivecommons\/pluk/);
    // The search must key on the stable prefix, not the moving counts.
    assert.match(result.stderr, /gh issue list --repo hivecommons\/pluk --state open --search "Release train idle:" in:title/);
    if (verb === 'create') {
      assert.match(result.stdout, /--title Release train idle: 24 unreleased changes since v0.13.0/);
    } else {
      assert.match(result.stdout, /gh issue comment 42 /);
    }
    // The body points the maintainer at the release procedure and the run.
    assert.match(result.stdout, /runbooks\/publish-failure\.md/);
    assert.match(result.stdout, /CONTRIBUTING\.md/);
    assert.match(result.stdout, /actions\/runs\/7/);
  }
});

test('the check is scheduled weekly and manually dispatchable', () => {
  assert.match(workflow, /schedule:\n\s+- cron: "30 6 \* \* 1"\n\s+workflow_dispatch:/);
});

test('a healthy run closes the open idle tracker and does nothing when none is open', () => {
  assert.match(workflow, /if: steps\.train\.outputs\.idle == 'false'/);
  const close = step(workflow, 'Close the idle tracker once the train is healthy');
  const env = {
    ...process.env,
    TAG: 'v0.14.0', DAYS: '5', FRAGMENTS: '0',
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const existing of ['42', '']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${close}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /gh issue list --repo hivecommons\/pluk --state open --search "Release train idle:" in:title/);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: 5 days since v0\.14\.0/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});

// #786: the detector's own failure must leave a durable signal. The notify
// job must exist, fire on failure or cancellation of the scheduled run only
// (a manual dispatch has a human behind it), carry the issues: write
// permission, and search-then-create or comment like every other alert in
// the repo.
test('a failed scheduled run opens or updates an issue so maintainers are notified', () => {
  assert.match(workflow, /notify:\n\s+name: Alert maintainers on failure\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: check\n\s+if: \(cancelled\(\) \|\| failure\(\)\) && github\.event_name == 'schedule'\n\s+permissions:\n\s+issues: write/);
  const notify = step(workflow, 'Open or update the failure issue');
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'Release train check', GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${notify}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(result.stdout, /hivecommons\/pluk/);
    assert.match(result.stdout, /actions\/runs\/7/);
    // The alert body points the maintainer at the runbook for the detector.
    assert.match(result.stdout, /release-train-check-failure\.md/);
    assert.match(result.stdout, /Release train idle:/);
  }
});

// The recovery half of the notify job (#677): a green run — the next Monday
// schedule or a manual dispatch — must close the open failure issue so an
// open issue never means a recovered outage.
test('a successful run closes the open failure issue and does nothing when none is open', () => {
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issue on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: check\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
  const close = step(workflow, 'Close the recovered failure issue');
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'Release train check', GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const existing of ['42', '']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${close}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /gh issue list --repo hivecommons\/pluk --state open --search "Release train check failed" in:title/);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: Release train check succeeded on main/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});

// The failure alert and the idle tracker are separate issues maintained by
// the same workflow: GitHub's "in:title" search is a substring match, so
// either title containing the other's search phrase would make each alert
// comment on (or close) the other's tracker.
test('the failure issue searches a title distinct from the idle tracker', () => {
  const notify = step(workflow, 'Open or update the failure issue');
  const close = step(workflow, 'Close the recovered failure issue');
  for (const script of [notify, close]) {
    const failure = script.match(/title="([^"]+)"/)[1];
    assert.equal(failure, 'Release train check failed');
    assert.match(script, /--search "\\"\$title\\" in:title/);
  }
  const idle = alert.match(/--search "\\"(.+?)\\" in:title/)[1];
  assert.equal(idle, 'Release train idle:');
  assert.ok(!'Release train check failed'.includes(idle), 'the failure search would match idle-tracker titles');
  assert.ok(!idle.includes('Release train check failed'), 'the idle search would match the failure-issue title');
});
