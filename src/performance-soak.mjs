import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { crossesLimit, loadStats, runLoad } from './performance-load.mjs';
import { privateConfig, waitFor } from './rails.mjs';

const workerPath = fileURLToPath(new URL('./performance-node.mjs', import.meta.url));
const mebibyte = 1024 * 1024;
const growthLimits = {
  short: { rssMiBPerMin: 200, heapMiBPerMin: 120, listenersPerMin: 80, connectionsPerMin: 20 },
  long: { rssMiBPerMin: 30, heapMiBPerMin: 12, listenersPerMin: 4, connectionsPerMin: 1 },
};

class SampledNode {
  constructor(directory, identity, epochInterval, wallet, index) {
    this.label = index === 0 ? 'Admin' : 'Peer ' + index;
    this.config = privateConfig(directory, identity, epochInterval);
    this.wallet = wallet;
    this.samples = [];
    this.state = {
      getAdminEntry: () => this.request('adminEntry'),
      getIndexerSequenceState: () => this.request('validity'),
      append: payload => this.request('append', payload),
      refresh: () => this.request('refresh'),
      isAddressWhitelisted: address => this.request('whitelisted', address),
      getNodeEntry: address => this.request('nodeEntry', address),
      isWritable: () => this.request('writable'),
    };
    this.network = {
      validatorConnectionManager: { connectionCount: () => this.request('validatorConnections') },
    };
    this.child = spawn(process.execPath, [workerPath], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', env: {},
    });
    this.pending = new Map();
    this.sequence = 0;
    this.exited = new Promise(resolve => {
      const finish = () => {
        for (const reply of this.pending.values()) reply(new Error('The performance node exited.'));
        resolve();
      };
      this.child.once('exit', finish);
      this.child.once('error', finish);
    });
    this.child.on('message', ({ id, result, error }) => this.pending.get(id)?.(error && new Error(error), result));
  }

  handleAdminCreation() { return this.request('createAdmin'); }
  handleEpochGenesisInitialization(options) { return this.request('createEpoch', options); }
  getCurrentEpoch() { return this.request('epoch'); }

  request(method, ...args) {
    if (!this.child.connected) return Promise.reject(new Error('The performance node is offline.'));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const reply = (error, result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => reply(new Error('Performance node command timed out.')), 14_000);
      this.pending.set(id, reply);
      this.child.send({ id, method, args }, error => { if (error) this.pending.get(id)?.(error); });
    });
  }

  async close() {
    try {
      if (this.child.connected) await this.request('close');
    } finally {
      if (this.child.connected) this.child.disconnect();
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 1_000);
      try { await this.exited; }
      finally { clearTimeout(kill); }
    }
  }
}

export const sampledNetworkOptions = {
  warmWriters: false,
  async openNode(directory, identity, epochInterval, wallet, index) {
    const node = new SampledNode(directory, identity, epochInterval, wallet, index);
    const key = Buffer.from(wallet.secretKey);
    try {
      await node.request('open', { directory, identity, epochInterval, key });
      return node;
    } catch (error) {
      await node.close().catch(() => {});
      throw error;
    } finally {
      key.fill(0);
    }
  },
  setRole(peer, join, validator) {
    return peer.request('requestRole', join, validator.wallet.publicKey);
  },
};

export function growthSlope(samples, field) {
  if (samples.length < 2) return null;
  const n = samples.length;
  const xMean = samples.reduce((sum, sample) => sum + sample.elapsedMs / 60_000, 0) / n;
  const yMean = samples.reduce((sum, sample) => sum + sample[field], 0) / n;
  let xy = 0;
  let xx = 0;
  for (const sample of samples) {
    const x = sample.elapsedMs / 60_000 - xMean;
    xy += x * (sample[field] - yMean);
    xx += x * x;
  }
  return xx ? xy / xx : null;
}

function reportNode(node) {
  const { label, samples } = node;
  const slope = (field, divisor = 1) => {
    const value = growthSlope(samples, field);
    return value === null ? null : Math.round(value * 100 / divisor) / 100;
  };
  const growth = {
    rssMiBPerMin: slope('rssBytes', mebibyte),
    heapMiBPerMin: slope('heapBytes', mebibyte),
    listenersPerMin: slope('listeners'),
    connectionsPerMin: slope('connections'),
  };
  return { node: label, samples, growth,
    cpuMs: Math.round(samples.at(-1).cpuMs - samples[0].cpuMs) };
}

export async function soak({ network, signal, spend, settings, profile, limits, transferCost, checkCpu }) {
  const workers = network.nodes;
  const [admin, primary] = workers;
  const validatorKey = admin.wallet.publicKey;
  const receiver = network.peer(2).wallet.address;
  await primary.request('ready', validatorKey);
  const start = performance.now();
  const sampling = (async () => {
    for (let at = 0; at <= settings.soakMs; at += settings.sampleMs) {
      const remaining = start + at - performance.now();
      if (remaining > 0) await delay(remaining, undefined, { signal });
      signal.throwIfAborted();
      const elapsedMs = Math.round(performance.now() - start);
      await Promise.all(workers.map(async worker =>
        worker.samples.push({ elapsedMs, ...await worker.request('sample') })));
      checkCpu(workers.reduce((sum, worker) => sum + worker.samples.at(-1).cpuMs, 0));
    }
  })();
  const traffic = runLoad({ rate: 3, durationMs: settings.soakMs, signal, async work(row) {
    await spend(transferCost);
    row.submitted = true;
    const result = await primary.request('transfer', receiver, validatorKey);
    if (result.error) row.error = result.error;
    await waitFor('the soak transfer to confirm on the admin', () => admin.request('confirmed', result.tx),
      { signal, timeout: 3_000 });
    row.confirmedAt = performance.now();
  } });
  const [samples, load] = await Promise.allSettled([sampling, traffic]);
  const stats = load.status === 'fulfilled' ? loadStats(load.value) : null;
  const nodes = workers.filter(worker => worker.samples.length).map(reportNode);
  const thresholds = growthLimits[profile];
  const growing = nodes.flatMap(node => Object.entries(node.growth)
    .filter(([metric, value]) => value > thresholds[metric]).map(([metric]) => node.node + ' ' + metric));
  const error = samples.status === 'rejected' ? samples.reason : load.status === 'rejected' ? load.reason : null;
  const message = error?.message ?? (growing.length ? 'Resource growth exceeded the limit on ' + growing.join(', ') + '.'
    : crossesLimit(stats, limits) ? 'Soak confirmations exceeded the latency or error limit.' : undefined);
  return { ok: !message, stats, limits, growthLimits: thresholds, nodes, message,
    childCpuMs: workers.reduce((sum, worker) => sum + (worker.samples.at(-1)?.cpuMs ?? 0), 0) };
}
