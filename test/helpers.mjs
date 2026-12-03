import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

export const cliPath = resolve(import.meta.dirname, '../bin/challenge.mjs');
const scratch = process.env.CHALLENGE_TEST_TMP ?? resolve(import.meta.dirname, '../.tmp');
const exec = promisify(execFile);

export async function scratchDirectory(t) {
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const path = await mkdtemp(join(scratch, 'test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

export async function cli(data, ...args) {
  const { stdout } = await exec(process.execPath, [cliPath, ...args, '--data', data],
    { timeout: 150_000, env: { ...process.env, CHALLENGE_WALLET_PASSWORD: '' } });
  return stdout.trim();
}
