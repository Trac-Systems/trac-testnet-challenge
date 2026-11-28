import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { applyStateMessageFactory } from 'trac-msb/src/messages/state/applyStateMessageFactory.js';
import { bigIntTo16ByteBuffer } from 'trac-msb/src/utils/amountSerialization.js';
import { changeIndexer, signedEpoch } from './epoch-missions.mjs';
import { fee } from './mission-checks.mjs';
import { crossesLimit, loadStats, measureTransfer, normalized, prepareTransfer, runLoad,
  sendPayload, sendV1, transferAmount } from './performance-load.mjs';
import { performanceArea } from './performance-options.mjs';
import { sampledNetworkOptions, soak } from './performance-soak.mjs';
import { amountInUnits, waitFor } from './rails.mjs';
import { documentedPolicies } from './result-code-mission.mjs';
import { lockPayload, settlementPayload } from './transactions.mjs';

const transferRates = [5, 10, 20, 40, 80];
const htlcRates = [1, 2, 4];
const moderateRate = 3;
const catchupLimitMs = 15_000;
const gapLimitMs = 6_000;
const codesDoc = import.meta.resolve('trac-msb/docs/v1_result_code_policies.md');
const principal = amountInUnits(transferAmount);
const transferCost = principal + fee;

function maxGap({ rows, startedAt, durationMs }) {
  const end = startedAt + durationMs;
  const times = rows.map(row => row.confirmedAt)
    .filter(at => at !== undefined && at <= end).sort((a, b) => a - b);
  const bounds = [startedAt, ...times, end];
  return Math.round(Math.max(...bounds.slice(1).map((at, i) => at - bounds[i])));
}

function workload(ctx, durationMs, observers = [ctx.network.admin, ctx.network.primary]) {
  const { network, signal, spend } = ctx;
  const { admin, primary } = network;
  const receiver = network.peer(2).wallet.address;
  return runLoad({ rate: moderateRate, durationMs, signal, async work(row) {
    await spend(transferCost);
    await measureTransfer(primary, receiver, admin.wallet.publicKey, observers, signal, row);
  } });
}

async function awaitValidator(node, key, signal) {
  await waitFor('the private performance validator connection', () =>
    node.network.validatorConnectionManager.connected(key), { signal, timeout: 12_000 });
}

async function ramp(ctx) {
  const { network, signal, spend, settings, limits } = ctx;
  const { admin, primary } = network;
  const validatorKey = admin.wallet.publicKey;
  const receiver = network.peer(2).wallet.address;
  const observers = [admin, primary];
  async function pair(row) {
    const preimage = randomBytes(32).toString('hex');
    const payload = await lockPayload(primary, {
      amount: transferAmount, claimAddress: primary.wallet.address,
      hashLock: createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex'),
      refundEpoch: (BigInt(await primary.getCurrentEpoch()) + 100n).toString(),
    });
    await spend(principal + fee);
    const lock = { offeredAt: row.offeredAt };
    row.submitted = true;
    const lockId = await sendPayload(primary, validatorKey, payload, observers, signal, lock);
    if (lock.error) row.error = lock.error;
    const claim = await settlementPayload(primary, { lockId, preimage }, 'claim');
    await spend(fee);
    await sendPayload(primary, validatorKey, claim, observers, signal, row);
    if ((await admin.getHtlc(lockId))?.status !== 'CLAIMED') {
      delete row.confirmedAt;
      throw new Error('Confirmed HTLC claim did not settle the lock');
    }
  }

  async function steps(rates, work) {
    const rows = [];
    for (const rate of rates) {
      await awaitValidator(primary, validatorKey, signal);
      const result = loadStats(await runLoad({ rate, durationMs: settings.rampMs, signal, work }));
      rows.push({ ...result, crossed: crossesLimit(result, limits) });
    }
    return { steps: rows, capacityPoint: rows.find(row => row.crossed)?.rate ?? null };
  }

  const transfers = await steps(transferRates, async row => {
    await spend(transferCost);
    await measureTransfer(primary, receiver, validatorKey, observers, signal, row);
  });
  const htlc = await steps(htlcRates, pair);
  const ok = !transfers.steps[0].crossed && !htlc.steps[0].crossed;
  return { ok, limits, transfers, htlc,
    ...(ok ? {} : { message: 'Confirmation latency or errors exceeded the limit at a baseline load step.' }) };
}

async function catchup(ctx) {
  const { network, signal, settings, limits } = ctx;
  const { admin, primary } = network;
  const peer = network.peer(3);
  const swarm = peer.network.swarm;
  await awaitValidator(primary, admin.wallet.publicKey, signal);
  await waitFor('the validator to have live connections before isolation', () => swarm.connections.size > 0, { signal });
  try {
    await swarm.suspend();
    assert.equal(swarm.connections.size, 0, 'The isolated validator still has connections.');
    const before = peer.getConfirmedLength();
    const workloadDone = workload(ctx, settings.offlineMs);
    // Handle early workload failures while the validator stays offline for the scheduled interval.
    void workloadDone.catch(() => {});
    let reconnectedAt;
    let offlineMs;
    try {
      const began = performance.now();
      await delay(settings.offlineMs, undefined, { signal });
      assert.equal(swarm.connections.size, 0, 'The validator reconnected during isolation.');
      assert.equal(peer.getConfirmedLength(), before, 'The isolated validator advanced during isolation.');
      reconnectedAt = performance.now();
      offlineMs = Math.round(reconnectedAt - began);
    } finally {
      await swarm.resume();
    }
    const load = await workloadDone;
    const stats = loadStats(load);
    const checkpoint = admin.getConfirmedLength();
    const hash = await admin.state.base.view.core.treeHash(checkpoint);
    const hashes = load.rows.flatMap(row => row.tx ? [row.tx] : []);
    const remaining = catchupLimitMs - (performance.now() - reconnectedAt);
    const overshot = remaining <= 0;
    try {
      if (overshot) throw new Error('The catch-up deadline elapsed.');
      await waitFor('the validator to reach the signed checkpoint', () =>
        peer.getConfirmedLength() >= checkpoint && swarm.connections.size > 0, { signal, timeout: remaining });
    } catch (error) {
      signal.throwIfAborted();
      return { ok: false, offlineMs, before, checkpoint, actualLength: peer.getConfirmedLength(), stats, limits,
        catchupLimitMs, message: error.message };
    }
    const matches = (await peer.state.base.view.core.treeHash(checkpoint)).equals(hash);
    const missing = [];
    for (const tx of hashes) {
      if (!(await peer.state.getSigned(tx))?.equals(await admin.state.getSigned(tx))) missing.push(tx);
    }
    const catchupMs = Math.round(performance.now() - reconnectedAt);
    const ok = matches && missing.length === 0 && checkpoint > before && catchupMs <= catchupLimitMs && !crossesLimit(stats, limits);
    return { ok, before, checkpoint, checkpointHash: hash.toString('hex'), offlineMs, catchupMs, catchupLimitMs,
      matches, transactionsChecked: hashes.length, missing, stats, limits,
      ...(ok ? {} : { message: 'The returning validator or the continuing transfers missed the catch-up limits.' }) };
  } finally {
    if (swarm.suspended) await swarm.resume();
  }
}

async function churn(ctx) {
  const { network, signal, limits } = ctx;
  const { admin, primary } = network;
  const peer = network.peer(2);
  await awaitValidator(primary, admin.wallet.publicKey, signal);
  const before = await admin.state.getCurrentEpoch();
  const count = async () => (await admin.state.getIndexersEntry()).length;
  const initial = await count();
  const traffic = workload(ctx, 33_000);
  void traffic.catch(() => {});
  let joined, left, during, after, joinedAt, leftAt, proof;
  let membershipError;
  try {
    await delay(1_500, undefined, { signal });
    await changeIndexer(ctx, peer, true);
    joined = await count();
    joinedAt = performance.now();
    during = (await admin.state.getCurrentEpoch()) + 1n;
    await signedEpoch(network.nodes, during, signal, 14_000);
    await changeIndexer(ctx, peer, false);
    left = await count();
    leftAt = performance.now();
    after = (await admin.state.getCurrentEpoch()) + 1n;
    proof = await signedEpoch(network.nodes, after, signal, 14_000);
  } catch (error) {
    membershipError = error.message;
  }
  const load = await traffic;
  const stats = loadStats(load);
  const maxConfirmationGapMs = maxGap(load);
  const windows = [0, 0, 0];
  for (const row of load.rows) {
    if (row.confirmedAt === undefined || row.confirmedAt > load.startedAt + load.durationMs) continue;
    windows[row.confirmedAt < joinedAt ? 0 : row.confirmedAt < leftAt ? 1 : 2]++;
  }
  const ok = !membershipError && joined === initial + 1 && left === initial && before < during && during < after &&
    windows.every(Boolean) && maxConfirmationGapMs <= gapLimitMs && !crossesLimit(stats, limits);
  return { ok, initial, joined, left, epochs: [before, during, after].map(epoch => epoch?.toString() ?? null),
    epochHash: proof?.hash, confirmations: { before: windows[0], joined: windows[1], removed: windows[2] },
    maxConfirmationGapMs, gapLimitMs, stats, limits,
    ...(ok ? {} : { message: membershipError ?? 'Indexer membership, epoch progress or confirmations exceeded a limit.' }) };
}

async function validation(ctx) {
  const { network, signal, spend, settings, limits } = ctx;
  const { admin, primary } = network;
  const sender = network.peer(3);
  const target = network.peer(2);
  const validatorKey = target.wallet.publicKey;
  const documented = new Map(documentedPolicies(await readFile(new URL(codesDoc), 'utf8'))
    .map(({ name, code }) => [name, code]));
  // Sign for a real earlier indexer set and then restore the original membership.
  await changeIndexer(ctx, sender, true);
  const oldValidity = await sender.state.getIndexerSequenceState();
  await changeIndexer(ctx, sender, false);
  assert.ok(!(await target.state.getIndexerSequenceState()).equals(oldValidity), 'The validation fixture must have an expired validity window.');
  await awaitValidator(sender, admin.wallet.publicKey, signal);
  const exact = await prepareTransfer(sender);
  await spend(fee);
  await sendPayload(sender, admin.wallet.publicKey, exact, [sender, admin, target], signal, {});
  const original = await target.state.getSigned(exact.tro.tx);
  const factory = applyStateMessageFactory(sender.wallet, sender.config);
  const cases = [
    ['wrong-fee', 'SCHEMA_VALIDATION_FAILED', async () => {
      const payload = normalized(sender, await lockPayload(sender, {
        amount: transferAmount, claimAddress: sender.wallet.address, appFee: transferAmount,
        feeRecipient: primary.wallet.address, hashLock: randomBytes(32).toString('hex'),
        refundEpoch: (BigInt(await sender.getCurrentEpoch()) + 100n).toString(),
      }));
      delete payload.hlo.fr;
      return payload;
    }],
    ['expired', 'TX_EXPIRED', async () => normalized(sender, await factory.buildPartialTransferOperationMessage(
      sender.wallet.address, sender.wallet.address, bigIntTo16ByteBuffer(principal), oldValidity, 'json',
    ))],
    ['already-used-hash', 'TX_ALREADY_EXISTS', async () => normalized(sender, exact)],
    ['bad-signature', 'TX_SIGNATURE_INVALID', async () => {
      const payload = normalized(sender, await prepareTransfer(sender));
      payload.tro.is[0] ^= 1;
      return payload;
    }],
  ];
  await awaitValidator(primary, admin.wallet.publicKey, signal);
  const trafficSignal = AbortSignal.any([signal, AbortSignal.timeout(settings.validationMs + 13_000)]);
  const negative = runLoad({ rate: 0.2, durationMs: settings.validationMs, signal: trafficSignal, async work(row, slot) {
    const [label, code, build] = cases[slot % cases.length];
    row.case = label;
    row.expected = documented.get('RESULT_CODE_' + code);
    assert.ok(Number.isSafeInteger(row.expected), 'The refusal code is missing from MSB’s documented results.');
    const payload = await build();
    row.tx = (payload.tro ?? payload.hlo).tx.toString('hex');
    await awaitValidator(sender, validatorKey, trafficSignal);
    await spend(0n);
    row.submitted = true;
    row.actual = await sendV1(sender, validatorKey, payload, trafficSignal);
  } });
  const [negativeLoad, positiveLoad] = await Promise.allSettled([negative, workload(ctx, settings.validationMs)]);
  if (negativeLoad.status === 'rejected') throw negativeLoad.reason;
  if (positiveLoad.status === 'rejected') throw positiveLoad.reason;
  const refusals = [];
  for (const row of negativeLoad.value.rows) {
    const states = row.tx && await Promise.all(network.nodes.map(node => node.state.getSigned(row.tx)));
    const unchanged = Boolean(states && states.every(value => row.case === 'already-used-hash' ? value?.equals(original) : value === null));
    refusals.push({ case: row.case, expected: row.expected, actual: row.actual ?? null, unchanged, error: row.error });
  }
  const stats = loadStats(positiveLoad.value);
  const maxConfirmationGapMs = maxGap(positiveLoad.value);
  const ok = cases.every(([label]) => refusals.some(row => row.case === label)) &&
    refusals.every(row => row.actual === row.expected && row.unchanged) &&
    !crossesLimit(stats, limits) && maxConfirmationGapMs <= gapLimitMs;
  return { ok, refusals, stats, limits, maxConfirmationGapMs, gapLimitMs,
    ...(ok ? {} : { message: 'A refusal differed from the documented result or valid traffic exceeded a limit.' }) };
}

export const performanceMissions = [
  { id: 'performance-load', label: 'Transfer and HTLC load steps', writes: 5_070, tnk: '156.96', run: ramp,
    passRule: 'Every load step is measured and both baseline rates stay within the latency and error limits.' },
  { id: 'performance-catch-up', label: 'Validator catch-up under transfer load', writes: 180, tnk: '5.58', run: catchup,
    passRule: 'The returning validator matches the signed checkpoint and every measured transaction within 15 seconds.' },
  { id: 'performance-indexers', label: 'Indexer changes under transfer load', writes: 101, tnk: '3.129', run: churn,
    passRule: 'Signed epochs and confirmations advance before, during and after both indexer changes, within the configured limits.' },
  { id: 'performance-validation', label: 'Input validation under transfer load', writes: 131, tnk: '3.81', run: validation,
    passRule: 'All four cases return the documented result code without changing signed state, and valid transfers meet the confirmation limits.' },
  { id: 'performance-soak', label: 'Sustained load and node resource growth', writes: 1_800, tnk: '55.8',
    networkOptions: sampledNetworkOptions,
    run: ctx => soak({ ...ctx, transferCost }),
    passRule: 'Confirmations meet the latency and error limits, and every node stays under the resource growth limits.' },
].map((entry, index) => ({ ...entry, area: performanceArea, peers: 3, profileIndex: index }));
