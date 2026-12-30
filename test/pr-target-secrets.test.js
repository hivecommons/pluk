// Guards the workflows' secret discipline (#814, #847).
// `pull_request_target` runs the base-branch workflow file with full access
// to repository secrets even for untrusted first-time fork PRs, so a caller
// using `secrets: inherit` forwards every named secret configured on the
// repository — today only FOSSA_API_KEY, but every secret added later
// silently widens the surface — into jobs any GitHub user can trigger by
// opening or editing a PR. The same forwarding from any other trigger hands
// the same full secret set to every called reusable workflow, widens with
// every secret added to the repository, and (for label-helper and
// add-help-wanted) is partly reachable from comment events too, so #847
// dropped it everywhere: no pluk workflow may use `secrets: inherit`. None
// of the infra reusables the repository calls needs `inherit`: they declare
// no named secret (apart from the `token` secret of reusable-ai-fix and
// reusable-copilot-automation, passed by name) and read only the
// automatically generated `GITHUB_TOKEN`, which is created for every
// workflow run, is always present in a called workflow's `secrets` context
// (its permissions can only be maintained or reduced through a workflow
// chain), and cannot be joined by a named secret without the reusable
// declaring one — passing an undeclared secret to a called workflow is a
// validation error. So the correct posture is what `ai-fix.yml` and
// `copilot-automation.yml` do (forward only
// `token: ${{ secrets.GITHUB_TOKEN }}` to reusables that declare it) and
// what every other caller does after #814/#847: no secrets forwarded at
// all, and a named secret passed by name if one is ever genuinely needed.
// The scan covers every workflow file, so a future caller inherits the
// constraint instead of reintroducing `secrets: inherit`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const workflows = readdirSync(new URL('../.github/workflows/', import.meta.url))
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => [name, readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), 'utf8')]);

test('no workflow forwards repository secrets via inherit', () => {
  const offenders = workflows.filter(([, workflow]) => /^ *secrets:[ \t]+inherit[ \t]*(#.*)?$/m.test(workflow));
  assert.deepEqual(
    offenders.map(([name]) => name),
    [],
    'secrets: inherit hands the called workflow every named repository secret, present or future, ' +
      'that it does not need: the infra reusables this repository pins declare no named secret and read only the ' +
      'automatically generated GITHUB_TOKEN, which reaches a called workflow without any secrets passing; ' +
      `pass a named secret by name instead if one is ever genuinely needed (${offenders.map(([name]) => name).join(', ')})`,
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
