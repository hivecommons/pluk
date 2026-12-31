// Guards the stale workflow's failure-alert coverage (#809). The daily
// scheduled run is triggered by the Actions bot, so GitHub's failure emails
// have no recipient, and the sweep runs as an inline actions/stale step —
// a removed action pin or a revoked issues: write permission must leave a
// red daily run with a durable signal, not a silent one. The notify job
// must search-then-create (or comment on) a tracking issue on a failed
// scheduled run only — a manual dispatch has a human behind it — and any
// successful run must close the open alert, so an open issue always means
// the sweeper is currently down and the next outage opens a fresh issue
// instead of appending to a recovered thread (#677). The stale bot is
// itself part of the alert lifecycle (#688, #789): every failure alert
// opens with lifecycle/frozen assuming a running sweeper, so a dead one
// changes alert hygiene silently.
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

// The alert must exist, fire on failure or cancellation of the stale job,
// carry the issues: write permission, and stay scoped to the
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

// The sweep must run inline (#874): the infra reusable this workflow used to
// call wraps its only step in continue-on-error, so a failed sweep still
// reported job success — the notify job above could never fire for it, and
// the close-alert job closed the tracker on the falsely-green run, masking
// the outage as recovered. A caller cannot see or override step outcomes
// inside a called workflow, so the delegation could not be fixed from this
// file; inline, a failed actions/stale step fails the job and the if:
// conditions above do their work. The assertions read the stale job's own
// block, so provenance comments naming the old reusable or the swallowed
// flag do not trip them.
test('the sweep runs inline, SHA-pinned, with nothing swallowing its outcome', () => {
  const job = workflow.split('  stale:\n')[1].split('\n  notify:')[0];
  assert.match(job, /runs-on: ubuntu-latest/, 'the stale job must be a regular job, not a reusable-workflow call');
  assert.match(job, /- uses: actions\/stale@[0-9a-f]{40}/, 'the sweep must run actions/stale pinned by full SHA');
  assert.doesNotMatch(job, /continue-on-error:/, 'a continue-on-error on the sweep would bring back the #874 false-green failure path');
  assert.doesNotMatch(job, /uses: hivecommons\/infra\//, 'delegating to the infra reusable brings back the swallowed failure path (#874)');
});
