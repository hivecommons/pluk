// Guards the FOSSA policy-test step's retry behavior. `fossa analyze`
// returns before FOSSA has finished building the revision server-side, so a
// PR whose CI starts right after a merge to main used to fail red with
// "Revision for locator ... was not found" (#615). The step must retry that
// specific error (and only that error) while the base analysis settles.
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
