import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { amountInUnits, assertPrivate, tnk } from './rails.mjs';
import { readJson, writeJson } from './storage.mjs';
import { scenarios } from './scenarios.mjs';
import { maxMissionSeconds, missionFocus } from './mission-options.mjs';

const focusIds = new Map(missionFocus.flatMap(([id, label]) => [[id, id], [label, id]]));
const coveredUnits = value => amountInUnits(value, { allowZero: true });
const totalBudget = selected => selected.reduce((sum, entry) => sum + coveredUnits(entry.tnk), 0n);
export const autopilotBudget = tnk(totalBudget(scenarios));

export class Missions {
  constructor(data, findings) {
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
    return scenarios.map(({ run, finding, ...scenario }) => ({
      ...scenario, state: this.active?.mission === scenario.id ? 'running' :
        this.results.find(result => result.mission === scenario.id)?.state ?? 'idle',
      lastRun: this.results.find(result => result.mission === scenario.id)?.at,
    }));
  }

  start(network, { id, focus = 'all', seconds, minutes, tnk: amount, writesPerSecond = 2 } = {}) {
    assertPrivate(network?.primary);
    if (this.active) throw new Error('A mission is already running.');
    focus = focusIds.get(focus);
    if (!focus) throw new Error('Choose a listed mission area.');
    if (!Number.isInteger(writesPerSecond) || writesPerSecond < 1 || writesPerSecond > 4) {
      throw new Error('Choose a rate between 1 and 4 submissions per second.');
    }
    const selected = scenarios.filter(scenario => id ? scenario.id === id : focus === 'all' || scenario.area === focus);
    if (selected.length === 0) throw new Error('Choose a listed mission.');
    if (id && selected[0].peers > network.peers) {
      throw new Error('Start a private network with enough funded peers for this mission.');
    }
    const required = totalBudget(selected.filter(scenario => scenario.peers <= network.peers));
    const cap = amount === undefined ? required : coveredUnits(amount);
    if (cap < required) throw new Error('The selected missions require a TNK budget of at least ' + tnk(required) + '.');
    if (minutes !== undefined && (typeof minutes !== 'number' || seconds !== undefined)) {
      throw new Error('Choose the time budget in minutes or seconds.');
    }
    const time = seconds ?? (minutes === undefined
      ? Math.min(maxMissionSeconds, selected.reduce((sum, entry) => sum + entry.seconds, 0))
      : minutes * 60);
    if (!Number.isInteger(time) || time < 1 || time > maxMissionSeconds) {
      throw new Error('Choose a time budget between 1 and ' + maxMissionSeconds + ' seconds.');
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(time * 1000)]);
    const job = { id: randomUUID(), controller, mission: selected[0].id, startedAt: new Date().toISOString(), cap: tnk(cap), seconds: time };
    this.active = job;
    job.done = this.#run(job, network, selected, { signal, cap, writesPerSecond })
      .finally(() => { this.active = null; });
    // Lifecycle commands can await the job. A detached run records its terminal result.
    void job.done.catch(() => {});
    return this.status();
  }

  status() {
    const active = this.active;
    if (!active) return null;
    const { id, mission, startedAt, cap, seconds } = active;
    return { id, mission, startedAt, cap, seconds };
  }

  async stop() {
    const job = this.active;
    if (!job) return { stopped: false };
    job.controller.abort();
    await job.done;
    return { stopped: true };
  }

  async #run(job, network, selected, { signal, cap, writesPerSecond }) {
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
      const scenarioSignal = AbortSignal.any([signal, AbortSignal.timeout(scenario.seconds * 1000)]);
      try {
        scenarioSignal.throwIfAborted();
        const spend = async (units, { cleanup = false } = {}) => {
          if (writes >= scenario.writes || units > remaining || cost + units > coveredUnits(scenario.tnk)) {
            throw new Error('The mission reached its transaction budget.');
          }
          const wait = lastWrite + 1000 / writesPerSecond - performance.now();
          if (wait > 0) await delay(wait, undefined, { signal: cleanup ? undefined : scenarioSignal });
          if (!cleanup) scenarioSignal.throwIfAborted();
          writes++;
          remaining -= units;
          cost += units;
          lastWrite = performance.now();
        };
        evidence = scenario.peers > network.peers
          ? { blocked: true, message: 'Start a private network with ' + scenario.peers + ' funded peers for this mission.' }
          : await scenario.run({ network, signal: scenarioSignal, spend, artifacts: this.artifacts });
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
        state = scenarioSignal.aborted ? 'blocked' : 'fail';
        message = scenarioSignal.aborted ? 'The mission stopped or reached its time budget.' : error.message;
      }
      const result = { run: job.id, mission: scenario.id, state, at: new Date().toISOString(), cost: tnk(cost), writes, message, evidence };
      completed.push(result);
      this.results = [result, ...this.results].slice(0, 100);
      await writeJson(this.file, this.results);
      if (signal.aborted) break;
    }
    return completed;
  }
}
