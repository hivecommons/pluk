// The timeout knobs every bounded wait in pluk reads: their production
// defaults are contractual (a wedged tmux server or control-socket host must
// fail within seconds, not hang), so this file pins each default and the
// override parsing without waiting any of them out. The behavioural tests
// (clean, retention, attach-*, control-*, watch-capture-hung-tmux) exercise
// the overrides end-to-end with much shorter values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmuxQueryTimeoutMs } from '../dist/tmux.js';
import { controlTimeoutMs } from '../dist/control.js';
import { controlCallTimeoutMs } from '../dist/control-protocol.js';
import { verifyTimeoutMs } from '../dist/attach.js';

const RESOLVERS = [
  ['PLUK_TMUX_QUERY_TIMEOUT_MS', tmuxQueryTimeoutMs, 5000],
  ['PLUK_CONTROL_TIMEOUT_MS', controlTimeoutMs, 5000],
  ['PLUK_CONTROL_CALL_TIMEOUT_MS', controlCallTimeoutMs, 4000],
  ['PLUK_VERIFY_TIMEOUT_MS', verifyTimeoutMs, 3000],
];

// The resolvers read the environment per call, so each case can set and
// restore the variable around the call itself.
function withEnv(name, value, fn) {
  const saved = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
}

test('every timeout knob resolves to its production default when unset', () => {
  for (const [name, resolve, expected] of RESOLVERS) {
    assert.equal(withEnv(name, undefined, resolve), expected, name);
  }
});

test('every timeout knob takes a positive integer override in milliseconds', () => {
  for (const [name, resolve] of RESOLVERS) {
    assert.equal(withEnv(name, '250', resolve), 250, name);
  }
});

test('an empty or invalid timeout override falls back to the default instead of removing the bound', () => {
  for (const [name, resolve, expected] of RESOLVERS) {
    for (const value of ['', ' ', 'soon', '0', '-5', '2.5']) {
      assert.equal(withEnv(name, value, resolve), expected, `${name}=${JSON.stringify(value)}`);
    }
  }
});
