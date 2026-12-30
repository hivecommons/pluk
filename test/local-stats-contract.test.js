// Ties the per-session stats snapshot filename grammar to its single owner
// (#841). Before it, `<run-dir>/stats/<command>-<session>.json` and the
// shared `<command>.json` fallback were re-encoded by hand at four sites
// (local-stats.ts, subscriber.ts, sessions.ts, retention.ts, send.ts) with
// no contract test tying them together, the way test/cli-support-matrix.test.js
// ties the per-CLI tables: each module's tests hardcoded the same names but
// only exercised their own module, so a writer-side change compiled clean
// while every parser silently disagreed. This test pins the builder and the
// parser to each other (round-trip) and to the writer and reader on disk, so
// local-stats.ts cannot change the grammar without every consumer's test
// failing here first. The retention and session-discovery contracts go one
// step further down the stack: they run the real `pluk clean` sweep and the
// real `pluk sessions` discovery against the files writeLocalStats published,
// so the twin names cannot drift from what those scans accept either.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LOCAL_STATS_COMMANDS,
  SESSION_STATS_COMMANDS,
  parseStatsSnapshotName,
  readLocalStatsUpdatedAt,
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

test('the builder and parser round-trip every command\'s shared snapshot name', () => {
  for (const command of LOCAL_STATS_COMMANDS) {
    assert.equal(statsSnapshotName(command), `${command}.json`);
    assert.deepEqual(parseStatsSnapshotName(command), { command });
  }
});

test('the builder and parser round-trip every session twin, dashes included', () => {
  // A session name may itself contain dashes (validateSessionName allows
  // them), so only the leading `<command>-` is the command: retention treats
  // `watch-subscribe-x.json` as the watch twin of session `subscribe-x`.
  for (const command of SESSION_STATS_COMMANDS) {
    for (const session of ['s1', 'subscribe-x']) {
      assert.equal(statsSnapshotName(command, session), `${command}-${session}.json`);
      assert.deepEqual(parseStatsSnapshotName(`${command}-${session}`), { command, session });
    }
  }
});

test('every session-attributed command is a stats command', () => {
  // A twin of a command missing from LOCAL_STATS_COMMANDS would parse to
  // null and never be pruned; a shared name the writer never writes would
  // make the reader below ENOENT. The two lists cannot drift apart silently.
  for (const command of SESSION_STATS_COMMANDS) {
    assert.ok(LOCAL_STATS_COMMANDS.includes(command), `${command} must be a LOCAL_STATS_COMMANDS entry`);
  }
});

test('the parser rejects stems outside the grammar', () => {
  assert.equal(parseStatsSnapshotName('watch-'), null, 'an empty session names no snapshot');
  assert.equal(parseStatsSnapshotName('subscribe-'), null);
  assert.equal(parseStatsSnapshotName('send-x'), null, 'send publishes no per-session twin');
  assert.equal(parseStatsSnapshotName('classify-x'), null, 'classify publishes no per-session twin');
  assert.equal(parseStatsSnapshotName('watchx'), null);
  assert.equal(parseStatsSnapshotName(''), null);
});

test('writeLocalStats publishes exactly the names the builder builds', () => {
  const runDir = mkdtempSync(join(tmpdir(), 'pluk-stats-contract-'));
  try {
    assert.equal(writeLocalStats('watch', { linesSeen: 1 }, runDir, 'sess'), true);
    // The writer's filenames are the builder's: a per-session twin plus the
    // shared fallback every watcher in the run dir replaces.
    assert.ok(existsSync(join(runDir, 'stats', statsSnapshotName('watch', 'sess'))));
    assert.ok(existsSync(join(runDir, 'stats', statsSnapshotName('watch'))));
    // The reader resolves the same names, so a builder change moves writer
    // and reader together instead of turning every read into ENOENT.
    assert.notEqual(readLocalStatsUpdatedAt('watch', runDir, 'sess'), null);
    assert.notEqual(readLocalStatsUpdatedAt('watch', runDir), null);
    // A twin only exists for the session it names: the grammar's attribution
    // is what lets `subscribe --stall-after` verify one publisher (#575).
    assert.equal(readLocalStatsUpdatedAt('watch', runDir, 'other'), null);
    assert.equal(readLocalStatsUpdatedAt('subscribe', runDir, 'sess'), null);

    assert.equal(writeLocalStats('send', { sendAttemptsTotal: 1 }, runDir), true);
    assert.ok(existsSync(join(runDir, 'stats', statsSnapshotName('send'))));
    assert.notEqual(readLocalStatsUpdatedAt('send', runDir), null);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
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
