import { challengeVersion } from './versions.mjs';
import { filedEvidence, findingKey } from './finding-key.mjs';

export const RELAY = 'https://openmayhem.ai/agenthub/v1';

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export function createRelay({ loadWallet, fetch = globalThis.fetch, now = Date.now }) {
  async function submit(route, address, fields) {
    const wallet = await loadWallet();
    if (wallet.address !== address) throw new Error('The Challenge wallet changed before filing.');
    const body = { ...fields, address, publicKey: Buffer.from(wallet.publicKey).toString('hex'),
      signedAt: new Date(now()).toISOString(), version: challengeVersion() };
    const message = 'trac-testnet-challenge/' + route + '/v1\n' + canonical(body);
    const signature = Buffer.from(wallet.sign(Buffer.from(message, 'utf8'))).toString('hex');
    const response = await fetch(RELAY + '/challenge/' + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, signature }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('The Challenge relay could not accept the submission.');
    }
    return response.json();
  }

  return {
    whitelist: address => submit('whitelist', address, {}),
    finding(address, finding, contact) {
      const { title, repro, security } = finding;
      const evidence = filedEvidence(finding);
      // The relay computes this key itself from what it receives; sending it keeps older relays working.
      const fingerprint = findingKey({ title, repro, evidence });
      return submit('finding', address, { fingerprint, title, repro: { mission: repro.mission, steps: repro.steps }, evidence, security,
        ...(contact && { contact }) });
    },
  };
}
