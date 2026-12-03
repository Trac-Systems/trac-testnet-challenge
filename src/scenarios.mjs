import assert from 'node:assert/strict';
import { encodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { networkMessageFactory } from 'trac-msb/src/messages/network/v1/networkMessageFactory.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { NETWORK_CAPABILITIES, NetworkResultCode } from 'trac-msb/src/utils/constants.js';
import { generateUUID } from 'trac-msb/src/utils/helpers.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { epochMissions } from './epoch-missions.mjs';
import { htlcMissions } from './htlc-missions.mjs';
import { privateEndpoints } from './mission-kit.mjs';
import { amount, balance, checkBurn, fee, principal, rpcSuccess, snapshot } from './mission-checks.mjs';
import { networkMissions } from './network-missions.mjs';
import { performanceMissions } from './performance-missions.mjs';
import { assertPrivate, tnk } from './rails.mjs';
import { testnetEndpoints, testnetEpochs, testnetInsufficient, testnetTransfers, testnetValidator, testnetValidatorReady } from './public-checks.mjs';
import { confirmationMs, epochMs } from './testnet-transport.mjs';
import { resultCodeMission } from './result-code-mission.mjs';
import { subnetMission } from './subnet-mission.mjs';
import { readyValidator, transfer } from './transactions.mjs';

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

async function insufficient(ctx) {
  const { network, signal } = ctx;
  const node = network.primary;
  assertPrivate(node);
  const before = await snapshot(network, { signal });
  const available = balance(before, node.wallet.address);
  const recipient = network.peer(2).wallet.address;
  await assert.rejects(() => node.prepareTransferOperation(recipient, tnk(available)), /insufficient balance for transfer/i);
  const payload = await applyStateMessageFactory(node.wallet, node.config).buildPartialTransferOperationMessage(
    node.wallet.address, recipient, bigIntTo16ByteBuffer(available), await node.state.getIndexerSequenceState(), 'json',
  );
  const normalized = normalizeMessageByOperationType(payload, node.config);
  const resultCode = NetworkResultCode.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE;
  await assert.rejects(() => node.validateTransfer(normalized), { resultCode });
  const request = await networkMessageFactory(node.wallet, node.config).buildBroadcastTransactionRequest(
    generateUUID(), encodeApplyOperation(normalized), NETWORK_CAPABILITIES,
  );
  await ctx.spend(0n);
  const response = await network.withValidator(node, network.admin, () =>
    node.network.validatorConnectionManager.sendSingleMessage(request, network.admin.wallet.publicKey), signal);
  assert.equal(response, resultCode);
  for (const peer of network.nodes) assert.equal(await peer.getConfirmedTxInfo(payload.tro.tx), null);
  assert.deepEqual(await snapshot(network, { signal }), before, 'A refused transfer changed signed balances.');
  return { amount: tnk(available), fee: tnk(fee), resultCode: response };
}

async function endpoints({ network, artifacts, signal }) {
  const result = await privateEndpoints(network, signal, artifacts);
  const mismatches = result.rows.filter(row => row.state === 'fail');
  return { ...result, ...(mismatches.length && { message: 'RPC mismatch at ' + mismatches.map(row => row.endpoint).join(', ') + '.' }) };
}

const perTestnet = (runTestnet, fees, temporary, confirmations, epochs = 0, peers) => ({
  testnet: true, runTestnet, testnetBudget: { fees, temporary }, ...(peers && { testnetPeers: peers }),
  testnetSeconds: config => Math.ceil((confirmationMs(config) * confirmations + epochMs(config) * epochs) / 1000),
});
const onTestnet = {
  transfers: perTestnet(testnetTransfers, '0.09', '0.10', 3),
  'transfer-insufficient': perTestnet(testnetInsufficient, '0.09', '0.04', 3),
  endpoints: perTestnet(testnetEndpoints, '0', '0', 1),
  epochs: perTestnet(testnetEpochs, '0', '0', 1, 3),
  'v1-result-codes': perTestnet(resultCodeMission.run, '0', '0', 1),
  'validator-publication': {
    ...perTestnet(testnetValidator, '0.12', '0.30', 5, 0, 2), testnetReady: testnetValidatorReady,
  },
};

export const scenarios = [
  { id: 'transfers', area: 'transactions', label: 'Transfer and self-transfer', seconds: 45, tnk: '0.16', writes: 2, peers: 2,
    passRule: 'The sender pays principal plus the network fee. A self-transfer pays only the fee. The signed balance and fee splits agree across nodes.', run: transfers },
  { id: 'transfer-insufficient', area: 'transactions', label: 'Refuse a transfer without funds for the fee', seconds: 20,
    tnk: '0', writes: 1, peers: 2,
    passRule: 'A transfer of the whole balance returns V1 code 43 and leaves signed balances unchanged.', run: insufficient },
  resultCodeMission,
  ...htlcMissions,
  ...epochMissions,
  { id: 'endpoints', area: 'endpoints', label: 'Compare RPC responses with signed state', seconds: 45, tnk: '0', writes: 0, peers: 1,
    passRule: 'Loopback RPC responses match the OpenAPI schema and the node’s signed state.', run: endpoints },
  subnetMission,
  ...networkMissions,
  ...performanceMissions,
].map(scenario => ({ testnet: false, ...scenario, ...onTestnet[scenario.id] }));
