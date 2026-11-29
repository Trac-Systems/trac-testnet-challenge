import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export function dataPath(path = process.env.LAB_DATA || join(homedir(), '.msb-beta-lab')) {
  return resolve(path);
}

export async function privateDir(path) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

export async function writeText(path, value) {
  const tmp = join(dirname(path), '.tmp-' + randomUUID());
  try {
    await writeFile(tmp, value, { flag: 'wx', mode: 0o600 });
    await rename(tmp, path);
  } finally {
    await rm(tmp, { force: true });
  }
}

export function writeJson(path, value) {
  return writeText(path, JSON.stringify(value) + '\n');
}

export async function readJson(path, missing = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return missing;
    throw error;
  }
}
