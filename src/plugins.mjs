import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { maxMissionSeconds, testAreas } from './mission-options.mjs';
import { readPluginMeta } from './plugin-meta.mjs';
import { amountInUnits, networkMode } from './rails.mjs';
import { privateDir, writeText } from './storage.mjs';

const idPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const areas = new Set(testAreas.map(([id]) => id));
const bounded = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const text = (value, max) => typeof value === 'string' && value.trim() && value.length <= max;

export class Plugins {
  constructor(data, builtIns, log) {
    this.data = data;
    this.directory = join(data, 'missions', 'custom');
    this.reserved = new Set(builtIns.map(mission => mission.id));
    this.entries = new Map();
    this.log = log;
  }

  #path(id) {
    if (typeof id !== 'string' || !idPattern.test(id)) {
      throw new Error('Use a mission ID with up to 64 lowercase letters, digits or hyphens.');
    }
    if (this.reserved.has(id)) throw new Error('That mission ID belongs to a built-in check.');
    return join(this.directory, id + '.mjs');
  }

  async #validate(id, source, { loading = false } = {}) {
    if (typeof source !== 'string' || !source.trim() || Buffer.byteLength(source) > 16_384) {
      throw new Error('Enter an ES module of at most 16 KiB.');
    }
    // Saving and loading read meta as data; the module itself runs only when the user starts the mission.
    const meta = readPluginMeta(source);
    if (meta?.id !== id || !areas.has(meta.area) || !text(meta.label, 120) || !text(meta.description, 2000)) {
      throw new Error('Export meta with the mission ID, a listed area, a label and a description.');
    }
    const network = networkMode(meta.network === undefined ? 'testnet' : meta.network);
    const { privateReason } = meta;
    if (network === 'private' && (!text(privateReason, 200) || /[\r\n]/.test(privateReason) ||
      !/\b(?:load|own nodes|invalid|very large)\b/i.test(privateReason))) {
      throw new Error('Give a one-line privateReason naming load, own nodes, or invalid or very large messages.');
    }
    const { seconds, tnk, writes, peers } = meta.budget ?? {};
    if (!bounded(seconds, 1, maxMissionSeconds) || !Number.isSafeInteger(writes) || writes < 0 || !bounded(peers, 1, 8)) {
      throw new Error('Use a budget with 1 to 300 seconds, a non-negative write count and 1 to 8 funded peers.');
    }
    if (network === 'testnet' && peers > 3 && !(loading && meta.network === undefined)) throw new Error('A public testnet mission can use at most three wallets.');
    amountInUnits(tnk, { allowZero: true });
    return { id, area: meta.area, label: meta.label, description: meta.description, seconds, tnk, writes, peers, custom: true, network, testnet: network === 'testnet',
      ...(network === 'private' && { privateReason }),
      plugin: { source, sha256: createHash('sha256').update(source).digest('hex') } };
  }

  async load() {
    const files = await readdir(this.directory, { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    for (const file of files) {
      if (!file.isFile() || !file.name.endsWith('.mjs')) continue;
      const id = file.name.slice(0, -4);
      try {
        const source = await readFile(this.#path(id), 'utf8');
        this.entries.set(id, await this.#validate(id, source, { loading: true }));
      } catch {
        this.log('Could not load custom mission ' + JSON.stringify(id) + '.');
      }
    }
  }

  async write(id, source) {
    const file = this.#path(id);
    const entry = await this.#validate(id, source);
    await privateDir(this.directory);
    await writeText(file, source);
    this.entries.set(id, entry);
  }

  async delete(id) {
    const file = this.#path(id);
    if (!this.entries.has(id)) throw new Error('Choose a saved custom mission.');
    await rm(file);
    this.entries.delete(id);
    return { id, deleted: true };
  }
}
