// Keeps runbooks/ usable during an incident: every runbook is reachable from
// the index, every relative link resolves, and the diagnostics counter table
// in session-monitoring-failure.md names exactly the counters that
// `--diagnostics` reports for `watch` and `subscribe`, and every key of the
// `stats/watch.json` and `stats/subscribe.json` snapshots is named somewhere in
// that runbook (the send snapshot is held to send-failure.md the same way).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyWatchStats, Subscriber } from '../dist/index.js';
import { runWithSendStats } from '../dist/send.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOKS = join(ROOT, 'runbooks');
const read = (file) => readFileSync(join(RUNBOOKS, file), 'utf8');
const runbookFiles = readdirSync(RUNBOOKS).filter((f) => f.endsWith('.md'));

// Relative markdown link targets, without any #fragment.
function relativeLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1])
    .filter((href) => !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#'))
    .map((href) => href.split('#')[0]);
}

test('runbooks/README.md indexes every runbook', () => {
  const indexed = new Set(relativeLinks(read('README.md')));
  const missing = runbookFiles.filter((f) => f !== 'README.md' && !indexed.has(f));
  assert.deepEqual(missing, [], `runbooks/README.md does not link: ${missing.join(', ')}`);
});

for (const file of runbookFiles) {
  test(`runbooks/${file} has no broken relative links`, () => {
    const broken = relativeLinks(read(file)).filter((href) => !existsSync(join(RUNBOOKS, href)));
    assert.deepEqual(broken, [], `runbooks/${file} links to missing files: ${broken.join(', ')}`);
  });
}

test('CONTRIBUTING.md links the runbooks index', () => {
  const contributing = readFileSync(join(ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.ok(contributing.includes('](runbooks/README.md)'), 'CONTRIBUTING.md is missing a link to runbooks/README.md');
});

// First-column counter names in the session-monitoring "Counter | Meaning" table.
function documentedCounters() {
  const doc = read('session-monitoring-failure.md');
  const start = doc.indexOf('| Counter | Meaning if high |');
  assert.ok(start >= 0, 'session-monitoring-failure.md lost its counter table');
  const rows = doc.slice(start).split('\n').slice(2);
  const names = new Set();
  for (const row of rows) {
    if (!row.trim().startsWith('|')) break;
    const firstCell = row.trim().split('|')[1];
    for (const m of firstCell.matchAll(/`([A-Za-z]+)`/g)) names.add(m[1]);
  }
  // `logRotations` is explained inside the rotationGaps row.
  if (doc.includes('`logRotations` alone rising is normal')) names.add('logRotations');
  return names;
}

function reportedCounters() {
  const sub = new Subscriber({ session: 'runbook-check', runDir: '/nonexistent' });
  return new Set([...Object.keys(emptyWatchStats()), ...Object.keys(sub.stats())]);
}

test('every --diagnostics counter is explained in the session-monitoring runbook', () => {
  const documented = documentedCounters();
  const missing = [...reportedCounters()].filter((name) => !documented.has(name));
  assert.deepEqual(missing, [], `runbooks/session-monitoring-failure.md does not explain: ${missing.join(', ')}`);
});

test('the session-monitoring runbook names only counters pluk reports', () => {
  const reported = reportedCounters();
  const unknown = [...documentedCounters()].filter((name) => !reported.has(name));
  assert.deepEqual(unknown, [], `runbooks/session-monitoring-failure.md names unknown counters: ${unknown.join(', ')}`);
});

// The watch snapshot carries keys that --diagnostics does not (pattern
// matches, classifier misses, log rotation counts), so the counter table
// alone does not cover it: ask a real `pluk watch` which keys it writes.
// The per-session twin (watch-<session>.json) carries the same keys plus the
// `session` attribution field, so it is checked too.
test('every stats/watch.json key is named in the session-monitoring runbook', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(ROOT, 'dist', 'cli.js'), 'watch', 'runbook-check', `--run-dir=${dir}`], {
    encoding: 'utf8', input: '', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
  const attributed = JSON.parse(readFileSync(join(dir, 'stats', 'watch-runbook-check.json'), 'utf8'));
  const doc = read('session-monitoring-failure.md');
  // `pluk_stats` and `command` only identify the file; `pid` and `updated_at`
  // are the liveness check, so they stay in scope.
  const missing = [...Object.keys(snapshot), ...Object.keys(attributed)]
    .filter((key) => key !== 'pluk_stats' && key !== 'command')
    .filter((key) => !doc.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `runbooks/session-monitoring-failure.md does not name stats/watch.json keys: ${missing.join(', ')}`);
});

// The subscribe snapshot must stay covered too: ask a real `pluk subscribe`
// (which writes its initial snapshot before the log even exists) for its keys.
// The per-session twin (subscribe-<session>.json) carries the same keys plus
// the `session` attribution field, so it is checked too.
test('every stats/subscribe.json key is named in the session-monitoring runbook', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, [join(ROOT, 'dist', 'cli.js'), 'subscribe', 'runbook-check', `--run-dir=${dir}`], {
    stdio: 'ignore',
  });
  t.after(() => child.kill('SIGKILL'));
  const file = join(dir, 'stats', 'subscribe.json');
  const attributedFile = join(dir, 'stats', 'subscribe-runbook-check.json');
  let snapshot;
  let attributed;
  // writeLocalStats renames the shared file into place before the twin, so
  // poll until both are readable: on a slow runner the twin can land after
  // the shared file is already visible.
  for (let i = 0; i < 400 && !(snapshot && attributed); i++) {
    try {
      snapshot = JSON.parse(readFileSync(file, 'utf8'));
      attributed = JSON.parse(readFileSync(attributedFile, 'utf8'));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  assert.ok(snapshot, 'pluk subscribe did not write stats/subscribe.json');
  assert.ok(attributed, 'pluk subscribe did not write stats/subscribe-runbook-check.json');
  assert.equal(attributed.session, 'runbook-check');
  const doc = read('session-monitoring-failure.md');
  const missing = [...Object.keys(snapshot), ...Object.keys(attributed)]
    .filter((key) => key !== 'pluk_stats' && key !== 'command')
    .filter((key) => !doc.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `runbooks/session-monitoring-failure.md does not name stats/subscribe.json keys: ${missing.join(', ')}`);
  assert.ok(doc.includes('stats/subscribe.json'), 'runbooks/session-monitoring-failure.md does not name stats/subscribe.json');
  assert.ok(doc.includes('stats/subscribe-<session>.json'), 'runbooks/session-monitoring-failure.md does not name stats/subscribe-<session>.json');
});

// #643: the session-less classify pipe (`pluk watch` with no session
// positional, the `pluk-classify` bin) publishes its own stats/classify.json —
// never the shared stats/watch.json, which is the freshness fallback for
// session'd watchers — so every key it writes must be named in the monitoring
// runbook, which states the pipe's objectives in a dedicated section.
test('every stats/classify.json key is named in the session-monitoring runbook', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [join(ROOT, 'dist', 'cli.js'), 'watch', `--run-dir=${dir}`], {
    encoding: 'utf8', input: '', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'classify.json'), 'utf8'));
  const doc = read('session-monitoring-failure.md');
  const missing = Object.keys(snapshot)
    .filter((key) => key !== 'pluk_stats' && key !== 'command')
    .filter((key) => !doc.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `runbooks/session-monitoring-failure.md does not name stats/classify.json keys: ${missing.join(', ')}`);
  assert.ok(doc.includes('stats/classify.json'), 'runbooks/session-monitoring-failure.md does not name stats/classify.json');
});

// #645: stats/send.json is written by a one-shot process (`pluk send`, or
// attach typing its launch keys), so its keys cannot be collected by spawning
// the CLI the way the watch/subscribe tests do without a live tmux session.
// Run the send stats seam itself against a temp run dir (as
// send-stats-concurrency.test.js does) and hold every key to
// send-failure.md, whose Objectives and triage steps are what an operator
// reads during a rebuttal-delivery incident.
test('every stats/send.json key is named in the send-failure runbook', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-runbook-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // `runWithSendStats` is the seam every send-keys call goes through; a
  // stubbed run keeps it hermetic (no tmux, no failure counted).
  const sendOnce = (runDir) => {
    runWithSendStats(['send-keys', '-t', '=runbook-check:', 'Enter'], () => {}, runDir);
  };
  // A clean start writes every unconditional key; an unreadable prior
  // snapshot adds the conditional `sendTotalsReset` marker, so the two
  // snapshots together cover the full key set a send process can write.
  sendOnce(dir);
  const clean = JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8'));
  writeFileSync(join(dir, 'stats', 'send.json'), 'not json');
  sendOnce(dir);
  const reset = JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8'));
  const doc = read('send-failure.md');
  // `pluk_stats` and `command` only identify the file; `pid` and `updated_at`
  // stay in scope — the runbook must say `pid` is not a liveness signal here.
  const missing = [...Object.keys(clean), ...Object.keys(reset)]
    .filter((key) => key !== 'pluk_stats' && key !== 'command')
    .filter((key) => !doc.includes(`\`${key}\``));
  assert.deepEqual(missing, [], `runbooks/send-failure.md does not name stats/send.json keys: ${missing.join(', ')}`);
  assert.ok(doc.includes('stats/send.json'), 'runbooks/send-failure.md does not name stats/send.json');
});

// Trusted Publishing only covers `npm publish`, and publish.yml marks every new
// GitHub release Latest: the rollback runbook must say who can run the npm
// containment steps and how to move the GitHub Latest badge back.
test('the release-rollback runbook covers npm maintainer auth and the GitHub Latest badge', () => {
  const doc = read('release-rollback.md');
  assert.ok(doc.includes('npm login'), 'release-rollback.md does not say the npm steps need a maintainer login');
  assert.ok(doc.includes('npm dist-tag add @hivecommons/pluk@<last-good-version> latest'), 'release-rollback.md lost the npm latest repoint');
  assert.ok(doc.includes('gh release edit v<last-good-version> --latest'), 'release-rollback.md does not move the GitHub Latest badge back');
});

// The pipe-pane watcher is a tmux-server child started once at attach time,
// pinned to the binary `resolvePlukBin` found then (the absolute PATH path, or
// `npx --yes @hivecommons/pluk@<version>`); registry, dist-tag and global
// install changes never reach an already-running watcher. A rollback that only
// fixes npm and GitHub state leaves every attached session on the bad code, so
// the runbook must also re-attach the running fleet and verify it.
test('the release-rollback runbook contains the running fleet, not just the registry', () => {
  const doc = read('release-rollback.md');
  const contain = doc.slice(doc.indexOf('## Contain'), doc.indexOf('## Fix forward'));
  assert.ok(/pluk sessions/.test(contain), 'release-rollback.md does not enumerate attached sessions');
  assert.ok(/pluk attach <session>/.test(contain), 'release-rollback.md does not re-attach existing sessions onto the good binary');
  assert.ok(contain.includes('`npx --yes @hivecommons/pluk@<version>`'), 'release-rollback.md does not cover the npx-pinned watcher on PATH-less hosts');
  assert.ok(/deprecate.*does not stop `npx`/.test(contain), 'release-rollback.md does not warn that deprecation does not block npx');
  const after = doc.slice(doc.indexOf('## After'));
  assert.ok(/re-attached and are emitting events/.test(after), 'release-rollback.md After checklist does not verify re-attached sessions are emitting events');
});

// `pluk send` is the delivery half of the rationguard rebuttal path: without
// stated objectives an operator can tell a subscriber stopped delivering
// (rotationGaps) but not that a rebuttal never reached the agent. The send
// runbook must state its targets in the signals pluk emits and bound them to
// the per-invocation snapshot, and the monitoring runbook's Objectives section
// must cross-link it so both halves of the rebuttal path have expectations.
test('the send-failure runbook states send-path objectives', () => {
  const doc = read('send-failure.md');
  const start = doc.indexOf('## Objectives');
  assert.ok(start >= 0, 'send-failure.md lost its Objectives section');
  const section = doc.slice(start, doc.indexOf('## Triage'));
  assert.ok(section.includes('`tmuxSendFailures`'), 'send-failure.md objectives do not name the send counter');
  assert.ok(/exit code/i.test(section), 'send-failure.md objectives do not state the exit-code target');
  assert.ok(section.includes('resets it to 0'), 'send-failure.md objectives do not bound the snapshot to the latest invocation');
});

test('the session-monitoring Objectives section cross-links the send runbook', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  assert.ok(section.includes('send-failure.md'), 'session-monitoring-failure.md objectives do not cross-link send-failure.md');
});

// A capture-mode watcher used to pass every publisher-side objective while
// its tmux dependency failed (#570): capture health must be stated as an
// objective in a signal pluk already emits, and the --stall-after paragraph
// must say it is enforced there too.
test('the session-monitoring Objectives section states a capture-health objective', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  assert.ok(/capture health/i.test(section), 'the Objectives table has no capture-health row');
  assert.ok(section.includes('`captureFailures`'), 'the capture-health objective does not name the captureFailures signal');
  assert.ok(/stall-after[\s\S]*capture-health|capture-health[\s\S]*stall-after/.test(section),
    'the --stall-after paragraph does not say it enforces the capture-health objective');
});

// A detached pipe-pane leaves a stream-mode watcher healthy on every other
// objective while no input can ever reach it (#695): the pipe state must be
// stated as an objective in the signal `pluk sessions` already reports
// (`no-pipe`), and the --stall-after paragraph must say it is enforced there
// too.
test('the session-monitoring Objectives section states a pipe-installed objective', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  assert.ok(/pipe installed/i.test(section), 'the Objectives table has no pipe-installed row');
  assert.ok(section.includes('`#{pane_pipe}`'), 'the pipe-installed objective does not name the pane_pipe signal');
  assert.ok(/stall-after[\s\S]*pipe-installed|pipe-installed[\s\S]*stall-after/.test(section),
    'the --stall-after paragraph does not say it enforces the pipe-installed objective');
});

// #793: the session-less classify pipe's objectives were poll-only — a
// degraded run kept exiting 0 with no alarm hook. The classify section must
// say `--stall-after` now enforces those objectives with an exit-1 breach,
// naming the conditions it alarms on and the session'd rejection.
test('the classify section documents the --stall-after alarm exit', () => {
  const doc = read('session-monitoring-failure.md');
  const start = doc.indexOf('### Session-less classify pipe');
  assert.ok(start >= 0, 'session-monitoring-failure.md lost its classify section');
  const section = doc.slice(start, doc.indexOf('## Triage'));
  assert.ok(section.includes('`pluk watch --stall-after=<secs>`'),
    'the classify section does not name the watch --stall-after flag');
  const note = section.slice(section.indexOf('--stall-after'));
  assert.match(note, /exits 1 once a breach has\s+persisted for the stall window/,
    'the classify section does not say --stall-after exits 1 on a persisted breach');
  for (const counter of ['classifyErrors', 'inputErrors', 'emitErrors', 'outputErrors']) {
    assert.ok(note.includes(`\`${counter}\``), `the --stall-after note does not name ${counter}`);
  }
  assert.ok(note.includes('`detectorsDisabled`'), 'the --stall-after note does not name the detectorsDisabled condition');
  assert.ok(note.includes('`patternsSource`'), 'the --stall-after note does not name the patternsSource condition');
  assert.ok(note.includes('`stats/classify.json`'), 'the --stall-after note does not name the snapshot-staleness condition');
  assert.ok(/exit 2/.test(note), 'the --stall-after note does not say a session positional is rejected');
});

// #869: the pattern-set provenance fields were published (#621) but had no
// automated reader on the session'd path — only this runbook's human triage
// step. The session'd --stall-after note must say it enforces that objective
// too, naming both conditions and the `patternsRequested` flag that makes a
// fallback detectable from the snapshot alone.
test('the session-monitoring runbook states subscribe --stall-after enforces the pattern-set provenance objective', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  const row = /Pattern set provenance.*/.exec(section)?.[0] ?? '';
  assert.ok(row.includes('`patternsRequested`'), 'the pattern-set provenance row does not name the patternsRequested signal');
  const note = section.slice(section.indexOf('Consumers that cannot poll'));
  assert.ok(note.includes('`detectorsDisabled`'), 'the session\'d --stall-after note does not name the detectorsDisabled condition');
  assert.ok(note.includes('`patternsSource`'), 'the session\'d --stall-after note does not name the patternsSource condition');
  assert.ok(note.includes('`patternsRequested`'), 'the session\'d --stall-after note does not name the patternsRequested condition');
});

// #684: a subscriber that is alive but perpetually behind the writer passed
// every other objective — its snapshot stays fresh, its counters keep
// advancing, no rotation gap — while events (and the rebuttals they trigger)
// were delivered arbitrarily late. Delivery timeliness must be stated as an
// objective in a signal pluk emits, like capture health before it (#570).
test('the session-monitoring Objectives section states a delivery-timeliness objective', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  assert.ok(/delivery timeliness/i.test(section), 'the Objectives table has no delivery-timeliness row');
  assert.ok(section.includes('`bytesBehindTail`'), 'the delivery-timeliness objective does not name the bytesBehindTail signal');
});

// #785: a subscriber skipping newer-schema events passed every stated
// objective — lines read, log never silent, malformedLines flat, no lag —
// while every event was lost, because unknownVersionLines had no objective
// and no breach signal. Schema compatibility must be stated as an objective
// in a signal pluk already emits, and the --stall-after paragraph must say
// it is enforced there too.
test('the session-monitoring Objectives section states a schema-compatibility objective', () => {
  const doc = read('session-monitoring-failure.md');
  const section = doc.slice(doc.indexOf('## Objectives'), doc.indexOf('## Triage'));
  assert.ok(/schema compatibility/i.test(section), 'the Objectives table has no schema-compatibility row');
  assert.ok(section.includes('`unknownVersionLines`'), 'the schema-compatibility objective does not name the unknownVersionLines signal');
  assert.ok(/stall-after[\s\S]*schema-compatibility|schema-compatibility[\s\S]*stall-after/.test(section),
    'the --stall-after paragraph does not say it enforces the schema-compatibility objective');
});

// pluk 0.13.0 knows only tmux: re-attaching a control-socket session with it
// starts a second agent beside the one still running (#746).
test('the release-rollback runbook lists sessions without tmux before the downgrade', () => {
  const doc = read('release-rollback.md');
  const contain = doc.slice(doc.indexOf('## Contain'), doc.indexOf('6. **Contain the running fleet.**'));
  const listing = contain.indexOf('pluk sessions --json');
  assert.ok(listing >= 0, 'no enumeration command before the fleet re-attach step');
  assert.ok(listing < contain.indexOf('npm install -g @hivecommons/pluk@<last-good-version>'), 'the enumeration comes after the downgrade');
  assert.ok(contain.includes('`backend`'), 'the enumeration does not say which field marks a session without tmux');
  assert.ok(/do not\s+re-attach/.test(contain), 'no warning against re-attaching with a version that lacks support');
});

// Re-attach replaces the pipe-pane watcher only: capture watchers and
// subscribers stay on the bad release until their process is restarted.
test('the release-rollback runbook restarts long-running watchers and subscribers', () => {
  const doc = read('release-rollback.md');
  const fleet = doc.slice(doc.indexOf('6. **Contain the running fleet.**'), doc.indexOf('7. **Contain bundled consumers.**'));
  assert.ok(fleet.includes('`pluk watch` (including `--capture`)'), 'capture watchers are not contained');
  assert.ok(fleet.includes('`pluk subscribe`'), 'subscribers are not contained');
  const pattern = fleet.match(/\| grep -E '([^']+)'/);
  assert.ok(pattern, 'no command lists the running processes');
  const listed = new RegExp(pattern[1]);
  for (const args of ['node /usr/bin/pluk watch a --cli=claude --capture', 'node /usr/bin/pluk subscribe a', 'node /usr/bin/pluk-subscribe a', 'node /usr/bin/pluk-classify --cli=claude']) {
    assert.ok(listed.test(args), `the listing misses: ${args}`);
  }
  assert.ok(fleet.includes('`--from-beginning`'), 'the subscriber restart does not say which events are skipped');
});

// pluk 0.13.0 exits non-zero on flags and commands it does not know, so a
// supervisor or cron job written for 0.14.0 breaks at the downgrade.
test('the release-rollback runbook lists what 0.13.0 rejects before the downgrade', () => {
  const doc = read('release-rollback.md');
  const contain = doc.slice(doc.indexOf('## Contain'), doc.indexOf('npm install -g @hivecommons/pluk@<last-good-version>'));
  const rows = contain.split('\n').filter((line) => line.trim().startsWith('| `pluk '));
  for (const used of ['attach --require-capture', 'attach --backend', 'subscribe --exit-on-gap', 'send --run-dir', 'sessions --active', 'clean', 'open']) {
    assert.ok(rows.some((row) => row.includes(`\`pluk ${used}`)), `no rollback row for pluk ${used}`);
  }
  assert.ok(contain.includes('rejects these instead of ignoring them'), 'the rollback does not warn that old pluk rejects new flags');
  // Dropping --backend=libghostty would make 0.13.0 attach on tmux and start
  // a second agent beside the libghostty one still running, so that row must
  // disable the caller until the session has ended, not drop the flag.
  const libghosttyRow = rows.find((row) => row.includes('`pluk attach --backend=libghostty`'));
  assert.ok(libghosttyRow, 'no rollback row for pluk attach --backend=libghostty');
  assert.ok(/disable the caller/i.test(libghosttyRow), 'the libghostty row does not disable the caller');
  assert.ok(libghosttyRow.includes('second agent'), 'the libghostty row does not say a dropped flag starts a second agent');
  assert.ok(libghosttyRow.includes('PLUK_SESSION_BACKEND'), 'the libghostty row does not cover PLUK_SESSION_BACKEND callers, which 0.13.0 ignores instead of rejecting');
  const tmuxRow = rows.find((row) => row.includes('`pluk attach --backend=tmux`'));
  assert.ok(tmuxRow, 'no rollback row for pluk attach --backend=tmux');
  assert.ok(/drop the flag/i.test(tmuxRow), 'the tmux row does not say to drop the flag');
});

// pluk 0.14.0 exits 2 on CLI flags added in 0.15.0, so a supervisor written
// for 0.15.0 enters a restart loop at the downgrade.
test('the release-rollback runbook lists what 0.14.0 rejects before the downgrade', () => {
  const doc = read('release-rollback.md');
  const contain = doc.slice(doc.indexOf('## Contain'), doc.indexOf('npm install -g @hivecommons/pluk@<last-good-version>'));
  const rows = contain.split('\n').filter((line) => line.trim().startsWith('| `pluk '));
  const lagRow = rows.find((row) => row.includes('`pluk subscribe --exit-on-lag'));
  assert.ok(lagRow, 'no rollback row for pluk subscribe --exit-on-lag');
  assert.ok(lagRow.includes('`bytesBehindTail`'), 'the --exit-on-lag row does not name bytesBehindTail');
  const stallRow = rows.find((row) => row.includes('`pluk watch --stall-after'));
  assert.ok(stallRow, 'no rollback row for pluk watch --stall-after');
  assert.ok(stallRow.includes('`pluk-classify --stall-after'), 'the watch --stall-after row does not cover pluk-classify --stall-after');
  assert.ok(stallRow.includes('`stats/classify.json`'), 'the watch --stall-after row does not name stats/classify.json');
});

// Operators search the runbook for the warning they saw, so its rows must
// follow the strings src/attach.ts prints. Skipped under Stryker, whose
// instrumented copy of attach.ts no longer holds those literals (#425).
test('the attach-failure runbook has cause rows for the window-open and watcher-exit warnings', {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/attach.ts, which Stryker instruments in its sandbox',
}, () => {
  const source = readFileSync(join(ROOT, 'src', 'attach.ts'), 'utf8');
  for (const printed of [
    'could not open a ${terminal} window: ${reason}',
    "warnWindowNotOpened('iTerm2',",
    "warnWindowNotOpened('Terminal',",
    '${companionLabel} watcher for ${session} ${signal ? `was killed by ${signal}` : `exited with status ${code}`}; it is no longer watching the session',
  ]) {
    assert.ok(source.includes(printed), `src/attach.ts no longer has: ${printed}`);
  }

  const causes = read('attach-failure.md').split('## Common causes')[1].split('## Recovery')[0].split('\n');
  const windowRow = causes.find((row) => row.includes('`could not open a iTerm2 window: <reason>`'));
  assert.ok(windowRow, 'no cause row for the window-open warning');
  assert.ok(windowRow.includes('`could not open a Terminal window: <reason>`'), 'the window row does not quote the Terminal warning');

  const watcherRow = causes.find((row) =>
    row.includes('`rationguard watcher for <session> was killed by <signal>; it is no longer watching the session`'));
  assert.ok(watcherRow, 'no cause row for the watcher-killed warning');
  assert.ok(
    watcherRow.includes('`rationguard watcher for <session> exited with status <n>; it is no longer watching the session`'),
    'the watcher row does not quote the exit-status warning',
  );
  assert.ok(watcherRow.includes('`RATIONGUARD`'), 'the watcher row does not say how to check whether the session is still watched');
});

// #805: the osascript window opener is bounded, so the pre-bound symptom — a
// stall after `opening terminal window` with no signal at all, while the
// rationguard watcher is never spawned — now ends in a timeout warning. The
// runbook must carry the stall and its remedy, and the bound must stay in
// src/attach.ts.
test('the attach-failure runbook has a cause row for the bounded window-opener stall', {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/attach.ts, which Stryker instruments in its sandbox',
}, () => {
  const causes = read('attach-failure.md').split('## Common causes')[1].split('## Recovery')[0].split('\n');
  const stallRow = causes.find((row) => row.includes('`opening terminal window`'));
  assert.ok(stallRow, 'no cause row for the window-opener stall');
  assert.ok(stallRow.includes('Automation permission dialog'), 'the stall row does not name the pending Automation permission dialog');
  assert.ok(stallRow.includes('osascript did not answer within 60 s'), 'the stall row does not say the opener is bounded at 60 s');
  assert.ok(stallRow.includes('--no-open'), 'the stall row does not offer --no-open');

  const source = readFileSync(join(ROOT, 'src', 'attach.ts'), 'utf8');
  assert.ok(source.includes('const WINDOW_OPEN_TIMEOUT_MS = 60_000;'), 'src/attach.ts no longer bounds the window opener at 60 s');
});

// #887: the attach-failure runbook's exit-code summary must agree with the
// README exit-codes table and --require-capture contract: exit 0 does not
// guarantee capture was confirmed or even wired.
test('the attach-failure runbook exit-code summary aligns with the README contract', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const exitSection = readme.slice(readme.indexOf('### Exit codes'), readme.indexOf('### Attach Flags'));
  assert.ok(exitSection.includes('| 0 |'), 'README exit-codes table is missing exit 0');
  assert.ok(exitSection.includes('`attach` without `--rationguard`'), 'README exit 0 row no longer covers attach');
  const requireCaptureRow = readme.split('\n').find((line) => line.includes('| `--require-capture` |'));
  assert.ok(requireCaptureRow, 'README Attach Flags table is missing --require-capture');
  assert.ok(requireCaptureRow.includes('Exit 1 when capture is not confirmed'), 'README --require-capture row changed unexpectedly');
  assert.ok(requireCaptureRow.includes('instead of warning and exiting 0'), 'README --require-capture row no longer states exit 0 fallback');

  const doc = read('attach-failure.md');
  const summary = doc.slice(doc.indexOf('Exit codes'), doc.indexOf('## Who is affected'));
  assert.ok(summary.includes('../README.md#exit-codes'), 'attach-failure.md exit-code summary must link to ../README.md#exit-codes');
  assert.ok(!/0`\s+means attach wired the session and confirmed capture/i.test(summary), 'attach-failure.md must not claim exit 0 means capture was confirmed');
  assert.ok(/not\*\* by itself mean capture was confirmed or\s+even wired/i.test(summary), 'attach-failure.md must state exit 0 does not mean capture was confirmed or wired');
  assert.ok(summary.includes('Without `--require-capture` that unmonitored\noutcome keeps exit 0'), 'attach-failure.md must state unmonitored outcome keeps exit 0 without --require-capture');
});
