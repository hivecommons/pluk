// attach verifies the capture pipeline after wiring pipe-pane (pane_pipe == 1 and a fresh stats/watch.json).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness } from './helpers/attach-stubs.js';
import { writeStub } from './helpers/attach-stubs.js';

const scratch = mkdtempSync(join(tmpdir(), 'pluk-attach-verify-'));
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function tmuxStub(stubs, runDir, { pipe, publish }) {
  // Published a minute ahead: the stub shell clock is second-resolution and would land before the attach start.
  const updatedAt = new Date(Date.now() + 60_000).toISOString();
  writeStub(stubs.dir, 'tmux', `#!/bin/sh
[ "$1" = "has-session" ] && exit 1
if [ "$1" = "pipe-pane" ]; then
  ${publish ? `mkdir -p '${runDir}/stats'; printf '{"updated_at":"%s"}\\n' '${updatedAt}' > '${runDir}/stats/watch.json'` : ':'}
fi
[ "$1" = "list-panes" ] && echo ${pipe}
exit 0
`);
}

test('attach warns and keeps exit code when the capture pipeline did not come up', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, { pipe: 0, publish: false });
  const { code, stderr } = runAttach(['verify-fail', `--run-dir=${runDir}`, '--no-open'], stubs);
  assert.equal(code, 0);
  assert.match(stderr, /capture for verify-fail was not confirmed/);
  assert.match(stderr, /runbooks\/attach-failure\.md/);
  assert.doesNotMatch(stderr, /Session ready/);
});

test('attach prints the success hint when pane_pipe is 1 and watch.json appeared', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, { pipe: 1, publish: true });
  const { code, stderr } = runAttach(['verify-ok', `--run-dir=${runDir}`, '--no-open'], stubs);
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /was not confirmed/);
  assert.match(stderr, /Session ready/);
});
