// Pins the production defaults of the external-call bounds (the timeouts, and
// the byte cap on one control reply) and the PLUK_* overrides the wedged-path
// tests use to avoid waiting or pushing them out (#823, #894). The readers are
// called per invocation (not read at import), so one process can check the
// unset default, a valid override and an invalid one; keeping the defaults
// here is what lets those tests shrink the bounds without losing sight of the
// production values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmuxQueryTimeoutMs } from '../dist/tmux.js';
import { controlTimeoutMs } from '../dist/control.js';
import { callTimeoutMs, replyMaxBytes } from '../dist/control-protocol.js';
import { verifyTimeoutMs } from '../dist/attach.js';

const BOUNDS = [
  ['PLUK_TMUX_QUERY_TIMEOUT_MS', tmuxQueryTimeoutMs, 5000],
  ['PLUK_CONTROL_CALL_TIMEOUT_MS', callTimeoutMs, 4000],
  ['PLUK_VERIFY_TIMEOUT_MS', verifyTimeoutMs, 3000],
];

for (const [name, read, fallback] of BOUNDS) {
  test(`${name} keeps the ${fallback} ms default and reads a positive-integer override`, () => {
    const saved = process.env[name];
    try {
      delete process.env[name];
      assert.equal(read(), fallback, 'unset keeps the production default');
      process.env[name] = '250';
      assert.equal(read(), 250, 'a positive integer overrides the default');
      for (const invalid of ['', '0', '-5', '2.5', 'not-a-number']) {
        process.env[name] = invalid;
        assert.equal(read(), fallback, `${JSON.stringify(invalid)} falls back to the default`);
      }
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  });
}

// PLUK_CONTROL_MAX_REPLY_BYTES caps what one control reply may occupy (#894):
// the idle timeout cannot stop a host that keeps streaming, so the byte bound
// is what bounds the caller's memory. Its own test because it is bytes, not
// milliseconds, though the override rules are the same.
test('PLUK_CONTROL_MAX_REPLY_BYTES keeps the 4 MiB default and reads a positive-integer override', () => {
  const saved = process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
  try {
    delete process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
    assert.equal(replyMaxBytes(), 4 * 1024 * 1024, 'unset keeps the production default');
    process.env.PLUK_CONTROL_MAX_REPLY_BYTES = '2048';
    assert.equal(replyMaxBytes(), 2048, 'a positive integer overrides the default');
    for (const invalid of ['', '0', '-5', '2.5', 'not-a-number']) {
      process.env.PLUK_CONTROL_MAX_REPLY_BYTES = invalid;
      assert.equal(replyMaxBytes(), 4 * 1024 * 1024, `${JSON.stringify(invalid)} falls back to the default`);
    }
  } finally {
    if (saved === undefined) delete process.env.PLUK_CONTROL_MAX_REPLY_BYTES;
    else process.env.PLUK_CONTROL_MAX_REPLY_BYTES = saved;
  }
});

// PLUK_CONTROL_TIMEOUT_MS has its own test because control.ts enforces it
// above PLUK_CONTROL_CALL_TIMEOUT_MS (call + the 1000 ms production margin):
// the backstop must never fire before the per-request idle bound it guards,
// or the parent would kill the client child before it can report a host's own
// failure. A raised bound warns once; the warn itself is not asserted here.
test('PLUK_CONTROL_TIMEOUT_MS keeps the 5000 ms default and is enforced above the call bound', () => {
  const savedControl = process.env.PLUK_CONTROL_TIMEOUT_MS;
  const savedCall = process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
  try {
    delete process.env.PLUK_CONTROL_TIMEOUT_MS;
    delete process.env.PLUK_CONTROL_CALL_TIMEOUT_MS;
    assert.equal(controlTimeoutMs(), 5000, 'unset keeps the production default');
    process.env.PLUK_CONTROL_TIMEOUT_MS = '6000';
    assert.equal(controlTimeoutMs(), 6000, 'an override above the call bound is honoured');
    for (const invalid of ['', '0', '-5', '2.5', 'not-a-number']) {
      process.env.PLUK_CONTROL_TIMEOUT_MS = invalid;
      assert.equal(controlTimeoutMs(), 5000, `${JSON.stringify(invalid)} falls back to the default`);
    }
    process.env.PLUK_CONTROL_TIMEOUT_MS = '250';
    assert.equal(controlTimeoutMs(), 5000, 'an override below the call bound is raised to call + margin');
    process.env.PLUK_CONTROL_CALL_TIMEOUT_MS = '250';
    assert.equal(controlTimeoutMs(), 1250, 'a shrunk pair keeps the margin above the shrunk call bound');
  } finally {
    for (const [name, saved] of [['PLUK_CONTROL_TIMEOUT_MS', savedControl], ['PLUK_CONTROL_CALL_TIMEOUT_MS', savedCall]]) {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  }
});
