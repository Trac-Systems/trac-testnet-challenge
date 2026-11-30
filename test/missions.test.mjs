import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { callControl, serve } from '../src/control.mjs';
import { Challenge } from '../src/challenge.mjs';
import { BETA_BOOTSTRAP, readerConfig, waitFor } from '../src/rails.mjs';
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
      const restarted = await kit.restart(1);
      const afterRestart = await kit.rpc.get('/v1/tx/' + tx);
      await kit.network.down();
      return { tnk, write, peer, mainnet, testnet, network, disk, env,
        rpcStatus: result.status, afterRestart: afterRestart.status, sameAddress: restarted.address === address };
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
    const { phase } = await challenge.call('autopilot', { focus: 'endpoints', seconds: 30, tnk: '0.2' });
    assert.equal(phase, 'built-ins');
    const progress = await waitFor('the first explore round', () => {
      const value = challenge.missions.autopilotStatus();
      return value.next && value;
    });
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
    await waitFor('the fake issue to be recorded', async () => (await challenge.findings.list()).some(item => item.status === 'filed'));
    assert.equal(filed.length, 1);
    assert.match(filed[0].body, /<!-- msb-lab:[a-f0-9]{64} -->/);
    const privateReport = (await challenge.findings.list()).find(item => item.security);
    assert.equal(privateReport.status, 'private');
    assert.equal(privateReport.automatic, undefined);

    assert.deepEqual(await challenge.call('mission_stop'), { stopped: true });
    assert.equal(challenge.missions.autopilotStatus().reason, 'stopped');
    await challenge.call('mission_settings', { explore: false });
    await challenge.call('autopilot', { focus: 'endpoints', seconds: 20 });
    await challenge.missions.active?.done;
    assert.equal(challenge.missions.autopilotStatus().reason, 'complete');
    assert.equal(challenge.missions.autopilotStatus().rounds, 0);
    assert.equal(challenge.missions.autopilotStatus().next, undefined);
  } finally {
    await challenge.close();
  }
});
