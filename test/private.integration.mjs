import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callControl, serve } from '../src/control.mjs';
import { startRpc } from '../src/node.mjs';
import { openPrivateNode, PrivateNetwork } from '../src/private-network.mjs';
import { amountInUnits, assertPrivate, waitFor } from '../src/rails.mjs';
import { transfer } from '../src/transactions.mjs';
import { generateWallet } from '../src/wallet.mjs';
import { cli, cliPath, scratchDirectory } from './helpers.mjs';

const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));

test('private feature tests check transfers, HTLCs, epochs, RPC, subnets and replication', { timeout: 340_000 }, async t => {
  const data = await scratchDirectory(t);
  const execute = (...args) => cli(data, ...args).then(JSON.parse);
  const call = (name, args) => callControl(data, name, args);
  try {
    const wallet = await execute('wallet', 'create');
    const started = await execute('start');
    assert.equal(started.running, true);
    assert.equal(started.mode, 'private');
    assert.equal(started.wallet.address, wallet.address);
    assert.equal((await stat(join(data, 'control.token'))).mode & 0o777, 0o600);

    const { port } = JSON.parse(await readFile(join(data, 'control.info'), 'utf8'));
    const unauthorized = await fetch('http://127.0.0.1:' + port + '/call', { method: 'POST' });
    assert.equal(unauthorized.status, 401);
    await unauthorized.body.cancel();
    assert.deepEqual(await execute('start'), await execute('status', '--json'));

    const queued = await execute('validator', 'request-whitelist');
    assert.equal(queued.address, wallet.address);
    assert.equal((await execute('validator', 'status')).state, 'requested');

    const network = await execute('network', 'up', '3');
    assert.equal(network.nodes, 4);
    assert.match(network.rpc, /^http:\/\/127\.0\.0\.1:/);
    assert.equal((await execute('wallet', 'show')).balance, '20');
    assert.equal((await execute('validator', 'status')).state, 'whitelisted');

    const deniedWrite = await fetch(network.rpc + '/v1/broadcast-transaction', { method: 'POST' });
    assert.equal(deniedWrite.status, 403);
    await deniedWrite.body.cancel();

    const client = new Client({ name: 'challenge-integration', version: '1.0.0' });
    await call('mission_settings', { explore: false });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cliPath, 'mcp', '--data', data],
    }));
    let job;
    try {
      const result = await client.callTool({ name: 'challenge_autopilot', arguments: { minutes: 5, focus: 'All' } });
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      job = JSON.parse(result.content[0].text);
    } finally {
      await client.close();
    }

    const results = await waitFor('the private feature tests to finish', async () => {
      const [status, suite] = await Promise.all([call('status'), call('missions_list')]);
      if (status.active) return false;
      return suite.results.filter(item => item.run === job.id);
    }, { timeout: 305_000 });
    const failures = results.filter(item => item.state !== 'pass').map(item => [item.mission, item.message]);
    const passed = results.filter(item => item.state === 'pass').length;
    t.diagnostic(`Private missions: ${passed}/${results.length} passed.`);
    assert.equal(results.length, 17);
    assert.deepEqual(failures, []);
    const byId = Object.fromEntries(results.map(item => [item.mission, item.evidence]));
    assert.equal(byId.transfers.fee, '0.03');
    assert.equal(byId.transfers.burned, '0.015');
    assert.equal(byId['htlc-claim'].nodes, 4);
    assert.equal(byId['htlc-claim'].duplicateStatus, 400);
    assert.equal(byId['htlc-refund'].earlyStatus, 400);
    assert.equal(byId['htlc-refund'].submittedEpoch, byId['htlc-refund'].refundEpoch);
    assert.equal(byId['htlc-refund'].duplicateStatus, 400);
    assert.equal(byId['htlc-metadata'].metadataBytes, 1024);
    assert.equal(byId['htlc-app-fees'].lateClaim, 400);
    assert.equal(byId['htlc-broadcast'].route, '/v1/broadcast-transaction');
    assert.equal(byId['transfer-insufficient'].resultCode, 43);
    assert.equal(byId['v1-result-codes'].policies, 62);
    assert.equal(BigInt(byId.epochs.next), BigInt(byId.epochs.start) + 1n);
    t.diagnostic(`Signed epoch interval: ${byId.epochs.elapsedMs} ms with ${byId.epochs.intervalMs} ms configured.`);
    assert.equal(byId['indexer-membership'].excludedFromValidatorPool, true);
    assert.equal(byId['indexer-quorum'].proofSigners, 2);
    assert.equal(byId['consensus-config'].updated.configData.difficulty, 101);
    assert.equal(byId['fresh-sync'].initialLength, 0);
    assert.ok(byId['fresh-sync'].confirmedLength > 0);
    assert.equal(byId['subnet-deploy'].transactions.length, 2);
    assert.equal(byId['subnet-deploy'].counter, 5);
    assert.equal(byId['validator-publication'].manifestPresentAtVerification, false);
    assert.equal(byId['validator-publication'].signedAfterReconnect, true);
    const { items: findings } = await call('findings');
    assert.equal(findings.length, 0);

    const spec = await readFile(fromMsb.resolve('trac-msb/docs/trac_network_http_api.openapi.yaml'), 'utf8');
    const routes = [...spec.matchAll(/^  (\/v1\/[^:\n]+):$/gm)].map(([, path]) => path);
    const readEndpoints = byId.endpoints.rows.map(({ endpoint }) => endpoint.split(' ', 2)[1]);
    const writeEndpoints = ['/v1/broadcast-transaction', '/v1/htlc', '/v1/htlc/{id}/claim', '/v1/htlc/{id}/refund'];
    for (const path of routes) {
      const pattern = new RegExp('^' + path.replace(/\{[^}]+\}/g, '[^/]+') + '$');
      assert.ok(writeEndpoints.includes(path) || readEndpoints.some(actual => pattern.test(actual)), path);
    }
    assert.equal(routes.length, readEndpoints.length + writeEndpoints.length);

    const validator = await execute('validator', 'join');
    assert.deepEqual(validator, { state: 'validator', stake: '0.3' });
    assert.deepEqual(await execute('validator', 'leave'), { state: 'whitelisted', stake: '0' });

    const status = await execute('status', '--json');
    assert.equal(status.panels.node.items.find(item => item.label === 'Confirmed length').value, status.signed);
    assert.equal(status.panels.node.items.find(item => item.label === 'Peers').value, status.peers);
    assert.equal(status.panels.node.items.find(item => item.label === 'Epoch').value, status.epoch);
    assert.equal(status.panels.wallet.link, undefined);
    assert.equal(status.panels.validator.action.money.value, '0.33');
    const totals = { transactions: 3, htlc: 6, epochs: 4, endpoints: 1, subnets: 1, network: 2 };
    for (const [id, total] of Object.entries(totals)) {
      const cell = status.panels.checks.items.find(item => item.id === id);
      assert.equal(cell.state, 'pass', id);
      assert.equal(cell.total, total, id);
      assert.equal(cell.passed, total, id);
    }
    assert.deepEqual(await execute('network', 'down'), { running: false, nodes: 0 });
    assert.equal((await readdir(data)).some(file => file.startsWith('private-')), false);
  } finally {
    await execute('stop');
  }

  assert.deepEqual(await execute('status', '--json'), { running: false });
  assert.equal((await readdir(data)).some(file => file.startsWith('control.')), false);
  assert.match(await cli(data, 'logs'), /Private network stopped/);
});

test('AgentHub wallet setup, testnet spending and independent private missions share the daemon on loopback', { timeout: 120_000 }, async t => {
  for (const level of ['log', 'info', 'debug', 'warn', 'error']) t.mock.method(console, level, () => {});
  const fixtureData = await scratchDirectory(t);
  const data = await scratchDirectory(t);
  const fixture = new PrivateNetwork(fixtureData, await generateWallet(), { peers: 2, rpc: false });
  const directory = join(data, 'loopback-wallet');
  await mkdir(directory, { mode: 0o700 });
  let daemon;
  let node;
  let walletStarts = 0;
  const issues = [];
  let relayAttempts = 0;
  const options = {
    installSignals: false,
    assertTestnetNetwork: assertPrivate,
    autoJoinMs: 250,
    // The filing service is unavailable here, so whitelist requests fall back to the GitHub client recorded below.
    relay: { async whitelist() { relayAttempts++; throw new Error('Filing service unavailable in this test.'); },
      async finding() { throw new Error('Filing service unavailable in this test.'); } },
    // Whitelist requests become GitHub issues; this loopback run records them instead.
    whitelistClient: {
      available: async () => true,
      find: async () => issues[0]?.url,
      create: async (title, body) => {
        issues.push({ title, body, url: 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/' + (issues.length + 1) });
        return issues.at(-1).url;
      },
    },
    async openTestnetWallet(_data, wallet) {
      if (++walletStarts === 1) throw new Error('Testnet connection temporarily unavailable.');
      node = await openPrivateNode(directory, fixture.identity, fixture.epochInterval, wallet);
      try {
        const rpc = await startRpc(node);
        return { node, rpc, close: async () => {
          try { await rpc.close(); } finally { await node.close(); }
        } };
      } catch (error) {
        await node.close();
        throw error;
      }
    },
  };
  const call = (name, args) => callControl(data, name, args);
  const client = new Client({ name: 'testnet-controls-on-loopback', version: '1.0.0' });
  const tool = async (name, args) => {
    const result = await client.callTool({ name: 'challenge_' + name, arguments: args });
    assert.equal(Boolean(result.isError), false, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try {
    await fixture.open();
    daemon = await serve(data, 'testnet', { ...options, tnkBudget: '0.49' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--data', data] }));
    const setup = await tool('status', {});
    assert.equal(setup.testnetSession, 'setup');
    assert.equal(setup.rpc, undefined);
    assert.equal(walletStarts, 0);
    assert.equal(setup.panels.depositSetup.action.label, 'Create wallet');
    assert.equal(setup.panels.depositSetup.action.tool, 'challenge_wallet_create');
    const failedStart = await client.callTool({ name: setup.panels.depositSetup.action.tool, arguments: {} });
    assert.equal(failedStart.isError, true);
    assert.match(failedStart.content[0].text, /temporarily unavailable/);
    const retry = await tool('status', {});
    assert.equal(retry.testnetSession, 'setup');
    assert.equal(retry.panels.depositSetup.action.label, 'Connect wallet');
    const { address } = await tool('wallet_create', retry.panels.depositSetup.action.args);
    assert.equal(address, retry.wallet.address);
    assert.equal((await call('status')).startedAt, setup.startedAt);
    await transfer(fixture, { to: address, amount: '2' });

    const status = await waitFor('confirmed loopback funding', async () => {
      const result = await call('status');
      return result.wallet.balance === '2' && result;
    });
    assert.equal(status.testnetSession, 'wallet');
    assert.equal(status.spending.remaining, '0.49');
    assert.equal(status.validator.state, 'none');
    assert.equal(status.panels.deposit.items[0].value, address);
    assert.equal(status.panels.depositSetup, undefined);
    const rpcWrite = await fetch(status.rpc + '/v1/broadcast-transaction', { method: 'POST' });
    assert.equal(rpcWrite.status, 403);
    await rpcWrite.body.cancel();
    await assert.rejects(call('htlc_lock'), /only on a private Challenge network/);
    await assert.rejects(call('mission_run', { id: 'transfers', network: 'private' }), /Start the private network first/);
    await call('mission_settings', { explore: false });
    const job = await tool('autopilot', { focus: 'transactions', seconds: 45, network: 'private' });
    const coexist = await call('status');
    assert.equal(coexist.testnetSession, 'wallet');
    assert.equal(coexist.rpc, status.rpc);
    assert.equal(coexist.wallet.address, address);
    assert.equal(coexist.active.id, job.id);
    assert.notEqual(coexist.privateNetwork.rpc, coexist.rpc);
    const privateBalance = await fetch(coexist.privateNetwork.rpc + '/v1/balance/' + address + '?confirmed=true',
      { signal: AbortSignal.timeout(5_000) });
    assert.deepEqual(await privateBalance.json(), { address, balance: '0' });

    await assert.rejects(call('request_whitelist', { joinWhenWhitelisted: true }), /Confirm 0\.33 TNK/);
    const request = await tool('request_whitelist', { confirmTnk: '0.33' });
    assert.equal(request.address, address);
    assert.equal(request.network, 'testnet');
    assert.equal(request.url, 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/1');
    assert.equal(request.joinWhenWhitelisted, true);
    assert.equal(issues.length, 1);
    assert.equal(relayAttempts, 1);
    assert.match(issues[0].title, new RegExp(address));
    assert.match(issues[0].body, /challenge-whitelist:/);
    assert.deepEqual(await tool('request_whitelist', { confirmTnk: '0.33' }), request);
    assert.equal(issues.length, 1);
    const requested = await tool('check_whitelist', {});
    assert.equal(requested.state, 'requested');
    assert.equal(requested.request.url, request.url);
    await assert.rejects(call('become_validator', { confirmTnk: '0.33' }), /whitelisted/);
    await assert.rejects(call('become_validator', { confirmTnk: '0.3' }), /Confirm 0\.33 TNK/);
    await assert.rejects(call('validator_join', { peer: 1, confirmTnk: '0.33' }), /your own Challenge wallet/);

    const to = fixture.primary.wallet.address;
    const recipientBefore = await fixture.primary.getBalance(to);
    const quote = await tool('testnet_quote', { action: 'transfer', to, amount: '0.1' });
    assert.deepEqual(quote, { action: 'transfer', to, amount: '0.1', self: false, fee: '0.03', total: '0.13', unit: 'TNK' });
    assert.equal((await call('testnet_quote', { action: 'transfer', to: address, amount: '0.1' })).total, '0.03');
    await assert.rejects(call('transfer', { to, amount: '0.1' }), /Confirm 0\.13 TNK/);
    await assert.rejects(call('transfer', { to, amount: '0.1', confirmTnk: '0.1' }), /Confirm 0\.13 TNK/);
    await assert.rejects(call('transfer', { from: 2, to, amount: '0.1', confirmTnk: '0.13' }), /your own Challenge wallet/);
    await assert.rejects(call('transfer', { to, amount: '0.47', confirmTnk: '0.5' }), /budget is too low/);
    assert.equal((await call('status')).spending.used, '0');

    const sent = await tool('transfer', { to, amount: '0.1', confirmTnk: '0.13' });
    const sentAt = performance.now();
    assert.equal(sent.status, 'confirmed');
    await fixture.confirmed(sent.tx);
    assert.equal((await call('wallet')).balance, '1.87');
    const received = await fetch(status.rpc + '/v1/balance/' + to + '?confirmed=true', { signal: AbortSignal.timeout(5_000) });
    assert.equal(received.status, 200);
    assert.deepEqual(await received.json(), {
      address: to, balance: (BigInt(recipientBefore.balance) + amountInUnits('0.1')).toString(),
    });
    const missionResults = await waitFor('private mission results', async () => {
      if ((await call('status')).active) return false;
      return (await call('mission_list')).results.filter(result => result.run === job.id);
    }, { timeout: 50_000 });
    assert.equal(missionResults.length, 3);
    assert.deepEqual(missionResults.filter(result => result.state !== 'pass'), []);
    assert.equal((await call('status')).spending.used, '0.13');
    assert.deepEqual(await tool('network_down', {}), { running: false, nodes: 0 });
    assert.equal((await call('status')).rpc, status.rpc);
    await waitFor('the next submission slot', () => performance.now() - sentAt > 1_000);
    // The operator whitelists the address; the Challenge joins on its own with the consent from the request.
    await fixture.whitelist(node);
    const auto = await waitFor('automatic validator join', async () => {
      const result = await call('status');
      return result.validator.state === 'validator' && !result.spending.busy && result;
    }, { timeout: 60_000 });
    assert.match((await call('check_whitelist')).request.join.status, /^(submitted|joined)$/);
    const joined = auto.spending.transactions.become_validator;
    assert.equal(joined.status, 'confirmed');
    assert.equal(auto.validator.stake, '0.3');
    await fixture.confirmed(joined.tx);
    await waitFor('local writer eligibility', () => node.state.isWritable());
    const writerKey = node.state.writingKey.toString('hex');
    assert.equal((await call('status')).spending.remaining, '0.03');
    await assert.rejects(call('transfer', { to, amount: '0.01', confirmTnk: '0.04' }), /budget is too low/);

    const privateAtStop = await tool('network_up', { peers: 1 });
    await daemon.close();
    assert.equal(node.closed, true);
    await assert.rejects(fetch(privateAtStop.rpc + '/v1/health', { signal: AbortSignal.timeout(5_000) }), TypeError);
    assert.equal((await readdir(data)).some(file => file.startsWith('private-')), false);
    daemon = await serve(data, 'testnet', options);
    assert.equal(node.state.writingKey.toString('hex'), writerKey);
    const resumed = await waitFor('validator recovery', async () => {
      const result = await call('status');
      return result.validator.state === 'validator' && result.spending.localWriter && result;
    });
    assert.equal(resumed.spending.used, '0.46');
    assert.equal(resumed.spending.transactions.become_validator.tx, joined.tx);
    const leaveAction = resumed.panels.validator.action;
    assert.equal(leaveAction.money.value, '0.03');
    await assert.rejects(call('unstake'), /Confirm 0\.03 TNK/);
    const unstaked = JSON.parse(await cli(data, 'validator', 'leave', '--confirm-tnk', leaveAction.args.confirmTnk));
    assert.equal(unstaked.status, 'confirmed');
    assert.equal(unstaked.state, 'whitelisted');
    assert.equal(unstaked.stake, '0');
    await fixture.confirmed(unstaked.tx);
    await waitFor('local writer removal', () => !node.state.isWritable());
    assert.equal((await call('wallet')).balance, '1.81');
    assert.equal((await call('status')).spending.remaining, '0');
  } finally {
    try { await client.close(); }
    finally {
      try { await daemon?.close(); }
      finally { await fixture.close(); }
    }
  }
  assert.equal((await readdir(data)).some(file => file.startsWith('control.')), false);
});
