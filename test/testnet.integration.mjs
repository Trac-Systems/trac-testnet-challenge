import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { callControl } from '../src/control.mjs';
import { tnk } from '../src/rails.mjs';
import { cli, cliPath, scratchDirectory } from './helpers.mjs';

async function get(rpc, path) {
  const response = await fetch(rpc + path, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200, path);
  return response.json();
}

test('opt-in public beta reader confirms growing signed state and serves loopback reads', {
  skip: process.env.NODE_TEST_CONTEXT || process.env.CHALLENGE_TESTNET !== '1',
  timeout: 570_000,
}, async t => {
  const data = await scratchDirectory(t);
  const deadline = performance.now() + 535_000;
  const client = new Client({ name: 'beta-reader-check', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cliPath, 'mcp', '--data', data], stderr: 'ignore' });
  try {
    const status = JSON.parse(await cli(data, 'start', '--network', 'testnet', '--read-only'));
    assert.equal(status.mode, 'testnet');
    assert.equal(status.testnetSession, 'reader');
    assert.equal(status.wallet.address, undefined);
    await client.connect(transport, { timeout: 5_000 });
    let node;
    let first;
    let maxPeers = 0;
    while (performance.now() < deadline) {
      const result = await client.callTool({ name: 'challenge_node_status', arguments: {} }, undefined, { timeout: 5_000 });
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      node = JSON.parse(result.content[0].text);
      maxPeers = Math.max(maxPeers, node.peers);
      first ??= node.reader.firstConfirmedLength;
      if (node.synced && node.peers > 0 && node.signed > first && node.epoch !== null && node.reader.balance) break;
      await delay(1_000, undefined, { signal: t.signal });
    }
    t.diagnostic(`Peers: ${node?.peers} (peak ${maxPeers}). Confirmed length: ${first ?? 0} → ${node?.signed}. Signed epoch: ${node?.epoch}.`);
    t.diagnostic(node?.reader?.publicEpoch.note ?? 'Public beta RPC comparison unavailable.');
    assert.ok(node?.peers > 0, 'The beta reader discovered no peers.');
    assert.ok(first > 0 && node.signed > first, 'Confirmed length did not grow after the first positive sample.');
    assert.ok(node.synced, 'The reader did not reach a synced sample.');
    assert.equal(node.reader.firstConfirmedLength, first);
    assert.equal(node.reader.confirmedLengthAdvanced, true);
    assert.match(node.epoch, /^\d+$/);
    assert.equal(node.reader.publicEpoch.status, 'skipped');
    assert.match(node.rpc, /^http:\/\/127\.0\.0\.1:/);
    assert.deepEqual(await get(node.rpc, '/v1/health'), { ok: true });
    const [length, epoch] = await Promise.all([
      get(node.rpc, '/v1/confirmed-length'), get(node.rpc, '/v1/current-epoch'),
    ]);
    assert.ok(length.confirmed_length >= node.signed);
    assert.match(epoch.current_epoch, /^\d+$/);
    assert.ok(BigInt(epoch.current_epoch) >= BigInt(node.epoch));
    assert.ok(BigInt(epoch.current_epoch) <= BigInt(node.epoch) + 1n);
    const balance = node.reader.balance;
    assert.match(balance?.address, /^testtrac1[a-z0-9]{58}$/);
    assert.match(balance.balance, /^\d+$/);
    assert.deepEqual(await get(node.rpc, '/v1/balance/' + encodeURIComponent(balance.address) + '?confirmed=true'), balance);
    t.diagnostic(`Signed beta admin balance lookup: ${balance.address}, ${tnk(BigInt(balance.balance))} TNK.`);
    const panels = (await callControl(data, 'status')).panels;
    assert.equal(panels.wallet.link.href, 'https://faucet.trac.network');
    assert.match(panels.validator.action.disabled, /read-only/);
    assert.ok(panels.node.items.find(item => item.label === 'Confirmed length').value >= node.signed);
    const detail = panels.nodeDetail.items;
    assert.equal(detail.find(item => item.label === 'Confirmed length advanced').value, 'Yes');
    assert.equal(detail.find(item => item.label === 'Public beta epoch comparison').value, node.reader.publicEpoch.note);
    assert.equal(detail.find(item => item.label === 'Beta admin address').value, balance.address);
  } finally {
    try { await transport.close(); }
    finally { await cli(data, 'stop'); }
  }
});
