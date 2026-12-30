// The generic companion-command spec (issue #845): pluk's spawn/reap/count
// mechanism is parameterized by one downstream application's CLI shape
// (`rationguard watch <session> --run-dir=...`), so a second companion
// needed core changes and every rationguard flag change forced a pluk
// release. This file pins the spec-driven surface:
//   - the generic builders (head, reap pattern, veto signature, spawn argv)
//     for a companion that is NOT rationguard;
//   - the rationguard sugar: rationguardCompanionSpec builds the spec the
//     existing rationguardWatcherPattern/watcherCommandArgs must stay
//     identical to (behavior preservation for every existing caller);
//   - attach()'s companion option: the spawn, the reap and the label a
//     generic companion is named by in progress lines;
//   - countCompanionWatchers, the counting half sessions.ts derives
//     SessionInfo.rationguardWatchers over.
// The attach flow runs in a child process (attach() calls process.exit and
// manages signals, so it cannot run inside the test runner), the same
// stub-bin PATH pattern the other attach files use; the builders and the
// counting run in-process, which is also what covers their lines.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachHarness, writeStub } from './helpers/attach-stubs.js';
import {
  attach,
  companionCommandArgs,
  companionCommandHead,
  companionWatcherPattern,
  companionWatcherSignature,
  pgrepUserScope,
  rationguardCompanionSpec,
  rationguardWatcherPattern,
  rationguardWatcherSignature,
  resolveCompanionSpec,
  shellQuote,
  watcherCommandArgs,
} from '../dist/attach.js';
import { countCompanionWatchers } from '../dist/sessions.js';

const ATTACH = join(process.cwd(), 'dist', 'attach.js');
const scratch = mkdtempSync(join(tmpdir(), 'pluk-companion-'));
const { makeStubs, makeRunDir } = createAttachHarness(scratch);

after(() => {
  rmSync(scratch, { recursive: true, force: true });
});

// A stand-in for a second companion application: nothing about it is
// rationguard's, so every assertion through it fails if the mechanism is
// still rationguard-shaped.
const myWatcher = { bin: 'mywatcher', head: ['observe'] };

// --- generic builders ----------------------------------------------------------------

test('companionCommandHead lays out the bin words, the head and the session', () => {
  assert.deepEqual(
    companionCommandHead({ bin: 'npx --yes mywatcher', head: ['observe'] }, 's'),
    ['npx', '--yes', 'mywatcher', 'observe', 's'],
  );
  // A spec without a bin describes the command's shape only: the head of a
  // command of any binary.
  assert.deepEqual(companionCommandHead({ head: ['observe'] }, 's'), ['observe', 's']);
  assert.deepEqual(companionCommandHead(myWatcher, 's'), ['mywatcher', 'observe', 's']);
});

test('companionWatcherPattern matches only this companion and session, and escapes dots', () => {
  const re = new RegExp(companionWatcherPattern(myWatcher, 'a.b'));
  assert.ok(re.test('mywatcher observe a.b --run-dir=/run --flag=1'));
  assert.ok(re.test('mywatcher observe a.b'));
  assert.ok(!re.test('mywatcher observe a.bx --run-dir=/run'));
  assert.ok(!re.test('mywatcher observe a.b-2 --run-dir=/run'));
  assert.ok(!re.test('otherbin observe a.b --run-dir=/run'));
  assert.ok(!re.test('mywatcher watch a.b --run-dir=/run'));
});

test('companionWatcherPattern with a run dir matches only watchers of that run dir', () => {
  const re = new RegExp(companionWatcherPattern(myWatcher, 'agent', '/run/a.b'));
  assert.ok(re.test('mywatcher observe agent --run-dir=/run/a.b --flag=1'));
  assert.ok(!re.test('mywatcher observe agent --run-dir=/run/other'));
  assert.ok(!re.test('mywatcher observe agent'));
});

test('companionWatcherPattern without a bin matches a command of any binary', () => {
  // What the sessions veto builds: the bin is dropped, so the pattern
  // matches the companion whatever binary runs it — including pluk's own
  // watch, which is why such a pattern may veto but never count.
  const re = new RegExp(companionWatcherPattern({ head: ['observe'] }, 's'));
  assert.ok(re.test('anything observe s --run-dir=/run'));
  assert.ok(re.test('pluk observe s'));
});

test('companionWatcherSignature drops the bin and anchors on the run-dir tail', () => {
  assert.equal(companionWatcherSignature(myWatcher, 'a.b'), 'observe a\\.b --run-dir=');
  const scoped = new RegExp(companionWatcherSignature(myWatcher, 'agent', '/run/a.b'));
  assert.ok(scoped.test('anybin observe agent --run-dir=/run/a.b -x'));
  assert.ok(!scoped.test('anybin observe agent --run-dir=/run/other'));
  // The rationguard veto keeps its exact string (sessions-rationguard.test.js
  // pins it as 'watch agent --run-dir=').
  assert.equal(rationguardWatcherSignature('agent'), 'watch agent --run-dir=');
});

test('companionCommandArgs appends pluk\'s --run-dir= flag before the spec\'s args', () => {
  assert.deepEqual(
    companionCommandArgs({ bin: 'npx --yes mywatcher', head: ['observe'], args: ['--flag=1', '--mode=strict'] }, 's', '/run'),
    ['npx', '--yes', 'mywatcher', 'observe', 's', '--run-dir=/run', '--flag=1', '--mode=strict'],
  );
  assert.deepEqual(
    companionCommandArgs(myWatcher, 's', '/run'),
    ['mywatcher', 'observe', 's', '--run-dir=/run'],
  );
});

// --- the rationguard sugar stays identical to the spec-driven builders -----------------

test('rationguardCompanionSpec builds the watch head, the default bin and the forwarded flags', () => {
  assert.deepEqual(rationguardCompanionSpec(), { bin: 'rationguard', head: ['watch'], args: [] });
  assert.deepEqual(
    rationguardCompanionSpec({ bin: 'node /opt/rg.js', cli: 'claude', rebuttal: 'send', verbose: true, extraArgs: ['--diagnostics'] }),
    { bin: 'node /opt/rg.js', head: ['watch'], args: ['--cli=claude', '--rebuttal=send', '--verbose', '--diagnostics'] },
  );
});

test('the rationguard pattern/builder exports equal the spec-driven ones for every bin shape', () => {
  for (const bin of [undefined, 'rationguard', 'npx --yes @hivecommons/rationguard@0.11.0', shellQuote('/opt/my tools/bin/rationguard')]) {
    assert.equal(rationguardWatcherPattern('agent', bin), companionWatcherPattern(rationguardCompanionSpec({ bin }), 'agent'));
    assert.equal(rationguardWatcherPattern('agent', bin, '/run/a.b'), companionWatcherPattern(rationguardCompanionSpec({ bin }), 'agent', '/run/a.b'));
  }
  assert.equal(rationguardWatcherSignature('agent', '/run/x'), companionWatcherSignature(rationguardCompanionSpec(), 'agent', '/run/x'));
  assert.deepEqual(
    watcherCommandArgs(shellQuote('/opt/rg'), 's', '/run', 'claude', { rebuttal: 'send', verbose: true, extraArgs: ['--diagnostics'] }),
    companionCommandArgs(
      rationguardCompanionSpec({ bin: shellQuote('/opt/rg'), cli: 'claude', rebuttal: 'send', verbose: true, extraArgs: ['--diagnostics'] }),
      's',
      '/run',
    ),
  );
});

// --- resolveCompanionSpec: fail fast, before any session side effect -------------------

test('resolveCompanionSpec accepts a spec whose first word is on PATH', () => {
  const seen = [];
  const lookup = candidates => { seen.push(candidates); return '/bin/npx'; };
  const spec = { bin: 'npx --yes mywatcher', head: ['observe'] };
  assert.equal(resolveCompanionSpec(spec, lookup), spec);
  assert.deepEqual(seen, [['npx']], 'only the first word is a PATH candidate');
});

test('resolveCompanionSpec rejects a spec without a spawnable bin', () => {
  assert.throws(() => resolveCompanionSpec({ head: ['observe'] }, () => '/x'), /requires a bin command/);
  assert.throws(() => resolveCompanionSpec({ bin: '   ', head: ['observe'] }, () => '/x'), /requires a bin command/);
  assert.throws(() => resolveCompanionSpec({ bin: '/nope/mywatcher', head: ['observe'] }, () => ''), /not found or not executable/);
});

// --- attach(): the companion option ----------------------------------------------------

test('attach() rejects companion combined with the rationguard options', () => {
  const runDir = makeRunDir();
  assert.throws(
    () => attach({ session: 'agent-both', runDir, companion: myWatcher, rationguard: true }),
    /pass either companion or the rationguard options/,
  );
  assert.throws(
    () => attach({ session: 'agent-both', runDir, companion: myWatcher, rebuttal: 'log' }),
    /pass either companion or the rationguard options/,
  );
  assert.throws(
    () => attach({ session: 'agent-both', runDir, companion: myWatcher, rationguardArgs: ['--x'] }),
    /pass either companion or the rationguard options/,
  );
});

test('attach() rejects a companion spec without a bin before any side effect', () => {
  // The stubs are on PATH (in-process, the retention.test.js pattern), so
  // "no tmux call" is a real assertion: the throw precedes every exec.
  const stubs = makeStubs({ which: ['tmux', 'pluk'] });
  const previousPath = process.env.PATH;
  process.env.PATH = `${stubs.dir}:${previousPath}`;
  try {
    assert.throws(
      () => attach({ session: 'agent-nobin', runDir: makeRunDir(), companion: { head: ['observe'] } }),
      /requires a bin command/,
    );
    assert.equal(stubs.log('tmux'), '', 'validation must precede all tmux calls');
  } finally {
    process.env.PATH = previousPath;
  }
});

// Runs attach() in a child process (it exits with the companion) against the
// stub-bin PATH, the direct-call pattern of attach-branch-gaps.test.js.
function runAttachProgrammatically(script, stubs) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf-8',
    timeout: 15000,
    env: { ...process.env, PATH: `${stubs.dir}:${process.env.PATH}`, TERM_PROGRAM: '' },
  });
}

test('attach() spawns, reaps and names a generic companion', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'mywatcher'], pgrepPids: '4242' });
  writeStub(stubs.dir, 'mywatcher', `#!/bin/sh
printf '%s\\n' "$*" >> '${join(stubs.dir, 'mywatcher.log')}'
exit 0
`);
  const runDir = makeRunDir();
  const script = `import { attach } from ${JSON.stringify(ATTACH)};
attach({ session: 'agent-comp', runDir: ${JSON.stringify(runDir)}, noOpen: true, verbose: true,
         companion: { bin: 'mywatcher', head: ['observe'], args: ['--flag=1', '--mode=strict'] } });`;
  const res = runAttachProgrammatically(script, stubs);
  assert.equal(res.status, 0, res.stderr);
  // The spawn argv: the spec's head, the session, pluk's own --run-dir=, the
  // forwarded args — no rationguard shape anywhere.
  assert.equal(
    stubs.log('mywatcher').trim(),
    `observe agent-comp --run-dir=${runDir} --flag=1 --mode=strict`,
  );
  // The reap pgrep'd the spec's pattern before spawning.
  assert.ok(
    stubs.log('pgrep').includes(`-f ${companionWatcherPattern(myWatcher, 'agent-comp')}`),
    `pgrep must run the companion pattern: ${stubs.log('pgrep')}`,
  );
  // The stale watcher the stub reported was killed, under the companion's
  // own name — the label is the last word of the command, not "rationguard".
  assert.match(res.stderr, /killing 1 existing mywatcher watcher\(s\) for agent-comp: 4242/);
  assert.equal(stubs.log('kill').trim(), '4242');
  assert.match(res.stderr, /Starting mywatcher watcher in this terminal/);
});

test('attach() labels a multi-word companion command by its last word', () => {
  const stubs = makeStubs({ which: ['tmux', 'pluk', 'npx'], npxOk: true });
  const runDir = makeRunDir();
  const script = `import { attach } from ${JSON.stringify(ATTACH)};
attach({ session: 'agent-npx', runDir: ${JSON.stringify(runDir)}, noOpen: true, verbose: true,
         companion: { bin: 'npx --yes mywatcher', head: ['observe'] } });`;
  const res = runAttachProgrammatically(script, stubs);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(
    stubs.log('npx').trim(),
    `--yes mywatcher observe agent-npx --run-dir=${runDir}`,
  );
  assert.match(res.stderr, /Starting mywatcher watcher in this terminal/);
  assert.doesNotMatch(res.stderr, /rationguard/);
});

// --- countCompanionWatchers: the counting half of the mechanism ------------------------

function exitError(status) {
  return Object.assign(new Error(`pgrep exited ${status}`), { status });
}

test('countCompanionWatchers counts the pids of every spec\'s pattern, each pattern once', () => {
  const seen = [];
  const count = countCompanionWatchers('agent', [myWatcher, { bin: 'otherbin', head: ['observe'] }, myWatcher], args => {
    const pattern = args.at(-1);
    seen.push(pattern);
    return pattern.includes('otherbin') ? '202\n' : '101\n';
  });
  assert.equal(count, 2);
  // The duplicate spec is asked once (Set dedup), the distinct one twice.
  assert.deepEqual(seen, [
    companionWatcherPattern(myWatcher, 'agent'),
    companionWatcherPattern({ bin: 'otherbin', head: ['observe'] }, 'agent'),
  ]);
});

test('countCompanionWatchers with no specs counts nothing', () => {
  let calls = 0;
  assert.equal(countCompanionWatchers('agent', [], () => { calls++; return '101\n'; }), 0);
  assert.equal(calls, 0);
});

test('countCompanionWatchers reports unknown, not 0, when only the bin-less signature matches', () => {
  const count = countCompanionWatchers('agent', [myWatcher], args => {
    if (args.at(-1) === 'observe agent --run-dir=') return '303\n';
    throw exitError(1);
  });
  assert.equal(count, null);
});

test('countCompanionWatchers returns null when pgrep cannot run, 0 when nothing matches', () => {
  const missing = Object.assign(new Error('spawn pgrep ENOENT'), { code: 'ENOENT' });
  assert.equal(countCompanionWatchers('agent', [myWatcher], () => { throw missing; }), null);
  assert.equal(countCompanionWatchers('agent', [myWatcher], () => { throw exitError(2); }), null);
  assert.equal(countCompanionWatchers('agent', [myWatcher], () => { throw exitError(1); }), 0);
});

test('countCompanionWatchers asks pgrep with the user scope', () => {
  const calls = [];
  countCompanionWatchers('agent', [myWatcher], args => { calls.push(args); throw exitError(1); });
  // Nothing matched, so the veto ran too: the bin-less signature of the
  // first spec's head.
  assert.deepEqual(calls, [
    [...pgrepUserScope(), '-f', companionWatcherPattern(myWatcher, 'agent')],
    [...pgrepUserScope(), '-f', 'observe agent --run-dir='],
  ]);
});
