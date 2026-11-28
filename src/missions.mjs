import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { amountInUnits, assertPrivate, tnk } from './rails.mjs';
import { readJson, writeJson } from './storage.mjs';
import { scenarios } from './scenarios.mjs';
import { maxMissionSeconds, missionFocus } from './mission-options.mjs';
import { maxPerformanceSeconds, performanceArea, performanceCapacity, performanceOptions, performanceProfiles } from './performance-options.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { generateWallet } from './wallet.mjs';

const focusIds = new Map(missionFocus.flatMap(([id, label]) => [[id, id], [label, id]]));
const coveredUnits = value => amountInUnits(value, { allowZero: true });
const totalBudget = selected => selected.reduce((sum, entry) => sum + coveredUnits(entry.tnk), 0n);
export const autopilotBudget = tnk(totalBudget(scenarios.filter(scenario => scenario.area !== performanceArea)));

export class Missions {
  constructor(data, findings) {
    this.data = data;
    this.file = join(data, 'missions.json');
    this.findings = findings;
    this.results = [];
    this.artifacts = {};
    this.active = null;
  }

  async load() {
    this.results = await readJson(this.file, []);
  }

  list() {
    return scenarios.map(({ run, finding, profileIndex, networkOptions, ...scenario }) => {
      const last = this.results.find(result => result.mission === scenario.id);
      const budgets = profileIndex === undefined ? undefined : Object.fromEntries(
        Object.entries(performanceProfiles).map(([profile, settings]) => [profile,
          { seconds: settings.seconds[profileIndex], cpuSeconds: settings.cpuSeconds[profileIndex] }]),
      );
      return { ...scenario, ...(budgets && { budgets }),
        state: this.active?.mission === scenario.id ? 'running' : last?.state ?? 'idle', lastRun: last?.at,
        ...(last?.profile && { profile: last.profile }),
      };
    });
  }

  performanceResults(run) {
    const missions = this.list().filter(scenario => scenario.area === performanceArea);
    const ids = new Set(missions.map(mission => mission.id));
    const active = this.status();
    const results = this.results.filter(result => ids.has(result.mission) && (run === undefined || run === result.run));
    return { missions, active: active?.profile && (run === undefined || run === active.id) ? active : null,
      capacity: performanceCapacity(results.find(result => result.mission === 'performance-load')), results };
  }

  start(network, { id, focus = 'all', seconds, minutes, tnk: amount, writesPerSecond, ...options } = {}) {
    if (this.active) throw new Error('A mission is already running.');
    focus = focusIds.get(focus);
    if (!focus) throw new Error('Choose a listed mission area.');
    const selected = scenarios.filter(scenario => id ? scenario.id === id :
      focus === 'all' ? scenario.area !== performanceArea : scenario.area === focus);
    if (selected.length === 0) throw new Error('Choose a listed mission.');
    const performanceRun = selected[0].area === performanceArea;
    if (performanceRun && writesPerSecond !== undefined) throw new Error('Performance checks use the rates defined for each check.');
    if (!performanceRun) {
      if (!network) throw new Error('Start the private network first.');
      assertPrivate(network.primary);
      if (options.long || options.p95Ms !== undefined || options.errorPercent !== undefined) {
        throw new Error('These options apply to performance checks.');
      }
    }
    if (writesPerSecond === undefined) writesPerSecond = 2;
    if (!Number.isInteger(writesPerSecond) || writesPerSecond < 1 || writesPerSecond > 4) {
      throw new Error('Choose a rate between 1 and 4 submissions per second.');
    }
    if (!performanceRun && id && selected[0].peers > network.peers) {
      throw new Error('Start a private network with enough funded peers for this mission.');
    }
    const required = totalBudget(selected.filter(scenario => performanceRun || scenario.peers <= network.peers));
    const cap = amount === undefined ? required : coveredUnits(amount);
    if (cap < required) throw new Error('The selected missions require a TNK budget of at least ' + tnk(required) + '.');
    if (minutes !== undefined && (typeof minutes !== 'number' || seconds !== undefined)) {
      throw new Error('Choose the time budget in minutes or seconds.');
    }
    const performanceConfig = performanceRun ? performanceOptions(options) : null;
    const profile = performanceConfig?.profile;
    const settings = performanceProfiles[profile];
    const maxSeconds = profile === 'long' ? maxPerformanceSeconds : maxMissionSeconds;
    const time = seconds ?? (minutes === undefined
      ? Math.min(maxSeconds, selected.reduce((sum, entry) =>
        sum + (settings ? settings.seconds[entry.profileIndex] : entry.seconds), 0))
      : minutes * 60);
    if (!Number.isInteger(time) || time < 1 || time > maxSeconds) {
      throw new Error('Choose a time budget between 1 and ' + maxSeconds + ' seconds.');
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(time * 1000)]);
    const job = { id: randomUUID(), controller, mission: selected[0].id, startedAt: new Date().toISOString(),
      cap: tnk(cap), seconds: time, profile };
    this.active = job;
    job.done = this.#run(job, network, selected, { signal, cap, writesPerSecond, settings, limits: performanceConfig?.limits })
      .finally(() => { this.active = null; });
    // Lifecycle commands can await the job. A detached run records its terminal result.
    void job.done.catch(() => {});
    return this.status();
  }

  status() {
    const active = this.active;
    if (!active) return null;
    const { id, mission, startedAt, cap, seconds, profile } = active;
    return { id, mission, startedAt, cap, seconds, ...(profile && { profile }) };
  }

  async stop() {
    const job = this.active;
    if (!job) return { stopped: false };
    job.controller.abort();
    await job.done;
    return { stopped: true };
  }

  async #run(job, network, selected, { signal, cap, writesPerSecond, settings, limits }) {
    let lastWrite = -Infinity;
    let remaining = cap;
    const completed = [];
    for (const scenario of selected) {
      job.mission = scenario.id;
      let writes = 0;
      let cost = 0n;
      let evidence;
      let message;
      let state = 'pass';
      const seconds = settings ? settings.seconds[scenario.profileIndex] : scenario.seconds;
      const cpuSeconds = settings?.cpuSeconds[scenario.profileIndex];
      const began = performance.now();
      const startedCpu = process.cpuUsage();
      const usedCpuMs = () => {
        const { user, system } = process.cpuUsage(startedCpu);
        return (user + system) / 1000;
      };
      const cpuLimit = new AbortController();
      let childCpuMs = 0;
      const checkCpu = (measuredChildCpuMs = childCpuMs) => {
        childCpuMs = measuredChildCpuMs;
        if (cpuSeconds && usedCpuMs() + childCpuMs > cpuSeconds * 1000) cpuLimit.abort();
      };
      const timer = settings ? setInterval(checkCpu, 250) : undefined;
      const scenarioSignal = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000), cpuLimit.signal]);
      let fixture;
      try {
        scenarioSignal.throwIfAborted();
        const spend = async (units, { cleanup = false } = {}) => {
          if (writes >= scenario.writes || units > remaining || cost + units > coveredUnits(scenario.tnk)) {
            throw new Error('The mission reached its transaction budget.');
          }
          if (!settings) {
            const wait = lastWrite + 1000 / writesPerSecond - performance.now();
            if (wait > 0) await delay(wait, undefined, { signal: cleanup ? undefined : scenarioSignal });
          }
          if (!cleanup) scenarioSignal.throwIfAborted();
          writes++;
          remaining -= units;
          cost += units;
          lastWrite = performance.now();
        };
        if (settings) {
          fixture = new PrivateNetwork(this.data, await generateWallet(), {
            peers: scenario.peers, funding: '200', rpc: false, ...scenario.networkOptions,
          });
          await fixture.open({ signal: scenarioSignal });
          assertPrivate(fixture.primary);
        }
        const target = fixture ?? network;
        evidence = scenario.peers > target.peers
          ? { blocked: true, message: 'Start a private network with ' + scenario.peers + ' funded peers for this mission.' }
          : await scenario.run({ network: target, signal: scenarioSignal, spend, artifacts: this.artifacts,
            settings, limits, profile: job.profile, checkCpu });
        checkCpu(evidence?.childCpuMs);
        scenarioSignal.throwIfAborted();
        if (evidence?.ok === false || evidence?.blocked) {
          state = evidence.blocked ? 'blocked' : 'fail';
          message = evidence.message;
        }
        if (scenario.finding && evidence?.publicationRejected) {
          const { title, steps } = scenario.finding;
          const { fingerprint } = await this.findings.create({
            title, repro: { mission: scenario.id, steps }, evidence: JSON.stringify(evidence), security: false,
          });
          evidence.findingFingerprint = fingerprint;
        }
      } catch (error) {
        state = scenarioSignal.aborted && !cpuLimit.signal.aborted ? 'blocked' : 'fail';
        message = cpuLimit.signal.aborted ? 'The mission reached its CPU budget.'
          : scenarioSignal.aborted ? 'The mission stopped or reached its time budget.' : error.message;
      } finally {
        clearInterval(timer);
        try {
          await fixture?.close();
        } catch {
          state = 'fail';
          message = 'The performance network did not close cleanly.';
        }
      }
      const result = { run: job.id, mission: scenario.id, state, at: new Date().toISOString(), cost: tnk(cost), writes, message, evidence,
        ...(settings && { profile: job.profile, seconds, cpuSeconds, elapsedMs: Math.round(performance.now() - began),
          cpuMs: Math.round(usedCpuMs() + childCpuMs) }) };
      completed.push(result);
      this.results = [result, ...this.results].slice(0, 100);
      await writeJson(this.file, this.results);
      if (signal.aborted) break;
    }
    return completed;
  }
}
