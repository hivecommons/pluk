// Guards the agent-facing contributor instructions in AGENTS.md: the issue-815
// gap was that AI agents working in this repository (including the ones its
// own ai-fix and copilot-automation workflows dispatch) got only the
// human-oriented CONTRIBUTING.md, whose "run npm test locally" advice is
// hazardous from an agent pane and whose contracts (changelog fragments, DCO
// sign-off, dual pattern-set sync) are easy for an agent to miss. The file is
// the contract those agents are told to read, so it cannot silently disappear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INSTRUCTIONS = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8');

test('AGENTS.md scopes itself to AI agents and defers the human path to CONTRIBUTING.md', () => {
  assert.match(INSTRUCTIONS, /every AI agent/i,
    'AGENTS.md must say it applies to every AI agent working in the repository');
  assert.match(INSTRUCTIONS, /CONTRIBUTING\.md/i,
    'AGENTS.md must link CONTRIBUTING.md for the human contributor path');
  assert.match(INSTRUCTIONS, /this file wins/i,
    'AGENTS.md must say where it differs from CONTRIBUTING.md for agents, it wins');
});

test('AGENTS.md warns agents off running the test suite from an agent pane', () => {
  assert.match(INSTRUCTIONS, /agent pane|agent-managed/i,
    'AGENTS.md must warn against running the suite from an agent pane');
  assert.match(INSTRUCTIONS, /tmux-contract\.test\.js/,
    'the warning must name the tmux-managing suite so agents can find the hazard');
});

test('AGENTS.md states the changelog-fragment contract', () => {
  assert.match(INSTRUCTIONS, /changelog\.d\/<category>-<slug>\.md/,
    'AGENTS.md must give the changelog.d/<category>-<slug>.md naming contract');
  assert.match(INSTRUCTIONS, /added[\s\S]*changed[\s\S]*deprecated[\s\S]*removed[\s\S]*fixed[\s\S]*security/,
    'AGENTS.md must list the six fragment categories');
  assert.match(INSTRUCTIONS, /changelog-fragments\.test\.js/,
    'AGENTS.md must name the test that enforces the contract');
});

test('AGENTS.md requires DCO sign-off', () => {
  assert.match(INSTRUCTIONS, /git commit -s/,
    'AGENTS.md must tell agents to sign commits with git commit -s');
});

test('AGENTS.md states the dual pattern-set sync rule', () => {
  assert.match(INSTRUCTIONS, /patterns\/<cli>\.patterns/,
    'AGENTS.md must name the bundled patterns/<cli>.patterns file');
  assert.match(INSTRUCTIONS, /src\/patterns\.ts/,
    'AGENTS.md must name the src/patterns.ts inline constant the bundled file must match');
  assert.match(INSTRUCTIONS, /identical/,
    'AGENTS.md must say the two pattern sets must stay identical');
});
