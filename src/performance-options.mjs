export const performanceArea = 'performance';
export const performanceLimits = Object.freeze({ p95Ms: 3_000, errorPercent: 5 });
export const maxPerformanceSeconds = 1_300;

export const performanceProfiles = {
  short: {
    rampMs: 5_000, offlineMs: 6_000, validationMs: 24_000, soakMs: 15_000, sampleMs: 3_000,
    seconds: [90, 36, 55, 65, 45], cpuSeconds: [120, 30, 50, 45, 45],
  },
  long: {
    rampMs: 30_000, offlineMs: 60_000, validationMs: 40_000, soakMs: 600_000, sampleMs: 30_000,
    seconds: [340, 90, 55, 85, 640], cpuSeconds: [420, 75, 50, 60, 600],
  },
};

export function performanceOptions({ long = false, p95Ms = performanceLimits.p95Ms, errorPercent = performanceLimits.errorPercent }) {
  if (typeof long !== 'boolean') throw new Error('Choose whether to run the full performance checks.');
  if (!Number.isInteger(p95Ms) || p95Ms < 1 || p95Ms > 8_000) {
    throw new Error('Choose a confirmation limit between 1 and 8000 milliseconds.');
  }
  if (!Number.isFinite(errorPercent) || errorPercent < 0 || errorPercent > 100) {
    throw new Error('Choose an error limit between 0 and 100 percent.');
  }
  return { profile: long ? 'long' : 'short', limits: { p95Ms, errorPercent } };
}

export function performanceCapacity(result) {
  const { transfers, htlc } = result?.evidence ?? {};
  if (!transfers || !htlc) return null;
  return { transfersPerSecond: transfers.capacityPoint, htlcPairsPerSecond: htlc.capacityPoint, profile: result.profile };
}
