import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { uint64ToBuffer } from 'trac-msb/src/utils/buffer.js';
import { normalizeDecodedPayloadForJson } from 'trac-msb/src/utils/normalizers.js';
import { amountInUnits, assertPrivate, waitFor } from './rails.mjs';

export async function readyValidator(node, signal) {
  assertPrivate(node);
  await waitFor('a private validator connection',
    () => node.network.validatorConnectionManager.connectionCount() > 0, { signal });
}

export async function transfer(network, { from, to, amount }, signal) {
  const node = network.peer(from);
  assertPrivate(node);
  amountInUnits(amount);
  await readyValidator(node, signal);
  const prepared = await node.prepareTransferOperation(to, amount);
  signal?.throwIfAborted();
  const tx = await node.submitPreparedTransferOperation(prepared);
  await network.confirmed(tx);
  signal?.throwIfAborted();
  return { tx };
}

function hashHex(value, name) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) {
    throw new Error('Enter a 32-byte hexadecimal ' + name + '.');
  }
  return value.toLowerCase();
}

export async function lockPayload(node, { amount, claimAddress, refundAddress = node.wallet.address, hashLock, refundEpoch }) {
  assertPrivate(node);
  const { address, publicKey } = node.wallet;
  if (typeof refundEpoch !== 'string' || !/^\d{1,20}$/.test(refundEpoch) || BigInt(refundEpoch) > 0xffffffffffffffffn) {
    throw new Error('Enter the refund epoch as a non-negative integer.');
  }
  const factory = applyStateMessageFactory(node.wallet, node.config);
  return factory.buildPartialHtlcLockOperationMessage(address, await node.state.getIndexerSequenceState(), {
    amount: bigIntTo16ByteBuffer(amountInUnits(amount)), feeAmount: Buffer.alloc(16), claimAddress, refundAddress,
    hashLock: hashHex(hashLock, 'hash lock'), refundEpoch: uint64ToBuffer(BigInt(refundEpoch)),
    signerSet: [publicKey], threshold: 1,
  }, 'json');
}

export async function settlementPayload(node, { lockId, preimage }, kind) {
  assertPrivate(node);
  lockId = hashHex(lockId, 'lock ID');
  const { address } = node.wallet;
  const validity = await node.state.getIndexerSequenceState();
  const factory = applyStateMessageFactory(node.wallet, node.config);
  if (kind === 'refund') return factory.buildPartialHtlcRefundOperationMessage(address, validity, lockId, 'json');
  const payload = await factory.buildPartialHtlcClaimOperationMessage(address, validity, lockId, hashHex(preimage, 'preimage'));
  return normalizeDecodedPayloadForJson(payload, node.config);
}

export async function htlc(network, kind, args, signal) {
  const node = network.peer(args.from);
  assertPrivate(node);
  await readyValidator(node, signal);
  const payload = kind === 'lock' ? await lockPayload(node, args) : await settlementPayload(node, args, kind);
  const method = { lock: 'htlcLock', claim: 'htlcClaim', refund: 'htlcRefund' }[kind];
  const { tx } = await node[method](payload);
  await network.confirmed(tx, { signal });
  return { tx };
}
