import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { amount, balance, checkBurn, fee, principal, rpcRejected, rpcSuccess, snapshot } from './mission-checks.mjs';
import { confirmationMs, epochMs } from './testnet-transport.mjs';
import { amountInUnits } from './rails.mjs';
import { lockPayload, readyValidator, settlementPayload, testnetLockPayload, testnetSettlementPayload } from './transactions.mjs';
import { generateWallet } from './wallet.mjs';

const generic = '/v1/broadcast-transaction';
const dedicated = '/v1/htlc';
const appFee = '0.02';
const surcharge = amountInUnits(appFee);

const live = network => network.target === 'testnet';
const wallet = (network, index) => live(network) ? network.peer(index) : network.peer(index).wallet;
const nodeCount = network => live(network) ? 1 : network.nodes.length;
const settlementRoute = (lock, kind) => lock.route === generic ? generic : dedicated + '/' + lock.id + '/' + kind;

async function setup(ctx, options = {}) {
  const { network, signal } = ctx;
  const node = network.primary;
  const locker = node.wallet.address;
  const claimant = wallet(network, 2).address;
  const preimage = randomBytes(32).toString('hex');
  const refundEpoch = BigInt(await node.getCurrentEpoch()) + 3n;
  const { route = dedicated, ...extra } = options;
  const terms = {
    amount, claimAddress: claimant, hashLock: createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex'),
    refundEpoch: refundEpoch.toString(), ...extra,
  };
  if (!live(network)) await readyValidator(node, signal);
  const payload = live(network) ? await testnetLockPayload(node, terms) : await lockPayload(node, terms);
  return { payload, id: payload.hlo.tx, locker, claimant, preimage, refundEpoch, route, terms };
}

async function confirmLock(ctx, lock) {
  const { network, signal } = ctx;
  const { id, locker, route, payload, terms } = lock;
  const extra = terms.appFee ? amountInUnits(terms.appFee) : 0n;
  const before = await snapshot(network, { signal });
  await ctx.spend(principal + fee + extra);
  const tx = live(network) ? (await network.lock(terms, signal, payload)).tx : await rpcSuccess(ctx, route, payload);
  assert.equal(tx, id);
  const locked = await snapshot(network, { lockId: id, signal });
  assert.equal(locked.escrow?.status, 'PENDING');
  assert.equal(locked.escrow.amount, principal.toString());
  assert.equal(locked.escrow.additionalFeeAmount, extra.toString());
  assert.equal(locked.escrow.additionalFeeRecipientAddress, terms.feeRecipient ?? null);
  assert.equal(balance(before, locker) - balance(locked, locker), principal + extra + fee,
    'The locker pays the principal, application fee and network fee.');
  const validator = (await network.primary.getTxDetails(id)).hlo.va;
  if (!live(network)) {
    assert.equal(balance(locked, validator) - balance(before, validator), fee * 3n / 4n,
      'The validator receives 75% of the network fee.');
    checkBurn(before, locked);
  } else {
    assert.ok(validator && validator !== locker, 'The signed lock identifies its publishing validator.');
    assert.equal(before.total - locked.total, fee - (before.accounts.has(validator) ? fee * 3n / 4n : 0n));
  }
  if (terms.feeRecipient && terms.feeRecipient !== validator && terms.feeRecipient !== locker) {
    assert.equal(balance(locked, terms.feeRecipient), balance(before, terms.feeRecipient));
  }
  const path = dedicated + '/' + id;
  const rpc = live(network) ? await network.rpcGet(path, signal)
    : await fetch(network.rpc.url + path, { redirect: 'error', signal });
  assert.equal(rpc.status, 200);
  const actual = (live(network) ? rpc.body : await rpc.json()).htlc;
  assert.deepEqual(actual, locked.escrow);
  ctx.artifacts.lockId = id;
  return locked;
}

async function prepareSettlement(ctx, lock, kind, from) {
  const { id: lockId, preimage } = lock;
  const { network } = ctx;
  return live(network) ? testnetSettlementPayload(network.primary, { lockId, preimage }, kind, wallet(network, from))
    : settlementPayload(network.peer(from), { lockId, preimage }, kind);
}

async function settle(ctx, lock, kind, { from, exact = false } = {}) {
  const { network, signal } = ctx;
  const locked = await snapshot(network, { lockId: lock.id, signal });
  await ctx.spend(0n);
  const beforeEpoch = await network.primary.getCurrentEpoch();
  if (exact) {
    assert.equal(BigInt(beforeEpoch), lock.refundEpoch, 'Submit the refund exactly at its deadline.');
    assert.equal(await network.primary.state.getCurrentEpochUnsigned(), lock.refundEpoch);
  }
  const tx = live(network) ? (await network.settlement(kind, { from, lockId: lock.id, preimage: lock.preimage }, signal)).tx
    : await rpcSuccess(ctx, settlementRoute(lock, kind), await prepareSettlement(ctx, lock, kind, from));
  const afterEpoch = await network.primary.getCurrentEpoch();
  if (exact && !live(network)) assert.equal(afterEpoch, beforeEpoch, 'Confirm the refund in its deadline epoch.');
  const final = await snapshot(network, { lockId: lock.id, signal });
  assert.equal(final.escrow?.status, kind === 'claim' ? 'CLAIMED' : 'REFUNDED');
  const extra = BigInt(locked.escrow.additionalFeeAmount);
  const recipient = kind === 'claim' ? locked.escrow.claimRecipientAddress : locked.escrow.refundRecipientAddress;
  const expected = new Map([[recipient, principal + (kind === 'refund' ? extra : 0n)]]);
  if (kind === 'claim' && extra) {
    const feeRecipient = locked.escrow.additionalFeeRecipientAddress;
    expected.set(feeRecipient, (expected.get(feeRecipient) ?? 0n) + extra);
  }
  for (const address of final.accounts.keys()) {
    assert.equal(balance(final, address) - balance(locked, address), expected.get(address) ?? 0n,
      'Only the documented settlement recipients receive TNK.');
  }
  assert.equal(final.total, locked.total, 'Settlement charges no new network fee.');
  assert.equal(final.escrow.metadata, locked.escrow.metadata, 'Settlement preserves signed metadata.');
  return { tx, beforeEpoch, afterEpoch };
}

async function rejectSettlement(ctx, lock, kind, reason, from) {
  const { network, signal } = ctx;
  const before = await snapshot(network, { lockId: lock.id, signal });
  const payload = await prepareSettlement(ctx, lock, kind, from);
  const status = live(network) ? await localRejection(network, payload, reason)
    : await rpcRejected(ctx, settlementRoute(lock, kind), payload, reason, payload[kind === 'claim' ? 'hco' : 'hro'].tx);
  assert.deepEqual(await snapshot(network, { lockId: lock.id, signal }), before, 'A refused settlement changed signed balances or escrow.');
  return status;
}

async function localRejection(network, payload, reason) {
  await assert.rejects(() => network.validate(payload, 'htlc'), reason);
  return 'rejected by the testnet node before sending';
}

async function waitForEpoch(ctx, epoch) {
  if (live(ctx.network)) return ctx.network.waitEpoch(epoch, ctx.signal);
  await ctx.network.sync('the refund epoch on every private node', async peer =>
    BigInt(await peer.getCurrentEpoch()) >= epoch, { signal: ctx.signal, timeout: 55_000 });
}

async function claim(ctx) {
  const lock = await setup(ctx);
  await confirmLock(ctx, lock);
  const { tx, beforeEpoch } = await settle(ctx, lock, 'claim');
  assert.ok(BigInt(beforeEpoch) < lock.refundEpoch);
  const duplicateStatus = await rejectSettlement(ctx, lock, 'claim', /already settled/i);
  return { lockId: lock.id, tx, refundEpoch: lock.refundEpoch.toString(), duplicateStatus, nodes: nodeCount(ctx.network) };
}

async function refund(ctx) {
  const lock = await setup(ctx);
  await confirmLock(ctx, lock);
  assert.ok(BigInt(await ctx.network.primary.getCurrentEpoch()) < lock.refundEpoch);
  const earlyStatus = await rejectSettlement(ctx, lock, 'refund', /refund epoch has not been reached/i);
  await waitForEpoch(ctx, lock.refundEpoch);
  const { tx, beforeEpoch } = await settle(ctx, lock, 'refund', { exact: true });
  const duplicateStatus = await rejectSettlement(ctx, lock, 'refund', /already settled/i);
  return { lockId: lock.id, tx, refundEpoch: lock.refundEpoch.toString(), submittedEpoch: beforeEpoch, earlyStatus,
    duplicateStatus, nodes: nodeCount(ctx.network) };
}

async function rejectLock(ctx, lock, payload, reason) {
  const { network, signal } = ctx;
  const before = await snapshot(network, { lockId: lock.id, signal });
  const status = live(network) ? await localRejection(network, payload, reason)
    : await rpcRejected(ctx, lock.route, payload, reason, lock.id);
  assert.deepEqual(await snapshot(network, { lockId: lock.id, signal }), before, 'A refused lock changed balances or created escrow.');
  return status;
}

async function multisig(ctx) {
  const lock = await setup(ctx, { cosigners: [wallet(ctx.network, 2), wallet(ctx.network, 3)] });
  const { payload } = lock;
  const { cs, th } = payload.hlo;
  const outsider = await generateWallet();
  const wrong = outsider.sign(Buffer.from(lock.id, 'hex')).toString('hex');
  const missing = await rejectLock(ctx, lock, { ...payload, hlo: { ...payload.hlo, cs: cs.slice(0, 1) } }, /schema|signature|threshold|invalid/i);
  const unordered = await rejectLock(ctx, lock, { ...payload, hlo: { ...payload.hlo, cs: cs.toReversed() } }, /cosigner signatures/i);
  const unauthorized = await rejectLock(ctx, lock, { ...payload, hlo: { ...payload.hlo, cs: [wrong, cs[1]] } }, /cosigner signatures/i);
  await confirmLock(ctx, lock);
  const { tx } = await settle(ctx, lock, 'claim');
  return { lockId: lock.id, tx, threshold: th, missing, unordered, unauthorized };
}

async function metadata(ctx) {
  const empty = await setup(ctx);
  const unsigned = await rejectLock(ctx, empty,
    { ...empty.payload, hlo: { ...empty.payload.hlo, md: '00' } }, /hash|signature|regenerated transaction/i);
  const bytes = Buffer.alloc(1024);
  const cosigners = await Promise.all(Array.from({ length: 7 }, () => generateWallet()));
  const lock = await setup(ctx, { metadata: bytes, cosigners });
  const metadataHex = bytes.toString('hex');
  const altered = await rejectLock(ctx, lock, { ...lock.payload, hlo: { ...lock.payload.hlo, md: '01' + metadataHex.slice(2) } },
    /hash|signature|regenerated transaction/i);
  const oversized = await rejectLock(ctx, lock, { ...lock.payload, hlo: { ...lock.payload.hlo, md: metadataHex + '00' } }, /schema|1024|length|metadata|invalid/i);
  const emptyStatus = await rejectLock(ctx, lock, { ...lock.payload, hlo: { ...lock.payload.hlo, md: '' } }, /schema|hash|length|metadata|invalid/i);
  const signed = await confirmLock(ctx, lock);
  assert.equal(signed.escrow.metadata, metadataHex);
  const { tx } = await settle(ctx, lock, 'claim');
  const small = await setup(ctx, { metadata: Buffer.from([0xff]) });
  assert.equal((await confirmLock(ctx, small)).escrow.metadata, 'ff');
  await settle(ctx, small, 'claim');
  return { lockId: lock.id, tx, metadataBytes: bytes.length, signers: 8, unsigned, altered, oversized, emptyStatus, minimumBytes: 1 };
}

async function fees(ctx) {
  const recipients = { appFee, refundAddress: wallet(ctx.network, 2).address, feeRecipient: wallet(ctx.network, 3).address };
  const claimLock = await setup(ctx, recipients);
  await confirmLock(ctx, claimLock);
  const claimTx = (await settle(ctx, claimLock, 'claim')).tx;
  const refundLock = await setup(ctx, recipients);
  await confirmLock(ctx, refundLock);
  await waitForEpoch(ctx, refundLock.refundEpoch + 1n);
  const lateClaim = await rejectSettlement(ctx, refundLock, 'claim', /claim window has expired/i);
  const refund = await settle(ctx, refundLock, 'refund');
  assert.ok(BigInt(refund.beforeEpoch) > refundLock.refundEpoch);
  return { applicationFee: appFee, claimTx, refundTx: refund.tx, lateClaim, refundEpoch: refundLock.refundEpoch.toString(),
    refundSubmittedEpoch: refund.beforeEpoch };
}

async function broadcast(ctx) {
  const claimLock = await setup(ctx, { route: generic });
  await confirmLock(ctx, claimLock);
  const claimTx = (await settle(ctx, claimLock, 'claim')).tx;
  const refundLock = await setup(ctx, { route: generic });
  await confirmLock(ctx, refundLock);
  await waitForEpoch(ctx, refundLock.refundEpoch);
  const refundTx = (await settle(ctx, refundLock, 'refund', { exact: true })).tx;
  return { route: generic, claimLock: claimLock.id, claimTx, refundLock: refundLock.id, refundTx };
}

export const htlcMissions = [
  { id: 'htlc-claim', label: 'Claim escrow once before the deadline', seconds: 45, tnk: '0.13', writes: 3, peers: 2,
    passRule: 'The claimant receives the principal before the deadline. A freshly signed second claim is refused.', run: claim },
  { id: 'htlc-refund', label: 'Refund escrow once in the deadline epoch', seconds: 85, tnk: '0.13', writes: 4, peers: 2,
    passRule: 'Early refund is refused, refund in the deadline epoch is confirmed, and a second refund is refused.', run: refund },
  { id: 'htlc-multisig', label: 'Authorize an escrow with multiple signers', seconds: 45, tnk: '0.13', writes: 5, peers: 3,
    passRule: 'Only the locker and its listed, ordered cosigners can meet the signature threshold.', run: multisig },
  { id: 'htlc-metadata', label: 'Verify signed metadata and byte limits', seconds: 50, tnk: '0.26', writes: 8, peers: 2,
    passRule: 'Signed metadata of 1 or 1024 bytes survives settlement. Empty, oversized, altered and unsigned additions are refused.', run: metadata },
  { id: 'htlc-app-fees', label: 'Distribute an application fee and reject a late claim', seconds: 85, tnk: '0.30', writes: 5, peers: 3,
    passRule: 'The locker funds the surcharge, claim pays it to the fee recipient, refund returns it to the refund recipient, and a claim after the deadline is refused.', run: fees },
  { id: 'htlc-broadcast', label: 'Broadcast lock, claim and refund through generic RPC', seconds: 80, tnk: '0.26', writes: 4, peers: 2,
    passRule: 'The generic RPC accepts signed lock, claim and refund operations with the same state transitions as the dedicated endpoints.', run: broadcast },
].map((entry, index) => {
  const [fees, temporary, confirmations, epochs] = [
    ['0.06', '0.10', 3, 0],
    ['0.03', '0.10', 2, 4],
    ['0.06', '0.10', 3, 0],
    ['0.09', '0.20', 5, 0],
    ['0.15', '0.24', 7, 5],
    ['0.09', '0.20', 5, 4],
  ][index];
  return { ...entry, area: 'htlc', testnet: true, testnetBudget: { fees, temporary },
    testnetSeconds: config => Math.ceil((confirmationMs(config) * confirmations + epochMs(config) * epochs) / 1000) };
});
