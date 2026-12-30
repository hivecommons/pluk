import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { chmodSync, mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Classifier } from '../dist/classifier.js';
import { parsePatternsContent, PATTERN_KEYS } from '../dist/patterns.js';
import { log } from '../dist/diagnostics.js';
import { watch } from '../dist/watch.js';
import { readLocalStatsUpdatedAt, reapStaleStatsStaging, STATS_STAGING_STALE_MS, writeLocalStats } from '../dist/local-stats.js';
import { buildPipePaneCommand } from '../dist/attach.js';
import { tmuxRunInherited, tmuxSendKeys } from '../dist/tmux.js';
import { runWithSendStats } from '../dist/send.js';
import { Subscriber } from '../dist/subscriber.js';

const CLI = join(process.cwd(), 'dist', 'cli.js');
const FAST_TIMERS = join(process.cwd(), 'test', 'fixtures', 'fast-timers.mjs');

// No watcher spawned below asserts the deferred idle verdict the EOF flush
// window exists to deliver, so shrink it from the 3 s default so children
// exit at stdin EOF in milliseconds instead of waiting the window out
// (#822). Set at module load, before any child spawns.
// test/cli-watch-eof-flush.test.js keeps the real window.
process.env.PLUK_STATE_FLUSH_MS = '50';

const parseLines = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const patterns = parsePatternsContent("IDLE_PATTERN='^idle$'\nWORKING_PATTERNS='^working$'\nERROR_PATTERN='^error$'\nTRUST_DIALOG_PATTERN='^blocked$'\n", 'private-cli');

function withEnv(t, entries) {
  const previous = Object.fromEntries(Object.keys(entries).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pluk-local-observability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('log JSON escapes multiline messages and has the same schema for every level/prefix', t => {
  withEnv(t, { PLUK_LOG_FORMAT: 'json', NO_COLOR: undefined });
  const tty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  process.stderr.isTTY = true;
  t.after(() => {
    if (tty) Object.defineProperty(process.stderr, 'isTTY', tty);
    else delete process.stderr.isTTY;
  });
  const output = t.mock.method(console, 'error', () => {});
  for (const level of ['info', 'warn', 'error']) log(level, 'hello\n"world"\x1b', '[custom]');
  assert.deepEqual(output.mock.calls.map(call => {
    const { ts, ...rest } = JSON.parse(call.arguments[0]);
    assert.match(ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'JSON log lines carry a wall-clock ts (#606)');
    return rest;
  }),
    ['info', 'warn', 'error'].map(level => ({ level, message: 'hello\n"world"\x1b' })));
  assert.ok(output.mock.calls.every(call => !call.arguments[0].includes('\x1b')));
});

test('unknown log formats retain the existing human prefixes', t => {
  withEnv(t, { PLUK_LOG_FORMAT: 'unsupported', NO_COLOR: '1' });
  const output = t.mock.method(console, 'error', () => {});
  log('warn', 'careful');
  log('info', 'bare', '');
  log('info', 'verbose', '[pluk:sub]');
  assert.deepEqual(output.mock.calls.map(call => call.arguments[0]), ['Warning: careful', 'bare', '[pluk:sub] verbose']);
});

for (const args of [
  ['bogus-command'],
  ['send'],
  ['watch', 's', '--unexpected'],
  ['watch', 's', '--capture=0'],
  ['watch', 's', '--filter=bad'],
  ['watch', 's', '--include-raw=bad'],
  ['watch', 's', '--pane='],
  ['watch', 's', '--pane'],
]) {
  test(`CLI JSON diagnostics cover ${args.join(' ')}`, () => {
    const result = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', env: { ...process.env, PLUK_LOG_FORMAT: 'json' },
    });
    assert.notEqual(result.status, 0);
    const lines = parseLines(result.stderr);
    assert.ok(lines.length > 0);
    assert.equal(lines[0].level, 'error');
    assert.ok(lines.every(line => Object.keys(line).sort().join(',') === 'level,message,ts'));
    if (args[0] === 'bogus-command') assert.match(lines[0].message, /Unknown command: bogus-command/);
  });
}

test('CLI JSON warnings preserve stdout events and structured health summaries', t => {
  const dir = scratch(t);
  const result = spawnSync(process.execPath, [CLI, 'watch', 'secret-session', '--pane=%1', '--diagnostics', `--run-dir=${dir}`], {
    encoding: 'utf8', input: 'Error: visible event\n', env: { ...process.env, PLUK_LOG_FORMAT: 'json' }, timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(parseLines(result.stdout).some(event => event.type === 'error'));
  const diagnostics = parseLines(result.stderr);
  assert.ok(diagnostics.some(line => line.level === 'warn' && line.message === '--pane is ignored without --capture'));
  assert.ok(diagnostics.some(line => line.pluk_diagnostics === 1 && line.final === true));
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
  assert.equal(snapshot.linesSeen, 1);
  assert.equal(snapshot.patternMatches.ERROR_PATTERN, 1);
  assert.equal(snapshot.classifierMisses, 0);
  assert.ok(!JSON.stringify(snapshot).includes('secret-session'));
  // The session-attributed twin carries the same counters plus `session`, so
  // `subscribe --stall-after` can tell this watcher from a sibling (#575).
  const attributed = JSON.parse(readFileSync(join(dir, 'stats', 'watch-secret-session.json'), 'utf8'));
  assert.equal(attributed.session, 'secret-session');
  assert.equal(attributed.linesSeen, 1);
  assert.equal(attributed.patternMatches.ERROR_PATTERN, 1);
  assert.equal(attributed.classifierMisses, 0);
  assert.equal(statSync(join(dir, 'stats', 'watch-secret-session.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')).sort(), ['watch-secret-session.json', 'watch.json']);
});

// #643: the session-less classify pipe (`pluk watch` with no session
// positional, the `pluk-classify` bin) writes no log file, so it used to
// publish no snapshot at all — a degraded run (patterns-dir fallback,
// disabled detector, events lost to a closed output pipe) stayed invisible to
// a stdout-only consumer like rationguard while the pipe kept exiting 0. It
// now publishes the dedicated stats/classify.json, never the shared
// stats/watch.json, which is the freshness fallback for session'd watchers
// and would be masked by a session-less writer.
test('session-less watch publishes stats/classify.json and never the shared watch file', t => {
  const dir = scratch(t);
  const result = spawnSync(process.execPath, [CLI, 'watch', '--cli=claude', `--run-dir=${dir}`], {
    encoding: 'utf8', input: 'Error: visible event\nplain\n', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'classify.json'), 'utf8'));
  assert.equal(snapshot.pluk_stats, 1);
  assert.equal(snapshot.command, 'classify');
  assert.ok(Number.isInteger(snapshot.pid));
  assert.ok(Number.isFinite(Date.parse(snapshot.updated_at)));
  assert.equal(snapshot.linesSeen, 2);
  assert.equal(snapshot.patternMatches.ERROR_PATTERN, 1);
  assert.equal(snapshot.classifierMisses, 1);
  assert.equal(snapshot.patternsSource, 'bundled');
  assert.equal(snapshot.detectorsDisabled, 0);
  for (const key of ['classifyErrors', 'inputErrors', 'emitErrors', 'outputErrors', 'statsWriteFailures']) {
    assert.equal(snapshot[key], 0, key);
  }
  assert.ok(!('session' in snapshot), 'a session-less snapshot is not attributed');
  assert.ok(!('logRotations' in snapshot), 'no log file means no rotation counters');
  assert.equal(statSync(join(dir, 'stats', 'classify.json')).mode & 0o777, 0o600);
  // The shared watcher file must stay untouched: it is the freshness fallback
  // for session'd watchers, so only the classify file may exist here.
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')), ['classify.json']);
});

test('session-less watch records the pattern-set fallback in stats/classify.json', t => {
  const dir = scratch(t);
  const result = spawnSync(process.execPath, [CLI, 'watch', '--cli=claude', `--patterns-dir=${join(dir, 'no-such-dir')}`, `--run-dir=${dir}`], {
    encoding: 'utf8', input: '', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'classify.json'), 'utf8'));
  assert.equal(snapshot.patternsSource, 'bundled');
  assert.equal(snapshot.detectorsDisabled, 0);
  assert.equal(snapshot.statsWriteFailures, 0);
});

// #643: a classify pipe whose stats writes fail must surface the count through
// --diagnostics on stderr — the file can never appear, so stderr is the only
// witness (mirrors the subscribe path, #628).
test('a session-less classify pipe counts failed stats writes in --diagnostics', async t => {
  const dir = scratch(t);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const failing = spawn(process.execPath, [CLI, 'watch', '--cli=claude', `--run-dir=${blocked}`, '--diagnostics=1'], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  t.after(() => { if (failing.exitCode === null && failing.signalCode === null) failing.kill('SIGKILL'); });
  let stderr = '';
  failing.stderr.on('data', data => { stderr += data; });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      if (parseLines(stderr).some(line => line.pluk_diagnostics === 1 && line.statsWriteFailures >= 1)) return;
    } catch {
      // A partial line is still arriving; retry on the next chunk.
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`no watch --diagnostics line reported the failed stats writes: ${stderr}`);
});

test('Subscriber verbose diagnostics use JSON through the shared helper', async t => {
  withEnv(t, { PLUK_LOG_FORMAT: 'json' });
  const dir = scratch(t);
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 's.jsonl'), '');
  const output = t.mock.method(console, 'error', () => {});
  const sub = new Subscriber({ session: 's', runDir: dir, verbose: true });
  const started = sub.start();
  sub.stop();
  await started;
  assert.ok(output.mock.callCount() > 0);
  assert.ok(output.mock.calls.every(call => JSON.parse(call.arguments[0]).level === 'info'));
});

test('detector observations distinguish misses from repeated, suppressed and debounced state evidence', () => {
  const observations = [];
  let now = 100;
  const classifier = new Classifier({ session: 's', patterns, clock: () => now, onPattern: id => observations.push(id) });
  assert.equal(classifier.classify('working').type, 'state_change');
  assert.equal(classifier.classify('working'), null);
  assert.equal(classifier.classify('idle'), null, 'idle is suppressed by fresh working evidence');
  now++;
  assert.equal(classifier.classify('working'), null, 'still working');
  assert.equal(classifier.classify('unmatched'), null);
  assert.equal(classifier.classify(''), null);
  assert.equal(classifier.classify('error').type, 'error');
  assert.deepEqual(observations, ['WORKING_PATTERNS', 'WORKING_PATTERNS', 'IDLE_PATTERN', 'WORKING_PATTERNS', null, 'ERROR_PATTERN']);
  observations.length = 0;
  const debounced = new Classifier({ session: 's', patterns, clock: () => now, onPattern: id => observations.push(id) });
  debounced.classify('idle');
  now++;
  assert.equal(debounced.classify('working'), null, 'a new state inside the debounce window is deferred');
  assert.deepEqual(observations, ['IDLE_PATTERN', 'WORKING_PATTERNS']);
});

test('capture detector observations count state/modal evidence without treating a null verdict as a miss', () => {
  const observations = [];
  const classifier = new Classifier({ session: 's', patterns, clock: () => 100, onPattern: id => observations.push(id) });
  classifier.classifyFrame(['working', '', 'plain']);
  assert.equal(classifier.classifyFrame('working'), null, 'same state');
  assert.equal(classifier.classifyFrame('blocked\nidle'), null, 'blocked modal outranks idle');
  assert.deepEqual(observations, ['WORKING_PATTERNS', null, 'WORKING_PATTERNS', 'TRUST_DIALOG_PATTERN', 'IDLE_PATTERN']);
});

test('watch classification counters have only fixed ids and return deep snapshots before event filtering', async t => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'private-cli.patterns'), "IDLE_PATTERN='^idle$'\nERROR_PATTERN='^error$'\n");
  const input = new PassThrough();
  const handle = watch({ session: 'private-session', cli: 'private-cli', patternsDir: dir, input, filter: ['rate_limit'], onEvent: () => {} });
  t.after(() => handle.stop());
  input.write('idle\nidle\nerror\nplain\n\n');
  await new Promise(resolve => setImmediate(resolve));
  const snapshot = handle.classificationStats();
  assert.deepEqual(Object.keys(snapshot.patternMatches).sort(), Object.keys(PATTERN_KEYS).sort());
  assert.equal(snapshot.patternMatches.IDLE_PATTERN, 2);
  assert.equal(snapshot.patternMatches.ERROR_PATTERN, 1);
  assert.equal(snapshot.classifierMisses, 1);
  assert.equal(handle.stats().eventsEmitted, 0);
  snapshot.patternMatches.IDLE_PATTERN = 999;
  snapshot.classifierMisses = 999;
  assert.equal(handle.classificationStats().patternMatches.IDLE_PATTERN, 2);
  assert.equal(handle.classificationStats().classifierMisses, 1);
  assert.ok(!JSON.stringify(snapshot).includes('private-'));
});

test('local snapshots atomically replace destination symlinks and use private fixed filenames', t => {
  const dir = scratch(t);
  writeLocalStats('watch', { classifierMisses: 1 }, dir);
  const file = join(dir, 'stats', 'watch.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, 'stats')).mode & 0o777, 0o700);
  const victim = join(dir, 'victim');
  writeFileSync(victim, 'untouched');
  rmSync(file);
  symlinkSync(victim, file);
  writeLocalStats('watch', { classifierMisses: 2 }, dir);
  assert.equal(readFileSync(victim, 'utf8'), 'untouched');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(snapshot.pluk_stats, 1);
  assert.equal(snapshot.command, 'watch');
  assert.equal(snapshot.pid, process.pid);
  assert.equal(snapshot.classifierMisses, 2);
  assert.ok(Number.isFinite(Date.parse(snapshot.updated_at)));
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')), ['watch.json']);
});

// #575: an attributed watcher publishes a per-session twin of the shared
// snapshot so `subscribe --stall-after` checks its own publisher, not whichever
// sibling last replaced the shared file.
test('session-attributed snapshots publish a per-session twin and keep the shared file unattributed', t => {
  const dir = scratch(t);
  writeLocalStats('watch', { classifierMisses: 1 }, dir, 's');
  const shared = JSON.parse(readFileSync(join(dir, 'stats', 'watch.json'), 'utf8'));
  const own = JSON.parse(readFileSync(join(dir, 'stats', 'watch-s.json'), 'utf8'));
  assert.equal(shared.pluk_stats, 1);
  assert.equal(shared.session, undefined);
  assert.equal(own.session, 's');
  assert.equal(own.command, 'watch');
  assert.equal(own.pid, process.pid);
  assert.equal(own.classifierMisses, 1);
  assert.ok(Number.isFinite(Date.parse(own.updated_at)));
  assert.equal(statSync(join(dir, 'stats', 'watch-s.json')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')).sort(), ['watch-s.json', 'watch.json']);
  // The per-session destination is atomically replaced like the shared one.
  const victim = join(dir, 'victim');
  writeFileSync(victim, 'untouched');
  rmSync(join(dir, 'stats', 'watch-s.json'));
  symlinkSync(victim, join(dir, 'stats', 'watch-s.json'));
  writeLocalStats('watch', { classifierMisses: 2 }, dir, 's');
  assert.equal(readFileSync(victim, 'utf8'), 'untouched');
  assert.equal(JSON.parse(readFileSync(join(dir, 'stats', 'watch-s.json'), 'utf8')).classifierMisses, 2);
});

test('an unsafe session name is rejected before any snapshot is written', t => {
  const dir = scratch(t);
  assert.throws(() => writeLocalStats('watch', { linesSeen: 1 }, dir, 'bad/session'), /Unsafe session name/);
  assert.ok(!existsSync(join(dir, 'stats')));
});

// #630: attach's capture confirmation reads the session's own snapshot, so the
// read must resolve the per-session path and reject unsafe names like the write.
test('readLocalStatsUpdatedAt reads the per-session snapshot and null on missing or unsafe input', t => {
  const dir = scratch(t);
  writeLocalStats('watch', { linesSeen: 1 }, dir, 's');
  const own = readLocalStatsUpdatedAt('watch', dir, 's');
  assert.ok(Number.isFinite(own));
  assert.ok(Math.abs(own - Date.now()) < 60_000);
  // A different session (or the shared file) is not this session's evidence.
  assert.equal(readLocalStatsUpdatedAt('watch', dir, 'other'), null);
  assert.equal(readLocalStatsUpdatedAt('watch', dir, 'bad/session'), null);
  // Without a session the shared file keeps its meaning for existing callers.
  assert.ok(Number.isFinite(readLocalStatsUpdatedAt('watch', dir)));
  assert.equal(readLocalStatsUpdatedAt('watch', join(dir, 'missing')), null);
});

// #638: supervision tooling must be able to read a subscriber's per-session
// snapshot the same way, so 'subscribe' is a readable command like 'watch'.
test('readLocalStatsUpdatedAt reads the per-session subscribe snapshot', t => {
  const dir = scratch(t);
  writeLocalStats('subscribe', { linesRead: 1 }, dir, 's');
  assert.ok(Number.isFinite(readLocalStatsUpdatedAt('subscribe', dir, 's')));
  // A different session (or the shared file) is not this session's evidence.
  assert.equal(readLocalStatsUpdatedAt('subscribe', dir, 'other'), null);
  assert.ok(Number.isFinite(readLocalStatsUpdatedAt('subscribe', dir)));
});

// #793: the session-less classify pipe's freshness objective must be
// machine-checkable through the same internal reader attach (verifyCapture)
// and `pluk sessions` use for the other commands — the pipe has no session,
// so only its shared stats/classify.json exists to read.
test('readLocalStatsUpdatedAt reads the classify snapshot', t => {
  const dir = scratch(t);
  writeLocalStats('classify', { linesSeen: 1 }, dir);
  const at = readLocalStatsUpdatedAt('classify', dir);
  assert.ok(Number.isFinite(at));
  assert.ok(Math.abs(at - Date.now()) < 60_000);
  // A classify pipe never writes a per-session twin; asking for one (or a
  // missing run dir) is no reading, not zero freshness.
  assert.equal(readLocalStatsUpdatedAt('classify', dir, 's'), null);
  assert.equal(readLocalStatsUpdatedAt('classify', join(dir, 'missing')), null);
});

test('snapshot failures are silent, preserve existing data and clean staging files', t => {
  const dir = scratch(t);
  mkdirSync(join(dir, 'stats'));
  mkdirSync(join(dir, 'stats', 'watch.json')); // rename fails, without relying on root permissions
  assert.doesNotThrow(() => writeLocalStats('watch', { linesSeen: 1 }, dir));
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')), ['watch.json']);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'original');
  assert.doesNotThrow(() => writeLocalStats('send', { tmuxSendFailures: 1 }, blocked));
  assert.equal(readFileSync(blocked, 'utf8'), 'original');
  const unsafe = join(dir, 'unsafe');
  symlinkSync(dir, unsafe);
  writeLocalStats('send', { tmuxSendFailures: 1 }, unsafe);
  assert.ok(!readdirSync(join(dir, 'stats')).includes('send.json'));
});

for (const status of [0, 1]) {
  test(`tmux send ${status ? 'failure' : 'success'} publishes a process snapshot without session/text labels`, t => {
    const dir = scratch(t);
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh\nexit ${status}\n`, { mode: 0o755 });
    const result = spawnSync(process.execPath, [CLI, 'send', 'private-target', '--text=private-message', '--enter'], {
      encoding: 'utf8', env: { ...process.env, PATH: dir, PLUK_RUN_DIR: dir, PLUK_LOG_FORMAT: 'json' },
    });
    assert.equal(result.status, status, result.stderr);
    const text = readFileSync(join(dir, 'stats', 'send.json'), 'utf8');
    const snapshot = JSON.parse(text);
    assert.equal(snapshot.tmuxSendFailures, status);
    assert.ok(!text.includes('private-target'));
    assert.ok(!text.includes('private-message'));
    assert.ok(!text.includes(dir));
    assert.deepEqual(readdirSync(join(dir, 'stats')), ['send.json']);
  });
}

test('pluk send --run-dir publishes the snapshot in the flagged run dir, overriding PLUK_RUN_DIR (#616)', t => {
  const envDir = scratch(t);
  const flagDir = scratch(t);
  writeFileSync(join(envDir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const result = spawnSync(process.execPath, [CLI, 'send', 'private-target', '--text=hi', `--run-dir=${flagDir}`], {
    encoding: 'utf8', env: { ...process.env, PATH: envDir, PLUK_RUN_DIR: envDir },
  });
  assert.equal(result.status, 0, result.stderr);
  const snapshot = JSON.parse(readFileSync(join(flagDir, 'stats', 'send.json'), 'utf8'));
  assert.equal(snapshot.tmuxSendFailures, 0);
  assert.ok(!existsSync(join(envDir, 'stats', 'send.json')), 'the PLUK_RUN_DIR tree must not receive the snapshot when --run-dir is given');
});

test('active watchers publish initial, periodic and final snapshots without a diagnostics flag', async t => {
  const dir = scratch(t);
  const child = spawn(process.execPath, ['--import', FAST_TIMERS, CLI, 'watch', 's', `--run-dir=${dir}`], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PLUK_TEST_TIMER_CLAMP_MS: '20' },
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const file = join(dir, 'stats', 'watch.json');
  async function waitFor(predicate) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try { if (predicate()) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('watch snapshot was not published');
  }
  await waitFor(() => JSON.parse(readFileSync(file, 'utf8')).linesSeen === 0);
  child.stdin.write('Error: counted before EOF\nplain\n');
  await waitFor(() => JSON.parse(readFileSync(file, 'utf8')).linesSeen === 2);
  const exit = new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGINT');
  assert.deepEqual(await exit, { code: 0, signal: null });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).classifierMisses, 1);
  assert.equal(stderr, '');
  assert.equal(parseLines(stdout)[0].type, 'error');
});

test('attach forwards the JSON log preference into the watcher shell command', () => {
  const command = buildPipePaneCommand({ runDir: '/private/run', plukBin: 'pluk', session: 's', cli: 'claude',
    includeRaw: false, logFile: '/private/run/logs/s.jsonl', env: { PLUK_LOG_FORMAT: 'json' } });
  assert.match(command, /PLUK_LOG_FORMAT='json'/);
});

test('shared tmux seam counts inherited send failures and preserves errors even if snapshots cannot be written', t => {
  const dir = scratch(t);
  withEnv(t, { PATH: dir, PLUK_RUN_DIR: dir });
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.throws(() => runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], tmuxRunInherited, dir));
  assert.equal(JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8')).tmuxSendFailures, 1);
  assert.throws(() => runWithSendStats(['other-command'], tmuxRunInherited, dir));
  assert.equal(JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8')).tmuxSendFailures, 1);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  process.env.PLUK_RUN_DIR = blocked;
  assert.throws(() => runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], tmuxSendKeys), /Command failed/);
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.doesNotThrow(() => runWithSendStats(['other-command'], tmuxRunInherited, dir));
});

test('watch events survive an unusable snapshot directory', t => {
  const dir = scratch(t);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const result = spawnSync(process.execPath, [CLI, 'watch', 's', `--run-dir=${blocked}`], {
    encoding: 'utf8', input: 'Error: still works\n', timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(parseLines(result.stdout)[0].type, 'error');
  // #640: a refused run dir is no longer silent — the snapshot can never
  // appear while the guard trips, so one startup warning names the guard's
  // reason and the runbook instead of leaving the watcher to read as dead.
  assert.match(result.stderr, /Warning: Refusing to use non-directory path/);
  assert.match(result.stderr, /run-dir-refused\.md/);
});

test('the tmux seam is a pure wrapper: it never writes send stats itself', t => {
  const dir = scratch(t);
  withEnv(t, { PATH: dir, PLUK_RUN_DIR: dir });
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.throws(() => tmuxSendKeys(['send-keys', '-t', '=s:', 'Enter']));
  assert.throws(() => tmuxRunInherited(['send-keys', '-t', '=s:', 'Enter']));
  assert.ok(!existsSync(join(dir, 'stats', 'send.json')));
});

test('writeLocalStats reports whether the snapshot was written', t => {
  const dir = scratch(t);
  assert.equal(writeLocalStats('watch', { linesSeen: 1 }, dir), true);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  assert.equal(writeLocalStats('watch', { linesSeen: 1 }, blocked), false);
});

// #628: the subscribe snapshot must not freeze silently. Mirror the watch
// tests: a healthy subscriber publishes statsWriteFailures = 0, and a subscriber
// whose stats writes fail surfaces the count through --diagnostics on stderr
// (the file itself can never appear, so stderr is the only witness).
// #638: the session also attributes a per-session twin, so a live sibling
// subscriber sharing the run dir cannot mask this one's death.
test('a subscriber snapshot carries statsWriteFailures and counts failed writes', async t => {
  const dir = scratch(t);
  const child = spawn(process.execPath, [CLI, 'subscribe', 's', `--run-dir=${dir}`], { stdio: 'ignore' });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const file = join(dir, 'stats', 'subscribe.json');
  const attributedFile = join(dir, 'stats', 'subscribe-s.json');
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
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  assert.ok(snapshot, 'pluk subscribe did not write stats/subscribe.json');
  assert.ok(attributed, 'pluk subscribe did not write stats/subscribe-s.json');
  assert.equal(snapshot.statsWriteFailures, 0);
  assert.equal(attributed.session, 's');
  assert.equal(attributed.command, 'subscribe');
  assert.equal(attributed.pid, child.pid);
  assert.equal(attributed.statsWriteFailures, 0);
  assert.deepEqual(readdirSync(join(dir, 'stats')).filter(name => !name.startsWith('.snapshot-')).sort(), ['subscribe-s.json', 'subscribe.json']);

  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const failing = spawn(process.execPath, [CLI, 'subscribe', 's', `--run-dir=${blocked}`, '--diagnostics=1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => { if (failing.exitCode === null && failing.signalCode === null) failing.kill('SIGKILL'); });
  let stderr = '';
  failing.stderr.on('data', data => { stderr += data; });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try {
      if (parseLines(stderr).some(line => line.pluk_diagnostics === 1 && line.statsWriteFailures >= 1)) return;
    } catch {
      // A partial line is still arriving; retry on the next chunk.
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`no subscribe --diagnostics line reported the failed stats writes: ${stderr}`);
});

// #628: a send whose snapshot write fails must leave a trace anyway — the
// warning on stderr for a supervisor capturing it, and the count carried by
// the next successful write in the same process.
test('a failed send snapshot write warns on stderr and the next write carries the count', t => {
  const dir = scratch(t);
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const output = t.mock.method(console, 'error', () => {});
  // statsWriteFailures is process-wide, so earlier tests that blocked a write
  // already moved it; assert the delta, not an absolute count.
  runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], () => {}, dir);
  const before = JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8')).statsWriteFailures;
  runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], () => {}, blocked);
  assert.ok(output.mock.calls.some(call => String(call.arguments[0]).includes('stats/send.json')),
    'no stderr warning for the failed snapshot write');
  runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], () => {}, dir);
  const snapshot = JSON.parse(readFileSync(join(dir, 'stats', 'send.json'), 'utf8'));
  assert.equal(snapshot.statsWriteFailures, before + 1);
});

test('pluk send still succeeds and warns on stderr when the snapshot cannot be written', t => {
  const dir = scratch(t);
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'not a directory');
  const result = spawnSync(process.execPath, [CLI, 'send', 's', '--text=hi'], {
    encoding: 'utf8', env: { ...process.env, PATH: dir, PLUK_RUN_DIR: blocked, PLUK_LOG_FORMAT: 'json' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(parseLines(result.stderr).some(line => line.level === 'warn' && line.message.includes('stats/send.json')));
});

// #872: a publisher killed mid-write (SIGKILL, OOM, power loss) never runs
// writeLocalStats' finally, so its stats/.snapshot-* staging directory used
// to stay forever. The next publish reaps any staging directory past the
// stale bound, the way acquireStatsLock steals a dead holder's lock.
function leaveStaging(statsDir, name, ageMs) {
  const path = join(statsDir, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'snapshot.json'), '{"pluk_stats":1}\n');
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(path, at, at);
  return path;
}

test('a publish reaps a killed publisher\'s stale staging directory and keeps a fresh one (#872)', t => {
  const dir = scratch(t);
  const stats = join(dir, 'stats');
  mkdirSync(stats);
  leaveStaging(stats, '.snapshot-killed', STATS_STAGING_STALE_MS + 60_000);
  leaveStaging(stats, '.snapshot-inflight', 0);
  assert.equal(writeLocalStats('watch', { linesSeen: 1 }, dir, 's'), true);
  assert.deepEqual(readdirSync(stats).sort(), ['.snapshot-inflight', 'watch-s.json', 'watch.json']);
});

test('reapStaleStatsStaging removes only stale real staging directories, never files, symlinks or foreign names (#872)', t => {
  const dir = scratch(t);
  const stats = join(dir, 'stats');
  mkdirSync(stats);
  const outside = leaveStaging(dir, 'outside', 120_000);
  leaveStaging(stats, '.snapshot-old', 120_000);
  leaveStaging(stats, '.snapshot-new', 0);
  leaveStaging(stats, '.watch-lock', 120_000);
  writeFileSync(join(stats, '.snapshot-file'), 'x');
  utimesSync(join(stats, '.snapshot-file'), 0, 0);
  symlinkSync(outside, join(stats, '.snapshot-link'));
  assert.deepEqual(reapStaleStatsStaging(stats, 60_000), ['.snapshot-old']);
  assert.deepEqual(readdirSync(stats).sort(), ['.snapshot-file', '.snapshot-link', '.snapshot-new', '.watch-lock']);
  assert.ok(existsSync(join(outside, 'snapshot.json')));
});

test('reapStaleStatsStaging is best effort: an unlistable dir or unremovable entry is ignored (#872)', t => {
  const dir = scratch(t);
  assert.deepEqual(reapStaleStatsStaging(join(dir, 'missing')), []);
  if (process.getuid?.() === 0) return; // root removes through any mode bits
  const stats = join(dir, 'stats');
  mkdirSync(stats);
  const stale = leaveStaging(stats, '.snapshot-stuck', 120_000);
  mkdirSync(join(stale, 'sub'));
  writeFileSync(join(stale, 'sub', 'f'), 'x');
  chmodSync(join(stale, 'sub'), 0o500);
  try {
    assert.deepEqual(reapStaleStatsStaging(stats, 60_000), []);
    assert.equal(writeLocalStats('watch', { linesSeen: 1 }, dir), true);
  } finally {
    chmodSync(join(stale, 'sub'), 0o700); // let scratch cleanup remove it
  }
});
