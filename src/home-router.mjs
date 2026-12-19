import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson, writeJson } from './storage.mjs';

const settingsPath = data => join(data, 'network.json');

export async function readHomeRouter(data) {
  const settings = await readJson(settingsPath(data));
  return typeof settings?.homeRouter === 'boolean' ? settings.homeRouter : null;
}

export async function homeRouterSetting(data, { enable } = {}) {
  if (enable === undefined) {
    return { homeRouter: (await readHomeRouter(data)) ?? false, appliesAfterRestart: true };
  }
  if (typeof enable !== 'boolean') throw new Error('Home router mode must be on or off.');
  await mkdir(data, { recursive: true, mode: 0o700 });
  await writeJson(settingsPath(data), { homeRouter: enable });
  return { homeRouter: enable, appliesAfterRestart: true };
}
