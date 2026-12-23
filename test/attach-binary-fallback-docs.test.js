// Guards the attach watcher-binary resolution docs (#691): `resolvePlukBin`
// (src/attach.ts) resolves the pipe-pane watcher as `pluk`/`pluk-classify` on
// PATH, else `npx --yes <plukPackageSpec()>` pinned to the running release
// with a 60-second probe bound, else '' and the pipe-pane is skipped with
// `pluk binary not found, skipping pipe-pane attachment`. None of that was in
// the user-facing docs, and the attach-failure runbook's cause row for the
// skip warning predated the fallback, so an operator who watched attach stall
// for up to a minute and then warn was sent to a cause ("not on PATH") that
// no longer matched the code's resolution sequence. These pins keep the
// README and the runbook describing the sequence the code actually runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plukPackageSpec } from '../dist/version.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8');
const runbook = readFileSync(join(repoRoot, 'runbooks', 'attach-failure.md'), 'utf8');

// The spec the docs name must stay the one resolvePlukBin probes with: a
// package spec pinned to a version, never a bare `latest` fetch.
test('plukPackageSpec pins the npx fallback to a versioned package spec', () => {
  assert.equal(plukPackageSpec('1.2.3'), '@hivecommons/pluk@1.2.3');
});

test("the README's attach docs cover the watcher-binary fallback and its 60 s probe bound", () => {
  const attachDocs = readme.slice(readme.indexOf('## Quick Start'), readme.indexOf("## See What's Running"));
  assert.ok(attachDocs.length > 0, 'README.md lost the Quick Start section');
  assert.ok(attachDocs.includes('`pluk-classify`'), 'the attach docs do not name the pluk-classify PATH candidate');
  assert.ok(attachDocs.includes('`npx --yes @hivecommons/pluk@'), 'the attach docs do not name the npx fallback spec');
  assert.ok(attachDocs.includes('60 seconds'), 'the attach docs do not state the 60 s npx probe bound');
  assert.ok(attachDocs.includes('pinned to the running release'), 'the attach docs do not say the npx fallback is pinned to the running release');
  assert.ok(attachDocs.includes('](runbooks/attach-failure.md)'), 'the attach docs do not link the attach-failure runbook for the skip case');
  assert.ok(attachDocs.includes('](runbooks/release-rollback.md)'), 'the attach docs do not cross-link the rollback runbook for the version pinning');
});

test("the attach-failure runbook's triage explains the stall that can precede the skip warning", () => {
  const triage = runbook.slice(runbook.indexOf('## Triage'), runbook.indexOf('## Common causes'));
  assert.ok(triage.length > 0, 'attach-failure.md lost its Triage section');
  assert.ok(triage.includes('`npx --yes @hivecommons/pluk@'), 'the triage does not name the npx probe');
  assert.ok(/up-to-60 s pause/.test(triage), 'the triage does not explain the up-to-60 s pause before the skip warning');
});

test("the attach-failure runbook's skip-warning cause row describes the three-step resolution", () => {
  const causes = runbook.slice(runbook.indexOf('## Common causes'));
  const row = causes.split('\n').find((l) => l.includes('`pluk binary not found, skipping pipe-pane attachment`'));
  assert.ok(row, 'attach-failure.md lost the skip-warning cause row');
  assert.ok(row.includes('`pluk-classify`'), 'the cause row does not name the PATH candidates');
  assert.ok(row.includes('`npx --yes @hivecommons/pluk@'), 'the cause row does not name the npx probe');
  assert.ok(/bounded at 60 s/.test(row), 'the cause row does not state the 60 s probe bound');
  assert.ok(row.includes('](release-rollback.md)'), 'the cause row does not cross-link the npx-pinned watcher to release-rollback.md');
  assert.ok(/npm install -g @hivecommons\/pluk/.test(row), 'the cause row lost the recovery action');
});
