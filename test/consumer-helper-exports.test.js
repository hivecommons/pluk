// rationguard shares these helpers with pluk. It used to import two of them
// from dist/attach.js and copy the others, because the package root did not
// export them (hivecommons/rationguard#644).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as root from '../dist/index.js';
import * as attach from '../dist/attach.js';
import { hasControlSocket } from '../dist/control.js';
import { hasAnyPattern } from '../dist/patterns.js';

test('the package root exports the helpers rationguard shares with pluk', () => {
  assert.equal(root.splitShellWords, attach.splitShellWords);
  assert.equal(root.resolveRationguardBin, attach.resolveRationguardBin);
  assert.equal(root.escapeRegex, attach.escapeRegex);
  assert.equal(root.hasControlSocket, hasControlSocket);
  assert.equal(root.hasAnyPattern, hasAnyPattern);
});

test('escapeRegex escapes every ERE metacharacter and nothing else', () => {
  assert.equal(root.escapeRegex('a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o'), 'a\\.b\\*c\\+d\\?e\\^f\\$g\\{h\\}i\\(j\\)k\\|l\\[m\\]n\\\\o');
  assert.equal(root.escapeRegex('/usr/bin/my-watch_er 1'), '/usr/bin/my-watch_er 1');
});

test('hasAnyPattern tells an empty pattern set from a usable one', () => {
  assert.equal(root.hasAnyPattern(root.parsePatternsContent('', 'custom')), false);
  assert.equal(root.hasAnyPattern(root.getPatterns('claude')), true);
});
