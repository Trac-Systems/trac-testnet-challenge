import { randomBytes } from 'node:crypto';
import { checkUdp, udpBlockedMessage, udpRefused } from './udp-check.mjs';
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

export async function openPrivateNode(directory, identity, epochInterval, wallet) {
  const node = new MainSettlementBus(privateConfig(directory, identity, epochInterval), wallet);
  try {
    await node.ready();
    await node.network.swarm.listen();
    return node;
  } catch (error) {
    await node.close().catch(() => {});
    throw error;
  }
}

export async function withPrivateValidator(peer, key, work, signal) {
  assertPrivate(peer);
  const manager = peer.network.validatorConnectionManager;
  const publicKey = key.toString('hex');
  await waitFor('the selected private validator', () => manager.connected(publicKey), { signal });
  const connectedPeers = manager.connectedPeers.bind(manager);
  manager.connectedPeers = () => connectedPeers().filter(candidate => candidate === publicKey);
  try {
    return await work();
  } finally {
    delete manager.connectedPeers;
  }
}

export class PrivateNetwork {
  #rpcToken = randomBytes(32).toString('base64url');

  constructor(data, wallet, { peers = 4, epochInterval = 6_000, warmWriters = true, funding = '20',
    rpc = true, openNode = openPrivateNode, setRole } = {}) {
    if (!Number.isInteger(peers) || peers < 1 || peers > 8) throw new Error('Choose between 1 and 8 private peers.');
    this.data = data;
    this.wallet = wallet;
    this.peers = peers;
    this.epochInterval = epochInterval;
    this.warmWriters = warmWriters;
    this.funding = amountInUnits(funding);
    this.enableRpc = rpc;
    this.openNode = openNode;
    this.setRole = setRole ?? ((peer, join, validator, signal) => validator
      ? this.withValidator(peer, validator, () => setValidator(peer, join), signal)
      : setValidator(peer, join));
    this.nodes = [];
  }

  get admin() { return this.nodes[0]; }

  get primary() { return this.nodes[1]; }

  peer(index = 1) {
    if (!Number.isInteger(index) || index < 1 || !this.nodes[index]) throw new Error('Choose an existing private peer.');
    return this.nodes[index];
  }

  async open({ signal } = {}) {
    signal?.throwIfAborted();
    const udp = await checkUdp();
    if (udpRefused(udp)) throw new Error(udpBlockedMessage(udp.code));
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
        signal?.throwIfAborted();
        const wallet = i === 1 ? this.wallet : await generateWallet();
        this.nodes.push(await this.openNode(this.nodeDirectory(i), this.identity, this.epochInterval, wallet, i));
      }

      assertPrivate(this.admin);
      await this.admin.handleAdminCreation();
      await this.sync('private admin registration', async node => Boolean(await node.state.getAdminEntry()), { signal });

      for (const peer of this.nodes.slice(1)) {
        signal?.throwIfAborted();
        const address = peer.wallet.address;
        await this.#appendAdmin((factory, validity) => factory.buildCompleteBalanceInitializationMessage(
          this.admin.wallet.address, address, bigIntTo16ByteBuffer(this.funding), validity,
        ));
        await this.whitelist(peer, { signal });
      }

      // Keep one ordinary peer as a reader for an independent view and for the join/leave flow.
      for (const peer of this.nodes.slice(2)) await this.changeValidator(peer, true, this.admin, { signal });
      if (this.warmWriters) await this.syncWriterManifests({ signal });

      await this.admin.handleEpochGenesisInitialization({
        schemaVersion: 1, configData: { difficulty: 100, discriminantBitSize: 1024 },
      });
      await this.sync('the private genesis epoch', async node => await node.getCurrentEpoch() !== null, { signal });
      if (this.enableRpc) this.rpc = await this.#openRpc();
      return this;
    } catch (error) {
      await this.close().catch(() => {});
      throw error;
    }
  }

  nodeDirectory(index) {
    return join(this.directory, index === 0 ? 'admin' : 'peer-' + index);
  }

  #openRpc() {
    return startRpc(this.primary, { allowWrite: req => {
      assertPrivate(this.primary);
      return req.method === 'POST' && req.headers.authorization === 'Bearer ' + this.#rpcToken;
    } });
  }

  async restartPeer(index, { signal } = {}) {
    const previous = this.peer(index);
    assertPrivate(previous);
    signal?.throwIfAborted();
    const length = previous.getConfirmedLength();
    const wallet = previous.wallet;
    if (index === 1 && this.rpc) {
      await this.rpc.close();
      this.rpc = null;
    }
    await previous.close();
    const node = await this.openNode(this.nodeDirectory(index), this.identity, this.epochInterval, wallet, index);
    this.nodes[index] = node;
    if (index === 1 && this.enableRpc) this.rpc = await this.#openRpc();
    await waitFor('the restarted peer to recover its signed length', () => node.getConfirmedLength() >= length, { signal });
    return node;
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
    const text = await response.text();
    let body = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: text };
      }
    }
    return { status: response.status, body };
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

  async whitelist(peer, options) {
    assertPrivate(peer);
    const { address } = peer.wallet;
    await this.#appendAdmin((factory, validity) => factory.buildCompleteAppendWhitelistMessage(
      this.admin.wallet.address, address, validity,
    ));
    await this.sync('private whitelist confirmation', node => node.state.isAddressWhitelisted(address), options);
  }

  async withValidator(peer, validator, work, signal) {
    assertPrivate(validator);
    return withPrivateValidator(peer, validator.wallet.publicKey, work, signal);
  }

  async changeValidator(peer, join, validator, { signal } = {}) {
    assertPrivate(peer);
    await waitFor('a private validator connection', async () =>
      (await peer.network.validatorConnectionManager.connectionCount()) > 0, { signal });
    signal?.throwIfAborted();
    await this.setRole(peer, join, validator, signal);
    await this.sync('the private validator role', async node =>
      Boolean((await node.state.getNodeEntry(peer.wallet.address))?.isWriter) === join, { signal });
    await waitFor('the local validator role', async () => (await peer.state.isWritable()) === join, { signal });
  }

  async syncWriterManifests({ signal } = {}) {
    const writers = this.nodes.slice(2);
    for (const writer of writers) await writer.state.base.append(null);
    const cores = this.nodes.flatMap(node => writers.filter(writer => writer !== node).map(writer =>
      node.state.base.store.get({ key: writer.state.writingKey, active: false })));
    try {
      await Promise.all(cores.map(core => core.ready()));
      await waitFor('private writer manifests to replicate', () => cores.every(core => core.manifest), { signal });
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
