import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { challengeVersion, msbVersion } from '../src/versions.mjs';

test('the Challenge version matches its lockfile and manifests', () => {
  const json = file => JSON.parse(readFileSync(new URL('../' + file, import.meta.url), 'utf8'));
  const version = challengeVersion();
  assert.equal(version, '0.2.15');
  const lock = json('package-lock.json');
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  for (const file of ['agenthub.json', 'hub/manifest.json']) {
    const manifest = json(file);
    assert.equal(manifest.version, version);
    assert.equal(manifest.source.tag, 'v' + version);
  }
});

test('the reported MSB version is the installed trac-msb version', () => {
  const installed = JSON.parse(readFileSync(new URL('../node_modules/trac-msb/package.json', import.meta.url))).version;
  assert.equal(msbVersion(), installed);
  for (const file of ['../src/challenge.mjs', '../src/findings.mjs', '../src/panels.mjs']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /0\.3\.0-beta\.\d/);
  }
});
