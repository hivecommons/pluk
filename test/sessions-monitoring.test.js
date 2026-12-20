// Tests for the monitoring column of discoverSessions: tmux pane_pipe plus stats/watch.json age.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSessions } from '../dist/sessions.js';

function setup({ panePipe, watchAgeMs }) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-mon-'));
  mkdirSync(join(dir, 'logs'));
  mkdirSync(join(dir, 'stats'));
  const line = JSON.stringify({
    v: 1, ts: '2026-01-01T00:00:00.000Z', seq: 0, pid: 1, session: 's', pane: 'p', source: 't',
    type: 'state_change', data: { cli: 'claude', to: 'idle' },
  });
  writeFileSync(join(dir, 'logs', 'agent1.jsonl'), line + '\n');
  if (watchAgeMs !== null) {
    writeFileSync(join(dir, 'stats', 'watch.json'),
      JSON.stringify({ pluk_stats: 1, updated_at: new Date(Date.now() - watchAgeMs).toISOString() }) + '\n');
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tmux = join(bin, 'tmux');
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-sessions) echo agent1 ;;
  list-panes) echo ${panePipe} ;;
esac
exit 0
`);
  chmodSync(tmux, 0o755);
  return { dir, bin };
}

function discoverWith(opts) {
  const { dir, bin } = setup(opts);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    return discoverSessions(dir)[0];
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('monitoring is ok with an open pipe and a fresh watch.json', () => {
  const s = discoverWith({ panePipe: 1, watchAgeMs: 5_000 });
  assert.equal(s.panePiped, true);
  assert.equal(s.monitoring, 'ok');
  assert.equal(s.tmuxAlive, true);
});

test('monitoring is no-pipe when tmux is alive but pane_pipe is 0', () => {
  const s = discoverWith({ panePipe: 0, watchAgeMs: 5_000 });
  assert.equal(s.panePiped, false);
  assert.equal(s.monitoring, 'no-pipe');
});

test('monitoring is stale when watch.json is older than twice the 30s cadence', () => {
  const s = discoverWith({ panePipe: 1, watchAgeMs: 61_000 });
  assert.equal(s.monitoring, 'stale');
});

test('monitoring is stale when watch.json is missing', () => {
  const s = discoverWith({ panePipe: 1, watchAgeMs: null });
  assert.equal(s.monitoring, 'stale');
});
