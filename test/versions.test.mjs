import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { msbVersion } from '../src/versions.mjs';

test('the reported MSB version is the installed trac-msb version', () => {
  const installed = JSON.parse(readFileSync(new URL('../node_modules/trac-msb/package.json', import.meta.url))).version;
  assert.equal(msbVersion(), installed);
  for (const file of ['../src/challenge.mjs', '../src/findings.mjs', '../src/panels.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /0\.3\.0-beta\.\d/);
  }
});
