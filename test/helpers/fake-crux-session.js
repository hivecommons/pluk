#!/usr/bin/env node
// Stand-in for crux-session (hivecommons/crux cmd/crux-session) speaking the
// same control protocol, so pluk's side is tested without a libghostty
// build. The session is a plain `sh` on pipes: no terminal, but enough to
// type into, capture and pipe. test/control-contract.test.js runs the same
// checks against the real binary when PLUK_CRUX_SESSION_BIN is set.
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const flags = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split(/=(.*)/s)));

if ('detach' in flags) {
  const child = spawn(process.execPath, process.argv.slice(1).filter(a => a !== '--detach'), {
    detached: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.stdout.once('data', () => process.exit(0));
  child.on('exit', () => { console.error('crux-session: host failed'); process.exit(1); });
} else {
  const path = join(flags['run-dir'], 'sessions', `${flags.name}.sock`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let screen = '';
  let piped = null;
  const shell = spawn('sh', [], { cwd: flags.dir, stdio: ['pipe', 'pipe', 'pipe'] });
  const onOutput = data => { screen += data; piped?.stdin.write(data); };
  shell.stdout.on('data', onOutput);
  shell.stderr.on('data', onOutput);
  shell.on('exit', () => { rmSync(path, { force: true }); piped?.stdin.end(); process.exit(0); });
  const type = text => { onOutput(text); shell.stdin.write(text); };
  const ops = {
    info: () => '',
    type: r => type(r.text),
    keys: r => r.keys.forEach(k => type({ Enter: '\n', 'C-d': '' }[k] ?? k)),
    capture: () => screen,
    pipe: r => {
      piped?.stdin.end();
      piped = r.command ? spawn('sh', ['-c', r.command], { stdio: ['pipe', 'ignore', 'ignore'] }) : null;
    },
    resize: () => '',
  };
  createServer(socket => {
    let attached = false;
    createInterface({ input: socket }).on('line', line => {
      const request = JSON.parse(line);
      const base = { id: flags.name, backend: flags.backend, exited: false };
      if (request.op === 'attach') {
        attached = true;
        socket.write(`${JSON.stringify({ ok: true, ...base })}\n${screen}`);
        return;
      }
      const op = ops[request.op];
      const text = op?.(request);
      if (attached) return;
      socket.end(`${JSON.stringify(op ? { ok: true, ...base, piped: piped !== null, text } : { ok: false, error: `unknown op "${request.op}"` })}\n`);
    });
    socket.on('error', () => {});
  }).listen(path, () => process.stdout.write('ready'));
}
