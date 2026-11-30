import assert from 'node:assert/strict';
import test from 'node:test';
import { Challenge } from '../src/challenge.mjs';
import { Missions } from '../src/missions.mjs';
import { nodeStatus, setValidator, validatorStatus, walletStatus } from '../src/node.mjs';
import { PrivateNetwork } from '../src/private-network.mjs';
import { amountInUnits, assertPrivate, assertTestnetWriter, BETA_BOOTSTRAP, BETA_CHANNEL, HOST, networkMode, privateConfig,
  PRIVATE_NETWORK_ID, readerConfig, READER_LIMIT_MS, testnetConfig, waitFor } from '../src/rails.mjs';
import { lockPayload, transfer } from '../src/transactions.mjs';
import { scratchDirectory } from './helpers.mjs';

const privateIdentity = {
  bootstrap: Buffer.alloc(32, 8), channel: 'f'.repeat(32), dhtBootstrap: [HOST + ':40000'],
};

test('network configs pin the public beta sessions and require loopback for private signing', () => {
  assert.throws(() => networkMode('mainnet'), /Mainnet is refused/);
  const reader = readerConfig('/unused');
  assert.equal(reader.bootstrap.toString('hex'), BETA_BOOTSTRAP);
  assert.equal(reader.channel.toString(), BETA_CHANNEL);
  assert.equal(reader.enableWallet, false);
  assert.equal(reader.enableRoleRequester, false);
  assert.equal(READER_LIMIT_MS, 600_000);
  assert.throws(() => assertPrivate({ config: reader }), /only on a running private/);
  const wallet = { address: 'test-wallet' };
  const writer = testnetConfig('/unused');
  assert.doesNotThrow(() => assertTestnetWriter({ config: writer, wallet }));
  assert.equal(writer.networkId, reader.networkId);
  assert.equal(writer.enableRoleRequester, false);
  assert.equal(writer.disableRateLimit, false);
  assert.ok(Number.isFinite(writer.maxServerConnections));
  assert.throws(() => assertTestnetWriter({ config: reader, wallet }), /wallet-backed public testnet/);
  assert.throws(() => assertTestnetWriter({ config: writer }), /wallet-backed public testnet/);
  assert.throws(() => assertTestnetWriter({ config: { ...writer }, wallet }), /wallet-backed public testnet/);
  assert.throws(() => assertPrivate({ config: writer }), /only on a running private/);
  writer.channel[0] ^= 1;
  assert.throws(() => assertTestnetWriter({ config: writer, wallet }), /wallet-backed public testnet/);
  assert.throws(() => privateConfig('/unused', { ...privateIdentity, dhtBootstrap: ['192.0.2.1:40000'] }, 6000), /loopback/);
  assert.throws(() => privateConfig('/unused', { ...privateIdentity, dhtBootstrap: [HOST + ':99000'] }, 6000), /loopback/);
  assert.throws(() => privateConfig('/unused', { ...privateIdentity, bootstrap: Buffer.from(BETA_BOOTSTRAP, 'hex') }, 6000), /fresh bootstrap/);
  const config = privateConfig('/unused', privateIdentity, 6000);
  assert.equal(config.networkId, PRIVATE_NETWORK_ID);
  assert.doesNotThrow(() => assertPrivate({ config }));
  assert.throws(() => assertTestnetWriter({ config, wallet }), /wallet-backed public testnet/);
  config.channel[0] ^= 1;
  assert.throws(() => assertPrivate({ config }), /only on a running private/);
});

test('the explicit reader control refuses private missions and wallet-funded writes', async t => {
  const challenge = new Challenge(await scratchDirectory(t), 'testnet', { readOnly: true });
  for (const name of ['htlc_lock', 'htlc_claim', 'htlc_refund']) {
    await assert.rejects(challenge.call(name), /only on a private Challenge network/, name);
  }
  for (const name of ['network_up', 'network_down', 'autopilot', 'performance_run', 'repro', 'mission_write']) {
    await assert.rejects(challenge.call(name), /read-only testnet session/, name);
  }
  for (const name of ['transfer', 'validator_join', 'validator_leave', 'validator_request_whitelist',
    'request_whitelist', 'become_validator', 'unstake', 'testnet_quote']) {
    await assert.rejects(challenge.call(name), /wallet-backed public testnet session/, name);
  }
  await assert.rejects(challenge.call('mission_run', { id: 'transfers' }), /read-only testnet session/);
  await assert.rejects(challenge.call('mission_run', { id: 'performance-load' }), /read-only testnet session/);
  assert.deepEqual(await challenge.call('faucet_link'), { available: true, url: 'https://faucet.trac.network' });
  const node = { config: readerConfig('/unused'), wallet: { address: 'reader' } };
  await assert.rejects(setValidator(node, true), /only on a running private/);
  await assert.rejects(lockPayload(node, {}), /only on a running private/);
  await assert.rejects(transfer({ peer: () => node }, {}), /only on a running private/);
});

test('private node count, mission budget, rate limits and cancellation are bounded', async t => {
  const data = await scratchDirectory(t);
  const missions = new Missions(data);
  const primary = {
    config: privateConfig('/unused', privateIdentity, 6000),
    getCurrentEpoch: async () => '0',
    state: { getCurrentEpoch: async () => 0n },
  };
  const network = { admin: primary, primary, nodes: [primary], peers: 2, epochInterval: 6000 };
  assert.throws(() => new PrivateNetwork(data, {}, { peers: 0 }), /between 1 and 8/);
  assert.throws(() => missions.start(network, { id: 'transfers', tnk: '0.12' }), /budget of at least 0.16/);
  assert.throws(() => missions.start(network, { id: 'epochs', writesPerSecond: 10 }), /between 1 and 4/);
  assert.throws(() => missions.start(network, { id: 'epochs', seconds: 301 }), /between 1 and 300/);
  assert.throws(() => missions.start(network, { id: 'epochs', seconds: 60, minutes: 1 }), /minutes or seconds/);
  missions.start(network, { id: 'epochs', tnk: '0.00' });
  assert.equal(missions.list().find(item => item.id === 'epochs').state, 'running');
  assert.throws(() => missions.start(network, { id: 'epochs' }), /already running/);
  assert.deepEqual(await missions.stop(), { stopped: true });
  const reopened = new Missions(data);
  await reopened.load();
  assert.equal(reopened.results[0].state, 'blocked');
  assert.equal(reopened.results[0].writes, 0);
});

test('read helpers expose signed balances and validator roles with TNK units', async () => {
  const stake = Buffer.alloc(16);
  stake.writeBigUInt64BE(300000000000000000n, 8);
  let length = 1;
  const node = {
    replicationStatus: () => ({ connections: 2, stall: { state: 'ok' } }),
    getConfirmedLength: () => length,
    getUnconfirmedLength: () => length,
    getCurrentEpoch: async () => '7',
    getBalance: async address => ({ address, balance: '1000000000000000001' }),
    state: {
      getAdminEntry: async () => ({ address: 'beta-admin' }),
      getNodeEntry: async () => ({ isWriter: true, stakedBalance: stake }),
    },
  };
  const first = await nodeStatus(node, 'testnet');
  assert.equal(first.synced, true);
  assert.equal(first.reader.confirmedLengthAdvanced, false);
  length = 2;
  const advanced = await nodeStatus(node, 'testnet');
  assert.equal(advanced.reader.firstConfirmedLength, 1);
  assert.equal(advanced.reader.confirmedLengthAdvanced, true);
  assert.equal(advanced.reader.publicEpoch.status, 'skipped');
  assert.deepEqual(advanced.reader.balance, { address: 'beta-admin', balance: '1000000000000000001' });
  assert.deepEqual(await walletStatus(node, 'address'), { address: 'address', balance: '1.000000000000000001', unit: 'TNK' });
  assert.deepEqual(await validatorStatus(node, 'address'), { state: 'validator', stake: '0.3' });
  assert.equal(amountInUnits('0.03'), 30_000_000_000_000_000n);
  assert.throws(() => amountInUnits('0'), /greater than zero/);
  await assert.rejects(waitFor('a confirmation', async () => false, { signal: AbortSignal.abort() }), { name: 'AbortError' });
});
