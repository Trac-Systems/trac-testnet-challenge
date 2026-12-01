import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeStatus, SYNCED_GRACE_MS } from '../src/node.mjs';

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
