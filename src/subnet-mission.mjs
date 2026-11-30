import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { OperationType } from 'trac-msb/src/utils/constants.js';
import { balance, checkBurn, fee, snapshot } from './mission-checks.mjs';
import { assertPrivate, waitFor } from './rails.mjs';

// The trac-peer beta is not published yet, so a release ships without it. Developers point CHALLENGE_TRAC_PEER_DIR at a
// checkout of the beta branch; once the branch is published it becomes a dependency pinned by commit.
async function loadTracPeer() {
  const dir = process.env.CHALLENGE_TRAC_PEER_DIR || process.env.LAB_TRAC_PEER_DIR;
  const base = dir ? pathToFileURL(resolve(dir) + '/') : null;
  try {
    return base
      ? { peer: await import(new URL('src/index.js', base)), handlers: await import(new URL('src/terminal/handlers.js', base)) }
      : { peer: await import('trac-peer'), handlers: await import('trac-peer/src/terminal/handlers.js') };
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return null;
  }
}

async function subnet(ctx) {
  const { network, signal } = ctx;
  const requester = network.peer(2);
  const validator = network.peer(3);
  assertPrivate(requester);
  assertPrivate(validator);
  const loaded = await loadTracPeer();
  if (!loaded) return { blocked: true, message: 'Waiting for the trac-peer beta branch.' };
  const { Contract, Peer, Protocol, Wallet, createConfig, ENV } = loaded.peer;
  const { TerminalHandlers } = loaded.handlers;
  // The fixture wallet is already funded in MSB and never needs to leave memory.
  class SubnetWallet extends Wallet {
    async initKeyPair() {
      await this.ready;
      await this.generateKeyPair(requester.wallet.mnemonic, requester.config.derivationPath);
    }
  }
  class Counter extends Contract {
    constructor(protocol, config) {
      super(protocol, config);
      this.addFunction('increment');
    }

    async increment() {
      await this.put('count', (await this.get('count') ?? 0) + this.value);
    }
  }

  const directory = await mkdtemp(join(network.directory, 'subnet-'));
  let peer;
  try {
    const config = createConfig(ENV.DEVELOPMENT, {
      storesDirectory: directory, channel: randomBytes(16).toString('hex'),
      dhtBootstrap: network.identity.dhtBootstrap, enableBackgroundTasks: true, enableInteractiveMode: false,
    });
    const wallet = new SubnetWallet({ networkPrefix: requester.config.addressPrefix, derivationPath: requester.config.derivationPath });
    peer = new Peer({ config, msb: requester, wallet, protocol: Protocol, contract: Counter });
    await peer.ready();
    assert.equal(wallet.publicKey, requester.wallet.publicKey.toString('hex'));
    const { instance: protocol } = peer.protocol;
    const address = requester.wallet.address;
    const validatorAddress = validator.wallet.address;
    let before = await snapshot(network, { signal });
    await ctx.spend(fee);
    const deployment = await network.withValidator(requester, validator, () => new TerminalHandlers(peer).deploySubnet(), signal);
    const bootstrap = deployment.bdo.bs;
    const deployed = deployment.bdo.tx;
    await network.sync('signed subnet deployment and registration', async node =>
      (await node.getConfirmedTxInfo(deployed))?.decoded.type === OperationType.BOOTSTRAP_DEPLOYMENT &&
      Boolean(await node.state.getRegisteredBootstrapEntry(bootstrap)), { signal });
    let after = await snapshot(network, { signal });
    assert.equal(balance(before, address) - balance(after, address), fee);
    assert.equal(balance(after, validatorAddress) - balance(before, validatorAddress), fee * 3n / 4n);
    checkBurn(before, after);
    const transactions = [];
    for (const [value, count] of [[2, 2], [3, 5]]) {
      before = after;
      await ctx.spend(fee);
      const input = { type: 'increment', value };
      const payload = await network.withValidator(requester, validator, () => protocol.broadcastTransaction(input), signal);
      const tx = payload.txo.tx;
      await network.sync('the confirmed subnet transaction', async node =>
        (await node.getConfirmedTxInfo(tx))?.decoded.type === OperationType.TX, { signal });
      await waitFor('the signed subnet counter', async () => {
        await peer.base.update();
        return await protocol.getSigned('count') === count;
      }, { signal });
      const index = await protocol.getSigned('tx/' + tx);
      assert.ok(Number.isSafeInteger(index));
      const entry = await protocol.getSigned('txi/' + index);
      assert.deepEqual(entry.val, input);
      assert.equal(entry.err, null);
      assert.equal(entry.ipk, requester.wallet.publicKey.toString('hex'));
      assert.equal(entry.wp, validator.wallet.publicKey.toString('hex'));
      after = await snapshot(network, { signal });
      assert.equal(balance(before, address) - balance(after, address), fee);
      assert.equal(balance(after, validatorAddress) - balance(before, validatorAddress), fee / 2n);
      assert.equal(before.total - after.total, fee / 2n);
      transactions.push(tx);
    }
    assert.equal(await protocol.getSigned('txl'), 2);
    return { bootstrap, deployed, transactions, counter: 5, deploymentFee: '0.03', transactionFee: '0.03' };
  } finally {
    try {
      if (peer?.base) await peer.close();
    } finally {
      await peer?.store.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export const subnetMission = {
  id: 'subnet-deploy', area: 'subnets', label: 'Deploy a subnet and confirm two transactions', peers: 3,
  seconds: 65, writes: 3, tnk: '0.09',
  passRule: 'MSB registers the subnet and confirms both transactions. The signed subnet counter and documented TNK fee splits agree.',
  run: subnet,
};
