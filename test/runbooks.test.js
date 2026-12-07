// Keeps runbooks/ usable during an incident: every runbook is reachable from
// the index, every relative link resolves, and the diagnostics counter table
// in session-monitoring-failure.md names exactly the counters that
// `--diagnostics` reports for `watch` and `subscribe`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyWatchStats, Subscriber } from '../dist/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const RUNBOOKS = join(ROOT, 'runbooks');
const read = (file) => readFileSync(join(RUNBOOKS, file), 'utf8');
const runbookFiles = readdirSync(RUNBOOKS).filter((f) => f.endsWith('.md'));

// Relative markdown link targets, without any #fragment.
function relativeLinks(markdown) {
  return [...markdown.matchAll(/\]\(([^)\s]+)\)/g)]
    .map((m) => m[1])
    .filter((href) => !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('#'))
    .map((href) => href.split('#')[0]);
}

test('runbooks/README.md indexes every runbook', () => {
  const indexed = new Set(relativeLinks(read('README.md')));
  const missing = runbookFiles.filter((f) => f !== 'README.md' && !indexed.has(f));
  assert.deepEqual(missing, [], `runbooks/README.md does not link: ${missing.join(', ')}`);
});

for (const file of runbookFiles) {
  test(`runbooks/${file} has no broken relative links`, () => {
    const broken = relativeLinks(read(file)).filter((href) => !existsSync(join(RUNBOOKS, href)));
    assert.deepEqual(broken, [], `runbooks/${file} links to missing files: ${broken.join(', ')}`);
  });
}

test('CONTRIBUTING.md links the runbooks index', () => {
  const contributing = readFileSync(join(ROOT, 'CONTRIBUTING.md'), 'utf8');
  assert.ok(contributing.includes('](runbooks/README.md)'), 'CONTRIBUTING.md is missing a link to runbooks/README.md');
});

// First-column counter names in the session-monitoring "Counter | Meaning" table.
function documentedCounters() {
  const doc = read('session-monitoring-failure.md');
  const start = doc.indexOf('| Counter | Meaning if high |');
  assert.ok(start >= 0, 'session-monitoring-failure.md lost its counter table');
  const rows = doc.slice(start).split('\n').slice(2);
  const names = new Set();
  for (const row of rows) {
    if (!row.trim().startsWith('|')) break;
    const firstCell = row.trim().split('|')[1];
    for (const m of firstCell.matchAll(/`([A-Za-z]+)`/g)) names.add(m[1]);
  }
  // `logRotations` is explained inside the rotationGaps row.
  if (doc.includes('`logRotations` alone rising is normal')) names.add('logRotations');
  return names;
}

function reportedCounters() {
  const sub = new Subscriber({ session: 'runbook-check', runDir: '/nonexistent' });
  return new Set([...Object.keys(emptyWatchStats()), ...Object.keys(sub.stats())]);
}

test('every --diagnostics counter is explained in the session-monitoring runbook', () => {
  const documented = documentedCounters();
  const missing = [...reportedCounters()].filter((name) => !documented.has(name));
  assert.deepEqual(missing, [], `runbooks/session-monitoring-failure.md does not explain: ${missing.join(', ')}`);
});

test('the session-monitoring runbook names only counters pluk reports', () => {
  const reported = reportedCounters();
  const unknown = [...documentedCounters()].filter((name) => !reported.has(name));
  assert.deepEqual(unknown, [], `runbooks/session-monitoring-failure.md names unknown counters: ${unknown.join(', ')}`);
});
