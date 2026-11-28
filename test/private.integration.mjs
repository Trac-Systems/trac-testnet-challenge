import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callControl } from '../src/control.mjs';
import { waitFor } from '../src/rails.mjs';
import { cli, cliPath, scratchDirectory } from './helpers.mjs';

const fromMsb = createRequire(import.meta.resolve('trac-msb/package.json'));

test('four private nodes confirm transfers, HTLC settlement, RPC responses and epochs', { timeout: 270_000 }, async t => {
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

    const client = new Client({ name: 'lab-integration', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cliPath, 'mcp', '--data', data],
    }));
    let job;
    try {
      const result = await client.callTool({ name: 'lab_autopilot', arguments: { seconds: 150, tnk: '0.42' } });
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      job = JSON.parse(result.content[0].text);
    } finally {
      await client.close();
    }

    const results = await waitFor('all five private missions', async () => {
      const [status, suite] = await Promise.all([call('status'), call('missions_list')]);
      if (status.active) return false;
      return suite.results.filter(item => item.run === job.id);
    }, { timeout: 165_000 });
    assert.equal(results.length, 5);
    assert.deepEqual(results.filter(item => item.state !== 'pass').map(item => [item.mission, item.message]), []);
    const byId = Object.fromEntries(results.map(item => [item.mission, item.evidence]));
    assert.equal(byId.transfers.fee, '0.03');
    assert.equal(byId.transfers.burned, '0.015');
    assert.equal(byId['htlc-claim'].nodes, 4);
    assert.equal(byId['htlc-refund'].earlyStatus, 400);
    assert.equal(BigInt(byId.epochs.next), BigInt(byId.epochs.start) + 1n);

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
    for (const id of ['transactions', 'htlc', 'epochs', 'endpoints', 'network']) {
      assert.equal(status.panels.checks.items.find(item => item.id === id).state, 'pass');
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
