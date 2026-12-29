// Guards the stale workflow's failure-alert coverage (#809). The daily
// scheduled run is triggered by the Actions bot, so GitHub's failure emails
// have no recipient, and the run only delegates to the reusable stale
// workflow pinned by SHA in hivecommons/infra — a broken pin, a removed
// reusable workflow or a revoked issues: write permission left a red daily
// run and no durable signal. The notify job must search-then-create (or
// comment on) a tracking issue on a failed scheduled run only — a manual
// dispatch has a human behind it — and any successful run must close the
// open alert, so an open issue always means the sweeper is currently down
// and the next outage opens a fresh issue instead of appending to a
// recovered thread (#677). The stale bot is itself part of the alert
// lifecycle (#688, #789): every failure alert opens with lifecycle/frozen
// assuming a running sweeper, so a dead one changes alert hygiene silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/stale.yml', import.meta.url), 'utf8');

const env = {
  ...process.env,
  GITHUB_REPOSITORY: 'hivecommons/pluk',
  GITHUB_RUN_ID: '7',
  GITHUB_WORKFLOW: 'Stale Issues',
  GITHUB_REF_NAME: 'main',
  GITHUB_SERVER_URL: 'https://github.com',
};

// The alert must exist, fire on failure or cancellation of the reusable
// stale job, carry the issues: write permission, and stay scoped to the
// bot-triggered schedule — a manual dispatch already has a human behind it.
test('a failed scheduled run opens or updates an issue so maintainers are notified', () => {
  assert.match(workflow, /notify:\n\s+name: Alert maintainers on failure\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: stale\n\s+if: \(cancelled\(\) \|\| failure\(\)\) && github\.event_name == 'schedule'\n\s+permissions:\n\s+issues: write/);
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
    // The alert body points the maintainer at the runbook for the sweeper.
    assert.match(result.stdout, /stale-failure\.md/);
  }
});

// The recovery half of the notify job: a green run — the next midnight
// schedule or a manual dispatch — must close the open alert so an open
// issue never means a recovered outage (#677).
test('a successful run closes the open failure issue', () => {
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issue on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: stale\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
  const closeScript = step(workflow, 'Close the recovered failure issue');
  for (const existing of ['', '42']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${closeScript}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: Stale Issues succeeded on main/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});
