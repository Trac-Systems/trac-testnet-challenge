import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crossesLimit, loadStats, percentile, readSigned, runLoad } from '../src/performance-load.mjs';
import { maxPerformanceSeconds, performanceCapacity, performanceOptions, performanceProfiles } from '../src/performance-options.mjs';
import { growthSlope } from '../src/performance-soak.mjs';

test('load statistics distinguish window throughput, drain throughput, and confirmation latency', () => {
  assert.equal(percentile([], 0.95), null);
  assert.equal(percentile([50, 10, 30], 0.5), 30);
  assert.equal(percentile([50, 10, 30], 0.95), 50);
  const value = loadStats({
    rate: 3, durationMs: 1000, elapsedMs: 2000,
    rows: [
      { offeredAt: 0, submitted: true, confirmedAt: 60 },
      { offeredAt: 500, submitted: true, confirmedAt: 1500, error: 'No V1 response' },
      { offeredAt: 800, error: 'Load generator missed its scheduled slot' },
    ],
  });
  assert.deepEqual(value, {
    rate: 3, durationMs: 1000, elapsedMs: 2000, offered: 3, submitted: 2, confirmed: 2,
    confirmedInWindow: 1, failed: 2, errors: { 'No V1 response': 1, 'Load generator missed its scheduled slot': 1 },
    confirmationsPerSecond: 1, confirmationsPerSecondWithDrain: 1, p50Ms: 60, p95Ms: 1000, errorPercent: 66.67,
  });
  assert.equal(crossesLimit({ ...value, offered: 20, failed: 1 }, { p95Ms: 1000, errorPercent: 5 }), false);
  assert.equal(crossesLimit({ ...value, offered: 20, failed: 1 }, { p95Ms: 999, errorPercent: 5 }), true);
  assert.equal(crossesLimit({ ...value, offered: 20, failed: 1 }, { p95Ms: 1000, errorPercent: 4.999 }), true);
  assert.equal(crossesLimit({ ...value, p95Ms: null }, { p95Ms: 1000, errorPercent: 100 }), true);
});

test('load scheduling limits in-flight jobs and drains them on stop', async () => {
  const finished = await runLoad({
    rate: 100, durationMs: 30, maxInFlight: 1, signal: new AbortController().signal,
    async work(row) {
      await delay(40);
      row.confirmedAt = performance.now();
    },
  });
  assert.equal(finished.rows.length, 3);
  assert.ok(finished.rows[0].confirmedAt >= finished.rows[0].offeredAt);
  assert.equal(finished.rows[1].error, 'Load generator reached its in-flight limit');
  assert.equal(finished.rows[2].error, 'Load generator reached its in-flight limit');

  const controller = new AbortController();
  let drained = false;
  await assert.rejects(runLoad({
    rate: 10, durationMs: 1000, signal: controller.signal,
    async work() {
      controller.abort();
      await delay(1);
      drained = true;
    },
  }), { name: 'AbortError' });
  assert.equal(drained, true);
});

test('signed confirmation polling does not block on unreplicated blocks', async () => {
  const node = { state: { async getSigned(tx, options) {
    assert.equal(tx, 'hash');
    assert.deepEqual(options, { wait: false, update: false });
    throw Object.assign(new Error('Missing block'), { code: 'BLOCK_NOT_AVAILABLE' });
  } } };
  assert.equal(await readSigned(node, 'hash'), null);
  node.state.getSigned = async () => { throw new Error('Read failed'); };
  await assert.rejects(readSigned(node, 'hash'), /Read failed/);
});

test('profiles are bounded and preserve capacity points when a limit is never reached', () => {
  assert.deepEqual(performanceOptions({}), { profile: 'short', limits: { p95Ms: 3000, errorPercent: 5 } });
  assert.deepEqual(performanceOptions({ long: true, p95Ms: 1500, errorPercent: 3.5 }),
    { profile: 'long', limits: { p95Ms: 1500, errorPercent: 3.5 } });
  assert.throws(() => performanceOptions({ long: 'true' }), /full performance/);
  assert.throws(() => performanceOptions({ p95Ms: 8001 }), /between 1 and 8000/);
  assert.throws(() => performanceOptions({ errorPercent: NaN }), /between 0 and 100/);
  assert.ok(performanceProfiles.short.seconds.reduce((sum, value) => sum + value, 0) < 300);
  assert.ok(performanceProfiles.long.seconds.reduce((sum, value) => sum + value, 0) <= maxPerformanceSeconds);
  assert.equal(performanceProfiles.long.offlineMs, 60_000);
  assert.equal(performanceProfiles.long.soakMs, 600_000);
  assert.equal(performanceProfiles.long.sampleMs, 30_000);
  assert.equal(performanceCapacity(), null);
  assert.deepEqual(performanceCapacity({ profile: 'long', evidence: {
    transfers: { capacityPoint: 80 }, htlc: { capacityPoint: null },
  } }), { profile: 'long', transfersPerSecond: 80, htlcPairsPerSecond: null });
});

test('resource slope uses sample times and keeps negative growth visible', () => {
  const samples = [
    { elapsedMs: 0, listeners: 14, connections: 2 },
    { elapsedMs: 30_000, listeners: 16, connections: 2 },
    { elapsedMs: 90_000, listeners: 20, connections: 2 },
  ];
  assert.equal(growthSlope(samples, 'listeners'), 4);
  assert.equal(growthSlope(samples, 'connections'), 0);
  assert.equal(growthSlope(samples.slice(0, 1), 'connections'), null);
  assert.equal(growthSlope(samples.map(sample => ({ ...sample, listeners: -sample.listeners })), 'listeners'), -4);
});
