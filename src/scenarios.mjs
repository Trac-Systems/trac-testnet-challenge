import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { checkEndpoints } from './endpoints.mjs';
import { amountInUnits, tnk, waitFor } from './rails.mjs';
import { lockPayload, readyValidator, settlementPayload, transfer } from './transactions.mjs';

const amount = '0.1';
const principal = amountInUnits(amount);
const fee = amountInUnits('0.03');

async function snapshot(network, { lockId, signal } = {}) {
  const addresses = network.nodes.map(node => node.wallet.address);
  const views = await Promise.all(network.nodes.map(async node => ({
    accounts: await Promise.all(addresses.map(address => node.state.getNodeEntry(address))),
    escrow: lockId ? await node.getHtlc(lockId) : null,
  })));
  signal?.throwIfAborted();
  const length = Math.min(...network.nodes.map(node => node.getConfirmedLength()));
  const hashes = await Promise.all(network.nodes.map(node => node.state.base.view.core.treeHash(length)));
  assert.ok(length > 0 && hashes.every(hash => hash.equals(hashes[0])),
    'Private nodes disagree on the signed view hash.');
  for (const view of views.slice(1)) {
    assert.deepEqual(view.accounts, views[0].accounts, 'Private nodes disagree on signed account state.');
    assert.deepEqual(view.escrow, views[0].escrow, 'Private nodes disagree on signed escrow state.');
  }
  const accounts = new Map(addresses.map((address, i) => [address, views[0].accounts[i]]));
  const escrow = views[0].escrow;
  const locked = escrow?.status === 'PENDING' ? BigInt(escrow.amount) + BigInt(escrow.additionalFeeAmount) : 0n;
  const total = [...accounts.values()].reduce((sum, entry) =>
    sum + bufferToBigInt(entry.balance) + bufferToBigInt(entry.stakedBalance), locked);
  return { accounts, escrow, total };
}

function balance(view, address) {
  return bufferToBigInt(view.accounts.get(address).balance);
}

function checkBurn(before, after) {
  assert.equal(before.total - after.total, fee / 4n, 'The total TNK change must equal the burned network fee.');
}

async function rpcSuccess(ctx, route, payload) {
  const { network, signal } = ctx;
  const response = await network.submitRpc(route, payload, signal);
  assert.equal(response.status, 200, 'MSB RPC did not accept ' + route.replace(/[a-f0-9]{64}/g, '{id}') + '.');
  const result = response.body?.result;
  assert.ok(result && /^[a-f0-9]{64}$/.test(result.tx) &&
    Number.isSafeInteger(result.signedLength) && Number.isSafeInteger(result.unsignedLength) &&
    typeof result.message === 'string', 'The MSB RPC success response has unexpected fields.');
  // A submitted transaction may still settle when the operator stops a mission.
  await network.confirmed(result.tx);
  signal?.throwIfAborted();
  return result.tx;
}

async function transfers(ctx) {
  const { network, signal } = ctx;
  const node = network.primary;
  const sender = node.wallet.address;
  const receiver = network.peer(2).wallet.address;
  assert.equal(node.handleGetFee(), fee, 'MSB exposes a 0.03 TNK network fee.');
  const before = await snapshot(network, { signal });
  await ctx.spend(principal + fee);
  await readyValidator(node, signal);
  const { payload } = await node.prepareTransferOperation(receiver, amount);
  const tx = await rpcSuccess(ctx, '/v1/broadcast-transaction', payload);
  const after = await snapshot(network, { signal });
  const validator = (await node.getTxDetails(tx)).tro.va;
  assert.equal(balance(before, sender) - balance(after, sender), principal + fee, 'Transfer debit differs from amount plus fee.');
  assert.equal(balance(after, receiver) - balance(before, receiver), principal + (validator === receiver ? fee * 3n / 4n : 0n),
    'Transfer credit differs from amount and any validator reward.');
  checkBurn(before, after);

  await ctx.spend(fee);
  const self = await transfer(network, { to: sender, amount }, signal);
  const final = await snapshot(network, { signal });
  assert.equal(balance(after, sender) - balance(final, sender), fee, 'A self-transfer must cost exactly the network fee.');
  checkBurn(after, final);
  ctx.artifacts.tx = tx;
  return { tx, self: self.tx, fee: tnk(fee), burned: tnk(fee / 2n), nodes: network.nodes.length };
}

async function escrowScenario(ctx, kind) {
  const { network, signal } = ctx;
  const node = network.primary;
  const locker = node.wallet.address;
  const claimant = network.peer(2).wallet.address;
  const preimage = randomBytes(32);
  try {
    const refundEpoch = BigInt(await node.getCurrentEpoch()) + 3n;
    const before = await snapshot(network, { signal });
    await ctx.spend(principal + fee);
    await readyValidator(node, signal);
    const payload = await lockPayload(node, {
      amount, claimAddress: claimant, hashLock: createHash('sha256').update(preimage).digest('hex'),
      refundEpoch: refundEpoch.toString(),
    });
    const lockId = await rpcSuccess(ctx, '/v1/htlc', payload);
    const locked = await snapshot(network, { lockId, signal });
    assert.ok(locked.escrow?.status === 'PENDING' && locked.escrow.amount === principal.toString(),
      'The confirmed escrow has unexpected lock terms.');
    assert.equal(balance(before, locker) - balance(locked, locker), principal + fee,
      'The locker must fund the escrow and pay the network fee.');
    checkBurn(before, locked);

    const path = '/v1/htlc/' + lockId + '/' + kind;
    let earlyStatus;
    if (kind === 'refund') {
      assert.ok(BigInt(await node.getCurrentEpoch()) < refundEpoch, 'The early refund check requires an open deadline.');
      await ctx.spend(0n);
      const early = await network.submitRpc(path, await settlementPayload(node, { lockId }, kind), signal);
      assert.ok(early.status === 400 && /refund epoch has not been reached/i.test(early.body?.error),
        'Early refund must return HTTP 400 with the refund deadline reason.');
      earlyStatus = early.status;
      assert.deepEqual(await snapshot(network, { lockId, signal }), locked, 'An early refund changed the signed escrow or balances.');
      await network.sync('the refund epoch on every private node', async peer =>
        BigInt(await peer.getCurrentEpoch()) >= refundEpoch, { signal, timeout: 60_000 });
    }

    await ctx.spend(0n);
    const settlement = await settlementPayload(node, { lockId, preimage: preimage.toString('hex') }, kind);
    const tx = await rpcSuccess(ctx, path, settlement);
    const final = await snapshot(network, { lockId, signal });
    assert.equal(final.escrow?.status, kind === 'claim' ? 'CLAIMED' : 'REFUNDED', 'The escrow did not settle.');
    const beneficiary = kind === 'claim' ? claimant : locker;
    assert.equal(balance(final, beneficiary) - balance(locked, beneficiary), principal, 'The beneficiary must receive the escrow principal.');
    assert.equal(final.total, locked.total, 'Escrow settlement must conserve TNK and charge no new network fee.');
    ctx.artifacts.lockId = lockId;
    return { lockId, tx, refundEpoch: refundEpoch.toString(), ...(earlyStatus && { earlyStatus }), nodes: network.nodes.length };
  } finally {
    preimage.fill(0);
  }
}

async function epochs({ network, signal }) {
  const start = BigInt(await network.primary.getCurrentEpoch());
  const next = start + 1n;
  const began = performance.now();
  await waitFor('the next epoch on every private node', async () => {
    const values = await Promise.all(network.nodes.map(node => node.state.getCurrentEpoch()));
    return values.every(value => value !== null && value >= next);
  }, { signal, timeout: network.epochInterval * 3 + 5_000 });
  const hashes = await Promise.all(network.nodes.map(node => node.state.getEpoch(next)));
  assert.ok(Buffer.isBuffer(hashes[0]) && hashes.every(hash => hash?.equals(hashes[0])),
    'Private nodes disagree on the next signed epoch.');
  return { start: start.toString(), next: next.toString(), elapsedMs: Math.round(performance.now() - began) };
}

async function endpoints({ network, artifacts, signal }) {
  const result = await checkEndpoints(network.primary, network.rpc,
    { address: network.primary.wallet.address, ...artifacts, signal });
  const mismatches = result.rows.filter(row => row.state === 'fail');
  return { ...result, ...(mismatches.length && { message: 'RPC mismatch at ' + mismatches.map(row => row.endpoint).join(', ') + '.' }) };
}

export const scenarios = [
  { id: 'transfers', area: 'transactions', label: 'Transfer and self-transfer', seconds: 45, tnk: '0.16', writes: 2, peers: 2, run: transfers },
  { id: 'htlc-claim', area: 'htlc', label: 'Lock and claim escrow before the deadline', seconds: 45, tnk: '0.13', writes: 2, peers: 2, run: ctx => escrowScenario(ctx, 'claim') },
  { id: 'htlc-refund', area: 'htlc', label: 'Reject early refund and settle after the deadline', seconds: 90, tnk: '0.13', writes: 3, peers: 2, run: ctx => escrowScenario(ctx, 'refund') },
  { id: 'endpoints', area: 'endpoints', label: 'Compare RPC responses with signed state', seconds: 45, tnk: '0', writes: 0, peers: 1, run: endpoints },
  { id: 'epochs', area: 'epochs', label: 'Confirm signed epoch progress across peers', seconds: 45, tnk: '0', writes: 0, peers: 1, run: epochs },
];
