import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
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
  const run = (view) => {
    const output = mkdtempSync(join(tmpdir(), 'pluk-publish-out-'));
    try {
      const result = spawnSync('bash', ['-e', '-c', `
        npm() {
          if [ "$1" = view ]; then ${view}; return $?; fi
          printf 'npm %s\\n' "$*" >&2
          return 0
        }
        ${script}
      `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0', GITHUB_OUTPUT: join(output, 'out') }, encoding: 'utf8' });
      return { result, output: existsSync(join(output, 'out')) ? readFileSync(join(output, 'out'), 'utf8') : '' };
    } finally {
      rmSync(output, { recursive: true, force: true });
    }
  };

  // Registry already has 0.9.0: green with a notice, no publish attempt, and
  // skipped=true recorded so verify-registry knows this run did not publish.
  let { result, output } = run("printf '0.9.0\\n'");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /::notice::@hivecommons\/pluk@0\.9\.0 is already on the registry/);
  assert.doesNotMatch(result.stderr, /npm publish/);
  assert.equal(output, 'skipped=true\n');

  // Registry lookup fails or misses the version: publish runs as before and
  // records nothing, so verify-registry holds `latest` to this version.
  for (const view of ['return 1', "printf '0.8.0\\n'", 'printf %s ""']) {
    ({ result, output } = run(view));
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /npm publish --access public --provenance/);
    assert.equal(output, '');
  }
});

test('same-tag publish runs queue instead of racing', () => {
  // Mirrors the serialization auto-release.yml applies to the tagging side.
  assert.match(
    workflow,
    /concurrency:\n {2}group: publish-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false/
  );
});

// #697: a green publish must mean the registry serves the version, not just
// that npm accepted the upload. The verify-registry job runs after publish,
// and notify/close-alert list it in needs (asserted in their own tests below)
// so a red verification opens — and keeps open — the maintainer alert issue.
test('the pipeline verifies the registry outcome after publishing', () => {
  assert.match(workflow, /verify-registry:\n\s+name: Verify the registry serves the published version\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 10\n\s+needs: publish\n/);
  // Only a run that actually published owns `latest`: re-dispatching an older
  // tag skips `npm publish` and `latest` correctly stays on the newer release.
  assert.match(workflow, /outputs:\n\s+published: \$\{\{ steps\.publish\.outputs\.skipped != 'true' \}\}/);
  assert.match(workflow, /if: needs\.publish\.outputs\.published == 'true'/);
});

test('registry verification retries propagation and fails when the version never appears', () => {
  const script = step(workflow, 'Registry serves the version');
  const run = (view) => spawnSync('bash', ['-e', '-c', `
    counter="$(mktemp)"; echo 0 > "$counter"
    npm() {
      if [ "$1" = view ]; then ${view}; return $?; fi
      return 0
    }
    sleep() { printf 'sleep %s\\n' "$*" >&2; }
    ${script}
  `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8' });

  // Served immediately: green without waiting.
  let result = run("printf '0.9.0\\n'");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /registry serves @hivecommons\/pluk@0\.9\.0/);
  assert.doesNotMatch(result.stderr, /sleep 30/);

  // Slow propagation: green on the second attempt, after waiting once.
  const slowMirror = [
    // npm runs in a $(...) subshell, so the attempt count lives in a file.
    'views=$(( $(cat "$counter") + 1 )); echo "$views" > "$counter"',
    'if [ "$views" -ge 2 ]; then printf \'0.9.0\\n\'; else printf \'0.8.0\\n\'; fi',
  ].join('; ');
  result = run(slowMirror);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /attempt 1\/5: registry does not serve @hivecommons\/pluk@0\.9\.0 yet/);
  assert.equal((result.stderr.match(/sleep 30/g) ?? []).length, 1);

  // Never served: red after five attempts, pointing at the rollback runbook.
  result = run("printf '0.8.0\\n'");
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /::error::registry does not serve @hivecommons\/pluk@0\.9\.0 after publish/);
  assert.match(result.stdout, /runbooks\/release-rollback\.md/);
  assert.equal((result.stderr.match(/sleep 30/g) ?? []).length, 5);
});

test('the latest dist-tag check is green only when latest moved to the published version', () => {
  const script = step(workflow, 'latest dist-tag points at the published version');
  const run = (latest) => spawnSync('bash', ['-e', '-c', `
    npm() {
      if [ "$1" = view ]; then ${latest}; return $?; fi
      return 0
    }
    ${script}
  `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8' });

  const result = run("printf '0.9.0\\n'");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /dist-tag latest is 0\.9\.0/);

  for (const latest of ["printf '0.8.0\\n'", 'return 1', 'printf %s ""']) {
    const bad = run(latest);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout, /::error::dist-tag latest is /);
    assert.match(bad.stdout, /runbooks\/release-rollback\.md/);
  }
});

test('a clean install from the registry runs the shipped CLI with its patterns', () => {
  const script = step(workflow, 'Smoke-test a clean install from the registry');
  const run = (versionOutput, withPatterns = true) => spawnSync('bash', ['-e', '-c', `
    npm() {
      case "$1" in
        init) ;;
        install)
          printf 'npm %s\\n' "$*" >&2
          if [ "${withPatterns ? 0 : 1}" -eq 0 ]; then
            mkdir -p node_modules/@hivecommons/pluk/patterns
          fi
          ;;
      esac
      return 0
    }
    npx() { printf '${versionOutput}\\n'; }
    ${script}
  `], { env: { ...process.env, GITHUB_REF_NAME: 'v0.9.0' }, encoding: 'utf8' });

  // Installs the registry version by name — not the workspace tarball the
  // pre-publish smoke test uses — and runs the CLI it serves.
  const result = run('@hivecommons/pluk 0.9.0');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /npm install --ignore-scripts @hivecommons\/pluk@0\.9\.0/);
  assert.doesNotMatch(result.stderr, /GITHUB_WORKSPACE/);

  // A registry serving a different version than the tag: red.
  assert.notEqual(run('@hivecommons/pluk 0.8.0').status, 0);
  // An install without the bundled patterns/: red.
  assert.notEqual(run('@hivecommons/pluk 0.9.0', false).status, 0);
});

test('a failed, cancelled or timed-out pipeline opens or updates an issue so maintainers are notified', () => {
  assert.match(workflow, /notify:[\s\S]*needs: \[verify-tag, publish, verify-registry, release\]\n\s+if: cancelled\(\) \|\| failure\(\)\n\s+permissions:\n\s+issues: write/);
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
  assert.match(workflow, /close-alert:\n\s+name: Close the failure issues on recovery\n\s+runs-on: ubuntu-latest\n\s+timeout-minutes: 5\n\s+needs: \[verify-tag, publish, verify-registry, release\]\n\s+if: success\(\)\n\s+permissions:\n\s+issues: write/);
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
