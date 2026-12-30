// attach verifies the capture pipeline after wiring pipe-pane (pane_pipe == 1 and a fresh
// session-attributed stats/watch-<session>.json — the shared stats/watch.json is rewritten by
// every watcher in the run dir, so a sibling cannot stand in for this session's watcher, #630).
// --require-capture (#696) turns the unverified outcome into exit 1 for scripted callers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness, writeStub } from './helpers/attach-stubs.js';

const scratch = mkdtempSync(join(tmpdir(), 'pluk-attach-verify-'));
const { makeStubs, runAttach, makeRunDir } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// Fake tmux whose pipe-pane wiring publishes the given snapshots. `publish`
// selects what a (real or sibling) watcher wrote inside attach's verify
// window; published a minute ahead of the stub shell's second-resolution
// clock so the timestamp always postdates the attach start.
function tmuxStub(stubs, runDir, session, { pipe, own, sibling }) {
  const updatedAt = new Date(Date.now() + 60_000).toISOString();
  const writes = [
    own ? `printf '{"updated_at":"%s","session":"%s"}\\n' '${updatedAt}' '${session}' > '${runDir}/stats/watch-${session}.json'` : '',
    // A sibling watcher sharing the run dir rewrites the shared snapshot on
    // its 30 s cadence; landing inside the verify window is the #630 defect.
    sibling ? `printf '{"updated_at":"%s"}\\n' '${updatedAt}' > '${runDir}/stats/watch.json'` : '',
  ].filter(Boolean).join('\n  ');
  writeStub(stubs.dir, 'tmux', `#!/bin/sh
[ "$1" = "has-session" ] && exit 1
if [ "$1" = "pipe-pane" ]; then
  ${writes ? `mkdir -p '${runDir}/stats'\n  ${writes}` : ':'}
fi
[ "$1" = "list-panes" ] && ${pipe === null ? 'exit 1' : `echo ${pipe}`}
exit 0
`);
}

// The not-confirmed tests below assert the failure arm of the verify window,
// so they shrink it via PLUK_VERIFY_TIMEOUT_MS instead of waiting out the 3 s
// production default (#823); the default value is pinned by
// test/timeout-env-overrides.test.js.
test('attach warns and keeps exit code when the capture pipeline did not come up', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'verify-fail', { pipe: 0, own: false, sibling: false });
  const { code, stderr } = runAttach(['verify-fail', `--run-dir=${runDir}`, '--no-open'], stubs, {
    PLUK_VERIFY_TIMEOUT_MS: '250',
  });
  assert.equal(code, 0);
  assert.match(stderr, /capture for verify-fail was not confirmed/);
  assert.match(stderr, /stats\/watch-verify-fail\.json/);
  assert.match(stderr, /runbooks\/attach-failure\.md/);
  assert.doesNotMatch(stderr, /Session ready/);
});

test('attach prints the success hint when pane_pipe is 1 and the session snapshot appeared', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'verify-ok', { pipe: 1, own: true, sibling: true });
  const { code, stderr } = runAttach(['verify-ok', `--run-dir=${runDir}`, '--no-open'], stubs);
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /was not confirmed/);
  assert.match(stderr, /Session ready/);
});

test('a sibling watcher rewriting the shared watch.json does not confirm this session (#630)', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  // Session B's own watcher never starts (no stats/watch-verify-sibling.json),
  // but a sibling keeps the shared stats/watch.json fresh inside the window.
  tmuxStub(stubs, runDir, 'verify-sibling', { pipe: 1, own: false, sibling: true });
  const { code, stderr } = runAttach(['verify-sibling', `--run-dir=${runDir}`, '--no-open'], stubs, {
    PLUK_VERIFY_TIMEOUT_MS: '250',
  });
  assert.equal(code, 0);
  assert.match(stderr, /capture for verify-sibling was not confirmed/);
  assert.doesNotMatch(stderr, /Session ready/);
});

test('a pane query that fails leaves capture unconfirmed instead of crashing attach', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'verify-unreadable', { pipe: null, own: true, sibling: false });
  const { code, stderr } = runAttach(['verify-unreadable', `--run-dir=${runDir}`, '--no-open'], stubs, {
    PLUK_VERIFY_TIMEOUT_MS: '250',
  });
  assert.equal(code, 0);
  assert.match(stderr, /capture for verify-unreadable was not confirmed/);
  assert.doesNotMatch(stderr, /Session ready/);
});

// --require-capture (#696): a scripted caller cannot read the stderr warning,
// so the flag converts the unverified outcome into exit 1. The default
// (warning, exit 0) is the tests above.
test('--require-capture exits 1 when the capture pipeline did not come up', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'require-fail', { pipe: 0, own: false, sibling: false });
  const { code, stderr } = runAttach(['require-fail', `--run-dir=${runDir}`, '--no-open', '--require-capture'], stubs, {
    PLUK_VERIFY_TIMEOUT_MS: '250',
  });
  assert.equal(code, 1);
  assert.match(stderr, /capture for require-fail was not confirmed/);
  assert.match(stderr, /--require-capture: capture for require-fail was not confirmed/);
  assert.match(stderr, /running unmonitored/);
  assert.match(stderr, /runbooks\/attach-failure\.md/);
  assert.doesNotMatch(stderr, /Session ready/);
});

test('--require-capture exits 1 when no pluk binary was found, so the pipe-pane was never wired', () => {
  const stubs = makeStubs({ which: ['tmux'], npxOk: false });
  const runDir = makeRunDir();
  const { code, stderr } = runAttach(['require-nobin', `--run-dir=${runDir}`, '--no-open', '--require-capture'], stubs);
  assert.equal(code, 1);
  assert.match(stderr, /pluk binary not found, skipping pipe-pane attachment/);
  assert.match(stderr, /--require-capture: no pluk binary was found/);
  assert.match(stderr, /running unmonitored/);
});

test('--require-capture exits 0 when pane_pipe is 1 and the session snapshot appeared', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'require-ok', { pipe: 1, own: true, sibling: true });
  const { code, stderr } = runAttach(['require-ok', `--run-dir=${runDir}`, '--no-open', '--require-capture'], stubs);
  assert.equal(code, 0);
  assert.doesNotMatch(stderr, /--require-capture/);
  assert.match(stderr, /Session ready/);
});

// The check must fire before the rationguard spawn: a watcher reading a log
// nothing writes is not a session worth keeping, and a scripted caller that
// asked for capture must not be left managing a foreground watcher process
// for a session it will tear down or re-attach.
test('--require-capture exits 1 before starting the rationguard watcher', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'rationguard'] });
  const runDir = makeRunDir();
  tmuxStub(stubs, runDir, 'require-rg', { pipe: 0, own: false, sibling: false });
  const { code, stderr } = runAttach(
    ['require-rg', `--run-dir=${runDir}`, '--no-open', '--require-capture', '--rationguard'],
    stubs,
    { PLUK_VERIFY_TIMEOUT_MS: '250' },
  );
  assert.equal(code, 1);
  assert.match(stderr, /--require-capture: capture for require-rg was not confirmed/);
  assert.equal(stubs.log('rationguard'), '', 'rationguard must not start when capture is not confirmed');
});
