import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDir, readJson, writeJson } from './storage.mjs';
import { scenarios } from './scenarios.mjs';
import { msbVersion } from './versions.mjs';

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

function description(finding) {
  return [
    'MSB ' + msbVersion() + ', private Challenge network',
    '## Reproduction', 'Mission: ' + finding.repro.mission, finding.repro.steps,
    '## Evidence', finding.evidence, '<!-- msb-lab:' + finding.fingerprint + ' -->',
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
  };
}

export class Findings {
  #tail = Promise.resolve();
  #submission = Promise.resolve();
  #stopping = false;

  constructor(data, gh = runGh, issueClient = githubIssues(gh)) {
    this.directory = join(data, 'findings');
    this.gh = gh;
    this.issueClient = issueClient;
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
      .map(({ fingerprint, title, security, status, createdAt, url, automatic }) =>
        ({ fingerprint, title, security, status, createdAt, url, ...(automatic && { automatic }) }));
  }

  async show(fingerprint) {
    if (!fingerprintPattern.test(fingerprint)) throw new Error('Choose a valid finding fingerprint.');
    const finding = await readJson(join(this.directory, fingerprint + '.json'));
    if (!finding) throw new Error('Finding not found.');
    return finding;
  }

  create(args, { customMission } = {}) {
    return this.#exclusive(() => this.#create(args, customMission));
  }

  async #create({ title, repro, evidence, security = false }, customMission) {
    title = requiredText(title, 160, 'a title');
    const steps = requiredText(repro?.steps, 8_000, 'reproduction steps');
    evidence = requiredText(evidence, 12_000, 'evidence');
    const mission = repro?.mission;
    if (!(mission === customMission || scenarios.some(item => item.id === mission)) || typeof mission !== 'string' ||
        typeof security !== 'boolean') {
      throw new Error('Choose a private Challenge mission as the reproduction and classify the finding.');
    }
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([title.toLowerCase().replace(/\s+/g, ' '), mission, security])).digest('hex');
    await privateDir(this.directory);
    const file = join(this.directory, fingerprint + '.json');
    const existing = await readJson(file);
    if (existing) return existing;
    const finding = { fingerprint, title, repro: { mission, steps }, evidence, security,
      status: security ? 'private' : 'draft', createdAt: new Date().toISOString() };
    await writeJson(file, finding);
    return finding;
  }

  submit(args, type) {
    return this.#queueSubmission(() => this.#submit(args, type));
  }

  async #submit({ fingerprint, confirmed = false }, type) {
    const finding = await this.show(fingerprint);
    if (finding.security !== (type === 'private')) {
      throw new Error(finding.security ? 'Security findings can only be reported privately.' : 'Use the public issue draft for this finding.');
    }
    if (finding.url || confirmed !== true) {
      return { ...finding, ...(finding.url ? {} : { preview: description(finding), needsConfirmation: true }) };
    }

    let url;
    if (type === 'private') {
      const result = JSON.parse(await this.gh(['api', '--hostname', 'github.com', '--method', 'POST',
        'repos/' + repo + '/security-advisories/reports', '--input', '-'],
      JSON.stringify({ summary: finding.title, description: description(finding) })));
      url = githubUrl(result.html_url, type);
    } else {
      const duplicate = await this.issueClient.find(fingerprint, { state: 'open' });
      const link = duplicate ?? await this.issueClient.create(finding.title, description(finding));
      url = githubUrl(link, type);
    }

    return this.#exclusive(async () => {
      const filed = { ...await this.show(fingerprint), url, status: type === 'private' ? 'private' : 'filed' };
      await writeJson(join(this.directory, fingerprint + '.json'), filed);
      return filed;
    });
  }

  async autoStatus(limit) {
    const day = new Date().toISOString().slice(0, 10);
    const usage = await readJson(this.dailyFile);
    return { limit, used: usage?.day === day ? usage.reserved.length : 0 };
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
      await store({ automatic: { state: 'pending', message: 'Waiting for GitHub issue filing.' } });
      return true;
    });
    if (!pending) return;
    void this.#queueSubmission(async () => {
      finding = await this.show(finding.fingerprint);
      if (finding.url) return finding;
      const draft = (state, message) => store({ automatic: { state, message } });
      if (this.#stopping) return draft('interrupted', 'Draft saved. Automatic filing was interrupted.');
      const available = await Promise.resolve().then(() => this.issueClient.available()).catch(() => false);
      if (!available) return draft('unavailable', 'Draft saved. GitHub CLI is missing or signed out.');
      try {
        const duplicate = await this.issueClient.find(finding.fingerprint, { state: 'all', timeout: 5000 });
        let url = duplicate;
        if (!url) {
          const day = new Date().toISOString().slice(0, 10);
          const usage = await readJson(this.dailyFile);
          const reserved = usage?.day === day ? usage.reserved : [];
          if (reserved.includes(finding.fingerprint)) {
            return draft('unverified', 'Draft saved. An earlier filing attempt could not be verified.');
          }
          if (reserved.length >= limit) return draft('limited', 'Draft saved. The daily automatic issue limit was reached.');
          // A request may create an issue even if the client loses its response.
          await writeJson(this.dailyFile, { day, reserved: [...reserved, finding.fingerprint] });
          url = await this.issueClient.create(finding.title, description(finding), { timeout: 5000 });
        }
        return store({ url: githubUrl(url, 'issue'), status: 'filed', automatic: {
          state: duplicate ? 'duplicate' : 'filed', message: duplicate ? 'Linked the existing issue.' : 'Opened a GitHub issue.',
        } });
      } catch {
        return draft('failed', 'Draft saved. GitHub could not complete automatic filing.');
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
