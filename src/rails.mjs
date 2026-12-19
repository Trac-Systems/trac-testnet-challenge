import { setTimeout as delay } from 'node:timers/promises';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { decimalStringToBigInt, bigIntToDecimalString } from 'trac-msb/src/utils/amountSerialization.js';

export const HOST = '127.0.0.1';
export const BETA_CHANNEL = '2222trac2network2msb2testnet2222';
export const BETA_BOOTSTRAP = 'c184f4ad8e9cf5e911f9415b60e7dcfb30aed73ebd8a402ef68e1b154624f5ef';
export const BETA_DHT = Object.freeze([
  '116.202.214.149:10001', '157.180.12.214:10001',
  'node1.hyperdht.org:49737', 'node2.hyperdht.org:49737', 'node3.hyperdht.org:49737',
]);
export const READER_LIMIT_MS = 10 * 60_000;
export const PRIVATE_NETWORK_ID = 0x4c42;
const BETA_NETWORK_ID = 919;
const MAINNET_BOOTSTRAP = 'acbc3a4344d3a804101d40e53db1dda82b767646425af73599d4cd6577d69685';
const options = {
  host: HOST, enableInteractiveMode: false, enableRoleRequester: false,
  enableTxApplyLogs: false, enableErrorApplyLogs: false, enableLogTimestamp: false,
};
const privateNetworks = new WeakMap();
const testnetWriters = new WeakSet();

export function networkMode(mode = 'private') {
  if (mode !== 'private' && mode !== 'testnet') throw new Error('Choose private or testnet. Mainnet is refused.');
  return mode;
}

export function readerConfig(storesDirectory, homeRouter = false) {
  return betaConfig(storesDirectory, false, homeRouter);
}

export function testnetConfig(storesDirectory, homeRouter = false) {
  const config = betaConfig(storesDirectory, true, homeRouter);
  testnetWriters.add(config);
  return config;
}

function betaConfig(storesDirectory, enableWallet, homeRouter) {
  const config = createConfig(ENV.TESTNET1, {
    ...options, storesDirectory, bootstrap: BETA_BOOTSTRAP, channel: BETA_CHANNEL,
    dhtBootstrap: BETA_DHT, enableWallet, homeRouter,
    ...(enableWallet && { maxPeers: 64, maxParallel: 16, maxServerConnections: 32, maxClientConnections: 32 }),
  });
  if (!isBetaConfig(config) || config.enableWallet !== enableWallet) {
    throw new Error('Unexpected public testnet configuration.');
  }
  return config;
}

function isBetaConfig(config) {
  return config.networkId === BETA_NETWORK_ID && config.bootstrap.toString('hex') === BETA_BOOTSTRAP &&
    config.channel.toString() === BETA_CHANNEL && config.dhtBootstrap === BETA_DHT &&
    config.host === HOST && !config.enableRoleRequester && !config.enableInteractiveMode;
}

export function assertTestnetWriter(node) {
  const config = node?.config;
  if (!testnetWriters.has(config) || !isBetaConfig(config) || !config.enableWallet || !node.wallet) {
    throw new Error('This operation requires a wallet-backed public testnet session.');
  }
}

export function privateConfig(storesDirectory, { bootstrap, channel, dhtBootstrap }, epochInterval, { enableWallet = true } = {}) {
  const anchor = Buffer.from(bootstrap).toString('hex');
  if (!/^[a-f0-9]{64}$/.test(anchor) || anchor === BETA_BOOTSTRAP ||
      anchor === MAINNET_BOOTSTRAP || !/^[a-f0-9]{32}$/.test(channel) ||
      !dhtBootstrap?.length || !dhtBootstrap.every(host => /^127\.0\.0\.1:[1-9]\d{0,4}$/.test(host) && Number(host.split(':')[1]) <= 65535)) {
    throw new Error('Private MSB requires a fresh bootstrap, private channel and loopback discovery.');
  }
  const config = createConfig(ENV.DEVELOPMENT, {
    ...options, storesDirectory, bootstrap, channel, dhtBootstrap: Object.freeze([...dhtBootstrap]),
    validatorHealthCheckInterval: 60_000, enableWallet,
  });
  // Upstream development defaults share the mainnet signing ID. Give Challenge networks their own.
  const beta = createConfig(ENV.TESTNET1);
  const values = { networkId: PRIVATE_NETWORK_ID, epochInterval, epochBackoffDelay: 500,
    epochRemoteProposalTimeout: 2_000, epochSignatureTimeout: 4_000, indexerPendingRequestTimeout: 3_000 };
  for (const key of ['addressLength', 'addressPrefix', 'addressPrefixLength', 'bech32mHrpLength', 'derivationPath']) {
    values[key] = beta[key];
  }
  for (const [key, value] of Object.entries(values)) Object.defineProperty(config, key, { value });
  privateNetworks.set(config, { anchor, channel });
  return config;
}

export function assertPrivate(node) {
  const config = node?.config;
  const proof = privateNetworks.get(config);
  if (!proof || config.networkId !== PRIVATE_NETWORK_ID ||
      config.bootstrap.toString('hex') !== proof.anchor || config.channel.toString() !== proof.channel ||
      config.host !== HOST || config.enableRoleRequester) {
    throw new Error('This operation is available only on a running private Challenge network.');
  }
}

export function amountInUnits(amount, { allowZero = false } = {}) {
  if (typeof amount !== 'string' || !/^\d{1,39}(\.\d{1,18})?$/.test(amount)) {
    throw new Error('Enter a TNK amount with up to 18 decimal places.');
  }
  const units = decimalStringToBigInt(amount);
  if (units === 0n && !allowZero) throw new Error('The TNK amount must be greater than zero.');
  return units;
}

export const tnk = bigIntToDecimalString;

export async function waitFor(label, check, { timeout = 20_000, signal } = {}) {
  const deadline = performance.now() + timeout;
  do {
    signal?.throwIfAborted();
    const result = await check();
    if (result) return result;
    await delay(100, undefined, { signal });
  } while (performance.now() < deadline);
  throw new Error('Timed out waiting for ' + label + '.');
}
