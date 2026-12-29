import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CLI = join(process.cwd(), 'dist', 'cli.js');

export function writeStub(dir, name, script) {
  const file = join(dir, name);
  writeFileSync(file, script);
  chmodSync(file, 0o755);
}

// Shell fragment for a fake tmux that behaves like a healthy capture pipeline:
// `pipe-pane` makes the fake watcher publish <run-dir>/stats/watch.json and the
// session-attributed stats/watch-<session>.json (run dir from the PLUK_RUN_DIR=...
// prefix and session from the -t =<session>: target of the pipe command; a real
// watcher writes both, per #575; far-future timestamp so it always postdates
// attach's post-wire check) and `list-panes` reports #{pane_pipe} == 1.
export const HEALTHY_CAPTURE_TMUX_SNIPPET = `
if [ "$1" = "pipe-pane" ]; then
  rd=$(printf '%s' "$*" | sed -n "s/.*PLUK_RUN_DIR='\\([^']*\\)'.*/\\1/p")
  sess=$(printf '%s' "$*" | sed -n "s/.*pipe-pane -t =\\([^:]*\\):.*/\\1/p")
  if [ -n "$rd" ]; then
    mkdir -p "$rd/stats"
    printf '{"updated_at":"2999-01-01T00:00:00.000Z"}\\n' > "$rd/stats/watch.json"
    printf '{"updated_at":"2999-01-01T00:00:00.000Z","session":"%s"}\\n' "$sess" > "$rd/stats/watch-$sess.json"
  fi
fi
[ "$1" = "list-panes" ] && echo 1
`;

// Builds the stub-bin harness shared by the attach tests. Stub dirs and run
// dirs are created under `scratch`; `defaults` seeds makeStubs() options for
// files whose stubs differ from the common layout.
export function createAttachHarness(scratch, defaults = {}) {
  // Builds a fresh stub-bin dir. Every stub appends its argv to <name>.log so
  // tests can assert on exactly what attach() executed.
  function makeStubs(options = {}) {
    const {
      hasSession = false,        // fake tmux `has-session` result
      which = ['tmux'],          // names the fake `which` resolves (to their stubs)
      whichEchoesStubPaths = false, // fake `which` also echoes absolute stub-dir paths
      npxOk = false,             // fake npx exit status (pluk npx fallback probe)
      pgrepPids = '',            // fake pgrep stdout ('' => exit 1, "no watchers")
      pgrepExpandsVars = false,  // report $PPID (attach's PID) ahead of the stale PIDs
      osascriptOk = true,        // fake osascript exit status
      osascriptHangs = false,    // fake osascript logs the call then never answers (pending Automation dialog)
      tmuxAttachOk = true,       // fake tmux `attach` result
      tmuxHangs = false,         // fake tmux logs the call then never answers (wedged server)
      rgSleep = 0,               // seconds the fake rationguard stays alive
      rgPidFile = '',            // file the fake rationguard writes its PID to (then sleeps)
      killFailPid = '',          // PID the fake kill reports as already gone (exit 1)
      killDenyPid = '',          // PID the fake kill refuses with EPERM (exit 1)
      dirName = '',              // fixed stub-dir name, for hostile-path tests
    } = { ...defaults, ...options };
    let dir;
    if (dirName) {
      dir = join(scratch, dirName);
      mkdirSync(dir);
    } else {
      dir = mkdtempSync(join(scratch, 'stub-'));
    }
    const logFor = name => join(dir, `${name}.log`);

    writeStub(dir, 'tmux', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('tmux')}'
${tmuxHangs ? `exec sleep 30
` : ''}[ "$1" = "has-session" ] && exit ${hasSession ? 0 : 1}
[ "$1" = "attach" ] && exit ${tmuxAttachOk ? 0 : 1}
${HEALTHY_CAPTURE_TMUX_SNIPPET}exit 0
`);
    writeStub(dir, 'which', `#!/bin/sh
case "$1" in
  ${which.join('|') || 'nothing-resolves'}) echo '${dir}'/"$1"; exit 0 ;;
${whichEchoesStubPaths ? `  '${dir}'/*) echo "$1"; exit 0 ;;\n` : ''}  *) exit 1 ;;
esac
`);
    writeStub(dir, 'npx', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('npx')}'
exit ${npxOk ? 0 : 1}
`);
    // With pgrepExpandsVars, $PPID is the attach process itself: pgrep is run
    // from it via execFileSync. The reap under test skips attach's own PID, so
    // a stale-watcher literal that happens to equal it would be filtered as
    // "self" and nothing would be killed (first seen on main as a one-leg
    // flake, #756): every literal PID is shifted off $PPID at run time, and
    // the values actually emitted are recorded in pgrep-pids.log so tests can
    // assert on what pgrep really reported instead of the configured literals.
    const literalPids = pgrepPids.split('\n').filter(pid => pid && pid !== '$PPID');
    const emitPids = `${pgrepExpandsVars ? `printf '%s\\n' "$PPID"\n` : ''}stale=''
for pid in ${literalPids.join(' ')}; do
  while [ "$pid" = "$PPID" ]; do pid=$((pid + 1)); done
  printf '%s\\n' "$pid"
  stale="$stale $pid"
done
[ -n "$stale" ] && printf '%s\\n' $stale > '${logFor('pgrep-pids')}'`;
    writeStub(dir, 'pgrep', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('pgrep')}'
${pgrepPids ? `${emitPids}\nexit 0` : 'exit 1'}
`);
    // killFailPid/killDenyPid are matched after the same $PPID shift the pgrep
    // stub applies (both stubs run as children of the attach process, so their
    // $PPID is the same), keeping the emulation on the PID pgrep reported even
    // when the configured literal collided with the attach PID.
    writeStub(dir, 'kill', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('kill')}'
${killFailPid ? `fail='${killFailPid}'
while [ "$fail" = "$PPID" ]; do fail=$((fail + 1)); done
[ "$1" = "$fail" ] && { echo 'kill: ('"$1"') - No such process' >&2; exit 1; }` : ''}
${killDenyPid ? `deny='${killDenyPid}'
while [ "$deny" = "$PPID" ]; do deny=$((deny + 1)); done
[ "$1" = "$deny" ] && { echo 'kill: ('"$1"') - Operation not permitted' >&2; exit 1; }` : ''}
exit 0
`);
    writeStub(dir, 'osascript', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('osascript')}'
${osascriptHangs ? `exec sleep 30
` : ''}${osascriptOk ? '' : "echo 'execution error: Not authorized to send Apple events. (-1743)' >&2"}
exit ${osascriptOk ? 0 : 1}
`);
    writeStub(dir, 'pluk', '#!/bin/sh\nexit 0\n');
    writeStub(dir, 'rationguard', `#!/bin/sh
printf '%s\\n' "$*" >> '${logFor('rationguard')}'
${rgPidFile ? `echo $$ > '${rgPidFile}'\nexec sleep 10` : `sleep ${rgSleep}\nexit 0`}
`);

    return {
      dir,
      log: name => {
        try { return readFileSync(logFor(name), 'utf-8'); } catch { return ''; }
      },
    };
  }

  function runAttach(args, stubs, env = {}) {
    const childEnv = {
      ...process.env,
      PATH: `${stubs.dir}:${process.env.PATH}`,
      TERM_PROGRAM: '',
      ...env,
    };
    // An explicit `undefined` value means "delete this variable".
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete childEnv[key];
    }
    const res = spawnSync(process.execPath, [CLI, 'attach', ...args], {
      encoding: 'utf-8',
      timeout: 15000,
      env: childEnv,
    });
    return { code: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
  }

  function makeRunDir() {
    return mkdtempSync(join(scratch, 'run-'));
  }

  return { makeStubs, runAttach, makeRunDir };
}
