import assert from 'node:assert/strict';
import test from 'node:test';
import { panels } from '../src/panels.mjs';
import { fileWhitelistRequest, whitelistIssue, whitelistIssues } from '../src/whitelist-requests.mjs';

const address = 'testtrac1example';
const url = 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/7';

test('a whitelist request opens one GitHub issue in the Challenge repository and reuses an open one', async () => {
  const calls = [];
  const gh = async (args, input) => {
    calls.push(args[0] + ' ' + args[1]);
    if (args[0] === 'auth') return '';
    if (args[1] === 'list') return JSON.stringify(calls.filter(c => c === 'issue create').length
      ? [{ url, body: whitelistIssue(address).body }] : []);
    assert.match(input, /challenge-whitelist:testtrac1example/);
    assert.ok(args.includes('github.com/Trac-Systems/trac-testnet-challenge'));
    return url + '\n';
  };
  const client = whitelistIssues(gh);
  assert.deepEqual(await fileWhitelistRequest(client, address), { filed: true, url });
  assert.deepEqual(await fileWhitelistRequest(client, address), { filed: true, url, reused: true });
  assert.equal(calls.filter(c => c === 'issue create').length, 1);
});

test('without a GitHub login the request returns a prefilled issue link instead of pretending it was sent', async () => {
  const client = whitelistIssues(async () => { throw new Error('not logged in'); });
  const result = await fileWhitelistRequest(client, address);
  assert.equal(result.filed, false);
  const link = new URL(result.link);
  assert.equal(link.origin + link.pathname, 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/new');
  assert.match(link.searchParams.get('title'), /testtrac1example/);
});

test('the validator panel links the request and says whether the Challenge joins on its own', () => {
  const base = { node: { network: 'testnet', testnetSession: 'wallet' }, wallet: { balance: '1', address },
    spending: { remaining: '1' }, privateNetwork: { running: false, nodes: 0 }, missions: [], findings: [], results: [], autopilotBudget: '1' };
  const show = request => panels({ ...base, validator: { state: 'requested', stake: '0', request } }).validator;
  const filed = show({ url, joinWhenWhitelisted: true });
  assert.equal(filed.label, 'Whitelist requested');
  assert.deepEqual(filed.link, { label: 'Open the request', href: url });
  assert.ok(filed.facts.some(f => f.label === 'After whitelisting' && /0\.33 TNK/.test(f.value)));
  const unsent = show({ link: 'https://github.com/Trac-Systems/trac-testnet-challenge/issues/new?title=x', joinWhenWhitelisted: false });
  assert.equal(unsent.label, 'Request not sent yet');
  assert.equal(unsent.link.primary, true);
  const none = panels({ ...base, validator: { state: 'none', stake: '0' } }).validator.action;
  assert.equal(none.tool, 'challenge_request_whitelist');
  assert.deepEqual(none.args, { confirmTnk: '0.33' });
});
