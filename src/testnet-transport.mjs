import { isDeepStrictEqual } from 'node:util';
import { encodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { networkMessageFactory } from 'trac-msb/src/messages/network/v1/networkMessageFactory.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { NETWORK_CAPABILITIES, NetworkResultCode } from 'trac-msb/src/utils/constants.js';
import { generateUUID, publicKeyToAddress } from 'trac-msb/src/utils/helpers.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { readLocalSigned } from './node.mjs';
import { waitFor } from './rails.mjs';

export const resultCodes = NetworkResultCode;
export const resultCodeName = code => Object.keys(NetworkResultCode).find(name => NetworkResultCode[name] === code);
const ambiguousCodes = new Set([
  'RESULT_CODE_UNSPECIFIED',
  'RESULT_CODE_OK',
  'RESULT_CODE_TIMEOUT',
  'RESULT_CODE_TX_ALREADY_PENDING',
  'RESULT_CODE_TX_COMMITTED_RECEIPT_MISSING',
  'RESULT_CODE_PENDING_REQUEST_MISSING_TX_DATA',
  'RESULT_CODE_PROOF_PAYLOAD_MISMATCH',
  'RESULT_CODE_TX_ALREADY_EXISTS',
  'RESULT_CODE_TX_ACCEPTED_PROOF_UNAVAILABLE',
  'RESULT_CODE_UNEXPECTED_ERROR',
  'RESULT_CODE_OPERATION_ALREADY_COMPLETED',
]);

export function refused(code) {
  const name = resultCodeName(code);
  return Boolean(name && !ambiguousCodes.has(name) && !name.startsWith('RESULT_CODE_VALIDATOR_'));
}

export function confirmationMs(config) {
  return config.confirmationStallTimeout + config.messageValidatorResponseTimeout;
}

export function epochMs(config) {
  return config.epochInterval + config.epochBackoffDelay + config.epochSignatureTimeout +
    config.epochRemoteProposalTimeout + config.epochAppendTimeout;
}

export async function testnetRequest(rpc, path, signal, fetcher = fetch) {
  const url = new URL(rpc.url);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error('Use the Challenge RPC for the public testnet.');
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetcher(new URL(path, url), { redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  return { status: response.status, body: await response.json() };
}

export async function waitForTestnet(label, check, timeout, signal) {
  const limit = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, limit]) : limit;
  try {
    return await waitFor(label, () => abortableRead(check, combined), { timeout, signal: combined });
  } catch (error) {
    if (limit.aborted && !signal?.aborted) throw new Error('Timed out waiting for ' + label + '.');
    throw error;
  }
}

async function abortableRead(check, signal) {
  signal.throwIfAborted();
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(check), stopped.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export function waitForTestnetTx(node, tx, rpc, { timeout = confirmationMs(node.config), signal, fetcher } = {}) {
  return waitForTestnet('signed public testnet confirmation', async () => {
    if (!await readLocalSigned(node, tx)) return false;
    const signed = await node.getTxDetails(tx);
    const response = await testnetRequest(rpc, '/v1/tx/' + tx, signal, fetcher).catch(() => null);
    return response?.status === 200 && isDeepStrictEqual(response.body?.txDetails, signed) && signed;
  }, timeout, signal);
}

export async function prepareTestnetBroadcast(node, payload, signal) {
  // The network envelope uses the connected node's identity. The operation has its own wallet signature.
  // Send once through MSB's V1 session so a retry cannot exceed the Challenge's submission limit.
  const manager = node.network.validatorConnectionManager;
  const peer = await waitForTestnet('a V1 validator connection on the public testnet', () => manager.connectedPeers().find(key => {
    const protocol = manager.getConnection(key)?.protocolSessions.validator;
    return protocol && protocol.preferredProtocol === protocol.supportedProtocols.V1 &&
      publicKeyToAddress(key, node.config) !== payload.address;
  }), node.config.bootstrapTimeout, signal);
  const normalized = normalizeMessageByOperationType(payload, node.config);
  const request = await networkMessageFactory(node.wallet, node.config)
    .buildBroadcastTransactionRequest(generateUUID(), encodeApplyOperation(normalized), NETWORK_CAPABILITIES);
  return () => manager.sendSingleMessage(request, peer);
}

export async function prepareTestnetPublication(node, payload) {
  const normalized = normalizeMessageByOperationType(payload, node.config);
  await node.validateTransfer(normalized);
  const { address, tro: { tx, txv, to, am, in: nonce, is: signature } } = normalized;
  const complete = encodeApplyOperation(await applyStateMessageFactory(node.wallet, node.config)
    .buildCompleteTransferOperationMessage(address, tx, txv, nonce, to, am, signature));
  return async () => {
    const [{ proof, proofError }] = await node.state.appendWithProofOfPublication([complete], [payload.tro.tx]);
    if (!proof) throw new Error(proofError ?? 'The validator did not produce a publication proof.');
    return NetworkResultCode.RESULT_CODE_OK;
  };
}
