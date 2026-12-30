import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, lstatSync, chmodSync, openSync, writeSync, closeSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  defaultRunDir,
  resolveRunDir,
  ensurePrivateDirectory,
  ensurePrivateLogFile,
  isRefusalError,
  rotateLogFileIfNeeded,
  logMaxBytes,
  logKeepLines,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_KEEP_LINES,
} from '../dist/run-dir.js';

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function tempBase() {
  return mkdtempSync(join(tmpdir(), 'pluk-rundir-test-'));
}

test('defaultRunDir prefers XDG_RUNTIME_DIR', () => {
  withEnv({ XDG_RUNTIME_DIR: '/run/user/1234' }, () => {
    assert.strictEqual(defaultRunDir(), join('/run/user/1234', 'pluk'));
  });
});

test('defaultRunDir falls back to uid-scoped tmpdir without XDG_RUNTIME_DIR', () => {
  withEnv({ XDG_RUNTIME_DIR: undefined }, () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    assert.strictEqual(defaultRunDir(), join(tmpdir(), `pluk-${uid}`));
  });
});

test('resolveRunDir precedence: explicit arg > PLUK_RUN_DIR > default', () => {
  withEnv({ PLUK_RUN_DIR: '/env/dir', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir('/explicit'), '/explicit');
    assert.strictEqual(resolveRunDir(), '/env/dir');
  });
  withEnv({ PLUK_RUN_DIR: undefined, XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir(), join('/run/user/1', 'pluk'));
  });
});

test('resolveRunDir treats an empty arg or PLUK_RUN_DIR as unset', () => {
  withEnv({ PLUK_RUN_DIR: '/env/dir', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir(''), '/env/dir');
  });
  withEnv({ PLUK_RUN_DIR: '', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir(), join('/run/user/1', 'pluk'));
    assert.strictEqual(resolveRunDir(''), join('/run/user/1', 'pluk'));
  });
});

test('resolveRunDir treats whitespace-only arg as unset', () => {
  withEnv({ PLUK_RUN_DIR: '/env/dir', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir('   '), '/env/dir');
    assert.strictEqual(resolveRunDir('\t'), '/env/dir');
    assert.strictEqual(resolveRunDir(' \n '), '/env/dir');
  });
  withEnv({ PLUK_RUN_DIR: '', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir('  '), join('/run/user/1', 'pluk'));
  });
});

test('resolveRunDir treats a whitespace-only PLUK_RUN_DIR as unset', () => {
  withEnv({ PLUK_RUN_DIR: '   ', XDG_RUNTIME_DIR: '/run/user/1' }, () => {
    assert.strictEqual(resolveRunDir(), join('/run/user/1', 'pluk'));
    assert.strictEqual(resolveRunDir(' '), join('/run/user/1', 'pluk'));
  });
});

test('ensurePrivateDirectory creates a fresh dir with 0700', () => {
  const base = tempBase();
  try {
    const dir = join(base, 'nested', 'run');
    ensurePrivateDirectory(dir);
    const info = lstatSync(dir);
    assert.ok(info.isDirectory());
    assert.strictEqual(info.mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateDirectory tightens permissions on an existing dir', () => {
  const base = tempBase();
  try {
    const dir = join(base, 'loose');
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    ensurePrivateDirectory(dir);
    assert.strictEqual(lstatSync(dir).mode & 0o777, 0o700);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateDirectory refuses a symlinked directory', () => {
  const base = tempBase();
  try {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    assert.throws(() => ensurePrivateDirectory(link), /symlinked directory/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateDirectory refuses a non-directory path', () => {
  const base = tempBase();
  try {
    const file = join(base, 'plainfile');
    writeFileSync(file, 'x');
    assert.throws(() => ensurePrivateDirectory(file), /non-directory path/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateLogFile creates a fresh file with 0600', () => {
  const base = tempBase();
  try {
    const file = join(base, 'session.jsonl');
    ensurePrivateLogFile(file);
    const info = lstatSync(file);
    assert.ok(info.isFile());
    assert.strictEqual(info.mode & 0o777, 0o600);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateLogFile tightens permissions on an existing file', () => {
  const base = tempBase();
  try {
    const file = join(base, 'loose.jsonl');
    writeFileSync(file, 'line\n', { mode: 0o644 });
    chmodSync(file, 0o644);
    ensurePrivateLogFile(file);
    assert.strictEqual(lstatSync(file).mode & 0o777, 0o600);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateLogFile refuses a symlinked log file', () => {
  const base = tempBase();
  try {
    const real = join(base, 'real.jsonl');
    writeFileSync(real, '');
    const link = join(base, 'link.jsonl');
    symlinkSync(real, link);
    assert.throws(() => ensurePrivateLogFile(link), /symlinked log file/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateLogFile refuses a directory at the log path', () => {
  const base = tempBase();
  try {
    const dir = join(base, 'dir.jsonl');
    mkdirSync(dir);
    assert.throws(() => ensurePrivateLogFile(dir), /non-file log path/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// The ownership checks compare lstat's uid against process.getuid() at call
// time, so faking getuid() makes the real (self-owned) path look foreign —
// no root or second user needed to pin the refusal branches.
function withFakeUid(fn) {
  const original = process.getuid;
  if (typeof original !== 'function') return; // platform without uids
  process.getuid = () => original.call(process) + 1;
  try {
    fn();
  } finally {
    process.getuid = original;
  }
}

test('ensurePrivateDirectory refuses a directory owned by another user', () => {
  const base = tempBase();
  try {
    const dir = join(base, 'foreign');
    mkdirSync(dir, { mode: 0o700 });
    withFakeUid(() => {
      assert.throws(() => ensurePrivateDirectory(dir), /not owned by current user/);
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('ensurePrivateLogFile refuses a log file owned by another user', () => {
  const base = tempBase();
  try {
    const file = join(base, 'foreign.jsonl');
    writeFileSync(file, '');
    chmodSync(file, 0o600);
    withFakeUid(() => {
      assert.throws(() => ensurePrivateLogFile(file), /not owned by current user/);
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// The guard's refusals are deliberate and durable (writes never recover
// while they trip), so callers warn about them; generic filesystem failures
// can recover and must stay distinguishable (#640).
test('isRefusalError matches guard refusals, not generic write failures', () => {
  const base = tempBase();
  try {
    const file = join(base, 'plainfile');
    writeFileSync(file, 'x');
    let refusal;
    try {
      ensurePrivateDirectory(file);
    } catch (err) {
      refusal = err;
    }
    assert.ok(refusal, 'ensurePrivateDirectory should have refused a non-directory');
    assert.ok(isRefusalError(refusal));
    assert.ok(!isRefusalError(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })));
    assert.ok(!isRefusalError(new Error('ENOENT: no such file or directory')));
    assert.ok(!isRefusalError('Refusing to use a bare string'));
    assert.ok(!isRefusalError(undefined));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('logMaxBytes/logKeepLines fall back to the documented defaults', () => {
  withEnv({ PLUK_LOG_MAX_BYTES: undefined, PLUK_LOG_KEEP_LINES: undefined }, () => {
    assert.strictEqual(logMaxBytes(), DEFAULT_LOG_MAX_BYTES);
    assert.strictEqual(logKeepLines(), DEFAULT_LOG_KEEP_LINES);
  });
});

test('logMaxBytes/logKeepLines honor positive env overrides and ignore garbage', () => {
  withEnv({ PLUK_LOG_MAX_BYTES: '2048', PLUK_LOG_KEEP_LINES: '10' }, () => {
    assert.strictEqual(logMaxBytes(), 2048);
    assert.strictEqual(logKeepLines(), 10);
  });
  withEnv({ PLUK_LOG_MAX_BYTES: 'not-a-number', PLUK_LOG_KEEP_LINES: '-5' }, () => {
    assert.strictEqual(logMaxBytes(), DEFAULT_LOG_MAX_BYTES);
    assert.strictEqual(logKeepLines(), DEFAULT_LOG_KEEP_LINES);
  });
});

test('logMaxBytes/logKeepLines reject fractional values and fall back to defaults', () => {
  withEnv({ PLUK_LOG_MAX_BYTES: '0.5', PLUK_LOG_KEEP_LINES: '2.9' }, () => {
    assert.strictEqual(logMaxBytes(), DEFAULT_LOG_MAX_BYTES);
    assert.strictEqual(logKeepLines(), DEFAULT_LOG_KEEP_LINES);
  });
});

test('rotateLogFileIfNeeded leaves a log under the byte threshold untouched', () => {
  const base = tempBase();
  try {
    const file = join(base, 'small.jsonl');
    const content = '{"ts":"1"}\n{"ts":"2"}\n';
    writeFileSync(file, content);
    const rotated = rotateLogFileIfNeeded(file, { maxBytes: 1024, keepLines: 5 });
    assert.strictEqual(rotated, false);
    assert.strictEqual(readFileSync(file, 'utf-8'), content);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded trims an oversized log to the last N lines', () => {
  const base = tempBase();
  try {
    const file = join(base, 'big.jsonl');
    const lines = Array.from({ length: 100 }, (_, i) => `{"ts":"${i}"}`);
    writeFileSync(file, lines.join('\n') + '\n');

    const rotated = rotateLogFileIfNeeded(file, { maxBytes: 200, keepLines: 10 });
    assert.strictEqual(rotated, true);

    const kept = readFileSync(file, 'utf-8').split('\n').filter(l => l.trim());
    assert.deepEqual(kept, lines.slice(-10));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded applies the byte cap when the log has fewer than keepLines lines', () => {
  const base = tempBase();
  try {
    const file = join(base, 'few.jsonl');
    const lines = Array.from({ length: 6 }, (_, i) => `{"n":${i}}`);
    writeFileSync(file, lines.join('\n') + '\n');

    // Each line is 8 bytes with its newline; 20 bytes fits the last two.
    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes: 20, keepLines: 100 }), true);
    assert.equal(readFileSync(file, 'utf-8'), lines.slice(-2).join('\n') + '\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded is a no-op for a missing file', () => {
  const base = tempBase();
  try {
    const file = join(base, 'missing.jsonl');
    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes: 1 }), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded throws for an oversized but unreadable log', (t) => {
  // stat succeeds (size over the threshold) but the read fails with EACCES:
  // a durable rotation failure the caller must count as logRotationFailures
  // instead of silently swallowing (#693), and the file must be left
  // untouched. chmod is advisory for root, so the branch cannot be reached
  // there.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod 000 does not make the file unreadable');
    return;
  }
  const base = tempBase();
  try {
    const file = join(base, 'unreadable.jsonl');
    const original = Array.from({ length: 20 }, (_, i) => `line-${i}`).join('\n') + '\n';
    writeFileSync(file, original);
    chmodSync(file, 0o000);
    try {
      assert.throws(
        () => rotateLogFileIfNeeded(file, { maxBytes: 10, keepLines: 5 }),
        (err) => err.code === 'EACCES',
      );
    } finally {
      chmodSync(file, 0o600);
    }
    assert.strictEqual(readFileSync(file, 'utf-8'), original, 'file must be left untouched');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded throws when the log cannot be stat\'ed', (t) => {
  // stat itself fails with EACCES (no execute bit on the parent directory):
  // the same durable-failure rethrow as the read phase above (#693). chmod
  // is advisory for root, so the branch cannot be reached there.
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod 000 does not make the directory unreachable');
    return;
  }
  const base = tempBase();
  const dir = join(base, 'noperm');
  try {
    mkdirSync(dir);
    const file = join(dir, 'statfail.jsonl');
    writeFileSync(file, `${'x'.repeat(100)}\n`);
    chmodSync(dir, 0o000);
    try {
      assert.throws(
        () => rotateLogFileIfNeeded(file, { maxBytes: 10, keepLines: 5 }),
        (err) => err.code === 'EACCES',
      );
    } finally {
      chmodSync(dir, 0o700);
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded keeps lines appended between the snapshot and the rewrite', () => {
  const base = tempBase();
  try {
    const file = join(base, 'append-during-rotate.jsonl');
    const lines = Array.from({ length: 50 }, (_, i) => `{"ts":"${i}"}`);
    writeFileSync(file, lines.join('\n') + '\n');

    const late = Array.from({ length: 3 }, (_, i) => `{"ts":"late-${i}"}`);
    const rotated = rotateLogFileIfNeeded(file, {
      maxBytes: 200,
      keepLines: 5,
      onSnapshot: () => appendFileSync(file, late.map(l => l + '\n').join('')),
    });
    assert.strictEqual(rotated, true);
    assert.strictEqual(readFileSync(file, 'utf-8'), [...lines.slice(-5), ...late].join('\n') + '\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded completes a line that was mid-append at snapshot time', () => {
  const base = tempBase();
  try {
    const file = join(base, 'partial-during-rotate.jsonl');
    const lines = Array.from({ length: 50 }, (_, i) => `{"ts":"${i}"}`);
    const last = '{"ts":"split"}';
    writeFileSync(file, lines.join('\n') + '\n' + last.slice(0, 6));

    const rotated = rotateLogFileIfNeeded(file, {
      maxBytes: 200,
      keepLines: 5,
      onSnapshot: () => appendFileSync(file, last.slice(6) + '\n'),
    });
    assert.strictEqual(rotated, true);
    assert.strictEqual(readFileSync(file, 'utf-8'), [...lines.slice(-4), last].join('\n') + '\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded keeps appends intact afterward (O_APPEND safety)', () => {
  const base = tempBase();
  try {
    const file = join(base, 'append-after-rotate.jsonl');
    const lines = Array.from({ length: 50 }, (_, i) => `{"ts":"${i}"}`);
    writeFileSync(file, lines.join('\n') + '\n');

    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes: 200, keepLines: 5 }), true);

    const fd = openSync(file, 'a');
    writeSync(fd, '{"ts":"new"}\n');
    closeSync(fd);

    const kept = readFileSync(file, 'utf-8').split('\n').filter(l => l.trim());
    assert.deepEqual(kept, [...lines.slice(-5), '{"ts":"new"}']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded drops oldest kept lines until the log fits under maxBytes', () => {
  const base = mkdtempSync(join(tmpdir(), 'pluk-rotate-bytes-'));
  try {
    const file = join(base, 'long.jsonl');
    const lines = Array.from({ length: 10 }, (_, i) => `{"n":${i},"pad":"${'x'.repeat(100)}"}`);
    writeFileSync(file, lines.join('\n') + '\n');
    const maxBytes = 450;

    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes, keepLines: 8 }), true);

    const content = readFileSync(file, 'utf-8');
    assert.ok(Buffer.byteLength(content) <= maxBytes);
    const after = content.split('\n').slice(0, -1);
    assert.ok(after.length >= 1 && after.length < 8);
    assert.deepEqual(after, lines.slice(-after.length));
    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes, keepLines: 8 }), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('rotateLogFileIfNeeded never drops the newest line, even when it alone exceeds maxBytes', () => {
  const base = mkdtempSync(join(tmpdir(), 'pluk-rotate-newest-'));
  try {
    const file = join(base, 'giant.jsonl');
    const small = Array.from({ length: 5 }, (_, i) => `{"n":${i}}`);
    const giant = `{"n":5,"pad":"${'x'.repeat(2000)}"}`;
    writeFileSync(file, [...small, giant].join('\n') + '\n');
    const maxBytes = 500;

    // The byte cap would drop every kept line; the floor is the newest one.
    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes, keepLines: 3 }), true);
    assert.strictEqual(readFileSync(file, 'utf-8'), giant + '\n');

    // Still over maxBytes, but a single line cannot be trimmed further: no
    // second rewrite, so the periodic size check does not loop on it (#248).
    assert.strictEqual(rotateLogFileIfNeeded(file, { maxBytes, keepLines: 3 }), false);
    assert.strictEqual(readFileSync(file, 'utf-8'), giant + '\n');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('logMaxBytes/logKeepLines warn once on stderr when a set value is invalid', () => {
  const lines = [];
  const orig = console.error;
  console.error = (m) => lines.push(String(m));
  try {
    withEnv({ PLUK_LOG_MAX_BYTES: '500KB-warn', PLUK_LOG_KEEP_LINES: '0' }, () => {
      assert.strictEqual(logMaxBytes(), DEFAULT_LOG_MAX_BYTES);
      assert.strictEqual(logMaxBytes(), DEFAULT_LOG_MAX_BYTES);
      assert.strictEqual(logKeepLines(), DEFAULT_LOG_KEEP_LINES);
    });
  } finally {
    console.error = orig;
  }
  assert.strictEqual(lines.length, 2);
  assert.match(lines[0], /PLUK_LOG_MAX_BYTES is not a positive integer.*500KB-warn.*10485760/);
  assert.match(lines[1], /PLUK_LOG_KEEP_LINES is not a positive integer/);
});
