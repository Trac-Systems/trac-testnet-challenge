import { access, chmod, link, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { exportWallet, importFromFile, WalletProvider } from 'trac-wallet';
import { createConfig, ENV } from 'trac-msb/src/config/env.js';
import { privateDir } from './storage.mjs';

export const walletConfig = createConfig(ENV.TESTNET1);

export async function generateWallet() {
  return new WalletProvider(walletConfig).generate({ derivationPath: walletConfig.derivationPath });
}

export class WalletStore {
  constructor(data, password = process.env.CHALLENGE_WALLET_PASSWORD ?? process.env.LAB_WALLET_PASSWORD ?? '', directory = 'node') {
    this.directory = join(data, directory);
    this.path = join(this.directory, 'keypair.json');
    this.password = Buffer.from(password);
  }

  async load() {
    return this.#read(this.path, this.password);
  }

  async loadOrCreate() {
    try {
      await access(this.path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await this.create();
    }
    return this.load();
  }

  async create() {
    return this.#save(await generateWallet());
  }

  // Public information only, for AgentHub Keys: never creates or rewrites the key file.
  async info(file = this.path) {
    const wallet = await this.#read(file, this.password);
    return { address: wallet.address, note: 'Trac testnet wallet used by the Challenge.' };
  }

  async import(file, password = process.env.CHALLENGE_WALLET_IMPORT_PASSWORD ?? process.env.LAB_WALLET_IMPORT_PASSWORD) {
    if (typeof file !== 'string' || !file) throw new Error('Choose a Trac wallet keypair file to import.');
    const inputPassword = password === undefined ? this.password : Buffer.from(password);
    try {
      return await this.#save(await this.#read(file, inputPassword));
    } finally {
      if (inputPassword !== this.password) inputPassword.fill(0);
    }
  }

  async #read(path, password) {
    let wallet;
    try {
      wallet = await importFromFile(path, password, walletConfig.addressPrefix);
    } catch {
      throw new Error('Could not open the Challenge wallet. Check the keypair file and password.');
    }
    if (!wallet.address.startsWith(walletConfig.addressPrefix + '1')) {
      throw new Error('Choose a wallet with a beta testnet address.');
    }
    return wallet;
  }

  async #save(wallet) {
    await privateDir(this.directory);
    const tmp = await mkdtemp(join(this.directory, '.wallet-'));
    try {
      const file = join(tmp, 'keypair.json');
      exportWallet(wallet, file, this.password);
      await chmod(file, 0o600);
      await link(file, this.path);
      return { address: wallet.address };
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('A Challenge wallet already exists in this data folder.');
      throw error;
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
}
