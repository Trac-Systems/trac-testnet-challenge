import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { logPath } from '../src/control.mjs';
import { captureMsbConsole, createMsbLog, msbLogPath } from '../src/msb-log.mjs';
import { cli, scratchDirectory } from './helpers.mjs';

test('MSB capture keeps warnings, errors and events as capped, private single lines', async t => {
  const data = await scratchDirectory(t);
  const output = { warn() {}, error() {}, info() {}, log() {}, debug() {} };
  const originalWarn = output.warn;
  const logger = createMsbLog(data);
  const restore = captureMsbConsole(logger, output);
  output.warn('The node lost a peer.\nRetrying.');
  output.error('Read failed.', new Error('Missing block'));
  output.log('[MSB] {"event":"msb_replication_stalled"}');
  output.info('[MSB] {"event":"msb_replication_reconnect_all"}');
  output.log('ordinary output');
  output.info('ordinary information');
  output.debug('[MSB] debug output');
  output.warn('Long message ' + 'x'.repeat(3_000));
  restore();
  assert.equal(output.warn, originalWarn);
  await logger.flush();

  const file = msbLogPath(data);
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n');
  assert.equal(lines.length, 5);
  for (const line of lines) assert.match(line, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
  assert.match(lines[0], /WARN The node lost a peer\. Retrying\.$/);
  assert.match(lines[1], /ERROR Read failed\. Error: Missing block/);
  assert.match(lines[2], /INFO \[MSB\].*msb_replication_stalled/);
  assert.match(lines[3], /INFO \[MSB\].*msb_replication_reconnect_all/);
  assert.equal(lines[4].length, 2_000);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
});

test('MSB diagnostics rotate at two MiB and the logs command reads both copies', async t => {
  const data = await scratchDirectory(t);
  const file = msbLogPath(data);
  const limit = 2 * 1024 * 1024;
  await mkdir(dirname(file), { mode: 0o755 });
  const filled = Buffer.alloc(limit - 16, '\n');
  filled.write('Old testnet data');
  await writeFile(file, filled, { mode: 0o644 });
  const logger = createMsbLog(data);
  logger.write('WARN', 'First rotation');
  await logger.flush();
  assert.equal((await stat(file + '.1')).size, filled.length);
  assert.equal((await stat(file + '.1')).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(file))).mode & 0o777, 0o700);
  assert.match(await readFile(file, 'utf8'), /First rotation/);

  filled.write('New testnet data');
  await writeFile(file, filled);
  logger.write('ERROR', 'Second rotation');
  await logger.flush();
  assert.deepEqual((await readdir(dirname(file))).sort(), ['msb.log', 'msb.log.1']);
  assert.match((await readFile(file + '.1', 'utf8')).trimEnd(), /^New testnet data$/);
  assert.ok((await stat(file)).size < limit);
  await writeFile(logPath(data), 'Challenge started.\n');
  assert.match(await cli(data, 'logs'), /^Challenge started\.\nNew testnet data\n.*ERROR Second rotation$/);
});

test('MSB logging absorbs formatting and disk errors and can write again', async t => {
  const data = await scratchDirectory(t);
  const logs = join(data, 'logs');
  await writeFile(logs, 'This path is a file.');
  const logger = createMsbLog(data);
  const unprintable = { toString() { throw new Error('Formatting failed.'); } };
  assert.doesNotThrow(() => logger.write('ERROR', '%s', unprintable));
  assert.doesNotThrow(() => logger.write('WARN', 'Cannot write yet.'));
  await assert.doesNotReject(logger.flush());
  await rm(logs);
  await mkdir(logs);
  await chmod(logs, 0o755);
  logger.write('INFO', 'Writing again.');
  await logger.flush();
  assert.match(await readFile(msbLogPath(data), 'utf8'), /Writing again/);
});

test('a burst of MSB lines beyond the queue limit is summarized instead of queued', async t => {
  const data = await scratchDirectory(t);
  const log = createMsbLog(data);
  for (let i = 0; i < 5_000; i++) log.write('WARN', 'burst line ' + i);
  await log.flush();
  log.write('WARN', 'after the burst');
  await log.flush();
  const lines = (await readFile(msbLogPath(data), 'utf8')).trimEnd().split('\n');
  assert.ok(lines.length <= 1_002, 'queued lines are bounded: ' + lines.length);
  assert.match(lines.at(-2), /WARN Skipped 4000 log lines during a burst\./);
  assert.match(lines.at(-1), /after the burst/);
});
