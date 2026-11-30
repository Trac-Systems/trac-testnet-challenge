import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callControl } from '../src/control.mjs';
import { checkEndpoints } from '../src/endpoints.mjs';
import { makeMcp } from '../src/mcp.mjs';
import { panels } from '../src/panels.mjs';
import { readJson, writeJson } from '../src/storage.mjs';
import { cli, scratchDirectory } from './helpers.mjs';

test('control client uses a private token and sends JSON only to loopback', async t => {
  const data = await scratchDirectory(t);
  await assert.rejects(callControl(data, 'status'), /not running/);
  const token = randomBytes(32).toString('base64url');
  await writeJson(join(data, 'control.info'), { pid: process.pid, port: 6123, mode: 'private' });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(join(data, 'control.token'), token, { mode: 0o600 });
  const result = await callControl(data, 'wallet', {}, { fetcher: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:6123/call');
    assert.ok(options.headers.authorization === 'Bearer ' + token);
    assert.equal(options.redirect, 'error');
    assert.deepEqual(JSON.parse(options.body), { name: 'wallet', args: {} });
    return Response.json({ address: 'test-address' });
  } });
  assert.deepEqual(result, { address: 'test-address' });
  assert.equal((await stat(join(data, 'control.info'))).mode & 0o777, 0o600);
  assert.equal((await readJson(join(data, 'control.info'))).port, 6123);
});

test('MCP exposes Challenge tools with schemas and keeps submission confirmation out of MCP', async t => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const calls = [];
  const server = makeMcp(async (...args) => { calls.push(args); return { running: true }; });
  const client = new Client({ name: 'challenge-test', version: '1.0.0' });
  t.after(() => client.close());
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === 'challenge_htlc_lock'));
  for (const name of ['list', 'write', 'run', 'show', 'delete', 'settings']) {
    assert.ok(tools.some(tool => tool.name === 'challenge_mission_' + name));
  }
  const performance = tools.find(tool => tool.name === 'challenge_performance_run');
  assert.deepEqual(performance.inputSchema.properties.long, { type: 'boolean' });
  assert.ok(tools.find(tool => tool.name === 'challenge_performance_results').annotations.readOnlyHint);
  assert.deepEqual(JSON.parse((await client.callTool({ name: 'challenge_status' })).content[0].text), { running: true });
  const invalid = await client.callTool({ name: 'challenge_finding_file', arguments: { fingerprint: '1'.repeat(64), confirmed: true } });
  assert.equal(invalid.isError, true);
  const job = await client.callTool({ name: 'challenge_performance_run', arguments: { long: true, p95Ms: 1000, errorPercent: 2.5 } });
  assert.equal(Boolean(job.isError), false);
  assert.deepEqual(calls, [['status', {}], ['performance_run', { long: true, p95Ms: 1000, errorPercent: 2.5 }]]);
});

test('checks and form panels use Hub API data shapes', () => {
  const node = { network: 'private', peers: 4, synced: true, epoch: '3', signed: 18, rpc: 'http://127.0.0.1:6123' };
  const mission = { area: 'transactions', id: 'transfers', label: 'Transfer', state: 'pass' };
  const value = panels({ node, wallet: { balance: '20', address: 'test-address' }, validator: { state: 'whitelisted', stake: '0' },
    privateNetwork: { running: true, nodes: 4 }, missions: [mission], findings: [], results: [], autopilotBudget: '0.42' });
  assert.equal(value.node.lead.value, 'Synced');
  assert.equal(value.validator.label, 'Whitelisted');
  assert.equal(value.checks.items.find(item => item.id === 'transactions').state, 'pass');
  assert.deepEqual(value.checks.items.find(item => item.id === 'subnets'),
    { id: 'subnets', label: 'Subnets', state: 'idle', tab: 'missions', passed: 0, total: 0 });
  assert.equal(value.node.items.find(item => item.label === 'Confirmed length').value, 18);
  assert.equal(value.wallet.link, undefined);
  assert.equal(value.validator.action.tool, 'challenge_become_validator');
  assert.equal(value.validator.action.money.value, '0.33');
  assert.ok(value.autopilot.fields[0].options.includes('Private network'));
  assert.equal(value.autopilot.fields[1].name, 'minutes');
  assert.deepEqual({ ...value.autopilot.submit, money: undefined }, { label: 'Run autopilot', to: 'tool', tool: 'challenge_autopilot', money: undefined });
  assert.deepEqual([value.autopilot.submit.money.field, value.autopilot.submit.money.unit], ['tnk', 'TNK']);
});

test('validator actions match each role and public beta stays read-only', () => {
  const input = { node: { network: 'private' }, wallet: { address: 'wallet', balance: '0.32' },
    privateNetwork: {}, missions: [], findings: [], results: [] };
  const display = (state, network = 'private') =>
    panels({ ...input, node: { network }, validator: { state, stake: '0' } });
  assert.equal(display('none').validator.action.tool, 'challenge_request_whitelist');
  assert.equal(display('requested').validator.action.tool, 'challenge_check_whitelist');
  assert.equal(display('whitelisted').validator.action.disabled, 'You need at least 0.33 TNK.');
  const justShort = panels({ ...input, wallet: { address: 'wallet', balance: '0.329999999999999999' },
    validator: { state: 'whitelisted', stake: '0' } });
  assert.equal(justShort.validator.action.disabled, 'You need at least 0.33 TNK.');
  assert.equal(display('validator').validator.action.tool, 'challenge_unstake');
  assert.equal(display('indexer').validator.action, undefined);
  const reader = display('none', 'testnet');
  assert.equal(reader.wallet.link.href, 'https://faucet.trac.network');
  assert.match(reader.validator.action.disabled, /read-only/);
});

test('endpoint checks refuse public URLs and report mismatches through the injected transport', async () => {
  const empty = async () => null;
  const node = {
    state: {}, replicationStatus: () => ({ hypercoreStallfix: { module: true } }),
    getConfirmedLength: () => 0, getUnconfirmedLength: () => 0, getTxv: async () => '1'.repeat(64),
    handleGetFee: () => 3n, getTxHashes: async () => ({ hashes: [] }), getCurrentEpoch: empty, getConsensusConfig: empty,
    getTxDetails: empty, getExtendedTxDetails: empty, getHtlc: empty, fetchBulkTxPayloads: async hashes => ({ results: [], missing: hashes }),
  };
  await assert.rejects(checkEndpoints(node, { url: 'https://example.test' }), /loopback/);
  const result = await checkEndpoints(node, { url: 'http://127.0.0.1:6123' }, {
    fetcher: async (url, request) => {
      assert.equal(url.hostname, '127.0.0.1');
      assert.equal(request.redirect, 'error');
      return Response.json(url.pathname === '/v1/health' ? { ok: true } : {});
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.rows.find(row => row.endpoint === 'GET /v1/health').state, 'pass');
  assert.equal(result.rows.find(row => row.endpoint === 'GET /v1/fee').state, 'fail');
});

test('offline CLI publishes JSON status and refuses mainnet', async t => {
  const data = await scratchDirectory(t);
  assert.deepEqual(JSON.parse(await cli(data, 'status', '--json')), { running: false });
  await assert.rejects(cli(data, 'start', '--network', 'mainnet'), /Mainnet is refused/);
});

test('a running autopilot shows its progress and Stop; an unstarted private node says Not started', () => {
  const base = { wallet: { balance: '20', address: 'test-address' }, validator: { state: 'whitelisted', stake: '0' },
    missions: [], findings: [], results: [], autopilotBudget: '1.67' };
  const active = { id: 'run', mission: 'transfers', startedAt: new Date(Date.now() - 8000).toISOString(), cap: '1.67', seconds: 300 };
  const running = panels({ ...base, node: { network: 'private', peers: 4, synced: true }, privateNetwork: { running: true, nodes: 5 }, active });
  assert.deepEqual(running.autopilot.fields, []);
  assert.deepEqual(running.autopilot.submit, { label: 'Stop autopilot', to: 'tool', tool: 'challenge_mission_stop' });
  assert.equal(running.autopilot.meter.label, 'Running: transfers');
  const idle = panels({ ...base, node: { network: 'private', peers: 0 }, privateNetwork: { running: false, nodes: 0 } });
  assert.equal(idle.node.lead.value, 'Not started');
  assert.equal(idle.autopilot.submit.label, 'Run autopilot');
});
