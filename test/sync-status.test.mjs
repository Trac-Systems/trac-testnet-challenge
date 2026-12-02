import assert from 'node:assert/strict';
import { errorMonitor, EventEmitter } from 'node:events';
import test from 'node:test';
import { nodeStatus, sampleSync, SYNC_SAMPLE_MS, SYNCED_GRACE_MS, watchPublicPeers } from '../src/node.mjs';
import { panels } from '../src/panels.mjs';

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

function publicNode() {
  const dht = Object.assign(new EventEmitter(), { fullyBootstrapped: async () => {} });
  const swarm = Object.assign(new EventEmitter(), { dht, connections: new Set() });
  const node = Object.assign(new EventEmitter(), fakeNode([0, 0]), {
    network: { swarm },
    state: { getAdminEntry: async () => null },
    replicationStatus: () => ({ connections: swarm.connections.size }),
  });
  const peer = {};
  function setConnected(connected) {
    if (connected) swarm.connections.add(peer);
    else swarm.connections.delete(peer);
    swarm.emit('update');
  }
  const status = (mode = 'testnet') => nodeStatus(node, mode, { url: 'http://127.0.0.1:12345' });
  return { node, swarm, dht, setConnected, status };
}

test('the public peer warning appears after 60 seconds, clears on a peer and re-arms after disconnect', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { node, setConnected, status } = publicNode();
  watchPublicPeers(node);
  t.after(() => node.emit('close'));

  t.mock.timers.tick(59_999);
  assert.equal((await status()).warning, undefined);
  t.mock.timers.tick(1);
  const stalled = await status();
  assert.equal(stalled.synced, false);
  assert.match(stalled.warning, /No peers found after 60 s.*outbound UDP/);
  assert.equal((await status('private')).warning, undefined);

  const lead = panels({ node: stalled, wallet: {}, validator: { state: 'none', stake: '0' },
    privateNetwork: {}, missions: [], results: [], findings: [] }).node.lead;
  assert.equal(lead.value, 'No peers found');
  assert.equal(lead.tone, 'warn');
  assert.equal(lead.caption, stalled.warning);

  setConnected(true);
  assert.equal((await status()).warning, undefined);
  setConnected(false);
  t.mock.timers.tick(59_999);
  assert.equal((await status()).warning, undefined);
  // Even a peer that comes and goes between status calls resets the wait.
  setConnected(true);
  setConnected(false);
  t.mock.timers.tick(59_999);
  assert.equal((await status()).warning, undefined);
  t.mock.timers.tick(1);
  assert.equal((await status()).warning, stalled.warning);
});

test('the public warning includes a concrete socket code and drops it after a peer connects', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { node, swarm, dht, setConnected, status } = publicNode();
  dht.fullyBootstrapped = async () => { throw Object.assign(new Error('UDP bind failed'), { code: 'EACCES' }); };
  watchPublicPeers(node);
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  assert.match((await status()).warning, /Socket error \(EACCES\)/);
  setConnected(true);
  setConnected(false);
  t.mock.timers.tick(60_000);
  assert.doesNotMatch((await status()).warning, /EACCES/);

  setConnected(true);
  setConnected(false);
  node.emit('close');
  t.mock.timers.tick(60_000);
  assert.equal((await status()).warning, undefined);
  assert.equal(swarm.listenerCount('update'), 0);
  assert.equal(dht.listenerCount(errorMonitor), 0);
});
