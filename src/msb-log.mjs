import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { formatWithOptions } from 'node:util';

const fileLimit = 2 * 1024 * 1024;
const lineLimit = 2_000;
const formatOptions = { colors: false, customInspect: false, getters: false, depth: 2, maxArrayLength: 20, maxStringLength: lineLimit };
export const msbLogPath = data => join(data, 'logs', 'msb.log');

export function createMsbLog(data) {
  const file = msbLogPath(data);
  const directory = dirname(file);
  let pending = Promise.resolve();
  let directoryReady = false;

  async function append(line) {
    if (!directoryReady) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) return;
      await chmod(directory, 0o700);
      directoryReady = true;
    }
    const flags = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    let handle = await open(file, flags, 0o600);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return;
      if ((info.mode & 0o777) !== 0o600) await handle.chmod(0o600);
      if (info.size + Buffer.byteLength(line) > fileLimit) {
        await handle.close();
        await rename(file, file + '.1');
        handle = await open(file, flags, 0o600);
      }
      await handle.writeFile(line);
    } finally {
      await handle.close();
    }
  }

  function write(level, ...args) {
    try {
      const stamp = new Date().toISOString();
      const message = formatWithOptions(formatOptions, ...args).slice(0, lineLimit)
        .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ');
      const line = (stamp + ' ' + level + ' ' + message).slice(0, lineLimit) + '\n';
      pending = pending.then(() => append(line)).catch(() => { directoryReady = false; });
    } catch {}
  }

  return { write, flush: () => pending };
}

export function captureMsbConsole(logger, output = console) {
  const levels = ['warn', 'error', 'log', 'info', 'debug'];
  const previous = levels.map(level => output[level]);
  output.warn = (...args) => logger.write('WARN', ...args);
  output.error = (...args) => logger.write('ERROR', ...args);
  output.log = output.info = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[MSB]')) logger.write('INFO', ...args);
  };
  output.debug = () => {};
  return () => levels.forEach((level, index) => { output[level] = previous[index]; });
}
