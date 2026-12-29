// Guards the documented session-less form of `pluk watch` (#797). The session
// positional is optional (src/cli-watch.ts falls back to the "stdin" label),
// but every usage surface once presented it as required, so a user could not
// tell that `pluk-classify < saved-output.log` was supported.
//
// The src/cli.ts read is skipped under Stryker, which instruments that file in
// its sandbox (#425); stryker.config.json sets PLUK_UNDER_STRYKER=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

test('pluk --help marks the watch session positional as optional', {
  skip: process.env.PLUK_UNDER_STRYKER === '1' && 'reads src/cli.ts, which Stryker instruments in its sandbox',
}, () => {
  const cliSource = readFileSync(join(repoRoot, 'src', 'cli.ts'), 'utf-8');
  assert.match(cliSource, /^ {2}pluk watch \[session\] /m);
});

test('the README CLI Commands table marks the watch session positional as optional', () => {
  assert.match(readme, /^\| `pluk watch \[session\]` \|/m);
});

test('the README shows session-less runs and what omitting the session changes', () => {
  const start = readme.indexOf('### Without a session');
  assert.ok(start !== -1, 'README.md should keep a "### Without a session" section');
  const section = readme.slice(start, readme.indexOf('\n### ', start + 1));
  for (const text of [
    '| pluk watch --cli=claude',
    'pluk-classify --cli=claude <',
    'logs/<session>.jsonl',
    'stats/classify.json',
    '`command: "classify"`',
  ]) {
    assert.ok(section.includes(text), `the section should mention ${text}`);
  }
});
