import { setTimeout as delay } from 'node:timers/promises';
import { encodeApplyOperation } from 'trac-msb/src/codecs/apply/applyOperationCodec.js';
import { networkMessageFactory } from 'trac-msb/src/messages/network/v1/networkMessageFactory.js';
import { NETWORK_CAPABILITIES, NetworkResultCode } from 'trac-msb/src/utils/constants.js';
import { generateUUID } from 'trac-msb/src/utils/helpers.js';
import { normalizeMessageByOperationType } from 'trac-msb/src/utils/normalizers.js';
import { assertPrivate, waitFor } from './rails.mjs';

export const transferAmount = '0.001';
export const confirmationTimeoutMs = 8_000;
const maxPending = 128;
const maxSchedulingDelayMs = 250;
const rounded = value => Math.round(value * 100) / 100;

export function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

function countOutcomes(rows) {
  const errors = {};
  let confirmed = 0;
  for (const row of rows) {
    if (row.confirmedAt !== undefined) confirmed++;
    if (row.error) errors[row.error] = (errors[row.error] ?? 0) + 1;
  }
  return { confirmed, errors };
}

export function loadStats({ rows, rate, durationMs, elapsedMs }) {
  const { confirmed, errors } = countOutcomes(rows);
  const latencies = rows.filter(row => row.confirmedAt !== undefined)
    .map(row => row.confirmedAt - row.offeredAt);
  const failed = rows.filter(row => row.error).length;
  const confirmedInWindow = rows.filter(row => row.confirmedAt < rows[0].offeredAt + durationMs).length;
  const p50 = percentile(latencies, 0.5);
  const p95 = percentile(latencies, 0.95);
  return {
    rate, durationMs, elapsedMs: Math.round(elapsedMs), offered: rows.length,
    submitted: rows.filter(row => row.submitted).length,
    confirmed, confirmedInWindow, failed, errors,
    confirmationsPerSecond: rounded(confirmedInWindow * 1000 / durationMs),
    confirmationsPerSecondWithDrain: rounded(confirmed * 1000 / elapsedMs),
    p50Ms: p50 === null ? null : Math.ceil(p50), p95Ms: p95 === null ? null : Math.ceil(p95),
    errorPercent: rounded(failed * 100 / rows.length),
  };
}

export function crossesLimit(step, limits) {
  return step.p95Ms === null || step.p95Ms > limits.p95Ms || 100 * step.failed > limits.errorPercent * step.offered;
}

export async function runLoad({ rate, durationMs, signal, work, maxInFlight = maxPending }) {
  const rows = [];
  const pending = new Set();
  const start = performance.now();
  const interval = 1000 / rate;
  try {
    for (let slot = 0; slot * interval < durationMs; slot++) {
      const offeredAt = start + slot * interval;
      const remaining = offeredAt - performance.now();
      if (remaining > 0) await delay(remaining, undefined, { signal });
      signal.throwIfAborted();
      const row = { offeredAt };
      rows.push(row);
      if (performance.now() - offeredAt > maxSchedulingDelayMs) {
        row.error = 'Load generator missed its scheduled slot';
        continue;
      }
      if (pending.size >= maxInFlight) {
        row.error = 'Load generator reached its in-flight limit';
        continue;
      }
      const job = Promise.resolve().then(() => work(row, slot)).catch(error => {
        row.error ??= error.message || 'Submission failed';
      }).finally(() => pending.delete(job));
      pending.add(job);
    }
    const remaining = start + durationMs - performance.now();
    if (remaining > 0) await delay(remaining, undefined, { signal });
  } finally {
    await Promise.allSettled(pending);
  }
  return { rows, rate, durationMs, elapsedMs: performance.now() - start, startedAt: start };
}

export async function sendV1(node, validatorKey, payload, signal) {
  assertPrivate(node);
  const request = await networkMessageFactory(node.wallet, node.config).buildBroadcastTransactionRequest(
    generateUUID(), encodeApplyOperation(payload), NETWORK_CAPABILITIES,
  );
  signal.throwIfAborted();
  return node.network.validatorConnectionManager.sendSingleMessage(request, validatorKey);
}

export function normalized(node, payload) {
  return normalizeMessageByOperationType(payload, node.config);
}

export async function readSigned(node, tx) {
  try {
    return await node.state.getSigned(tx, { wait: false, update: false });
  } catch (error) {
    if (error.code !== 'BLOCK_NOT_AVAILABLE') throw error;
    return null;
  }
}

export async function sendPayload(node, validatorKey, payload, nodes, signal, row) {
  const data = normalized(node, payload);
  const tx = (payload.tro ?? payload.hlo ?? payload.hco).tx;
  row.submitted = true;
  const reply = sendV1(node, validatorKey, data, signal).then(code => {
    if (code !== NetworkResultCode.RESULT_CODE_OK) row.error = 'V1 result ' + code;
    return code;
  }, () => {
    row.error = 'No V1 response';
    return null;
  });
  try {
    await waitFor('the transaction to appear in two signed ledgers', async () =>
      (await Promise.all(nodes.map(peer => readSigned(peer, tx)))).every(Boolean),
    { signal, timeout: confirmationTimeoutMs });
    row.confirmedAt = performance.now();
    row.tx = tx;
  } finally {
    await reply;
  }
  return tx;
}

export async function prepareTransfer(node, to = node.wallet.address) {
  return (await node.prepareTransferOperation(to, transferAmount)).payload;
}

export async function measureTransfer(node, to, validatorKey, nodes, signal, row) {
  const payload = await prepareTransfer(node, to);
  await sendPayload(node, validatorKey, payload, nodes, signal, row);
}
