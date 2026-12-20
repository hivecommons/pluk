import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmuxSendKeys } from '../dist/tmux.js';
import { runWithSendStats } from '../dist/send.js';

// The bare ETIMEDOUT behaviour of tmuxSendKeys is covered in
// tmux-capture-timeout.test.js. This test pins the operator-visible half:
// a send that times out is counted and the stats/send.json snapshot is written.
test('a timed-out send-keys is counted and the send snapshot is written', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-send-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    // Pass a short timeout so the test does not wait out the 5 s production default.
    const run = args => tmuxSendKeys(args, 50);
    assert.throws(() => runWithSendStats(['send-keys', '-t', '=s:', '--', 'hi'], run, dir), { code: 'ETIMEDOUT' });
    const stats = JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf-8'));
    assert.equal(stats.command, 'send');
    assert.ok(stats.tmuxSendFailures >= 1, 'the hung send must count as a failure');
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('send snapshot totals accumulate across invocations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-send-totals-'));
  try {
    const fail = () => { throw new Error('boom'); };
    const ok = () => {};
    const read = () => JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf-8'));
    assert.throws(() => runWithSendStats(['send-keys', '-t', '=s:', 'x'], fail, dir));
    assert.throws(() => runWithSendStats(['send-keys', '-t', '=s:', 'x'], fail, dir));
    runWithSendStats(['send-keys', '-t', '=s:', 'x'], ok, dir);
    runWithSendStats(['other-command'], ok, dir);
    assert.equal(read().sendFailuresTotal, 2);
    assert.equal(read().sendAttemptsTotal, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
