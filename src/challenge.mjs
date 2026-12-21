import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { checkEndpoints } from './endpoints.mjs';
import { Findings } from './findings.mjs';
import { homeRouterSetting, readHomeRouter } from './home-router.mjs';
import { Missions } from './missions.mjs';
import { maxWaitSeconds, testnetFaucet } from './mission-options.mjs';
import { frozenStatus, frozenWarning, nodeDetails, nodeHealth, nodeStatus, RECOVER_MS, RECOVERY_GAP_MS,
  sampleSync, SYNC_SAMPLE_MS, startBetaReader, startBetaWallet, validatorStatus, walletStatus } from './node.mjs';
import { panels } from './panels.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { networkMode } from './rails.mjs';
import { createRelay } from './relay.mjs';
import { readJson, writeJson } from './storage.mjs';
import { TestnetMissions, TestnetMissionBlocked } from './testnet-missions.mjs';
import { TestnetWrites, testnetJoinCost } from './testnet-writes.mjs';
import { htlc, transfer } from './transactions.mjs';
import { generateWallet, WalletStore } from './wallet.mjs';
import { msbVersion } from './versions.mjs';
import { fileWhitelistRequest, whitelistIssues } from './whitelist-requests.mjs';

// After a whitelist request with the user's 0.33 TNK consent, check this often and join once whitelisted.
export const AUTO_JOIN_MS = 60_000;
const SUBMIT_GRACE_MS = 10 * 60_000;
const NODE_LOG_MS = 60_000;
// A node that will not close must not leave the Challenge reconnecting forever.
export const RECONNECT_LIMIT_MS = 120_000;

function waitBudget(seconds) {
  if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 1 || seconds > maxWaitSeconds)) {
    throw new Error('Choose a wait between 1 and ' + maxWaitSeconds + ' seconds.');
  }
  return seconds;
}

/** A one-line answer for "Check again" (the hub shows the tool's message; without one it said "The app ran the tool"). */
export function whitelistMessage({ state, stake, request, frozen }) {
  if (frozen) return 'The local whitelist view may be out of date. The Challenge reconnects the node automatically.';
  const join = request?.joinWhenWhitelisted;
  if (state === 'indexer') return 'This wallet is an indexer.';
  if (state === 'validator') return 'This wallet is a validator (stake ' + stake + ' TNK).';
  if (state === 'whitelisted') {
    if (join && request.join?.status === 'waiting') return 'Whitelisted. The automatic validator join is waiting: ' + request.join.message;
    if (join) return 'Whitelisted. The Challenge is joining as a validator now (' + testnetJoinCost + ' TNK).';
    return 'Whitelisted. Use Become a validator to stake 0.30 TNK and pay the 0.03 TNK fee.';
  }
  if (state === 'requested' && request?.url) {
    return 'Not whitelisted yet. Your request is open: ' + request.url + '.' +
      (join ? ' The Challenge joins as a validator once you are whitelisted.' : '');
  }
  if (state === 'requested') return 'Your request was not sent yet. Open this link to file it on GitHub: ' + request.link;
  return 'Not whitelisted. Use Request whitelisting to send your address to the testnet operator.';
}

export class Challenge {
  #tail = Promise.resolve();
  #closing = false;
  #homeRouter = false;
  #autoJoinTimer = null;
  #syncTimer = null;
  #autoJoinRun = null;
  #lastHealth;
  #lastHealthLog;
  #lastReads = {};
  #recoveryQueued = false;
  #lastRecovery;
  #recoveries = { count: 0, lastAt: null, lastResult: null };
  #testnetWritePending = false;
  #cleanupQueued = false;
  #cleanupStop = new AbortController();

  constructor(data, mode, { gh, issueClient, whitelistClient, relay, autoJoinMs = AUTO_JOIN_MS, log = () => {}, readOnly = false, tnkBudget,
    logMsb = () => {}, reconnectLimitMs = RECONNECT_LIMIT_MS, openTestnetReader = startBetaReader, openTestnetWallet = startBetaWallet, assertTestnetNetwork, testnetMissionOptions, testnetClock } = {}) {
    this.data = data;
    this.mode = networkMode(mode);
    this.log = log;
    this.logMsb = logMsb;
    this.reconnectLimitMs = reconnectLimitMs;
    this.startedAt = new Date().toISOString();
    this.walletStore = new WalletStore(data);
    // Test runs (node --test sets NODE_TEST_CONTEXT) never reach the live filing service unless a test passes a relay.
    this.relay = relay ?? (process.env.NODE_TEST_CONTEXT ? undefined : createRelay({ loadWallet: () => this.walletStore.load() }));
    this.findings = new Findings(data, gh, issueClient, () => ({
      relay: this.address ? this.relay : undefined, address: this.address, contact: this.missions.settings.contact,
    }));
    this.missions = new Missions(data, this.findings, log);
    this.notesFile = join(data, 'notes.json');
    this.whitelistQueue = join(data, 'whitelist-requests.json');
    this.testnetWhitelist = join(data, 'testnet-whitelist-request.json');
    this.whitelistClient = whitelistClient ?? whitelistIssues(gh);
    this.autoJoinMs = autoJoinMs;
    this.network = null;
    this.testnet = null;
    this.writes = null;
    this.readOnly = readOnly;
    this.tnkBudget = tnkBudget;
    this.openTestnetReader = openTestnetReader;
    this.openTestnetWallet = openTestnetWallet;
    this.assertTestnetNetwork = assertTestnetNetwork;
    this.testnetMissionOptions = testnetMissionOptions;
    this.testnetClock = testnetClock;
  }

  get localNode() {
    if (this.mode !== 'testnet') return this.network?.primary;
    return this.#recoveries.lastResult === 'reconnecting' || this.#recoveries.lastResult === 'failed' ? null : this.testnet?.node;
  }

  get rpc() { return this.mode === 'testnet' ? this.testnet?.rpc : this.network?.rpc; }

  async start({ onReader = () => {} } = {}) {
    this.#syncTimer ??= setInterval(() => {
      try { this.#sampleNode(); } catch {}
    }, SYNC_SAMPLE_MS);
    this.#syncTimer.unref?.();
    await this.missions.load();
    await this.findings.recoverAutomatic();
    const exists = await access(this.walletStore.path).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    const wallet = exists ? await this.walletStore.load() : null;
    this.address = wallet?.address;
    if (this.mode !== 'testnet') return;
    this.#homeRouter = (await readHomeRouter(this.data)) ?? false;
    if (this.readOnly) {
      if (this.tnkBudget !== undefined) throw new Error('A TNK budget requires a wallet-backed public testnet session.');
      this.testnetSession = 'reader';
      onReader();
      this.testnet = await this.openTestnetReader(this.data, this.#homeRouter);
      this.#sampleNode();
      return;
    }
    this.testnetSession = 'setup';
    if (wallet) await this.#connectWallet(wallet);
  }

  async #connectWallet(wallet) {
    const session = await this.openTestnetWallet(this.data, wallet, this.#homeRouter);
    try {
      const writes = new TestnetWrites(this.data, session.node, { assertNetwork: this.assertTestnetNetwork,
        ...this.testnetClock, settings: () => this.missions.settings });
      await writes.open(this.tnkBudget);
      this.testnet = session;
      this.writes = writes;
      this.testnetMissions = new TestnetMissions(this.data, writes, {
        ...this.testnetMissionOptions, rpc: () => this.testnet.rpc,
        health: () => ({ ...this.#testnetHealth(), recoveries: this.#recoveries }),
      });
      this.testnetSession = 'wallet';
      this.#sampleNode();
      this.#armAutoJoin();
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  async #changeWallet(name, args) {
    const setup = this.testnetSession === 'setup';
    if (setup && name === 'wallet_create' && this.address) {
      await this.#connectWallet(await this.walletStore.load());
      return { address: this.address };
    }
    const result = name === 'wallet_create' ? await this.walletStore.create() : await this.walletStore.import(args.file);
    this.address = result.address;
    if (setup) await this.#connectWallet(await this.walletStore.load());
    return result;
  }

  async status() {
    const [node, wallet, validator, findings, issueUsage, spending] = await Promise.all([
      this.#nodeStatus(), this.#wallet(),
      this.#validator(), this.findings.list(), this.findings.autoStatus(this.missions.settings.autoIssueDailyLimit),
      this.writes?.status({ readNode: this.#canReadTestnet() }),
    ]);
    const privateNetwork = this.#networkStatus();
    const active = this.missions.status();
    const missionList = this.missions.list();
    const autopilot = this.missions.autopilotStatus();
    const testnetQuote = spending && this.missions.testnetPlan({}, { autopilot: true, spending, balance: wallet.balance }).quote;
    const automaticIssues = { ...issueUsage, last: findings.find(finding => finding.automatic)?.automatic ?? null };
    return { running: !this.#closing, startedAt: this.startedAt, mode: this.mode, msb: msbVersion(),
      ...node, wallet, validator, ...(spending && { spending }), privateNetwork, active, autopilot, automaticIssues,
      missionSettings: this.missions.settings,
      panels: panels({ node, wallet, validator, privateNetwork, missions: missionList, results: this.missions.results,
        findings, active, autopilot, automaticIssues, autopilotBudget: this.missions.autopilotBudget(),
        explore: this.missions.settings.explore, spending, testnetQuote }),
    };
  }

  async #nodeStatus() {
    // Take the node snapshot first; reading the saved setting afterwards keeps one reply from mixing two nodes.
    if (this.mode !== 'testnet') return { ...await nodeStatus(this.localNode, this.mode, this.rpc), ...await this.#homeRouterProfile() };
    const health = this.#testnetHealth();
    const details = await this.#testnetDetails(health);
    return { ...health, ...details, ...await this.#homeRouterProfile(), testnetSession: this.testnetSession, recoveries: this.#recoveries };
  }

  async #homeRouterProfile() {
    const saved = await readHomeRouter(this.data);
    return { homeRouter: saved ?? false, homeRouterConfigured: saved !== null, homeRouterActive: this.#homeRouter };
  }

  #testnetDetails(health) {
    return this.#readTestnet('node', node => nodeDetails(node, 'testnet', health.signed), { epoch: null });
  }

  #testnetHealth(now = Date.now()) {
    const node = this.localNode;
    if (node) return this.#lastHealth = nodeHealth(node, 'testnet', this.rpc, now);
    if (!this.#lastHealth?.frozen) return nodeHealth(null, 'testnet', this.rpc, now);
    const frozen = frozenStatus(Date.parse(this.#lastHealth.frozen.since), now);
    const retry = this.#recoveries.lastResult === 'failed' ? ' The last reconnect failed. The Challenge will try again.' : '';
    return { ...this.#lastHealth, peers: 0, replication: { ...this.#lastHealth.replication, connections: 0 },
      frozen, warning: frozenWarning(frozen) + retry };
  }

  #sampleNode() {
    if (this.mode !== 'testnet') {
      sampleSync(this.localNode);
      return;
    }
    if (!this.testnet) return;
    const now = Date.now();
    let health;
    try { health = this.#testnetHealth(now); } catch { return; }
    if (this.#lastHealthLog === undefined || now - this.#lastHealthLog >= NODE_LOG_MS) {
      this.#lastHealthLog = now;
      const { peers: connections, signed: confirmed, unsigned: unconfirmed, replication, frozen = null } = health;
      const { state = null, systemLength = null, systemSignedLength = null } = replication?.stall ?? {};
      this.logMsb('INFO', 'Testnet node ' + JSON.stringify({
        connections, confirmed, unconfirmed, stallGuard: { state, systemLength, systemSignedLength },
        frozen, recoveries: this.#recoveries,
      }));
      // Keep the last readable signed data even when nobody has opened the panels yet.
      if (this.#canReadTestnet()) void Promise.allSettled([this.#testnetDetails(health), this.#wallet(), this.#validatorOnNode()]);
    }
    if (health.synced) this.#queueMissionCleanup();
    if (this.#recoveryQueued || !this.#shouldRecover(health, now)) return;
    this.#recoveryQueued = true;
    void this.#exclusive(() => this.#recoverTestnet()).catch(() => {}).finally(() => { this.#recoveryQueued = false; });
  }

  #queueMissionCleanup() {
    if (this.#closing || this.#cleanupQueued || this.missions.active || !this.writes?.mission) return;
    this.#cleanupQueued = true;
    void this.#exclusive(async () => {
      if (this.#closing || this.missions.active || !this.writes?.mission) return;
      this.testnetMissions.assertReady();
      await this.testnetMissions.clean({ finish: true, signal: this.#cleanupStop.signal });
    }).catch(error => {
      if (!this.#closing) this.log('Testnet TNK return is pending. ' + error.message);
    }).finally(() => { this.#cleanupQueued = false; });
  }

  #shouldRecover({ frozen }, now) {
    return !this.#closing && (this.#lastRecovery === undefined || now - this.#lastRecovery >= RECOVERY_GAP_MS) &&
      (this.#recoveries.lastResult === 'failed' || (frozen && now - Date.parse(frozen.since) >= RECOVER_MS));
  }

  async #recoverTestnet() {
    const now = Date.now();
    if (!this.#shouldRecover(this.#testnetHealth(now), now)) return;
    this.#lastRecovery = now;
    const attempt = { count: this.#recoveries.count + 1, lastAt: new Date(now).toISOString() };
    this.#recoveries = { ...attempt, lastResult: 'reconnecting' };
    let timer;
    try {
      await Promise.race([this.testnet.restart(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('The node did not reconnect within ' + this.reconnectLimitMs / 1000 + ' s.')), this.reconnectLimitMs);
        timer.unref?.();
      })]);
      this.writes?.useNode(this.testnet.node);
      this.#recoveries = { ...attempt, lastResult: 'reconnected' };
      this.#autoJoinRun = null;
      this.logMsb('INFO', 'Reconnected the testnet node.');
    } catch (error) {
      this.#recoveries = { ...attempt, lastResult: 'failed' };
      this.logMsb('ERROR', 'Could not reconnect the testnet node.', error);
    } finally {
      clearTimeout(timer);
    }
  }

  #canReadTestnet() {
    return Boolean(this.localNode && !this.#lastHealth?.frozen);
  }

  async #readTestnet(key, read, fallback) {
    const node = this.localNode;
    if (this.mode !== 'testnet') return read(node);
    const previous = this.#lastReads[key] ??= {};
    if (this.#canReadTestnet()) {
      if (previous.node !== node || !previous.pending) {
        previous.node = node;
        previous.pending = Promise.resolve().then(() => read(node));
      }
      const pending = previous.pending;
      try {
        const value = await pending;
        if (node === this.localNode) {
          previous.value = value;
          return value;
        }
      } catch (error) {
        if (node === this.localNode && this.#canReadTestnet()) throw error;
      } finally {
        if (previous.pending === pending) previous.pending = null;
      }
    }
    return previous.value ?? fallback;
  }

  #wallet() {
    return this.#readTestnet('wallet', node => walletStatus(node, this.address), { address: this.address, balance: null, unit: 'TNK' });
  }

  #validatorOnNode() {
    return this.#readTestnet('validator', node => validatorStatus(node, this.address), { state: 'none', stake: '0' });
  }

  async #validator() {
    const state = await this.#validatorOnNode();
    if (state.state === 'none' && this.address && this.mode === 'private') {
      const queue = await readJson(this.whitelistQueue, []);
      if (queue.some(item => item.address === this.address)) return { ...state, state: 'requested' };
    }
    if (this.address && this.mode === 'testnet') {
      const request = await readJson(this.testnetWhitelist);
      // Version 1 requests were only saved locally and never reached the operator: treat them as not requested.
      if (request?.version === 2 && request.address === this.address) {
        const { url, link, joinWhenWhitelisted, join } = request;
        const info = { url, link, joinWhenWhitelisted: Boolean(joinWhenWhitelisted), ...(join && { join }) };
        return { ...state, ...(state.state === 'none' && { state: 'requested' }), request: info };
      }
    }
    return state;
  }

  #networkStatus() {
    return { running: Boolean(this.network), nodes: this.network?.nodes.length ?? 0,
      ...(this.network && { peers: this.network.peers, rpc: this.network.rpc.url }) };
  }

  #private() {
    if (this.mode !== 'private') throw new Error('This operation is available only on a private Challenge network.');
    if (!this.network) throw new Error('Start the private network first.');
    return this.network;
  }

  #missionNetwork() {
    if (this.readOnly) throw new Error('Private missions are unavailable in a read-only testnet session.');
    return this.network;
  }

  #exclusive(work) {
    const next = this.#tail.then(work);
    this.#tail = next.catch(() => {});
    return next;
  }

  #mutate(work, { duringMission = false } = {}) {
    return this.#exclusive(() => {
      if (this.#closing) throw new Error('The Challenge is stopping.');
      if (this.missions.active && !duringMission) throw new Error('Wait for the running mission to finish.');
      return work();
    });
  }

  async #up(args) {
    this.#missionNetwork();
    if (this.network) return this.#networkStatus();
    let wallet;
    if (this.mode === 'private') {
      if (!existsSync(this.walletStore.path)) await this.walletStore.create();
      wallet = await this.walletStore.load();
    } else {
      // The independent loopback ledger has its own funded identity.
      wallet = await generateWallet();
    }
    const network = new PrivateNetwork(this.data, wallet, { peers: args.peers });
    await network.open();
    if (this.mode === 'private') this.address = wallet.address;
    this.network = network;
    this.missions.artifacts = {};
    this.log('Private network started with ' + network.nodes.length + ' nodes.');
    return this.#networkStatus();
  }

  async #down({ allMissions = false } = {}) {
    const network = this.network;
    if (allMissions || this.missions.active?.network === 'private') await this.missions.stop();
    this.network = null;
    if (network) {
      await network.close();
      this.log('Private network stopped.');
    }
    return this.#networkStatus();
  }

  async #requestWhitelist() {
    if (!this.address) throw new Error('Create or import a Challenge wallet first.');
    const queue = await readJson(this.whitelistQueue, []);
    const existing = queue.find(item => item.address === this.address);
    if (existing) return existing;
    const request = { address: this.address, requestedAt: new Date().toISOString(), network: 'private' };
    await writeJson(this.whitelistQueue, [...queue, request]);
    return request;
  }

  #publicWrites() {
    if (!this.writes) throw new Error('Start a wallet-backed public testnet session before using test TNK.');
    if (!this.localNode) throw new Error('The Challenge is reconnecting the testnet node.');
    return this.writes;
  }

  async #submitTestnet(action, args) {
    const writes = this.#publicWrites();
    if (this.#testnetWritePending || writes.busy) throw new Error('A public testnet write is already in progress.');
    this.#testnetWritePending = true;
    try {
      return await this.#mutate(() => {
        if (this.missions.active?.network === 'testnet') throw new Error('Wait for the running mission to finish.');
        return this.#publicWrites().submit(action, args);
      }, { duringMission: true });
    } finally {
      this.#testnetWritePending = false;
    }
  }

  async #requestTestnetWhitelist(args = {}) {
    this.#publicWrites();
    const { state } = await this.#validator();
    if (state !== 'none' && state !== 'requested') return { address: this.address, state, message: 'This wallet is already whitelisted.' };
    const joinWhenWhitelisted = args.joinWhenWhitelisted ?? args.confirmTnk !== undefined;
    if (typeof joinWhenWhitelisted !== 'boolean') throw new Error('joinWhenWhitelisted must be true or false.');
    if (joinWhenWhitelisted && args.confirmTnk !== testnetJoinCost) {
      throw new Error('Confirm ' + testnetJoinCost + ' TNK (0.30 stake + 0.03 fee) to join as a validator once whitelisted, ' +
        'or pass joinWhenWhitelisted: false.');
    }
    const previous = await readJson(this.testnetWhitelist);
    const same = previous?.version === 2 && previous.address === this.address;
    const filing = same && previous.url ? { filed: true, url: previous.url }
      : await fileWhitelistRequest(this.whitelistClient, this.address, this.relay);
    const request = { version: 2, address: this.address, network: 'testnet',
      requestedAt: same ? previous.requestedAt : new Date().toISOString(),
      ...(filing.url ? { url: filing.url } : { link: filing.link }),
      joinWhenWhitelisted, ...(joinWhenWhitelisted && { confirmTnk: testnetJoinCost }) };
    await writeJson(this.testnetWhitelist, request);
    this.#armAutoJoin();
    const message = (filing.url
      ? 'Whitelist request on GitHub: ' + filing.url + '. The testnet operator whitelists the address and closes the issue.'
      : 'The request could not be sent automatically. Open this link to file the request: ' + filing.link) +
      (joinWhenWhitelisted ? ' Once whitelisted, the Challenge joins as a validator on its own (' + testnetJoinCost + ' TNK).' : '');
    return { ...request, state: 'requested', message };
  }

  #armAutoJoin() {
    if (this.#autoJoinTimer || this.#closing || this.mode !== 'testnet' || this.testnetSession !== 'wallet') return;
    this.#autoJoinTimer = setInterval(() => { void this.#autoJoinTick(); }, this.autoJoinMs);
    this.#autoJoinTimer.unref?.();
    void this.#autoJoinTick();
  }

  #stopAutoJoin() {
    clearInterval(this.#autoJoinTimer);
    this.#autoJoinTimer = null;
  }

  /** Join as a validator once the operator whitelists the address, with the consent stored by the request. */
  async autoJoinTick() { return this.#autoJoinTick(); }

  async #autoJoinTick() {
    if (this.#autoJoinRun || this.#closing) return;
    const run = Symbol();
    this.#autoJoinRun = run;
    try {
      const request = await readJson(this.testnetWhitelist);
      if (this.#autoJoinRun !== run) return;
      if (request?.version !== 2 || request.address !== this.address || !request.joinWhenWhitelisted ||
        request.join?.status === 'joined') {
        this.#stopAutoJoin();
        return;
      }
      if (!this.#canReadTestnet()) return;
      const node = this.localNode;
      const { state } = await validatorStatus(node, this.address);
      if (!['validator', 'indexer', 'whitelisted'].includes(state)) return;
      await this.#mutate(async () => {
        if (this.missions.active?.network === 'testnet' || node !== this.localNode || !this.#canReadTestnet()) return;
        // A request can change while the signed read or another mutation is in progress.
        const current = await readJson(this.testnetWhitelist);
        if (current?.version !== 2 || current.address !== this.address || !current.joinWhenWhitelisted || current.join?.status === 'joined') return;
        const at = new Date().toISOString();
        if (state === 'validator' || state === 'indexer') {
          await writeJson(this.testnetWhitelist, { ...current, join: { ...current.join, status: 'joined', at } });
          this.log('Joined the public testnet as a validator.');
          this.#stopAutoJoin();
          return;
        }
        if (!this.writes || (current.join?.status === 'submitted' && Date.now() - Date.parse(current.join.at) < SUBMIT_GRACE_MS)) return;
        try {
          const receipt = await this.writes.submit('become_validator', { confirmTnk: current.confirmTnk });
          await writeJson(this.testnetWhitelist, { ...current, join: { status: 'submitted', at, ...(receipt?.tx && { tx: receipt.tx }) } });
          this.log('Whitelisted: sent the validator join (' + current.confirmTnk + ' TNK).');
        } catch (error) {
          await writeJson(this.testnetWhitelist, { ...current, join: { status: 'waiting', at, message: error.message } });
        }
      }, { duringMission: true });
    } catch {
      // A failed status read is retried at the next tick.
    } finally {
      if (this.#autoJoinRun === run) this.#autoJoinRun = null;
    }
  }

  async #changeValidator(args, joinRole) {
    const network = this.#private();
    const peer = network.peer(args.peer);
    await network.changeValidator(peer, joinRole);
    return validatorStatus(peer, peer.wallet.address);
  }

  async #notes(limit) {
    return (await readJson(this.notesFile, [])).slice(-limit);
  }

  async #addNote(text) {
    if (typeof text !== 'string' || !text.trim() || [...text].length > 300) {
      throw new Error('Enter a note of 1 to 300 characters.');
    }
    const note = { text, at: new Date().toISOString() };
    const notes = await this.#notes(199);
    await writeJson(this.notesFile, [...notes, note]);
    return note;
  }

  #runNetwork(requested) {
    return networkMode(requested ?? (this.testnetSession === 'wallet' ? 'testnet' : 'private'));
  }

  async #testnetPlan(args, autopilot) {
    if (!this.writes) throw new Error('Start a wallet-backed public testnet session before using test TNK.');
    const spending = autopilot ? await this.writes.status({ readNode: false }) : undefined;
    if (autopilot) this.#testnetHealth();
    const wallet = autopilot ? await this.#wallet() : undefined;
    return this.missions.testnetPlan(args, { autopilot, spending, balance: wallet?.balance });
  }

  async #startTestnetMission(args, autopilot) {
    if (this.#testnetWritePending || this.writes?.busy) {
      return { blocked: true, state: 'blocked', network: 'testnet', message: 'A manual public testnet write is in progress.' };
    }
    const blocked = error => ({ blocked: true, state: 'blocked', network: 'testnet', mission: args.id, message: error.message });
    try {
      if (!this.testnetMissions) throw new TestnetMissionBlocked('Start a wallet-backed public testnet session first.');
      const plan = await this.#testnetPlan(args, autopilot);
      if (plan.blocked) return plan;
      const status = this.missions.startTestnet(this.testnetMissions, args, plan, { autopilot });
      const job = this.missions.active;
      try {
        await job.started;
      } catch (error) {
        await job.done.catch(() => {});
        if (job.signal.aborted) return blocked(new Error('The public testnet mission stopped before it could start.'));
        throw error;
      }
      return status;
    } catch (error) {
      if (!(error instanceof TestnetMissionBlocked)) throw error;
      return blocked(error);
    }
  }

  async call(name, args = {}) {
    if (this.#closing) throw new Error('The Challenge is stopping.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
    switch (name) {
      case 'status': return this.status();
      case 'home_router': return homeRouterSetting(this.data, args);
      case 'notes': return { notes: await this.#notes(50) };
      case 'note_add': return this.#exclusive(() => this.#addNote(args.text));
      case 'wallet': return this.#wallet();
      case 'wallet_create':
      case 'wallet_import':
        return this.#mutate(() => this.#changeWallet(name, args), { duringMission: this.mode === 'testnet' });
      case 'faucet_link':
        return this.mode === 'testnet' ? { available: true, url: testnetFaucet }
          : { available: false, message: 'The private admin funds Challenge wallets.' };
      case 'node_status': return this.#nodeStatus();
      case 'epochs': {
        const node = this.localNode;
        if (!node) throw new Error('Start a Challenge node first.');
        return { epoch: await node.getCurrentEpoch(), consensus: await node.getConsensusConfig() };
      }
      case 'endpoints_check':
        if (!this.localNode) throw new Error('Start a Challenge node first.');
        return checkEndpoints(this.localNode, this.rpc, {
          ...(this.mode === 'private' && this.missions.artifacts), address: this.address,
        });
      case 'validator_status': return this.#validator();
      case 'check_whitelist': {
        const frozen = this.mode === 'testnet' && this.#testnetHealth().frozen;
        const state = await this.#validator();
        const result = { ...state, ...(frozen && { frozen }) };
        return { ...result, message: whitelistMessage(result) };
      }
      case 'request_whitelist':
      case 'validator_request_whitelist': return this.#mutate(() =>
        this.mode === 'testnet' ? this.#requestTestnetWhitelist(args) : this.#requestWhitelist(), { duringMission: this.mode === 'testnet' });
      case 'become_validator':
      case 'validator_join': return this.mode === 'testnet' ? this.#submitTestnet('become_validator', args)
        : this.#mutate(() => this.#changeValidator(args, true));
      case 'unstake':
      case 'validator_leave': return this.mode === 'testnet' ? this.#submitTestnet('unstake', args)
        : this.#mutate(() => this.#changeValidator(args, false));
      case 'transfer': return this.mode === 'testnet' ? this.#submitTestnet('transfer', args)
        : this.#mutate(() => transfer(this.#private(), args));
      case 'testnet_quote': {
        if (args.action !== 'missions') return this.#publicWrites().quote(args.action, args);
        const plan = await this.#testnetPlan(args, args.ids === undefined && args.id === undefined);
        return plan.blocked ? plan : plan.quote;
      }
      case 'htlc_lock':
      case 'htlc_claim':
      case 'htlc_refund': return this.#mutate(() => htlc(this.#private(), name.slice(5), args));
      case 'network_up': return this.#mutate(() => this.#up(args));
      case 'network_status': return this.#networkStatus();
      case 'network_down': return this.#exclusive(() => {
        this.#missionNetwork();
        return this.#down();
      });
      case 'missions_list':
      case 'mission_list': return { missions: this.missions.list(), results: this.missions.results.map(({ plugin, ...result }) =>
        ({ ...result, ...(plugin && { plugin: { sha256: plugin.sha256 } }) })), autopilot: this.missions.autopilotStatus(),
        notes: await this.#notes(20) };
      case 'mission_show': return { ...this.missions.show(args.id), autopilot: this.missions.autopilotStatus() };
      case 'mission_write': return this.#exclusive(async () => {
        this.#missionNetwork();
        return { ...await this.missions.write(args.id, args.source), autopilot: this.missions.autopilotStatus() };
      });
      case 'mission_delete': return this.#exclusive(() => this.missions.plugins.delete(args.id));
      case 'mission_settings':
        return Object.keys(args).length ? this.#exclusive(() => {
          if ((this.missions.active || this.writes?.mission) &&
              (args.testnetWritesPerSecond !== undefined || args.testnetDailyFeeCap !== undefined)) {
            throw new Error('Wait for the mission and any testnet TNK return before changing testnet limits.');
          }
          return this.missions.saveSettings(args);
        }) : this.missions.settings;
      case 'performance_results': return this.missions.performanceResults(args.run);
      case 'performance_run':
        return this.#mutate(() => this.missions.start(this.#missionNetwork(), { ...args, id: undefined, focus: 'performance' }));
      case 'mission_run': {
        if (!this.missions.active && this.#runNetwork(args.network) === 'testnet' && (this.#testnetWritePending || this.writes?.busy)) {
          return { blocked: true, state: 'blocked', network: 'testnet', message: 'A manual public testnet write is in progress.' };
        }
        const wait = waitBudget(args.waitSeconds);
        const { status, previous, id } = await this.#exclusive(async () => {
          if (this.#closing) throw new Error('The Challenge is stopping.');
          const id = args.id ?? args.ids?.[0];
          if (typeof id !== 'string') throw new Error('Choose a listed mission.');
          const previous = new Set(wait ? this.missions.results.filter(result => result.mission === id) : []);
          const target = this.#runNetwork(args.network ?? this.missions.active?.network);
          if (args.ids !== undefined && (target === 'private' || this.missions.active)) {
            throw new Error('Choose one mission ID for a private run or an Explore round.');
          }
          const status = this.missions.active ? this.missions.queuePlugin({ ...args, network: target })
            : target === 'testnet' ? await this.#startTestnetMission(args, false)
              : this.missions.start(this.#missionNetwork(), args);
          return { status, previous, id };
        });
        if (wait === undefined || status.blocked) return status;
        return { status, result: await this.missions.waitForResult(status, id, previous, wait) };
      }
      case 'autopilot': {
        if (this.#runNetwork(args.network) === 'testnet' && (this.#testnetWritePending || this.writes?.busy)) {
          return { blocked: true, state: 'blocked', network: 'testnet', message: 'A manual public testnet write is in progress.' };
        }
        const wait = waitBudget(args.waitSeconds);
        const { status, job } = await this.#mutate(async () => {
          const target = this.#runNetwork(args.network);
          if (target === 'testnet') {
            const status = await this.#startTestnetMission({ ...args, id: undefined }, true);
            return { status, job: this.missions.active };
          }
          if (!this.network && (args.skipBuiltIns === undefined || args.skipBuiltIns === false)) await this.#up({});
          const status = this.missions.start(this.#missionNetwork(), { ...args, id: undefined }, { autopilot: true });
          return { status, job: this.missions.active };
        });
        return wait === undefined || status.blocked ? status : this.missions.waitForAutopilot(job, wait);
      }
      case 'mission_stop': return this.missions.stop();
      case 'mission_abandon': return this.#exclusive(() => this.testnetMissions.abandon(args));
      case 'findings': return { items: await this.findings.list() };
      case 'finding_create': return this.#exclusive(() => {
        const result = this.missions.results.find(item => item.mission === args.repro?.mission &&
          (!args.run || item.run === args.run));
        return this.findings.create(args, { customMission: this.missions.plugins.entries.get(args.repro?.mission)?.id,
          network: result?.network, txIds: result?.txIds });
      });
      case 'finding_show': return this.findings.show(args.fingerprint);
      case 'finding_file': return this.#exclusive(() => this.findings.submit(args, 'issue'));
      case 'finding_report_private': return this.#exclusive(() => this.findings.submit(args, 'private'));
      case 'repro':
        return this.#mutate(async () => {
          const network = this.#missionNetwork();
          const finding = await this.findings.show(args.fingerprint);
          const run = { id: finding.repro.mission, confirmTnk: args.confirmTnk };
          return finding.network === 'testnet' ? this.#startTestnetMission(run, false)
            : this.missions.start(network, run);
        });
      default: throw new Error('Unknown Challenge tool.');
    }
  }

  async close() {
    this.#closing = true;
    this.#stopAutoJoin();
    this.#cleanupStop.abort();
    clearInterval(this.#syncTimer);
    this.#syncTimer = null;
    // Cancel a submission before waiting for its place in the mutation queue.
    void this.writes?.close();
    await this.#exclusive(async () => {
      const drainingWrites = this.writes?.close();
      try {
        await this.#down({ allMissions: true });
      } finally {
        try { await this.testnet?.close(); }
        finally {
          await drainingWrites;
          this.testnet = null;
          this.writes = null;
          this.testnetMissions = null;
          await this.findings.close();
        }
      }
    });
  }
}
