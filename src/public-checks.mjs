import assert from 'node:assert/strict';
import { bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { checkEndpoints } from './endpoints.mjs';
import { signedEpoch } from './epoch-missions.mjs';
import { amount, balance, fee, principal, snapshot } from './mission-checks.mjs';
import { amountInUnits, tnk } from './rails.mjs';
import { TestnetMissionBlocked } from './testnet-missions.mjs';
import { confirmationMs, epochMs, resultCodes } from './testnet-transport.mjs';

export async function testnetTransfers({ network, artifacts, signal }) {
  const sender = network.primary.wallet.address;
  const receiver = network.peer(2).address;
  const before = await snapshot(network);
  const { tx, details } = await network.transfer({ to: receiver, amount }, signal);
  const after = await snapshot(network);
  const validator = details.tro.va;
  assert.ok(validator, 'The signed transfer identifies the publishing validator.');
  const reward = validator === receiver ? fee * 3n / 4n : 0n;
  assert.equal(balance(before, sender) - balance(after, sender), principal + fee);
  assert.equal(balance(after, receiver) - balance(before, receiver), principal + reward);
  assert.equal(before.total - after.total, fee - reward);
  const self = await network.transfer({ to: sender, amount }, signal);
  const final = await snapshot(network);
  assert.equal(balance(after, sender) - balance(final, sender), fee, 'A self-transfer must cost exactly the network fee.');
  artifacts.tx = tx;
  return { tx, self: self.tx, fee: tnk(fee) };
}

export async function testnetInsufficient({ network, signal }) {
  const node = network.primary;
  const available = await network.balance(node.wallet.address);
  await assert.rejects(() => node.prepareTransferOperation(network.peer(2).address, tnk(available)), /insufficient balance for transfer/i);
  const result = await network.insufficient(signal);
  assert.equal(result.resultCode, resultCodes.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE);
  assert.equal(result.details, undefined, 'A refused transfer must have no signed transaction.');
  assert.equal(await node.getConfirmedTxInfo(result.tx), null, 'A refused transfer must have no signed transaction.');
  assert.equal(await network.balance(network.peer(2).address), amountInUnits(result.amount));
  assert.equal(await network.balance(node.wallet.address), available - amountInUnits(result.amount) - fee);
  return { tx: result.tx, amount: result.amount, resultCode: result.resultCode };
}

export async function testnetEndpoints({ network, artifacts, signal }) {
  const node = network.primary;
  const end = node.getConfirmedLength();
  const recent = artifacts.tx ? undefined : await node.getTxHashes(Math.max(0, end - 10), end);
  return checkEndpoints(node, network.rpc(), {
    address: node.wallet.address, tx: artifacts.tx ?? recent?.hashes.at(-1)?.hash,
    lockId: artifacts.lockId, signal, fetcher: network.fetcher,
  });
}

export async function testnetEpochs({ network, signal }) {
  const node = network.primary;
  const intervalMs = node.config.epochInterval;
  const start = BigInt(await node.getCurrentEpoch()) + 1n;
  await network.waitEpoch(start, signal);
  const began = performance.now();
  await network.waitEpoch(start + 1n, signal);
  const next = start + 1n;
  const elapsedMs = Math.round(performance.now() - began);
  const { hash } = await signedEpoch([node], next, signal, confirmationMs(node.config));
  assert.ok(elapsedMs >= intervalMs * 0.8 && elapsedMs <= 2 * epochMs(node.config),
    'Signed epoch interval was ' + elapsedMs + ' ms with ' + intervalMs + ' ms configured.');
  return { start: start.toString(), next: next.toString(), hash, elapsedMs, intervalMs };
}

export async function testnetValidatorReady(node) {
  const role = await node.state.getNodeEntry(node.wallet.address);
  if (!role?.isWhitelisted || role.isWriter || role.isIndexer) {
    throw new TestnetMissionBlocked('Use a whitelisted wallet that is not already a validator.');
  }
}

export async function testnetValidator({ network, artifacts, signal }) {
  const node = network.primary;
  const address = node.wallet.address;
  const join = await network.validator(true, signal);
  await network.waitForWriter(signal);
  const entry = await node.state.getNodeEntry(address);
  assert.ok(entry.isWriter && !entry.isIndexer);
  const helper = network.peer(2);
  const publication = await network.transfer({ from: 2, to: helper.address, amount }, signal, { publication: true });
  assert.equal(publication.details.tro.va, address, 'The new validator must publish the signed transfer.');
  const before = await network.balance(address);
  const leave = await network.validator(false, signal);
  const after = await node.state.getNodeEntry(address);
  assert.equal(after.isWriter, false);
  assert.equal(bufferToBigInt(after.stakedBalance), 0n);
  assert.equal(bufferToBigInt(after.balance) - before, bufferToBigInt(entry.stakedBalance) - fee, 'Leaving returns the stake minus the exit fee.');
  artifacts.tx = publication.tx;
  return { join: join.tx, publication: publication.tx, leave: leave.tx, stakeReturned: tnk(bufferToBigInt(entry.stakedBalance)) };
}
