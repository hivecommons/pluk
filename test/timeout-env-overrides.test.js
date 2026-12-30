// Pins the production defaults of the external-call timeout bounds and the
// PLUK_*_TIMEOUT_MS overrides the wedged-path tests use to avoid waiting them
// out (#823). The readers are called per invocation (not read at import), so
// one process can check the unset default, a valid override and an invalid
// one; keeping the defaults here is what lets those tests shrink the bounds
// without losing sight of the production values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmuxQueryTimeoutMs } from '../dist/tmux.js';
import { controlTimeoutMs } from '../dist/control.js';
import { callTimeoutMs } from '../dist/control-protocol.js';
import { verifyTimeoutMs } from '../dist/attach.js';

const BOUNDS = [
  ['PLUK_TMUX_QUERY_TIMEOUT_MS', tmuxQueryTimeoutMs, 5000],
  ['PLUK_CONTROL_TIMEOUT_MS', controlTimeoutMs, 5000],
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
