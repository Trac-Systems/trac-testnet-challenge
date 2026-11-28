import assert from 'node:assert/strict';
import { decodeEpochProofV1, decodeEpochRecord } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { decodeProofProposal, decodeProofProposalApproval } from 'trac-msb/src/codecs/consensus/v1/consensusV1OperationCodec.js';
import { bufferToAddress } from 'trac-msb/src/core/state/utils/address.js';
import { EntryType } from 'trac-msb/src/utils/constants.js';
import { amountInUnits, assertPrivate, waitFor } from './rails.mjs';

export async function signedEpoch(nodes, epoch, signal, timeout = 38_000) {
  await waitFor('a signed epoch on the selected private nodes', async () =>
    (await Promise.all(nodes.map(node => node.state.getCurrentEpoch()))).every(value => value !== null && value >= epoch),
  { signal, timeout });
  const hashes = await Promise.all(nodes.map(node => node.state.getEpoch(epoch)));
  assert.ok(Buffer.isBuffer(hashes[0]) && hashes.every(hash => hash?.equals(hashes[0])), 'Signed epoch hashes disagree.');
  const records = await Promise.all(nodes.map(node => node.state.getEpochProof(hashes[0])));
  assert.ok(Buffer.isBuffer(records[0]) && records.every(record => record?.equals(records[0])), 'Signed epoch proofs disagree.');
  const { sv, data } = decodeEpochRecord(records[0]);
  assert.equal(sv[0], 1);
  const { pd, app } = decodeEpochProofV1(data);
  const proposal = decodeProofProposal(pd);
  assert.equal(proposal.epoch.readBigUInt64BE(), epoch);
  const address = value => bufferToAddress(value, nodes[0].config.addressPrefix);
  return {
    hash: hashes[0].toString('hex'),
    proposer: address(proposal.proposer),
    approvers: app.map(value => address(decodeProofProposalApproval(value).approver)),
    difficulty: proposal.difficulty.readUInt32BE(),
    discriminantBitSize: proposal.discriminant_bit_size.readUInt16BE(),
  };
}

async function interval({ network, signal }) {
  const nodes = network.nodes;
  assertPrivate(network.admin);
  const intervalMs = network.admin.config.epochInterval;
  assert.ok(nodes.every(node => node.config.epochInterval === intervalMs));
  const start = BigInt(await network.primary.getCurrentEpoch()) + 1n;
  await signedEpoch(nodes, start, signal);
  const began = performance.now();
  const next = start + 1n;
  const { hash } = await signedEpoch(nodes, next, signal, intervalMs * 2 + 1_000);
  const elapsedMs = Math.round(performance.now() - began);
  assert.ok(elapsedMs >= intervalMs * 0.8 && elapsedMs <= intervalMs * 2 + 1_000,
    'Signed epoch interval was ' + elapsedMs + ' ms with ' + intervalMs + ' ms configured.');
  return { start: start.toString(), next: next.toString(), hash, elapsedMs, intervalMs };
}

export async function changeIndexer(ctx, peer, join, cleanup = false) {
  const { network, signal } = ctx;
  assertPrivate(network.admin);
  assertPrivate(peer);
  await ctx.spend(amountInUnits('0.03'), { cleanup });
  await network.admin.updateWriterToIndexerRole(peer.wallet.address, join);
  await network.sync('the signed indexer membership change', async node => {
    const entries = await node.state.getIndexersEntry();
    const present = entries.some(entry => entry.key.equals(peer.state.writingKey));
    const entry = await node.state.getNodeEntry(peer.wallet.address);
    return present === join && Boolean(entry?.isIndexer) === join;
  }, { timeout: 25_000, signal: cleanup ? undefined : signal });
  await waitFor('the local indexer role', () => peer.state.isIndexer() === join,
    { timeout: 20_000, signal: cleanup ? undefined : signal });
}

async function membership(ctx) {
  const { network, signal } = ctx;
  const peer = network.peer(2);
  const validators = network.primary.network.validatorConnectionManager;
  const key = peer.wallet.publicKey;
  await waitFor('the ordinary writer to enter the validator pool', () => validators.connected(key), { signal });
  const before = (await network.admin.state.getIndexersEntry()).length;
  let joined, left;
  try {
    await changeIndexer(ctx, peer, true);
    joined = (await network.admin.state.getIndexersEntry()).length;
    assert.equal(joined, before + 1);
    await waitFor('the promoted indexer to leave the validator pool', () => !validators.connected(key), { signal });
  } finally {
    if ((await network.admin.state.getNodeEntry(peer.wallet.address))?.isIndexer) {
      await changeIndexer(ctx, peer, false, signal.aborted);
    }
    left = (await network.admin.state.getIndexersEntry()).length;
  }
  assert.equal(left, before);
  const after = BigInt(await network.admin.getCurrentEpoch()) + 1n;
  const { hash } = await signedEpoch(network.nodes, after, signal);
  return { before, joined, left, excludedFromValidatorPool: true, epoch: after.toString(), hash };
}

async function quorum(ctx) {
  const { network, signal } = ctx;
  const peers = [network.peer(2), network.peer(3)];
  const offline = peers[1];
  const swarm = offline.network.swarm;
  let suspended = false;
  try {
    for (const peer of peers) await changeIndexer(ctx, peer, true);
    const indexers = [network.admin, ...peers];
    const liveAddresses = indexers.slice(0, 2).map(node => node.wallet.address);
    assert.equal((await network.admin.state.getIndexersEntry()).length, 3);
    await waitFor('all three indexers to connect', () =>
      indexers.every(node => node.network.indexerConnectionManager.connectionCount() === 2), { signal, timeout: 22_000 });
    await swarm.suspend();
    suspended = true;
    assert.equal(swarm.connections.size, 0);
    const offlineEpoch = BigInt(await offline.getCurrentEpoch());
    const observedEpoch = BigInt(await network.admin.getCurrentEpoch()) + 2n;
    const online = network.nodes.filter(node => node !== offline);
    const proof = await signedEpoch(online, observedEpoch, signal, 42_000);
    assert.deepEqual(new Set([proof.proposer, ...proof.approvers]), new Set(liveAddresses));
    assert.equal(proof.approvers.length, 1, 'Three indexers require two distinct signatures including the proposer.');
    assert.equal(await offline.getCurrentEpoch(), offlineEpoch.toString(), 'The suspended indexer stayed offline.');
    await swarm.resume();
    suspended = false;
    assert.equal((await signedEpoch(network.nodes, observedEpoch, signal)).hash, proof.hash);
    return { indexers: 3, online: 2, proofSigners: 2, epoch: observedEpoch.toString(), hash: proof.hash };
  } finally {
    if (suspended) await swarm.resume();
    for (const peer of peers.toReversed()) {
      if ((await network.admin.state.getNodeEntry(peer.wallet.address))?.isIndexer) {
        await changeIndexer(ctx, peer, false, signal.aborted);
      }
    }
  }
}

async function consensusConfig(ctx) {
  const { network, signal } = ctx;
  const { admin, nodes, primary } = network;
  assertPrivate(admin);
  const previous = await admin.getConsensusConfig();
  const pointer = async node => (await node.state.getSigned(EntryType.CONSENSUS_CONFIG_CURRENT)).readUInt32BE(0);
  const revision = await pointer(admin) + 1;
  const updated = { ...previous, configData: { ...previous.configData, difficulty: previous.configData.difficulty + 1 } };
  await ctx.spend(0n);
  await admin.handleSetConsensusConfig(updated);
  await network.sync('the new signed consensus configuration', async node =>
    (await pointer(node)) === revision, { signal });
  for (const node of nodes) assert.deepEqual(await node.getConsensusConfig(), updated);
  const response = await fetch(network.rpc.url + '/v1/consensus-config', { redirect: 'error', signal });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), updated);
  const epoch = BigInt(await primary.getCurrentEpoch()) + 2n;
  const proof = await signedEpoch(nodes, epoch, signal);
  assert.equal(proof.difficulty, updated.configData.difficulty);
  assert.equal(proof.discriminantBitSize, updated.configData.discriminantBitSize);
  return { previous, updated, revision, epoch: epoch.toString(), hash: proof.hash };
}

export const epochMissions = [
  { id: 'epochs', label: 'Measure signed epoch interval', seconds: 40, tnk: '0', writes: 0, peers: 1,
    passRule: 'Successive signed VDF records agree across nodes and arrive near the configured interval.', run: interval },
  { id: 'indexer-membership', label: 'Add and remove a private indexer', seconds: 60, tnk: '0.06', writes: 2, peers: 2,
    passRule: 'Every node sees each signed membership change, the promoted writer leaves the validator pool, and the remaining indexer advances the epoch.', run: membership },
  { id: 'indexer-quorum', label: 'Advance epochs with one of three indexers offline', seconds: 95, tnk: '0.12', writes: 4, peers: 3,
    passRule: 'Two distinct online indexers sign the proof with the third disconnected. The returning peer sees the same proof.', run: quorum },
  { id: 'consensus-config', label: 'Apply a consensus configuration update', seconds: 50, tnk: '0', writes: 1, peers: 1,
    passRule: 'All nodes and RPC expose the signed update and the next proof uses the updated VDF settings.', run: consensusConfig },
].map(entry => ({ ...entry, area: 'epochs' }));
