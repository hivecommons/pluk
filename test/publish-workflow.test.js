import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { step } from './helpers/workflow-steps.js';

const workflow = readFileSync(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
// Execute the actual workflow shell, without invoking npm or GitHub.
for (const name of ['CHANGELOG has a section for this version', 'Extract release notes from CHANGELOG.md']) {
  test(`${name}: exact version, section boundary, and missing/empty notes`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'pluk-release-'));
    // Keep the guard's temporary output isolated from other test runs.
    const script = step(workflow, name).replaceAll('/tmp/release-notes.md', 'release-notes.md');
    const run = (changelog) => {
      writeFileSync(join(cwd, 'CHANGELOG.md'), changelog);
      return spawnSync('bash', ['-e', '-c', script], {
        cwd, env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8',
      });
    };
    try {
      for (const header of ['## 0.9.0 - 2026-10-02', '## 0.9.0']) {
        assert.equal(run(`## 0.9.01\nwrong\n${header}\n\n### Fixed\n- curated\n\n## 0.8.0\nold\n`).status, 0);
        assert.equal(readFileSync(join(cwd, 'release-notes.md'), 'utf8'), '\n### Fixed\n- curated\n\n');
      }
      for (const content of ['## 0.9.01\nwrong\n', '## 0.9.0\n\n  \n## 0.8.0\nold\n', '']) {
        assert.notEqual(run(content).status, 0);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test('release creation verifies the tag and preserves existing releases', () => {
  const script = step(workflow, 'Create GitHub release');
  for (const exists of [true, false]) {
    const result = spawnSync('bash', ['-e', '-c', `
      gh() {
        if [ "$2" = view ]; then return ${exists ? 0 : 1}; fi
        printf '%s\\n' "$@"
      }
      ${script}
    `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    if (exists) assert.match(result.stdout, /already exists; leaving it untouched/);
    else assert.equal(result.stdout, 'release\ncreate\nv0.9.0\n--verify-tag\n--title\nv0.9.0\n--notes-file\nrelease-notes.md\n');
  }
});

// The publish-failure runbook recovers a failed dispatch by re-dispatching the
// same tag; the publish step must treat an already-published version as green.
test('publish step skips npm publish with a notice when the version is already on npm', () => {
  const script = step(workflow, 'Publish package with provenance (Trusted Publishing)');
  const run = (view) => spawnSync('bash', ['-e', '-c', `
    npm() {
      if [ "$1" = view ]; then ${view}; return $?; fi
      printf 'npm %s\\n' "$*" >&2
      return 0
    }
    ${script}
  `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8' });

  // Registry already has 0.9.0: green with a notice, and no publish attempt.
  let result = run("printf '0.9.0\\n'");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::notice::@hivecommons\/pluk@0\.9\.0 is already on the registry/);
  assert.doesNotMatch(result.stderr, /npm publish/);

  // Registry lookup fails or misses the version: publish runs as before.
  for (const view of ['return 1', "printf '0.8.0\\n'", 'printf %s ""']) {
    result = run(view);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /npm publish --access public --provenance/);
  }
});

test('same-tag publish runs queue instead of racing', () => {
  // Mirrors the serialization auto-release.yml applies to the tagging side.
  assert.match(
    workflow,
    /concurrency:\n {2}group: publish-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false/
  );
});

test('a failed, cancelled or timed-out pipeline opens or updates an issue so maintainers are notified', () => {
  assert.match(workflow, /notify:[\s\S]*needs: \[verify-tag, publish, release\]\n\s+if: cancelled\(\) \|\| failure\(\)\n\s+permissions:\n\s+issues: write/);
  const env = { ...process.env, GITHUB_REF_NAME: 'v0.10.0', GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7', GITHUB_WORKFLOW: 'Publish', GITHUB_SERVER_URL: 'https://github.com' };
  for (const [existing, verb] of [['', 'create'], ['42', 'comment']]) {
    const r = spawnSync('bash', ['-e', '-c', `gh() { if [ "$2" = list ]; then echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }\n${step(workflow, 'Open or update the failure issue')}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^gh issue ${verb} `));
    assert.match(r.stdout, /actions\/runs\/7/);
  }
});

// The recovery half of the notify job: a green pipeline must close the open
// per-tag alert issues so an open issue always means a live failure, never a
// recovered one, and a closed issue is never reused by the next incident (#677).
// The stalled alert closes here rather than in auto-release.yml so it stays
// open until the version actually publishes, covering manual recoveries too.
test('a green pipeline closes the open failure and stalled issues for the tag', () => {
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issues on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: \[verify-tag, publish, release\]\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
  const env = { ...process.env, GITHUB_REF_NAME: 'v0.10.0', GITHUB_REPOSITORY: 'hivecommons/pluk', GITHUB_RUN_ID: '7', GITHUB_WORKFLOW: 'Publish', GITHUB_SERVER_URL: 'https://github.com' };
  for (const [existing, closed] of [['', 0], ['42', 2]]) {
    const r = spawnSync('bash', ['-e', '-c', `gh() { if [ "$2" = list ]; then printf 'gh %s\\n' "$*" >&2; echo "${existing}"; else printf 'gh %s\\n' "$*"; fi; }\n${step(workflow, 'Close the recovered failure issues')}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((r.stdout.match(/^gh issue close /gm) ?? []).length, closed);
    // Both per-tag titles are searched while open, so both close on recovery.
    assert.match(r.stderr, /gh issue list --repo hivecommons\/pluk --state open --search "Release pipeline failed: publish v0\.10\.0" in:title/);
    assert.match(r.stderr, /gh issue list --repo hivecommons\/pluk --state open --search "Release stalled: v0\.10\.0 has no CHANGELOG section" in:title/);
    if (closed) {
      assert.match(r.stdout, /gh issue close 42 --repo hivecommons\/pluk --comment Recovered: Publish succeeded for v0\.10\.0/);
      assert.match(r.stdout, /actions\/runs\/7/);
    }
  }
});
