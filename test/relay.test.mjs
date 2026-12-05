import assert from 'node:assert/strict';
import test from 'node:test';
import { Challenge } from '../src/challenge.mjs';
import { Findings } from '../src/findings.mjs';
import { waitFor } from '../src/rails.mjs';
import { createRelay, RELAY } from '../src/relay.mjs';
import { filingKey, findingKey } from '../src/finding-key.mjs';
import { findingKey as relayFindingKey } from '../relay/challenge.mjs';
import { readJson } from '../src/storage.mjs';
import { challengeVersion } from '../src/versions.mjs';
import { WalletStore } from '../src/wallet.mjs';
import { fileWhitelistRequest } from '../src/whitelist-requests.mjs';
import { scratchDirectory } from './helpers.mjs';

const whitelistUrl = 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/8';
const issueUrl = 'https://github.com/Trac-Systems/main_settlement_bus/issues/8';
const now = Date.parse('2026-12-01T10:00:00.000Z');
const draft = { title: 'Functional test failed', repro: { steps: 'Run the epoch check.', mission: 'epochs' },
  evidence: 'Observed a mismatch.' };

function fakeRelay(wallet, respond) {
  return createRelay({ loadWallet: async () => wallet, now: () => now, fetch: async (target, options) => {
    const route = target === RELAY + '/challenge/whitelist' ? 'whitelist' : 'finding';
    assert.equal(target, RELAY + '/challenge/' + route);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    const { signature, ...body } = JSON.parse(options.body);
    const keys = [...new Set([...Object.keys(body), 'mission', 'steps'])].sort();
    const message = Buffer.from('trac-testnet-challenge/' + route + '/v1\n' + JSON.stringify(body, keys), 'utf8');
    assert.ok(wallet.verify(Buffer.from(signature, 'hex'), message));
    assert.equal(body.address, wallet.address);
    assert.equal(body.publicKey, Buffer.from(wallet.publicKey).toString('hex'));
    assert.equal(body.signedAt, new Date(now).toISOString());
    assert.equal(body.version, challengeVersion());
    return respond(route, body);
  } });
}

async function savedWallet(data) {
  const store = new WalletStore(data);
  await store.create();
  return store.load();
}

test('wallet-signed whitelisting saves the v2 request and automatic join consent', async t => {
  const data = await scratchDirectory(t);
  const wallet = await savedWallet(data);
  const events = [];
  const relay = fakeRelay(wallet, (route, body) => {
    events.push(route);
    assert.deepEqual(Object.keys(body).sort(), ['address', 'publicKey', 'signedAt', 'version']);
    return Response.json({ url: whitelistUrl });
  });
  const challenge = new Challenge(data, 'testnet', {
    relay,
    gh: async () => { events.push('gh'); throw new Error('No GitHub login.'); },
    assertTestnetNetwork: () => {},
    openTestnetWallet: async (_, sessionWallet) => ({
      node: { wallet: sessionWallet, state: { getNodeEntry: async () => null } },
      close: async () => {},
    }),
  });
  t.after(() => challenge.close());
  await challenge.start();
  const args = { confirmTnk: '0.33' };
  const filed = await challenge.call('request_whitelist', args);
  assert.equal(filed.url, whitelistUrl);
  const stored = await readJson(challenge.testnetWhitelist);
  assert.deepEqual(stored, { version: 2, address: wallet.address, network: 'testnet', requestedAt: filed.requestedAt,
    url: whitelistUrl, joinWhenWhitelisted: true, confirmTnk: '0.33' });
  assert.equal((await challenge.call('request_whitelist', args)).requestedAt, filed.requestedAt);
  assert.deepEqual(events, ['whitelist']);
});

test('whitelisting falls back from the relay to GitHub CLI and then the prefilled link', async t => {
  const wallet = await savedWallet(await scratchDirectory(t));
  for (const status of [0, 503, 429]) {
    const events = [];
    const relay = fakeRelay(wallet, route => {
      events.push(route);
      if (!status) throw new Error('Network unavailable');
      return Response.json({}, { status });
    });
    const cli = {
      async available() { events.push('auth'); return true; },
      async find() { events.push('find'); },
      async create() {
        events.push('create');
        if (status === 503) return whitelistUrl;
        throw new Error('GitHub API unavailable');
      },
    };
    const result = await fileWhitelistRequest(cli, wallet.address, relay);
    assert.deepEqual(events, ['whitelist', 'auth', 'find', 'create']);
    if (status === 503) assert.deepEqual(result, { filed: true, url: whitelistUrl });
    else {
      assert.equal(result.filed, false);
      assert.ok(new URL(result.link).searchParams.get('body').includes('<!-- challenge-whitelist:' + wallet.address + ' -->'));
    }
  }
});

test('findings submit with wallet address and optional contact and record the relay credit', async t => {
  const data = await scratchDirectory(t);
  const wallet = await savedWallet(data);
  const sent = [];
  const relay = fakeRelay(wallet, (route, body) => {
    sent.push({ route, body });
    return Response.json({ url: issueUrl, first: false });
  });
  const challenge = new Challenge(data, 'private', { relay, gh: async () => { sent.push('gh'); } });
  t.after(() => challenge.close());
  await challenge.start();
  assert.equal((await challenge.call('mission_settings')).contact, '');
  await assert.rejects(challenge.call('mission_settings', { contact: 'a'.repeat(101) }), /at most 100/);
  const contact = 'tester@example.test';
  await challenge.call('mission_settings', { contact });
  const { fingerprint } = await challenge.call('finding_create', draft);
  const confirmed = { fingerprint, confirmed: true };
  const filed = await challenge.call('finding_file', confirmed);
  assert.equal(filed.first, false);
  assert.equal(filed.address, wallet.address);
  assert.equal(filed.url, issueUrl);
  const [listed] = (await challenge.call('findings')).items;
  assert.equal(listed.address, wallet.address);
  assert.equal(listed.first, false);
  assert.equal((await challenge.call('finding_file', confirmed)).url, issueUrl);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].route, 'finding');
  assert.equal(sent[0].body.contact, contact);
  assert.equal(sent[0].body.fingerprint, filingKey(await challenge.findings.show(fingerprint)));
  assert.deepEqual(sent[0].body.repro, draft.repro);
  assert.equal((await readJson(challenge.missions.settingsFile)).contact, contact);
});

test('an unavailable relay leaves private findings local and public drafts survive both failures', async t => {
  const data = await scratchDirectory(t);
  const wallet = await savedWallet(data);
  const calls = [];
  const relay = fakeRelay(wallet, (route, body) => {
    calls.push({ route, security: body.security, hasContact: Object.hasOwn(body, 'contact') });
    return Response.json({}, { status: 503 });
  });
  const challenge = new Challenge(data, 'private', { relay, gh: async () => {
    calls.push('gh');
    throw new Error('No GitHub login.');
  } });
  t.after(() => challenge.close());
  await challenge.start();
  const privateFinding = await challenge.call('finding_create', { ...draft, security: true });
  const privateResult = await challenge.call('finding_report_private', { ...privateFinding, confirmed: true });
  assert.equal(privateResult.status, 'private');
  assert.equal(privateResult.url, undefined);
  assert.deepEqual(calls, [{ route: 'finding', security: true, hasContact: false }]);
  assert.deepEqual(await challenge.call('finding_show', privateFinding), privateFinding);

  const publicFinding = await challenge.call('finding_create', draft);
  const publicResult = await challenge.call('finding_file', { ...publicFinding, confirmed: true });
  assert.equal(publicResult.status, 'draft');
  assert.equal(publicResult.url, undefined);
  assert.deepEqual(calls.slice(1), [{ route: 'finding', security: false, hasContact: false }, 'gh']);
  assert.deepEqual(await challenge.call('finding_show', publicFinding), publicFinding);
});

test('automatic finding relay uses the persisted cap and leaves security findings local', async t => {
  const data = await scratchDirectory(t);
  const wallet = await savedWallet(data);
  const events = [];
  const relay = fakeRelay(wallet, (_, body) => {
    events.push(body.fingerprint);
    return Response.json({ url: issueUrl, first: !body.title.includes('Existing') });
  });
  const open = () => new Findings(data, undefined, { available: async () => { events.push('gh'); return false; } },
    () => ({ relay, address: wallet.address }));
  const file = async (findings, entry) => {
    await findings.enqueueAutomatic(entry, 1);
    return waitFor('automatic relay to finish', async () => {
      const current = await findings.show(entry.fingerprint);
      return current.automatic?.state !== 'pending' && current;
    });
  };
  const findings = open();
  const duplicate = await findings.create({ ...draft, title: 'Existing report' });
  assert.equal((await file(findings, duplicate)).first, false);
  assert.deepEqual(await findings.autoStatus(1), { limit: 1, used: 0 });
  const fresh = await findings.create(draft);
  assert.equal((await file(findings, fresh)).first, true);
  await findings.close();

  const reopened = open();
  t.after(() => reopened.close());
  const later = await reopened.create({ ...draft, title: 'Next report' });
  assert.equal((await file(reopened, later)).automatic.state, 'limited');
  const security = await reopened.create({ ...draft, security: true });
  assert.deepEqual(await file(reopened, security), security);
  assert.deepEqual(events, [filingKey(duplicate), filingKey(fresh)]);
});

test('the app and the relay compute the same finding key over what is filed', () => {
  const cases = [
    { title: 'Functional test failed', repro: { mission: 'epochs', steps: 'Run the epoch check.' }, evidence: 'Observed a mismatch.' },
    { title: '  HTLC   Refund  Bug ', repro: { mission: 'htlc-refund', steps: ' line one\nline two ' }, evidence: 'n/a', security: true },
    { title: 'Ünïcode tïtle', repro: { mission: 'custom', steps: 'x'.repeat(8000) }, evidence: 'y'.repeat(12000) },
  ];
  for (const item of cases) assert.equal(findingKey(item), relayFindingKey(item));
  assert.notEqual(findingKey(cases[0]), findingKey({ ...cases[0], evidence: 'Other evidence.' }));
  assert.equal(findingKey(cases[0]), findingKey({ ...cases[0], title: ' functional  TEST failed ' }));
  // A testnet finding is keyed over the evidence as filed, with its network line.
  const testnet = { ...cases[0], network: 'testnet', txIds: ['a'.repeat(64)] };
  assert.equal(filingKey(testnet), relayFindingKey({ ...cases[0], evidence: 'Network: public testnet\nTransactions: ' + 'a'.repeat(64) + '\n\nObserved a mismatch.' }));
});
