import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cp, mkdir, readFile } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { importHub } from './hub-repo.mjs';

const { hubPaths } = await importHub('src/paths.mjs');
const { api, location, ok, post } = await importHub('test/helpers/page-fixture.mjs');
const { bin, eventually, temporary } = await importHub('test/support.mjs');
const { call, checkedRun, directClient, hubCall, toolDefinitions } = await importHub('test/real/support.mjs');

const id = 'trac-testnet-challenge';
const appApiPath = '/api/app/' + id;
const missionIds = ['endpoints', 'epochs', 'htlc-claim', 'htlc-refund', 'transfers'];
const excluded = new Set(['.git', '.ref', '.tmp', 'hub', 'node_modules', join('test', 'hub')]);

async function captureOverview(page) {
  const { PW_CORE, PW_CHROME } = process.env;
  assert.ok(PW_CORE && PW_CHROME && basename(PW_CHROME) === 'chrome-headless-shell',
    'Set PW_CORE and PW_CHROME to capture the Overview with Chrome Headless Shell.');
  const { chromium } = createRequire(import.meta.url)(PW_CORE);
  const browser = await chromium.launch({ executablePath: PW_CHROME, headless: true });
  try {
    const tab = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
    const errors = [];
    tab.on('pageerror', error => errors.push(error.message));
    await tab.addInitScript(() => localStorage.setItem('agent-hub.theme', 'dark'));
    try { await tab.goto(page.origin + '/#t=' + page.token); }
    catch { assert.fail('Chrome could not open the local Hub page.'); }
    await tab.waitForSelector('.app');
    await tab.evaluate(appId => { location.hash = '#/app/' + appId; }, id);
    await tab.locator('#tab-overview[aria-selected="true"]').waitFor();
    await tab.getByRole('button', { name: 'Create wallet', exact: true }).waitFor();
    await tab.getByRole('heading', { name: 'Test areas', exact: true }).waitFor();
    await tab.getByRole('heading', { name: 'Autopilot', exact: true }).waitFor();
    await tab.evaluate(() => document.fonts.ready.then(() => undefined));
    assert.equal(await tab.locator('html').getAttribute('data-theme'), 'dark');
    assert.ok(!tab.url().includes(page.token));
    assert.deepEqual(errors, []);
    await tab.screenshot({ path: fileURLToPath(new URL('../../hub/reports/lab-in-hub.png', import.meta.url)) });
  } finally { await browser.close(); }
}

function normalizedMission({ mission, state, cost, writes, evidence, message }) {
  const { tx, self, lockId, refundEpoch, elapsedMs, start, next, rows, ...stable } = evidence ?? {};
  const summary = { ...stable };
  for (const hash of [tx, self, lockId]) if (hash !== undefined) assert.match(hash, /^[a-f0-9]{64}$/);
  if (refundEpoch !== undefined) assert.match(refundEpoch, /^\d+$/);
  if (start !== undefined) {
    assert.ok(elapsedMs > 0);
    summary.advance = String(BigInt(next) - BigInt(start));
  }
  if (rows) summary.rows = rows.map(row => ({ ...row, endpoint: row.endpoint
    .replace(/\/(?:[a-f0-9]{64}|testtrac1[a-z0-9]{58})(?=\/|$)/g, '/:id')
    .replace(/\/tx-hashes\/\d+\/\d+$/, '/tx-hashes/:start/:end') }));
  return { mission, state, cost, writes, message, evidence: shape(summary) };
}

// Two independent private networks produce different hashes, epochs, ledger lengths and timings. Compare the
// evidence's structure and every value that is not run-specific (keys ending in Epoch or Length are run-specific).
const volatile = new Set(['hash', 'epoch', 'signed', 'confirmed', 'length', 'at', 'timestamp', 'ms', 'p50', 'p95', 'gapMs']);
function shape(value, key = '') {
  if (Array.isArray(value)) return value.map(item => shape(item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v, k)]));
  if (volatile.has(key) || /(Epoch|Length)$/.test(key) || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return typeof value;
  return value;
}

// Every private check runs. On MSB beta.5 one result is expected and must match on both sides: subnets wait for
// the trac-peer beta, which the Challenge only loads from CHALLENGE_TRAC_PEER_DIR.
const expectedNonPass = [['subnet-deploy', 'blocked']];

async function runMissions(client, challengeCall) {
  const options = { seconds: 300, tnk: '5' };
  const job = await challengeCall(client, 'challenge_autopilot', options);
  assert.equal(Number(job.cap), Number(options.tnk));
  assert.equal(job.seconds, options.seconds);
  await eventually(async () => !(await challengeCall(client, 'challenge_status')).active, 'Autopilot did not finish.', 330_000);
  const { results } = await challengeCall(client, 'challenge_missions_list');
  const ordered = results.filter(row => row.run === job.id).sort((a, b) => a.mission.localeCompare(b.mission));
  for (const id of missionIds) assert.ok(ordered.some(row => row.mission === id), 'Missing mission ' + id);
  assert.deepEqual(ordered.filter(row => row.state !== 'pass').map(row => [row.mission, row.state]), expectedNonPass);
  return ordered.map(normalizedMission);
}

test('Challenge installs through review, starts through the page and matches standalone MCP', {
  skip: process.env.AGENT_HUB_CHALLENGE_E2E !== '1' && 'Set AGENT_HUB_CHALLENGE_E2E=1 to test the local Challenge release.',
  timeout: 900_000,
}, async t => {
  const { home, cleanup } = await temporary(t);
  const paths = hubPaths(join(home, 'hub'));
  const userHome = join(home, 'isolated-user');
  const data = join(userHome, '.trac-testnet-challenge');
  const standaloneData = join(userHome, 'standalone-challenge');
  const repo = resolve(process.env.AGENT_HUB_CHALLENGE_REPO ?? fileURLToPath(new URL('../../', import.meta.url)));
  const source = join(home, 'release');
  await mkdir(userHome, { mode: 0o700 });
  await cp(repo, source, { recursive: true, filter: file => !excluded.has(relative(repo, file)) });
  const env = { HOME: userHome, USERPROFILE: userHome, AGENT_HUB_HOME: paths.home, PATH: process.env.PATH ?? '',
    TMPDIR: userHome, TMP: userHome, TEMP: userHome };
  const cli = command => checkedRun([process.execPath, bin, command], { env, timeoutMs: 45_000 }, 'AgentHub ' + command);
  cleanup.push(() => cli('stop'));
  await cli('start');
  const page = await location(paths);
  const hub = new Client({ name: 'Challenge parity', version: '1.0.0' });
  cleanup.push(() => hub.close());
  await hub.connect(new StdioClientTransport({ command: process.execPath, args: [bin, 'mcp'], env, stderr: 'ignore' }),
    { timeout: 15_000 });

  const plan = await hubCall(hub, 'hub_install_plan', { ref: 'local:' + source }, 240_000);
  assert.equal(plan.trust, 'community');
  assert.deepEqual(plan.manifest.source, { type: 'local', path: source });
  const registry = JSON.parse(await readFile(new URL('../../hub/manifest.json', import.meta.url)));
  assert.deepEqual({ ...registry, source: plan.manifest.source, publisher: undefined, homepage: undefined },
    { ...plan.manifest, publisher: undefined, homepage: undefined });
  const { stagingId } = plan;
  const scanPath = '/api/installs/' + stagingId;
  const confirmPath = scanPath + '/confirm';
  const confirm = acceptWarnings => api(page, confirmPath, { method: 'POST', data: { acceptWarnings } });
  assert.equal((await confirm(true)).status, 409);
  const scan = await hubCall(hub, 'hub_security_scan', { stagingId }, 120_000);
  assert.equal((await confirm(true)).status, 409);
  t.diagnostic(`Scan: ${scan.counts.fail} failures, ${scan.counts.warn} warnings and ${scan.counts.info} notes.`);
  const reviewFindings = [];
  for (const rule of new Set(scan.groups.filter(group => group.severity !== 'info').map(group => group.rule))) {
    let page = 1;
    while (page) {
      const findings = await hubCall(hub, 'hub_security_scan', { stagingId, rule, page });
      reviewFindings.push(...findings.findings.filter(item => item.severity !== 'info'));
      page = findings.nextPage;
    }
  }
  for (const group of scan.groups.filter(group => group.severity !== 'info')) {
    t.diagnostic(`${group.rule} (${group.count}): ${group.examples.map(item => item.file + ':' + item.line).join(', ')}`);
  }
  for (const item of reviewFindings.filter(item => ['SEC-OSV-HIGH', 'SEC-SCAN-UNAVAILABLE'].includes(item.rule))) {
    t.diagnostic(item.rule + ': ' + item.evidence);
  }
  if (scan.status === 'fail') {
    assert.fail(reviewFindings.filter(item => item.severity === 'fail')
      .map(item => [item.rule, item.file, item.line, item.evidence].join(' ')).join('\n'));
  }
  const byRule = new Map(reviewFindings.map(item => [item.rule, item]));
  await hubCall(hub, 'hub_submit_review', { stagingId, review: {
    verdict: scan.status,
    summary: 'Reviewed Challenge runtime entry points, the private network and reader restrictions, dependency hooks and scan warnings.',
    checked: ['Challenge manifest and runtime entry points', ...byRule.keys()],
    findings: [...byRule.values()].map(({ severity, file, line, rule, evidence }) => ({ severity, file, line, rule, evidence })),
  } });
  assert.equal((await ok(page, scanPath)).ready, true);
  if (scan.status === 'warn') assert.equal((await confirm(false)).status, 409);
  await post(page, confirmPath, { acceptWarnings: true });
  await eventually(async () => {
    const stage = await ok(page, scanPath);
    if (stage.step === 'failed') throw new Error(stage.message);
    return stage.step === 'done';
  }, 'The page did not finish installing the Challenge.', 120_000);
  assert.equal((await ok(page, appApiPath)).dataDir, data);
  assert.equal((await hubCall(hub, 'hub_stop', { id }, 60_000)).running, false);
  await post(page, appApiPath + '/start');
  await eventually(async () => (await ok(page, appApiPath)).running, 'The Hub did not start the Challenge.', 25_000);
  const installed = JSON.parse(await readFile(paths.state)).apps[id];

  const challengeCli = (directory, ...args) => checkedRun([process.execPath, join(installed.app, 'bin/challenge.mjs'), ...args, '--data', directory],
    { env, cwd: installed.app, timeoutMs: 45_000 }, 'Challenge ' + args.join(' ')).then(JSON.parse);
  cleanup.push(() => challengeCli(standaloneData, 'stop'));
  // Test the Hub's setup screen and private missions without connecting a public wallet.
  await challengeCli(standaloneData, 'wallet', 'create');
  assert.equal((await challengeCli(standaloneData, 'start')).running, true);
  const direct = await directClient({ ...installed, data: standaloneData });
  cleanup.push(() => direct.close());
  const inventory = JSON.parse(await readFile(new URL('../../hub/parity.json', import.meta.url)));
  await toolDefinitions(t, direct, hub, installed.manifest, inventory);
  const invoked = new Set();
  const challengeCall = async (client, name, args, timeout) => {
    const result = await call(client, name, args, timeout);
    assert.ok(!result.isError, name + ' failed: ' + result.content[0].text);
    invoked.add(name);
    return JSON.parse(result.content[0].text);
  };
  const clients = [hub, direct];
  await Promise.all(clients.map(async client => {
    const network = await challengeCall(client, 'challenge_network_up', { peers: 4 }, 150_000);
    assert.equal(network.nodes, 5);
    assert.deepEqual(await challengeCall(client, 'challenge_network_status'), network);
    assert.equal((await challengeCall(client, 'challenge_wallet')).balance, client === hub ? null : '20');
    const node = await challengeCall(client, 'challenge_node_status');
    if (client === hub) {
      assert.equal(node.testnetSession, 'setup');
      assert.equal(node.rpc, undefined);
      const health = await fetch(network.rpc + '/v1/health', { signal: AbortSignal.timeout(5_000) });
      assert.deepEqual(await health.json(), { ok: true });
    } else assert.ok(node.signed > 0 && node.peers > 0);
  }));
  const [viaHub, standalone] = await Promise.all(clients.map(client => runMissions(client, challengeCall)));
  assert.deepEqual(viaHub, standalone);
  t.diagnostic('Five nodes per run. Both runs passed ' + viaHub.map(row => row.mission + ' (' + row.cost + ' TNK)').join(', ') + '.');

  const detail = await ok(page, appApiPath);
  const state = (await ok(page, '/api/state')).apps.find(app => app.id === id);
  assert.deepEqual(detail.tabs, registry.tabs);
  assert.deepEqual(state.tabs, detail.tabs);
  const isFundedDeposit = panel => panel.title === 'Deposit TNK' && panel.type === 'kv';
  const layout = detail.panels.map(({ data, ...layout }) => layout);
  assert.deepEqual(state.panels.filter(panel => !isFundedDeposit(panel)), layout);
  assert.ok(!layout.some(isFundedDeposit));
  const expected = registry.panels.filter(panel => !isFundedDeposit(panel));
  assert.equal(detail.running, true);
  assert.equal(detail.status.privateNetwork.nodes, 5);
  assert.equal(detail.panels.length, expected.length);
  assert.deepEqual(detail.panels.map(({ title, tab, wide }) => ({ title, tab, wide })),
    expected.map(({ title, tab, wide }) => ({ title, tab, wide })));
  const checks = detail.panels.find(panel => panel.type === 'checks').data.items;
  // Transactions, HTLC, epochs, endpoints and network pass; subnets wait for the trac-peer beta.
  assert.deepEqual(checks.filter(item => item.state === 'pass').map(item => item.id ?? item.label).length, 5);
  const deposit = detail.panels.find(panel => panel.title === 'Deposit TNK');
  assert.match(deposit.data.text, /no wallet yet/);
  assert.equal(deposit.data.action.tool, 'challenge_wallet_create');
  assert.equal(detail.panels.find(panel => panel.title === 'Your node').data.items.find(item => item.label === 'Peers').value,
    detail.status.peers);
  if (process.env.AGENT_HUB_CHALLENGE_SCREENSHOT === '1') await captureOverview(page);
  for (const client of clients) assert.deepEqual(await challengeCall(client, 'challenge_network_down'), { running: false, nodes: 0 });
  assert.deepEqual([...invoked].sort(), Object.keys(inventory.tools).filter(name => inventory.tools[name].invoked).sort());
  assert.equal((await hubCall(hub, 'hub_stop', { id }, 60_000)).running, false);
  assert.equal((await challengeCli(standaloneData, 'stop')).running, false);
});
