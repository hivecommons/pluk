import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const SRC = new URL('../src/', import.meta.url);

// Only PLUK_* and NO_COLOR are user-facing knobs (TERM_PROGRAM and
// XDG_RUNTIME_DIR are implementation details). Match quoted names as well as
// `process.env.X`: run-dir.ts reads PLUK_LOG_* through envPositiveInt(name) and
// attach.ts reads PLUK_RATIONGUARD_BIN through an injected `env` parameter.
const read = new Set();
for (const file of readdirSync(SRC).filter(f => f.endsWith('.ts'))) {
  const text = readFileSync(new URL(file, SRC), 'utf8');
  for (const [, a, b] of text.matchAll(/process\.env\.(\w+)|['"](PLUK_[A-Z0-9_]+|NO_COLOR)['"]/g)) {
    const name = a ?? b;
    if (/^(PLUK_|NO_COLOR$)/.test(name)) read.add(name);
  }
}

const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const section = readme.split('### Environment Variables')[1].split(/^#{1,3} |^<\/details>/m)[0];
const documented = new Set([...section.matchAll(/^\| `(\w+)`/gm)].map(([, name]) => name));

test('every PLUK_*/NO_COLOR read in src/ is documented in the README', () => {
  assert.deepEqual([...read].sort(), [...documented].sort());
});

// Watcher forwarding contract. tmux runs the pipe-pane command in a shell
// spawned by the tmux server, which does not inherit the attaching client's
// environment, so a knob the watcher honors must be listed in
// FORWARDED_WATCH_ENV (src/attach.ts) or deliberately excluded here.
const attachSrc = readFileSync(new URL('attach.ts', SRC), 'utf8');
const forwardedBlock = attachSrc.match(/const FORWARDED_WATCH_ENV = \[([^\]]*)\]/);
const forwarded = new Set([...(forwardedBlock?.[1] ?? '').matchAll(/'(\w+)'/g)].map(([, name]) => name));

const NOT_FORWARDED = {
  PLUK_RUN_DIR: 'forwarded separately as the run directory prefix of the pipe-pane command',
  PLUK_STATE_FLUSH_MS: 'test knob that can drop a deferred verdict',
  PLUK_CONTROL_TIMEOUT_MS: 'batch helper timeout; watch never spawns that helper',
  PLUK_SESSION_BACKEND: 'read by the attaching client, not the watcher',
  PLUK_RATIONGUARD_BIN: 'read by the attaching client, not the watcher',
  PLUK_CRUX_SESSION_BIN: 'read by the attaching client, not the watcher',
  PLUK_VERIFY_TIMEOUT_MS: 'read by the verify command, not the watcher',
  PLUK_LOG_RETENTION_DAYS: 'read only by pluk clean, not the watcher',
  NO_COLOR: 'terminal output preference of the client',
};

test('FORWARDED_WATCH_ENV is found in src/attach.ts', () => {
  assert.ok(forwarded.size > 0);
});

test('every PLUK_* read in src/ is forwarded to the watcher or explicitly excluded', () => {
  const undecided = [...read].filter(name => !forwarded.has(name) && !(name in NOT_FORWARDED));
  assert.deepEqual(undecided, [], `decide forwarding (FORWARDED_WATCH_ENV in src/attach.ts) or add an exclusion with a reason: ${undecided.join(', ')}`);
});

test('forwarded and excluded watcher knobs do not overlap or go stale', () => {
  for (const name of forwarded) assert.ok(!(name in NOT_FORWARDED), `${name} is both forwarded and excluded`);
  for (const name of Object.keys(NOT_FORWARDED)) assert.ok(read.has(name), `${name} is excluded but no longer read in src/`);
});
