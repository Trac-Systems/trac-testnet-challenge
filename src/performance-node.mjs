import { fileURLToPath } from 'node:url';
import { WalletProvider } from 'trac-wallet';
import { setValidator } from './node.mjs';
import { openPrivateNode, withPrivateValidator } from './private-network.mjs';
import { measureTransfer, readSigned } from './performance-load.mjs';
import { assertPrivate, waitFor } from './rails.mjs';
import { walletConfig } from './wallet.mjs';

function listenerCount(node) {
  const { swarm, validatorConnectionManager, indexerConnectionManager } = node.network;
  const base = node.state.base;
  const emitters = new Set([node, swarm, swarm.dht, base, base.core, base.view.core, base.store,
    validatorConnectionManager, indexerConnectionManager, ...swarm.connections]);
  let total = 0;
  for (const emitter of emitters) {
    if (typeof emitter?.eventNames !== 'function' || typeof emitter.listenerCount !== 'function') continue;
    for (const event of emitter.eventNames()) total += emitter.listenerCount(event);
  }
  return total;
}

let node;
const operations = {
  async open({ directory, identity, epochInterval, key }) {
    const wallet = await new WalletProvider(walletConfig).fromSecretKey(key.toString('hex')).finally(() => key.fill(0));
    node = await openPrivateNode(directory, identity, epochInterval, wallet);
    assertPrivate(node);
  },
  async ready(validatorKey) {
    await waitFor('a performance validator connection', () =>
      node.network.validatorConnectionManager.connected(validatorKey), { timeout: 12_000 });
  },
  async requestRole(join, validatorKey) {
    return withPrivateValidator(node, validatorKey, () => setValidator(node, join), AbortSignal.timeout(8_000));
  },
  async createAdmin() { await node.handleAdminCreation(); },
  async createEpoch(options) { await node.handleEpochGenesisInitialization(options); },
  async epoch() { return node.getCurrentEpoch(); },
  async adminEntry() { return node.state.getAdminEntry(); },
  async validity() { return node.state.getIndexerSequenceState(); },
  async append(payload) { await node.state.append(payload); },
  async refresh() { await node.state.refresh(); },
  async whitelisted(address) { return node.state.isAddressWhitelisted(address); },
  async nodeEntry(address) { return node.state.getNodeEntry(address); },
  async writable() { return node.state.isWritable(); },
  async validatorConnections() { return node.network.validatorConnectionManager.connectionCount(); },
  async transfer(to, validatorKey) {
    const row = { offeredAt: performance.now() };
    await measureTransfer(node, to, validatorKey, [node], AbortSignal.timeout(8_000), row);
    return { tx: row.tx, error: row.error };
  },
  async confirmed(tx) {
    return Boolean(await readSigned(node, tx));
  },
  async sample() {
    const { rss, heapUsed } = process.memoryUsage();
    const { user, system } = process.cpuUsage();
    return { rssBytes: rss, heapBytes: heapUsed, cpuMs: (user + system) / 1000,
      listeners: listenerCount(node), connections: node.network.swarm.connections.size,
      validatorConnections: node.network.validatorConnectionManager.connectionCount(),
      indexerConnections: node.network.indexerConnectionManager.connectionCount() };
  },
  async close() {
    await node?.close();
  },
};

// The supervisor uses a private IPC channel. Upstream payload logs never leave this process.
if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const level of ['log', 'info', 'debug', 'warn', 'error']) console[level] = () => {};
  process.on('message', async ({ id, method, args }) => {
    try {
      if (!Object.hasOwn(operations, method)) throw new Error('Unknown performance node command.');
      const result = await operations[method](...args);
      process.send?.({ id, result }, () => {});
    } catch {
      process.send?.({ id, error: 'Performance node could not ' + method + '.' }, () => {});
    }
  });
  process.on('disconnect', () => {
    process.exit(0);
  });
}
