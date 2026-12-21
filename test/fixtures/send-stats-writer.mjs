// Regression-test fixture for the send stats totals (#613): a second, fully
// booted pluk writer process. Writes `b-ready`, waits for a `go` file (so the
// test can synchronize it with writer A's read of the prior totals), then
// performs counted send-keys attempts through the real runWithSendStats seam
// and writes `b-done` when finished.
//
// Usage: node send-stats-writer.mjs <run-dir> <attempts> <failures>
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runWithSendStats } from '../../dist/send.js';

const dir = process.argv[2];
const attempts = Number(process.argv[3] ?? '5');
const failures = Number(process.argv[4] ?? String(attempts));

const waitFor = (file) => new Promise((resolve) => {
  (function check() {
    if (existsSync(join(dir, file))) resolve();
    else setTimeout(check, 5);
  })();
});

writeFileSync(join(dir, 'b-ready'), '');
await waitFor('go');
for (let i = 0; i < attempts; i++) {
  try {
    runWithSendStats(['send-keys', '-t', '=s:', 'Enter'], () => {
      if (i < failures) throw new Error(`injected send failure ${i}`);
    }, dir);
  } catch {
    // runWithSendStats rethrows the send failure; the attempt is still counted.
  }
}
writeFileSync(join(dir, 'b-done'), '');
