// Guards the Test workflow's failure alert (#685). A red Test run on `main`
// used to leave no durable signal: auto-release.yml exits green with
// release=false on a plain (non-bump) push, so publish.yml — the workflow
// that re-tests main's content and alerts on failure — never ran, and the
// failure surfaced only in the Actions tab while subsequent PRs tested
// against a broken main. The notify job must open or comment on a tracking
// issue on a failed or cancelled push to main, and must stay off
// pull_request runs so PRs report it as skipped and stay noise-free. The
// close-alert job is the recovery half (#677, the convention publish.yml,
// fossa.yml and scorecard.yml follow): a green push to main closes the open
// alert, so an open issue always means main is currently red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');

const env = {
  ...process.env,
  GITHUB_REF_NAME: 'main',
  GITHUB_REPOSITORY: 'hivecommons/pluk',
  GITHUB_RUN_ID: '9',
  GITHUB_WORKFLOW: 'Test',
  GITHUB_SERVER_URL: 'https://github.com',
};

test('a failed or cancelled Test run on main opens or updates an issue so maintainers are notified', () => {
  // The alert must need the test matrix, fire only on the push event (the
  // push trigger is already gated to branches: [main]), and carry the
  // job-level issues: write permission the search-then-create steps need.
  assert.match(
    workflow,
    /notify:[\s\S]*?needs: test\n\s+if: github\.event_name == 'push' && \(cancelled\(\) \|\| failure\(\)\)\n\s+permissions:\n\s+issues: write/
  );
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const r = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${step(workflow, 'Open or update the failure issue')}
    `], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(r.stdout, /actions\/runs\/9/);
    // The alert body links the runbook, like every other failure alert.
    assert.match(r.stdout, /runbooks\/test-failure\.md/);
  }
});

test('the alert runs after the whole test matrix, not one leg', () => {
  // needs: test (not a per-leg leg or a subset) means the alert fires once
  // the matrix job — all os × node-version legs, fail-fast disabled — has
  // its final result, so any red leg triggers it.
  assert.match(workflow, /notify:\n\s+name: [^\n]+\n\s+runs-on: [^\n]+\n\s+timeout-minutes: \d+\n\s+needs: test\n/);
});

// The recovery half of the notify job: a green push to main — not a green
// pull_request run, which tests the PR's merge of main rather than main
// itself — must close the open alert so an open issue never means a
// recovered outage (#677).
test('a successful push to main closes the open failure issue', () => {
  assert.match(
    workflow,
    /close-alert:\n\s+name: Close the failure issue on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: test\n\s+if: github\.event_name == 'push' && success\(\)\n\s+permissions:\n\s+issues: write/
  );
  const closeScript = step(workflow, 'Close the recovered failure issue');
  for (const existing of ['', '42']) {
    const r = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${closeScript}
    `], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    if (existing) {
      assert.match(r.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: Test succeeded on main/);
      assert.match(r.stdout, /actions\/runs\/9/);
    } else {
      assert.equal(r.stdout, '');
    }
  }
});
