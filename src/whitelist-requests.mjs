import { runGh } from './findings.mjs';
import { challengeVersion, msbVersion } from './versions.mjs';

// Validator whitelist requests are GitHub issues in the Challenge repository. The testnet operator whitelists the
// address and closes the issue. Before 0.2.6 a request was only saved to a local file and never reached anyone.
export const whitelistRepo = 'Trac-Systems/trac-testnet-challenge';
const root = 'https://github.com/' + whitelistRepo;
const marker = address => '<!-- challenge-whitelist:' + address + ' -->';

export function whitelistIssue(address) {
  const title = 'Validator whitelist request: ' + address;
  const body = [
    'Please whitelist this Challenge wallet on the public MSB testnet so it can become a validator.',
    'Address: `' + address + '`',
    'Trac Testnet Challenge ' + challengeVersion() + ', MSB ' + msbVersion() + '.',
    'Once the address is whitelisted, the Challenge joins as a validator on its own if the tester agreed to the 0.33 TNK ' +
      'stake and fee. Close this issue after whitelisting.',
    marker(address),
  ].join('\n\n');
  const link = root + '/issues/new?' + new URLSearchParams({ title, body }).toString();
  return { title, body, link };
}

function issueUrl(value) {
  const url = typeof value === 'string' ? value.trim() : '';
  if (!url.startsWith(root + '/issues/') || !/^\d+$/.test(url.slice(root.length + '/issues/'.length))) {
    throw new Error('The filing service did not return a whitelist issue link.');
  }
  return url;
}

export function whitelistIssues(gh = runGh) {
  return {
    async available() {
      await gh(['auth', 'status', '--hostname', 'github.com'], undefined, { timeout: 5_000 });
      return true;
    },
    async find(address) {
      const issues = JSON.parse(await gh(['issue', 'list', '--repo', 'github.com/' + whitelistRepo, '--state', 'open',
        '--search', address + ' in:body', '--json', 'body,url'], undefined, { timeout: 10_000 }));
      const found = issues.find(issue => issue.body?.includes(marker(address)))?.url;
      return found && issueUrl(found);
    },
    async create(title, body) {
      return issueUrl(await gh(['issue', 'create', '--repo', 'github.com/' + whitelistRepo, '--title=' + title,
        '--body-file', '-'], body, { timeout: 25_000 }));
    },
  };
}

/** Try the wallet relay, then GitHub CLI, then a link the tester can open. */
export async function fileWhitelistRequest(client, address, relay) {
  if (relay) {
    try {
      const { url } = await relay.whitelist(address);
      return { filed: true, url: issueUrl(url) };
    } catch {
      // The CLI and the prefilled link continue to work if the relay is unavailable.
    }
  }
  const issue = whitelistIssue(address);
  const signedIn = await Promise.resolve().then(() => client.available()).catch(() => false);
  if (!signedIn) return { filed: false, link: issue.link };
  const existing = await client.find(address).catch(() => undefined);
  if (existing) return { filed: true, url: existing, reused: true };
  try {
    return { filed: true, url: await client.create(issue.title, issue.body) };
  } catch {
    return { filed: false, link: issue.link };
  }
}
