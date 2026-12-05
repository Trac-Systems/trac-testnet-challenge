import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDir, readJson, writeJson } from './storage.mjs';
import { scenarios } from './scenarios.mjs';
import { msbVersion } from './versions.mjs';
import { filingKey } from './finding-key.mjs';

const repo = 'Trac-Systems/main_settlement_bus';
const root = 'https://github.com/' + repo;
const fingerprintPattern = /^[a-f0-9]{64}$/;

export function runGh(args, input, { timeout = 25_000 } = {}) {
  const env = { ...process.env, GH_PROMPT_DISABLED: '1' };
  for (const key of Object.keys(env)) {
    if (/^(CHALLENGE_|LAB_|GH_TOKEN$|GITHUB_TOKEN$|GH_ENTERPRISE_TOKEN$|GITHUB_ENTERPRISE_TOKEN$|GH_HOST$)/.test(key)) delete env[key];
  }
  return new Promise((resolve, reject) => {
    const child = execFile('gh', args, { env, timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(new Error('GitHub CLI could not complete the request. Check your own GitHub login and repository access.'));
      else resolve(stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function requiredText(value, max, name) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error('Enter ' + name + ' of at most ' + max + ' characters.');
  }
  return value.trim();
}

function reporterLine(address, contact, also = false) {
  const credit = (also ? 'Also reported by ' : 'Reported by ') + address + ' at ' + new Date().toISOString();
  return contact ? credit + '\n\nContact\n\n' + contact.split(/\r\n?|\n/).map(line => '    ' + line).join('\n') : credit;
}

function description(finding, { address, contact } = {}) {
  return [
    'MSB ' + msbVersion() + (finding.network === 'testnet' ? ', public testnet' : ', private Challenge network'),
    '## Reproduction', 'Mission: ' + finding.repro.mission, finding.repro.steps,
    '## Evidence', finding.evidence, ...(finding.txIds?.length ? ['Testnet transactions: ' + finding.txIds.join(', ')] : []), ...(address ? [reporterLine(address, contact)] : []),
    '<!-- msb-lab:' + filingKey(finding) + ' -->',
  ].join('\n\n');
}

function githubUrl(value, type) {
  const relative = typeof value === 'string' && value.startsWith(root + '/') ? value.slice(root.length) : '';
  const path = type === 'issue' ? /^\/issues\/\d+$/ : /^\/security\/advisories\/GHSA-[a-z0-9-]+$/;
  if (!path.test(relative)) throw new Error('GitHub CLI did not return a report link.');
  return value;
}

function githubIssues(gh) {
  return {
    async available() {
      await gh(['auth', 'status', '--hostname', 'github.com'], undefined, { timeout: 5_000 });
      return true;
    },
    async find(fingerprint, { state, timeout } = {}) {
      const issues = JSON.parse(await gh(['issue', 'list', '--repo', 'github.com/' + repo, '--state', state ?? 'all',
        '--search', fingerprint + ' in:body', '--json', 'body,url'], undefined, { timeout }));
      return issues.find(issue => issue.body?.includes('<!-- msb-lab:' + fingerprint + ' -->'))?.url;
    },
    async create(title, body, { timeout } = {}) {
      return (await gh(['issue', 'create', '--repo', 'github.com/' + repo,
        '--title=' + title, '--body-file', '-'], body, { timeout })).trim();
    },
    async comment(url, body, { timeout } = {}) {
      await gh(['issue', 'comment', githubUrl(url, 'issue'), '--body-file', '-'], body, { timeout });
    },
  };
}

export class Findings {
  #tail = Promise.resolve();
  #submission = Promise.resolve();
  #stopping = false;

  constructor(data, gh = runGh, issueClient = githubIssues(gh), submissionContext = () => ({})) {
    this.directory = join(data, 'findings');
    this.issueClient = issueClient;
    this.submissionContext = submissionContext;
    this.dailyFile = join(data, 'automatic-issues.json');
  }

  #exclusive(work) {
    const next = this.#tail.then(work);
    this.#tail = next.catch(() => {});
    return next;
  }

  #queueSubmission(work) {
    const next = this.#submission.then(work);
    this.#submission = next.catch(() => {});
    return next;
  }

  async list() {
    const files = await readdir(this.directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const values = await Promise.all(files.filter(file => file.endsWith('.json') && fingerprintPattern.test(file.slice(0, -5)))
      .map(file => readJson(join(this.directory, file))));
    return values.filter(Boolean).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(({ fingerprint, title, security, status, createdAt, url, address, first, automatic, network, txIds }) =>
        ({ fingerprint, title, security, status, createdAt, url, ...(address && { address, first }), ...(automatic && { automatic }),
          ...(network === 'testnet' && { network, txIds }) }));
  }

  async show(fingerprint) {
    if (!fingerprintPattern.test(fingerprint)) throw new Error('Choose a valid finding fingerprint.');
    const finding = await readJson(join(this.directory, fingerprint + '.json'));
    if (!finding) throw new Error('Finding not found.');
    return finding;
  }

  create(args, { customMission, network = 'private', txIds = [] } = {}) {
    return this.#exclusive(() => this.#create(args, customMission, network, txIds));
  }

  async #create({ title, repro, evidence, security = false }, customMission, network, txIds) {
    title = requiredText(title, 160, 'a title');
    const steps = requiredText(repro?.steps, 8_000, 'reproduction steps');
    evidence = requiredText(evidence, 12_000, 'evidence');
    const mission = repro?.mission;
    if (!(mission === customMission || scenarios.some(item => item.id === mission)) || typeof mission !== 'string' ||
        typeof security !== 'boolean') {
      throw new Error('Choose a Challenge mission as the reproduction and classify the finding.');
    }
    // The local ID covers the whole report: two different bugs with similar titles stay two findings. Only an
    // identical report (same title, mission, steps, evidence and visibility) is the same finding.
    const fingerprint = createHash('sha256').update(JSON.stringify(['challenge-local/v2', title.toLowerCase().replace(/\s+/g, ' '),
      mission, steps, evidence, security, ...(network === 'testnet' ? [network] : [])])).digest('hex');
    await privateDir(this.directory);
    const file = join(this.directory, fingerprint + '.json');
    const existing = await readJson(file);
    if (existing) return existing;
    const finding = { fingerprint, title, repro: { mission, steps }, evidence, security,
      status: security ? 'private' : 'draft', createdAt: new Date().toISOString(),
      ...(network === 'testnet' && { network, txIds: [...new Set(txIds)].filter(id => fingerprintPattern.test(id)).slice(-100) }) };
    await writeJson(file, finding);
    return finding;
  }

  submit(args, type) {
    return this.#queueSubmission(() => this.#submit(args, type));
  }

  async #relayFinding(finding, type, { relay, address, contact }) {
    if (!relay) return;
    try {
      const { url, first } = await relay.finding(address, finding, contact);
      if (typeof first === 'boolean') return { url: githubUrl(url, type), address, first };
    } catch {
      // Public filings can fall back to the issue client. Private filings stay local.
    }
  }

  async #issueFinding(finding, context, duplicate, options) {
    const { address, contact } = context;
    const url = githubUrl(duplicate ?? await this.issueClient.create(finding.title, description(finding, context), options), 'issue');
    if (duplicate && address) await this.issueClient.comment?.(url, reporterLine(address, contact, true), options);
    return { url, ...(address && { address, first: !duplicate }) };
  }

  async #submit({ fingerprint, confirmed = false }, type) {
    const finding = await this.show(fingerprint);
    if (finding.security !== (type === 'private')) {
      throw new Error(finding.security ? 'Security findings can only be reported privately.' : 'Use the public issue draft for this finding.');
    }
    if (finding.url || confirmed !== true) {
      return { ...finding, ...(finding.url ? {} : { preview: description(finding, this.submissionContext()), needsConfirmation: true }) };
    }

    const context = this.submissionContext();
    let result = await this.#relayFinding(finding, type, context);
    if (!result) {
      if (finding.security) return { ...finding, message: 'Private draft saved. The Challenge relay could not file it.' };
      try {
        const duplicate = await this.issueClient.find(filingKey(finding), { state: 'open' });
        result = await this.#issueFinding(finding, context, duplicate);
      } catch {
        return { ...finding, message: 'Draft saved. The relay and GitHub CLI could not file it.' };
      }
    }

    return this.#exclusive(async () => {
      const filed = { ...await this.show(fingerprint), ...result, status: finding.security ? 'private' : 'filed' };
      await writeJson(join(this.directory, fingerprint + '.json'), filed);
      return filed;
    });
  }

  async autoStatus(limit) {
    const day = new Date().toISOString().slice(0, 10);
    const usage = await readJson(this.dailyFile);
    return { limit, used: usage?.day === day ? usage.reserved.length : 0 };
  }

  /** Records that one mission run reported this finding; returns how many separate runs have reported it. */
  confirmRun(fingerprint, run, { txIds = [] } = {}) {
    return this.#exclusive(async () => {
      const file = join(this.directory, fingerprint + '.json');
      const finding = await readJson(file);
      if (!finding) return 0;
      const runs = [...new Set([...(finding.reportRuns ?? []), run])].slice(-10);
      const transactions = finding.network === 'testnet' ? [...new Set([...(finding.txIds ?? []), ...txIds])]
        .filter(id => fingerprintPattern.test(id)).slice(-100) : [];
      if (runs.length !== finding.reportRuns?.length || transactions.length || finding.txIds?.length) {
        await writeJson(file, { ...finding, reportRuns: runs, ...(finding.network === 'testnet' && { txIds: transactions }) });
      }
      return runs.length;
    });
  }

  async enqueueAutomatic(finding, limit) {
    if (finding.security || finding.url) return finding;
    const store = async state => {
      const updated = { ...finding, ...state };
      await writeJson(join(this.directory, finding.fingerprint + '.json'), updated);
      return updated;
    };
    const pending = await this.#exclusive(async () => {
      finding = await this.show(finding.fingerprint);
      if (finding.url || finding.automatic?.state === 'pending') return false;
      await store({ automatic: { state: 'pending', message: 'Waiting for automatic issue filing.' } });
      return true;
    });
    if (!pending) return;
    void this.#queueSubmission(async () => {
      finding = await this.show(finding.fingerprint);
      if (finding.url) return finding;
      const draft = (state, message) => store({ automatic: { state, message } });
      if (this.#stopping) return draft('interrupted', 'Draft saved. Automatic filing was interrupted.');
      let releaseReservation;
      // The relay answers a repeat from the same wallet with the recorded result, so a relay retry is safe and
      // reuses today's reservation. A GitHub CLI retry is not, because an issue may exist that search cannot see yet.
      const reserve = async (retrySafe = false) => {
        const day = new Date().toISOString().slice(0, 10);
        const usage = await readJson(this.dailyFile);
        const reserved = usage?.day === day ? usage.reserved : [];
        if (reserved.includes(finding.fingerprint)) {
          return retrySafe ? undefined : ['unverified', 'Draft saved. An earlier filing attempt could not be verified.'];
        }
        if (reserved.length >= limit) return ['limited', 'Draft saved. The daily automatic issue limit was reached.'];
        // A request may create an issue even if the client loses its response.
        await writeJson(this.dailyFile, { day, reserved: [...reserved, finding.fingerprint] });
        releaseReservation = () => writeJson(this.dailyFile, { day, reserved });
      };
      const filed = async (result, duplicate) => {
        if (duplicate) await releaseReservation?.();
        return store({ ...result, status: 'filed', automatic: {
          state: duplicate ? 'duplicate' : 'filed', message: duplicate ? 'Linked the existing issue.' : 'Filed a GitHub issue.',
        } });
      };
      try {
        const context = this.submissionContext();
        if (context.relay) {
          const blocked = await reserve(true);
          if (blocked) return draft(...blocked);
          const result = await this.#relayFinding(finding, 'issue', context);
          if (result) return await filed(result, !result.first);
        }
        const available = await Promise.resolve().then(() => this.issueClient.available()).catch(() => false);
        if (!available) return draft('unavailable', 'Draft saved. GitHub CLI is missing or signed out.');
        const options = { state: 'all', timeout: 5000 };
        const duplicate = await this.issueClient.find(filingKey(finding), options);
        if (!duplicate && !releaseReservation) {
          const blocked = await reserve();
          if (blocked) return draft(...blocked);
        }
        return await filed(await this.#issueFinding(finding, context, duplicate, options), Boolean(duplicate));
      } catch {
        return draft('failed', 'Draft saved. Automatic filing could not be completed.');
      }
    }).catch(() => {});
  }

  async recoverAutomatic() {
    for (const finding of await this.list()) {
      if (finding.status !== 'draft' || finding.automatic?.state !== 'pending') continue;
      const full = await this.show(finding.fingerprint);
      await writeJson(join(this.directory, finding.fingerprint + '.json'), { ...full, automatic: {
        state: 'interrupted', message: 'Draft saved. Automatic filing was interrupted.',
      } });
    }
  }

  async close() {
    this.#stopping = true;
    await this.#submission;
  }
}
