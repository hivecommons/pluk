import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { step, outputs } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/auto-release.yml', import.meta.url), 'utf8');
// Execute the actual workflow shell, without invoking git remotes or GitHub.
test('auto-release decision step: invalid version, existing tag, remote errors, changelog gate', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'pluk-auto-release-'));
  const output = join(cwd, 'github-output');
  const script = step(workflow, 'Decide whether this version needs a release').replaceAll('/tmp/auto-release-notes.md', 'auto-release-notes.md');
  const run = ({ version, changelog = '', lsRemote = 2 }) => {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version }));
    writeFileSync(join(cwd, 'CHANGELOG.md'), changelog);
    writeFileSync(output, '');
    return spawnSync('bash', ['-c', `
      git() { printf 'git %s\\n' "$*" >&2; return ${lsRemote}; }
      ${script}
    `], { cwd, env: { ...process.env, GITHUB_OUTPUT: output }, encoding: 'utf8' });
  };
  try {
    // Malformed versions never reach the remote.
    for (const version of ['1.2', 'v1.2.3', '1.2.3.4', '1.2.x', '']) {
      const r = run({ version });
      assert.notEqual(r.status, 0, version);
      assert.match(r.stdout, /::error::Invalid package version/);
      assert.doesNotMatch(r.stderr, /git ls-remote/);
      assert.deepEqual(outputs(output), {});
    }

    // Tag already on origin: no release, even with release notes present.
    let r = run({ version: '0.10.0', changelog: '## 0.10.0\n\n- notes\n', lsRemote: 0 });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /v0\.10\.0 already exists; nothing to release/);
    assert.deepEqual(outputs(output), { tag: 'v0.10.0', release: 'false' });
    assert.match(r.stderr, /git ls-remote --exit-code --tags origin refs\/tags\/v0\.10\.0/);

    // ls-remote exit codes other than 2 are network/auth faults, not "no tag".
    for (const lsRemote of [1, 128]) {
      r = run({ version: '0.10.0', changelog: '## 0.10.0\n\n- notes\n', lsRemote });
      assert.equal(r.status, lsRemote);
      assert.deepEqual(outputs(output), { tag: 'v0.10.0' });
    }

    // No tag yet + nonempty section => release, with the exact section extracted.
    for (const header of ['## 0.10.0 - 2026-10-13', '## 0.10.0']) {
      r = run({ version: '0.10.0', changelog: `## 0.10.01\nwrong\n${header}\n\n### Added\n- curated\n\n## 0.9.0\nold\n` });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(outputs(output), { tag: 'v0.10.0', release: 'true' });
      assert.equal(readFileSync(join(cwd, 'auto-release-notes.md'), 'utf8'), '\n### Added\n- curated\n\n');
    }

    // Prerelease/build identifiers are accepted and tagged verbatim.
    r = run({ version: '1.0.0-rc.1+build.5', changelog: '## 1.0.0-rc.1+build.5\n- rc\n' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(outputs(output), { tag: 'v1.0.0-rc.1+build.5', release: 'true' });

    // No tag yet but missing/empty/prefix-only CHANGELOG section => skip, exit 0.
    for (const changelog of ['## 0.10.01\nwrong\n', '## 0.10.0\n\n  \n## 0.9.0\nold\n', '']) {
      r = run({ version: '0.10.0', changelog });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /::notice::No nonempty CHANGELOG section for 0\.10\.0; not tagging/);
      assert.deepEqual(outputs(output), { tag: 'v0.10.0', release: 'false', stalled: 'true' });
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('auto-release tag and dispatch steps address the decided tag and the current SHA', () => {
  const env = {
    ...process.env, TAG: 'v0.10.0', GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_SHA: 'abc123',
  };
  const stub = `gh() { printf '%s\\n' "$@"; }`;

  let r = spawnSync('bash', ['-e', '-c', `${stub}\n${step(workflow, 'Create tag')}`], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'api\n-X\nPOST\nrepos/hivecommons/pluk/git/refs\n-f\nref=refs/tags/v0.10.0\n-f\nsha=abc123\n');

  r = spawnSync('bash', ['-e', '-c', `${stub}\n${step(workflow, 'Dispatch publish.yml on the tag')}`], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'workflow\nrun\npublish.yml\n--repo\nhivecommons/pluk\n--ref\nrefs/tags/v0.10.0\n');

  // Both steps are gated on the decision step; the gate must read its release output.
  assert.equal((workflow.match(/if: steps\.version\.outputs\.release == 'true'/g) ?? []).length, 2);
});

test('auto-release alerts maintainers on a stalled or failed release', () => {
  assert.match(step(workflow, 'Decide whether this version needs a release'), /stalled=true/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /name: Alert that the release is stalled\n\s+if: steps\.version\.outputs\.stalled == 'true'/);
  assert.match(workflow, /name: Alert that the release pipeline failed\n\s+if: cancelled\(\) \|\| failure\(\)/);
  const env = { ...process.env, TAG: 'v0.10.0', GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7', GITHUB_WORKFLOW: 'Auto Release', GITHUB_SERVER_URL: 'https://github.com' };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const r = spawnSync('bash', ['-e', '-c', `gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }\n${step(workflow, 'Alert that the release is stalled')}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(r.stdout, /actions\/runs\/7/);
  }
});

// The recovery half of the failure alert: a green run must close the open
// pipeline-failure issue so an open issue always means a live failure, and a
// closed issue is never reused by the next incident (#677). The per-version
// stalled and publish-failure alerts are closed by publish.yml once the tag
// publishes.
test('a green auto-release run closes the open pipeline-failure issue', () => {
  assert.match(workflow, /name: Close the failure issue on recovery\n\s+if: success\(\)/);
  const env = { ...process.env, GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7', GITHUB_WORKFLOW: 'Auto Release', GITHUB_REF_NAME: 'main', GITHUB_SERVER_URL: 'https://github.com' };
  for (const existing of ['', '42']) {
    const r = spawnSync('bash', ['-e', '-c', `gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }\n${step(workflow, 'Close the failure issue on recovery')}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    if (existing) {
      assert.match(r.stdout, /^gh issue close 42 --repo hivecommons\/pluk --comment Recovered: Auto Release succeeded on main/);
      assert.match(r.stdout, /actions\/runs\/7/);
    } else {
      assert.equal(r.stdout, '');
    }
  }
});
