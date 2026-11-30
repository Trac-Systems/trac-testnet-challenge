import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { encodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import V1BroadcastTransactionResponse from 'trac-msb/src/core/network/protocols/validators/v1/validators/V1BroadcastTransactionResponse.js';
import { networkMessageFactory } from 'trac-msb/src/messages/network/v1/networkMessageFactory.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { NETWORK_CAPABILITIES, NetworkOperationType, NetworkResultCode } from 'trac-msb/src/utils/constants.js';
import { generateUUID } from 'trac-msb/src/utils/helpers.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { fee } from './mission-checks.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { assertPrivate, waitFor } from './rails.mjs';
import { generateWallet } from './wallet.mjs';

async function freshSync({ network, artifacts, signal }) {
  const { admin, primary } = network;
  const directory = await mkdtemp(join(network.directory, 'fresh-reader-'));
  let node;
  try {
    const length = Math.min(...network.nodes.map(peer => peer.getConfirmedLength()));
    const epoch = BigInt(await admin.getCurrentEpoch());
    const transaction = artifacts.tx && await admin.getConfirmedTxInfo(artifacts.tx);
    const escrow = artifacts.lockId && await admin.getHtlc(artifacts.lockId);
    if (artifacts.tx) assert.ok(transaction, 'The expected transaction must already be signed.');
    if (artifacts.lockId) assert.ok(escrow, 'The expected escrow must already be signed.');
    let initialLength;
    node = await network.openReader(directory, value => { initialLength = value; });
    assert.equal(initialLength, 0);
    assert.equal(node.config.enableWallet, false);
    await waitFor('the fresh reader to sync from zero', async () => {
      await node.state.refresh();
      return node.getConfirmedLength() >= length && (await node.state.getCurrentEpoch() ?? -1n) >= epoch;
    }, { signal, timeout: 30_000 });
    assert.ok(length > 0);
    const nodes = [...network.nodes, node];
    const prefix = await admin.state.base.view.core.treeHash(length);
    const epochHash = await admin.state.getEpoch(epoch);
    const config = await admin.getConsensusConfig();
    for (const peer of nodes) {
      assert.deepEqual(await peer.state.base.view.core.treeHash(length), prefix);
      assert.deepEqual(await peer.state.getEpoch(epoch), epochHash);
      assert.deepEqual(await peer.getConsensusConfig(), config);
      for (const address of [admin.wallet.address, primary.wallet.address]) {
        assert.deepEqual(await peer.state.getNodeEntry(address), await admin.state.getNodeEntry(address));
      }
      if (transaction) assert.deepEqual((await peer.getConfirmedTxInfo(artifacts.tx))?.payload, transaction.payload);
      if (escrow) assert.deepEqual(await peer.getHtlc(artifacts.lockId), escrow);
    }
    return { initialLength, confirmedLength: node.getConfirmedLength(), comparedLength: length, epoch: epoch.toString(),
      hash: prefix.toString('hex'), nodes: nodes.length };
  } finally {
    try { await node?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

async function publication(ctx) {
  const { network, signal } = ctx;
  const fixture = new PrivateNetwork(network.directory, await generateWallet(), { peers: 2, warmWriters: false });
  let core;
  let suspended = false;
  try {
    await fixture.open();
    const { primary: requester } = fixture;
    const publisher = fixture.peer(2);
    assertPrivate(requester);
    assertPrivate(publisher);
    assert.equal(publisher.state.isIndexer(), false);
    assert.equal(await publisher.state.allowedToValidate(publisher.wallet.address), true);
    assert.equal((await requester.state.getNodeEntry(publisher.wallet.address)).isWriter, true);
    assert.equal(requester.state.isWritable(), false);
    await requester.network.swarm.suspend();
    suspended = true;
    core = requester.state.base.store.get({ key: publisher.state.writingKey, active: false });
    await core.ready();
    assert.equal(core.manifest, null, 'The requester must start without the ordinary validator’s writer manifest.');

    const request = await applyStateMessageFactory(requester.wallet, requester.config).buildPartialBootstrapDeploymentMessage(
      requester.wallet.address, randomBytes(32), randomBytes(32), await requester.state.getIndexerSequenceState(), 'json',
    );
    const normalized = normalizeMessageByOperationType(request, requester.config);
    const { address, bdo: { tx, txv, bs, ic, in: nonce, is: signature } } = normalized;
    const complete = encodeApplyOperation(await applyStateMessageFactory(publisher.wallet, publisher.config)
      .buildCompleteBootstrapDeploymentMessage(address, tx, txv, bs, ic, nonce, signature));
    await ctx.spend(fee);
    const hash = request.bdo.tx;
    const [{ proof, timestamp, proofError }] = await publisher.state.appendWithProofOfPublication([complete], [hash]);
    assert.ok(proof, proofError ?? 'The ordinary validator did not generate a publication proof.');
    const response = await networkMessageFactory(publisher.wallet, publisher.config).buildBroadcastTransactionResponse(
      generateUUID(), NETWORK_CAPABILITIES, NetworkResultCode.RESULT_CODE_OK, proof, timestamp.getTime(),
    );
    const verify = new V1BroadcastTransactionResponse(requester.state, requester.config);
    const pending = { requestType: NetworkOperationType.BROADCAST_TRANSACTION_REQUEST,
      requestedTo: publisher.wallet.publicKey.toString('hex'), requestTxData: encodeApplyOperation(normalized) };
    let rejected;
    try {
      assert.equal(await verify.validate(response, { remotePublicKey: publisher.wallet.publicKey }, pending), true);
    } catch (error) {
      if (error.message !== 'Proof of publication verification failed') throw error;
      rejected = error.message;
    }
    assert.equal(core.manifest, null, 'The verification must finish before the writer manifest replicates.');
    await requester.network.swarm.resume();
    suspended = false;
    await fixture.confirmed(hash, { signal, timeout: 30_000 });
    assert.deepEqual((await requester.getConfirmedTxInfo(hash)).payload, complete);
    return { tx: hash, ordinaryValidator: true, manifestPresentAtVerification: false, signedAfterReconnect: true,
      ...(rejected && { ok: false, publicationRejected: true, message: rejected }) };
  } finally {
    try {
      await core?.close();
      if (suspended) await fixture.primary.network.swarm.resume();
    } finally { await fixture.close(); }
  }
}

export const publicationRepro = [
  'Start the Challenge with a fresh private data directory and run network up 3.',
  'Run mission run validator-publication and wait for the result in mission list.',
  'The mission signs a deployment through a registered ordinary validator while the requester has its signed role but no local copy of its writer manifest.',
  'Beta.4 refuses the valid V1 publication proof. The deployment itself becomes signed once the requester reconnects.',
].join('\n');

export const networkMissions = [
  { id: 'fresh-sync', area: 'network', label: 'Sync a fresh reader from zero', seconds: 50, tnk: '0', writes: 0, peers: 1,
    passRule: 'A walletless reader starting at zero reaches the signed ledger and matches the other private nodes.', run: freshSync },
  { id: 'validator-publication', area: 'network', label: 'Verify an ordinary validator’s first publication', seconds: 65, tnk: '0.03',
    writes: 1, peers: 1, run: publication,
    passRule: 'The requester verifies a valid V1 response before its local store has replicated the registered validator’s manifest.',
    finding: {
      title: 'Beta.4 rejects a valid ordinary-validator publication before its manifest syncs',
      steps: publicationRepro,
    } },
];
