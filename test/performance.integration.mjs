import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callControl } from '../src/control.mjs';
import { cli, cliPath, scratchDirectory } from './helpers.mjs';

const long = process.argv.includes('--long');

test('private performance checks publish measured evidence and clean up their networks', {
  timeout: long ? 1_330_000 : 310_000,
}, async t => {
  const data = await scratchDirectory(t);
  const execute = (...args) => cli(data, ...args).then(JSON.parse);
  try {
    assert.equal((await execute('start')).mode, 'private');
    const job = await execute('performance', 'run', ...(long ? ['--long'] : []));
    assert.equal(job.profile, long ? 'long' : 'short');
    const deadline = performance.now() + job.seconds * 1000 + 10_000;
    let report;
    do {
      report = await callControl(data, 'performance_results', { run: job.id });
      if (!report.active) break;
      await delay(1_000);
    } while (performance.now() < deadline);
    assert.equal(report.active, null);

    const client = new Client({ name: 'challenge-performance-integration', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--data', data] }));
    try {
      const reply = await client.callTool({ name: 'challenge_performance_results', arguments: { run: job.id } });
      assert.equal(Boolean(reply.isError), false, reply.content[0].text);
      assert.deepEqual(JSON.parse(reply.content[0].text), report);
    } finally {
      await client.close();
    }

    const { results, capacity } = report;
    const passed = results.filter(result => result.state === 'pass').length;
    t.diagnostic(`${job.profile} profile ${passed}/${results.length} checks passed.`);
    for (const result of results) t.diagnostic(`${result.mission} ${result.state}, ${result.elapsedMs} ms wall, ${result.cpuMs} ms CPU${result.message ? ', ' + result.message : ''}.`);
    assert.equal(results.length, 5);
    for (const result of results) {
      assert.equal(result.profile, job.profile);
      assert.ok(Number.isFinite(result.cpuMs));
      assert.ok(result.evidence, result.mission + ' ' + result.message);
    }
    const byId = Object.fromEntries(results.map(result => [result.mission, result.evidence]));
    const ramp = byId['performance-load'];
    assert.deepEqual(ramp.transfers.steps.map(step => step.rate), [5, 10, 20, 40, 80]);
    assert.deepEqual(ramp.htlc.steps.map(step => step.rate), [1, 2, 4]);
    for (const step of [...ramp.transfers.steps, ...ramp.htlc.steps]) {
      assert.equal(step.durationMs, long ? 30_000 : 5_000);
      assert.equal(step.offered, step.rate * step.durationMs / 1000);
      assert.ok(step.submitted <= step.offered && step.confirmed <= step.submitted);
      assert.ok(step.p50Ms <= step.p95Ms);
    }
    assert.equal(capacity.transfersPerSecond, ramp.transfers.steps.find(step => step.crossed)?.rate ?? null);
    assert.equal(capacity.htlcPairsPerSecond, ramp.htlc.steps.find(step => step.crossed)?.rate ?? null);

    const reconnect = byId['performance-catch-up'];
    assert.ok(reconnect.offlineMs >= (long ? 59_990 : 5_990));
    assert.equal(reconnect.matches, true);
    assert.ok(reconnect.transactionsChecked > 0);
    assert.deepEqual(reconnect.missing, []);

    const churn = byId['performance-indexers'];
    assert.deepEqual([churn.initial, churn.joined, churn.left], [1, 2, 1]);
    assert.ok(churn.epochs.every((epoch, i) => i === 0 || BigInt(epoch) > BigInt(churn.epochs[i - 1])));

    const validation = byId['performance-validation'];
    const expected = { 'wrong-fee': 12, expired: 17, 'already-used-hash': 18, 'bad-signature': 16 };
    assert.deepEqual(new Set(validation.refusals.map(row => row.case)), new Set(Object.keys(expected)));
    for (const row of validation.refusals) {
      assert.deepEqual([row.expected, row.actual, row.unchanged], [expected[row.case], expected[row.case], true], row.case);
    }

    const soak = byId['performance-soak'];
    assert.equal(soak.stats.durationMs, long ? 600_000 : 15_000);
    assert.equal(soak.nodes.length, 4);
    for (const node of soak.nodes) {
      assert.equal(node.samples.length, long ? 21 : 6);
      assert.ok(node.samples.every(sample => sample.rssBytes >= sample.heapBytes && sample.heapBytes > 0 &&
        sample.listeners > 0 && sample.connections >= 0));
    }
    const status = await execute('status', '--json');
    const cell = status.panels.checks.items.find(item => item.id === 'performance');
    assert.equal(cell.passed, passed);
    assert.equal(cell.total, results.length);
    assert.deepEqual(cell.capacity, capacity);
    assert.equal(status.privateNetwork.running, false);
    assert.equal((await readdir(data)).some(file => file.startsWith('private-')), false);
    assert.deepEqual((await execute('findings', 'list')).items, []);
  } finally {
    await execute('stop');
  }
});
