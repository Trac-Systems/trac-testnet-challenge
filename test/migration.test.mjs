import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, readlink, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { cliPath, scratchDirectory } from './helpers.mjs';

const exec = promisify(execFile);
const absent = path => assert.rejects(lstat(path), { code: 'ENOENT' });

function failFs(method) {
  const hook = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    fs.${method} = () => { throw new Error('injected ${method} failure'); };
    syncBuiltinESMExports();
  `;
  return ['--import', 'data:text/javascript,' + encodeURIComponent(hook)];
}

async function fixture(t) {
  const home = await scratchDirectory(t);
  const legacy = join(home, '.msb-beta-lab');
  const current = join(home, '.trac-testnet-challenge');
  await mkdir(legacy);
  const cli = (args, { env, bin = cliPath, nodeArgs = [] } = {}) => exec(process.execPath, [...nodeArgs, bin, ...args], {
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, ...env },
    timeout: 20_000,
  });
  return { legacy, current, cli };
}

test('default commands migrate wallet bytes and leave a working legacy symlink', async t => {
  const { legacy, current, cli } = await fixture(t);
  const relative = join('node', 'keypair.json');
  const bytes = Buffer.from([0, 255, 10, 13, 125]);
  await mkdir(join(legacy, 'node'));
  await writeFile(join(legacy, relative), bytes);
  const before = await lstat(legacy);
  for (const { stdout, stderr } of await Promise.all(Array.from({ length: 3 }, () => cli(['status', '--json'])))) {
    assert.deepEqual(JSON.parse(stdout), { running: false });
    assert.equal(stderr, '');
  }
  assert.equal(await readlink(legacy), current);
  assert.equal((await lstat(current)).ino, before.ino);
  assert.deepEqual(await readFile(join(current, relative)), bytes);
  assert.deepEqual(await readFile(join(legacy, relative)), bytes);
  assert.deepEqual(await readdir(current), ['node']);
});

test('AgentHub passing the default folder explicitly still migrates the old Lab folder', async t => {
  const { legacy, current, cli } = await fixture(t);
  const bytes = Buffer.from([1, 2, 3, 254]);
  await mkdir(join(legacy, 'node'));
  await writeFile(join(legacy, 'node', 'keypair.json'), bytes);
  const { stdout } = await cli(['status', '--json', '--data', current]);
  assert.deepEqual(JSON.parse(stdout), { running: false });
  assert.equal(await readlink(legacy), current);
  assert.deepEqual(await readFile(join(current, 'node', 'keypair.json')), bytes);
});

test('two distinct default folders select the new data and warn once per command', async t => {
  const { legacy, current, cli } = await fixture(t);
  await mkdir(current);
  await writeFile(join(legacy, 'lab.log'), 'legacy');
  await writeFile(join(current, 'lab.log'), 'current');
  const { stdout, stderr } = await cli(['logs']);
  assert.equal(stdout, 'current');
  assert.equal(stderr.trim().split('\n').length, 1);
  assert.ok(stderr.includes(legacy));
  assert.ok((await lstat(legacy)).isDirectory());
  assert.equal(await readFile(join(legacy, 'lab.log'), 'utf8'), 'legacy');
});

test('a failed rename warns and continues with the legacy folder', async t => {
  const { legacy, current, cli } = await fixture(t);
  await writeFile(join(legacy, 'lab.log'), 'still here');
  const { stdout, stderr } = await cli(['logs'], { nodeArgs: failFs('renameSync') });
  assert.equal(stdout, 'still here');
  assert.match(stderr, /injected renameSync failure/);
  assert.ok(stderr.includes(legacy));
  assert.deepEqual(await readdir(legacy), ['lab.log']);
  await absent(current);
});

test('a failed symlink leaves the moved data accessible at the new path', async t => {
  const { legacy, current, cli } = await fixture(t);
  await writeFile(join(legacy, 'lab.log'), 'moved data');
  const { stdout, stderr } = await cli(['logs'], { nodeArgs: failFs('symlinkSync') });
  assert.equal(stdout, 'moved data');
  assert.match(stderr, /injected symlinkSync failure/);
  await absent(legacy);
  assert.deepEqual(await readdir(current), ['lab.log']);
  assert.equal((await cli(['logs'])).stdout, 'moved data');
});

test('explicit data paths bypass migration and take precedence over environment defaults', async t => {
  const { legacy, current, cli } = await fixture(t);
  const explicit = legacy + '-explicit';
  const fromChallengeEnv = legacy + '-challenge-env';
  const fromLabEnv = legacy + '-legacy-env';
  for (const path of [explicit, fromChallengeEnv, fromLabEnv]) {
    await mkdir(path);
    await writeFile(join(path, 'lab.log'), path);
  }
  const env = { CHALLENGE_DATA: fromChallengeEnv, LAB_DATA: fromLabEnv };
  assert.equal((await cli(['logs', '--data', explicit], { env })).stdout, explicit);
  assert.equal((await cli(['logs'], { env })).stdout, fromChallengeEnv);
  assert.equal((await cli(['logs'], { env: { LAB_DATA: fromLabEnv } })).stdout, fromLabEnv);
  assert.ok((await lstat(legacy)).isDirectory());
  assert.deepEqual(await readdir(legacy), []);
  await absent(current);
});

test('the migrated wallet opens with the legacy password variable', async t => {
  const { legacy, current, cli } = await fixture(t);
  const password = 'temporary migration test password';
  const created = await cli(['wallet', 'create', '--data', legacy], {
    env: { CHALLENGE_WALLET_PASSWORD: password, LAB_WALLET_PASSWORD: 'different test password' },
  });
  const result = await cli(['wallet', 'show'], { env: { LAB_WALLET_PASSWORD: password } });
  assert.equal(JSON.parse(result.stdout).address, JSON.parse(created.stdout).address);
  assert.equal(await readlink(legacy), current);
});

test('a running instance keeps the legacy path until it stops', async t => {
  const { legacy, current, cli } = await fixture(t);
  const dataArgs = ['--data', legacy];
  try {
    assert.equal(JSON.parse((await cli(['start', ...dataArgs])).stdout).running, true);
    const status = await cli(['status', '--json']);
    assert.equal(JSON.parse(status.stdout).running, true);
    assert.match(status.stderr, /instance is running/);
    assert.ok((await lstat(legacy)).isDirectory());
    await absent(current);
    assert.deepEqual(JSON.parse((await cli(['stop'])).stdout), { running: false });
    assert.equal(JSON.parse((await cli(['start'])).stdout).running, true);
    assert.equal(await readlink(legacy), current);
  } finally {
    const path = await lstat(current).then(() => current, error => {
      if (error.code === 'ENOENT') return legacy;
      throw error;
    });
    await cli(['stop', '--data', path]);
  }
});

test('a stale legacy daemon lock is preserved during migration', async t => {
  const { legacy, current, cli } = await fixture(t);
  const bytes = '{"pid":0}\n';
  await writeFile(join(legacy, 'control.lock'), bytes);
  const { stderr } = await cli(['status', '--json']);
  assert.equal(stderr, '');
  assert.equal(await readlink(legacy), current);
  assert.deepEqual(await readdir(current), ['control.lock']);
  assert.equal(await readFile(join(current, 'control.lock'), 'utf8'), bytes);
});

test('the legacy CLI prints one notice to stderr and help skips migration', async t => {
  const { legacy, current, cli } = await fixture(t);
  const bin = resolve(import.meta.dirname, '../bin/lab.mjs');
  const legacyHelp = await cli(['--help'], { bin });
  const help = await cli(['--help']);
  assert.equal(legacyHelp.stdout, help.stdout);
  assert.match(help.stdout, /^Trac Testnet Challenge\n/);
  assert.equal(legacyHelp.stderr, 'The lab command is deprecated. Use challenge instead.\n');
  assert.ok((await lstat(legacy)).isDirectory());
  await absent(current);
});
