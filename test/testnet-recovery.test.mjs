import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Challenge } from '../src/challenge.mjs';
import { callControl, serve } from '../src/control.mjs';
import { msbLogPath } from '../src/msb-log.mjs';
import { FROZEN_MS, openBetaSession, RECOVER_MS, RECOVERY_GAP_MS } from '../src/node.mjs';
import { amountInUnits, testnetConfig, waitFor } from '../src/rails.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { WalletStore } from '../src/wallet.mjs';
import { scratchDirectory } from './helpers.mjs';

const start = Date.parse('2026-12-03T10:00:00Z');

function fakeNode(config, wallet, length, { role, events } = {}) {
  let closed = false;
  return {
    config, wallet,
    network: { validatorObserverService: { async stop(wait) { events?.push(['stop observer', wait]); } } },
    state: {
      async getAdminEntry() { return null; },
      async getNodeEntry() { assert.equal(closed, false); return role ?? null; },
      isWritable() { return Boolean(role?.isWriter); },
    },
    getConfirmedLength() { assert.equal(closed, false); return length; },
    getUnconfirmedLength() { return length; },
    handleGetFee() { return amountInUnits('0.03'); },
    async getCurrentEpoch() { return String(length); },
    async getBalance(address) {
      assert.equal(closed, false);
      return { address, balance: amountInUnits(length === 100 ? '1' : '10').toString() };
    },
    replicationStatus() {
      return { connections: 3, stall: { state: 'ok', systemLength: length / 10, systemSignedLength: length / 10 } };
    },
    async close() { events?.push(['close node', length]); closed = true; },
  };
}

async function rpcLength(url, status = 200) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const response = await fetch(url + '/v1/confirmed-length', { signal: AbortSignal.timeout(2_000) });
  assert.equal(response.status, status);
  return (await response.json()).confirmed_length;
}

test('testnet recovery waits for a submission and keeps wallet, RPC, control and auto-join working', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  const data = await scratchDirectory(t);
  const { address } = await new WalletStore(data).create();
  const request = join(data, 'testnet-whitelist-request.json');
  await writeJson(request, { version: 2, address, joinWhenWhitelisted: true, confirmTnk: '0.33',
    url: 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/7' });
  const config = testnetConfig(data);
  const events = [];
  let firstNode;
  let starts = 0;
  const mutation = Promise.withResolvers();
  const releaseMutation = Promise.withResolvers();
  const openAgain = Promise.withResolvers();
  const daemon = await serve(data, 'testnet', {
    installSignals: false,
    async openTestnetWallet(directory, wallet) {
      assert.equal(directory, data);
      assert.equal(wallet.address, address);
      return openBetaSession(async () => {
        starts++;
        if (starts === 1) return firstNode = fakeNode(config, wallet, 100, { events });
        if (starts === 2) await openAgain.promise;
        return fakeNode(config, wallet, starts * 100, { role: { isWriter: true }, events });
      });
    },
  });
  const call = (name, args) => callControl(data, name, args, { timeout: 3_000 });
  try {
    const initial = await call('status');
    assert.equal(initial.wallet.address, address);
    assert.equal(initial.wallet.balance, '1');
    assert.equal(initial.synced, true);
    assert.equal(await rpcLength(initial.rpc), 100);
    assert.match((await call('check_whitelist')).message, /^Not whitelisted yet/);
    t.mock.timers.tick(60_000);
    // The tick also fires the automatic join check. Let it finish its own whitelist read before the hook below,
    // or it can take the hooked read and start the join this test submits itself.
    await waitFor('the automatic join check to finish', async () => !(await call('status')).spending?.busy &&
      (await new Promise(resolve => setImmediate(resolve)), true), { timeout: 3_000 });
    await call('status');
    firstNode.state.getNodeEntry = async () => {
      mutation.resolve();
      return releaseMutation.promise;
    };
    const submission = assert.rejects(call('become_validator', { confirmTnk: '0.33' }), /eligible before it can become a validator/);
    await mutation.promise;
    await assert.rejects(call('become_validator', { confirmTnk: '0.33' }), /write is already in progress/);

    t.mock.timers.tick(FROZEN_MS - 60_000);
    const frozen = await call('status');
    assert.equal(frozen.synced, false);
    assert.equal(frozen.frozen.minutes, 5);
    assert.equal(frozen.wallet.balance, '1');
    const whitelist = await call('check_whitelist');
    assert.equal(whitelist.state, 'requested');
    assert.match(whitelist.message, /local whitelist view may be out of date.*reconnects.*automatically/);
    t.mock.timers.tick(RECOVER_MS - FROZEN_MS);
    assert.deepEqual((await call('node_status')).recoveries, { count: 0, lastAt: null, lastResult: null });
    assert.equal(starts, 1);
    assert.deepEqual(events, []);

    releaseMutation.resolve(null);
    await submission;
    await waitFor('the replacement node to open', () => starts === 2, { timeout: 3_000 });
    const reconnecting = await call('status');
    assert.equal(reconnecting.recoveries.lastResult, 'reconnecting');
    assert.equal(reconnecting.signed, 100);
    assert.equal(reconnecting.rpc, initial.rpc);
    await rpcLength(initial.rpc, 503);
    openAgain.resolve();
    const recovered = await waitFor('the replacement node in status', async () => {
      const current = await call('status');
      return current.signed === 200 && current;
    }, { timeout: 3_000 });
    assert.deepEqual(events, [['stop observer', false], ['close node', 100]]);
    assert.deepEqual(recovered.recoveries, { count: 1, lastAt: new Date(start + RECOVER_MS).toISOString(), lastResult: 'reconnected' });
    assert.equal(recovered.frozen, undefined);
    assert.equal(recovered.rpc, initial.rpc);
    assert.equal(recovered.startedAt, initial.startedAt);
    assert.equal(recovered.wallet.address, address);
    assert.equal(recovered.wallet.balance, '10');
    assert.equal(recovered.spending.cap, initial.spending.cap);
    assert.equal((await call('testnet_quote', { action: 'become_validator' })).total, '0.33');
    assert.equal(await rpcLength(initial.rpc), 200);
    assert.equal((await call('check_whitelist')).message, 'This wallet is a validator (stake 0 TNK).');

    t.mock.timers.tick(60_000);
    await waitFor('automatic join to observe the new validator', async () => (await readJson(request)).join?.status === 'joined',
      { timeout: 3_000 });
    t.mock.timers.tick(RECOVERY_GAP_MS - 60_000 - 10_000);
    assert.equal((await call('node_status')).recoveries.count, 1);
    assert.equal(starts, 2);
    t.mock.timers.tick(10_000);
    await waitFor('a second recovery after 30 minutes', async () => (await call('node_status')).signed === 300, { timeout: 3_000 });
    assert.equal(starts, 3);
  } finally {
    releaseMutation.resolve(null);
    openAgain.resolve();
    await daemon.close();
  }
  const lines = (await readFile(msbLogPath(data), 'utf8')).trimEnd().split('\n');
  const sampleLines = lines.filter(line => line.includes('Testnet node '));
  assert.equal(sampleLines[0].slice(0, 24), new Date(start).toISOString());
  for (let index = 1; index < sampleLines.length; index++) {
    assert.ok(Date.parse(sampleLines[index].slice(0, 24)) - Date.parse(sampleLines[index - 1].slice(0, 24)) >= 60_000);
  }
  const samples = sampleLines.map(line => JSON.parse(line.split('Testnet node ')[1]));
  assert.deepEqual(samples[0], { connections: 3, confirmed: 100, unconfirmed: 100, stallGuard: {
    state: 'ok', systemLength: 10, systemSignedLength: 10,
  }, frozen: null, recoveries: { count: 0, lastAt: null, lastResult: null } });
  assert.ok(samples.some(sample => sample.frozen?.minutes === 5));
  assert.equal(lines.filter(line => line.includes('Reconnected the testnet node.')).length, 2);
});

test('a failed reader reopen preserves readable status, the store and the RPC port until retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  const data = await scratchDirectory(t);
  const store = join(data, 'reader-store-marker');
  await writeFile(store, 'same reader store');
  const logs = [];
  let starts = 0;
  const challenge = new Challenge(data, 'testnet', {
    readOnly: true,
    logMsb: (...entry) => logs.push(entry),
    openTestnetReader: directory => openBetaSession(async () => {
      assert.equal(directory, data);
      assert.equal(await readFile(store, 'utf8'), 'same reader store');
      starts++;
      if (starts === 2) throw new Error('Fake reader open failed.');
      return fakeNode({}, undefined, starts * 100);
    }),
  });
  try {
    await challenge.start();
    const initial = await challenge.call('node_status');
    assert.equal(await rpcLength(initial.rpc), 100);
    t.mock.timers.tick(RECOVER_MS);
    const failed = await waitFor('failed recovery status', async () => {
      const status = await challenge.status();
      return status.recoveries.lastResult === 'failed' && status;
    }, { timeout: 3_000 });
    assert.equal(failed.signed, initial.signed);
    assert.equal(failed.epoch, initial.epoch);
    assert.equal(failed.frozen.minutes, 10);
    assert.equal(failed.recoveries.count, 1);
    assert.match(failed.warning, /last reconnect failed/);
    assert.equal(failed.rpc, initial.rpc);
    await rpcLength(initial.rpc, 503);
    assert.equal(logs.filter(([level]) => level === 'ERROR').length, 1);
    t.mock.timers.tick(RECOVERY_GAP_MS - 10_000);
    assert.equal((await challenge.call('node_status')).recoveries.count, 1);
    assert.equal(starts, 2);
    t.mock.timers.tick(10_000);
    const reopened = await waitFor('the reader to reopen', async () => {
      const status = await challenge.call('node_status');
      return status.signed === 300 && status;
    }, { timeout: 3_000 });
    assert.equal(starts, 3);
    assert.equal(reopened.recoveries.count, 2);
    assert.equal(reopened.frozen, undefined);
    assert.equal(reopened.rpc, initial.rpc);
    assert.equal(await rpcLength(initial.rpc), 300);
  } finally {
    await challenge.close();
  }
});

test('a node that never finishes reconnecting is reported as failed instead of reconnecting forever', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: start });
  const data = await scratchDirectory(t);
  const logs = [];
  let starts = 0;
  const challenge = new Challenge(data, 'testnet', {
    readOnly: true,
    reconnectLimitMs: 200,
    logMsb: (...entry) => logs.push(entry),
    openTestnetReader: () => openBetaSession(async () => {
      starts++;
      if (starts === 2) return new Promise(() => {});
      return fakeNode({}, undefined, 100);
    }),
  });
  try {
    await challenge.start();
    t.mock.timers.tick(RECOVER_MS);
    const failed = await waitFor('the hung reconnect to fail', async () => {
      const status = await challenge.status();
      return status.recoveries.lastResult === 'failed' && status;
    }, { timeout: 3_000 });
    assert.equal(failed.recoveries.count, 1);
    assert.match(failed.warning, /last reconnect failed/);
    assert.ok(logs.some(([level, , error]) => level === 'ERROR' && /did not reconnect within 0.2 s/.test(String(error?.message))));
  } finally {
    await Promise.race([challenge.close(), new Promise(resolve => setTimeout(resolve, 1_000))]);
  }
});
