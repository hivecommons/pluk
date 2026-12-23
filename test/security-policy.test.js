// Guards the supported-versions policy in SECURITY.md: the issue-699 gap was
// that reporters could not tell which published versions receive security
// fixes. The file is the contract reporters and operators are told to read,
// so the section stating that policy cannot silently disappear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const POLICY = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8');

// The body of a "## <heading>" section, without later sections.
function section(heading) {
  const match = POLICY.match(new RegExp(`^## ${heading}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'm'));
  return match ? match[1] : null;
}

test('SECURITY.md states a supported-versions policy', () => {
  const body = section('Supported Versions');
  assert.ok(body, 'SECURITY.md is missing a "## Supported Versions" section');
  assert.match(body, /only the latest published npm release receives security fixes/i);
  assert.match(body, /not backported|no backports|without backport/i,
    'the policy must say whether fixes are backported to earlier 0.x versions');
  assert.match(body, /upgrade to `latest`/i,
    'the policy must tell operators on older installs what to do');
});

test('the reporting instructions scope reports to the supported versions', () => {
  const body = section('Reporting a Vulnerability');
  assert.ok(body, 'SECURITY.md is missing a "## Reporting a Vulnerability" section');
  assert.ok(body.includes('#supported-versions'),
    'the reporting instructions must link the Supported Versions section so reporters know which version is in scope');
});
