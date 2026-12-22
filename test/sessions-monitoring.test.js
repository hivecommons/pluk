// Tests for the monitoring column of discoverSessions: tmux pane_pipe plus the
// age of the session's own stats/watch-<session>.json (falling back to the
// shared stats/watch.json when no per-session snapshot exists), and the
// capture-mode rows and `capture` label keyed off a stats twin with no log
// (#692).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSessions } from '../dist/sessions.js';

// perSession maps a session name to the age of its stats/watch-<session>.json
// (null leaves that snapshot absent); watchAgeMs does the same for the shared
// stats/watch.json every watcher in the run dir rewrites; extraLogFile adds a
// log file whose name is not a safe session label; logless maps a session to
// the age of a stats twin written with NO logs/<session>.jsonl (the
// capture-mode shape, #692); notInTmux lists sessions the tmux mock omits
// from list-sessions (ended); noLogsDir skips creating logs/ entirely.
function setup({ panePipe, watchAgeMs, perSession = {}, extraLogFile, logless = {}, notInTmux = [], noLogsDir = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-mon-'));
  if (!noLogsDir) mkdirSync(join(dir, 'logs'));
  mkdirSync(join(dir, 'stats'));
  const sessions = [
    'agent1',
    ...Object.keys(perSession).filter((s) => s !== 'agent1'),
    ...Object.keys(logless),
  ];
  if (extraLogFile !== undefined) sessions.push(extraLogFile.replace(/\.jsonl$/, ''));
  const line = (session) => JSON.stringify({
    v: 1, ts: '2026-01-01T00:00:00.000Z', seq: 0, pid: 1, session, pane: 'p', source: 't',
    type: 'state_change', data: { cli: 'claude', to: 'idle' },
  }) + '\n';
  if (!noLogsDir) {
    for (const session of sessions) {
      // A logless session gets only its stats twin — capture mode never
      // writes the log its stream-mode sibling appends to.
      if (session in logless) continue;
      writeFileSync(join(dir, 'logs', `${session}.jsonl`), line(session));
    }
  }
  if (watchAgeMs !== null && watchAgeMs !== undefined) {
    writeFileSync(join(dir, 'stats', 'watch.json'),
      JSON.stringify({ pluk_stats: 1, updated_at: new Date(Date.now() - watchAgeMs).toISOString() }) + '\n');
  }
  for (const [session, ageMs] of Object.entries({ ...perSession, ...logless })) {
    if (ageMs === null || ageMs === undefined) continue;
    writeFileSync(join(dir, 'stats', `watch-${session}.json`),
      JSON.stringify({ pluk_stats: 1, session, updated_at: new Date(Date.now() - ageMs).toISOString() }) + '\n');
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tmux = join(bin, 'tmux');
  const alive = sessions.filter((s) => !notInTmux.includes(s));
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-sessions) printf '%s\\n' ${alive.map((s) => `'${s}'`).join(' ')} ;;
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

// --- capture-mode rows (#692) ------------------------------------------------
//
// A session'd `pluk watch --capture` polls tmux and never writes
// logs/<session>.jsonl, but it does publish stats/watch-<session>.json every
// 30 s. These tests pin that the fleet view lists such a session and labels
// it on its own snapshot's freshness instead of the missing pipe-pane.

test('a fresh stats twin with no log is listed as a capture row', () => {
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, logless: { cap1: 5_000 } });
  const row = rows.find((r) => r.session === 'cap1');
  assert.ok(row, 'the capture-mode session is listed despite having no log');
  assert.equal(row.state, 'no events');
  assert.equal(row.eventCount, 0);
  assert.equal(row.cli, 'unknown');
  assert.equal(row.logFile.endsWith(join('logs', 'cap1.jsonl')), true);
  assert.equal(row.tmuxAlive, true);
  assert.equal(row.panePiped, false);
  assert.equal(row.monitoring, 'capture');
  // The snapshot's updated_at is the last activity shown — the same signal
  // subscribe --stall-after reads — not "unknown".
  assert.notEqual(row.lastActivity, '');
  assert.notEqual(row.lastActivityAgo, 'unknown');
});

test('a stale stats twin with no log and a live tmux session reads no-pipe', () => {
  // The capture watcher died (its snapshot froze) while the tmux session it
  // polled lives on: nothing of the session's own is fresh, so the row falls
  // back to the unpiped-pane label.
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, logless: { cap1: 61_000 } });
  const row = rows.find((r) => r.session === 'cap1');
  assert.ok(row);
  assert.equal(row.monitoring, 'no-pipe');
});

test('a stats twin whose tmux session is gone reads dead', () => {
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, logless: { cap1: 5_000 }, notInTmux: ['cap1'] });
  const row = rows.find((r) => r.session === 'cap1');
  assert.ok(row);
  assert.equal(row.tmuxAlive, false);
  assert.equal(row.monitoring, 'dead');
});

test('a capture-only run dir with no logs directory still lists its sessions', () => {
  // `pluk watch <session> --capture` never creates logs/ (nothing appends to
  // a log), so a run dir holding only capture watchers has stats/ but no
  // logs/ — that is not the "nothing attached here" empty state.
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, logless: { cap1: 5_000 }, noLogsDir: true });
  const row = rows.find((r) => r.session === 'cap1');
  assert.ok(row, 'the capture session is listed from its stats twin alone');
  assert.equal(row.monitoring, 'capture');
});

test('a session with both a log and a stats twin is listed exactly once', () => {
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, perSession: { agent1: 5_000 } });
  assert.equal(rows.filter((r) => r.session === 'agent1').length, 1);
});

test('--active skips a capture session whose tmux session has ended', () => {
  const { dir, bin } = setup({ panePipe: 0, watchAgeMs: null, logless: { cap1: 5_000 }, notInTmux: ['cap1'] });
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    assert.equal(discoverSessions(dir, { activeOnly: true }).find((r) => r.session === 'cap1'), undefined);
    assert.ok(discoverSessions(dir).find((r) => r.session === 'cap1'), 'listed without --active');
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh per-session snapshot promotes an unpiped log row from no-pipe to capture', () => {
  // The operator pointed capture stdout at the run-dir log (the natural
  // composition): the row exists, the pane has no pipe, and the session's own
  // snapshot is fresh — a capture watcher, not broken wiring. The shared
  // watch.json cannot earn this: a sibling watcher rewrites it, so the
  // no-pipe test above (shared file fresh, no per-session snapshot) stays
  // no-pipe.
  const rows = discoverAll({ panePipe: 0, watchAgeMs: null, perSession: { agent1: 5_000 } });
  assert.equal(rows.find((r) => r.session === 'agent1').monitoring, 'capture');
});

test('a subscribe twin alone does not create a row', () => {
  // Only watch twins name a monitored session; a subscribe twin names a
  // subscriber's target, not a watcher of its own.
  const { dir, bin } = setup({ panePipe: 0, watchAgeMs: null });
  writeFileSync(join(dir, 'stats', 'subscribe-x.json'),
    JSON.stringify({ pluk_stats: 1, session: 'x', updated_at: new Date().toISOString() }) + '\n');
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    assert.equal(discoverSessions(dir).find((r) => r.session === 'x'), undefined);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stray stats files cannot become capture rows', () => {
  // watch-.json names no session, a name that fails the safe-name check
  // cannot have been published by a session'd watcher, a non-.json file is
  // not a snapshot, and an unparseable twin yields no timestamp — none of
  // them may crash discovery or invent a row label.
  const { dir, bin } = setup({ panePipe: 0, watchAgeMs: null });
  writeFileSync(join(dir, 'stats', 'watch-.json'), '{}\n');
  writeFileSync(join(dir, 'stats', 'watch-un safe.json'), '{}\n');
  writeFileSync(join(dir, 'stats', 'notes.txt'), 'not a snapshot\n');
  writeFileSync(join(dir, 'stats', 'watch-bad.json'), 'not json\n');
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    const rows = discoverSessions(dir);
    assert.equal(rows.find((r) => r.session === ''), undefined);
    assert.equal(rows.find((r) => r.session === 'un safe'), undefined);
    // The unparseable twin still lists its session — with no activity, and
    // (its session not being in tmux) reading dead.
    const bad = rows.find((r) => r.session === 'bad');
    assert.ok(bad, 'the unparseable twin is still listed');
    assert.equal(bad.lastActivity, '');
    assert.equal(bad.lastActivityAgo, 'unknown');
    assert.equal(bad.tmuxAlive, false);
    assert.equal(bad.monitoring, 'dead');
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
