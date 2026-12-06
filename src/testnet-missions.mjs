import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer, bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { confirmationMs, epochMs, prepareTestnetBroadcast, prepareTestnetPublication, refused, resultCodeName, resultCodes,
  testnetRequest, waitForTestnet, waitForTestnetTx } from './testnet-transport.mjs';
import { msbLogPath } from './msb-log.mjs';
import { readLocalSigned } from './node.mjs';
import { amountInUnits, tnk } from './rails.mjs';
import { testnetFee, testnetStake } from './mission-network.mjs';
import { testnetLockPayload, testnetSettlementPayload } from './transactions.mjs';
import { WalletStore } from './wallet.mjs';

export const units = value => amountInUnits(value, { allowZero: true });
export const fee = units(testnetFee);
const stake = units(testnetStake);
const max = (a, b) => a > b ? a : b;

export function missionAllowance(scenario) {
  if (!scenario.custom) {
    return { fees: units(scenario.testnetBudget.fees), temporary: units(scenario.testnetBudget.temporary) };
  }
  const cap = units(scenario.tnk);
  const chargeableWrites = BigInt(scenario.writes) < cap / fee ? BigInt(scenario.writes) : cap / fee;
  const helpers = BigInt(scenario.peers - 1);
  // A custom write can fund its sender, and each helper can need a top-up and final sweep.
  if (!chargeableWrites) return { fees: 0n, temporary: 0n };
  const fees = chargeableWrites * fee * (helpers ? 2n : 1n) + 2n * fee * helpers;
  return { fees, temporary: cap - chargeableWrites * fee + fee * helpers };
}

export function missionQuote(selected, exploreCap = 0n) {
  let fees = 0n;
  let total = 0n;
  let temporary = 0n;
  for (const scenario of selected) {
    const allowance = missionAllowance(scenario);
    fees += allowance.fees;
    temporary = max(temporary, allowance.temporary);
    total = max(total, fees + allowance.temporary);
  }
  total = max(total, fees + exploreCap);
  fees += exploreCap;
  temporary = max(temporary, exploreCap);
  return { action: 'missions', network: 'testnet', ids: selected.map(item => item.id),
    total: tnk(total), fees: tnk(fees), temporary: tnk(temporary), unit: 'TNK' };
}

export class TestnetMissionBlocked extends Error {}

async function logTail(data) {
  const handle = await open(msbLogPath(data), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return [];
  try {
    const info = await handle.stat();
    if (!info.isFile()) return [];
    const size = Math.min(info.size, 16_384);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, info.size - size);
    return buffer.subarray(0, bytesRead).toString().trimEnd().split('\n').slice(-8).map(line =>
      /password|secret|mnemonic|private[ _-]*key|keypair|bearer|access[ _-]*token/i.test(line)
        ? '[Sensitive MSB log line omitted.]' : line);
  } finally {
    await handle.close();
  }
}

export class TestnetMissions {
  constructor(data, writes, { health, rpc, fetcher, prepareBroadcast = prepareTestnetBroadcast,
    preparePublication = prepareTestnetPublication, confirm = waitForTestnetTx } = {}) {
    this.data = data;
    this.writes = writes;
    this.health = health;
    this.rpc = rpc;
    this.fetcher = fetcher;
    this.prepareBroadcast = prepareBroadcast;
    this.preparePublication = preparePublication;
    this.confirm = confirm;
    this.helperStores = [1, 2].map(n => new WalletStore(data, undefined, 'mission-wallet-' + n));
    this.wallets = [];
    this.receipts = [];
    this.rate = undefined;
  }

  get node() { return this.writes.node; }
  /** Only escrows that wait for their refund epoch remain; the Challenge refunds them later on its own. */
  get waitingForRefundEpoch() {
    const run = this.writes.mission;
    return Boolean(run && !run.pending && run.locks.length);
  }
  get primary() { return this.node; }
  get target() { return 'testnet'; }

  /**
   * Drop the run so the next testnet mission can start, without waiting for the refund epoch.
   *
   * A PENDING escrow only refunds once `epoch >= refundEpoch`, which on the shared testnet can be an
   * hour away. While the lock sits in `spending.mission.locks`, `clean()` returns false and
   * `begin()` refuses every later run. Abandoning clears the runner's own bookkeeping so the queue
   * moves on; the chain still owns the escrow, and the Challenge's cleanup keeps refunding pending
   * locks it can see on the node (it looks the lock up again by id, not from this list).
   */
  async abandon({ reason = 'abandoned by the tester' } = {}) {
    const run = this.writes.mission;
    if (!run) return { abandoned: false };
    if (run.pending) throw new TestnetMissionBlocked('Wait for the signed confirmation of ' + run.pending.tx + ' before abandoning this run.');
    if (this.writes.busy) throw new TestnetMissionBlocked('Wait for the current write to finish before abandoning this run.');
    const locks = [...(run.locks ?? [])];
    await this.writes.saveMission(null);
    this.wallets = [];
    return { abandoned: true, id: run.id, locks, reason };
  }

  assertReady() {
    this.writes.assertNetwork(this.node);
    const { frozen, synced, recoveries } = this.health();
    if (frozen) throw new TestnetMissionBlocked('The public testnet node is frozen. Wait for it to reconnect.');
    if (!synced || ['reconnecting', 'failed'].includes(recoveries?.lastResult)) {
      throw new TestnetMissionBlocked('Wait for the public testnet node to sync.');
    }
    if (this.node.handleGetFee() !== fee) throw new TestnetMissionBlocked('The public testnet fee differs from the quoted fee.');
  }

  async balance(address) {
    const entry = await this.node.state.getNodeEntry(address);
    return entry ? bufferToBigInt(entry.balance) : 0n;
  }

  peer(index = 1) {
    if (!Number.isInteger(index) || !this.wallets[index - 1]) throw new Error('Choose a wallet in this mission.');
    return this.wallets[index - 1];
  }

  async begin(id, quote, rate, signal) {
    this.assertReady();
    if (this.writes.busy || this.writes.mission) throw new TestnetMissionBlocked('Wait for the previous public testnet work to finish.');
    const total = units(quote.total);
    const reserve = total > 0n ? fee : 0n;
    if (units(quote.fees) > this.writes.feesRemaining) {
      throw new TestnetMissionBlocked('The public testnet daily fee cap has been reached for this run.');
    }
    if (total + reserve > await this.balance(this.node.wallet.address)) {
      throw new TestnetMissionBlocked('The wallet balance is too low, including the 0.03 TNK unstake reserve.');
    }
    signal.throwIfAborted();
    this.rate = rate;
    await this.writes.saveMission({ id, feesLeft: quote.fees, helpers: [], locks: [], leave: false });
  }

  async preparePeers(count) {
    this.wallets = [this.node.wallet];
    const helpers = await Promise.all(this.helperStores.slice(0, count - 1).map(store => store.loadOrCreate()));
    this.wallets.push(...helpers);
    await this.writes.saveMission({ ...this.writes.mission, helpers: helpers.map(wallet => wallet.address) });
  }

  async rpcGet(path, signal) {
    return testnetRequest(this.rpc(), path, signal, this.fetcher);
  }

  async diagnostics() {
    const { frozen = null, synced, signed, unsigned, recoveries } = this.health();
    return { frozen, synced, signed, unsigned, recoveries, msbLog: await logTail(this.data).catch(() => []) };
  }

  async #send(build, charge, signal, { cleanup = false, journal = {}, publication = false } = {}) {
    this.assertReady();
    const run = this.writes.mission;
    if (run.pending) throw new TestnetMissionBlocked('Waiting for signed confirmation of ' + run.pending.tx + '.');
    const canSpend = units(run.feesLeft) >= charge && this.writes.feesRemaining >= charge;
    if (!canSpend) throw new TestnetMissionBlocked('The public testnet daily fee cap or this run’s approved fees have been reached.');
    await this.writes.waitForWrite(signal, { rate: this.rate });
    const { payload, tx } = await build();
    const send = publication ? await this.preparePublication(this.node, payload)
      : await this.prepareBroadcast(this.node, payload, signal);
    const receipt = { tx, status: 'pending', ...(cleanup && { cleanup: true }) };
    const pending = { ...receipt, ...journal, ...(payload.hlo && { lock: tx }) };
    this.assertReady();
    signal?.throwIfAborted();
    let code;
    let submissionError;
    try {
      code = await this.writes.sendMission({ ...run, pending, feesLeft: tnk(units(run.feesLeft) - charge) },
        charge, send, signal, () => this.assertReady());
    } catch (error) {
      if (this.writes.mission?.pending?.tx !== tx) throw error;
      submissionError = error.message;
    }
    this.receipts.push(receipt);
    if (submissionError) receipt.message = submissionError;
    if (code !== undefined) receipt.resultCode = code;
    if (refused(code)) {
      receipt.status = 'rejected';
      await this.writes.rejectMission(run, charge);
      return receipt;
    }
    try {
      receipt.details = await this.confirm(this.node, tx, this.rpc(), { signal, fetcher: this.fetcher });
    } catch {
      receipt.diagnostics = await this.diagnostics();
      throw new Error('Signed public testnet confirmation is pending for ' + tx + '.');
    }
    receipt.status = 'confirmed';
    await this.#resolvePending();
    if (!cleanup && submissionError) {
      throw new Error('Transaction ' + tx + ' became signed after a validator response error. ' + submissionError);
    }
    return receipt;
  }

  async #resolvePending() {
    const run = this.writes.mission;
    const { lock, settle, leave } = run.pending;
    let locks = run.locks;
    if (lock) locks = [...locks, lock];
    if (settle) locks = locks.filter(id => id !== settle);
    const { pending, ...rest } = run;
    await this.writes.saveMission({ ...rest, locks, leave: leave ?? rest.leave },
      { returnedTx: pending.cleanup ? pending.tx : undefined });
  }

  #assertAccepted(receipt) {
    if (receipt.status === 'rejected') {
      const error = new Error('The public testnet validator refused ' + receipt.tx + ' (' + resultCodeName(receipt.resultCode) + ').');
      error.resultCode = receipt.resultCode;
      throw error;
    }
    return { tx: receipt.tx, details: receipt.details };
  }

  async #checkBalance(wallet, debit) {
    const reserve = wallet.address === this.node.wallet.address ? fee : 0n;
    if (await this.balance(wallet.address) < debit + reserve) {
      throw new TestnetMissionBlocked('The wallet balance is too low for the mission, including any unstake reserve.');
    }
  }

  async #transfer(wallet, to, principal, signal, options) {
    const debit = (wallet.address === to ? 0n : principal) + fee;
    return this.#assertAccepted(await this.#send(async () => {
      await this.#checkBalance(wallet, debit);
      const payload = wallet.address === this.node.wallet.address
        ? (await this.node.prepareTransferOperation(to, tnk(principal))).payload
        : await applyStateMessageFactory(wallet, this.node.config).buildPartialTransferOperationMessage(
          wallet.address, to, bigIntTo16ByteBuffer(principal), await this.node.state.getIndexerSequenceState(), 'json');
      return { payload, tx: payload.tro.tx };
    }, fee, signal, options));
  }

  async #fund(wallet, debit, signal, options) {
    if (wallet.address === this.node.wallet.address) return;
    const balance = await this.balance(wallet.address);
    if (debit > balance) await this.#transfer(this.node.wallet, wallet.address, debit - balance, signal, options);
  }

  async transfer({ from, to, amount }, signal, { publication = false } = {}) {
    if (!this.wallets.some(wallet => wallet.address === to)) throw new Error('Send mission TNK to a wallet in this mission so it can be returned.');
    const wallet = this.peer(from);
    const principal = amountInUnits(amount);
    await this.#fund(wallet, (wallet.address === to ? 0n : principal) + fee, signal);
    return this.#transfer(wallet, to, principal, signal, { publication });
  }

  async insufficient(signal) {
    const { config, state } = this.node;
    const wallet = this.peer(2);
    const to = this.node.wallet.address;
    const amount = units('0.04');
    await this.#fund(wallet, amount, signal);
    const sent = await this.#send(async () => {
      const payload = await applyStateMessageFactory(wallet, config).buildPartialTransferOperationMessage(
        wallet.address, to, bigIntTo16ByteBuffer(amount), await state.getIndexerSequenceState(), 'json');
      await this.node.validateTransfer(normalizeMessageByOperationType(payload, config)).then(
        () => { throw new Error('The public testnet node accepted a transfer without enough TNK for its fee.'); },
        error => { if (error.resultCode !== resultCodes.RESULT_CODE_TRANSFER_INSUFFICIENT_BALANCE) throw error; },
      );
      return { payload, tx: payload.tro.tx };
    }, fee, signal);
    return { ...sent, amount: tnk(amount) };
  }

  async lock(args, signal, prepared) {
    const wallet = this.peer(args.from);
    const terms = { ...args, refundAddress: args.refundAddress ?? wallet.address };
    for (const address of [terms.claimAddress, terms.refundAddress, terms.feeRecipient].filter(value => value !== undefined)) {
      if (!this.wallets.some(account => account.address === address)) throw new Error('Use mission wallets for escrow recipients so the TNK can be returned.');
    }
    const now = BigInt(await this.node.getCurrentEpoch());
    if (!/^\d{1,20}$/.test(terms.refundEpoch) || BigInt(terms.refundEpoch) > now + 3n) {
      throw new Error('Choose a refund deadline within the next three signed epochs.');
    }
    const debit = amountInUnits(args.amount) + units(args.appFee ?? '0') + fee;
    await this.#fund(wallet, debit, signal);
    return this.#assertAccepted(await this.#send(async () => {
      await this.#checkBalance(wallet, debit);
      const payload = prepared ?? await testnetLockPayload(this.node, terms, wallet);
      return { payload, tx: payload.hlo.tx };
    }, fee, signal));
  }

  async settlement(kind, args, signal, { cleanup = false } = {}) {
    if (!this.writes.mission.locks.includes(args.lockId)) throw new Error('Choose an unsettled lock from this mission.');
    const wallet = this.peer(args.from);
    return this.#assertAccepted(await this.#send(async () => {
      const payload = await testnetSettlementPayload(this.node, args, kind, wallet);
      return { payload, tx: (payload.hco ?? payload.hro).tx };
    }, 0n, signal, { cleanup, journal: { settle: args.lockId } }));
  }

  async validator(join, signal, { cleanup = false } = {}) {
    const node = this.node;
    return this.#assertAccepted(await this.#send(async () => {
      const { wallet } = node;
      const entry = await node.state.getNodeEntry(wallet.address);
      if (join && (!entry?.isWhitelisted || entry.isWriter || entry.isIndexer)) {
        throw new TestnetMissionBlocked('Use a whitelisted wallet that is not already a validator.');
      }
      if (!join && (!entry?.isWriter || entry.isIndexer)) throw new TestnetMissionBlocked('Wait for the validator role before leaving.');
      await this.#checkBalance(wallet, fee + (join ? stake : 0n));
      const factory = applyStateMessageFactory(wallet, node.config);
      const validity = await node.state.getIndexerSequenceState();
      const payload = join ? await factory.buildPartialAddWriterMessage(wallet.address, node.state.writingKey, validity, 'json')
        : await factory.buildPartialRemoveWriterMessage(wallet.address, entry.wk, validity, 'json');
      return { payload, tx: payload.rao.tx };
    }, fee, signal, { cleanup, journal: { leave: join } }));
  }

  async validate(payload, kind) {
    const normalized = normalizeMessageByOperationType(payload, this.node.config);
    const validate = kind === 'transfer' ? 'validateTransfer' : 'validateHtlc';
    return this.node[validate](normalized);
  }

  waitForWriter(signal) {
    return waitForTestnet('the local validator role', () => this.node.state.isWritable(), confirmationMs(this.node.config), signal);
  }

  async waitEpoch(epoch, signal) {
    const node = this.node;
    const current = BigInt(await node.getCurrentEpoch());
    await waitForTestnet('the signed refund epoch', async () => BigInt(await node.getCurrentEpoch()) >= epoch,
      Number(max(epoch - current, 0n) + 1n) * epochMs(node.config), signal);
  }

  async clean({ finish = false, wait = false, signal } = {}) {
    const run = this.writes.mission;
    if (!run) return true;
    if (run.pending) {
      this.assertReady();
      const { tx } = run.pending;
      if (!await readLocalSigned(this.node, tx)) {
        if (!wait) return false;
        try {
          await this.confirm(this.node, tx, this.rpc(), { signal, fetcher: this.fetcher });
        } catch { return false; }
      }
      await this.#resolvePending();
    }
    if (this.writes.mission.leave) await this.validator(false, signal, { cleanup: true });
    const { helpers, locks } = this.writes.mission;
    for (const id of locks) {
      const lock = await this.node.getHtlc(id);
      if (lock?.status === 'PENDING' && BigInt(await this.node.getCurrentEpoch()) >= BigInt(lock.refundEpoch)) {
        if (!this.wallets.length) this.wallets = [this.node.wallet];
        await this.settlement('refund', { lockId: id }, signal, { cleanup: true });
      }
    }
    for (const [index, address] of helpers.entries()) {
      const balance = await this.balance(address);
      if (!balance) continue;
      const store = this.helperStores[index];
      const wallet = this.wallets[index + 1]?.address === address ? this.wallets[index + 1] : await store.load();
      if (wallet.address !== address) throw new Error('A helper wallet has changed. Its TNK could not be returned.');
      if (balance <= fee) await this.#fund(wallet, balance + fee, signal, { cleanup: true });
      await this.#transfer(wallet, this.node.wallet.address, balance <= fee ? balance : balance - fee, signal, { cleanup: true });
    }
    if (this.writes.mission.locks.length) return false;
    await this.writes.saveMission(finish ? null : { ...this.writes.mission, helpers: [] });
    this.wallets = [];
    return true;
  }
}
