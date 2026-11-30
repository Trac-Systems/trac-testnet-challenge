import { isDeepStrictEqual } from 'node:util';
import { bufferToBigInt, licenseBufferToBigInt } from 'trac-msb/src/utils/amountSerialization.js';

const hashPattern = /^[a-f0-9]{64}$/;
const decimal = value => typeof value === 'string' && /^\d+$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const json = value => JSON.parse(JSON.stringify(value));

function matches(expected, schema = () => true) {
  return body => schema(body) && isDeepStrictEqual(body, expected);
}

export async function checkEndpoints(node, rpc, {
  address, tx, lockId, signal, fetcher = fetch,
} = {}) {
  const state = node.state;
  const rows = [];
  const origin = new URL(rpc.url);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1') throw new Error('Endpoint checks require the Challenge loopback RPC.');

  async function check(path, validate, { payload, status = 200, retry = false } = {}) {
    const method = payload === undefined ? 'GET' : 'POST';
    const name = method + ' /v1' + path.split('?')[0];
    const attempts = retry ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(5_000);
      let observedStatus = null;
      try {
        const response = await fetcher(new URL('/v1' + path, origin), {
          method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          ...(payload === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }),
        });
        observedStatus = response.status;
        const body = await response.json();
        if (observedStatus === status && response.headers.get('content-type')?.includes('application/json') && await validate(body)) {
          rows.push({ endpoint: name, status, state: 'pass' });
          return;
        }
      } catch {
        signal?.throwIfAborted();
      }
      if (attempt + 1 === attempts) rows.push({ endpoint: name, status: observedStatus, state: 'fail' });
    }
  }

  await check('/health', matches({ ok: true }));
  await check('/replication', body => {
    const actual = node.replicationStatus();
    return count(body.connections) && typeof body.hypercoreStallfix?.patched === 'boolean' &&
      body.hypercoreStallfix.patched === actual.hypercoreStallfix.patched &&
      body.hypercoreStallfix.marker === actual.hypercoreStallfix.marker &&
      typeof body.stall?.enabled === 'boolean' && count(body.stall.reconnects) &&
      ['ok', 'behind', 'stalled'].includes(body.stall.state);
  });
  if (address) {
    const balance = await node.getBalance(address);
    await check('/balance/' + address + '?confirmed=true', matches({ address, balance: balance?.balance ?? '0' }, body => decimal(body.balance)));
    const entry = await state.getNodeEntry(address);
    const license = entry ? licenseBufferToBigInt(entry.license) : 0n;
    const account = {
      address, writingKey: entry?.wk.toString('hex') ?? '0'.repeat(64),
      isWhitelisted: entry?.isWhitelisted ?? false, isValidator: entry?.isWriter ?? false,
      isIndexer: entry?.isIndexer ?? false, license: license === 0n ? null : license.toString(),
      balance: balance?.balance ?? '0', stakedBalance: entry ? bufferToBigInt(entry.stakedBalance).toString() : '0',
    };
    await check('/account/' + address, matches(account, body =>
      hashPattern.test(body.writingKey) && decimal(body.balance) && decimal(body.stakedBalance)));
  }
  await check('/txv', async body => hashPattern.test(body.txv) && body.txv === await node.getTxv(), { retry: true });
  await check('/fee', matches({ fee: node.handleGetFee().toString() }, body => decimal(body.fee)));
  await check('/confirmed-length', body => count(body.confirmed_length) &&
    body.confirmed_length === node.getConfirmedLength(), { retry: true });
  await check('/unconfirmed-length', body => count(body.unconfirmed_length) &&
    body.unconfirmed_length === node.getUnconfirmedLength(), { retry: true });

  const end = node.getConfirmedLength();
  const start = Math.max(0, end - 10);
  await check('/tx-hashes/' + start + '/' + end, matches(await node.getTxHashes(start, end), body => Array.isArray(body.hashes) && body.hashes.every(item => hashPattern.test(item.hash) && count(item.confirmed_length))));
  await check('/current-epoch', async body =>
    (body.current_epoch === null || decimal(body.current_epoch)) &&
    body.current_epoch === await node.getCurrentEpoch(), { retry: true });
  await check('/consensus-config', matches(await node.getConsensusConfig(), body =>
    body === null || (count(body.schemaVersion) && typeof body.configData === 'object' && body.configData !== null)));

  const missingHash = '0'.repeat(64);
  const hash = tx ?? missingHash;
  const details = await node.getTxDetails(hash);
  const extended = await node.getExtendedTxDetails(hash, true);
  const errorBody = body => typeof body?.error === 'string';
  await check('/tx/' + hash, details ? matches({ txDetails: json(details) }) : errorBody, { status: details ? 200 : 404 });
  await check('/tx/details/' + hash, extended ? matches(json(extended)) : errorBody, { status: extended ? 200 : 404 });
  await check('/tx-payloads-bulk', matches(json(await node.fetchBulkTxPayloads([hash]))), { payload: { hashes: [hash] } });

  const id = lockId ?? missingHash;
  const escrow = await node.getHtlc(id);
  await check('/htlc/' + id, escrow ? matches({ htlc: escrow }, body =>
    body.htlc.lockId === id && ['PENDING', 'CLAIMED', 'REFUNDED'].includes(body.htlc.status) &&
    hashPattern.test(body.htlc.hashLock) && decimal(body.htlc.amount) && decimal(body.htlc.refundEpoch)) : errorBody,
  { status: escrow ? 200 : 404 });

  return { ok: rows.every(row => row.state === 'pass'), rows };
}
