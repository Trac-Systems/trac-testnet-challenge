import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { callControl, serve } from '../src/control.mjs';
import { Challenge } from '../src/challenge.mjs';
import { BETA_BOOTSTRAP, readerConfig, waitFor } from '../src/rails.mjs';
import { writeJson } from '../src/storage.mjs';
import { cli, scratchDirectory } from './helpers.mjs';

const offlineIssues = {
  available: async () => false,
  find: async () => assert.fail('Unexpected issue search'),
  create: async () => assert.fail('Unexpected issue creation'),
};

function source(id, body, budget = {}, imports = '') {
  const meta = { id, area: 'transactions', label: 'Custom check', description: 'Check private Challenge behavior.',
    budget: { seconds: 15, tnk: '0', writes: 0, peers: 1, ...budget } };
  return imports + '\nexport const meta = ' + JSON.stringify(meta) + ';\nexport async function run(kit) {\n' + body + '\n}';
}

async function run(challenge, id) {
  await challenge.call('mission_run', { id });
  await challenge.missions.active?.done;
  return (await challenge.call('mission_show', { id })).results[0];
}

function quiet(t) {
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, level, () => {});
}

test('CLI saves validated modules, runs them in a child, and keeps the source of past results', async t => {
  const data = await scratchDirectory(t);
  const daemon = await serve(data, 'private', { issueClient: offlineIssues, installSignals: false });
  try {
    const id = 'child-check';
    const saved = source(id, `
      await kit.log('checked');
      const reachable = await fetch('http://127.0.0.1:${daemon.port}/call', { signal: AbortSignal.timeout(500) })
        .then(() => true, () => false);
      return { pid: process.pid, cwd: process.cwd(), reachable };
    `);
    const hash = createHash('sha256').update(saved).digest('hex');
    const file = join(data, 'plugin.mjs');
    await writeFile(file, saved);
    await assert.rejects(callControl(data, 'mission_write', { id: 'other', source: saved }), /Export meta/);
    await assert.rejects(callControl(data, 'mission_write', { id: '../outside', source: saved }), /mission ID/);
    await assert.rejects(callControl(data, 'mission_write', { id: 'transfers', source: saved }), /built-in/);
    await assert.rejects(callControl(data, 'mission_write', { id, source: 'export const meta = {};' }), /async run/);
    await assert.rejects(callControl(data, 'mission_write', { id, source: source(id, '', { peers: 9 }) }), /funded peers/);
    const written = JSON.parse(await cli(data, 'mission', 'write', id, file));
    assert.equal(written.plugin.sha256, hash);
    assert.equal(await readFile(join(data, 'missions', 'custom', id + '.mjs'), 'utf8'), saved);
    const listed = JSON.parse(await cli(data, 'mission', 'list'));
    assert.ok(listed.missions.some(item => item.id === 'transfers'));
    assert.ok(listed.missions.some(item => item.id === id && item.custom));
    await cli(data, 'mission', 'run', id);
    await waitFor('a child result', async () => (await callControl(data, 'mission_show', { id })).results.length);
    await callControl(data, 'mission_write', { id, source: source(id, 'return { edited: true };') });
    const value = JSON.parse(await cli(data, 'mission', 'show', id));
    assert.notEqual(value.plugin.sha256, hash);
    const [result] = value.results;
    assert.equal(result.state, 'pass', result.message);
    assert.notEqual(result.evidence.pid, process.pid);
    // Mission code is not caged (owner rule): it can open connections like any Node program.
    assert.equal(typeof result.evidence.reachable, 'boolean');
    assert.ok(result.evidence.cwd.startsWith(data + '/.mission-') || result.evidence.cwd === '/mission');
    assert.deepEqual(result.plugin, { sha256: hash, source: saved });
    assert.deepEqual(result.logs, ['checked']);
    assert.equal((await readdir(data)).some(name => name.startsWith('.mission-')), false);

    const reopened = new Challenge(data, 'private', { issueClient: offlineIssues });
    await reopened.start();
    assert.equal((await reopened.call('mission_show', { id })).results[0].plugin.sha256, hash);
    await reopened.close();
    await cli(data, 'mission', 'delete', id);
    const deleted = await callControl(data, 'mission_show', { id });
    assert.equal(deleted.mission, null);
    assert.deepEqual(deleted.results[0].plugin, result.plugin);
  } finally {
    await daemon.close();
  }
});

test('plugin time and memory limits stop the child and clean up its work directory', async t => {
  const data = await scratchDirectory(t);
  const challenge = new Challenge(data, 'private', { issueClient: offlineIssues });
  await challenge.start();
  try {
    const loop = 'while (true) {}';
    await challenge.call('mission_write', { id: 'loop', source: source('loop', loop, { seconds: 1 }) });
    const start = performance.now();
    const timed = await run(challenge, 'loop');
    assert.equal(timed.state, 'blocked');
    assert.match(timed.message, /time budget/);
    assert.ok(performance.now() - start < 5000);

    const allocate = 'const blocks = []; while (true) blocks.push(Array(524288).fill(2));';
    await challenge.call('mission_write', { id: 'memory', source: source('memory', allocate) });
    const memory = await run(challenge, 'memory');
    assert.equal(memory.state, 'fail', memory.message);
    assert.match(memory.message, /memory limit/);
    assert.equal((await readdir(data)).some(name => name.startsWith('.mission-')), false);
  } finally {
    await challenge.close();
  }
});

test('custom runs enforce TNK, write and peer limits and refuse public destinations', async t => {
  quiet(t);
  const data = await scratchDirectory(t);
  const challenge = new Challenge(data, 'testnet', { issueClient: offlineIssues });
  await challenge.start();
  try {
    assert.equal((await challenge.status()).testnetSession, 'setup');
    const id = 'check-rails';
    const program = source(id, `
      const rejected = async action => {
        try { await action(); return null; }
        catch (error) { return error.message; }
      };
      await kit.network.up();
      const { address } = await kit.node(1);
      const to = (await kit.node(2)).address;
      const tnk = await rejected(() => kit.transfer({ from: 1, to, amount: '0.1' }));
      const peer = await rejected(() => kit.node(3));
      const mainnet = await rejected(() => kit.rpc.get('https://example.invalid/v1/health'));
      const testnet = await rejected(() => kit.rpc.get('/v1/broadcast-transaction'));
      const env = Object.keys(process.env);
      const network = await rejected(() => new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => server.close(resolve));
      }));
      const disk = await rejected(() => readFile(${JSON.stringify(join(data, 'sentinel'))}, 'utf8'));
      const token = await kit.prepareTransfer({ from: 1, to: address, amount: '0.1' });
      const { tx } = await kit.sendPrepared(token);
      const write = await rejected(() => kit.transfer({ from: 1, to: address, amount: '0.1' }));
      const result = await kit.rpc.get('/v1/tx/' + tx);
      const range = await kit.rpc.get('/v1/tx-hashes/0/1000');
      const restarted = await kit.restart(1);
      const afterRestart = await kit.rpc.get('/v1/tx/' + tx);
      await kit.network.down();
      return { tnk, write, peer, mainnet, testnet, network, disk, env,
        rpcStatus: result.status, afterRestart: afterRestart.status, sameAddress: restarted.address === address,
        rangeStatus: range.status, rangeHashes: Array.isArray(range.body?.hashes) && range.body.hashes.length > 0 };
    `, { tnk: '0.10', writes: 1, peers: 2, seconds: 45 },
    "import {createServer} from 'node:net'; import {readFile} from 'node:fs/promises';");
    await writeFile(join(data, 'sentinel'), 'outside the child work directory');
    await challenge.call('mission_write', { id, source: program });
    await challenge.call('mission_settings', { pluginTnkCap: '0.09' });
    await assert.rejects(challenge.call('mission_run', { id, tnk: '1' }), /per-run TNK cap/);
    await challenge.call('mission_settings', { pluginTnkCap: '0.10' });
    const result = await run(challenge, id);
    assert.equal(result.state, 'pass', result.message);
    assert.equal(result.cost, '0.03');
    assert.equal(result.writes, 1);
    for (const key of ['tnk', 'write']) assert.match(result.evidence[key], /transaction budget/);
    for (const key of ['mainnet', 'testnet']) assert.match(result.evidence[key], /private RPC read route/);
    assert.match(result.evidence.peer, /existing private peer/);
    // Limits sit outside the code: the mission can use sockets and files; budgets apply to kit actions.
    assert.equal(result.evidence.network, null);
    assert.equal(result.evidence.disk, null);
    for (const name of ['HOME', 'PATH', 'TMPDIR']) assert.ok(result.evidence.env.includes(name), name);
    assert.equal(result.evidence.rpcStatus, 200);
    assert.equal(result.evidence.afterRestart, 200);
    assert.equal(result.evidence.sameAddress, true);
    assert.equal(result.evidence.rangeStatus, 200);
    assert.equal(result.evidence.rangeHashes, true);

    // A kit refusal the mission does not handle is the mission's own error, not a failed network check.
    await challenge.call('mission_write', { id: 'unhandled-refusal', source: source('unhandled-refusal', `
      await kit.network.up();
      await kit.rpc.get('/v1/broadcast-transaction');
    `, { seconds: 30, peers: 1 }) });
    const refused = await run(challenge, 'unhandled-refusal');
    assert.equal(refused.state, 'blocked', refused.message);
    assert.match(refused.message, /^Mission error, not a network result: Choose a supported private RPC read route/);
    assert.equal((await readdir(data)).some(name => name.startsWith('private-')), false);

    const reader = new Challenge(data, 'testnet', { issueClient: offlineIssues, readOnly: true });
    await assert.rejects(reader.call('mission_run', { id }), /read-only testnet session/);
    assert.throws(() => challenge.missions.start({ primary: { config: readerConfig('/unused') } }, { id }), /running private/);
    const mainnet = { primary: { config: { networkId: 0, bootstrap: Buffer.from(BETA_BOOTSTRAP, 'hex') } } };
    assert.throws(() => challenge.missions.start(mainnet, { id }), /running private/);
  } finally {
    await challenge.close();
  }
});

test('the kit budgets HTLC settlement at zero TNK and reads signed subnet registration', async t => {
  quiet(t);
  const data = await scratchDirectory(t);
  const challenge = new Challenge(data, 'private', { issueClient: offlineIssues });
  await challenge.start();
  try {
    const id = 'check-escrow';
    await challenge.call('mission_write', { id, source: source(id, `
      await kit.network.up();
      const { address } = await kit.node(2);
      const { epoch } = await kit.epochs();
      const preimage = 'ab'.repeat(32);
      const hashLock = createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
      const { tx } = await kit.htlcLock({ from: 1, amount: '0.02', claimAddress: address, hashLock,
        refundEpoch: (BigInt(epoch) + 4n).toString(), metadata: 'f0', cosigners: [2] });
      await kit.htlcClaim({ from: 2, lockId: tx, preimage });
      const { status, metadata } = await kit.getHtlc(tx, 2);
      const { bootstrap } = await kit.deploySubnet();
      return { status, metadata, registered: Boolean(await kit.subnet(bootstrap, 2)) };
    `, { seconds: 45, tnk: '0.08', writes: 3, peers: 2 }, "import { createHash } from 'node:crypto';") });
    const result = await run(challenge, id);
    assert.equal(result.state, 'pass', result.message);
    assert.equal(result.cost, '0.08');
    assert.equal(result.writes, 3);
    assert.deepEqual(result.evidence, { status: 'CLAIMED', metadata: 'f0', registered: true });
  } finally {
    await challenge.close();
  }
});

test('autopilot runs built-ins first, then accepts functional checks and reports with the remaining budget', async t => {
  quiet(t);
  const data = await scratchDirectory(t);
  const filed = [];
  const issueClient = {
    available: async () => true,
    find: async () => undefined,
    create: async (title, body) => {
      filed.push({ title, body });
      return 'https://github.com/Trac-Systems/main_settlement_bus/issues/1';
    },
  };
  const relay = { finding: async () => { throw new Error('Relay unavailable in this test.'); } };
  const challenge = new Challenge(data, 'private', { issueClient, relay });
  await challenge.start();
  try {
    const progress = await challenge.call('autopilot', { focus: 'endpoints', seconds: 30, tnk: '0.2', waitSeconds: 30 });
    assert.equal(challenge.missions.results[0].mission, 'endpoints');
    assert.equal(progress.phase, 'explore');
    assert.equal(progress.coverage.endpoints, 1);
    assert.equal(progress.rounds, 0);
    assert.equal(progress.remainingTnk, '0.2');
    assert.match(progress.next.instruction, /challenge_findings.*challenge_mission_write.*challenge_mission_run/);
    assert.notEqual(progress.next.suggestedAreas[0], 'endpoints');
    const status = await challenge.call('status');
    assert.equal(status.panels.missionProgress.items.find(item => item.label === 'Phase').value, 'Explore');
    assert.equal(status.autopilot.id, progress.id);

    const id = 'explore-check';
    const created = await challenge.call('mission_write', { id, source: source(id, `
      await kit.report({ title: 'Fixture confirmation discrepancy',
        steps: 'Run explore-check on a fresh private fixture.', evidence: 'Synthetic test evidence.' });
      await kit.report({ title: 'Sensitive fixture issue',
        steps: 'Run explore-check on a fresh private fixture.', evidence: 'Synthetic private test evidence.', security: true });
      return { ok: false, message: 'Synthetic functional discrepancy.' };
    `) });
    assert.equal(created.autopilot.id, progress.id);
    assert.equal((await challenge.call('mission_run', { id })).mission, id);
    await waitFor('the next explore round', () => {
      const next = challenge.missions.autopilotStatus();
      return next.rounds === 1 && Boolean(next.next);
    });
    const { results, autopilot } = await challenge.call('mission_list');
    assert.equal(results[0].run, progress.id);
    assert.equal(results[0].reports.length, 2);
    assert.equal(autopilot.coverage.transactions, 1);
    // One run only saves a draft; a second run that reports the same finding files it.
    const draft = (await challenge.findings.list()).find(item => !item.security);
    assert.equal(draft.status, 'draft');
    assert.equal(draft.automatic, undefined);
    assert.equal(filed.length, 0);
    await challenge.call('mission_run', { id });
    await waitFor('the second explore round', () => challenge.missions.autopilotStatus().rounds === 2);
    await waitFor('the fake issue to be recorded', async () => (await challenge.findings.list()).some(item => item.status === 'filed'));
    assert.equal(filed.length, 1);
    assert.match(filed[0].body, /<!-- msb-lab:[a-f0-9]{64} -->/);
    const privateReport = (await challenge.findings.list()).find(item => item.security);
    assert.equal(privateReport.status, 'private');
    assert.equal(privateReport.automatic, undefined);

    assert.deepEqual(await challenge.call('mission_stop'), { stopped: true });
    assert.equal(challenge.missions.autopilotStatus().reason, 'stopped');
    await challenge.call('mission_settings', { explore: false });
    const finished = await challenge.call('autopilot', { focus: 'endpoints', seconds: 20, waitSeconds: 20 });
    assert.equal(finished.phase, 'finished');
    assert.equal(finished.reason, 'complete');
    assert.equal(finished.rounds, 0);
    assert.equal(finished.next, undefined);
  } finally {
    await challenge.close();
  }
});

test('Explore can skip built-ins and run for up to an hour within the custom mission TNK cap', async t => {
  const challenge = new Challenge(await scratchDirectory(t), 'private', { issueClient: offlineIssues });
  t.after(() => challenge.close());
  await challenge.start();
  await challenge.call('mission_settings', { pluginTnkCap: '0.12', explore: false });
  await assert.rejects(challenge.call('autopilot', { skipBuiltIns: 'true' }), /true or false/);
  for (const options of [{ minutes: 61 }, { seconds: 3601 }, { minutes: 1, seconds: 60 }]) {
    await assert.rejects(challenge.call('autopilot', { skipBuiltIns: true, ...options }), /3600|minutes or seconds/);
  }
  const progress = await challenge.call('autopilot', { skipBuiltIns: true, waitSeconds: 300 });
  assert.equal(progress.phase, 'explore');
  assert.ok(progress.next.instruction);
  assert.equal(progress.remainingTnk, '0.12');
  assert.equal(progress.next.pluginTnkCap, '0.12');
  assert.equal(challenge.missions.status().seconds, 1800);
  assert.equal((await challenge.call('network_status')).running, false);
  assert.deepEqual((await challenge.call('mission_list')).results, []);
  await challenge.call('mission_stop');

  for (const options of [{ minutes: 60, tnk: '0.5' }, { seconds: 3600, tnk: '0.1' }]) {
    const status = await challenge.call('autopilot', { skipBuiltIns: true, ...options });
    assert.equal(status.seconds, 3600);
    assert.equal(status.cap, options.minutes ? '0.12' : '0.1');
    const id = 'short-check';
    await challenge.call('mission_write', { id, source: source(id, 'return { ok: true };') });
    await assert.rejects(challenge.call('mission_run', { id, seconds: 16 }), /between 1 and 15/);
    await challenge.call('mission_stop');
    await assert.rejects(challenge.call('mission_run', { id, minutes: 60 }), /between 1 and 15/);
  }
});

test('Explore ranks areas using saved built-in and custom mission results', async t => {
  const data = await scratchDirectory(t);
  const id = 'archived-check';
  const archived = source(id, 'throw new Error("Do not load past mission code.");').replace('"transactions"', '"epochs"');
  await writeJson(join(data, 'missions.json'), [
    { mission: 'transfers', state: 'pass' },
    { mission: id, state: 'fail', plugin: { source: archived } },
    { mission: 'endpoints', state: 'blocked' },
    { mission: 'unknown', state: 'pass' },
  ]);
  const challenge = new Challenge(data, 'private', { issueClient: offlineIssues });
  t.after(() => challenge.close());
  await challenge.start();
  const progress = await challenge.call('autopilot', { skipBuiltIns: true, waitSeconds: 1 });
  assert.deepEqual(progress.coverage, { transactions: 1, htlc: 0, epochs: 1, endpoints: 0, subnets: 0, network: 0, performance: 0 });
  assert.deepEqual(progress.next.suggestedAreas, ['htlc', 'endpoints', 'subnets', 'network', 'performance', 'transactions', 'epochs']);
});

test('mission waits return a fresh result and allow other control calls during a timeout', async t => {
  const data = await scratchDirectory(t);
  const daemon = await serve(data, 'private', { issueClient: offlineIssues, installSignals: false });
  t.after(() => daemon.close());
  const call = (name, args) => callControl(data, name, args);
  const id = 'wait-check';
  await call('mission_write', { id, source: source(id, 'return { ok: true };') });
  for (const waitSeconds of [0, 301, 1.5, '1', null]) {
    await assert.rejects(call('mission_run', { id, waitSeconds }), /wait between 1 and 300/);
    await assert.rejects(call('autopilot', { skipBuiltIns: true, waitSeconds }), /wait between 1 and 300/);
  }

  const standalone = await call('mission_run', { id, waitSeconds: 5 });
  assert.equal(standalone.result.mission, id);
  assert.equal(standalone.result.run, standalone.status.id);
  assert.equal(standalone.result.state, 'pass');
  const progress = await call('autopilot', { skipBuiltIns: true, waitSeconds: 5 });
  const queued = await call('mission_run', { id, waitSeconds: 5 });
  assert.equal(queued.status.id, progress.id);
  assert.equal(queued.result.run, progress.id);
  assert.equal(queued.result.state, 'pass');
  // Repeat runs in the same session must each wait for their own new result, never return an earlier one.
  const second = await call('mission_run', { id, waitSeconds: 5 });
  const third = await call('mission_run', { id, waitSeconds: 5 });
  assert.equal(third.result.run, progress.id);
  assert.notDeepEqual(second.result, queued.result);
  assert.notDeepEqual(third.result, second.result);
  assert.notDeepEqual(third.result, queued.result);

  await call('mission_write', { id, source: source(id, 'await new Promise(resolve => setTimeout(resolve, 10_000));') });
  const waiting = call('mission_run', { id, waitSeconds: 1 });
  await waitFor('the mission to start', async () => (await call('status')).active?.mission === id);
  const timedOut = await waiting;
  assert.equal(timedOut.result, null);
  assert.equal(timedOut.status.id, progress.id);
  assert.equal(timedOut.status.mission, id);
  assert.deepEqual(await call('mission_stop'), { stopped: true });
  assert.equal((await call('mission_show', { id })).results[0].state, 'blocked');

  const waitingForStop = call('mission_run', { id, waitSeconds: 5 });
  await waitFor('the next mission to start', async () => (await call('status')).active?.mission === id);
  assert.deepEqual(await call('mission_stop'), { stopped: true });
  const stopped = await waitingForStop;
  assert.equal(stopped.result.run, stopped.status.id);
  assert.equal(stopped.result.state, 'blocked');
});
