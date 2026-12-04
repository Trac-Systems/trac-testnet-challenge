import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MissionRefusal } from './mission-refusal.mjs';

const maxMessage = 1024 * 1024;
const maxActions = 100_000;
const heapMiB = 4096;
const rssKiB = 6 * 1024 * 1024;
const challengeModules = new URL('../node_modules', import.meta.url);
const runner = new URL('./plugin-runner.mjs', import.meta.url);

// Owner rule: mission code is the agent's own code and is not caged. It runs as a normal Node process with the Challenge's
// packages (trac-msb, trac-wallet, ...) and the network. The Challenge enforces only outside limits: wall-clock time, memory,
// its own temp folder, and the TNK / write / peer budgets on every kit action.
function command(directory, node, mode) {
  return [node, ['--max-old-space-size=' + heapMiB, join(directory, 'runner.mjs'), mode]];
}

function messageLine(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > maxMessage) throw new Error('The mission IPC message is too large.');
  return line + '\n';
}

// Mission code runs only here, when the user starts a mission. Saving and loading never import it (see plugin-meta.mjs).
export async function runPlugin(data, source, { signal, dispatch }) {
  const mode = 'run';
  const directory = await mkdtemp(join(await realpath(data), '.mission-'));
  try {
    await Promise.all([copyFile(runner, join(directory, 'runner.mjs')),
      writeFile(join(directory, 'mission.mjs'), source, { mode: 0o600 }),
      symlink(await realpath(challengeModules), join(directory, 'node_modules'), 'dir')]);
    signal.throwIfAborted();
    const [file, args] = command(directory, await realpath(process.execPath), mode);
    return await runChild(file, args, directory, signal, dispatch);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runChild(command, args, directory, signal, dispatch) {
  const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? directory, TMPDIR: directory };
  const child = spawn(command, args, { cwd: directory, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', (...status) => resolve(status)));
  // A process-group stop also covers programs the mission started.
  const kill = () => {
    if (child.pid === undefined) return;
    try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  };
  const stop = () => kill();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let stderr = '';
  let buffer = '';
  let action;
  let terminal;
  let error;
  const refusals = new Set();
  let calls = 0;
  let sampling = false;
  function fail(cause) {
    error ??= cause;
    kill();
  }
  const memory = setInterval(() => {
    if (!child.pid || sampling) return;
    sampling = true;
    execFile('/bin/ps', ['-o', 'pgid=,rss=', '-ax'], { timeout: 500 }, (failure, output) => {
      sampling = false;
      if (failure || child.exitCode !== null || child.signalCode !== null) return;
      const rss = output.trim().split('\n').reduce((sum, line) => {
        const [group, usage] = line.trim().split(/\s+/).map(Number);
        return group === child.pid ? sum + usage : sum;
      }, 0);
      if (rss > rssKiB) fail(new Error('The plugin reached its memory limit.'));
    });
  }, 100);
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-8192); });
  child.stdout.setEncoding('utf8').on('data', chunk => {
    if (signal.aborted || error) return;
    try {
      buffer += chunk;
      if (Buffer.byteLength(buffer) > maxMessage + 1) throw new Error('The mission IPC message is too large.');
      const index = buffer.indexOf('\n');
      if (index === -1) return;
      const request = JSON.parse(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      if (action || terminal || buffer || !request || typeof request !== 'object') throw new Error('Invalid mission IPC sequence.');
      if (request.type === 'done' || request.type === 'error') {
        terminal = request;
        return;
      }
      if (!dispatch || ++calls > maxActions || request.id !== calls || typeof request.action !== 'string' || !Array.isArray(request.args)) {
        throw new Error('Invalid mission IPC action or action limit reached.');
      }
      const { id } = request;
      action = Promise.resolve().then(() => dispatch(request.action, request.args)).then(
        value => messageLine({ id, value }),
        cause => {
          const message = String(cause.message).slice(0, 2000);
          if (cause instanceof MissionRefusal) refusals.add(message);
          return messageLine({ id, error: message, resultCode: cause.resultCode });
        },
      ).then(line => {
        action = undefined;
        if (!signal.aborted && !error) child.stdin.write(line);
      }).catch(fail);
    } catch (cause) { fail(cause); }
  });
  try {
    await once(child, 'spawn');
    const [code] = await closed;
    signal.throwIfAborted();
    if (error) throw error;
    if (/heap out of memory|allocation failed|Array buffer allocation failed/i.test(stderr)) {
      throw new Error('The plugin reached its memory limit.');
    }
    if (terminal?.type === 'error') {
      // The mission did not handle a kit refusal of its own request: that is a mission error, not a network result.
      throw refusals.has(terminal.message) ? new MissionRefusal(terminal.message) : new Error(terminal.message);
    }
    if (code !== 0 || terminal?.type !== 'done') throw new Error('The mission process exited before returning a result.');
    return terminal.value;
  } catch (cause) {
    throw cause;
  } finally {
    clearInterval(memory);
    signal.removeEventListener('abort', stop);
    await closed;
    // A write already dispatched may have committed. Let it settle before admitting another mission.
    await action;
  }
}
