// Guards the Test workflow's failure alert (#685). A red Test run on `main`
// used to leave no durable signal: auto-release.yml exits green with
// release=false on a plain (non-bump) push, so publish.yml — the workflow
// that re-tests main's content and alerts on failure — never ran, and the
// failure surfaced only in the Actions tab while subsequent PRs tested
// against a broken main. The notify job must open or comment on a tracking
// issue on a failed or cancelled push to main, and must stay off
// pull_request runs so PRs report it as skipped and stay noise-free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');

test('a failed or cancelled Test run on main opens or updates an issue so maintainers are notified', () => {
  // The alert must need the test matrix, fire only on the push event (the
  // push trigger is already gated to branches: [main]), and carry the
  // job-level issues: write permission the search-then-create steps need.
  assert.match(
    workflow,
    /notify:[\s\S]*?needs: test\n\s+if: github\.event_name == 'push' && \(cancelled\(\) \|\| failure\(\)\)\n\s+permissions:\n\s+issues: write/
  );
  const env = {
    ...process.env,
    GITHUB_REF_NAME: 'main',
    GITHUB_REPOSITORY: 'hivecommons/pluk',
    GITHUB_RUN_ID: '9',
    GITHUB_WORKFLOW: 'Test',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const r = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${step(workflow, 'Open or update the failure issue')}
    `], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(r.stdout, /actions\/runs\/9/);
  }
});

test('the alert runs after the whole test matrix, not one leg', () => {
  // needs: test (not a per-leg leg or a subset) means the alert fires once
  // the matrix job — all os × node-version legs, fail-fast disabled — has
  // its final result, so any red leg triggers it.
  assert.match(workflow, /notify:\n\s+name: [^\n]+\n\s+runs-on: [^\n]+\n\s+timeout-minutes: \d+\n\s+needs: test\n/);
});
