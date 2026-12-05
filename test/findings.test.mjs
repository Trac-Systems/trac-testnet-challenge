import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { filingKey } from '../src/finding-key.mjs';
import { Findings } from '../src/findings.mjs';
import { waitFor } from '../src/rails.mjs';
import { scratchDirectory } from './helpers.mjs';

const repoUrl = 'https://github.com/Trac-Systems/main_settlement_bus';
const repro = { mission: 'epochs', steps: 'Run the epoch mission on four private nodes.' };
const draft = { title: 'Epoch progress mismatch in a test run', evidence: 'The mission stopped before reaching the next epoch.', repro };

test('issue drafts require a repro and owner confirmation, dedupe, and record submitted links', async t => {
  const data = await scratchDirectory(t);
  const commands = [];
  const findings = new Findings(data, async (args, input) => {
    commands.push({ args, input });
    return args[1] === 'list' ? '[]' : repoUrl + '/issues/12\n';
  });
  await assert.rejects(findings.create({ ...draft, repro: null }), /reproduction steps/);
  const finding = await findings.create(draft);
  assert.equal(finding.status, 'draft');
  assert.equal((await findings.create(draft)).fingerprint, finding.fingerprint);
  assert.equal((await stat(join(data, 'findings', finding.fingerprint + '.json'))).mode & 0o777, 0o600);
  assert.match((await findings.submit(finding, 'issue')).preview, /Run the epoch mission/);
  assert.equal(commands.length, 0);

  const submitted = await findings.submit({ fingerprint: finding.fingerprint, confirmed: true }, 'issue');
  assert.equal(submitted.status, 'filed');
  assert.equal(submitted.url, repoUrl + '/issues/12');
  assert.equal(commands.length, 2);
  assert.equal(commands[1].args.at(-1), '-');
  assert.ok(commands[1].input.includes('<!-- msb-lab:' + filingKey(finding) + ' -->'));
  await findings.submit({ fingerprint: finding.fingerprint, confirmed: true }, 'issue');
  assert.equal(commands.length, 2);
  assert.equal((await findings.list())[0].status, 'filed');
});

test('an open issue is reused and security findings go only to the relay', async t => {
  const calls = [];
  const data = await scratchDirectory(t);
  const address = 'testtrac1wallet';
  const url = repoUrl + '/security/advisories/GHSA-1234-abcd-5678';
  const relayCalls = [];
  const relay = { async finding(reporter, finding) {
    relayCalls.push([reporter, finding.security]);
    if (!finding.security) throw new Error('Public relay unavailable');
    return { url, first: false };
  } };
  const findings = new Findings(data, async (args, input) => {
    calls.push({ args, input });
    if (args[1] === 'comment') return '';
    const [fingerprint] = args[args.indexOf('--search') + 1].split(' ');
    return JSON.stringify([{ body: '<!-- msb-lab:' + fingerprint + ' -->', url: repoUrl + '/issues/1' }]);
  }, undefined, () => ({ relay, address }));
  const publicFinding = await findings.create(draft);
  assert.equal((await findings.submit({ ...publicFinding, confirmed: true }, 'issue')).url, repoUrl + '/issues/1');
  assert.equal(calls.length, 2);
  assert.match(calls[1].input, /Also reported by testtrac1wallet/);

  const privateFinding = await findings.create({ ...draft, security: true });
  await assert.rejects(findings.submit({ ...privateFinding, confirmed: true }, 'issue'), /only be reported privately/);
  assert.equal((await findings.submit(privateFinding, 'private')).needsConfirmation, true);
  assert.deepEqual(relayCalls, [[address, false]]);
  const submitted = await findings.submit({ ...privateFinding, confirmed: true }, 'private');
  assert.equal(submitted.status, 'private');
  assert.deepEqual({ url: submitted.url, first: submitted.first, address: submitted.address }, { url, first: false, address });
  assert.equal(calls.length, 2);
  assert.deepEqual(relayCalls, [[address, false], [address, true]]);
});

test('automatic issues reuse matches, persist the three-per-day cap, and leave private reports private', async t => {
  const data = await scratchDirectory(t);
  const events = [];
  let duplicateFingerprint;
  let signedIn = true;
  const gh = async () => assert.fail('Only the fake issue client should be called.');
  const issueClient = {
    available: async () => signedIn,
    find: async (fingerprint, options) => {
      assert.equal(options.state, 'all');
      events.push(['find', fingerprint]);
      return fingerprint === duplicateFingerprint ? repoUrl + '/issues/13' : undefined;
    },
    create: async (title, body) => {
      events.push(['create', title, body]);
      return repoUrl + '/issues/' + (20 + events.length);
    },
  };
  let findings = new Findings(data, gh, issueClient);
  const auto = async finding => {
    await findings.enqueueAutomatic(finding, 3);
    return waitFor('automatic issue status', async () => {
      const saved = await findings.show(finding.fingerprint);
      return saved.automatic?.state !== 'pending' && saved;
    });
  };
  const duplicate = await findings.create(draft);
  duplicateFingerprint = filingKey(duplicate);
  const linked = await auto(duplicate);
  assert.equal(linked.automatic.state, 'duplicate');
  assert.equal(linked.url, repoUrl + '/issues/13');
  assert.deepEqual(await findings.autoStatus(3), { limit: 3, used: 0 });
  for (let index = 0; index < 3; index++) {
    const finding = await findings.create({ ...draft, title: draft.title + ' ' + index });
    const submitted = await auto(finding);
    assert.equal(submitted.status, 'filed');
    assert.match(events.at(-1)[2], new RegExp('msb-lab:' + filingKey(finding)));
  }
  await findings.close();
  findings = new Findings(data, gh, issueClient);
  const fourth = await findings.create({ ...draft, title: 'Fourth report today' });
  const limited = await auto(fourth);
  assert.equal(limited.status, 'draft');
  assert.equal(limited.automatic.state, 'limited');
  assert.deepEqual(await findings.autoStatus(3), { limit: 3, used: 3 });
  assert.equal(events.filter(([name]) => name === 'create').length, 3);

  const before = events.length;
  const privateReport = await findings.create({ ...draft, security: true });
  const keptPrivate = await auto(privateReport);
  assert.deepEqual(keptPrivate, privateReport);
  assert.equal(events.length, before);
  assert.equal((await findings.submit(privateReport, 'private')).needsConfirmation, true);

  signedIn = false;
  const offline = await findings.create({ ...draft, title: 'Report without a GitHub login' });
  const saved = await auto(offline);
  assert.equal(saved.status, 'draft');
  assert.equal(saved.automatic.state, 'unavailable');
  assert.match(saved.automatic.message, /GitHub CLI is missing or signed out/);
  assert.equal(events.length, before);
  await findings.close();
});

test('an automatic relay filing that failed is retried through the relay instead of reading as unverified', async t => {
  const data = await scratchDirectory(t);
  const address = 'testtrac1example';
  let relayUp = false;
  const relay = { async finding(reporter, finding) {
    if (!relayUp) throw new Error('Relay unavailable');
    return { url: repoUrl + '/issues/31', first: true };
  } };
  const issueClient = { available: async () => false, find: async () => assert.fail('GitHub CLI is signed out.') };
  const findings = new Findings(data, undefined, issueClient, () => ({ relay, address }));
  const auto = async finding => {
    await findings.enqueueAutomatic(finding, 3);
    return waitFor('automatic issue status', async () => {
      const saved = await findings.show(finding.fingerprint);
      return saved.automatic?.state !== 'pending' && saved;
    });
  };
  const finding = await findings.create(draft);
  assert.equal((await auto(finding)).automatic.state, 'unavailable');
  relayUp = true;
  const filed = await auto(finding);
  assert.equal(filed.automatic.state, 'filed');
  assert.equal(filed.url, repoUrl + '/issues/31');
  assert.equal(filed.address, address);
  assert.deepEqual(await findings.autoStatus(3), { limit: 3, used: 1 });
  await findings.close();
});

test('two different reports with the same title stay two findings; only an identical report is the same one', async t => {
  const data = await scratchDirectory(t);
  const findings = new Findings(data, async () => assert.fail('no GitHub CLI calls'));
  const one = await findings.create({ title: '  HTLC   Refund  Bug ', repro: { mission: 'epochs', steps: 'STEP-SET-ONE' }, evidence: 'EVIDENCE-ONE' });
  const two = await findings.create({ title: 'htlc refund bug', repro: { mission: 'epochs', steps: 'STEP-SET-TWO' }, evidence: 'EVIDENCE-TWO' });
  assert.notEqual(two.fingerprint, one.fingerprint);
  assert.equal(two.evidence, 'EVIDENCE-TWO');
  assert.equal((await findings.list()).length, 2);
  const again = await findings.create({ title: 'HTLC refund bug', repro: { mission: 'epochs', steps: 'STEP-SET-ONE' }, evidence: 'EVIDENCE-ONE' });
  assert.equal(again.fingerprint, one.fingerprint);
  assert.notEqual(filingKey(one), filingKey(two));
});
