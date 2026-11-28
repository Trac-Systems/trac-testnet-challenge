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
const fixed = process.env.LAB_PRIVATE_PROOF_EXPECTATION === 'pass';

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

    const client = new Client({ name: 'lab-integration', version: '1.0.0' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cliPath, 'mcp', '--data', data],
    }));
    let job;
    try {
      const result = await client.callTool({ name: 'lab_autopilot', arguments: { minutes: 5, focus: 'All' } });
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
    assert.deepEqual(failures, fixed ? [] : [['validator-publication', 'Proof of publication verification failed']]);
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
    assert.equal(findings.length, fixed ? 0 : 1);
    if (!fixed) {
      const { findingFingerprint } = byId['validator-publication'];
      const finding = await call('finding_show', { fingerprint: findingFingerprint });
      assert.equal(finding.status, 'draft');
      assert.equal(finding.repro.mission, 'validator-publication');
      assert.match(finding.repro.steps, /mission run validator-publication/);
      assert.equal(JSON.parse(finding.evidence).publicationRejected, true);
      t.diagnostic('Reproducible beta.4 finding: ' + findingFingerprint);
    }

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
      const missed = !fixed && id === 'network';
      assert.equal(cell.state, missed ? 'fail' : 'pass', id);
      assert.equal(cell.total, total, id);
      assert.equal(cell.passed, missed ? total - 1 : total, id);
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
