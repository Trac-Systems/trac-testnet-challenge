import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import MainSettlementBus from 'trac-msb/src/index.js';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { encodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { setValidator, startRpc } from './node.mjs';
import { amountInUnits, assertPrivate, HOST, privateConfig, waitFor } from './rails.mjs';
import { generateWallet } from './wallet.mjs';

// Use the copies that MSB resolves, including when the package manager nests them.
const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));
const Corestore = fromMsb('corestore');
const Autobase = fromMsb('autobase');
const createDht = fromMsb('hyperdht/testnet.js');

export class PrivateNetwork {
  #rpcToken = randomBytes(32).toString('base64url');

  constructor(data, wallet, { peers = 4, epochInterval = 6_000, warmWriters = true } = {}) {
    if (!Number.isInteger(peers) || peers < 1 || peers > 8) throw new Error('Choose between 1 and 8 private peers.');
    this.data = data;
    this.wallet = wallet;
    this.peers = peers;
    this.epochInterval = epochInterval;
    this.warmWriters = warmWriters;
    this.nodes = [];
  }

  get admin() { return this.nodes[0]; }

  get primary() { return this.nodes[1]; }

  peer(index = 1) {
    if (!Number.isInteger(index) || index < 1 || !this.nodes[index]) throw new Error('Choose an existing private peer.');
    return this.nodes[index];
  }

  async open() {
    this.directory = await mkdtemp(join(this.data, 'private-'));
    try {
      this.dht = await createDht(3, { host: HOST });
      const adminDirectory = join(this.directory, 'admin');
      const store = new Corestore(join(adminDirectory, 'development'));
      let bootstrap;
      try {
        await store.ready();
        bootstrap = await Autobase.getLocalKey(store);
      } finally {
        await store.close();
      }
      this.identity = {
        bootstrap,
        channel: randomBytes(16).toString('hex'),
        dhtBootstrap: this.dht.bootstrap.map(({ host, port }) => host + ':' + port),
      };
      for (let i = 0; i <= this.peers; i++) {
        const wallet = i === 1 ? this.wallet : await generateWallet();
        const directory = i === 0 ? adminDirectory : join(this.directory, 'peer-' + i);
        const node = new MainSettlementBus(privateConfig(directory, this.identity, this.epochInterval), wallet);
        this.nodes.push(node);
        await node.ready();
        await node.network.swarm.listen();
      }

      assertPrivate(this.admin);
      await this.admin.handleAdminCreation();
      await this.sync('private admin registration', async node => Boolean(await node.state.getAdminEntry()));

      for (const peer of this.nodes.slice(1)) {
        const address = peer.wallet.address;
        await this.#appendAdmin((factory, validity) => factory.buildCompleteBalanceInitializationMessage(
          this.admin.wallet.address, address, bigIntTo16ByteBuffer(amountInUnits('20')), validity,
        ));
        await this.whitelist(peer);
      }

      // Keep one ordinary peer as a reader for an independent view and for the join/leave flow.
      for (const peer of this.nodes.slice(2)) await this.changeValidator(peer, true, this.admin);
      if (this.warmWriters) await this.syncWriterManifests();

      await this.admin.handleEpochGenesisInitialization({
        schemaVersion: 1, configData: { difficulty: 100, discriminantBitSize: 1024 },
      });
      await this.sync('the private genesis epoch', async node => await node.getCurrentEpoch() !== null);
      this.rpc = await startRpc(this.primary, { allowWrite: req => {
        assertPrivate(this.primary);
        return req.method === 'POST' && req.headers.authorization === 'Bearer ' + this.#rpcToken;
      } });
      return this;
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  async sync(label, check, options) {
    return waitFor(label, async () => {
      await Promise.all(this.nodes.map(node => node.state.refresh()));
      return (await Promise.all(this.nodes.map(check))).every(Boolean);
    }, options);
  }

  async submitRpc(path, payload, signal) {
    assertPrivate(this.primary);
    signal?.throwIfAborted();
    const response = await fetch(this.rpc.url + path, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + this.#rpcToken, 'content-type': 'application/json' },
      body: JSON.stringify({ payload: Buffer.from(JSON.stringify(payload)).toString('base64') }),
      signal: AbortSignal.timeout(20_000),
    });
    return { status: response.status, body: await response.json() };
  }

  async openReader(directory, onEmpty) {
    assertPrivate(this.primary);
    const node = new MainSettlementBus(privateConfig(directory, this.identity, this.epochInterval, { enableWallet: false }));
    try {
      const ready = node.ready();
      onEmpty?.(node.state.base.view?.core?.signedLength ?? 0);
      await ready;
      await node.network.validatorObserverService.stop();
      await node.network.swarm.listen();
      return node;
    } catch (error) {
      await node.close().catch(() => {});
      throw error;
    }
  }

  async confirmed(hash, options) {
    await this.sync('transaction confirmation on every private node',
      async node => Boolean(await node.getConfirmedTxInfo(hash)), options);
    return hash;
  }

  async whitelist(peer) {
    assertPrivate(peer);
    const { address } = peer.wallet;
    await this.#appendAdmin((factory, validity) => factory.buildCompleteAppendWhitelistMessage(
      this.admin.wallet.address, address, validity,
    ));
    await this.sync('private whitelist confirmation', node => node.state.isAddressWhitelisted(address));
  }

  async withValidator(peer, validator, work, signal) {
    assertPrivate(peer);
    assertPrivate(validator);
    const manager = peer.network.validatorConnectionManager;
    const key = validator.wallet.publicKey.toString('hex');
    await waitFor('the selected private validator', () => manager.connected(key), { signal });
    const connectedPeers = manager.connectedPeers.bind(manager);
    manager.connectedPeers = () => connectedPeers().filter(publicKey => publicKey === key);
    try {
      return await work();
    } finally {
      delete manager.connectedPeers;
    }
  }

  async changeValidator(peer, join, validator) {
    assertPrivate(peer);
    await waitFor('a private validator connection', () =>
      peer.network.validatorConnectionManager.connectionCount() > 0);
    if (validator) await this.withValidator(peer, validator, () => setValidator(peer, join));
    else await setValidator(peer, join);
    await this.sync('the private validator role', async node =>
      Boolean((await node.state.getNodeEntry(peer.wallet.address))?.isWriter) === join);
    await waitFor('the local validator role', () => peer.state.isWritable() === join);
  }

  async syncWriterManifests() {
    const writers = this.nodes.slice(2);
    for (const writer of writers) await writer.state.base.append(null);
    const cores = this.nodes.flatMap(node => writers.filter(writer => writer !== node).map(writer =>
      node.state.base.store.get({ key: writer.state.writingKey, active: false })));
    try {
      await Promise.all(cores.map(core => core.ready()));
      await waitFor('private writer manifests to replicate', () => cores.every(core => core.manifest));
    } finally {
      await Promise.all(cores.map(core => core.close()));
    }
  }

  async #appendAdmin(build) {
    const admin = this.admin;
    assertPrivate(admin);
    const validity = await admin.state.getIndexerSequenceState();
    const operation = await build(applyStateMessageFactory(admin.wallet, admin.config), validity);
    await admin.state.append(encodeApplyOperation(operation));
  }

  async close() {
    const closeResults = await Promise.allSettled([
      this.rpc?.close(), ...this.nodes.map(node => node.close()),
    ]);
    this.nodes = [];
    this.rpc = null;
    try {
      await this.dht?.destroy();
    } finally {
      this.dht = null;
      if (this.directory) await rm(this.directory, { recursive: true, force: true });
    }
    const failures = closeResults.filter(result => result.status === 'rejected');
    if (failures.length) throw new Error('Some private nodes did not close cleanly.');
  }
}
