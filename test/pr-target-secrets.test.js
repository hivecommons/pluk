// Guards the pull_request_target workflows' secret discipline (#814).
// `pull_request_target` runs the base-branch workflow file with full access
// to repository secrets even for untrusted first-time fork PRs, so a caller
// using `secrets: inherit` forwards every named secret configured on the
// repository — today only FOSSA_API_KEY, but every secret added later
// silently widens the surface — into jobs any GitHub user can trigger by
// opening or editing a PR. None of the four pull_request_target workflows
// needs that: the infra reusables they call declare no
// `on.workflow_call.secrets` at all and read only the automatically
// generated `GITHUB_TOKEN`, which is created for every workflow run, is
// always present in a called workflow's `secrets` context (its permissions
// can only be maintained or reduced through a workflow chain), and cannot
// be joined by a named secret without the reusable declaring one — passing
// an undeclared secret to a called workflow is a validation error. So the
// correct posture is what `ai-fix.yml` and `copilot-automation.yml` already
// do (forward only `token: ${{ secrets.GITHUB_TOKEN }}` to reusables that
// declare it) and what `pr-verifier.yml` and `greetings.yml` do after #814:
// no secrets forwarded at all. The scan covers every workflow file, so a
// future pull_request_target workflow inherits the constraint instead of
// reintroducing `secrets: inherit`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const workflows = readdirSync(new URL('../.github/workflows/', import.meta.url))
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => [name, readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')]);

// An event key under `on:` is indented two spaces; this deliberately does
// not match a mention in a comment or a job-level key.
const triggersOnPrTarget = (workflow) => /^ {2}pull_request_target:[ \t]*$/m.test(workflow);

test('no workflow that triggers on pull_request_target forwards secrets via inherit', () => {
  const offenders = workflows.filter(([, workflow]) => triggersOnPrTarget(workflow) && /^ *secrets: inherit[ \t]*$/m.test(workflow));
  assert.deepEqual(
    offenders.map(([name]) => name),
    [],
    'pull_request_target runs for untrusted fork PRs with repository-secret access; ' +
      `secrets: inherit would hand those jobs every named repository secret (${offenders.map(([name]) => name).join(', ')})`,
  );
});

test('pr-verifier and greetings forward no secrets at all', () => {
  for (const name of ['pr-verifier.yml', 'greetings.yml']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    assert.doesNotMatch(workflow, /^ *secrets:/m, `${name} must not pass secrets to the called reusable: it declares no named secrets, and the GITHUB_TOKEN it uses arrives without any secrets passing`);
    assert.match(workflow, /^ {4}uses: hivecommons\/infra\/\.github\/workflows\/reusable-(pr-verifier|greetings)\.yml@[0-9a-f]{40}/m, `${name} must still delegate to the SHA-pinned infra reusable`);
  }
});

test('ai-fix and copilot-automation forward only the GITHUB_TOKEN to their reusables', () => {
  for (const name of ['ai-fix.yml', 'copilot-automation.yml']) {
    const workflow = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8');
    const secretBlocks = [...workflow.matchAll(/^ *secrets:\n((?: {2,}.*\n?)*)/gm)].map((m) => m[1]);
    assert.ok(secretBlocks.length > 0, `${name} must keep forwarding a token to its reusable workflow`);
    for (const block of secretBlocks) {
      const forwarded = [...block.matchAll(/^ +(?!#)([A-Za-z_][A-Za-z0-9_-]*):/gm)].map((m) => m[1]);
      assert.deepEqual(forwarded, ['token'], `${name} may forward only the GITHUB_TOKEN (as the reusable's declared 'token' secret), not repository secrets`);
    }
  }
});
