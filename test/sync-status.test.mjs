import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeStatus, sampleSync, SYNC_SAMPLE_MS, SYNCED_GRACE_MS } from '../src/node.mjs';

function fakeNode(lengths, state = 'ok') {
  return {
    signed: lengths[0], unsigned: lengths[1], state,
    replicationStatus() { return { connections: 3, stall: { state: this.state } }; },
    getConfirmedLength() { return this.signed; },
    getUnconfirmedLength() { return this.unsigned; },
    async getCurrentEpoch() { return 1; },
  };
}

test('a live node stays synced between confirmation rounds and turns syncing when it falls behind', async () => {
  const node = fakeNode([100, 100]);
  assert.equal((await nodeStatus(node, 'private', undefined, 0)).synced, true);
  node.unsigned = 110; // New entries wait for the next signing round.
  assert.equal((await nodeStatus(node, 'private', undefined, 5_000)).synced, true);
  assert.equal((await nodeStatus(node, 'private', undefined, SYNCED_GRACE_MS + 1)).synced, false);
  node.signed = 110; // Caught up again.
  assert.equal((await nodeStatus(node, 'private', undefined, SYNCED_GRACE_MS + 2)).synced, true);
  node.state = 'stalled';
  assert.equal((await nodeStatus(node, 'private', undefined, SYNCED_GRACE_MS + 3)).synced, false);
});

test('a catching-up or stalled node is not synced', async () => {
  const catching = fakeNode([50, 400]);
  assert.equal((await nodeStatus(catching, 'private', undefined, 0)).synced, false);
  const stalled = fakeNode([100, 100], 'stalled');
  assert.equal((await nodeStatus(stalled, 'private', undefined, 0)).synced, false);
});

test('under steady traffic a node that keeps confirming its earlier entries reads as synced', async () => {
  // The confirmed length never equals the unconfirmed one, but it passes what was unconfirmed a sample earlier.
  const node = fakeNode([214_012, 214_077]);
  assert.equal((await nodeStatus(node, 'testnet-free', undefined, 0)).synced, false);
  node.signed = 214_082; node.unsigned = 214_182;
  assert.equal((await nodeStatus(node, 'testnet-free', undefined, 60_000)).synced, true);
  node.signed = 214_190; node.unsigned = 214_260;
  sampleSync(node, 120_000);
  assert.equal((await nodeStatus(node, 'testnet-free', undefined, 150_000)).synced, true);
  // It stops confirming: once the window passes without reaching an earlier unconfirmed length, it reads as syncing.
  node.unsigned = 215_000;
  assert.equal((await nodeStatus(node, 'testnet-free', undefined, 150_000 + SYNCED_GRACE_MS + 1)).synced, false);
});

test('a node catching up from far behind does not read as synced while its unconfirmed length keeps growing', async () => {
  const node = fakeNode([1_000, 50_000]);
  for (let step = 1; step <= 10; step++) {
    node.signed += 2_000; node.unsigned += 3_000;
    assert.equal((await nodeStatus(node, 'testnet-free', undefined, step * SYNC_SAMPLE_MS)).synced, false);
  }
});
