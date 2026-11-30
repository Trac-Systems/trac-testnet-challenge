import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { WalletStore } from '../src/wallet.mjs';
import { scratchDirectory } from './helpers.mjs';

test('wallet creation is exclusive, encrypted, and returns only the address', async t => {
  const data = await scratchDirectory(t);
  const password = randomBytes(32).toString('base64url');
  const store = new WalletStore(join(data, 'original'), password);
  const [one, two] = await Promise.allSettled([store.create(), store.create()]);
  const created = [one, two].find(item => item.status === 'fulfilled').value;
  assert.deepEqual(Object.keys(created), ['address']);
  assert.match(created.address, /^testtrac1/);
  assert.equal([one, two].find(item => item.status === 'rejected').reason.message,
    'A Challenge wallet already exists in this data folder.');
  assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  const stored = await readFile(store.path, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(stored)).sort(), ['ciphertext', 'nonce', 'salt']);
  assert.equal(stored.includes(password), false);

  const copy = new WalletStore(join(data, 'copy'), randomBytes(32).toString('base64url'));
  await assert.rejects(copy.import(store.path), /keypair file and password/i);
  assert.deepEqual(await copy.import(store.path, password), created);
  assert.equal((await copy.load()).address, created.address);
});
