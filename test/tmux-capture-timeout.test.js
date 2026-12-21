// Bounded-ETIMEDOUT seam tests: every tmux helper (capture-pane, has-session,
// new-session, pipe-pane, run-inherited) must give up against a hung tmux.
// Despite the filename this covers all of them; each test stubs a hanging tmux.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmuxCapturePane } from '../dist/tmux.js';

test('tmuxCapturePane throws ETIMEDOUT when tmux hangs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    // Pass a short timeout so the test does not wait out the 5 s production default.
    assert.throws(() => tmuxCapturePane('=s:', 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmuxSendKeys throws ETIMEDOUT when tmux hangs', async () => {
  const { tmuxSendKeys } = await import('../dist/tmux.js');
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-send-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    assert.throws(() => tmuxSendKeys(['send-keys', '-t', '=s:', 'x'], 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

// attach wires a session in stages (has-session -> new-session -> pipe-pane
// -> the send-keys that starts the CLI); every one-shot wiring call must be
// bounded so a wedged tmux server fails the attach instead of freezing it
// between side effects (#576). Interactive `tmux attach` stays unbounded.
test('tmuxHasSession rethrows ETIMEDOUT instead of answering false when tmux hangs', async () => {
  const { tmuxHasSession } = await import('../dist/tmux.js');
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-has-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    // A swallowed timeout would read as "session absent" and send attach down
    // the create path against a server that never answers.
    assert.throws(() => tmuxHasSession('s', 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmuxNewSession throws ETIMEDOUT when tmux hangs', async () => {
  const { tmuxNewSession } = await import('../dist/tmux.js');
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-new-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    assert.throws(() => tmuxNewSession('s', dir, 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmuxPipePane throws ETIMEDOUT when tmux hangs', async () => {
  const { tmuxPipePane } = await import('../dist/tmux.js');
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-pipe-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    assert.throws(() => tmuxPipePane('s', 'cat', 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tmuxRunInherited throws ETIMEDOUT when tmux hangs', async () => {
  const { tmuxRunInherited } = await import('../dist/tmux.js');
  const dir = mkdtempSync(join(tmpdir(), 'pluk-hung-tmux-run-'));
  const savedPath = process.env.PATH;
  try {
    writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(dir, 'tmux'), 0o755);
    process.env.PATH = `${dir}:${savedPath}`;
    assert.throws(() => tmuxRunInherited(['send-keys', '-t', '=s:', 'x'], 50), { code: 'ETIMEDOUT' });
  } finally {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
