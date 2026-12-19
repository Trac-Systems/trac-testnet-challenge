import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { serialize } from 'node:v8';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { Challenge } from '../src/challenge.mjs';
import { BETA_DHT, readerConfig, testnetConfig } from '../src/rails.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { WalletStore } from '../src/wallet.mjs';
import { cli, cliPath, scratchDirectory } from './helpers.mjs';

const keyPair = { publicKey: Buffer.alloc(32, 1), secretKey: Buffer.alloc(64, 2) };
const profile = { maxPeers: 32, maxParallel: 3, randomPunchInterval: Infinity, deferRandomPunch: true };

// Match the constructor arguments assembled by the pinned MSB Network.
function swarmOptions(config) {
  return {
    keyPair,
    bootstrap: config.dhtBootstrap,
    maxPeers: config.maxPeers,
    maxParallel: config.maxParallel,
    maxServerConnections: config.maxServerConnections,
    maxClientConnections: config.maxClientConnections,
    randomPunchInterval: config.randomPunchInterval,
    deferRandomPunch: config.deferRandomPunch,
  };
}

test('public swarm options match the starting checkout byte for byte with the setting off', t => {
  const previous = process.env.TRAC_HOME_ROUTER;
  t.after(() => {
    if (previous === undefined) delete process.env.TRAC_HOME_ROUTER;
    else process.env.TRAC_HOME_ROUTER = previous;
  });
  // The saved preference is authoritative even when the dependency has an environment default.
  process.env.TRAC_HOME_ROUTER = '1';
  for (const [factory, parallel, perDirection] of [[readerConfig, 64, Infinity], [testnetConfig, 16, 32]]) {
    const old = {
      keyPair, bootstrap: BETA_DHT, maxPeers: 64, maxParallel: parallel,
      maxServerConnections: perDirection, maxClientConnections: perDirection,
      randomPunchInterval: undefined, deferRandomPunch: undefined,
    };
    assert.deepEqual(serialize(swarmOptions(factory('/unused'))), serialize(old));
    assert.deepEqual(serialize(swarmOptions(factory('/unused', false))), serialize(old));
    assert.deepEqual(swarmOptions(factory('/unused', true)), { ...old, ...profile });
  }
});

test('MSB profile preserves lower limits and constructs an offline Hyperswarm', () => {
  const low = createConfig(ENV.TESTNET1, { homeRouter: true, maxPeers: 8, maxParallel: 2 });
  assert.equal(low.maxPeers, 8);
  assert.equal(low.maxParallel, 2);

  const options = { ...swarmOptions(testnetConfig('/unused', true)), bootstrap: [], nodes: [] };
  // Assert in a short-lived process so the DHT never reaches its asynchronous socket bind.
  execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { createRequire } from 'node:module';
    import { deserialize } from 'node:v8';
    const Hyperswarm = createRequire(import.meta.resolve('trac-msb/package.json'))('hyperswarm');
    const swarm = new Hyperswarm(deserialize(Buffer.from(process.argv[1], 'base64')));
    assert.equal(swarm.maxPeers, 32);
    assert.equal(swarm.maxParallel, 3);
    assert.deepEqual(swarm.dht.bootstrapNodes, []);
    assert.equal(swarm.dht._randomPunchInterval, Infinity);
    assert.equal(swarm.dht._deferRandomPunch, true);
    process.exit(0);
  `, serialize(options).toString('base64')], { cwd: new URL('..', import.meta.url), timeout: 5_000 });
});

test('CLI and MCP share a private preference and distinguish an explicit no from no answer', async t => {
  const data = await scratchDirectory(t);
  const file = join(data, 'network.json');
  const result = homeRouter => ({ homeRouter, appliesAfterRestart: true });
  const shell = async (...args) => JSON.parse(await cli(data, 'home-router', ...args));
  assert.deepEqual(await shell(), result(false));
  assert.equal(await readJson(file), null);
  await writeJson(file, {});
  assert.deepEqual(await shell(), result(false));
  assert.deepEqual(await readJson(file), {});

  const mcp = new Client({ name: 'home-router-test', version: '1.0.0' });
  t.after(() => mcp.close());
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--data', data] }));
  const tool = async args => {
    const reply = await mcp.callTool({ name: 'challenge_home_router', arguments: args });
    assert.equal(reply.isError, undefined);
    return JSON.parse(reply.content[0].text);
  };
  assert.deepEqual(await tool(), result(false));
  assert.deepEqual(await tool({ enable: false }), result(false));
  assert.deepEqual(await readJson(file), { homeRouter: false });
  assert.deepEqual(await shell('on'), result(true));
  assert.deepEqual(await tool(), result(true));
  assert.equal((await mcp.callTool({ name: 'challenge_home_router', arguments: { enable: 'off' } })).isError, true);
  assert.deepEqual(await tool({ enable: false }), result(false));
  assert.deepEqual(await shell(), result(false));
  assert.deepEqual(await tool({ enable: true }), result(true));
  assert.deepEqual(await shell('off'), result(false));
  await assert.rejects(cli(data, 'home-router', 'maybe'), /home-router \[on\|off\]/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
});

test('both status tools show the saved mode and the mode loaded when the public session starts', async t => {
  const data = await scratchDirectory(t);
  const readerModes = [];
  const reader = new Challenge(data, 'testnet', {
    readOnly: true,
    async openTestnetReader(directory, homeRouter) {
      assert.equal(directory, data);
      readerModes.push(homeRouter);
      return { async close() {} };
    },
  });
  t.after(() => reader.close());
  await reader.start();
  for (const name of ['status', 'node_status']) {
    const before = await reader.call(name);
    assert.equal(before.homeRouter, false);
    assert.equal(before.homeRouterConfigured, false);
    assert.equal(before.homeRouterActive, false);
  }
  await reader.call('home_router', { enable: true });
  for (const name of ['status', 'node_status']) {
    const after = await reader.call(name);
    assert.equal(after.homeRouter, true);
    assert.equal(after.homeRouterConfigured, true);
    assert.equal(after.homeRouterActive, false);
  }
  assert.deepEqual(readerModes, [false]);
  await reader.close();

  await new WalletStore(data).create();
  const walletModes = [];
  const writer = new Challenge(data, 'testnet', {
    async openTestnetWallet(directory, wallet, homeRouter) {
      assert.equal(directory, data);
      walletModes.push(homeRouter);
      const config = testnetConfig(directory, homeRouter);
      const node = {
        config, wallet, getConfirmedLength: () => 0, getUnconfirmedLength: () => 0,
        replicationStatus: () => ({ connections: 0 }), getCurrentEpoch: async () => '0', getBalance: async () => null,
        state: { isWritable: () => false, getAdminEntry: async () => null, getNodeEntry: async () => null },
      };
      return { node, async close() {} };
    },
  });
  t.after(() => writer.close());
  await writer.start();
  assert.deepEqual(walletModes, [true]);
  for (const name of ['status', 'node_status']) {
    const afterRestart = await writer.call(name);
    assert.equal(afterRestart.homeRouter, true);
    assert.equal(afterRestart.homeRouterConfigured, true);
    assert.equal(afterRestart.homeRouterActive, true);
  }
});
