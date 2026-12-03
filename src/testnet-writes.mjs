import { join } from 'node:path';
import { isAddressValid } from 'trac-msb/src/core/state/utils/address.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { readLocalSigned, validatorStatus } from './node.mjs';
import { amountInUnits, assertTestnetWriter, tnk, waitFor } from './rails.mjs';
import { readJson, writeJson } from './storage.mjs';

export const testnetFee = '0.03';
export const testnetStake = '0.30';
export const testnetJoinCost = '0.33';
const defaultBudget = '1';
const feeUnits = amountInUnits(testnetFee);
const stakeUnits = amountInUnits(testnetStake);
const confirmationTimeout = 20_000;
const actions = ['transfer', 'become_validator', 'unstake'];

export class TestnetWrites {
  #ledger;
  #signal = new AbortController();
  #inFlight;
  #nextWriteAt = 0;

  constructor(data, node, { assertNetwork = assertTestnetWriter } = {}) {
    this.node = node;
    this.assertNetwork = assertNetwork;
    this.assertNetwork(node);
    this.address = node.wallet.address;
    this.path = join(data, 'testnet-spending.json');
  }

  get busy() { return Boolean(this.#inFlight); }

  useNode(node) {
    this.assertNetwork(node);
    if (node.wallet.address !== this.address) throw new Error('The reconnected node uses a different Challenge wallet.');
    this.node = node;
  }

  async open(budget) {
    const saved = await readJson(this.path);
    if (saved && saved.address !== this.address) {
      throw new Error('The public testnet budget belongs to a different Challenge wallet.');
    }
    const cap = amountInUnits(budget ?? saved?.cap ?? defaultBudget, { allowZero: true });
    const used = amountInUnits(saved?.used ?? '0', { allowZero: true });
    if (cap < used) throw new Error('The testnet TNK budget cannot be lower than the amount already reserved.');
    this.#ledger = saved ?? { address: this.address, used: '0', transactions: {} };
    await this.#save({ ...this.#ledger, cap: tnk(cap) });
  }

  async #save(ledger) {
    await writeJson(this.path, ledger);
    this.#ledger = ledger;
  }

  async #receipt(receipt) {
    if (receipt.status === 'pending' && await readLocalSigned(this.node, receipt.tx)) {
      return { ...receipt, status: 'confirmed' };
    }
    return receipt;
  }

  async status({ readNode = true } = {}) {
    const { cap, used, transactions } = this.#ledger;
    return { cap, used, remaining: tnk(amountInUnits(cap, { allowZero: true }) - amountInUnits(used, { allowZero: true })),
      unit: 'TNK', busy: this.busy, localWriter: readNode && this.node.state.isWritable(),
      transactions: Object.fromEntries(await Promise.all(Object.entries(transactions).map(async ([action, receipt]) =>
        [action, readNode ? await this.#receipt(receipt) : receipt]))) };
  }

  async #plan(action, args) {
    this.assertNetwork(this.node);
    if (this.node.wallet.address !== this.address || args.from !== undefined || args.peer !== undefined) {
      throw new Error('Public testnet writes use your own Challenge wallet.');
    }
    if (!actions.includes(action)) throw new Error('Choose transfer, become_validator, or unstake.');
    const node = this.node;
    if (!(node.getConfirmedLength() > 0)) throw new Error('Wait for signed public testnet state before spending TNK.');
    if (node.handleGetFee() !== feeUnits) throw new Error('The public testnet fee differs from the Challenge fee.');
    const entry = await node.state.getNodeEntry(this.address);
    const stake = action === 'become_validator' ? stakeUnits : 0n;
    let principal = 0n;
    let transfer = {};
    if (action === 'transfer') {
      if (typeof args.to !== 'string' || !isAddressValid(args.to, node.config.addressPrefix)) {
        throw new Error('Enter a valid public testnet recipient address.');
      }
      const amount = amountInUnits(args.amount);
      const self = args.to === this.address;
      principal = self ? 0n : amount;
      transfer = { to: args.to, amount: tnk(amount), self };
    }
    const total = tnk(principal + stake + feeUnits);
    const quote = { action, ...transfer, fee: testnetFee, ...(stake > 0n && { stake: testnetStake }), total, unit: 'TNK' };
    return { entry, quote, cost: principal + stake + feeUnits };
  }

  async quote(action, args) {
    return (await this.#plan(action, args)).quote;
  }

  submit(action, args) {
    if (this.#inFlight) throw new Error('A public testnet write is already in progress.');
    this.#signal.signal.throwIfAborted();
    this.#inFlight = this.#submit(action, args).finally(() => { this.#inFlight = null; });
    return this.#inFlight;
  }

  async #submit(action, args) {
    const signal = this.#signal.signal;
    const { entry, quote, cost } = await this.#plan(action, args);
    if (typeof args.confirmTnk !== 'string' || amountInUnits(args.confirmTnk, { allowZero: true }) !== cost) {
      throw new Error('Confirm ' + quote.total + ' TNK first.');
    }
    if (action === 'become_validator' && (!entry?.isWhitelisted || entry.isWriter || entry.isIndexer || this.node.state.isWritable())) {
      throw new Error('The wallet must be whitelisted and eligible before it can become a validator.');
    }
    if (action === 'unstake' && (!entry?.isWriter || entry.isIndexer)) {
      throw new Error('Only a public testnet validator can unstake with this tool.');
    }
    const saved = this.#ledger;
    const previous = saved.transactions[action];
    const previousTx = typeof args.previousTx === 'string' ? args.previousTx.toLowerCase() : null;
    if (previous && (await this.#receipt(previous)).status === 'pending' && previousTx !== previous.tx) {
      throw new Error('Check the previous transaction ' + previous.tx + ' first. To authorize a new attempt, acknowledge that hash as previousTx.');
    }
    const reserveExit = action === 'become_validator' || action === 'transfer' && entry?.isWriter && !entry.isIndexer;
    const used = amountInUnits(saved.used, { allowZero: true }) + cost;
    if (used + (reserveExit ? feeUnits : 0n) > amountInUnits(saved.cap, { allowZero: true })) {
      throw new Error('The public testnet TNK budget is too low, including any reserved unstake fee.');
    }
    const balance = entry ? bufferToBigInt(entry.balance) : 0n;
    if (balance < cost + (action === 'transfer' && reserveExit ? feeUnits : 0n)) {
      throw new Error('The confirmed wallet balance is too low, including any reserved unstake fee.');
    }
    if (performance.now() < this.#nextWriteAt) throw new Error('Wait a second between public testnet submissions.');
    await waitFor('a public testnet validator connection',
      () => this.node.network.validatorConnectionManager.connectionCount() > 0, { timeout: 10_000, signal });
    signal.throwIfAborted();
    const { tx, send } = await this.#prepare(action, quote, entry);
    this.assertNetwork(this.node);
    signal.throwIfAborted();

    // Persist the gross debit and hash before sending. A lost reply can still mean the network received it.
    const receipt = { ...quote, tx, status: 'pending' };
    await this.#save({ ...saved, used: tnk(used), transactions: { ...saved.transactions, [action]: receipt } });
    if (signal.aborted) {
      await this.#save(saved);
      signal.throwIfAborted();
    }
    this.#nextWriteAt = performance.now() + 1_000;
    try {
      await send();
    } catch {
      // A signed lookup resolves an ambiguous submission response.
    }
    try {
      await waitFor('signed public testnet confirmation', () => readLocalSigned(this.node, tx),
        { timeout: confirmationTimeout, signal });
    } catch {
      return { ...receipt, message: 'Signed confirmation is pending for ' + tx + '. Check status before retrying.' };
    }
    const confirmed = { ...receipt, status: 'confirmed' };
    await this.#save({ ...this.#ledger, transactions: { ...this.#ledger.transactions, [action]: confirmed } });
    return { ...confirmed, ...(action !== 'transfer' && await validatorStatus(this.node, this.address)) };
  }

  async #prepare(action, quote, entry) {
    const node = this.node;
    if (action === 'transfer') {
      const prepared = await node.prepareTransferOperation(quote.to, quote.amount);
      if (tnk(prepared.totalDeductedAmount) !== quote.total) throw new Error('The transfer cost changed. Request a new quote.');
      return { tx: prepared.payload.tro.tx, send: () => node.submitPreparedTransferOperation(prepared) };
    }
    const factory = applyStateMessageFactory(node.wallet, node.config);
    const validity = await node.state.getIndexerSequenceState();
    // Use the same messages as MSB's requestWriterRole, retaining the hash for signed confirmation.
    const payload = action === 'become_validator'
      ? await factory.buildPartialAddWriterMessage(this.address, node.state.writingKey, validity, 'json')
      : await factory.buildPartialRemoveWriterMessage(this.address, entry.wk, validity, 'json');
    return { tx: payload.rao.tx, send: () => node.broadcastPartialTransaction(payload) };
  }

  async close() {
    this.#signal.abort();
    await this.#inFlight?.catch(() => {});
  }
}
