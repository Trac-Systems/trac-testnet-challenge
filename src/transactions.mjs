import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { addressToBuffer } from 'trac-msb/src/core/state/utils/address.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { uint64ToBuffer } from 'trac-msb/src/utils/buffer.js';
import { createHtlcLockSigningMessage } from 'trac-msb/src/utils/htlcLock.js';
import { normalizeDecodedPayloadForJson } from 'trac-msb/src/utils/normalizers.js';
import { amountInUnits, assertPrivate, assertTestnetWriter, waitFor } from './rails.mjs';

const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));
const { blake3 } = fromMsb('trac-crypto-api').hash;

export async function readyValidator(node, signal) {
  assertPrivate(node);
  await waitFor('a private validator connection',
    () => node.network.validatorConnectionManager.connectionCount() > 0, { signal });
}

export async function transfer(network, { from, to, amount }, signal) {
  const node = network.peer(from);
  const prepared = await prepareTransfer(node, { to, amount }, signal);
  return sendPreparedTransfer(network, node, prepared, signal);
}

export async function prepareTransfer(node, { to, amount }, signal) {
  assertPrivate(node);
  amountInUnits(amount);
  await readyValidator(node, signal);
  return node.prepareTransferOperation(to, amount);
}

export async function sendPreparedTransfer(network, node, prepared, signal) {
  assertPrivate(node);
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

export async function lockPayload(node, args) {
  assertPrivate(node);
  return buildLockPayload(node, args, node.wallet);
}

export async function testnetLockPayload(node, args, wallet = node.wallet) {
  assertTestnetWriter(node);
  return buildLockPayload(node, args, wallet);
}

async function buildLockPayload(node, {
  amount, claimAddress, refundAddress = node.wallet.address, hashLock, refundEpoch, metadata,
  appFee = '0', feeRecipient, cosigners = [],
}, wallet) {
  const { address, publicKey } = wallet;
  if (typeof refundEpoch !== 'string' || !/^\d{1,20}$/.test(refundEpoch) || BigInt(refundEpoch) > 0xffffffffffffffffn) {
    throw new Error('Enter the refund epoch as a non-negative integer.');
  }
  const factory = applyStateMessageFactory(wallet, node.config);
  const txv = await node.state.getIndexerSequenceState();
  const lock = {
    amount: bigIntTo16ByteBuffer(amountInUnits(amount)), feeAmount: bigIntTo16ByteBuffer(amountInUnits(appFee, { allowZero: true })),
    claimAddress, refundAddress, feeRecipient, metadata,
    hashLock: Buffer.from(hashHex(hashLock, 'hash lock'), 'hex'), refundEpoch: uint64ToBuffer(BigInt(refundEpoch)),
    signerSet: [publicKey], threshold: 1,
  };
  if (cosigners.length) {
    const ordered = [...cosigners].sort((a, b) => Buffer.compare(a.publicKey, b.publicKey));
    lock.signerSet.push(...ordered.map(signer => signer.publicKey));
    lock.threshold = lock.signerSet.length;
    lock.nonce = randomBytes(32);
    const addressBytes = value => addressToBuffer(value, node.config.addressPrefix);
    const message = createHtlcLockSigningMessage(node.config.networkId, addressBytes(address), {
      txv, ca: addressBytes(claimAddress), ra: addressBytes(refundAddress), am: lock.amount, fa: lock.feeAmount,
      ...(feeRecipient && { fr: addressBytes(feeRecipient) }), hl: lock.hashLock, re: lock.refundEpoch,
      ...(metadata !== undefined && { md: metadata }), ss: lock.signerSet, th: Buffer.from([lock.threshold]), in: lock.nonce,
    });
    const hash = await blake3(message);
    lock.cosignerSignatures = ordered.map(signer => signer.sign(hash));
  }
  return factory.buildPartialHtlcLockOperationMessage(address, txv, lock, 'json');
}

export async function settlementPayload(node, args, kind) {
  assertPrivate(node);
  return buildSettlementPayload(node, args, kind, node.wallet);
}

export async function testnetSettlementPayload(node, args, kind, wallet = node.wallet) {
  assertTestnetWriter(node);
  return buildSettlementPayload(node, args, kind, wallet);
}

async function buildSettlementPayload(node, { lockId, preimage }, kind, wallet) {
  lockId = hashHex(lockId, 'lock ID');
  const { address } = wallet;
  const validity = await node.state.getIndexerSequenceState();
  const factory = applyStateMessageFactory(wallet, node.config);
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
  signal?.throwIfAborted();
  const { tx } = await node[method](payload);
  await network.confirmed(tx, { signal });
  return { tx };
}
