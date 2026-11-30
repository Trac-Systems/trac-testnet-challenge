import { createInterface } from 'node:readline';
import { types } from 'node:util';

const stringify = JSON.stringify.bind(JSON);
const send = process.stdout.write.bind(process.stdout);
const exit = process.exit.bind(process);
const reply = createInterface({ input: process.stdin });
const write = message => send(stringify(message) + '\n');

let tail = Promise.resolve();
let nextId = 0;
const request = (action, ...args) => {
  const next = tail.then(() => new Promise((resolve, reject) => {
    const id = ++nextId;
    reply.once('line', line => {
      try {
        const response = JSON.parse(line);
        if (response.id !== id) throw new Error('Invalid Challenge reply.');
        if (response.error) {
          const error = new Error(response.error);
          if (response.resultCode !== undefined) error.resultCode = response.resultCode;
          throw error;
        }
        resolve(response.value);
      } catch (error) { reject(error); }
    });
    write({ id, action, args });
  }));
  tail = next.catch(() => {});
  return next;
};

for (const level of ['log', 'info', 'debug', 'warn', 'error']) console[level] = () => {};
try {
  const plugin = await import('./mission.mjs');
  if (!types.isAsyncFunction(plugin.run)) throw new Error('Export an async run(kit) function.');
  if (process.argv[2] === 'validate') {
    write({ type: 'done', value: plugin.meta });
  } else {
    const api = names => Object.freeze(Object.fromEntries(names.map(name => [name, (...args) => request(name, ...args)])));
    const kit = Object.freeze({
      ...api(['node', 'epochs', 'balance', 'transfer', 'prepareTransfer', 'sendPrepared', 'restart', 'checkEndpoints',
        'htlcLock', 'htlcClaim', 'htlcRefund', 'getHtlc', 'deploySubnet', 'subnet', 'report', 'log']),
      network: Object.freeze({ up: () => request('networkUp'), down: () => request('networkDown'), status: () => request('networkStatus') }),
      rpc: Object.freeze({ get: path => request('rpcGet', path) }),
      resultCodes: await request('resultCodes'),
    });
    // stdout carries the Challenge protocol, so console output goes to the mission log instead.
    for (const level of ['log', 'info', 'debug', 'warn', 'error']) {
      console[level] = (...args) => { kit.log(args.map(value => typeof value === 'string' ? value : stringify(value)).join(' ')).catch(() => {}); };
    }
    const value = await plugin.run(kit);
    await tail;
    write({ type: 'done', value });
  }
} catch (error) {
  write({ type: 'error', message: String(error?.message ?? error).slice(0, 2000) });
}
reply.close();
process.stdin.pause();
// Active handles created by the module cannot hold a terminal result open.
process.stdout.write('', () => exit(0));
