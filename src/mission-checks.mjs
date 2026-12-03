import assert from 'node:assert/strict';
import { bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { testnetFee } from './mission-network.mjs';
import { amountInUnits } from './rails.mjs';

export const amount = '0.1';
export const principal = amountInUnits(amount);
export const fee = amountInUnits(testnetFee);

export async function snapshot(network, { lockId, signal } = {}) {
  if (network.target === 'testnet') {
    const node = network.primary;
    const accounts = new Map(await Promise.all(network.wallets.map(async ({ address }) =>
      [address, await node.state.getNodeEntry(address)])));
    const escrow = lockId ? await node.getHtlc(lockId) : null;
    signal?.throwIfAborted();
    return snapshotValues(accounts, escrow);
  }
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
  return snapshotValues(accounts, views[0].escrow);
}

function snapshotValues(accounts, escrow) {
  const locked = escrow?.status === 'PENDING' ? BigInt(escrow.amount) + BigInt(escrow.additionalFeeAmount) : 0n;
  const total = [...accounts.values()].reduce((sum, entry) =>
    entry ? sum + bufferToBigInt(entry.balance) + bufferToBigInt(entry.stakedBalance) : sum, locked);
  return { accounts, escrow, total };
}

export function balance(view, address) {
  const entry = view.accounts.get(address);
  return entry ? bufferToBigInt(entry.balance) : 0n;
}

export function checkBurn(before, after) {
  assert.equal(before.total - after.total, fee / 4n, 'The total TNK change must equal the burned network fee.');
}

export async function rpcSuccess(ctx, route, payload) {
  const { network, signal } = ctx;
  const response = await network.submitRpc(route, payload, signal);
  assert.equal(response.status, 200,
    'MSB RPC did not accept ' + route.replace(/[a-f0-9]{64}/g, '{id}') + ': ' + (response.body?.error ?? response.status));
  const result = response.body?.result;
  assert.ok(result && /^[a-f0-9]{64}$/.test(result.tx) &&
    Number.isSafeInteger(result.signedLength) && Number.isSafeInteger(result.unsignedLength) &&
    typeof result.message === 'string', 'The MSB RPC success response has unexpected fields.');
  // A submitted transaction may still settle when the operator stops a mission.
  await network.confirmed(result.tx);
  signal?.throwIfAborted();
  return result.tx;
}

export async function rpcRejected(ctx, route, payload, reason, tx) {
  await ctx.spend(0n);
  const response = await ctx.network.submitRpc(route, payload, ctx.signal);
  assert.equal(response.status, 400, 'MSB RPC must reject ' + route.replace(/[a-f0-9]{64}/g, '{id}') + ': ' + (response.body?.error ?? response.status));
  assert.match(response.body?.error ?? '', reason);
  for (const node of ctx.network.nodes) assert.equal(await node.getConfirmedTxInfo(tx), null);
  return response.status;
}

