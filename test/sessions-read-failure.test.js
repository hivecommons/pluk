// Pins the `pluk sessions` failure reporting added for #588 and #654: the
// status view the runbooks rely on must distinguish "nothing monitored"
// (exit 0, the empty-fleet message) from "cannot read the run dir" (stderr
// warning naming the resolved logs dir, exit 1), list a zero-event session
// as present with state `no events`, and say so when a tmux listing failure
// makes every row read as not tmux-alive — on stderr unconditionally, and in
// the `--json` payload as a `tmuxError` key so "all sessions dead" is never
// indistinguishable from "tmux unreachable".
//
// Same harness style as test/cli-presentation-branches.test.js: spawn
// dist/cli.js with a stub tmux on PATH. ENOTDIR stands in for the EACCES a
// foreign-owned run dir raises, so the tests hold whether or not they run as
// root.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

let scratch;
let stubBin;

before(() => {
  scratch = mkdtempSync(join(tmpdir(), 'pluk-sessions-read-'));
  stubBin = join(scratch, 'bin');
  mkdirSync(stubBin, { recursive: true });
});

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

function installStubTmux(failsListSessions) {
  const script = failsListSessions
    ? '#!/bin/sh\n[ "$1" = "list-sessions" ] && exit 1\nexit 0\n'
    : '#!/bin/sh\n[ "$1" = "list-sessions" ] && printf "sess\\n"\nexit 0\n';
  writeFileSync(join(stubBin, 'tmux'), script);
  chmodSync(join(stubBin, 'tmux'), 0o755);
}

function runCli(args, { env = {} } = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.PLUK_RUN_DIR;
  const res = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf-8',
    timeout: 15000,
    env: { ...baseEnv, PATH: `${stubBin}:${process.env.PATH}`, TERM_PROGRAM: '', ...env },
  });
  return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
}

function makeRunDir() {
  const dir = mkdtempSync(join(scratch, 'run-'));
  mkdirSync(join(dir, 'logs'), { recursive: true });
  return dir;
}

function unreadableRunDir() {
  const dir = mkdtempSync(join(scratch, 'run-'));
  // A regular file where logs/ is expected: readdirSync fails without ENOENT.
  writeFileSync(join(dir, 'logs'), 'not a directory');
  return dir;
}

function eventLine({ ts, type = 'raw_output', data = {} }) {
  return JSON.stringify({
    v: 1, ts, seq: 0, pid: 1, session: 's', pane: 'p', source: 't', type, data,
  });
}

// --- unreadable run dir: warn and exit 1, never the empty-fleet message ------

test('sessions exits 1 with a stderr warning when the logs dir cannot be read', () => {
  installStubTmux(true);
  const dir = unreadableRunDir();
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 1);
  assert.doesNotMatch(stdout, /No active pluk sessions found\./, `misleading empty fleet: ${stdout}`);
  assert.match(stderr, /cannot read logs dir/);
  assert.ok(stderr.includes(join(dir, 'logs')), `warning names the resolved logs dir: ${stderr}`);
});

test('sessions --json still prints an empty session list but exits 1 when the logs dir cannot be read', () => {
  installStubTmux(true);
  const dir = unreadableRunDir();
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 1);
  assert.deepEqual(JSON.parse(stdout), { sessions: [] });
  assert.match(stderr, /cannot read logs dir/);
});

test('sessions still exits 0 with the empty-fleet message when the run dir is merely empty', () => {
  installStubTmux(true);
  const xdg = mkdtempSync(join(scratch, 'xdg-'));
  const { code, stdout, stderr } = runCli(['sessions'], { env: { XDG_RUNTIME_DIR: xdg } });
  assert.equal(code, 0);
  assert.match(stdout, /No active pluk sessions found\./);
  assert.equal(stderr, '');
});

// --- zero-event sessions are listed, not omitted ------------------------------

test('sessions lists a zero-event log as a row with state "no events"', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'), '');
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  const row = stdout.split('\n').find(r => r.startsWith('agent'));
  assert.ok(row, `expected an agent row, got: ${stdout}`);
  assert.match(row, /no events/);
  assert.match(row, /unknown/);
});

test('sessions --json includes a zero-event session with state "no events"', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'), '');
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].session, 'agent');
  assert.equal(parsed.sessions[0].state, 'no events');
  assert.equal(parsed.sessions[0].eventCount, 0);
});

// --- tmux listing failure is reported, not read as "no sessions alive" --------

test('sessions warns on stderr when tmux listing fails while sessions exist', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }) + '\n');
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  assert.ok(stdout.includes('agent'), `expected the session row, got: ${stdout}`);
  assert.match(stderr, /tmux list-sessions failed/);
});

test('sessions warns about tmux even when there is nothing to list', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  assert.match(stdout, /No active pluk sessions found\./);
  assert.match(stderr, /tmux list-sessions failed/);
});

test('sessions --json carries tmuxError when tmux listing fails while sessions exist', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }) + '\n');
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.sessions.length, 1);
  assert.equal(parsed.sessions[0].tmuxAlive, false);
  assert.equal(parsed.sessions[0].monitoring, 'dead');
  assert.equal(typeof parsed.tmuxError, 'string');
  assert.ok(parsed.tmuxError.length > 0, `tmuxError carries the failure message: ${stdout}`);
  assert.match(stderr, /tmux list-sessions failed/);
});

test('sessions --json carries tmuxError over an empty fleet, not just dead rows', () => {
  installStubTmux(true);
  const dir = makeRunDir();
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.deepEqual(parsed.sessions, []);
  assert.equal(typeof parsed.tmuxError, 'string');
  assert.ok(parsed.tmuxError.length > 0, `tmuxError carries the failure message: ${stdout}`);
});

test('sessions --json omits tmuxError when tmux listing succeeds', () => {
  installStubTmux(false);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }) + '\n');
  const { code, stdout } = runCli(['sessions', `--run-dir=${dir}`, '--json']);
  assert.equal(code, 0);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.sessions.length, 1);
  assert.ok(!('tmuxError' in parsed), `tmuxError must be absent when healthy: ${stdout}`);
});

test('sessions prints no tmux warning when tmux listing succeeds', () => {
  installStubTmux(false);
  const dir = makeRunDir();
  writeFileSync(join(dir, 'logs', 'agent.jsonl'),
    eventLine({ ts: '2026-01-01T00:00:00.000Z', data: { cli: 'claude' } }) + '\n');
  const { code, stdout, stderr } = runCli(['sessions', `--run-dir=${dir}`]);
  assert.equal(code, 0);
  assert.ok(stdout.includes('agent'), `expected the session row, got: ${stdout}`);
  assert.equal(stderr, '');
});
