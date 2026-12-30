// Guards the Scorecard workflow's failure-alert coverage. The weekly
// scheduled run is triggered by the Actions bot, so GitHub's failure emails
// have no recipient, and the pinned reusable workflow the analysis delegates
// to only runs the scan and uploads SARIF (publish_results: false, no public
// badge) — a failed run used to leave no durable signal anywhere: a red
// Actions entry and a code-scanning tab silently going stale (#687). The
// notify job must search-then-create (or comment on) a tracking issue on a
// failed scheduled run only — a push to main already emails the pusher — and
// any successful run must close the open alert, so an open issue always means
// the weekly scan is currently down and the next outage opens a fresh issue
// instead of appending to a recovered thread (#677).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/scorecard.yml', import.meta.url), 'utf8');

const env = {
  ...process.env,
  GITHUB_REPOSITORY: 'hivecommons/pluk',
  GITHUB_RUN_ID: '7',
  GITHUB_WORKFLOW: 'OpenSSF Scorecard',
  GITHUB_REF_NAME: 'main',
  GITHUB_SERVER_URL: 'https://github.com',
};

// The analysis job inherits the workflow-level grants. Nothing on its path
// requests an OIDC token (publish_results: false), so id-token: write would
// only let a compromised pin mint tokens as this repository (#848).
test('the workflow grants only the permissions the analysis uses', () => {
  const block = workflow.match(/^permissions:\n((?: {2}.+\n)+)/m);
  assert.ok(block, 'scorecard.yml must declare workflow-level permissions');
  assert.deepEqual(block[1].trim().split(/\n\s*/).sort(), [
    'actions: read',
    'contents: read',
    'security-events: write',
  ]);
  assert.doesNotMatch(workflow, /^\s*id-token:/m);
});

// The alert must exist, fire on failure or cancellation, carry the
// issues: write permission, and stay scoped to the bot-triggered schedule —
// the push-to-main trigger already emails the pusher (#687).
test('a failed scheduled run opens or updates an issue so maintainers are notified', () => {
  assert.match(workflow, /notify:\n\s+name: Alert maintainers on failure\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: analysis\n\s+if: \(cancelled\(\) \|\| failure\(\)\) && github\.event_name == 'schedule'\n\s+permissions:\n\s+issues: write/);
  const alertScript = step(workflow, 'Open or update the failure issue');
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${alertScript}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(result.stdout, /hivecommons\/pluk/);
    assert.match(result.stdout, /actions\/runs\/7/);
    assert.match(result.stdout, /scorecard-failure\.md/);
  }
});

// The recovery half of the notify job: a green run — the next Monday
// schedule, a push to main or a manual dispatch — must close the open alert
// so an open issue never means a recovered outage (#677).
test('a successful run closes the open failure issue', () => {
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issue on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: analysis\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
  const closeScript = step(workflow, 'Close the recovered failure issue');
  for (const existing of ['', '42']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${closeScript}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: OpenSSF Scorecard succeeded on main/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});
