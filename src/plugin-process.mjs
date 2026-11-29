import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const maxMessage = 32_768;
const heapMiB = 48;
const rssKiB = 192 * 1024;
const runner = new URL('./plugin-runner.mjs', import.meta.url);

function sandbox(directory, node, mode) {
  const options = path => ['--permission', '--allow-fs-read=' + path + '/', '--max-old-space-size=' + heapMiB,
    '--max-semi-space-size=4', '--openssl-config=/dev/null', path + '/runner.mjs', mode];
  if (process.platform === 'darwin') {
    const profile = `(version 1)
      (deny default)
      (allow process-exec (literal (param "node")))
      (allow sysctl-read)
      (allow file-read-metadata)
      (allow file-read-data (literal "/") (literal (param "node")) (subpath (param "work"))
        (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/urandom"))
      (allow file-read-data file-map-executable
        (require-all
          (require-any (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
            (subpath "/usr/local/Cellar") (subpath "/usr/local/opt"))
          (regex #"[.]dylib$")))`;
    return ['/usr/bin/sandbox-exec', ['-p', profile, '-D', 'node=' + node, '-D', 'work=' + directory, node, ...options(directory)]];
  }
  if (process.platform === 'linux') {
    return ['bwrap', ['--unshare-all', '--die-with-parent', '--clearenv',
      '--ro-bind', node, '/lab-node', '--ro-bind', directory, '/mission', '--ro-bind', '/usr', '/usr',
      '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64', '--dev', '/dev', '--proc', '/proc',
      '--chdir', '/mission', '/lab-node', ...options('/mission')]];
  }
  throw new Error('Custom missions require a supported process sandbox.');
}

function messageLine(message) {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > maxMessage) throw new Error('The mission IPC message is too large.');
  return line + '\n';
}

export async function runPlugin(data, source, { signal, dispatch } = {}) {
  const mode = dispatch ? 'run' : 'validate';
  signal ??= AbortSignal.timeout(3000);
  const directory = await mkdtemp(join(await realpath(data), '.mission-'));
  try {
    await Promise.all([copyFile(runner, join(directory, 'runner.mjs')),
      writeFile(join(directory, 'mission.mjs'), source, { mode: 0o600 })]);
    signal.throwIfAborted();
    const [command, args] = sandbox(directory, await realpath(process.execPath), mode);
    return await runChild(command, args, directory, signal, dispatch);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runChild(command, args, directory, signal, dispatch) {
  const child = spawn(command, args, { cwd: directory, env: {}, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', (...status) => resolve(status)));
  // A process-group kill also covers the Linux namespace launcher and its child.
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
      if (!dispatch || ++calls > 512 || request.id !== calls || typeof request.action !== 'string' || !Array.isArray(request.args)) {
        throw new Error('Invalid mission IPC action or action limit reached.');
      }
      const { id } = request;
      action = Promise.resolve().then(() => dispatch(request.action, request.args)).then(
        value => messageLine({ id, value }),
        cause => messageLine({ id, error: String(cause.message).slice(0, 2000), resultCode: cause.resultCode }),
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
    if (terminal?.type === 'error') throw new Error(terminal.message);
    if (code !== 0 || terminal?.type !== 'done') throw new Error('The sandboxed plugin process exited before returning a result.');
    return terminal.value;
  } catch (cause) {
    if (cause.code === 'ENOENT') throw new Error('The system plugin sandbox is unavailable.');
    throw cause;
  } finally {
    clearInterval(memory);
    signal.removeEventListener('abort', stop);
    await closed;
    // A write already dispatched may have committed. Let it settle before admitting another mission.
    await action;
  }
}
