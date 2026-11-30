import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Challenge } from '../../src/challenge.mjs';
import { scratchDirectory } from '../helpers.mjs';
import { importHub } from './hub-repo.mjs';

const { validateManifest } = await importHub('src/manifest/validate.mjs');
const { panelActions, panelViews } = await importHub('src/page/views.mjs');

test('trac-testnet-challenge manifest validates only with the registry build flag', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../hub/manifest.json', import.meta.url)));
  assert.match(validateManifest(manifest).errors.join(' '), /sha256/);
  assert.deepEqual(validateManifest(manifest, { allowSha256Placeholder: true }), { ok: true, errors: [] });
});

test('AgentHub resolves the public setup screen to one Deposit TNK panel with a wallet action', async t => {
  const challenge = new Challenge(await scratchDirectory(t), 'testnet');
  t.after(() => challenge.close());
  await challenge.start();
  const status = await challenge.status();
  assert.equal(status.testnetSession, 'setup');
  assert.equal(status.rpc, undefined);
  for (const path of ['../../agenthub.json', '../../hub/manifest.json']) {
    const manifest = JSON.parse(readFileSync(new URL(path, import.meta.url)));
    const deposit = (await panelViews({ manifest }, status, {})).filter(panel => panel.title === 'Deposit TNK');
    assert.equal(deposit.length, 1, path);
    assert.equal(deposit[0].type, 'status');
    assert.match(deposit[0].data.text, /no wallet yet/);
    assert.deepEqual(panelActions(deposit), [{ label: 'Create wallet', tool: 'challenge_wallet_create', args: {}, primary: true }]);
  }
});
