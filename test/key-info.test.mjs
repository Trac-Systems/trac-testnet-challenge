import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { cliPath, scratchDirectory } from './helpers.mjs';

const exec = promisify(execFile);

test('key info prints only the public address and refuses a file that is not a Challenge wallet', async t => {
  const data = await scratchDirectory(t);
  const run = args => exec(process.execPath, [cliPath, ...args, '--data', data], { env: { ...process.env, HOME: data }, timeout: 20_000 });
  await assert.rejects(run(['key', 'info', '--json']));
  const created = JSON.parse((await run(['wallet', 'create'])).stdout);
  const keyFile = join(data, 'node', 'keypair.json');
  const before = await readFile(keyFile);
  const info = JSON.parse((await run(['key', 'info', '--json'])).stdout);
  assert.deepEqual(Object.keys(info).sort(), ['address', 'note']);
  assert.equal(info.address, created.address);
  assert.deepEqual(JSON.parse((await run(['key', 'info', '--file', keyFile, '--json'])).stdout), info);
  const wrong = join(data, 'not-a-wallet.json');
  await writeFile(wrong, '{"hello":"world"}');
  await assert.rejects(run(['key', 'info', '--file', wrong, '--json']));
  assert.deepEqual(await readFile(keyFile), before);
});
