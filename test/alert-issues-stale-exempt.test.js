// Guards the failure-alert issues against the stale bot (#688). stale.yml
// sweeps with an inline actions/stale step (#874), which marks an inactive
// issue stale after 90 days and closes it 90 days later unless it carries
// an exempt label. An alert issue tracks a failure that may still be live
// with no further activity (a failed publish whose tag already exists is
// never touched again), so every alert must open with lifecycle/frozen: a
// label that exists in the repo and is in the sweep's exempt-issue-labels
// list. If the label cannot be applied, the alert must still open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const read = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');

const ALERTS = [
  ['publish.yml', 'Open or update the failure issue'],
  ['scorecard.yml', 'Open or update the failure issue'],
  ['auto-release.yml', 'Alert that the release is stalled'],
  ['auto-release.yml', 'Alert that the release pipeline failed'],
  ['fossa.yml', 'Alert when FOSSA_API_KEY is not configured'],
  ['test.yml', 'Open or update the failure issue'],
  ['mutation.yml', 'Alert that the nightly did not measure every selected shard'],
  ['release-train.yml', 'Alert that the release train is idle'],
  ['release-train.yml', 'Open or update the failure issue'],
  ['stale.yml', 'Open or update the failure issue'],
  ['pr-target-watch.yml', 'Alert that pull_request_target runs are failing to start'],
  ['pr-target-watch.yml', 'Open or update the failure issue'],
];

const env = {
  ...process.env,
  TAG: 'v0.10.0',
  GITHUB_REF_NAME: 'v0.10.0',
  GITHUB_REPOSITORY: 'hivecommons/pluk',
  GITHUB_RUN_ID: '7',
  GITHUB_WORKFLOW: 'Publish',
  GITHUB_SERVER_URL: 'https://github.com',
  // mutation.yml's notify step reads these; SELECT_RESULT=failure takes it
  // straight to the alert path, so the other env values above are unused.
  SELECT_RESULT: 'failure',
  FILES: '[]',
  // pr-target-watch.yml's alert step reads these from the detect step's
  // outputs; a non-zero COUNT takes it straight to the alert path.
  COUNT: '1',
  SUMMARY: 'PR Verifier (run 11): https://github.com/hivecommons/pluk/actions/runs/11',
};

// `labelFails` makes the mocked `gh issue create` reject any --label, as gh
// does when the label does not exist in the repository.
const run = (script, labelFails) => spawnSync('bash', ['-e', '-c', `
  gh() {
    if [ "$2" = list ]; then return 0; fi
    printf 'gh %s\\n' "$*"
    case " $* " in *" --label "*) ${labelFails ? 'echo "could not add label" >&2; return 1' : 'return 0'};; esac
  }
  ${script}
`], { env, encoding: 'utf8' });

test('every gh issue create in the workflows is a stale-exempt alert step', () => {
  // Every workflow is scanned, so a new alert cannot be left out of this guard (#789).
  const files = readdirSync(new URL('../.github/workflows/', import.meta.url)).filter((f) => /\.ya?ml$/.test(f));
  const creates = files.flatMap((f) => read(f).match(/^\s+gh issue create .*$/gm) ?? []);
  assert.equal(creates.length, ALERTS.length);
  for (const line of creates) assert.match(line, /--label lifecycle\/frozen/);
});

test('stale.yml keeps lifecycle/frozen exempt', () => {
  const stale = read('stale.yml');
  // The sweep runs inline (#874), so the exemption list lives in the
  // exempt-issue-labels input rather than the reusable workflow's default.
  const exempt = stale.match(/exempt-issue-labels:\s*(.+)$/m);
  assert.ok(exempt, 'stale.yml must pin its exempt-issue-labels list inline');
  assert.ok(exempt[1].split(',').map((l) => l.trim()).includes('lifecycle/frozen'), exempt[1]);
});

for (const [file, name] of ALERTS) {
  test(`${file} "${name}" opens the alert with the stale-exempt label`, () => {
    const r = run(step(read(file), name), false);
    const creates = r.stdout.match(/^gh issue create .*$/gm) ?? [];
    assert.equal(creates.length, 1, r.stdout);
    assert.match(creates[0], /--label lifecycle\/frozen/);
    assert.match(creates[0], /actions\/runs\/7/);
  });

  test(`${file} "${name}" still opens the alert when the label cannot be applied`, () => {
    const r = run(step(read(file), name), true);
    const creates = r.stdout.match(/^gh issue create .*$/gm) ?? [];
    assert.equal(creates.length, 2, r.stdout);
    assert.doesNotMatch(creates[1], /--label/);
    assert.match(creates[1], /actions\/runs\/7/);
    assert.match(r.stdout, /::warning::could not apply the lifecycle\/frozen label/);
  });
}
