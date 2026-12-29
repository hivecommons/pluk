// Guards docs/control-protocol.md, the message spec of the control-socket
// compatibility surface (#810): an operation or field cannot be added to,
// or removed from, ControlRequest/ControlReply without the spec following.
// Reads the emitted declarations, not src/, which a Stryker run rewrites.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...path) => readFileSync(join(repoRoot, ...path), 'utf-8');
const declarations = read('dist', 'control-protocol.d.ts');
const spec = read('docs', 'control-protocol.md');

const names = (text, pattern) => [...text.matchAll(pattern)].map(m => m[1]);

function fields(type) {
  const body = declarations.match(new RegExp(`interface ${type} \\{(.*?)\\n\\}`, 's'))?.[1];
  assert.ok(body, `control-protocol.d.ts should declare ${type}`);
  return names(body, /^ {4}(\w+)\??:/gm).sort();
}

// The cells of each row of the table under a "## " heading.
function rows(heading) {
  const section = spec.split(`\n## ${heading}\n`)[1]?.split('\n## ')[0];
  assert.ok(section, `the spec should have a "${heading}" section`);
  // Past the header and its separator.
  const lines = section.split('\n').filter(l => l.startsWith('|')).slice(2);
  return lines.map(l => l.split('|').slice(1, -1));
}

const ticked = cell => names(cell, /`(\w+)`/g);

test('the operations table covers every op and request field', () => {
  const ops = names(declarations.match(/op: ([^;]+);/)[1], /'(\w+)'/g);
  const table = rows('Operations');
  assert.deepEqual(table.map(r => ticked(r[0])[0]).sort(), ops.sort());
  const documented = new Set(table.flatMap(r => ticked(r[1])));
  assert.deepEqual([...documented, 'op'].sort(), fields('ControlRequest'));
});

test('the reply fields table covers every reply field', () => {
  const documented = rows('Reply fields').map(r => ticked(r[0])[0]).sort();
  assert.deepEqual(documented, fields('ControlReply'));
  for (const field of rows('Operations').flatMap(r => ticked(r[2]))) {
    assert.ok(documented.includes(field), `operations table names unknown reply field ${field}`);
  }
});
