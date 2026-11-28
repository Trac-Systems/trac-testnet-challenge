import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const reference = resolve(process.argv[2] ?? join(root, '../msb-wt-proof'));
const revision = 'cd3ea2f7c5271b3eb21cf89f57c0484a57e9ad17';
const exec = promisify(execFile);
await mkdir(join(root, '.tmp'), { recursive: true, mode: 0o700 });
const directory = await mkdtemp(join(root, '.tmp', 'fixed-msb-'));
try {
  const archive = join(directory, 'msb.tar');
  const dependency = join(directory, 'node_modules', 'trac-msb');
  await exec('git', ['-C', reference, 'archive', '--output', archive, revision]);
  await mkdir(dependency, { recursive: true, mode: 0o700 });
  await exec('tar', ['-xf', archive, '-C', dependency]);
  for (const name of ['bin', 'src', 'test']) {
    await cp(join(root, name), join(directory, name), { recursive: true });
  }
  console.log('Testing MSB publication proof fix at ' + revision);
  const child = spawn(process.execPath, ['--test', 'test/private.integration.mjs'], {
    cwd: directory, stdio: 'inherit', env: { ...process.env, LAB_PRIVATE_PROOF_EXPECTATION: 'pass' },
  });
  const [code] = await once(child, 'exit');
  process.exitCode = code ?? 1;
} finally {
  await rm(directory, { recursive: true, force: true });
}
