import { randomBytes, randomUUID } from 'node:crypto';
import { NetworkResultCode } from 'trac-msb/src/utils/constants.js';
import { checkEndpoints } from './endpoints.mjs';
import { nodeStatus, walletStatus } from './node.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { amountInUnits, assertPrivate } from './rails.mjs';
import { htlc, prepareTransfer, sendPreparedTransfer } from './transactions.mjs';
import { generateWallet } from './wallet.mjs';

// The daemon selects the RPC origin and accepts known read routes.
const rpcRead = /^\/v1\/(?:health|replication|txv|fee|confirmed-length|unconfirmed-length|current-epoch|consensus-config|(?:balance|account)\/[a-z0-9]{1,128}|(?:tx|tx\/details|htlc)\/[a-f0-9]{64})$/;
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const asJson = value => JSON.parse(JSON.stringify(value, (_, item) => typeof item === 'bigint' ? item.toString() : item));

export function privateEndpoints(network, signal, artifacts = {}) {
  assertPrivate(network.primary);
  return checkEndpoints(network.primary, network.rpc, { address: network.primary.wallet.address, ...artifacts, signal });
}

export function pluginKit(data, scenario, { signal, spend, report, logs }) {
  let network;
  let owned;
  const prepared = new Map();

  const requireNetwork = () => {
    if (!network) throw new Error('Start the mission network with kit.network.up().');
    assertPrivate(network.primary);
    return network;
  };

  const peer = index => {
    const node = requireNetwork().peer(index);
    assertPrivate(node);
    return node;
  };

  const status = () => ({
    running: Boolean(network), peers: network?.peers ?? 0, nodes: network?.nodes.length ?? 0,
  });

  async function close() {
    network = null;
    prepared.clear();
    if (owned) {
      await owned.close();
      owned = null;
    }
  }

  async function prepare(args) {
    const { from, to, amount } = args;
    const node = peer(from);
    const principal = amountInUnits(amount);
    const units = node.handleGetFee() + (to === node.wallet.address ? 0n : principal);
    const payload = await prepareTransfer(node, { to, amount }, signal);
    return { node, payload, units };
  }

  async function send({ node, payload, units }) {
    const target = requireNetwork();
    assertPrivate(node);
    await spend(units);
    return sendPreparedTransfer(target, node, payload, signal);
  }

  async function escrow(kind, args) {
    const node = peer(args.from);
    const { from, amount, claimAddress, refundAddress, hashLock, refundEpoch, appFee, feeRecipient, lockId, preimage,
      metadata, cosigners = [] } = args;
    let units = 0n;
    let signedMetadata;
    let wallets;
    if (kind === 'lock') {
      units = node.handleGetFee() + amountInUnits(amount) + amountInUnits(appFee ?? '0', { allowZero: true });
      if (metadata !== undefined) {
        if (typeof metadata !== 'string' || !/^(?:[a-f0-9]{2}){1,1024}$/i.test(metadata)) {
          throw new Error('Enter between 1 and 1,024 bytes of hexadecimal metadata.');
        }
        signedMetadata = Buffer.from(metadata, 'hex');
      }
      if (!Array.isArray(cosigners) || cosigners.length >= scenario.peers) {
        throw new Error('Choose other funded peers as cosigners.');
      }
      wallets = cosigners.map(index => peer(index).wallet);
      if (wallets.includes(node.wallet) || new Set(wallets).size !== wallets.length) {
        throw new Error('Choose distinct cosigners other than the sender.');
      }
    }
    await spend(units);
    return htlc(requireNetwork(), kind, { from, amount, claimAddress, refundAddress, hashLock, refundEpoch,
      appFee, feeRecipient, lockId, preimage, metadata: signedMetadata, cosigners: wallets }, signal);
  }

  const actions = new Map(Object.entries({
    networkUp: async () => {
      if (!network) {
        if (owned) await close();
        const wallet = await generateWallet();
        signal.throwIfAborted();
        owned = new PrivateNetwork(data, wallet, { peers: scenario.peers });
        network = await owned.open({ signal });
      }
      return status();
    },
    networkDown: async () => { await close(); return status(); },
    networkStatus: status,
    node: async index => {
      const node = peer(index);
      return { address: node.wallet.address, ...await nodeStatus(node, 'private') };
    },
    balance: (index, address) => {
      const node = peer(index);
      return walletStatus(node, address ?? node.wallet.address);
    },
    epochs: async index => {
      const node = peer(index);
      return { epoch: await node.getCurrentEpoch(), consensus: await node.getConsensusConfig() };
    },
    checkEndpoints: () => privateEndpoints(requireNetwork(), signal),
    rpcGet: async path => {
      const { rpc } = requireNetwork();
      if (typeof path !== 'string' || !rpcRead.test(path)) throw new Error('Choose a supported private RPC read route.');
      const response = await fetch(rpc.url + path, { redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      return { status: response.status, body: await response.json() };
    },
    transfer: async args => send(await prepare(args)),
    prepareTransfer: async args => {
      if (prepared.size >= 16) throw new Error('Send a prepared transfer before preparing more.');
      const entry = await prepare(args);
      const token = randomUUID();
      prepared.set(token, entry);
      return token;
    },
    sendPrepared: async token => {
      const entry = prepared.get(token);
      if (!entry) throw new Error('Choose a transfer prepared by this mission.');
      prepared.delete(token);
      return send(entry);
    },
    htlcLock: args => escrow('lock', args),
    htlcClaim: args => escrow('claim', args),
    htlcRefund: args => escrow('refund', args),
    getHtlc: (id, index) => {
      if (!isHash(id)) throw new Error('Enter a 32-byte hexadecimal lock ID.');
      return peer(index).getHtlc(id);
    },
    restart: async (index = 1) => {
      peer(index);
      prepared.clear();
      const node = await requireNetwork().restartPeer(index, { signal });
      return { address: node.wallet.address, ...await nodeStatus(node, 'private') };
    },
    deploySubnet: async ({ from, bootstrap = randomBytes(32).toString('hex'), channel = randomBytes(32).toString('hex') } = {}) => {
      const node = peer(from);
      if (!isHash(bootstrap) || !isHash(channel)) throw new Error('Enter a 32-byte hexadecimal bootstrap and channel.');
      await spend(node.handleGetFee());
      await node.deployBootstrap(bootstrap, channel);
      await network.sync('signed subnet registration', node => node.state.getRegisteredBootstrapEntry(bootstrap), { signal });
      return { bootstrap, channel };
    },
    subnet: async (bootstrap, index) => {
      if (!isHash(bootstrap)) throw new Error('Enter a 32-byte hexadecimal bootstrap.');
      const entry = await peer(index).state.getRegisteredBootstrapEntry(bootstrap);
      return entry === null ? null : asJson(entry);
    },
    resultCodes: () => NetworkResultCode,
    report,
    log: message => {
      if (typeof message !== 'string' || message.length > 1000) throw new Error('Log a message of up to 1,000 characters.');
      if (logs.length < 50) logs.push(message);
    },
  }));

  return { close, dispatch(name, args) {
    signal.throwIfAborted();
    const action = actions.get(name);
    if (!action) throw new Error('Unknown private mission kit action.');
    return action(...args);
  } };
}
