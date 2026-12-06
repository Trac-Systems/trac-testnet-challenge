import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { unsafeDecodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import PartialHtlcValidator from 'trac-msb/src/core/network/protocols/validators/shared/validators/PartialHtlcValidator.js';
import { sanitizeDecodedPartialTransaction } from 'trac-msb/src/core/network/protocols/validators/v1/handlers/broadcastTransaction/BroadcastTransactionPayloadUtils.js';
import { bufferToAddress } from 'trac-msb/src/core/state/utils/address.js';
import * as escrowEntry from 'trac-msb/src/core/state/utils/escrowEntry.js';
import { uint64ToBuffer } from 'trac-msb/src/utils/buffer.js';
import { EntryType } from 'trac-msb/src/utils/constants.js';
import { bigIntTo16ByteBuffer, bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { normalizeDecodedPayloadForJson, normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { Challenge } from '../src/challenge.mjs';
import { createMsbLog } from '../src/msb-log.mjs';
import { FROZEN_MS, nodeHealth } from '../src/node.mjs';
import { testnetConfig, tnk, waitFor } from '../src/rails.mjs';
import { readJson } from '../src/storage.mjs';
import { fee, units } from '../src/testnet-missions.mjs';
import { resultCodes, waitForTestnetTx } from '../src/testnet-transport.mjs';
import { generateWallet, WalletStore } from '../src/wallet.mjs';
import { scratchDirectory } from './helpers.mjs';

const issueUrl = 'https://github.com/Trac-Systems/main_settlement_bus/issues/42';

async function fixture(t, options = {}) {
  const data = await scratchDirectory(t);
  const store = new WalletStore(data);
  const { address } = await store.create();
  const validator = await generateWallet();
  const validatorKey = validator.publicKey.toString('hex');
  const funds = new Map([[address, units(options.balance ?? '3')]]);
  const signed = new Map();
  const escrows = new Map();
  const sent = [];
  let now = Date.parse('2026-12-03T00:00:00Z');
  let reachable = true;
  let length = 100;
  let epoch = 10n;
  let validatorRole = false;
  let staked = 0n;
  const config = testnetConfig(data);
  const code = resultCodes;
  const clock = { now: () => now, pause: async ms => { now += ms; } };
  const fromAddress = buffer => bufferToAddress(buffer, config.addressPrefix);
  const readState = async key => escrows.get(key.slice(EntryType.HTLC_ESCROW.length)) ?? (signed.has(key) ? Buffer.from([1]) : null);
  const getHtlc = async id => {
    const value = escrowEntry.decode(escrows.get(id), config.addressPrefix);
    if (!value) return null;
    return {
      lockId: id, status: Object.keys(escrowEntry.Status).find(name => escrowEntry.Status[name] === value.status),
      lockerAddress: fromAddress(value.lockerAddress), claimRecipientAddress: fromAddress(value.claimRecipientAddress),
      refundRecipientAddress: fromAddress(value.refundRecipientAddress), amount: bufferToBigInt(value.amount).toString(),
      additionalFeeAmount: bufferToBigInt(value.additionalFeeAmount).toString(),
      additionalFeeRecipientAddress: value.additionalFeeRecipientAddress ? fromAddress(value.additionalFeeRecipientAddress) : null,
      hashLock: value.hashLock.toString('hex'), refundEpoch: value.refundEpoch.readBigUInt64BE().toString(),
      metadata: value.metadata?.toString('hex') ?? null, preimage: value.preimage?.toString('hex') ?? null,
    };
  };
  const debit = (who, value) => funds.set(who, (funds.get(who) ?? 0n) - value);
  const credit = (who, value) => debit(who, -value);
  const entry = async who => funds.has(who) ? {
    balance: bigIntTo16ByteBuffer(funds.get(who)), stakedBalance: bigIntTo16ByteBuffer(who === address ? staked : 0n),
    isWhitelisted: who === address, isWriter: who === address && validatorRole, isIndexer: false,
    wk: Buffer.alloc(32, 4), license: Buffer.alloc(4),
  } : null;
  let beforeWrite;
  let confirmationsPaused = false;
  const unconfirmed = [];
  async function apply(raw, publisher = validator.address) {
    const payload = normalizeDecodedPayloadForJson(raw, config);
    const kind = ['tro', 'rao', 'hlo', 'hco', 'hro'].find(key => payload[key]);
    const operation = payload[kind];
    sent.push({ at: now, tx: operation.tx, payload });
    await beforeWrite?.(payload);
    if (payload.tro) {
      const amount = BigInt(operation.am);
      const cost = operation.to === payload.address ? fee : amount + fee;
      if ((funds.get(payload.address) ?? 0n) < cost) return code.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE;
      debit(payload.address, cost);
      if (operation.to !== payload.address) credit(operation.to, amount);
    } else if (payload.rao) {
      validatorRole = !validatorRole;
      if (validatorRole) {
        staked = units('0.30');
        debit(address, staked + fee);
      } else {
        credit(address, staked - fee);
        staked = 0n;
      }
    } else {
      try { await node.validateHtlc(raw); }
      catch (error) { return error.resultCode; }
      if (raw.hlo) {
        const { am, fa, ca, ra, fr, hl, re, md, tx } = raw.hlo;
        debit(payload.address, bufferToBigInt(am) + bufferToBigInt(fa) + fee);
        escrows.set(operation.tx, escrowEntry.init({ lockId: tx, lockerAddress: raw.address, claimRecipientAddress: ca,
          refundRecipientAddress: ra, amount: am, additionalFeeAmount: fa, additionalFeeRecipientAddress: fr,
          hashLock: hl, refundEpoch: re, metadata: md }, config.addressPrefix));
      } else {
        const id = operation.li;
        const entry = escrows.get(id);
        const settled = raw.hco ? escrowEntry.makeClaim(entry, raw.hco.pi, uint64ToBuffer(epoch), config.addressPrefix)
          : escrowEntry.makeRefund(entry, uint64ToBuffer(epoch), config.addressPrefix);
        assert.ok(settled);
        escrows.set(id, settled.claimedEscrowEntry ?? settled.refundedEscrowEntry);
        credit(fromAddress(settled.address), settled.amount.asBigInt());
        if (settled.additionalFeeRecipientAddress) credit(fromAddress(settled.additionalFeeRecipientAddress), settled.additionalFeeAmount.asBigInt());
      }
    }
    const details = { ...payload, [kind]: { ...operation, va: publisher } };
    if (confirmationsPaused) unconfirmed.push([operation.tx, details]);
    else signed.set(operation.tx, details);
    length++;
    return code.RESULT_CODE_OK;
  }
  let node;
  const rpc = { url: 'http://127.0.0.1:23456' };
  const issues = [];
  const issueClient = {
    available: async () => true, find: async () => null,
    create: async (title, body) => { issues.push({ title, body }); return issueUrl; },
  };
  const fetcher = async url => {
    assert.equal(url.origin, rpc.url);
    const id = url.pathname.split('/').at(-1);
    const body = url.pathname.startsWith('/v1/htlc/') ? { htlc: await getHtlc(id) } : { txDetails: signed.get(id) };
    const exists = Object.values(body).some(Boolean);
    return new Response(JSON.stringify(exists ? body : { error: 'Not signed' }), { status: exists ? 200 : 404 });
  };
  const makeChallenge = (mode = 'testnet', tnkBudget = options.tnkBudget ?? '2') => new Challenge(data, mode, {
    issueClient, tnkBudget, testnetClock: clock,
    async openTestnetWallet(_, wallet) {
      const manager = {
        connectionCount: () => 1,
        connectedPeers: () => [validatorKey],
        getConnection: () => ({ protocolSessions: { validator: { preferredProtocol: 'v1', supportedProtocols: { V1: 'v1' } } } }),
        sendSingleMessage(request, key) {
          assert.equal(key, validatorKey);
          const payload = unsafeDecodeApplyOperation(request.broadcast_transaction_request.data);
          sanitizeDecodedPartialTransaction(payload);
          return apply(payload);
        },
      };
      node = {
        wallet, config, network: { validatorConnectionManager: manager },
        getConfirmedLength: () => length, getUnconfirmedLength: () => length,
        replicationStatus: () => ({ connections: reachable ? 1 : 0 }),
        handleGetFee: () => fee, getCurrentEpoch: async () => epoch.toString(), getHtlc,
        async getBalance(who) { return { address: who, balance: (funds.get(who) ?? 0n).toString() }; },
        getTxDetails: async tx => signed.get(tx),
        getConfirmedTxInfo: async tx => signed.get(tx) ?? null,
        state: {
          getAdminEntry: async () => null, getNodeEntry: entry, getIndexerSequenceState: async () => Buffer.alloc(32, 7),
          getSigned: readState, get: readState, getNodeEntryUnsigned: entry,
          getCurrentEpoch: async () => epoch, getCurrentEpochUnsigned: async () => epoch,
          isWritable: () => validatorRole, writingKey: wallet.publicKey,
          async appendWithProofOfPublication(transactions) {
            assert.equal(validatorRole, true);
            await apply(unsafeDecodeApplyOperation(transactions[0]), wallet.address);
            return [{ proof: Buffer.from([1]) }];
          },
        },
        async prepareTransferOperation(to, amount) {
          const totalDeductedAmount = (wallet.address === to ? 0n : units(amount)) + fee;
          if ((funds.get(wallet.address) ?? 0n) < totalDeductedAmount) throw new Error('Insufficient balance for transfer + fee');
          const payload = await applyStateMessageFactory(wallet, config).buildPartialTransferOperationMessage(
            wallet.address, to, bigIntTo16ByteBuffer(units(amount)), await this.state.getIndexerSequenceState(), 'json');
          return { payload, totalDeductedAmount };
        },
        async validateTransfer(payload) {
          const decoded = normalizeDecodedPayloadForJson(payload, config);
          const principal = BigInt(decoded.tro.am);
          if ((funds.get(decoded.address) ?? 0n) < principal + fee && decoded.address !== decoded.tro.to) {
            throw Object.assign(new Error('Insufficient balance for transfer + fee'), { resultCode: code.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE });
          }
          return true;
        },
        validateHtlc: payload => new PartialHtlcValidator(node.state, null, config).validate(payload),
        submitPreparedTransferOperation: prepared => apply(normalizeMessageByOperationType(prepared.payload, config)),
      };
      return { node, rpc, close: async () => {} };
    },
    testnetMissionOptions: {
      fetcher,
      confirm: (node, tx, rpc, settings) => waitForTestnetTx(node, tx, rpc, { ...settings, timeout: options.timeout ?? 300 }),
    },
  });
  const challenge = makeChallenge();
  t.after(() => challenge.close());
  await challenge.start();
  return {
    data, address, challenge, config, makeChallenge, sent, funds, issues, get node() { return node; },
    beforeWrite(action) { beforeWrite = action; },
    pauseConfirmations() { confirmationsPaused = true; },
    resumeConfirmations() {
      confirmationsPaused = false;
      for (const [tx, details] of unconfirmed.splice(0)) signed.set(tx, details);
    },
    advance(ms) { now += ms; },
    setEpoch(value) { epoch = value; },
    disconnect() { reachable = false; },
  };
}

const quote = (app, ids, args) => app.call('testnet_quote', { action: 'missions', ids, ...args });
async function run(app, id, args) {
  const { total } = await quote(app, [id]);
  return app.call('mission_run', { id, confirmTnk: total, waitSeconds: 5, ...args });
}

function source(id, budget, body, meta = {}) {
  return `export const meta = ${JSON.stringify({
    id, area: 'transactions', label: id, description: 'Exercise the supplied testnet node.', budget, ...meta,
  })};
export async function run(kit) { ${body} }`;
}

test('wallet sessions default to testnet and quote funding, fees and a full sweep', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const limits = await quote(app, ['transfers']);
  assert.deepEqual(limits, { action: 'missions', network: 'testnet', ids: ['transfers'],
    total: '0.19', fees: '0.09', temporary: '0.1', unit: 'TNK' });
  await assert.rejects(app.call('mission_run', { id: 'transfers', confirmTnk: '0.18' }), /Confirm 0.19 TNK/);
  assert.equal(fake.sent.length, 0);
  const { result } = await run(app, 'transfers');
  assert.equal(result.state, 'pass', result.message);
  assert.equal(result.network, 'testnet');
  assert.deepEqual(result.txIds, fake.sent.map(item => item.tx));
  const recipient = fake.sent[0].payload.tro.to;
  assert.equal(fake.funds.get(recipient), 0n);
  assert.equal(fake.sent[2].payload.address, recipient);
  assert.equal(fake.sent[2].payload.tro.to, fake.address);
  assert.equal(fake.funds.get(fake.address), units('2.91'));
  assert.ok(fake.sent.every(({ at }, i) => i === 0 || at - fake.sent[i - 1].at >= 1000));
  const helperFile = new WalletStore(fake.data, undefined, 'mission-wallet-1').path;
  assert.equal((await stat(helperFile)).mode & 0o777, 0o600);
  assert.equal((await stat(join(fake.data, 'mission-wallet-1'))).mode & 0o777, 0o700);
  const spending = (await app.status()).spending;
  assert.equal(spending.used, '0', 'mission fees do not use the cumulative manual-write budget');
  assert.equal(spending.dailyFeesRemaining, '1.91');
});

test('private-only missions stay private and a walletless session defaults private', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const refused = await app.call('mission_run', { id: 'fresh-sync', network: 'testnet' });
  assert.equal(refused.state, 'blocked');
  assert.equal(refused.network, 'testnet');
  assert.match(refused.message, /runs on a private network only/);
  const local = fake.makeChallenge('private');
  t.after(() => local.close());
  await local.start();
  const progress = await local.call('autopilot', { skipBuiltIns: true, seconds: 5, waitSeconds: 1 });
  assert.equal(progress.network, 'private');
  assert.equal(progress.phase, 'explore');
  assert.equal(fake.sent.length, 0);
});

test('helper senders receive exactly their shortfall plus fee and dust returns through a top-up', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const id = 'help-pay';
  await app.call('mission_write', { id, source: source(id, { seconds: 10, tnk: '0.16', peers: 3, writes: 2 }, `
    await kit.network.up();
    const first = await kit.node(2);
    const second = await kit.node(3);
    await kit.transfer({ from: 2, to: second.address, amount: '0.02' });
    return { first: first.address, second: second.address };
  `) });
  const { result } = await run(app, id);
  assert.equal(result.state, 'pass', result.message);
  assert.equal(result.network, 'testnet');
  const { first, second } = result.evidence;
  assert.deepEqual(fake.sent.map(({ payload: { address, tro } }) => [address, tro.to, tnk(BigInt(tro.am))]), [
    [fake.address, first, '0.05'],
    [first, second, '0.02'],
    [fake.address, second, '0.03'],
    [second, fake.address, '0.02'],
  ]);
  assert.equal(fake.funds.get(first), 0n);
  assert.equal(fake.funds.get(second), 0n);
  assert.equal(fake.funds.get(fake.address), units('2.88'));
});

test('the daily fee cap survives restart and resets on the next UTC day', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  await app.call('mission_settings', { testnetDailyFeeCap: '0.09' });
  const { result } = await run(app, 'transfers');
  assert.equal(result.state, 'pass', result.message);
  await app.close();
  const resumed = fake.makeChallenge();
  t.after(() => resumed.close());
  await resumed.start();
  const blocked = await run(resumed, 'transfers');
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.message, /daily fee cap/);
  assert.equal(fake.sent.length, 3);
  fake.advance(24 * 60 * 60 * 1000);
  const next = await run(resumed, 'transfers');
  assert.equal(next.result.state, 'pass', next.result.message);
  assert.equal(fake.sent.length, 6);
});

test('missions ignore the cumulative manual-write budget and the daily fee cap stops the next run', async t => {
  const fake = await fixture(t, { tnkBudget: '0.22' });
  const app = fake.challenge;
  await app.call('mission_settings', { explore: false, testnetDailyFeeCap: '0.12' });
  const total = (await quote(app, undefined, { minutes: 1, focus: 'transactions' })).total;
  assert.equal(total, '0.22', 'the quote is not cut to the 0.22 TNK manual-write budget minus the reserve');
  const progress = await app.call('autopilot', { minutes: 1, focus: 'transactions', confirmTnk: total, waitSeconds: 5 });
  assert.equal(progress.network, 'testnet');
  assert.equal(progress.phase, 'finished');
  assert.equal(progress.reason, 'daily-fee-cap')
  assert.equal(fake.sent.length, 3);
  assert.equal((await app.status()).spending.remaining, '0.22', 'the manual-write budget is untouched');
  const blocked = await run(app, 'transfers');
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.message, /daily fee cap/);
  assert.equal(fake.funds.get(fake.address), units('2.91'));
});

test('stop prevents further mission sends and waits to sweep a funded helper', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeWrite(async () => {
    if (fake.sent.length !== 1) return;
    started.resolve();
    await release.promise;
  });
  const { total } = await quote(app, ['transfers']);
  await app.call('mission_run', { id: 'transfers', confirmTnk: total });
  await started.promise;
  const stopped = app.call('mission_stop');
  release.resolve();
  const stop = await stopped;
  assert.equal(stop.cleanupPending, false);
  assert.equal(fake.sent.length, 2);
  assert.equal(fake.sent[1].payload.tro.to, fake.address);
  const { results } = await app.call('mission_show', { id: 'transfers' });
  assert.equal(results[0].state, 'blocked');
  assert.deepEqual(results[0].txIds, fake.sent.map(item => item.tx));
  assert.equal(fake.funds.get(fake.address), units('2.94'));
});

test('a pending transaction reports signed sync state and returns its helper funds after restart', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const log = createMsbLog(fake.data);
  log.write('WARN', 'Public state stopped advancing');
  await log.flush();
  fake.pauseConfirmations();
  const { result } = await run(app, 'transfers');
  assert.equal(result.state, 'fail');
  assert.equal(result.network, 'testnet');
  const [receipt] = result.receipts;
  assert.equal(receipt.tx, fake.sent[0].tx);
  assert.equal(receipt.status, 'pending');
  assert.equal(receipt.diagnostics.synced, true);
  assert.equal(receipt.diagnostics.frozen, null);
  assert.equal(receipt.diagnostics.recoveries.count, 0);
  assert.match(receipt.diagnostics.msbLog.at(-1), /Public state stopped advancing/);
  assert.equal((await app.status()).spending.mission.cleanupPending, true);
  await app.close();
  fake.resumeConfirmations();
  const resumed = fake.makeChallenge();
  t.after(() => resumed.close());
  await resumed.start();
  await waitFor('the helper wallet sweep', async () => !(await readJson(join(fake.data, 'testnet-spending.json'))).mission);
  assert.equal(fake.sent.length, 2);
  assert.deepEqual((await resumed.status()).spending.lastMissionReturn, { run: result.run, txIds: [fake.sent[1].tx] });
  assert.equal(fake.funds.get(fake.sent[0].payload.tro.to), 0n);
  assert.equal(fake.funds.get(fake.address), units('2.94'));
});

test('the public mission refuses frozen and unsynced nodes before sending', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const past = Date.now() - FROZEN_MS - 1000;
  nodeHealth(fake.node, 'testnet', undefined, past);
  let result = await run(app, 'transfers');
  assert.equal(result.state, 'blocked');
  assert.match(result.message, /frozen/);
  fake.disconnect();
  result = await run(app, 'transfers');
  assert.equal(result.state, 'blocked');
  assert.match(result.message, /sync/);
  assert.equal(fake.sent.length, 0);
});

test('public Explore needs a separate confirming run and files both transaction IDs', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const id = 'repeat-failure';
  const program = source(id, { seconds: 5, tnk: '0.03', peers: 1, writes: 1 }, `
    await kit.network.up();
    const { address } = await kit.node(1);
    const { tx } = await kit.transfer({ to: address, amount: '0.02' });
    const report = { title: 'The test expects another balance', steps: 'Send a self-transfer.', evidence: 'Fake ledger evidence.' };
    const first = await kit.report(report);
    const second = await kit.report(report);
    return { ok: false, tx, first, second };
  `);
  const written = await app.call('mission_write', { id, source: program });
  assert.equal(written.mission.network, 'testnet');
  assert.match(written.networkRule, /Custom missions default to the live testnet/);
  const args = { skipBuiltIns: true, minutes: 0.5 };
  const { total } = await quote(app, undefined, args);
  const autopilot = await app.call('autopilot', { ...args, confirmTnk: total, waitSeconds: 1 });
  assert.equal(autopilot.network, 'testnet');
  assert.equal(autopilot.phase, 'explore');
  const first = (await app.call('mission_run', { id, waitSeconds: 5 })).result;
  assert.equal(first.state, 'fail', first.message);
  assert.equal(first.evidence.second.runs, 1);
  assert.equal(fake.issues.length, 0);
  const second = (await app.call('mission_run', { id, waitSeconds: 5 })).result;
  assert.equal(second.state, 'fail', second.message);
  assert.equal(second.evidence.first.runs, 2);
  await waitFor('the fake issue', () => fake.issues.length === 1);
  const { items: [finding] } = await app.call('findings');
  assert.equal(finding.network, 'testnet');
  assert.deepEqual(finding.txIds, [...first.txIds, ...second.txIds]);
  for (const id of finding.txIds) assert.match(fake.issues[0].body, new RegExp(id));
  await app.call('mission_stop');
});

test('a testnet validator mission joins, publishes a real signed transfer and returns its stake', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const { result } = await run(app, 'validator-publication');
  assert.equal(result.state, 'pass', result.message);
  assert.equal(result.evidence.stakeReturned, '0.3');
  assert.equal(result.txIds.length, 4);
  assert.equal(fake.funds.get(fake.sent[1].payload.tro.to), 0n);
  assert.equal((await app.call('validator_status')).state, 'whitelisted');
});

test('a valid transfer too large for the helper balance is refused by the public validator', async t => {
  const fake = await fixture(t);
  const { result } = await run(fake.challenge, 'transfer-insufficient');
  assert.equal(result.state, 'pass', result.message);
  assert.equal(result.writes, 3);
  assert.equal(result.receipts[1].status, 'rejected');
  assert.equal(result.receipts[1].resultCode, resultCodes.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE);
  assert.equal(fake.funds.get(fake.address), units('2.94'));
});

test('a manual submission excludes public missions and vice versa', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeWrite(async () => {
    started.resolve();
    await release.promise;
  });
  const manual = app.call('transfer', { to: fake.address, amount: '0.1', confirmTnk: '0.03' });
  await started.promise;
  const blocked = await run(app, 'transfers');
  assert.equal(blocked.state, 'blocked');
  assert.match(blocked.message, /manual public testnet write/);
  release.resolve();
  assert.equal((await manual).status, 'confirmed');
  const { total } = await quote(app, undefined, { skipBuiltIns: true });
  await app.call('autopilot', { skipBuiltIns: true, confirmTnk: total, waitSeconds: 1 });
  await assert.rejects(app.call('transfer', { to: fake.address, amount: '0.1', confirmTnk: '0.03' }), /running mission/);
  await app.call('mission_stop');
});

test('public HTLC missions confirm claim, refund, multisig, metadata and app-fee transactions', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const checks = [
    { id: 'htlc-claim', submits: 3, fee: '0.06' },
    { id: 'htlc-refund', submits: 2, fee: '0.03', dueAfterLock: 1, epoch: 13n },
    { id: 'htlc-multisig', submits: 3, fee: '0.06' },
    { id: 'htlc-metadata', submits: 5, fee: '0.09' },
    { id: 'htlc-app-fees', submits: 7, fee: '0.15', dueAfterLock: 2, epoch: 14n },
    { id: 'htlc-broadcast', submits: 5, fee: '0.09', dueAfterLock: 2, epoch: 13n },
  ];
  for (const { id, submits, fee, dueAfterLock, epoch } of checks) {
    fake.setEpoch(10n);
    let locks = 0;
    fake.beforeWrite(payload => {
      if (payload.hlo && ++locks === dueAfterLock) setTimeout(() => fake.setEpoch(epoch), 200);
    });
    const first = fake.sent.length;
    const { result } = await run(app, id);
    assert.equal(result.state, 'pass', id + ': ' + result.message);
    assert.equal(result.network, 'testnet');
    assert.equal(result.cost, fee);
    assert.equal(result.writes, submits);
    assert.deepEqual(result.txIds, fake.sent.slice(first).map(item => item.tx));
    assert.deepEqual(result.receipts.map(item => item.status), Array(submits).fill('confirmed'));
  }
  assert.equal(fake.funds.get(fake.address), units('2.52'));
  for (const [address, balance] of fake.funds) if (address !== fake.address) assert.equal(balance, 0n);
});

test('custom metadata requires a private reason and the public kit refuses over-budget writes', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const id = 'no-extra-write';
  const budget = { seconds: 5, tnk: '0.03', peers: 1, writes: 1 };
  const program = `
    await kit.network.up();
    const { address } = await kit.node(1);
    await kit.transfer({ to: address, amount: '0.02' });
    await kit.transfer({ to: address, amount: '0.02' });
  `;
  await assert.rejects(app.call('mission_write', { id, source: source(id, budget, program, { network: 'private' }) }), /privateReason/);
  await assert.rejects(app.call('mission_write', { id, source: source(id, budget, program, { network: 'mainnet' }) }), /Mainnet is refused/);
  const saved = await app.call('mission_write', { id, source: source(id, budget, program, { network: 'private', privateReason: 'Restarts own nodes.' }) });
  assert.equal(saved.mission.network, 'private');
  assert.match((await run(app, id)).message, /runs on a private network only/);
  await app.call('mission_write', { id, source: source(id, budget, program) });
  const { result } = await run(app, id);
  assert.equal(result.state, 'fail');
  assert.match(result.message, /transaction budget/);
  assert.equal(fake.sent.length, 1);
  await assert.rejects(app.call('mission_settings', { testnetWritesPerSecond: 2 }), /at most 1/);
  await assert.rejects(app.call('mission_settings', { testnetDailyFeeCap: '2.01' }), /at most 2/);
});

test('stop leaves a signed escrow for recovery and returns it after the refund epoch', async t => {
  const fake = await fixture(t);
  const app = fake.challenge;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  fake.beforeWrite(async payload => {
    if (!payload.hlo) return;
    started.resolve();
    await release.promise;
  });
  const { total } = await quote(app, ['htlc-refund']);
  await app.call('mission_run', { id: 'htlc-refund', confirmTnk: total });
  await started.promise;
  const stopping = app.call('mission_stop');
  release.resolve();
  const stop = await stopping;
  assert.equal(stop.cleanupPending, true);
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.funds.get(fake.address), units('2.87'));
  await app.close();
  fake.setEpoch(13n);
  const resumed = fake.makeChallenge();
  t.after(() => resumed.close());
  await resumed.start();
  await waitFor('the signed refund after restart', async () => !(await readJson(join(fake.data, 'testnet-spending.json'))).mission);
  assert.equal(fake.sent.length, 2);
  assert.ok(fake.sent[1].payload.hro);
  assert.equal(fake.funds.get(fake.address), units('2.97'));
});

test('an escrow waiting for its refund epoch does not end a run; anything else pending does', async () => {
  const { continueAfterCleanup } = await import('../src/missions.mjs');
  const session = mission => ({ get waitingForRefundEpoch() {
    return Boolean(mission && !mission.pending && mission.locks.length);
  } });
  assert.equal(continueAfterCleanup(session({ locks: ['a'] }), false), true);
  assert.equal(continueAfterCleanup(session({ locks: ['a'] }), true), false, 'a stop still waits for the return');
  assert.equal(continueAfterCleanup(session({ locks: ['a'], pending: { tx: 'b' } }), false), false);
  assert.equal(continueAfterCleanup(session({ locks: [] }), false), false);
  assert.equal(continueAfterCleanup(session(null), false), false);
});

test('abandoning a run waiting for a refund epoch frees the queue without touching the escrow', async () => {
  // Mirrors the reported deadlock: a PENDING lock whose refundEpoch is an hour away keeps
  // `clean()` returning false and `begin()` refusing every later mission.
  const lockId = 'b'.repeat(64);
  const saves = [];
  const writes = {
    mission: { id: 'run-1', locks: [lockId], helpers: ['helper-a'], leave: false },
    busy: false,
    async saveMission(mission) { saves.push(mission); this.mission = mission; },
  };
  const { TestnetMissions } = await import('../src/testnet-missions.mjs');
  const session = Object.create(TestnetMissions.prototype);
  session.writes = writes;
  session.wallets = ['leftover-wallet'];

  const result = await session.abandon({ reason: 'refund epoch is an hour away' });

  assert.equal(result.abandoned, true);
  assert.equal(result.id, 'run-1');
  assert.deepEqual(result.locks, [lockId]);
  assert.equal(writes.mission, null, 'the run is dropped so begin() stops refusing new missions');
  assert.equal(saves.at(-1), null);
  assert.deepEqual(session.wallets, [], 'temporary wallets are dropped with the run');
});

test('abandoning is refused while a write is in flight or a confirmation is pending', async () => {
  const { TestnetMissions } = await import('../src/testnet-missions.mjs');

  const pending = Object.create(TestnetMissions.prototype);
  pending.writes = { mission: { id: 'run-2', locks: ['c'.repeat(64)], pending: { tx: 'd'.repeat(64) } }, busy: false,
    async saveMission() { throw new Error('must not save'); } };
  await assert.rejects(() => pending.abandon(), /Wait for the signed confirmation/);

  const busy = Object.create(TestnetMissions.prototype);
  busy.writes = { mission: { id: 'run-3', locks: [] }, busy: true,
    async saveMission() { throw new Error('must not save'); } };
  await assert.rejects(() => busy.abandon(), /Wait for the current write/);
});

test('abandoning with no run is a no-op', async () => {
  const { TestnetMissions } = await import('../src/testnet-missions.mjs');
  const session = Object.create(TestnetMissions.prototype);
  session.writes = { mission: null, busy: false, async saveMission() { throw new Error('must not save'); } };
  assert.deepEqual(await session.abandon(), { abandoned: false });
});
