import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { importHub } from './hub-repo.mjs';

const { validateManifest } = await importHub('src/manifest/validate.mjs');

test('trac-testnet-challenge manifest validates only with the registry build flag', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../hub/manifest.json', import.meta.url)));
  assert.match(validateManifest(manifest).errors.join(' '), /sha256/);
  assert.deepEqual(validateManifest(manifest, { allowSha256Placeholder: true }), { ok: true, errors: [] });
});
