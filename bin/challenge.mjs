#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { callControl, logPath, serve, waitForControl } from '../src/control.mjs';
import { runMcp } from '../src/mcp.mjs';
import { msbLogPath } from '../src/msb-log.mjs';
import { amountInUnits, networkMode, tnk } from '../src/rails.mjs';
import { controlPath, dataPath } from '../src/storage.mjs';
import { WalletStore } from '../src/wallet.mjs';

const usage = `Trac Testnet Challenge
  challenge start [--foreground] [--network private|testnet] [--data DIRECTORY] [--read-only | --tnk-budget AMOUNT]
  challenge stop | status --json | logs | mcp | console
  challenge home-router [on|off] [--data DIRECTORY]
  challenge wallet create | import PATH | show
  challenge key info [--file PATH] --json
  challenge network up [PEER_COUNT] | down | status
  challenge validator status | request-whitelist | check-whitelist | join [PEER] | leave [PEER]
  challenge mission quote [JSON_OPTIONS]
  challenge mission list | run ID [JSON_OPTIONS] [--long] | stop | abandon [REASON] | autopilot [JSON_OPTIONS] [--long]
  challenge mission write ID PATH | show ID | delete ID | settings [JSON_OPTIONS]
  challenge performance run [JSON_OPTIONS] [--long] | results [RUN_ID]
  challenge findings list | create JSON | show FINGERPRINT | repro FINGERPRINT
  challenge findings file FINGERPRINT [--confirm] | report-private FINGERPRINT [--confirm]
  challenge transfer TO AMOUNT [--confirm-tnk TOTAL]
  Testnet validator join and leave also take --confirm-tnk TOTAL.
  challenge htlc lock|claim|refund JSON
  challenge call TOOL [JSON]`;

function parseOptions(input) {
  const positional = [];
  const options = {};
  for (let i = 0; i < input.length; i++) {
    const arg = input[i];
    if (['--data', '--network', '--tnk-budget', '--confirm-tnk', '--file'].includes(arg)) {
      const value = input[++i];
      if (!value || value.startsWith('--')) throw new Error('Enter a value after ' + arg + '.');
      options[arg.slice(2)] = value;
    } else if (['--foreground', '--json', '--confirm', '--long', '--read-only'].includes(arg)) {
      options[arg.slice(2)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, options };
}

function json(value, fallback = {}) {
  if (value === undefined) return fallback;
  try { return JSON.parse(value); } catch { throw new Error('Enter a JSON object for the tool arguments.'); }
}

const unprefixedTool = name => name.replace(/^(challenge|lab)_/, '');
const out = value => process.stdout.write(JSON.stringify(value) + '\n');
const offline = error => error.message === 'The Challenge is not running.';
const direct = new Map([
  ['node-status', 'node_status'], ['epochs', 'epochs'], ['endpoints-check', 'endpoints_check'],
]);

async function status(call) {
  try { return await call('status'); } catch (error) {
    if (offline(error)) return { running: false };
    throw error;
  }
}

async function start(data, mode, options, call) {
  const readOnly = options['read-only'] === true;
  const requestedBudget = options['tnk-budget'];
  if ((readOnly || requestedBudget !== undefined) && mode !== 'testnet') throw new Error('These options require --network testnet.');
  if (readOnly && requestedBudget !== undefined) throw new Error('A TNK budget requires a wallet-backed session.');
  const tnkBudget = requestedBudget === undefined ? undefined : tnk(amountInUnits(requestedBudget, { allowZero: true }));
  if (options.foreground) {
    const daemon = await serve(data, mode, { readOnly, tnkBudget, captureConsole: true });
    await daemon.done;
    return;
  }
  const current = await status(call);
  if (current.running) {
    if (current.mode !== mode) throw new Error('Stop the running Challenge before switching networks.');
    if (mode === 'testnet' && (readOnly && current.testnetSession !== 'reader' ||
        !readOnly && current.testnetSession === 'reader' ||
        tnkBudget !== undefined && tnkBudget !== current.spending?.cap)) {
      throw new Error('Stop the running Challenge before changing its testnet session or TNK budget.');
    }
    return current;
  }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', '--foreground',
    '--data', data, '--network', mode, ...(readOnly ? ['--read-only'] : []),
    ...(tnkBudget === undefined ? [] : ['--tnk-budget', tnkBudget])], { detached: true, stdio: 'ignore' });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  const started = await waitForControl(data, child);
  if (started.mode !== mode) throw new Error('Another Challenge started with a different network.');
  return started;
}

async function stop(data, call) {
  try { await call('shutdown'); } catch (error) {
    if (offline(error)) return { running: false };
    throw error;
  }
  for (let i = 0; i < 300; i++) {
    const owned = await stat(controlPath(data, 'lock')).then(() => true, error => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
    if (!owned) return { running: false };
    await delay(100);
  }
  throw new Error('The Challenge is still stopping.');
}

function readLog(file) {
  return readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
}

const msbLines = contents => contents ? contents.trimEnd().split('\n').slice(-200) : [];

async function command(input) {
  const { positional: [group, action, arg, more], options } = parseOptions(input);
  if (!group || group === '--help' || group === 'help') return process.stdout.write(usage + '\n');
  const mode = networkMode(options.network);
  const data = await dataPath(options.data);
  const call = (name, args) => callControl(data, name, args);

  if (group === 'start') return start(data, mode, options, call);
  if (group === 'stop') return stop(data, call);
  if (group === 'status') return status(call);
  if (group === 'home-router') {
    if (arg !== undefined || (action !== undefined && action !== 'on' && action !== 'off')) {
      throw new Error('Use challenge home-router [on|off].');
    }
    return call('home_router', action === undefined ? {} : { enable: action === 'on' });
  }
  if (group === 'logs') {
    const file = msbLogPath(data);
    const [activity, diagnostics] = await Promise.all([readLog(logPath(data)), readLog(file)]);
    const activityTail = activity.split('\n').slice(-201).join('\n');
    const current = msbLines(diagnostics);
    const previous = current.length < 200 ? msbLines(await readLog(file + '.1')) : [];
    const msbTail = [...previous, ...current].slice(-200).join('\n');
    if (activityTail) process.stdout.write(activityTail);
    if (msbTail) process.stdout.write((activityTail && !activityTail.endsWith('\n') ? '\n' : '') + msbTail + '\n');
    return;
  }
  if (group === 'mcp') return runMcp(data);
  if (group === 'console') {
    process.stdout.write('Enter a Challenge tool name followed by optional JSON. Type exit to close.\n');
    const lines = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    lines.setPrompt('challenge> ');
    lines.prompt();
    for await (const line of lines) {
      const [, name, raw] = line.trim().match(/^(\S+)(?:\s+(.*))?$/) ?? [];
      if (name === 'exit') break;
      if (name) {
        try {
          const { confirmed, ...args } = json(raw);
          out(await call(unprefixedTool(name), args));
        } catch (error) {
          process.stderr.write(error.message + '\n');
        }
      }
      lines.prompt();
    }
    lines.close();
    return;
  }
  if (group === 'key' && action === 'info') {
    return new WalletStore(data).info(typeof options.file === 'string' ? options.file : undefined);
  }
  if (group === 'wallet') {
    const name = { create: 'wallet_create', import: 'wallet_import', show: 'wallet' }[action];
    if (name) {
      try { return await call(name, { file: arg }); } catch (error) {
        if (!offline(error)) throw error;
        const store = new WalletStore(data);
        if (action === 'create') return store.create();
        if (action === 'import') return store.import(arg);
        return { address: (await store.load()).address, balance: null, unit: 'TNK' };
      }
    }
  }
  if (direct.has(group)) return call(direct.get(group));
  if (group === 'network' && ['up', 'down', 'status'].includes(action)) {
    return call('network_' + action, { peers: arg === undefined ? undefined : Number(arg) });
  }
  if (group === 'validator' && ['status', 'join', 'leave', 'request-whitelist', 'check-whitelist'].includes(action)) {
    const name = action === 'check-whitelist' ? 'check_whitelist' : 'validator_' + action.replace('-', '_');
    return call(name, { peer: arg === undefined ? undefined : Number(arg), confirmTnk: options['confirm-tnk'] });
  }
  if (group === 'mission') {
    if (action === 'list') return call('mission_list');
    if (action === 'quote') return call('testnet_quote', { ...json(arg), action: 'missions' });
    if (action === 'write') {
      if (!arg || !more) throw new Error('Enter the mission ID and ES module path.');
      return call('mission_write', { id: arg, source: await readFile(more, 'utf8') });
    }
    if (action === 'show' || action === 'delete') return call('mission_' + action, { id: arg });
    if (action === 'settings') return call('mission_settings', json(arg));
    if (action === 'stop') return call('mission_stop');
    if (action === 'abandon') return call('mission_abandon', arg ? { reason: arg } : {});
    if (action === 'run' || action === 'autopilot') {
      const args = { ...json(action === 'run' ? more : arg), ...(options.long && { long: true }) };
      if (options.network !== undefined) args.network = options.network;
      if (options['confirm-tnk'] !== undefined) args.confirmTnk = options['confirm-tnk'];
      return action === 'run' ? call('mission_run', { ...args, id: arg }) : call('autopilot', args);
    }
  }
  if (group === 'performance') {
    if (action === 'run') return call('performance_run', { ...json(arg), ...(options.long && { long: true }) });
    if (action === 'results') return call('performance_results', { run: arg });
  }
  if (group === 'findings') {
    if (action === 'list') return call('findings');
    if (action === 'create') return call('finding_create', json(arg));
    const name = { show: 'finding_show', file: 'finding_file', 'report-private': 'finding_report_private', repro: 'repro' }[action];
    if (name) return call(name, { fingerprint: arg, confirmed: options.confirm === true, confirmTnk: options['confirm-tnk'] });
  }
  if (group === 'call' && action) {
    const { confirmed, ...args } = json(arg);
    return call(unprefixedTool(action), args);
  }
  if (group === 'transfer') return call('transfer', { to: action, amount: arg, confirmTnk: options['confirm-tnk'] });
  if (group === 'htlc' && ['lock', 'claim', 'refund'].includes(action)) return call('htlc_' + action, json(arg));
  throw new Error('Unknown Challenge command. Run challenge --help.');
}

try {
  const result = await command(process.argv.slice(2));
  if (result !== undefined && typeof result === 'object') out(result);
} catch (error) {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
}
