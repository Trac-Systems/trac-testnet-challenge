import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Findings } from '../src/findings.mjs';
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
  assert.ok(commands[1].input.includes('<!-- msb-lab:' + finding.fingerprint + ' -->'));
  await findings.submit({ fingerprint: finding.fingerprint, confirmed: true }, 'issue');
  assert.equal(commands.length, 2);
  assert.equal((await findings.list())[0].status, 'filed');
});

test('an open issue is reused and security findings go only to the private report route', async t => {
  const calls = [];
  const data = await scratchDirectory(t);
  const findings = new Findings(data, async (args, input) => {
    calls.push({ args, input });
    if (args[0] === 'api') return JSON.stringify({ html_url: repoUrl + '/security/advisories/GHSA-1234-abcd-5678' });
    const [fingerprint] = args[args.indexOf('--search') + 1].split(' ');
    return JSON.stringify([{ body: '<!-- msb-lab:' + fingerprint + ' -->', url: repoUrl + '/issues/1' }]);
  });
  const publicFinding = await findings.create(draft);
  assert.equal((await findings.submit({ ...publicFinding, confirmed: true }, 'issue')).url, repoUrl + '/issues/1');
  assert.equal(calls.length, 1);

  const privateFinding = await findings.create({ ...draft, security: true });
  await assert.rejects(findings.submit({ ...privateFinding, confirmed: true }, 'issue'), /only be reported privately/);
  assert.equal((await findings.submit(privateFinding, 'private')).needsConfirmation, true);
  assert.equal(calls.length, 1);
  const submitted = await findings.submit({ ...privateFinding, confirmed: true }, 'private');
  assert.equal(submitted.status, 'private');
  assert.match(calls[1].args.join(' '), /security-advisories\/reports/);
  assert.equal(JSON.parse(calls[1].input).summary, draft.title);
});
