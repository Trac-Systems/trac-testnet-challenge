import { errorMonitor, once } from 'node:events';
import { checkUdp, udpBlockedMessage, udpRefused } from './udp-check.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { join } from 'node:path';
import MainSettlementBus from 'trac-msb/src/index.js';
import { createServer } from 'trac-msb/rpc/create_server.js';
import { bufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';
import { assertPrivate, HOST, readerConfig, testnetConfig, tnk } from './rails.mjs';
import { privateDir } from './storage.mjs';

const firstConfirmedLengths = new WeakMap();
const testnetProgress = new WeakMap();
const publicEpoch = Object.freeze({ status: 'skipped', note: 'The MSB docs do not list a public beta RPC.' });
const NO_PEERS_MS = 60_000;
const socketErrorCodes = new Set([
  'EACCES', 'EPERM', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAFNOSUPPORT',
  'ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH', 'ENOBUFS',
]);
const peerDiscovery = new WeakMap();

function rememberFirstConfirmedLength(node, length) {
  if (length > 0 && !firstConfirmedLengths.has(node)) firstConfirmedLengths.set(node, length);
  return firstConfirmedLengths.get(node) ?? null;
}

export async function startRpc(node, { allowWrite = () => false, maxConnections } = {}) {
  const handler = node => node ? createServer(node, node.config).listeners('request')[0] : null;
  let upstream = handler(node);
  const server = createHttpServer((req, res) => {
    if (!upstream) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'The Challenge is reconnecting the testnet node.' }));
      return;
    }
    const bulkRead = req.method === 'POST' && req.url.split('?')[0] === '/v1/tx-payloads-bulk';
    if (req.method === 'GET' || req.method === 'OPTIONS' || bulkRead || allowWrite(req)) {
      void upstream(req, res);
      return;
    }
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'This RPC session allows reads only.' }));
  });
  server.requestTimeout = 15_000;
  if (maxConnections) server.maxConnections = maxConnections;
  server.listen(0, HOST);
  await once(server, 'listening');
  return {
    url: 'http://' + HOST + ':' + server.address().port,
    setNode(node) {
      if (!node) server.closeAllConnections();
      upstream = handler(node);
    },
    async close() {
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

export async function startBetaReader(data, homeRouter) {
  const directory = await mkdtemp(join(data, 'beta-reader-'));
  return openBetaSession(() => openBetaNode(readerConfig(directory, homeRouter)), () => rm(directory, { recursive: true, force: true }));
}

export async function startBetaWallet(data, wallet, homeRouter) {
  // The store holds the Autobase writer key. It must survive a validator restart.
  const directory = join(data, 'testnet-node', wallet.address);
  await privateDir(directory);
  return openBetaSession(() => openBetaNode(testnetConfig(directory, homeRouter), wallet));
}

export async function openBetaSession(openNode, removeStore) {
  let node;
  async function closeNode() {
    if (!node) return;
    // A worker waiting for a signed block can otherwise hold up network shutdown.
    try {
      await node.network?.validatorObserverService?.stop(false);
    } finally {
      await node.close();
    }
    node = null;
  }
  try {
    node = await openNode();
    const rpc = await startRpc(node, { maxConnections: 32 });
    return {
      get node() { return node; },
      rpc,
      async restart() {
        rpc.setNode(null);
        await closeNode();
        node = await openNode();
        rpc.setNode(node);
      },
      async close() {
        try {
          await rpc.close();
        } finally {
          await closeNode();
          await removeStore?.();
        }
      },
    };
  } catch (error) {
    await closeNode().catch(() => {});
    await removeStore?.().catch(() => {});
    throw error;
  }
}

async function openBetaNode(config, wallet) {
  if (process.env.NODE_TEST_CONTEXT) throw new Error('Public testnet connections are disabled during tests.');
  let node;
  try {
    node = new MainSettlementBus(config, wallet);
    const ready = node.ready();
    node.network.once('ready', () => watchPublicPeers(node));
    const base = node.state.base;
    // The first signed update can arrive before the control server starts accepting status requests.
    const observe = () => {
      if (rememberFirstConfirmedLength(node, base.view?.core?.signedLength) !== null) base.off('update', observe);
    };
    base.on('update', observe);
    node.once('close', () => base.off('update', observe));
    await ready;
    observe();
    if (!wallet) await node.network.validatorObserverService.stop(false);
    return node;
  } catch (error) {
    await node?.close().catch(() => {});
    throw error;
  }
}

export function watchPublicPeers(node) {
  const { swarm } = node.network;
  const { dht } = swarm;
  const discovery = { timedOut: false, code: null };
  peerDiscovery.set(node, discovery);
  let timer;

  function updatePeers() {
    if (swarm.connections.size === 0) testnetProgress.delete(node);
    if (swarm.connections.size > 0) {
      clearTimeout(timer);
      timer = undefined;
      discovery.timedOut = false;
      discovery.code = null;
    } else if (timer === undefined && !discovery.timedOut) {
      timer = setTimeout(() => {
        timer = undefined;
        discovery.timedOut = swarm.connections.size === 0;
        // Tell a machine that refuses UDP apart from one that simply found no peers yet.
        if (discovery.timedOut) checkUdp().then(udp => { discovery.udpBlocked = udpRefused(udp) ? udp.code : null; }, () => {});
      }, NO_PEERS_MS);
      timer.unref?.();
    }
  }

  function rememberSocketError(error) {
    if (swarm.connections.size === 0 && socketErrorCodes.has(error?.code)) discovery.code = error.code;
  }

  // Hyperswarm emits update after it adds or removes an open connection.
  swarm.on('update', updatePeers);
  swarm.on(errorMonitor, rememberSocketError);
  dht.on(errorMonitor, rememberSocketError);
  // Observe the existing bootstrap promise, including a failed UDP bind.
  void dht.fullyBootstrapped().catch(rememberSocketError);
  node.once('close', () => {
    clearTimeout(timer);
    swarm.off('update', updatePeers);
    swarm.off(errorMonitor, rememberSocketError);
    dht.off(errorMonitor, rememberSocketError);
    peerDiscovery.delete(node);
  });
  updatePeers();
}

// On a live network new entries arrive a few seconds before indexers confirm them, so confirmed === unconfirmed
// holds only between rounds, and under steady traffic it may never hold at all. A node keeps up when its confirmed
// length reaches the unconfirmed length of an earlier sample that was still waiting for confirmation. A node that
// kept up within this window and is not stalled counts as synced; a node that is catching up does not reach its
// earlier unconfirmed length in time, so it still reads as syncing.
export const SYNCED_GRACE_MS = 120_000;
export const SYNC_SAMPLE_MS = 10_000;
export const FROZEN_MS = 5 * 60_000;
export const RECOVER_MS = 10 * 60_000;
export const RECOVERY_GAP_MS = 30 * 60_000;
const MAX_SAMPLES = 64;
const lastMatch = new WeakMap();
const samples = new WeakMap();

// Record one sample. Called by nodeStatus and by a timer while the node runs, so the state is right on first view.
export function sampleSync(node, now = Date.now(), mode, replication = mode === 'testnet' ? node?.replicationStatus() : undefined) {
  if (!node) return;
  const signed = node.getConfirmedLength();
  const unsigned = node.getUnconfirmedLength();
  if (Number.isSafeInteger(signed) && Number.isSafeInteger(unsigned)) {
    const history = (samples.get(node) ?? []).filter(sample => sample.at <= now && now - sample.at < SYNCED_GRACE_MS);
    if (signed > 0 && (signed === unsigned || history.some(sample => sample.signed < sample.unsigned && sample.unsigned <= signed))) lastMatch.set(node, now);
    history.push({ at: now, signed, unsigned });
    samples.set(node, history.slice(-MAX_SAMPLES));
  }
  if (mode !== 'testnet') return { signed, unsigned };
  const connected = replication.connections > 0;
  const systemLength = replication.stall?.systemLength;
  const previous = testnetProgress.get(node);
  const unchanged = connected && previous?.connected && signed === previous.signed && unsigned === previous.unsigned &&
    systemLength === previous.systemLength && now >= previous.since;
  const since = unchanged ? previous.since : now;
  testnetProgress.set(node, { signed, unsigned, systemLength, connected, since });
  return { signed, unsigned, ...(now - since >= FROZEN_MS && { frozen: frozenStatus(since, now) }) };
}

export function frozenStatus(since, now) {
  return { since: new Date(since).toISOString(), minutes: Math.floor((now - since) / 60_000) };
}

export function frozenWarning({ minutes }) {
  return 'No new testnet data for ' + minutes + ' min. The Challenge reconnects the node automatically.';
}

export function nodeHealth(node, mode, rpc, now = Date.now()) {
  if (!node) return { network: mode, synced: false, peers: 0, epoch: null };
  const replication = node.replicationStatus();
  const { signed, unsigned, frozen } = sampleSync(node, now, mode, replication);
  const discovery = mode === 'testnet' && replication.connections === 0 ? peerDiscovery.get(node) : undefined;
  const status = {
    network: mode, peers: replication.connections, signed, unsigned,
    synced: !frozen && replication.connections > 0 && signed > 0 && now - (lastMatch.get(node) ?? -Infinity) < SYNCED_GRACE_MS &&
      (!replication.stall || replication.stall.state !== 'stalled'),
    rpc: rpc?.url, replication,
  };
  if (frozen) {
    status.frozen = frozen;
    status.warning = frozenWarning(frozen);
  } else if (discovery?.timedOut && discovery.udpBlocked) {
    status.warning = udpBlockedMessage(discovery.udpBlocked);
  } else if (discovery?.timedOut) {
    status.warning = 'No peers found after 60 s. The testnet node finds peers over UDP. Check that this machine allows outbound UDP.';
    if (discovery.code) status.warning += ' Socket error (' + discovery.code + ').';
  }
  return status;
}

export async function nodeDetails(node, mode, signed) {
  if (!node) return { epoch: null };
  const firstConfirmedLength = mode === 'testnet' ? rememberFirstConfirmedLength(node, signed) : null;
  const epoch = await node.getCurrentEpoch();
  if (mode !== 'testnet') return { epoch };
  const admin = await node.state.getAdminEntry();
  return { epoch, reader: {
    firstConfirmedLength,
    confirmedLengthAdvanced: firstConfirmedLength !== null && signed > firstConfirmedLength,
    balance: admin?.address ? await node.getBalance(admin.address) ?? null : null,
    publicEpoch,
  } };
}

export async function nodeStatus(node, mode, rpc, now = Date.now()) {
  const health = nodeHealth(node, mode, rpc, now);
  return { ...health, ...await nodeDetails(node, mode, health.signed) };
}

export async function walletStatus(node, address) {
  const entry = node && address ? await node.getBalance(address) : null;
  return { address, balance: node && address ? tnk(BigInt(entry?.balance ?? 0)) : null, unit: 'TNK' };
}

export async function readLocalSigned(node, key) {
  try {
    return await node.state.getSigned(key, { wait: false, update: false });
  } catch (error) {
    if (error.code !== 'BLOCK_NOT_AVAILABLE') throw error;
    return null;
  }
}

export async function validatorStatus(node, address) {
  if (!node || !address) return { state: 'none', stake: '0' };
  const entry = await node.state.getNodeEntry(address);
  const state = entry?.isIndexer ? 'indexer' : entry?.isWriter ? 'validator' : entry?.isWhitelisted ? 'whitelisted' : 'none';
  return { state, stake: entry?.stakedBalance ? tnk(bufferToBigInt(entry.stakedBalance)) : '0' };
}

export async function setValidator(node, join) {
  assertPrivate(node);
  await node.requestWriterRole(join);
}
