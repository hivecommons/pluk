// Tests for the monitoring column of discoverSessions: tmux pane_pipe plus the
// age of the session's own stats/watch-<session>.json (falling back to the
// shared stats/watch.json when no per-session snapshot exists).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSessions } from '../dist/sessions.js';

// perSession maps a session name to the age of its stats/watch-<session>.json
// (null leaves that snapshot absent); watchAgeMs does the same for the shared
// stats/watch.json every watcher in the run dir rewrites; extraLogFile adds a
// log file whose name is not a safe session label.
function setup({ panePipe, watchAgeMs, perSession = {}, extraLogFile }) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-mon-'));
  mkdirSync(join(dir, 'logs'));
  mkdirSync(join(dir, 'stats'));
  const sessions = ['agent1', ...Object.keys(perSession).filter((s) => s !== 'agent1')];
  if (extraLogFile !== undefined) sessions.push(extraLogFile.replace(/\.jsonl$/, ''));
  const line = (session) => JSON.stringify({
    v: 1, ts: '2026-01-01T00:00:00.000Z', seq: 0, pid: 1, session, pane: 'p', source: 't',
    type: 'state_change', data: { cli: 'claude', to: 'idle' },
  }) + '\n';
  for (const session of sessions) {
    writeFileSync(join(dir, 'logs', `${session}.jsonl`), line(session));
  }
  if (watchAgeMs !== null && watchAgeMs !== undefined) {
    writeFileSync(join(dir, 'stats', 'watch.json'),
      JSON.stringify({ pluk_stats: 1, updated_at: new Date(Date.now() - watchAgeMs).toISOString() }) + '\n');
  }
  for (const [session, ageMs] of Object.entries(perSession)) {
    if (ageMs === null || ageMs === undefined) continue;
    writeFileSync(join(dir, 'stats', `watch-${session}.json`),
      JSON.stringify({ pluk_stats: 1, session, updated_at: new Date(Date.now() - ageMs).toISOString() }) + '\n');
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tmux = join(bin, 'tmux');
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-sessions) printf '%s\\n' ${sessions.map((s) => `'${s}'`).join(' ')} ;;
  list-panes) echo ${panePipe} ;;
esac
exit 0
`);
  chmodSync(tmux, 0o755);
  return { dir, bin };
}

function discoverAll(opts) {
  const { dir, bin } = setup(opts);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    return discoverSessions(dir);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
}

function discoverWith(opts) {
  return discoverAll(opts)[0];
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

// With no per-session snapshot the shared file keeps the old whole-run-dir
// semantics, so the four tests above (shared watch.json only) also pin that
// fallback: a watcher too old to write per-session snapshots still reads ok
// while any watcher in the run dir publishes.

test('a hung watcher reads stale while a sibling keeps the shared snapshot fresh (#634)', () => {
  // agent1's watcher is healthy and rewrites the shared stats/watch.json on
  // its 30 s cadence; agent2's watcher hung with its pane pipe still open, so
  // its own snapshot is frozen at the moment it hung.
  const rows = discoverAll({ panePipe: 1, watchAgeMs: 5_000, perSession: { agent1: 5_000, agent2: 61_000 } });
  assert.equal(rows.find((r) => r.session === 'agent1').monitoring, 'ok');
  assert.equal(rows.find((r) => r.session === 'agent2').monitoring, 'stale');
});

test('a fresh per-session snapshot reads ok even when the shared snapshot is stale', () => {
  // The session's own watcher keeps publishing its per-session snapshot while
  // nothing fresh rewrote the shared file (it is missing here): the row must
  // not read stale off a shared snapshot it does not depend on.
  const s = discoverWith({ panePipe: 1, watchAgeMs: null, perSession: { agent1: 5_000 } });
  assert.equal(s.monitoring, 'ok');
});

test('a session with no per-session snapshot falls back to a fresh shared one', () => {
  // Two sessions, only agent1's watcher writes per-session snapshots (agent2's
  // watcher is too old to); the shared file agent1 rewrites must keep agent2
  // readable as ok, not silently demote it to stale.
  const rows = discoverAll({ panePipe: 1, watchAgeMs: 5_000, perSession: { agent1: 5_000, agent2: null } });
  assert.equal(rows.find((r) => r.session === 'agent1').monitoring, 'ok');
  assert.equal(rows.find((r) => r.session === 'agent2').monitoring, 'ok');
});

test('a session name that fails the safe-name check falls back to the shared snapshot', () => {
  // A tmux session whose name cannot be a snapshot filename (a space) keeps
  // its row on the shared-file semantics, like a watcher that skipped stats
  // publication for an unsafe label; discovery must not break on it.
  const rows = discoverAll({ panePipe: 1, watchAgeMs: 5_000, extraLogFile: 'un safe.jsonl' });
  assert.equal(rows.find((r) => r.session === 'agent1').monitoring, 'ok');
  const unsafe = rows.find((r) => r.session === 'un safe');
  assert.ok(unsafe, 'the unsafe-named session is still listed');
  assert.equal(unsafe.tmuxAlive, true);
  assert.equal(unsafe.monitoring, 'ok');
});
