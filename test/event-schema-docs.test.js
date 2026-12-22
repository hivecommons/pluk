// Guards the README Event Schema's per-event-type `data` key table (#660):
// the payload keys a consumer must match on (data.to, data.tool,
// data.resets_at, ...) were defined only in src/classifier.ts, so a
// subscriber author had to read the source to discover them and had no
// documented contract for which keys are safe to depend on. The expected
// keys here are derived by actually running the classifier with
// single-detector pattern sets — behavioral truth, not source text — the
// same emission paths classifier-events.test.js exercises. A new event
// type or data key therefore cannot ship without its payload being
// documented, and a documented key cannot silently disappear.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Classifier, parsePatternsContent } from '../dist/index.js';
import { PLUK_EVENT_TYPES } from '../dist/event.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(repoRoot, 'README.md'), 'utf-8');

const LINE = 'pluk event-schema docs guard line';

// A pattern set with exactly one detector enabled, so classify() fires only
// the event type that detector maps to. The set is named 'claude' so
// cli-carrying payloads (rate_limit, login_required, session_ended,
// state_change) include their cli key, exactly as bundled sets do.
function singlePattern(key) {
  return parsePatternsContent(`${key}='.'`, 'claude');
}

function classifyOnce(key) {
  const classifier = new Classifier({ session: 'doc-guard', patterns: singlePattern(key), clock: () => 1000 });
  return classifier.classify(LINE);
}

// type -> sorted data keys the classifier actually emits today.
function emittedDataKeys() {
  const keys = new Map();
  const record = (ev, expectedType) => {
    assert.ok(ev, `expected a ${expectedType} event`);
    assert.equal(ev.type, expectedType);
    keys.set(ev.type, Object.keys(ev.data).sort());
  };

  // The per-line checks in classify(): one detector per event type.
  for (const [patternKey, type] of [
    ['RATE_LIMIT_PATTERN', 'rate_limit'],
    ['LOGIN_PATTERN', 'login_required'],
    ['TRUST_DIALOG_PATTERN', 'trust_dialog'],
    ['BYPASS_PATTERN', 'bypass_permissions'],
    ['TOOL_START_PATTERN', 'tool_call_started'],
    ['TOOL_END_PATTERN', 'tool_call_completed'],
    ['ERROR_PATTERN', 'error'],
    ['MODEL_PATTERN', 'model_changed'],
    ['SESSION_END_PATTERN', 'session_ended'],
  ]) {
    record(classifyOnce(patternKey), type);
  }

  // state_change: an idle match resolves through the debounce (clock starts
  // past the window, so the first verdict emits immediately).
  record(classifyOnce('IDLE_PATTERN'), 'state_change');

  // raw_output and command_received bypass the per-line checks.
  const classifier = new Classifier({ session: 'doc-guard', patterns: singlePattern('IDLE_PATTERN'), clock: () => 1000 });
  record(classifier.rawOutput(LINE), 'raw_output');
  record(classifier.commandReceived(LINE, 'sender'), 'command_received');

  return keys;
}

// { type: [keys...] } from the README "Per-event-type `data` keys" table
// rows: | `type` | `key`, `key`, ... |
function readmeDataKeys(text) {
  const heading = '### Per-event-type `data` keys';
  const start = text.indexOf(heading);
  assert.ok(start !== -1, 'README.md should have a "Per-event-type `data` keys" section under Event Schema');
  const rest = text.slice(start + heading.length);
  const section = rest.slice(0, rest.indexOf('\n## '));
  const rows = {};
  for (const m of section.matchAll(/^\| `([a-z_]+)` \| (.+) \|$/gm)) {
    const keys = [...m[2].matchAll(/`([a-z_]+)`/g)].map((k) => k[1]);
    assert.ok(keys.length > 0, `README data-keys row for ${m[1]} should list at least one key in backticks`);
    rows[m[1]] = keys.sort();
  }
  assert.ok(Object.keys(rows).length > 0, 'README data-keys table should have at least one row');
  return rows;
}

const emitted = emittedDataKeys();
const documented = readmeDataKeys(readme);

test('README data-keys table documents every PlukEventType and nothing else', () => {
  assert.deepEqual(
    Object.keys(documented).sort(),
    [...PLUK_EVENT_TYPES].sort(),
    'the README "Per-event-type `data` keys" table should have exactly one row per event type',
  );
});

test('README data-keys table matches the keys the classifier emits', () => {
  for (const type of PLUK_EVENT_TYPES) {
    assert.deepEqual(
      documented[type],
      emitted.get(type),
      `README documents ${type} data keys [${(documented[type] ?? []).join(', ')}] but the classifier emits ` +
        `[${(emitted.get(type) ?? []).join(', ')}]; update the table or src/classifier.ts so the contract holds`,
    );
  }
});
