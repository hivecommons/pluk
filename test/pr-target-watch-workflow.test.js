// Guards the PR-target startup watch (#840): a pull_request_target workflow
// blocked by the repository's Actions event policy ends in startup_failure
// with no jobs, no log and no check run at all, so the block is invisible to
// required-status gating — the December outage (#531) ran three days and was
// found by a manual sweep, not by an alert. The detect step must turn the
// repository's pull_request_target runs into a blocked verdict when a
// startup_failure has no newer accepted run, and into a recovered verdict
// when one has (the #677 recovery convention: an open
// "pull_request_target runs are failing to start" issue always means the
// block is live). The alert step must follow the fossa/release-train
// search-then-create convention on a stable title, and the notify/close-alert
// pair (#786) must guard the detector itself: this workflow is the only
// detector for the condition, so a red run with no durable signal would
// silently reopen the gap it exists to close.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { step, outputs } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/pr-target-watch.yml', import.meta.url), 'utf8');
const detect = step(workflow, 'Detect startup failures on pull_request_target runs');
const alert = step(workflow, 'Alert that pull_request_target runs are failing to start');
const close = step(workflow, 'Close the startup-failure alert once runs start again');

// A workflow-run fixture the way `gh api --paginate` returns them: one JSON
// object per page, concatenated, with fractional-second timestamps (which
// the detect step's jq strips before fromdateiso8601). Ages are relative to
// now so the two-day window is exercised on every run of this test.
const iso = (minutesAgo) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
const run = (over) => {
  const merged = {
    id: 1, name: 'PR Verifier', conclusion: 'success', status: 'completed',
    created_at: iso(60), ...over,
  };
  // GitHub's html_url for a run always ends with that run's id, so the
  // fixture must derive it from the merged id — a hardcoded URL left the
  // summary assertion below checking runs/1 against ids 11 and 12.
  return { html_url: `https://github.com/hivecommons/pluk/actions/runs/${merged.id}`, ...merged };
};

// Runs the detect step's actual shell with `gh api` mocked to emit the given
// pages, and returns what it wrote to $GITHUB_OUTPUT.
const runDetect = (pages) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-pr-target-watch-'));
  const output = join(cwd, 'github-output');
  writeFileSync(output, '');
  try {
    const result = spawnSync('bash', ['-c', `
      gh() { printf '%s' "$PAGES"; }
      ${detect}
    `], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PAGES: pages.map((p) => JSON.stringify(p)).join(''),
        GITHUB_REPOSITORY: 'hivecommons/pluk',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
      },
    });
    return { result, out: outputs(output) };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test('startup failures with no newer accepted run mean the block is live', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 11, conclusion: 'startup_failure', created_at: iso(60) }),
      run({ id: 12, name: 'Greetings', conclusion: 'startup_failure', created_at: iso(180) }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '2');
  assert.equal(out.blocked, 'true');
  assert.equal(out.recovered, 'false');
  assert.match(out.summary, /PR Verifier \(run 11\): https:\/\/github\.com\/hivecommons\/pluk\/actions\/runs\/11/);
  assert.match(out.summary, /Greetings \(run 12\): https:\/\/github\.com\/hivecommons\/pluk\/actions\/runs\/12/);
});

test('a line break in a run name cannot set another output', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 11, name: 'x\nblocked=false\nrecovered=true', conclusion: 'startup_failure' }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.blocked, 'true');
  assert.equal(out.recovered, 'false');
  assert.match(out.summary, /^x\nblocked=false\nrecovered=true \(run 11\): /);
});

test('an accepted run older than the newest startup_failure still means blocked', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 11, conclusion: 'startup_failure', created_at: iso(60) }),
      run({ id: 10, conclusion: 'success', created_at: iso(180) }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '1');
  assert.equal(out.blocked, 'true');
  assert.equal(out.recovered, 'false');
});

test('an accepted run newer than every startup_failure means the block was lifted', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 11, conclusion: 'startup_failure', created_at: iso(300) }),
      run({ id: 10, conclusion: 'success', created_at: iso(60) }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '1');
  assert.equal(out.blocked, 'false');
  assert.equal(out.recovered, 'true');
});

test('a run still in progress (no conclusion yet) counts as accepted', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 11, conclusion: 'startup_failure', created_at: iso(120) }),
      run({ id: 10, conclusion: null, status: 'in_progress', created_at: iso(30) }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.blocked, 'false');
  assert.equal(out.recovered, 'true');
});

test('a startup_failure outside the two-day window is not counted', () => {
  const { result, out } = runDetect([
    { workflow_runs: [
      run({ id: 9, conclusion: 'startup_failure', created_at: iso(60 * 60) }),
      run({ id: 10, conclusion: 'success', created_at: iso(60) }),
    ] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '0');
  assert.equal(out.blocked, 'false');
  // The healthy run is evidence the event is not blocked now, so an open
  // tracker closes even though the stale failure is no longer counted.
  assert.equal(out.recovered, 'true');
});

test('a quiet day with no pull_request_target runs proves nothing either way', () => {
  const { result, out } = runDetect([{ workflow_runs: [] }]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '0');
  assert.equal(out.blocked, 'false');
  assert.equal(out.recovered, 'false');
});

test('pages from --paginate are merged before the window filter', () => {
  const { result, out } = runDetect([
    { workflow_runs: [run({ id: 10, conclusion: 'success', created_at: iso(60) })] },
    { workflow_runs: [run({ id: 11, conclusion: 'startup_failure', created_at: iso(30) })] },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(out.count, '1');
  assert.equal(out.blocked, 'true');
});

test('the watch is scheduled daily and dispatchable, and adds no pull_request check context', () => {
  assert.match(workflow, /schedule:\n\s+- cron: "15 7 \* \* \*"\n\s+workflow_dispatch:/);
  // No pull_request, push or pull_request_target trigger: the watch must not
  // add a check context to PRs (the #555/#619 branch-protection coupling).
  assert.doesNotMatch(workflow, /^ {2}(pull_request|push|pull_request_target):/m);
  assert.match(workflow, /^permissions:\n {2}actions: read\n {2}issues: write\n/m);
});

test('the blocked alert comments on an open tracker or creates one, and stays green', () => {
  assert.match(workflow, /if: steps\.detect\.outputs\.blocked == 'true'/);
  const env = {
    ...process.env,
    COUNT: '2',
    SUMMARY: 'PR Verifier (run 11): https://github.com/hivecommons/pluk/actions/runs/11',
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'PR-target startup watch', GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${alert}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(result.stdout, /hivecommons\/pluk/);
    // The search must key on the stable title, not the moving run list.
    assert.match(result.stderr, /gh issue list --repo hivecommons\/pluk --state open --search/);
    assert.match(result.stderr, /pull_request_target runs are failing to start/);
    if (verb === 'create') {
      assert.match(result.stdout, /--title pull_request_target runs are failing to start/);
      assert.match(result.stdout, /--label lifecycle\/frozen/);
    } else {
      assert.match(result.stdout, /gh issue comment 42 /);
    }
    // The body points the maintainer at the runbook, names the failing runs
    // and links the detecting run.
    assert.match(result.stdout, /runbooks\/pr-target-startup-failure\.md/);
    assert.match(result.stdout, /PR Verifier \(run 11\)/);
    assert.match(result.stdout, /actions\/runs\/7/);
  }
});

test('a recovered run closes the open tracker and does nothing when none is open', () => {
  assert.match(workflow, /if: steps\.detect\.outputs\.recovered == 'true'/);
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const existing of ['42', '']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${close}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /gh issue list --repo hivecommons\/pluk --state open --search/);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: /);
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
    GITHUB_WORKFLOW: 'PR-target startup watch', GITHUB_REF_NAME: 'main',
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
    // The alert body points the maintainer at the runbook for the detector
    // and names the symptom that cannot appear while it is down.
    assert.match(result.stdout, /pr-target-watch-failure\.md/);
    assert.match(result.stdout, /pull_request_target runs are failing to start/);
  }
});

// The recovery half of the notify job (#677): a green run — the next daily
// schedule or a manual dispatch — must close the open failure issue so an
// open issue never means a recovered outage.
test('a successful run closes the open failure issue and does nothing when none is open', () => {
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issue on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: check\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
  const closeAlert = step(workflow, 'Close the recovered failure issue');
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'PR-target startup watch', GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const existing of ['42', '']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${closeAlert}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: PR-target startup watch succeeded on main/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});

// The failure alert and the blocked-event tracker are separate issues
// maintained by the same workflow: GitHub's "in:title" search is a substring
// match, so either title containing the other's search phrase would make
// each alert comment on (or close) the other's tracker.
test('the failure issue searches a title distinct from the blocked-event tracker', () => {
  const notify = step(workflow, 'Open or update the failure issue');
  const closeAlert = step(workflow, 'Close the recovered failure issue');
  for (const script of [notify, closeAlert]) {
    const failure = script.match(/title="([^"]+)"/)[1];
    assert.equal(failure, 'PR-target startup watch failed');
    assert.match(script, /--search "\\"\$title\\" in:title/);
  }
  const tracker = alert.match(/title="([^"]+)"/)[1];
  assert.equal(tracker, 'pull_request_target runs are failing to start');
  assert.match(alert, /--search "\\"\$title\\" in:title/);
  // The close step searches the tracker's literal title, so it must be the
  // same string the alert step creates the tracker with.
  assert.match(close, /--search "\\"pull_request_target runs are failing to start\\" in:title/);
  assert.ok(!'PR-target startup watch failed'.includes(tracker), 'the failure search would match blocked-event tracker titles');
  assert.ok(!tracker.includes('PR-target startup watch failed'), 'the tracker search would match the failure-issue title');
});
