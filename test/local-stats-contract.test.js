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
// failing here first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
