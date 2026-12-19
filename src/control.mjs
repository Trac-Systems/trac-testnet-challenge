import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { appendFile, link, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Challenge } from './challenge.mjs';
import { homeRouterSetting } from './home-router.mjs';
import { maxWaitSeconds } from './mission-options.mjs';
import { captureMsbConsole, createMsbLog } from './msb-log.mjs';
import { HOST, networkMode, READER_LIMIT_MS } from './rails.mjs';
import { controlPath, privateDir, processAlive, readJson, writeJson } from './storage.mjs';

export const logPath = data => join(data, 'lab.log');
const tokenPattern = /^[a-zA-Z0-9_-]{43}$/;

async function claim(data) {
  const lock = controlPath(data, 'lock');
  const temp = await mkdtemp(join(data, '.lock-'));
  const candidate = join(temp, 'owner');
  try {
    await writeJson(candidate, { pid: process.pid });
    try {
      await link(candidate, lock);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = await readJson(lock);
      if (processAlive(owner?.pid)) throw new Error('A Challenge already owns this data folder.');
      const recovery = controlPath(data, 'recover');
      let guard;
      try {
        guard = await open(recovery, 'wx', 0o600);
        const current = await readJson(lock);
        if (processAlive(current?.pid)) throw new Error('A Challenge already owns this data folder.');
        await rm(lock, { force: true });
        await link(candidate, lock);
      } catch (cause) {
        if (cause.code === 'EEXIST') throw new Error('A Challenge is starting in this data folder.');
        throw cause;
      } finally {
        if (guard) {
          await guard.close();
          await rm(recovery, { force: true });
        }
      }
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) throw new Error('The control request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('The control request must contain JSON.');
  }
}

function render(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function authorized(req, token) {
  const got = Buffer.from(req.headers.authorization ?? '', 'utf8');
  return got.length === token.length && timingSafeEqual(got, token);
}

export async function serve(data, mode, { installSignals = true, hardExit = code => process.exit(code),
  captureConsole = false, ...options } = {}) {
  networkMode(mode);
  await privateDir(data);
  await claim(data);
  const token = randomBytes(32).toString('base64url');
  let pendingLog = Promise.resolve();
  const log = message => {
    pendingLog = pendingLog.then(() => appendFile(logPath(data), new Date().toISOString() + ' ' + message + '\n', { mode: 0o600 }))
      .catch(() => {});
  };
  const msbLog = createMsbLog(data);
  const restoreConsole = captureConsole ? captureMsbConsole(msbLog) : () => {};
  const challenge = new Challenge(data, mode, { ...options, log, logMsb: msbLog.write });
  const bearer = Buffer.from('Bearer ' + token);
  const lifecycle = new AbortController();
  let closing;
  let readerTimer;
  let stopTimeout;
  let stopped;
  const done = new Promise(resolve => { stopped = resolve; });
  const server = createServer(async (req, res) => {
    if (!authorized(req, bearer)) return render(res, 401, { error: 'Challenge control access is required.' });
    if (req.method !== 'POST' || req.url !== '/call') return render(res, 404, { error: 'Control route not found.' });
    try {
      const { name, args } = await readBody(req);
      if (name === 'shutdown') {
        res.once('finish', stop);
        return render(res, 200, { stopping: true });
      }
      render(res, 200, await challenge.call(name, args));
    } catch (error) {
      render(res, 400, { error: error.message });
    }
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  if (mode === 'testnet') server.maxConnections = 32;

  async function cleanup() {
    lifecycle.abort();
    try {
      await startup.catch(() => {});
      const closeServer = server.listening ? new Promise((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve())) : Promise.resolve();
      server.closeAllConnections();
      await closeServer;
      await challenge.close();
      log('Challenge stopped.');
    } finally {
      restoreConsole();
      clearTimeout(readerTimer);
      clearTimeout(stopTimeout);
      if (installSignals) {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      await Promise.allSettled([pendingLog, msbLog.flush(),
        rm(controlPath(data, 'info'), { force: true }), rm(controlPath(data, 'token'), { force: true })]);
      await rm(controlPath(data, 'lock'), { force: true });
    }
  }

  function stop() {
    closing ??= cleanup().then(() => stopped(), error => {
      stopped();
      throw error;
    });
    void closing.catch(() => {
      process.exitCode = 1;
      log('Challenge cleanup failed.');
    });
    return closing;
  }

  const startup = (async () => {
    await challenge.start({ onReader() {
      readerTimer = setTimeout(stop, READER_LIMIT_MS - 5_000);
      stopTimeout = setTimeout(() => hardExit(1), READER_LIMIT_MS);
    } });
    lifecycle.signal.throwIfAborted();
    const listening = once(server, 'listening');
    server.listen(0, HOST);
    await listening;
    lifecycle.signal.throwIfAborted();
    const port = server.address().port;
    const stage = controlPath(data, 'token.next');
    try {
      await rm(stage, { force: true });
      await writeFile(stage, token + '\n', { mode: 0o600, flag: 'wx' });
      await rename(stage, controlPath(data, 'token'));
    } finally {
      await rm(stage, { force: true });
    }
    await writeJson(controlPath(data, 'info'), { pid: process.pid, port, mode });
    log('Challenge started in ' + mode + ' mode.');
    return port;
  })();
  if (installSignals) {
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
  try {
    const port = await startup;
    return { port, done, close: stop };
  } catch (error) {
    log('Challenge startup failed.');
    await stop().catch(() => {});
    throw error;
  }
}

export async function callControl(data, name, args = {}, { fetcher = fetch, timeout } = {}) {
  if (name === 'home_router') return homeRouterSetting(data, args);
  const wait = args?.waitSeconds;
  const waiting = (name === 'mission_run' || name === 'autopilot') && Number.isInteger(wait) && wait >= 1 && wait <= maxWaitSeconds;
  timeout ??= 150_000 + (waiting ? wait * 1000 : 0);
  const info = await readJson(controlPath(data, 'info'));
  if (!info || !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 || !processAlive(info.pid)) {
    throw new Error('The Challenge is not running.');
  }
  const token = (await readFile(controlPath(data, 'token'), 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('The Challenge is not running.');
    throw error;
  })).trim();
  if (!tokenPattern.test(token)) throw new Error('Could not read the Challenge control token.');
  let response;
  try {
    response = await fetcher('http://' + HOST + ':' + info.port + '/call', { method: 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ name, args }), signal: AbortSignal.timeout(timeout),
    });
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') throw new Error('The Challenge is not running.');
    throw new Error(error.name === 'TimeoutError' ? 'The Challenge control request timed out.' : 'Could not reach the Challenge control service.');
  }
  const output = await response.json();
  if (!response.ok) throw new Error(output.error || 'The Challenge control request failed.');
  return output;
}

export async function waitForControl(data, child, timeout = 15_000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (child && (child.exitCode !== null || child.signalCode !== null)) break;
    try { return await callControl(data, 'status', {}, { timeout: 500 }); } catch {}
    await delay(100);
  }
  throw new Error('The Challenge did not start. Check challenge logs for details.');
}
