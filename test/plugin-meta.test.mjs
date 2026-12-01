import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readPluginMeta } from '../src/plugin-meta.mjs';
import { Plugins } from '../src/plugins.mjs';

const run = '\nexport async function run(kit) { return {}; }\n';

test('mission meta is read as a plain literal', () => {
  const meta = readPluginMeta(`// header
export const meta = {
  id: 'self-transfer-rpc', // comment
  "area": 'transactions',
  label: 'It\\'s a check',
  description: "Two \\"peers\\"\\u0021",
  budget: { seconds: 45, tnk: '0.03', writes: 1, peers: 2, },
  tags: [1, -2.5, true, null,],
};${run}`);
  assert.deepEqual(meta, { id: 'self-transfer-rpc', area: 'transactions', label: "It's a check", description: 'Two "peers"!',
    budget: { seconds: 45, tnk: '0.03', writes: 1, peers: 2 }, tags: [1, -2.5, true, null] });
  assert.equal(readPluginMeta('export const meta = {id: "a"}\nexport const run = async kit => 1;').id, 'a');
});

test('mission meta refuses anything that is not plain data', () => {
  for (const meta of ['{ id: name }', '{ id: `a` }', '{ id: fn() }', '{ ...other }', '{ budget: 1 + 1 }', '{ __proto__: {} }',
    '{ id: "a" } || other', '{ [key]: 1 }']) {
    assert.throws(() => readPluginMeta('export const meta = ' + meta + ';' + run), /plain literal/, meta);
  }
  assert.throws(() => readPluginMeta('export const meta = {};'), /async run/);
  assert.throws(() => readPluginMeta(run), /Export meta/);
  assert.throws(() => readPluginMeta('export const meta = {};\nexport const meta = {};' + run), /Export meta/);
});

test('saving and loading a custom mission runs none of its code', async () => {
  const data = await mkdtemp(join(tmpdir(), 'challenge-meta-'));
  try {
    const marker = join(data, 'ran');
    const source = `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'x');
export const meta = { id: 'no-run', area: 'transactions', label: 'No run', description: 'Saved only.',
  budget: { seconds: 5, tnk: '0', writes: 0, peers: 1 } };${run}`;
    await new Plugins(data, [], () => {}).write('no-run', source);
    const loaded = new Plugins(data, [], () => {});
    await loaded.load();
    assert.equal(loaded.entries.get('no-run')?.label, 'No run');
    assert.equal(existsSync(marker), false);
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});
