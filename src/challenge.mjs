import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { checkEndpoints } from './endpoints.mjs';
import { Findings } from './findings.mjs';
import { Missions } from './missions.mjs';
import { testnetFaucet } from './mission-options.mjs';
import { nodeStatus, startBetaReader, startBetaWallet, validatorStatus, walletStatus } from './node.mjs';
import { panels } from './panels.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { networkMode } from './rails.mjs';
import { readJson, writeJson } from './storage.mjs';
import { TestnetWrites } from './testnet-writes.mjs';
import { htlc, transfer } from './transactions.mjs';
import { generateWallet, WalletStore } from './wallet.mjs';
import { msbVersion } from './versions.mjs';

export class Challenge {
  #tail = Promise.resolve();
  #closing = false;

  constructor(data, mode, { gh, issueClient, log = () => {}, readOnly = false, tnkBudget,
    openTestnetWallet = startBetaWallet, assertTestnetNetwork } = {}) {
    this.data = data;
    this.mode = networkMode(mode);
    this.log = log;
    this.startedAt = new Date().toISOString();
    this.walletStore = new WalletStore(data);
    this.findings = new Findings(data, gh, issueClient);
    this.missions = new Missions(data, this.findings, log);
    this.whitelistQueue = join(data, 'whitelist-requests.json');
    this.testnetWhitelist = join(data, 'testnet-whitelist-request.json');
    this.network = null;
    this.testnet = null;
    this.writes = null;
    this.readOnly = readOnly;
    this.tnkBudget = tnkBudget;
    this.openTestnetWallet = openTestnetWallet;
    this.assertTestnetNetwork = assertTestnetNetwork;
  }

  get localNode() { return this.mode === 'testnet' ? this.testnet?.node : this.network?.primary; }

  get rpc() { return this.mode === 'testnet' ? this.testnet?.rpc : this.network?.rpc; }

  async start({ onReader = () => {} } = {}) {
    await this.missions.load();
    await this.findings.recoverAutomatic();
    const exists = await access(this.walletStore.path).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    const wallet = exists ? await this.walletStore.load() : null;
    this.address = wallet?.address;
    if (this.mode !== 'testnet') return;
    if (this.readOnly) {
      if (this.tnkBudget !== undefined) throw new Error('A TNK budget requires a wallet-backed public testnet session.');
      this.testnetSession = 'reader';
      onReader();
      this.testnet = await startBetaReader(this.data);
      return;
    }
    this.testnetSession = 'setup';
    if (wallet) await this.#connectWallet(wallet);
  }

  async #connectWallet(wallet) {
    const session = await this.openTestnetWallet(this.data, wallet);
    try {
      const writes = new TestnetWrites(this.data, session.node, { assertNetwork: this.assertTestnetNetwork });
      await writes.open(this.tnkBudget);
      this.testnet = session;
      this.writes = writes;
      this.testnetSession = 'wallet';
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
      this.#nodeStatus(), walletStatus(this.localNode, this.address),
      this.#validator(), this.findings.list(), this.findings.autoStatus(this.missions.settings.autoIssueDailyLimit),
      this.writes?.status(),
    ]);
    const privateNetwork = this.#networkStatus();
    const active = this.missions.status();
    const missionList = this.missions.list();
    const autopilot = this.missions.autopilotStatus();
    const automaticIssues = { ...issueUsage, last: findings.find(finding => finding.automatic)?.automatic ?? null };
    return { running: !this.#closing, startedAt: this.startedAt, mode: this.mode, msb: msbVersion(),
      ...node, wallet, validator, ...(spending && { spending }), privateNetwork, active, autopilot, automaticIssues,
      missionSettings: this.missions.settings,
      panels: panels({ node, wallet, validator, privateNetwork, missions: missionList, results: this.missions.results,
        findings, active, autopilot, automaticIssues, autopilotBudget: this.missions.autopilotBudget(), spending }),
    };
  }

  async #nodeStatus() {
    const node = await nodeStatus(this.localNode, this.mode, this.rpc);
    return this.mode === 'testnet' ? { ...node, testnetSession: this.testnetSession } : node;
  }

  async #validator() {
    const state = await validatorStatus(this.localNode, this.address);
    if (state.state === 'none' && this.address && this.mode === 'private') {
      const queue = await readJson(this.whitelistQueue, []);
      if (queue.some(item => item.address === this.address)) return { ...state, state: 'requested' };
    }
    if (state.state === 'none' && this.address && this.mode === 'testnet') {
      const request = await readJson(this.testnetWhitelist);
      if (request?.address === this.address) return { ...state, state: 'requested' };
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

  async #down() {
    const network = this.network;
    await this.missions.stop();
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
    return this.writes;
  }

  async #requestTestnetWhitelist() {
    this.#publicWrites();
    const { state } = await this.#validator();
    if (state !== 'none' && state !== 'requested') return { address: this.address, state, message: 'This wallet is already whitelisted.' };
    let request = await readJson(this.testnetWhitelist);
    if (request?.address !== this.address) {
      request = { address: this.address, requestedAt: new Date().toISOString(), network: 'testnet' };
      await writeJson(this.testnetWhitelist, request);
    }
    return { ...request, state: 'requested', message: 'Request saved locally. Give the address to the testnet whitelist operator.' };
  }

  async #changeValidator(args, joinRole) {
    const network = this.#private();
    const peer = network.peer(args.peer);
    await network.changeValidator(peer, joinRole);
    return validatorStatus(peer, peer.wallet.address);
  }

  async call(name, args = {}) {
    if (this.#closing) throw new Error('The Challenge is stopping.');
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
    switch (name) {
      case 'status': return this.status();
      case 'wallet': return walletStatus(this.localNode, this.address);
      case 'wallet_create':
      case 'wallet_import':
        return this.#mutate(() => this.#changeWallet(name, args), { duringMission: this.mode === 'testnet' });
      case 'faucet_link':
        return this.mode === 'testnet' ? { available: true, url: testnetFaucet }
          : { available: false, message: 'The private admin funds Challenge wallets.' };
      case 'node_status': return this.#nodeStatus();
      case 'epochs':
        if (!this.localNode) throw new Error('Start a Challenge node first.');
        return { epoch: await this.localNode.getCurrentEpoch(), consensus: await this.localNode.getConsensusConfig() };
      case 'endpoints_check':
        if (!this.localNode) throw new Error('Start a Challenge node first.');
        return checkEndpoints(this.localNode, this.rpc, {
          ...(this.mode === 'private' && this.missions.artifacts), address: this.address,
        });
      case 'validator_status': return this.#validator();
      case 'check_whitelist': return this.#validator();
      case 'request_whitelist':
      case 'validator_request_whitelist': return this.#mutate(() =>
        this.mode === 'testnet' ? this.#requestTestnetWhitelist() : this.#requestWhitelist(), { duringMission: this.mode === 'testnet' });
      case 'become_validator':
      case 'validator_join': return this.mode === 'testnet' ? this.#publicWrites().submit('become_validator', args)
        : this.#mutate(() => this.#changeValidator(args, true));
      case 'unstake':
      case 'validator_leave': return this.mode === 'testnet' ? this.#publicWrites().submit('unstake', args)
        : this.#mutate(() => this.#changeValidator(args, false));
      case 'transfer': return this.mode === 'testnet' ? this.#publicWrites().submit('transfer', args)
        : this.#mutate(() => transfer(this.#private(), args));
      case 'testnet_quote': return this.#publicWrites().quote(args.action, args);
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
        ({ ...result, ...(plugin && { plugin: { sha256: plugin.sha256 } }) })), autopilot: this.missions.autopilotStatus() };
      case 'mission_show': return { ...this.missions.show(args.id), autopilot: this.missions.autopilotStatus() };
      case 'mission_write': return this.#exclusive(async () => {
        this.#missionNetwork();
        return { ...await this.missions.write(args.id, args.source), autopilot: this.missions.autopilotStatus() };
      });
      case 'mission_delete': return this.#exclusive(() => this.missions.plugins.delete(args.id));
      case 'mission_settings':
        return Object.keys(args).length ? this.#exclusive(() => this.missions.saveSettings(args)) : this.missions.settings;
      case 'performance_results': return this.missions.performanceResults(args.run);
      case 'performance_run':
        return this.#mutate(() => this.missions.start(this.#missionNetwork(), { ...args, id: undefined, focus: 'performance' }));
      case 'mission_run':
        return this.#exclusive(() => {
          if (this.#closing) throw new Error('The Challenge is stopping.');
          if (typeof args.id !== 'string') throw new Error('Choose a listed mission.');
          const network = this.#missionNetwork();
          return this.missions.active ? this.missions.queuePlugin(args) : this.missions.start(network, args);
        });
      case 'autopilot': return this.#mutate(async () => {
        if (!this.network) await this.#up({});
        return this.missions.start(this.#missionNetwork(), { ...args, id: undefined }, { autopilot: true });
      });
      case 'mission_stop': return this.missions.stop();
      case 'findings': return { items: await this.findings.list() };
      case 'finding_create': return this.#exclusive(() => this.findings.create(args,
        { customMission: this.missions.plugins.entries.get(args.repro?.mission)?.id }));
      case 'finding_show': return this.findings.show(args.fingerprint);
      case 'finding_file': return this.#exclusive(() => this.findings.submit(args, 'issue'));
      case 'finding_report_private': return this.#exclusive(() => this.findings.submit(args, 'private'));
      case 'repro':
        return this.#mutate(async () => {
          const network = this.#missionNetwork();
          const finding = await this.findings.show(args.fingerprint);
          return this.missions.start(network, { id: finding.repro.mission });
        });
      default: throw new Error('Unknown Challenge tool.');
    }
  }

  async close() {
    this.#closing = true;
    await this.#exclusive(async () => {
      const drainingWrites = this.writes?.close();
      try {
        await this.#down();
      } finally {
        try { await this.testnet?.close(); }
        finally {
          await drainingWrites;
          this.testnet = null;
          this.writes = null;
          await this.findings.close();
        }
      }
    });
  }
}
