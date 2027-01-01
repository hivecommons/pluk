// Test-only preload for CLI subprocesses:
//   PLUK_TEST_FAULT=<kind> node --import ./test/fixtures/inject-fault.mjs dist/cli.js watch ...
//
// Fires one asynchronous fault into the running process shortly after the
// command has started (so its process-level guards are already installed),
// then prints a marker on stderr so the test knows the fault has landed.
// Nothing here touches the production source; it only reproduces, from
// outside, the kinds of failure a long-lived `pluk watch` pipe-pane process
// must survive:
//
//   throw        — an uncaught exception thrown from a timer callback
//   reject       — an unhandled promise rejection
//   stdin-error  — an 'error' event on process.stdin (EIO when the pane dies)
//   stdout-error — an 'error' event on process.stdout (EPIPE when the pipe's
//                  reader goes away, surfacing asynchronously)
//   stdout-eio   — an 'error' event on process.stdout with code 'EIO' (a
//                  non-EPIPE output failure such as a dead tty/ssh session)
//   stdout-throw — console.log throws synchronously on its next call (a
//                  closed/exhausted stdout surfacing inside onEvent)
//
// By default the fault fires PLUK_TEST_FAULT_DELAY_MS after this preload
// runs — before dist/cli.js has even been loaded — so a test that needs the
// command to have processed some input first cannot rely on the timer: on a
// loaded host the CLI's startup alone can outlast it. Such a test sets
// PLUK_TEST_FAULT_ON_SIGNAL=<signal> (e.g. SIGUSR2) and sends that signal
// once it has observed the state it needs; the fault then fires on the next
// event-loop turn, which can never interleave with the synchronous work of a
// single input line.
const kind = process.env['PLUK_TEST_FAULT'] ?? '';
const delayMs = Number(process.env['PLUK_TEST_FAULT_DELAY_MS']) || 50;
const onSignal = process.env['PLUK_TEST_FAULT_ON_SIGNAL'] ?? '';

export const FAULT_MARKER = 'PLUK_TEST_FAULT_INJECTED';

function fire() {
  process.stderr.write(`${FAULT_MARKER}:${kind}\n`);
  switch (kind) {
    case 'throw':
      throw new Error('synthetic uncaught exception');
    case 'reject':
      Promise.reject(new Error('synthetic unhandled rejection'));
      break;
    case 'stdin-error':
      process.stdin.emit('error', new Error('synthetic EIO on stdin'));
      break;
    case 'stdout-error':
      process.stdout.emit('error', new Error('synthetic EPIPE on stdout'));
      break;
    case 'stdout-eio':
      process.stdout.emit('error', Object.assign(new Error('synthetic EIO on stdout'), { code: 'EIO' }));
      break;
    case 'stdout-throw': {
      // One-shot: the next console.log throws, then the original is restored
      // so the test can observe events flowing again afterwards.
      const original = console.log;
      console.log = () => {
        console.log = original;
        throw new Error('synthetic console.log failure');
      };
      break;
    }
    default:
      break;
  }
}

if (onSignal) {
  process.once(onSignal, fire);
} else {
  setTimeout(fire, delayMs);
}
