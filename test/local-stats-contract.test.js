// Contract test tying the per-session stats snapshot filename grammar to
// every module that encodes it (issue #841). The grammar —
// `stats/<command>-<session>.json` twins next to the shared
// `stats/<command>.json` — used to be re-encoded by hand at four sites (the
// writer in local-stats.ts, the subscribe stall monitor's publisher check in
// subscriber.ts, the `pluk sessions` twin discovery in sessions.ts and the
// `pluk clean` retention sweep in retention.ts, plus send.ts's shared
// totals file), and every module's tests hardcoded the same names while only
// exercising their own module — so a writer-side rename compiled clean while
// every parser silently disagreed (#841). Since the refactor, every site
// builds and parses the names through `statsSnapshotName` and
// `parseStatsSnapshotName` in local-stats.ts; this file ties those helpers to
// each other and to the real files each consumer sees, in the style of
// test/watcher-contract.test.js (which ties the watcher command line to the
// pgrep matchers the same way).
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseStatsSnapshotName,
  readLocalStatsUpdatedAt,
  SESSION_STATS_COMMANDS,
  statsSnapshotName,
  writeLocalStats,
} from '../dist/local-stats.js';
import { pruneEndedSessionLogs } from '../dist/retention.js';
import { discoverSessionsWithStatus } from '../dist/sessions.js';

const DAY_MS = 86_400_000;

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-stats-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A `tmux` stub on PATH, the same shape test/sessions-monitoring.test.js
// uses: `list-sessions` names the alive sessions, `list-panes` reports the
// pane pipe state. Discovery of a logless twin goes through it, so no real
// tmux server is needed.
function stubTmux(t, dir, alive) {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const tmux = join(bin, 'tmux');
  writeFileSync(tmux, `#!/bin/sh
case "$1" in
  list-sessions) printf '%s\\n' ${alive.map((s) => `'${s}'`).join(' ')} ;;
  list-panes) echo 1 ;;
esac
exit 0
`);
  chmodSync(tmux, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
}

test('statsSnapshotName and parseStatsSnapshotName round-trip every session twin', () => {
  // Session names may contain dashes (validateSessionName allows them), so
  // the parser must take only the leading `<command>-` prefix as the
  // command — including when the rest of the stem starts with another
  // command name, the retention doc's `watch-subscribe-x` shape.
  for (const command of SESSION_STATS_COMMANDS) {
    for (const session of ['agent1', 'subscribe-x', 'a-b-c']) {
      const name = statsSnapshotName(command, session);
      assert.equal(name, `${command}-${session}.json`);
      assert.deepEqual(parseStatsSnapshotName(name), { command, session });
    }
  }
});

test('shared snapshots, twin-less commands and non-snapshot entries parse to no twin', () => {
  // The shared `<command>.json` names no session, whatever the command.
  for (const command of ['watch', 'send', 'subscribe', 'classify']) {
    assert.equal(parseStatsSnapshotName(statsSnapshotName(command)), null);
  }
  // `send` totals are run-dir-wide and `classify` is the session-less pipe:
  // neither command has a twin, so a stem shaped like one names nothing.
  assert.equal(parseStatsSnapshotName(statsSnapshotName('send', 'agent1')), null);
  assert.equal(parseStatsSnapshotName(statsSnapshotName('classify', 'agent1')), null);
  // Anything else in stats/ — the writer's staging entries, foreign files —
  // is not a twin.
  assert.equal(parseStatsSnapshotName('.snapshot-abc123'), null);
  assert.equal(parseStatsSnapshotName('watch-agent1.jsonx'), null);
  assert.equal(parseStatsSnapshotName('watch-agent1'), null);
});

test('writeLocalStats publishes exactly the names statsSnapshotName predicts', (t) => {
  const dir = scratch(t);
  assert.equal(writeLocalStats('watch', { linesSeen: 1 }, dir, 'agent1'), true);
  const files = readdirSync(join(dir, 'stats')).sort();
  assert.deepEqual(files, [
    statsSnapshotName('watch'),
    statsSnapshotName('watch', 'agent1'),
  ].sort());
  // The same two names are what the readers read: readLocalStatsUpdatedAt
  // (attach's capture verification, `pluk sessions` freshness) and the
  // subscribe stall monitor's publisher check, which builds them through the
  // same helper.
  assert.notEqual(readLocalStatsUpdatedAt('watch', dir, 'agent1'), null);
  assert.notEqual(readLocalStatsUpdatedAt('watch', dir), null);
  assert.ok(existsSync(join(dir, 'stats', statsSnapshotName('watch', 'agent1'))));
});

test('retention prunes exactly the twins the writer wrote, for the session they name', (t) => {
  const dir = scratch(t);
  // A watch twin of session `subscribe-x` (the dash-in-session shape) and a
  // subscribe twin of `agent2`, plus the shared snapshots — including
  // send.json, whose totals are retention's to keep, never remove.
  assert.equal(writeLocalStats('watch', {}, dir, 'subscribe-x'), true);
  assert.equal(writeLocalStats('subscribe', {}, dir, 'agent2'), true);
  assert.equal(writeLocalStats('send', {}, dir), true);
  // Age every file past the retention window so only the alive and
  // twin-shape guards decide.
  const old = new Date(Date.now() - 2 * DAY_MS);
  for (const file of readdirSync(join(dir, 'stats'))) {
    utimesSync(join(dir, 'stats', file), old, old);
  }
  const twins = [
    join(dir, 'stats', statsSnapshotName('watch', 'subscribe-x')),
    join(dir, 'stats', statsSnapshotName('subscribe', 'agent2')),
  ].sort();
  const ended = pruneEndedSessionLogs({
    runDir: dir,
    olderThanDays: 1,
    dryRun: true,
    aliveSessions: new Set(),
  });
  assert.deepEqual([...ended.pruned].sort(), twins);
  assert.deepEqual(ended.failures, []);
  // The watch twin is attributed to session `subscribe-x`, not to a
  // `subscribe` prefix misread: an alive `subscribe-x` keeps it while the
  // unrelated `agent2` twin still goes.
  const partlyAlive = pruneEndedSessionLogs({
    runDir: dir,
    olderThanDays: 1,
    dryRun: true,
    aliveSessions: new Set(['subscribe-x']),
  });
  assert.deepEqual(partlyAlive.pruned, [join(dir, 'stats', statsSnapshotName('subscribe', 'agent2'))]);
});

test('session discovery lists a logless session whose watch twin the writer wrote', (t) => {
  // The capture-mode shape (#692): no logs/ at all, the twin is the only
  // on-disk proof the session is monitored.
  const dir = scratch(t);
  assert.equal(writeLocalStats('watch', {}, dir, 'agent1'), true);
  // A subscribe twin names a subscriber's target, not a watcher of its own,
  // so it must not grow a row.
  assert.equal(writeLocalStats('subscribe', {}, dir, 'agent2'), true);
  stubTmux(t, dir, ['agent1']);
  const rows = discoverSessionsWithStatus(dir).sessions;
  assert.ok(rows.some((r) => r.session === 'agent1'), 'a watch twin with no log still gets a row');
  assert.ok(!rows.some((r) => r.session === 'agent2'), 'a subscribe twin alone grows no row');
});
