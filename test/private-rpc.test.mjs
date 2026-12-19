import assert from 'node:assert/strict';
import test from 'node:test';
import { PrivateNetwork } from '../src/private-network.mjs';
import { HOST, privateConfig } from '../src/rails.mjs';
import { scratchDirectory } from './helpers.mjs';

const privateIdentity = {
  bootstrap: Buffer.alloc(32, 8), channel: 'f'.repeat(32), dhtBootstrap: [HOST + ':40000'],
};

async function networkForRpc(t) {
  const data = await scratchDirectory(t);
  const network = new PrivateNetwork(data, undefined, { peers: 1, rpc: false });
  network.nodes = [null, { config: privateConfig(data, privateIdentity, 6_000) }];
  network.rpc = { url: 'http://127.0.0.1:40000' };
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  return network;
}

test('submitRpc keeps the status and raw error for a non-JSON error page', async t => {
  const network = await networkForRpc(t);
  globalThis.fetch = async () => new Response('<!doctype html><h1>502 Bad Gateway</h1>', {
    status: 502, headers: { 'content-type': 'text/html' },
  });
  const response = await network.submitRpc('/v1/health', {});
  assert.equal(response.status, 502);
  assert.match(response.body?.error ?? '', /502 Bad Gateway/);
});

test('submitRpc returns a null body for an empty response', async t => {
  const network = await networkForRpc(t);
  globalThis.fetch = async () => new Response(null, { status: 204 });
  const response = await network.submitRpc('/v1/health', {});
  assert.equal(response.status, 204);
  assert.equal(response.body, null);
});

test('submitRpc parses a JSON error body', async t => {
  const network = await networkForRpc(t);
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'nope' }), {
    status: 400, headers: { 'content-type': 'application/json' },
  });
  const response = await network.submitRpc('/v1/health', {});
  assert.deepEqual(response, { status: 400, body: { error: 'nope' } });
});
