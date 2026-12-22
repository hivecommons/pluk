// Guards the FOSSA workflow's event-conditional behavior around a missing
// FOSSA_API_KEY, and the policy-test step's retry behavior. `fossa analyze`
// returns before FOSSA has finished building the revision server-side, so a
// PR whose CI starts right after a merge to main used to fail red with
// "Revision for locator ... was not found" (#615). The step must retry that
// specific error (and only that error) while the base analysis settles.
// Separately, a missing key used to skip green on every event (#636), so a
// rotated or lost secret stopped license scanning on main with no failed
// run and no alert; the skip must now stay PR-only, and every other event
// must open/comment on a tracking issue and fail the run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/fossa.yml', import.meta.url), 'utf8');
const script = step(workflow, 'Run FOSSA policy test');
const BASE = '61635906ca264f581916a30e6cf5c1e2878e9a0d';
const NOT_FOUND = `Error: Revision for locator (custom+162/hivecommons/pluk$${BASE}) was not found. Please ensure provided project and revision exists in FOSSA org`;

const sh = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

// Execute the step's actual shell against a mocked `fossa` CLI. Each entry
// of `calls` is one invocation's output and exit status. The mock records
// its arguments to args.txt and each retry sleep to sleeps.txt so the
// counters survive the step exiting 1 and the pipeline's subshell. `sleep` is a no-op so retries never
// slow the suite down.
const run = (calls) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-fossa-'));
  const cases = calls.map(({ out, status }, i) => `${i + 1}) printf '%s\\n' ${sh(out)}; return ${status};;`).join('\n        ');
  const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', `
    fossa() {
      # The step runs fossa inside a pipeline (a subshell), so the call
      # counter must live on disk to survive between invocations.
      calls=$(( $(cat calls.txt 2>/dev/null || echo 0) + 1 ))
      echo "$calls" > calls.txt
      printf '%s\\n' "$*" >> args.txt
      case "$calls" in
        ${cases}
        *) printf '%s\\n' 'unexpected extra fossa invocation'; return 99;;
      esac
    }
    sleep() {
      echo slept >> sleeps.txt
    }
    ${script}
  `], { cwd, env: { ...process.env, FOSSA_DIFF_REVISION: BASE }, encoding: 'utf8' });
  const lines = (file) => (existsSync(join(cwd, file)) ? readFileSync(join(cwd, file), 'utf8').split('\n').filter(Boolean) : []);
  try {
    return { result, args: lines('args.txt'), sleeps: lines('sleeps.txt').length };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};

test('policy test retries while the base revision analysis is pending, then passes', () => {
  const { result, args, sleeps } = run([
    { out: NOT_FOUND, status: 1 },
    { out: NOT_FOUND, status: 1 },
    { out: 'policy: 0 issues', status: 0 },
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(args, Array(3).fill(`test --project hivecommons/pluk --diff ${BASE}`));
  assert.equal(sleeps, 2);
});

test('a policy violation that exits 0 fails the step without retrying', () => {
  // fossa sometimes exits 0 on a failed test; the output marker is the verdict.
  const { result, args, sleeps } = run([{ out: 'Test failed. Number of issues found: 1', status: 0 }]);
  assert.notEqual(result.status, 0);
  assert.equal(args.length, 1);
  assert.equal(sleeps, 0);
});

test('a fatal fossa error fails the step without retrying', () => {
  const { result, args, sleeps } = run([{ out: 'A fatal error occurred', status: 1 }]);
  assert.notEqual(result.status, 0);
  assert.equal(args.length, 1);
  assert.equal(sleeps, 0);
});

test('an unrelated failure exit is not retried', () => {
  const { result, args, sleeps } = run([{ out: 'Error: something else entirely', status: 2 }]);
  assert.notEqual(result.status, 0);
  assert.equal(args.length, 1);
  assert.equal(sleeps, 0);
});

test('a base revision FOSSA never analyses fails the step after the retry budget', () => {
  const { result, args, sleeps } = run(Array.from({ length: 10 }, () => ({ out: NOT_FOUND, status: 1 })));
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /published no analysis for base revision/);
  assert.equal(args.length, 10);
  assert.equal(sleeps, 9);
});

// A fork PR cannot see repository secrets, so a missing key there is by
// design and must keep skipping green; the gate must be PR-only (#636).
test('a missing FOSSA_API_KEY skips green only on pull_request events', () => {
  assert.match(
    workflow,
    /name: Skip when FOSSA_API_KEY is not configured\n\s+if: env\.FOSSA_API_KEY == '' && github\.event_name == 'pull_request'/,
  );
});

// Off pull_request (push to main, workflow_dispatch) a missing key means
// scanning has silently stopped: the alert step must leave a durable issue
// (commenting on an open one instead of duplicating it, per the
// auto-release.yml convention) and exit 1 so the run goes red (#636).
test('a missing FOSSA_API_KEY off pull_request alerts on an issue and fails the run', () => {
  assert.match(workflow, /issues: write/);
  assert.match(
    workflow,
    /name: Alert when FOSSA_API_KEY is not configured\n\s+if: env\.FOSSA_API_KEY == '' && github\.event_name != 'pull_request'/,
  );
  const alertScript = step(workflow, 'Alert when FOSSA_API_KEY is not configured');
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk',
    GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'FOSSA license scan',
    GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${alertScript}
    `], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(result.stdout, /hivecommons\/pluk/);
    assert.match(result.stdout, /actions\/runs\/7/);
  }
});

// The recovery half of the alert above: once a scan actually runs on a
// non-PR event, FOSSA_API_KEY is configured again, so the open alert must
// close — an open issue means scanning is currently down, and the next
// outage opens a fresh issue instead of appending to a recovered thread
// (#677). The event gate mirrors the alert step's so a fork PR's read-only
// GITHUB_TOKEN never attempts the write.
test('a running scan on a non-PR event closes the open not-configured alert', () => {
  assert.match(
    workflow,
    /name: Close the not-configured alert once a scan runs\n\s+if: env\.FOSSA_API_KEY != '' && github\.event_name != 'pull_request'/,
  );
  const closeScript = step(workflow, 'Close the not-configured alert once a scan runs');
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: 'hivecommons/pluk',
    GITHUB_RUN_ID: '7',
    GITHUB_WORKFLOW: 'FOSSA license scan',
    GITHUB_REF_NAME: 'main',
    GITHUB_SERVER_URL: 'https://github.com',
  };
  for (const existing of ['', '42']) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }
      ${closeScript}
    `], { env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (existing) {
      assert.match(result.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: FOSSA_API_KEY is set/);
      assert.match(result.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(result.stdout, '');
    }
  }
});
