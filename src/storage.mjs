import { randomUUID } from 'node:crypto';
import { renameSync, symlinkSync } from 'node:fs';
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const controlPath = (data, name) => join(data, 'control.' + name);

export function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function entry(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function warnIfSeparate(legacy, previous, current, warn) {
  if (!previous) return;
  if (previous.isSymbolicLink() && resolve(dirname(legacy), await readlink(legacy)) === current) return;
  warn(`Using ${current}. The old data path ${legacy} was left in place.`);
}

function migrationWarning(legacy, current, reason, warn) {
  warn(`Could not migrate ${legacy} to ${current}: ${reason}. Using ${legacy}.`);
}

// Hold the same recovery guard the daemon uses for stale locks, and reserve an
// absent control.lock with an atomic link so a starting daemon cannot take it.
async function reserveForMigration(data) {
  const temp = await mkdtemp(join(data, '.migration-'));
  const candidate = join(temp, 'owner');
  const lock = controlPath(data, 'lock');
  try {
    await writeJson(candidate, { pid: process.pid });
    try {
      await link(candidate, lock);
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      return false;
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function migrateData(legacy, current, recovery, warn) {
  let data = legacy;
  let reserved = false;
  try {
    if (await entry(current)) {
      await warnIfSeparate(legacy, await entry(legacy), current, warn);
      return current;
    }
    reserved = await reserveForMigration(legacy);
    const owner = reserved ? null : await readJson(controlPath(legacy, 'lock'));
    const info = await readJson(controlPath(legacy, 'info'));
    if (processAlive(owner?.pid) || processAlive(info?.pid) || (!reserved && !owner)) {
      throw new Error('a Challenge instance is running or changing its lock');
    }
    if (await entry(current)) {
      await warnIfSeparate(legacy, await entry(legacy), current, warn);
      return current;
    }
    renameSync(legacy, current);
    data = current;
    try {
      symlinkSync(current, legacy, 'dir');
    } catch (error) {
      warn(`Moved data to ${current}, but could not link ${legacy}: ${error.message}`);
    }
    return data;
  } catch (error) {
    migrationWarning(legacy, current, error.message, warn);
    return legacy;
  } finally {
    await recovery.close();
    if (reserved) await rm(controlPath(data, 'lock'), { force: true });
    await rm(controlPath(data, 'recover'), { force: true });
  }
}

export async function dataPath(path) {
  const configured = path ?? (process.env.CHALLENGE_DATA || process.env.LAB_DATA);
  const home = homedir();
  const current = join(home, '.trac-testnet-challenge');
  // AgentHub passes the default folder explicitly; it still gets the one-time move from the old Lab folder.
  if (configured && resolve(configured) !== current) return resolve(configured);
  const legacy = join(home, '.msb-beta-lab');
  const warn = message => process.stderr.write(message.replace(/[\r\n]+/g, ' ') + '\n');
  for (let attempt = 0; ; attempt++) {
    if (await entry(current)) {
      // A concurrent migration can have moved the folder but still hold its lock.
      if (attempt < 10 && await entry(controlPath(current, 'recover'))) {
        await delay(20);
        continue;
      }
      await warnIfSeparate(legacy, await entry(legacy), current, warn);
      return current;
    }
    const previous = await entry(legacy);
    if (!previous) return current;
    if (previous.isSymbolicLink() && await entry(current)) continue;
    if (!previous.isDirectory()) {
      migrationWarning(legacy, current, 'the old path is not a directory', warn);
      return legacy;
    }
    let recovery;
    try {
      recovery = await open(controlPath(legacy, 'recover'), 'wx', 0o600);
    } catch (error) {
      if (attempt < 10 && ['EEXIST', 'ENOENT'].includes(error.code)) {
        await delay(20);
        continue;
      }
      migrationWarning(legacy, current, error.message, warn);
      return legacy;
    }
    return migrateData(legacy, current, recovery, warn);
  }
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
