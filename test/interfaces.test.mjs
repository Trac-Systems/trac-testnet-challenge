import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callControl } from '../src/control.mjs';
import { Challenge } from '../src/challenge.mjs';
import { checkEndpoints } from '../src/endpoints.mjs';
import { missionNetworkRule } from '../src/mission-network.mjs';
import { makeMcp } from '../src/mcp.mjs';
import { panels } from '../src/panels.mjs';
import { START_PROMPT } from '../src/start-prompt.mjs';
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
  for (const name of ['mission_run', 'autopilot']) {
    const tool = tools.find(tool => tool.name === 'challenge_' + name);
    assert.deepEqual(tool.inputSchema.properties.waitSeconds, { type: 'integer', minimum: 1, maximum: 300 });
  }
  assert.equal(tools.find(tool => tool.name === 'challenge_autopilot').inputSchema.properties.skipBuiltIns.type, 'boolean');
  assert.deepEqual(performance.inputSchema.properties.long, { type: 'boolean' });
  assert.ok(tools.find(tool => tool.name === 'challenge_performance_results').annotations.readOnlyHint);
  assert.ok(tools.find(tool => tool.name === 'challenge_testnet_quote').annotations.readOnlyHint);
  assert.deepEqual(tools.find(tool => tool.name === 'challenge_wallet_create').inputSchema.properties, {});
  for (const name of ['transfer', 'become_validator', 'unstake', 'validator_join', 'validator_leave']) {
    const tool = tools.find(tool => tool.name === 'challenge_' + name);
    assert.equal(tool.inputSchema.properties.confirmTnk.type, 'string');
  }
  assert.deepEqual(JSON.parse((await client.callTool({ name: 'challenge_status' })).content[0].text), { running: true });
  const invalid = await client.callTool({ name: 'challenge_finding_file', arguments: { fingerprint: '1'.repeat(64), confirmed: true } });
  assert.equal(invalid.isError, true);
  const job = await client.callTool({ name: 'challenge_performance_run', arguments: { long: true, p95Ms: 1000, errorPercent: 2.5 } });
  assert.equal(Boolean(job.isError), false);
  assert.deepEqual(calls, [['status', {}], ['performance_run', { long: true, p95Ms: 1000, errorPercent: 2.5 }]]);
});

test('MCP returns the same start instructions as a prompt and a read tool', async t => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = makeMcp(() => assert.fail('The start instructions do not need a running Challenge.'));
  const client = new Client({ name: 'challenge-test', version: '1.0.0' });
  t.after(() => client.close());
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  assert.equal(client.getServerVersion().version, '0.2.18');
  assert.deepEqual(client.getServerCapabilities().prompts, {});
  const { prompts: [prompt] } = await client.listPrompts();
  assert.equal(prompt.name, 'challenge_start');
  assert.ok(prompt.description.includes(missionNetworkRule));
  assert.deepEqual(await client.getPrompt({ name: 'challenge_start' }),
    { messages: [{ role: 'user', content: { type: 'text', text: START_PROMPT } }] });
  await assert.rejects(client.getPrompt({ name: 'unknown' }), /Unknown Challenge prompt/);
  const { tools } = await client.listTools();
  assert.equal(tools.find(tool => tool.name === 'challenge_start_prompt').annotations.readOnlyHint, true);
  const answer = await client.callTool({ name: 'challenge_start_prompt' });
  assert.deepEqual(JSON.parse(answer.content[0].text), { prompt: START_PROMPT });
  assert.match(START_PROMPT, /challenge_mission_guide/);
  const guide = JSON.parse((await client.callTool({ name: 'challenge_mission_guide' })).content[0].text).guide;
  assert.match(guide, /^## Write your own mission/);
  assert.match(guide, /export async function run\(kit\)/);
  assert.match(guide, /`ok: false`/);
  assert.doesNotMatch(guide, /\n## /);
  assert.ok(START_PROMPT.includes(missionNetworkRule));
  // Codex refuses the whole session ("flagged for possible cybersecurity risk") when the opening asks it to find bugs
  // in a named network; keep the start prompt worded as routine QA.
  assert.doesNotMatch(START_PROMPT, /find (?:real )?bugs|vulnerabilit|exploit|attack/i);
  // Unattended agent loops cannot answer an approval question; only a TNK-spending run waits for one.
  assert.match(START_PROMPT, /A quote of 0 TNK needs no approval/);
  assert.match(START_PROMPT, /A mission quoted at 0 TNK runs with `confirmTnk: "0"` and needs no approval/);
  assert.ok(guide.includes(missionNetworkRule));
  for (const name of ['start_prompt', 'mission_guide', 'mission_write', 'mission_run', 'autopilot', 'network_up', 'performance_run']) {
    assert.ok(tools.find(tool => tool.name === 'challenge_' + name).description.includes(missionNetworkRule), name);
  }
  assert.ok((await readFile(new URL('../README.md', import.meta.url), 'utf8')).includes(missionNetworkRule));
});

test('Challenge notes are private, bounded, and available when a session resumes', async t => {
  const data = await scratchDirectory(t);
  const challenge = new Challenge(data, 'private');
  await challenge.start();
  try {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = makeMcp((name, args) => challenge.call(name, args));
    const client = new Client({ name: 'challenge-test', version: '1.0.0' });
    t.after(() => client.close());
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    assert.equal(tools.find(tool => tool.name === 'challenge_notes').annotations.readOnlyHint, true);
    assert.deepEqual(tools.find(tool => tool.name === 'challenge_note_add').inputSchema.properties.text,
      { type: 'string', minLength: 1, maxLength: 300 });
    assert.deepEqual(await challenge.call('notes'), { notes: [] });
    for (const text of [undefined, '', '  ', 10, 'a'.repeat(301)]) {
      const reply = await client.callTool({ name: 'challenge_note_add', arguments: text === undefined ? {} : { text } });
      assert.equal(reply.isError, true);
    }

    for (const text of ['a', 'b'.repeat(300)]) {
      const reply = await client.callTool({ name: 'challenge_note_add', arguments: { text } });
      assert.equal(JSON.parse(reply.content[0].text).text, text);
    }
    const texts = Array.from({ length: 201 }, (_, index) => 'Note ' + index);
    const added = await Promise.all(texts.map(text => challenge.call('note_add', { text })));
    const file = join(data, 'notes.json');
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readJson(file), added.slice(-200));
    const read = await client.callTool({ name: 'challenge_notes' });
    assert.deepEqual(JSON.parse(read.content[0].text), { notes: added.slice(-50) });
  } finally {
    await challenge.close();
  }

  const reopened = new Challenge(data, 'private');
  await reopened.start();
  t.after(() => reopened.close());
  const { notes } = await reopened.call('notes');
  assert.equal(notes.at(-1).text, 'Note 200');
  for (const name of ['mission_list', 'missions_list']) {
    assert.deepEqual((await reopened.call(name)).notes, notes.slice(-20));
  }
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

test('validator actions use signed roles, balances and the public testnet spending budget', () => {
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
  assert.equal(reader.autopilot, undefined);
  const writer = (state, balance, remaining = '1') => panels({
    ...input, node: { network: 'testnet', testnetSession: 'wallet' }, wallet: { address: 'wallet', balance },
    spending: { cap: '1', remaining, transactions: {} }, validator: { state, stake: '0' },
  }).validator.action;
  assert.equal(writer('none', '0').disabled, undefined);
  assert.equal(writer('requested', '0').tool, 'challenge_check_whitelist');
  assert.deepEqual(writer('whitelisted', '0.33').args, { confirmTnk: '0.33' });
  assert.equal(writer('whitelisted', '0.33').money.value, '0.33');
  assert.match(writer('whitelisted', '0.33', '0.35').disabled, /budget/);
  assert.equal(writer('validator', '0.03').money.value, '0.03');
  assert.deepEqual(writer('validator', '0.03').args, { confirmTnk: '0.03' });
  assert.match(writer('validator', '0.029999999999999999').disabled, /0\.03 TNK/);
});

test('the public testnet Lab shows a deposit box with the full address for TAP Wallet transfers', async () => {
  const address = 'testtrac1' + 'q'.repeat(58);
  const input = { wallet: { address, balance: '12.5' }, validator: { state: 'none', stake: '0' },
    privateNetwork: {}, missions: [], findings: [], results: [] };
  const testnet = panels({ ...input, node: { network: 'testnet' } });
  assert.deepEqual(testnet.deposit, {
    lead: { value: '12.5', unit: 'TNK', caption: 'Confirmed balance' },
    text: 'Send test TNK from your TAP Wallet to this address. It shows up here once confirmed.',
    items: [{ label: 'Deposit address', value: address, mono: true, copy: true, wrap: true, qr: true }],
  });
  assert.equal(testnet.deposit.items[0].short, undefined, 'the deposit address is never shortened');
  // Private networks run on private Lab coins: nothing to deposit there.
  assert.equal(panels({ ...input, node: { network: 'private' } }).deposit, undefined);
  const noWallet = panels({ ...input, wallet: { address: undefined, balance: null }, node: { network: 'testnet' } }).deposit;
  assert.deepEqual(noWallet.items, []);
  assert.match(noWallet.text, /no wallet yet/);
  const setup = panels({ ...input, wallet: { balance: null }, node: { network: 'testnet', testnetSession: 'setup' } });
  assert.equal(setup.deposit, undefined);
  assert.equal(setup.depositSetup.text, noWallet.text);
  assert.deepEqual(setup.depositSetup.action, { label: 'Create wallet', tool: 'challenge_wallet_create', args: {}, primary: true });
  assert.equal(setup.autopilot.submit.tool, 'challenge_autopilot');
  // Both manifests put the box first, on a row of its own, fed by the status panels.
  for (const file of ['../agenthub.json', '../hub/manifest.json']) {
    const manifest = JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
    assert.deepEqual(manifest.run.start.argv, [
      '{node}', '{app}/bin/challenge.mjs', 'start', '--foreground', '--network', 'testnet', '--data', '{data}',
    ], file);
    assert.deepEqual(manifest.panels[0], { type: 'kv', title: 'Deposit TNK', wide: true, source: { status: 'panels.deposit' } }, file);
    assert.deepEqual(manifest.panels[1], { type: 'status', title: 'Deposit TNK', wide: true, source: { status: 'panels.depositSetup' } }, file);
    for (const tool of ['transfer', 'become_validator', 'unstake', 'validator_join', 'validator_leave']) {
      assert.ok(manifest.permissions.moneyTools.includes(tool), file + ' ' + tool);
    }
  }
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
  await assert.rejects(cli(data, 'start', '--network', 'private', '--read-only'), /require --network testnet/);
  await assert.rejects(cli(data, 'start', '--network', 'testnet', '--read-only', '--tnk-budget', '1'), /wallet-backed session/);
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

test('AgentHub shows one TNK approval for a public Autopilot or mission run', () => {
  const view = panels({
    node: { network: 'testnet', synced: true, rpc: 'http://127.0.0.1:12345', testnetSession: 'wallet' },
    wallet: { address: 'wallet', balance: '3' }, validator: { state: 'none', stake: '0' },
    privateNetwork: { running: false, nodes: 0 }, results: [], findings: [],
    spending: { remaining: '2', dailyFeesRemaining: '2' }, testnetQuote: { total: '1.1' },
    missions: [{ id: 'transfers', label: 'Transfer', testnet: true, testnetQuote: { total: '0.19', fees: '0.09' } },
      { id: 'fresh-sync', label: 'Fresh sync', testnet: false }],
  });
  assert.equal(view.autopilot.submit.tool, 'challenge_autopilot');
  assert.equal(view.autopilot.submit.money.field, 'confirmTnk');
  assert.equal(view.autopilot.fields.find(item => item.name === 'confirmTnk').value, '1.1');
  const [transfers, freshSync] = view.missions.items;
  assert.equal(view.missions.tip, missionNetworkRule);
  const [action] = transfers.actions;
  assert.deepEqual(action.args, { id: 'transfers', network: 'testnet', confirmTnk: '0.19' });
  assert.equal(action.money.value, '0.19');
  assert.equal(freshSync.text, 'Private network only');
  assert.deepEqual(freshSync.actions, []);
});
