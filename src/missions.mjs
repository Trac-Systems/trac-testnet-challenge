import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pluginKit } from './mission-kit.mjs';
import { MissionRefusal } from './mission-refusal.mjs';
import { readPluginMeta } from './plugin-meta.mjs';
import { runPlugin } from './plugin-process.mjs';
import { Plugins } from './plugins.mjs';
import { amountInUnits, assertPrivate, tnk } from './rails.mjs';
import { readJson, writeJson } from './storage.mjs';
import { scenarios } from './scenarios.mjs';
import { defaultExploreSeconds, maxAutopilotSeconds, maxMissionSeconds, missionFocus, testAreas } from './mission-options.mjs';
import { maxPerformanceSeconds, performanceArea, performanceCapacity, performanceOptions, performanceProfiles } from './performance-options.mjs';
import { PrivateNetwork } from './private-network.mjs';
import { missionNetworkRule, testnetMissionLimits } from './mission-network.mjs';
import { missionAllowance, missionQuote, TestnetMissionBlocked, fee } from './testnet-missions.mjs';
import { generateWallet } from './wallet.mjs';

const focusIds = new Map(missionFocus.flatMap(([id, label]) => [[id, id], [label, id]]));
const coveredUnits = value => amountInUnits(value, { allowZero: true });
const totalBudget = selected => selected.reduce((sum, entry) => sum + coveredUnits(entry.tnk), 0n);
export const autopilotBudget = tnk(totalBudget(scenarios.filter(scenario => scenario.area !== performanceArea)));
const defaultSettings = { explore: true, pluginTnkCap: '0.25', autoIssueDailyLimit: 3, contact: '', ...testnetMissionLimits };
const scenarioAreas = new Map(scenarios.map(({ id, area }) => [id, area]));

function savedCoverage(results) {
  const coverage = Object.fromEntries(testAreas.map(([area]) => [area, 0]));
  for (const result of results) {
    if (result.state === 'blocked') continue;
    let area = scenarioAreas.get(result.mission);
    if (result.plugin?.source) {
      try {
        area = readPluginMeta(result.plugin.source)?.area;
      } catch {
        continue;
      }
    }
    if (Object.hasOwn(coverage, area)) coverage[area]++;
  }
  return coverage;
}

async function waitForValue(seconds, read) {
  const deadline = performance.now() + seconds * 1000;
  for (;;) {
    const value = read();
    if (value) return value;
    const remaining = deadline - performance.now();
    if (remaining <= 0) return null;
    await delay(Math.min(100, remaining));
  }
}

function updateSettings(current, changes) {
  if (Object.keys(changes).some(key => !Object.hasOwn(defaultSettings, key))) throw new Error('Choose a listed mission setting.');
  const settings = { ...current, ...changes };
  if (typeof settings.explore !== 'boolean' || !Number.isSafeInteger(settings.autoIssueDailyLimit) || settings.autoIssueDailyLimit < 0) {
    throw new Error('Set explore to true or false and enter a non-negative daily issue limit.');
  }
  if (typeof settings.contact !== 'string' || settings.contact.length > 100) {
    throw new Error('Enter contact information of at most 100 characters.');
  }
  if (!(typeof settings.testnetWritesPerSecond === 'number' && settings.testnetWritesPerSecond > 0 &&
      settings.testnetWritesPerSecond <= testnetMissionLimits.testnetWritesPerSecond)) {
    throw new Error('Choose a positive testnet rate of at most 1 submission per second.');
  }
  if (coveredUnits(settings.testnetDailyFeeCap) > coveredUnits(testnetMissionLimits.testnetDailyFeeCap)) {
    throw new Error('Set a daily public testnet fee cap of at most 2 TNK.');
  }
  settings.testnetDailyFeeCap = tnk(coveredUnits(settings.testnetDailyFeeCap));
  settings.contact = settings.contact.trim();
  settings.pluginTnkCap = tnk(coveredUnits(settings.pluginTnkCap));
  return settings;
}

function timeBudget(seconds, minutes, max, fallback) {
  if (minutes !== undefined && (typeof minutes !== 'number' || seconds !== undefined)) {
    throw new Error('Choose the time budget in minutes or seconds.');
  }
  const time = seconds ?? (minutes === undefined ? fallback : minutes * 60);
  if (!Number.isInteger(time) || time < 1 || time > max) {
    throw new Error('Choose a time budget between 1 and ' + max + ' seconds.');
  }
  return time;
}

const testnetStopMessages = {
  'tnk-budget': 'The approved TNK, wallet balance or daily testnet fee cap cannot cover another selected mission.',
  'daily-fee-cap': 'The public testnet daily fee cap has been reached.',
  'return-pending': 'The Challenge is waiting for signed state before it can return temporary test TNK.',
};

export function continueAfterCleanup(testnet, aborted) {
  return !aborted && testnet.waitingForRefundEpoch;
}

const explorationSteps = 'Review challenge_findings, write a functional check for a suggested area with challenge_mission_write, then run it with challenge_mission_run and check challenge_status.';

export class Missions {
  constructor(data, findings, log = () => {}) {
    this.data = data;
    this.file = join(data, 'missions.json');
    this.findings = findings;
    this.plugins = new Plugins(data, scenarios, log);
    this.settingsFile = join(data, 'mission-settings.json');
    this.settings = { ...defaultSettings };
    this.results = [];
    this.artifacts = {};
    this.active = null;
    this.lastAutopilot = null;
  }

  async load() {
    this.results = (await readJson(this.file, [])).map(result => ({ network: 'private', ...result }));
    this.settings = updateSettings(defaultSettings, await readJson(this.settingsFile, {}));
    await this.plugins.load();
  }

  async saveSettings(changes) {
    const settings = updateSettings(this.settings, changes);
    await writeJson(this.settingsFile, settings);
    this.settings = settings;
    return settings;
  }

  autopilotBudget() {
    return tnk(coveredUnits(autopilotBudget) + (this.settings.explore ? coveredUnits(this.settings.pluginTnkCap) : 0n));
  }

  list() {
    return [...scenarios, ...this.plugins.entries.values()].map(({ run, runTestnet, testnetSeconds, testnetReady, finding, profileIndex, networkOptions, plugin, ...scenario }) => {
      const last = this.results.find(result => result.mission === scenario.id);
      const budgets = profileIndex === undefined ? undefined : Object.fromEntries(
        Object.entries(performanceProfiles).map(([profile, settings]) => [profile,
          { seconds: settings.seconds[profileIndex], cpuSeconds: settings.cpuSeconds[profileIndex] }]),
      );
      const testnetQuote = scenario.testnet && scenario.peers <= 3 ? missionQuote([scenario]) : undefined;
      return { ...scenario, ...(testnetQuote && { testnetQuote }), ...(budgets && { budgets }),
        state: this.active?.mission === scenario.id ? 'running' : last?.state ?? 'idle', lastRun: last?.at,
        ...(last?.profile && { profile: last.profile }),
      };
    });
  }

  async write(id, source) {
    await this.plugins.write(id, source);
    return { ...this.show(id), networkRule: missionNetworkRule };
  }

  show(id) {
    const mission = this.list().find(entry => entry.id === id);
    const results = this.results.filter(result => result.mission === id);
    const plugin = this.plugins.entries.get(id)?.plugin;
    if (!mission && !results.length) throw new Error('Choose a listed mission.');
    return { mission: mission ?? null, ...(plugin && { plugin }), results };
  }

  performanceResults(run) {
    const missions = this.list().filter(scenario => scenario.area === performanceArea && !scenario.custom);
    const ids = new Set(missions.map(mission => mission.id));
    const active = this.status();
    const results = this.results.filter(result => ids.has(result.mission) && (run === undefined || run === result.run));
    return { missions, active: active?.profile && (run === undefined || run === active.id) ? active : null,
      capacity: performanceCapacity(results.find(result => result.mission === 'performance-load')), results };
  }

  testnetPlan(args, { autopilot = false, spending, balance } = {}) {
    const { id, ids, focus = 'all', skipBuiltIns = false } = args;
    const supportedFocus = focusIds.get(focus);
    if (!supportedFocus) throw new Error('Choose a listed mission area.');
    if (autopilot && typeof skipBuiltIns !== 'boolean') throw new Error('Set skipBuiltIns to true or false.');
    if (autopilot) timeBudget(args.seconds, args.minutes, maxAutopilotSeconds, defaultExploreSeconds);
    let selected;
    if (autopilot) {
      selected = skipBuiltIns ? [] : scenarios.filter(scenario => scenario.testnet &&
        (supportedFocus === 'all' || scenario.area === supportedFocus));
    } else {
      const requested = ids ?? [id];
      if (!Array.isArray(requested) || !requested.length || id !== undefined && ids !== undefined ||
          requested.some(value => typeof value !== 'string')) throw new Error('Choose one or more listed mission IDs.');
      selected = [...new Set(requested)].map(value =>
        this.plugins.entries.get(value) ?? scenarios.find(scenario => scenario.id === value));
      if (selected.some(item => !item)) throw new Error('Choose a listed mission.');
    }
    const privateOnly = selected.find(scenario => !scenario.testnet);
    if (privateOnly || autopilot && !skipBuiltIns && !selected.length && !this.settings.explore) {
      return { blocked: true, state: 'blocked', network: 'testnet', mission: privateOnly?.id,
        message: (privateOnly?.label ?? focus) + ' runs on a private network only.' };
    }
    if (autopilot && !skipBuiltIns && !selected.length && supportedFocus !== 'all') {
      return { blocked: true, state: 'blocked', network: 'testnet', message: focus + ' runs on a private network only.' };
    }
    const tooManyPeers = selected.find(scenario => scenario.custom && scenario.peers > 3);
    if (tooManyPeers) return { blocked: true, state: 'blocked', network: 'testnet', mission: tooManyPeers.id,
      message: 'A public testnet mission can use at most three wallets. Edit its budget before running on testnet.' };
    const pluginCap = coveredUnits(this.settings.pluginTnkCap);
    const explore = autopilot && (skipBuiltIns || this.settings.explore);
    if (selected.some(scenario => scenario.custom && coveredUnits(scenario.tnk) > pluginCap)) {
      throw new Error('The custom mission exceeds the configured per-run TNK cap of ' + tnk(pluginCap) + '.');
    }
    const quote = missionQuote(selected, explore ? pluginCap : 0n);
    if (autopilot && spending) {
      // Missions are limited by the daily fee cap and the wallet balance, not by the cumulative manual-write budget.
      const daily = coveredUnits(spending.dailyFeesRemaining);
      const liquid = coveredUnits(balance ?? '0');
      const requested = args.tnk === undefined ? coveredUnits(quote.total) : coveredUnits(args.tnk);
      const available = [coveredUnits(quote.total), requested,
        liquid > fee ? liquid - fee : 0n].reduce((a, b) => a < b ? a : b);
      const debit = daily < fee || available < fee ? 0n : available;
      const fees = [coveredUnits(quote.fees), daily, debit].reduce((a, b) => a < b ? a : b);
      const temporary = coveredUnits(quote.temporary);
      Object.assign(quote, { total: tnk(debit), fees: tnk(fees), temporary: tnk(temporary < debit ? temporary : debit) });
    } else if (args.tnk !== undefined && coveredUnits(args.tnk) < coveredUnits(quote.total)) {
      throw new Error('The selected missions need up to ' + quote.total + ' TNK.');
    }
    return { selected, explore, pluginCap, quote };
  }

  startTestnet(testnet, args, plan, { autopilot = false } = {}) {
    if (this.active) throw new Error('A mission is already running.');
    const { selected, explore, pluginCap, quote } = plan;
    const { confirmTnk, writesPerSecond, seconds, minutes, long, p95Ms, errorPercent } = args;
    if (typeof confirmTnk !== 'string' || coveredUnits(confirmTnk) !== coveredUnits(quote.total)) {
      throw new Error('Confirm ' + quote.total + ' TNK for this public testnet run first.');
    }
    if (long || p95Ms !== undefined || errorPercent !== undefined) throw new Error('These options apply to private performance checks.');
    const rate = writesPerSecond ?? this.settings.testnetWritesPerSecond;
    if (!(typeof rate === 'number' && rate > 0 && rate <= this.settings.testnetWritesPerSecond)) {
      throw new Error('Choose a rate no higher than the configured public testnet submission rate.');
    }
    const scenarioSeconds = scenario => scenario.testnetSeconds?.(testnet.node.config) ?? scenario.seconds;
    const expected = selected.reduce((sum, scenario) => sum + scenarioSeconds(scenario), 0);
    const max = autopilot ? maxAutopilotSeconds : Math.max(maxMissionSeconds, expected);
    const time = timeBudget(seconds, minutes, max, autopilot && explore ? Math.min(max, Math.max(defaultExploreSeconds, expected)) : Math.min(max, expected));
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(time * 1000)]);
    const job = { id: randomUUID(), controller, signal, network: 'testnet', testnet, mission: selected[0]?.id,
      startedAt: new Date().toISOString(), cap: quote.total, remaining: coveredUnits(quote.total), seconds: time,
      deadline: performance.now() + time * 1000,
      ...(autopilot && { phase: selected.length ? 'built-ins' : 'explore', explore, rounds: 0, coverage: savedCoverage(this.results),
        queue: new EventEmitter(), ready: Promise.withResolvers(), pluginCap, autoIssueDailyLimit: this.settings.autoIssueDailyLimit }) };
    this.active = job;
    testnet.receipts = [];
    job.started = testnet.begin(job.id, quote, rate, signal);
    job.done = job.started.then(() => this.#run(job, testnet, selected, { signal, testnet, scenarioSeconds }))
      .finally(async () => {
        if (testnet.writes.mission?.id === job.id) {
          const cleaned = await testnet.clean({ finish: true }).catch(() => false);
          if (!cleaned) job.reason ??= 'return-pending';
        }
        this.#finish(job);
      });
    void job.done.catch(() => {});
    return this.status();
  }

  async #record(result) {
    const results = [result, ...this.results].slice(0, 100);
    await writeJson(this.file, results);
    this.results = results;
  }

  #finish(job) {
    if (job.phase) {
      job.reason ??= job.controller.signal.aborted ? 'stopped' : job.signal.aborted ? 'time-budget' :
        job.budgetReason ?? (job.explore && job.remaining === 0n ? 'tnk-budget' : 'complete');
      job.phase = 'finished';
      this.lastAutopilot = this.#progress(job);
      job.ready.resolve(this.lastAutopilot);
    }
    this.active = null;
  }

  start(network, { id, focus = 'all', seconds, minutes, tnk: amount, writesPerSecond, skipBuiltIns = false, ...options } = {},
    { autopilot = false } = {}) {
    if (this.active) throw new Error('A mission is already running.');
    focus = focusIds.get(focus);
    if (!focus) throw new Error('Choose a listed mission area.');
    if (autopilot && typeof skipBuiltIns !== 'boolean') throw new Error('Set skipBuiltIns to true or false.');
    const exploreOnly = autopilot && skipBuiltIns;
    const custom = this.plugins.entries.get(id);
    const selected = exploreOnly ? [] : custom ? [custom] : scenarios.filter(scenario => id ? scenario.id === id :
      focus === 'all' ? scenario.area !== performanceArea : scenario.area === focus);
    if (!selected.length && !exploreOnly) throw new Error('Choose a listed mission.');
    const performanceRun = !custom && selected[0]?.area === performanceArea;
    const explore = autopilot && (exploreOnly || this.settings.explore);
    if (performanceRun && writesPerSecond !== undefined) throw new Error('Performance checks use the rates defined for each check.');
    if (!performanceRun) {
      if (network) assertPrivate(network.primary);
      if (!custom && !network && !exploreOnly) throw new Error('Start the private network first.');
      if (options.long || options.p95Ms !== undefined || options.errorPercent !== undefined) {
        throw new Error('These options apply to performance checks.');
      }
    }
    if (writesPerSecond === undefined) writesPerSecond = 2;
    if (!Number.isInteger(writesPerSecond) || writesPerSecond < 1 || writesPerSecond > 4) {
      throw new Error('Choose a rate between 1 and 4 submissions per second.');
    }
    if (!performanceRun && !custom && id && selected[0].peers > network.peers) {
      throw new Error('Start a private network with enough funded peers for this mission.');
    }
    const required = totalBudget(selected.filter(scenario => custom || performanceRun || scenario.peers <= network.peers));
    const pluginCap = coveredUnits(this.settings.pluginTnkCap);
    if (custom && required > pluginCap) throw new Error('The plugin requires more than the configured per-run TNK cap of ' + tnk(pluginCap) + '.');
    const requestedCap = amount === undefined ? required + (explore ? pluginCap : 0n) : coveredUnits(amount);
    if (requestedCap < required) throw new Error('The selected missions require a TNK budget of at least ' + tnk(required) + '.');
    const cap = custom ? required : exploreOnly && requestedCap > pluginCap ? pluginCap : requestedCap;
    const performanceConfig = performanceRun ? performanceOptions(options) : null;
    const profile = performanceConfig?.profile;
    const settings = performanceProfiles[profile];
    const missionLimit = profile === 'long' ? maxPerformanceSeconds : custom ? custom.seconds : maxMissionSeconds;
    const maxSeconds = autopilot ? maxAutopilotSeconds : missionLimit;
    const defaultSeconds = explore ? defaultExploreSeconds : Math.min(missionLimit, selected.reduce((sum, entry) =>
      sum + (settings ? settings.seconds[entry.profileIndex] : entry.seconds), 0));
    const time = timeBudget(seconds, minutes, maxSeconds, defaultSeconds);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(time * 1000)]);
    const job = { id: randomUUID(), controller, signal, network: 'private', mission: selected[0]?.id, startedAt: new Date().toISOString(),
      cap: tnk(cap), remaining: cap, seconds: time, deadline: performance.now() + time * 1000, profile,
      ...(autopilot && { phase: exploreOnly ? 'explore' : 'built-ins', explore, rounds: 0, coverage: savedCoverage(this.results),
        queue: new EventEmitter(), ready: Promise.withResolvers(), pluginCap, autoIssueDailyLimit: this.settings.autoIssueDailyLimit }) };
    this.active = job;
    job.done = this.#run(job, network, selected, { signal, writesPerSecond, settings, limits: performanceConfig?.limits })
      .finally(() => this.#finish(job));
    // Lifecycle commands can await the job. A detached run records its terminal result.
    void job.done.catch(() => {});
    return this.status();
  }

  status() {
    const active = this.active;
    if (!active) return null;
    const { id, mission, startedAt, cap, seconds, profile, network } = active;
    return { id, mission, network, startedAt, cap, seconds, ...(profile && { profile }), ...(active.phase && this.#progress(active)) };
  }

  #progress(job) {
    const remainingSeconds = Math.max(0, Math.ceil((job.deadline - performance.now()) / 1000));
    const areas = job.network === 'testnet' ? testAreas.filter(([id]) =>
      scenarios.some(scenario => scenario.testnet && scenario.area === id)) : testAreas;
    const suggestedAreas = [...areas].sort(([a], [b]) => job.coverage[a] - job.coverage[b]).map(([id]) => id);
    const next = job.waiting && !job.signal.aborted
      ? { instruction: explorationSteps, suggestedAreas, pluginTnkCap: tnk(job.remaining < job.pluginCap ? job.remaining : job.pluginCap) }
      : undefined;
    const message = job.testnet && testnetStopMessages[job.reason];
    return { id: job.id, network: job.network, phase: job.phase, rounds: job.rounds, coverage: { ...job.coverage },
      remainingSeconds, remainingTnk: tnk(job.remaining), ...(next && { next }), ...(job.reason && { reason: job.reason }),
      ...(message && { message }) };
  }

  autopilotStatus() {
    return this.active?.phase ? this.#progress(this.active) : this.lastAutopilot;
  }

  waitForAutopilot(job, seconds) {
    const timer = new AbortController();
    const timeout = delay(seconds * 1000, undefined, { signal: timer.signal });
    return Promise.race([job.ready.promise, timeout]).then(progress => progress ?? this.#progress(job))
      .finally(() => timer.abort());
  }

  waitForResult(status, id, previous, seconds) {
    return waitForValue(seconds, () => this.results.find(result => result.mission === id && result.run === status.id && !previous.has(result)));
  }

  queuePlugin({ id, network, seconds, minutes, tnk: amount, writesPerSecond, long, p95Ms, errorPercent }) {
    const job = this.active;
    const plugin = this.plugins.entries.get(id);
    if (!job?.waiting || job.signal.aborted || !plugin) throw new Error('Wait for the running mission to finish.');
    if (job.network === 'testnet' && !plugin.testnet) {
      return { blocked: true, state: 'blocked', network: 'testnet', mission: id, message: plugin.label + ' runs on a private network only.' };
    }
    if (network !== undefined && network !== job.network) throw new Error('Explore uses the running Autopilot network.');
    if (job.testnet) {
      if (plugin.peers > 3) throw new Error('A public testnet mission can use at most three wallets.');
      const allowance = missionAllowance(plugin);
      if (allowance.fees + allowance.temporary > job.remaining || allowance.fees > coveredUnits(job.testnet.writes.mission.feesLeft)) {
        return { blocked: true, state: 'blocked', network: 'testnet', mission: id, message: 'This mission does not fit the remaining public testnet budget.' };
      }
    }
    const required = coveredUnits(plugin.tnk);
    const cap = amount === undefined ? required : coveredUnits(amount);
    if (required > job.pluginCap) throw new Error('The plugin exceeds the configured per-run TNK cap of ' + tnk(job.pluginCap) + '.');
    if (cap < required || required > job.remaining) throw new Error('The plugin does not fit the available TNK budget.');
    if (writesPerSecond !== undefined || long || p95Ms !== undefined || errorPercent !== undefined) {
      throw new Error('Explore uses the running autopilot’s submission rate and the custom mission’s budget.');
    }
    const time = timeBudget(seconds, minutes, plugin.seconds, plugin.seconds);
    job.waiting = false;
    job.mission = id;
    job.queue.emit('plugin', { ...plugin, seconds: time });
    return this.status();
  }

  async stop() {
    const job = this.active;
    if (!job) return { stopped: false };
    job.controller.abort();
    await job.done.catch(error => { if (!job.signal.aborted) throw error; });
    const cleanupPending = Boolean(job.testnet?.writes.mission);
    return { stopped: true, ...(job.testnet && { network: job.network, cleanupPending }),
      ...(cleanupPending && { message: testnetStopMessages['return-pending'] }) };
  }

  async #run(job, network, selected, options) {
    const { signal } = options;
    const rate = { lastWrite: -Infinity };
    const completed = [];
    for (const scenario of selected) {
      const result = await this.#runOne(job, network, scenario, options, rate);
      completed.push(result);
      if (job.coverage && result.state !== 'blocked') job.coverage[scenario.area]++;
      if (signal.aborted || job.reason) break;
    }
    if (!job.explore || job.reason) return completed;
    job.phase = 'explore';
    while (!signal.aborted && !job.reason && job.remaining > 0n) {
      if (job.testnet && (job.remaining < fee || coveredUnits(job.testnet.writes.mission.feesLeft) < fee)) {
        job.reason = job.testnet.writes.feesRemaining < fee ? 'daily-fee-cap' : 'tnk-budget';
        break;
      }
      job.mission = undefined;
      job.waiting = true;
      if (job.rounds === 0) job.ready.resolve(this.#progress(job));
      const [plugin] = await once(job.queue, 'plugin', { signal }).catch(error => {
        if (signal.aborted) return [];
        throw error;
      });
      job.waiting = false;
      if (!plugin) break;
      const result = await this.#runOne(job, network, plugin, { ...options, settings: undefined }, rate);
      completed.push(result);
      job.rounds++;
      if (result.state !== 'blocked') job.coverage[plugin.area]++;
    }
    return completed;
  }

  async #runOne(job, network, scenario, { signal, writesPerSecond, settings, limits, testnet, scenarioSeconds }, rate) {
    job.mission = scenario.id;
    let writes = 0;
    let cost = 0n;
    let evidence;
    let message;
    let state = 'pass';
    const seconds = settings ? settings.seconds[scenario.profileIndex] : scenarioSeconds?.(scenario) ?? scenario.seconds;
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
    let kit;
    const runKey = randomUUID();
    const logs = [];
    const reports = new Map();
    const receiptStart = testnet?.receipts.length;
    const feesBefore = testnet ? coveredUnits(testnet.writes.mission.feesLeft) : 0n;
    const testnetReceipts = () => testnet?.receipts.slice(receiptStart) ?? [];
    const txIds = () => testnetReceipts().map(receipt => receipt.tx);
    let peersReady = false;
    try {
      scenarioSignal.throwIfAborted();
      if (testnet) {
        testnet.assertReady();
        await scenario.testnetReady?.(testnet.node);
        const { fees, temporary } = missionAllowance(scenario);
        if (fees > feesBefore || fees + temporary > job.remaining) {
          job.budgetReason = fees > testnet.writes.feesRemaining ? 'daily-fee-cap' : 'tnk-budget';
          throw new TestnetMissionBlocked('The public testnet TNK or daily fee budget is too low for ' + scenario.label + '.');
        }
        await testnet.preparePeers(scenario.testnetPeers ?? scenario.peers);
        peersReady = true;
      }
      const spend = async (units, { cleanup = false } = {}) => {
        if (writes >= scenario.writes || !testnet && units > job.remaining || cost + units > coveredUnits(scenario.tnk)) {
          throw new Error('The mission reached its transaction budget.');
        }
        if (!settings && !testnet) {
          const wait = rate.lastWrite + 1000 / writesPerSecond - performance.now();
          if (wait > 0) await delay(wait, undefined, { signal: cleanup ? undefined : scenarioSignal });
        }
        if (!cleanup) scenarioSignal.throwIfAborted();
        writes++;
        if (!testnet) job.remaining -= units;
        cost += units;
        rate.lastWrite = performance.now();
      };
      if (settings) {
        fixture = new PrivateNetwork(this.data, await generateWallet(), {
          peers: scenario.peers, funding: '200', rpc: false, ...scenario.networkOptions,
        });
        await fixture.open({ signal: scenarioSignal });
        assertPrivate(fixture.primary);
      }
      const target = fixture ?? network;
      if (scenario.custom) {
        kit = pluginKit(this.data, scenario, { signal: scenarioSignal, spend, logs, testnet,
          report: async ({ title, steps, evidence, security }) => {
            const finding = await this.findings.create({ title, evidence, security, repro: { mission: scenario.id, steps } },
              { customMission: scenario.id, network: job.network, txIds: txIds() });
            reports.set(finding.fingerprint, finding);
            // Explore files a public issue only when a second, separate run reports the same finding again, so a
            // one-off or a mistake in the mission itself stays a local draft.
            const runs = await this.findings.confirmRun(finding.fingerprint, runKey);
            const confirmed = runs >= 2;
            if (job.phase === 'explore' && confirmed && !testnet) await this.findings.enqueueAutomatic(finding, job.autoIssueDailyLimit);
            return { fingerprint: finding.fingerprint, status: finding.status, runs,
              ...(job.phase === 'explore' && !security && !confirmed && {
                note: 'Saved as a draft. It is filed automatically when another run of this mission reports it again.' }) };
          } });
        evidence = await runPlugin(this.data, scenario.plugin.source, { signal: scenarioSignal, dispatch: kit.dispatch });
      } else if (testnet) {
        evidence = await (scenario.runTestnet ?? scenario.run)({ network: testnet, signal: scenarioSignal, spend, artifacts: job.artifacts ??= {} });
      } else evidence = scenario.peers > target.peers
        ? { blocked: true, message: 'Start a private network with ' + scenario.peers + ' funded peers for this mission.' }
        : await scenario.run({ network: target, signal: scenarioSignal, spend, artifacts: this.artifacts,
          settings, limits, profile: job.profile, checkCpu });
      checkCpu(evidence?.childCpuMs);
      scenarioSignal.throwIfAborted();
      if (evidence?.ok === false || evidence?.blocked) {
        state = evidence.blocked ? 'blocked' : 'fail';
        message = evidence.message;
      }
      if (!testnet && scenario.finding && evidence?.publicationRejected) {
        const { title, steps } = scenario.finding;
        const { fingerprint } = await this.findings.create({
          title, repro: { mission: scenario.id, steps }, evidence: JSON.stringify(evidence), security: false,
        });
        evidence.findingFingerprint = fingerprint;
      }
    } catch (error) {
      state = (scenarioSignal.aborted && !cpuLimit.signal.aborted) || error instanceof TestnetMissionBlocked ||
        error instanceof MissionRefusal ? 'blocked' : 'fail';
      message = cpuLimit.signal.aborted ? 'The mission reached its CPU budget.'
        : scenarioSignal.aborted ? 'The mission stopped or reached its time budget.'
        : error instanceof MissionRefusal ? 'Mission error, not a network result: ' + error.message : error.message;
    } finally {
      clearInterval(timer);
      try {
        await kit?.close();
        await fixture?.close();
        if (testnet && peersReady) {
          const cleaned = await testnet.clean({ wait: signal.aborted });
          // An escrow waiting for its refund epoch must not end the run: on the live testnet an epoch can take
          // many minutes. The Challenge refunds it on its own once the epoch is signed.
          if (!cleaned && !(continueAfterCleanup(testnet, signal.aborted))) throw new Error('Still waiting to return testnet TNK.');
          if (!cleaned) message = [message, 'An escrow refund opens at a later epoch; the Challenge returns it automatically.']
            .filter(Boolean).join(' ');
        }
      } catch (error) {
        if (testnet) {
          job.reason = 'return-pending';
          message = [message, 'Testnet TNK return is pending. ' + error.message].filter(Boolean).join(' ');
        } else message = 'The mission network did not close cleanly.';
        if (state === 'pass') state = 'fail';
      }
    }
    if (testnet) {
      cost = feesBefore - coveredUnits(testnet.writes.mission.feesLeft);
      job.remaining -= cost;
      writes = testnetReceipts().length;
      for (const [fingerprint, finding] of reports) {
        const count = await this.findings.confirmRun(fingerprint, runKey, { txIds: txIds() });
        if (job.phase === 'explore' && count >= 2) await this.findings.enqueueAutomatic(finding, job.autoIssueDailyLimit);
      }
    }
    const result = { run: job.id, network: job.network, mission: scenario.id, state, at: new Date().toISOString(), cost: tnk(cost), writes, message, evidence,
      ...(scenario.custom && { plugin: scenario.plugin, logs, reports: [...reports.keys()] }),
      ...(testnet && { txIds: txIds(), receipts: testnetReceipts() }),
      ...(settings && { profile: job.profile, seconds, cpuSeconds, elapsedMs: Math.round(performance.now() - began),
        cpuMs: Math.round(usedCpuMs() + childCpuMs) }) };
    await this.#record(result);
    return result;
  }
}
