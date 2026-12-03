import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, GetPromptRequestSchema, ListPromptsRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { callControl } from './control.mjs';
import { maxWaitSeconds } from './mission-options.mjs';
import { missionGuide, START_PROMPT } from './start-prompt.mjs';
import { challengeVersion } from './versions.mjs';

const string = { type: 'string' };
const integer = { type: 'integer' };
const hash = { type: 'string', pattern: '^[a-fA-F0-9]{64}$' };
const boolean = { type: 'boolean' };
const performanceOptions = { long: boolean, p95Ms: integer, errorPercent: { type: 'number' } };
const timeOptions = { seconds: integer, minutes: { type: 'number' }, tnk: string };
const missionOptions = { ...timeOptions, writesPerSecond: integer, ...performanceOptions };
const waitSeconds = { type: 'integer', minimum: 1, maximum: maxWaitSeconds };
const notices = { read: { readOnlyHint: true }, local: { openWorldHint: false } };
const testnetConsent = { confirmTnk: { type: 'string', description: 'Exact user-approved total TNK from challenge_testnet_quote.' }, previousTx: hash };
const toolPrefix = 'challenge_';
const startPrompt = {
  name: 'challenge_start',
  description: 'Run the Challenge continuously: built-in missions, then your own custom missions.',
};
const specs = [
  ['status', 'Read the Challenge status.', {}, [], 'read'],
  ['start_prompt', 'Read the instructions for running the Challenge continuously.', {}, [], 'read'],
  ['mission_guide', 'Read how to write a custom mission: module format, kit methods and how pass or fail is decided.', {}, [], 'read'],
  ['notes', 'Read your latest 50 Challenge notes, newest last.', {}, [], 'read'],
  ['note_add', 'Save a short note for a future Challenge session.', { text: { type: 'string', minLength: 1, maxLength: 300 } }, ['text'], 'local'],
  ['wallet', 'Read the wallet address and confirmed balance.', {}, [], 'read'],
  ['wallet_create', 'Create a Challenge wallet and connect it in a public testnet setup session.', {}, []],
  ['faucet_link', 'Check how this Challenge session is funded.', {}, [], 'read'],
  ['node_status', 'Read MSB replication and node status.', {}, [], 'read'],
  ['validator_status', 'Read the wallet’s validator role.', {}, [], 'read'],
  ['validator_request_whitelist', 'Open a validator whitelist request (a GitHub issue in Trac-Systems/trac-testnet-challenge). Pass ' +
    'confirmTnk "0.33" with the user\'s approval to join as a validator automatically once whitelisted (0.30 stake + 0.03 fee).',
    { confirmTnk: { type: 'string', description: 'Exact user-approved TNK for the automatic join: 0.33.' }, joinWhenWhitelisted: boolean }, []],
  ['validator_join', 'Join as a validator. Public testnet stake and fee require an exact TNK confirmation.', { peer: integer, ...testnetConsent }, []],
  ['validator_leave', 'Leave the validator role. The public testnet fee requires an exact TNK confirmation.', { peer: integer, ...testnetConsent }, []],
  ['request_whitelist', 'Open a validator whitelist request (a GitHub issue in Trac-Systems/trac-testnet-challenge). Pass ' +
    'confirmTnk "0.33" with the user\'s approval to join as a validator automatically once whitelisted (0.30 stake + 0.03 fee).',
    { confirmTnk: { type: 'string', description: 'Exact user-approved TNK for the automatic join: 0.33.' }, joinWhenWhitelisted: boolean }, []],
  ['check_whitelist', 'Check the wallet’s whitelist status.', {}, [], 'read'],
  ['testnet_quote', 'Read the total TNK debit, fees and stake before asking the user to confirm a testnet write.',
    { action: { type: 'string', pattern: '^(transfer|become_validator|unstake)$' }, to: string, amount: string }, ['action'], 'read'],
  ['become_validator', 'Join as a validator. Public testnet stake and fee require an exact TNK confirmation.', testnetConsent, []],
  ['unstake', 'Leave the validator role. The public testnet fee requires an exact TNK confirmation.', testnetConsent, []],
  ['transfer', 'Transfer TNK and wait for signed confirmation. Public testnet transfers require an exact TNK confirmation.',
    { from: integer, to: string, amount: string, ...testnetConsent }, ['to', 'amount']],
  ['htlc_lock', 'Fund a private escrow until its refund epoch.', {
    from: integer, amount: string, claimAddress: string, refundAddress: string, hashLock: hash, refundEpoch: string,
  }, ['amount', 'claimAddress', 'hashLock', 'refundEpoch'], 'local'],
  ['htlc_claim', 'Claim a private escrow before the refund epoch.', { from: integer, lockId: hash, preimage: hash }, ['lockId', 'preimage'], 'local'],
  ['htlc_refund', 'Refund a private escrow once the refund epoch is reached.', { from: integer, lockId: hash }, ['lockId'], 'local'],
  ['epochs', 'Read the signed epoch and consensus configuration.', {}, [], 'read'],
  ['endpoints_check', 'Compare local MSB RPC reads with signed state.', {}, [], 'read'],
  ['missions_list', 'List private missions and their most recent results.', {}, [], 'read'],
  ['mission_list', 'List built-in and custom missions, results and autopilot progress.', {}, [], 'read'],
  ['mission_write', 'Save a custom functional mission: one ES module with a literal export const meta = {...} and export async function run(kit). Saving reads meta as data and runs no code.',
    { id: string, source: string }, ['id', 'source'], 'local'],
  ['mission_show', 'Read a mission, its custom source and its recent results.', { id: string }, ['id'], 'read'],
  ['mission_delete', 'Delete a saved custom mission.', { id: string }, ['id'], 'local'],
  ['mission_settings', 'Read or save Explore limits and optional contact information sent with findings.',
    { explore: boolean, pluginTnkCap: string, autoIssueDailyLimit: integer, contact: { type: 'string', maxLength: 100 } }, [], 'local'],
  ['mission_run', 'Start one bounded private mission. Set waitSeconds to wait for its result. A custom mission runs its saved JavaScript as a normal Node process under your user account with network access (not sandboxed), within its time, memory and TNK limits.', { id: string, ...missionOptions, waitSeconds }, ['id'], 'local'],
  ['mission_stop', 'Stop the active private mission.', {}, [], 'local'],
  ['autopilot', 'Run built-in checks, then explore for up to 60 minutes. Set skipBuiltIns to go straight to Explore and waitSeconds to wait until Explore is ready or the run ends.',
    { focus: string, ...missionOptions, skipBuiltIns: boolean, waitSeconds }, [], 'local'],
  ['performance_run', 'Start the five checks on disposable private networks. Set long for the full load and ten-minute run.',
    { ...timeOptions, ...performanceOptions }, [], 'local'],
  ['performance_results', 'Read private Performance results and capacity points.', { run: string }, [], 'read'],
  ['network_up', 'Start a fresh private network with an admin and the requested number of funded peers.', { peers: integer }, [], 'local'],
  ['network_down', 'Shut down the private network and discard its temporary ledger.', {}, [], 'local'],
  ['network_status', 'Read the private network status.', {}, [], 'read'],
  ['findings', 'List local findings.', {}, [], 'read'],
  ['finding_create', 'Save a finding with a private Challenge mission and evidence.', {
    title: string, repro: { type: 'object', properties: { mission: string, steps: string }, required: ['mission', 'steps'], additionalProperties: false },
    evidence: string, security: boolean,
  }, ['title', 'repro', 'evidence'], 'local'],
  ['finding_show', 'Read a local finding and its reproduction steps.', { fingerprint: hash }, ['fingerprint'], 'read'],
  ['finding_file', 'Preview the public issue. The operator submits it with the Challenge CLI.', { fingerprint: hash }, ['fingerprint'], 'read'],
  ['finding_report_private', 'Preview the private report. The operator submits it with the Challenge CLI.', { fingerprint: hash }, ['fingerprint'], 'read'],
  ['repro', 'Run the recorded functional mission on the private network.', { fingerprint: hash }, ['fingerprint'], 'local'],
];

export function makeMcp(call) {
  const server = new Server({ name: 'trac-testnet-challenge', version: challengeVersion() }, { capabilities: { tools: {}, prompts: {} } });
  const tools = specs.map(([name, description, properties, required, hint]) => ({
    name: toolPrefix + name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: notices[hint],
  }));

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(ListPromptsRequestSchema, () => ({ prompts: [startPrompt] }));
  server.setRequestHandler(GetPromptRequestSchema, ({ params }) => {
    if (params.name !== startPrompt.name) throw new Error('Unknown Challenge prompt.');
    return { messages: [{ role: 'user', content: { type: 'text', text: START_PROMPT } }] };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = tools.find(tool => tool.name === params.name);
      if (!tool) throw new Error('Unknown Challenge tool.');
      const args = params.arguments ?? {};
      const { properties, required } = tool.inputSchema;
      if (required.some(key => !Object.hasOwn(args, key)) || Object.keys(args).some(key => !Object.hasOwn(properties, key))) {
        throw new Error('Check the arguments for ' + tool.name + '.');
      }
      for (const [key, value] of Object.entries(args)) {
        const schema = properties[key];
        const valid = schema.type === 'integer' ? Number.isInteger(value) :
          schema.type === 'object' ? value && typeof value === 'object' && !Array.isArray(value) :
            typeof value === schema.type;
        if (!valid || (schema.pattern && !new RegExp(schema.pattern).test(value))) throw new Error('Check the value of ' + key + '.');
      }
      const result = tool.name === 'challenge_start_prompt' ? { prompt: START_PROMPT }
        : tool.name === 'challenge_mission_guide' ? { guide: await missionGuide() }
        : await call(tool.name.slice(toolPrefix.length), args);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: error.message }] };
    }
  });
  return server;
}

export async function runMcp(data) {
  const server = makeMcp((method, args) => callControl(data, method, args));
  await server.connect(new StdioServerTransport());
}
