import assert from 'node:assert/strict';
import test from 'node:test';
import { callControl } from '../src/control.mjs';
import { waitFor } from '../src/rails.mjs';
import { cli, scratchDirectory } from './helpers.mjs';

test('opt-in public beta reader syncs and serves loopback RPC reads', {
  skip: process.env.LAB_TESTNET !== '1',
  timeout: 570_000,
}, async t => {
  const data = await scratchDirectory(t);
  try {
    const status = JSON.parse(await cli(data, 'start', '--network', 'testnet'));
    assert.equal(status.mode, 'testnet');
    const synced = await waitFor('public beta state', async () => {
      const node = await callControl(data, 'node_status', {}, { timeout: 5_000 });
      return node.synced && node.signed > 0 && node;
    }, { timeout: 525_000 });
    assert.match(synced.rpc, /^http:\/\/127\.0\.0\.1:/);
    const response = await fetch(synced.rpc + '/v1/health', { signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
  } finally {
    await cli(data, 'stop');
  }
});
