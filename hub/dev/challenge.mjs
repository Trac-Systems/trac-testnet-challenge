// Trac Testnet Challenge for the mock hub: one real MSB node on the beta testnet, the tester's wallet, the validator state
// machine, the test areas, findings and a private network for heavy tests. The hub only draws declared panels;
// everything Challenge-specific here is data (see page/API.md: kv, status, checks, tabs).
// Invented values. The address is not a real wallet.

const MIN = 60_000;
const HOUR = 60 * MIN;

export const FAUCET = 'https://faucet.trac.network/';
const ADDRESS = 'trac1q8v6zj4m0kq2w7r3xh5d9lfc8n2e6tuy4pa3s7gk0wd5vh9xr2mzq4x4mz';
const STAKE = 0.3;
const FEE = 0.03;
const MSB = '0.3.0-beta.4';

export function makeChallenge(now = Date.now(), seedSeries = []) {
  return {
    validator: 'validator', since: now - 2 * HOUR, requestedAt: now - 26 * HOUR, reason: null,
    balance: 4.67, peers: 31, epoch: 18204, synced: true, startedAt: now - 5 * HOUR - 12 * MIN,
    confirm: seedSeries.length ? seedSeries : confirmSeries(now),
    load: loadSeries(now),
    areas: [
      { id: 'tx', label: 'Transactions', state: 'pass', passed: 12, total: 12, lastRun: now - 4 * MIN, tip: 'Transfers, fees and confirmations, plus multisig, app fees and signed metadata, on your node.' },
      { id: 'htlc', label: 'HTLC', state: 'fail', passed: 10, total: 11, lastRun: now - 2 * MIN, text: 'Refund accepted one epoch early', tip: 'Lock, claim and refund, including deadlines at epoch boundaries.' },
      { id: 'epochs', label: 'Epochs', state: 'pass', passed: 6, total: 6, lastRun: now - 18 * MIN, tip: 'Epoch timing and time consensus as your node sees it.' },
      { id: 'endpoints', label: 'Endpoints', state: 'pass', passed: 14, total: 14, lastRun: now - 31 * MIN, tip: 'Every HTTP and RPC endpoint your node serves, with good and bad input.' },
      { id: 'subnets', label: 'Subnets', state: 'blocked', text: 'Needs the trac-peer beta', tip: 'Deploy a subnet and send subnet transactions. Starts once the trac-peer beta is out.' },
      { id: 'private', label: 'Private network', state: 'running', passed: 4, total: 4, lastRun: now - 1 * MIN, text: 'Load test · 412 tx/s', tip: 'Heavy and destructive tests on a local network on this machine. Never on the testnet.' },
      { id: 'performance', label: 'Performance', state: 'idle', passed: 0, total: 5, tip: 'Five load checks on disposable private networks. Your agent starts them (performance_run).' },
    ],
    filed: [
      { title: 'Epoch skew after a node resumes from sleep', text: 'Correctness · filed 2 days ago', badge: 'Issue #398', tone: 'ok' },
      { title: 'Multisig accepts a duplicate signer key', text: 'Security · reported privately 3 days ago', badge: 'Private', tone: 'ok' },
      { title: '/v1/tx/status returns 500 for an unknown hash', text: 'Endpoints · filed 4 days ago · fixed in beta.4', badge: 'Fixed', tone: 'ok' },
    ],
  };
}

function confirmSeries(now) {
  let s = 17;
  return Array.from({ length: 40 }, (_, i) => {
    s = (s * 9301 + 49297) % 233280;
    const v = 1.6 + 0.35 * Math.sin(i / 4) + 0.5 * (s / 233280 - 0.5) + (i > 30 ? 0.35 : 0);
    return [new Date(now - (39 - i) * 45_000).toISOString(), +v.toFixed(2)];
  });
}
function loadSeries(now) {
  let s = 5;
  return Array.from({ length: 40 }, (_, i) => {
    s = (s * 9301 + 49297) % 233280;
    const v = i === 39 ? 412 : 392 + 38 * Math.sin(i / 3.1 + 5) + 27 * (s / 233280 - 0.5);
    return [new Date(now - (39 - i) * 45_000).toISOString(), Math.round(v)];
  });
}

const fmt = (n) => n.toFixed(2);
const dur = (ms) => {
  const m = Math.max(1, Math.round(ms / MIN));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 && h < 10 ? `${h} h ${m % 60} m` : `${h} h`;
};
const STEPS = ['Not listed', 'Requested', 'Whitelisted', 'Validator'];
const COST = fmt(STAKE + FEE);
const becomeAction = (challenge, label = 'Become a validator') => ({
  label, tool: 'challenge_become_validator', args: {}, primary: true,
  money: { value: COST, unit: 'TNK', text: `Stakes ${fmt(STAKE)} TNK and pays a ${fmt(FEE)} TNK fee from your test wallet.` },
  disabled: challenge.balance < STAKE + FEE ? `Needs ${COST} TNK. Get test TNK first.` : undefined,
});

export function validatorPanel(challenge, now = Date.now()) {
  const base = {
    steps: STEPS,
    tip: `Validating is one part of the Challenge, not the core. A validator stakes ${fmt(STAKE)} TNK, pays a ${fmt(FEE)} TNK fee and signs on the beta testnet.`,
  };
  const s = {
    none: { label: 'Not whitelisted', step: 0, text: 'Trac whitelists testers by hand before they can validate.', action: { label: 'Request whitelisting', tool: 'challenge_request_whitelist', args: {}, primary: true } },
    requested: { label: 'Whitelist requested', tone: 'info', step: 1, busy: true, since: challenge.requestedAt, text: 'Trac reviews requests by hand, usually within a day.', action: { label: 'Check again', tool: 'challenge_check_whitelist', args: {} } },
    whitelisted: { label: 'Whitelisted', tone: 'info', step: 2, since: challenge.since, text: `Ready. Staking locks ${fmt(STAKE)} TNK until you stop.`, action: becomeAction(challenge) },
    joining: { label: 'Joining…', tone: 'info', step: 3, busy: true, text: 'Stake sent. Waiting for the next epoch.' },
    validator: {
      label: 'Validator', tone: 'ok', step: 3, since: challenge.since,
      facts: [{ label: 'Stake', value: `${fmt(STAKE)} TNK` }, { label: 'Fee paid', value: `${fmt(FEE)} TNK` }],
      action: { label: 'Stop validating', tool: 'challenge_unstake', args: {}, confirm: `Your ${fmt(STAKE)} TNK stake comes back after this epoch. The fee does not.` },
    },
    downgraded: { label: 'Downgraded', tone: 'warn', step: 2, off: true, since: challenge.since, text: challenge.reason || 'Your node was offline for 12 of the last 50 epochs. Stake returned.', action: becomeAction(challenge, 'Become a validator again') },
    banned: { label: 'Banned', tone: 'bad', step: 3, off: true, since: challenge.since, text: challenge.reason || `Your node signed two different blocks in epoch 18,190. The ${fmt(STAKE)} TNK stake is kept.`, action: { label: 'Save as a finding', tool: 'challenge_save_finding', args: { from: 'ban' }, primary: true } },
  }[challenge.validator];
  const sinceIso = s.since ? new Date(s.since).toISOString() : undefined;
  return { type: 'status', title: 'Validator', data: { ...base, ...s, state: challenge.validator, since: sinceIso, sinceText: s.since ? dur(now - s.since) : undefined } };
}

export function challengeSummary(challenge) {
  const run = challenge.areas.filter((a) => a.total && ['pass', 'fail', 'running'].includes(a.state)); // only areas that ran
  const passed = run.reduce((n, a) => n + a.passed, 0);
  const total = run.reduce((n, a) => n + a.total, 0);
  const v = { none: 'Not whitelisted', requested: 'Whitelist requested', whitelisted: 'Whitelisted', joining: 'Joining', validator: 'Validator', downgraded: 'Downgraded', banned: 'Banned' }[challenge.validator];
  return {
    keyNumber: {
      label: v, value: passed, of: total, unit: 'passed today',
      segments: challenge.areas.map((a) => ({ label: a.label, tone: TONE[a.state], text: STATE_WORD[a.state] })),
    },
    trend: [],
  };
}
const TONE = { pass: 'ok', fail: 'bad', running: 'info', blocked: 'off', idle: 'off' };
const STATE_WORD = { pass: 'passed', fail: 'failing', running: 'running', blocked: 'waiting', idle: 'not run' };

export function challengeDetail(challenge, now = Date.now()) {
  const low = challenge.balance < 1;
  const findingsOpen = openFindings();
  const node = (full) => ({
    type: 'kv', title: full ? 'Your node' : 'Node', tab: full ? 'node' : undefined,
    data: {
      tip: full ? undefined : 'Your own MSB node on the beta testnet. Every test uses it unless it says otherwise.',
      lead: challenge.synced ? { value: 'Synced', tone: 'ok', dot: true } : { value: 'Syncing…', tone: 'info', dot: true },
      more: full ? undefined : { label: 'Details', tab: 'node' },
      items: [
        { label: 'Network', value: 'Beta testnet' },
        { label: 'Peers', value: String(challenge.peers), mono: true },
        { label: 'MSB', value: MSB, mono: true },
        { label: 'Epoch', value: challenge.epoch.toLocaleString('en-US'), mono: true },
        ...(full ? [
          { label: 'Running for', value: dur(now - challenge.startedAt) },
          { label: 'HTTP API', value: '127.0.0.1:5001', mono: true, copy: 'http://127.0.0.1:5001' },
          { label: 'RPC', value: '127.0.0.1:5002', mono: true, copy: 'ws://127.0.0.1:5002' },
          { label: 'Node folder', value: '~/.trac-testnet-challenge/node', mono: true, copy: '~/.trac-testnet-challenge/node' },
        ] : []),
      ],
    },
  });
  return {
    tabs: [
      { id: 'node', label: 'Node' },
      { id: 'missions', label: 'Missions' },
      { id: 'findings', label: 'Findings', count: findingsOpen.length || undefined, tone: 'bad' },
    ],
    status: {
      network: 'beta testnet', msb: MSB, synced: challenge.synced, peers: challenge.peers, epoch: challenge.epoch,
      wallet: { address: ADDRESS, balance: fmt(challenge.balance), unit: 'TNK' },
      validator: { state: challenge.validator, stake: challenge.validator === 'validator' ? fmt(STAKE) : '0.00', since: challenge.since ? new Date(challenge.since).toISOString() : null },
      mode: 'autopilot',
    },
    panels: [
      // Overview: the glance. Three status cards, the test areas, autopilot.
      node(false),
      {
        type: 'kv', title: 'Wallet', data: {
          tip: 'Your own test wallet. Test TNK has no value; the faucet gives 5 TNK per claim.',
          lead: { value: fmt(challenge.balance), unit: 'TNK', tone: low ? 'warn' : undefined, caption: low ? 'Low. Tests that send TNK wait.' : 'test TNK · beta testnet' },
          items: [{ label: 'Address', value: ADDRESS, mono: true, copy: ADDRESS, short: true }],
          link: { label: 'Get test TNK', href: FAUCET, primary: low },
        },
      },
      validatorPanel(challenge, now),
      {
        type: 'checks', title: 'Test areas', data: {
          tip: 'What the Challenge tested today and how it went. Click an area for its missions.',
          items: challenge.areas.map((a) => ({
            id: a.id, label: a.label, state: a.state, passed: a.passed, total: a.total, text: a.text, tip: a.tip,
            lastRun: a.lastRun ? new Date(a.lastRun).toISOString() : undefined, tab: a.state === 'fail' ? 'findings' : 'missions',
          })),
        },
      },
      {
        type: 'form', title: 'Autopilot', data: {
          layout: 'row',
          tip: 'Sent to your agent as a request. It picks the missions that match. Autopilot stops and writes a report when the time runs out.',
          meter: { label: 'Time used', value: '1 h 12 m', caption: 'of 4 h', ratio: 0.3 },
          fields: [
            { name: 'focus', label: 'Focus', type: 'select', options: ['Everything', 'HTLC', 'Transactions', 'Endpoints', 'Validating', 'Private network load'], value: 'Everything' },
            { name: 'load', label: 'Load', type: 'select', options: ['Low', 'Normal', 'Heavy (private network)'], value: 'Normal' },
          ],
          submit: { label: 'Send to agent', to: 'inbox', template: 'Challenge: focus on {focus}, {load} load.' },
        },
      },

      // Node tab
      node(true),
      { type: 'chart', title: 'Confirm time', tab: 'node', data: { unit: 's', window: '30 min', tip: 'Time from sending a transaction to your node until it is confirmed on the beta testnet.', series: [{ name: 'confirm', points: challenge.confirm }] } },
      {
        type: 'timeline', title: 'Node events', tab: 'node', data: {
          items: [
            { at: iso(now - 4 * MIN), text: `Epoch ${challenge.epoch.toLocaleString('en-US')} started. ${challenge.peers} peers agree on the time.`, kind: 'app' },
            ...(challenge.validator === 'validator' ? [{ at: new Date(challenge.since).toISOString(), text: `Became a validator. Staked ${fmt(STAKE)} TNK, paid a ${fmt(FEE)} TNK fee.`, kind: 'money' }] : []),
            { at: iso(now - 2 * HOUR - 20 * MIN), text: 'Trac whitelisted this node.', kind: 'app' },
            { at: iso(now - 5 * HOUR), text: 'Synced with the beta testnet.', kind: 'app' },
            { at: iso(now - 5 * HOUR - 10 * MIN), text: 'Received 5.00 TNK from the faucet.', kind: 'money' },
          ],
        },
      },

      // Missions tab
      {
        type: 'kv', title: 'Private network', tab: 'missions', data: {
          tip: 'Heavy and destructive tests run on a local network on this machine. It is wiped after each run and never touches the testnet.',
          lead: { value: 'Running', tone: 'info', dot: true, caption: 'load test' },
          items: [
            { label: 'Nodes', value: '3', mono: true },
            { label: 'Indexers', value: '4', mono: true },
            { label: 'Load', value: `${challenge.load[challenge.load.length - 1][1]} tx/s`, mono: true },
            { label: 'MSB', value: MSB, mono: true },
          ],
        },
      },
      {
        type: 'list', title: 'Missions', tab: 'missions', data: {
          more: 9,
          items: [
            { title: 'HTLC refund at the epoch boundary', text: 'HTLC · your node · 26 of 40 escrows', badge: 'Running', tone: 'info' },
            { title: 'Lock → claim burst, 2,000 escrows', text: 'Private network · load', badge: '412 tx/s', tone: 'info' },
            { title: 'Transfers with app fees and signed metadata', text: 'Transactions · your node', badge: 'Passed', tone: 'ok' },
            { title: 'Every endpoint with malformed input', text: 'Endpoints · 14 routes', badge: 'Passed', tone: 'ok' },
            { title: 'Multisig lock with a missing signer', text: 'Transactions · 2-of-3, one signature', badge: 'Queued' },
            { title: 'Deploy a subnet and send to it', text: 'Subnets · needs the trac-peer beta', badge: 'Waiting' },
          ],
        },
      },
      { type: 'chart', title: 'Private network load', tab: 'missions', data: { unit: 'tx/s', window: '30 min', series: [{ name: 'tx/s', points: challenge.load }] } },

      // Findings tab
      {
        type: 'list', title: 'To file', tab: 'findings', wide: true, data: {
          tip: 'Anything that could let someone take or keep funds goes into a private report, never a public issue.',
          empty: 'Nothing to file.', items: findingsOpen,
        },
      },
      { type: 'list', title: 'Filed', tab: 'findings', wide: true, data: { items: challenge.filed } },
    ],
  };
}
const iso = (ms) => new Date(ms).toISOString();

function openFindings() {
  return [
    {
      id: 'f-0193', title: 'Refund accepted one epoch early on a freshly synced node', tone: 'bad', badge: 'High',
      text: 'HTLC · reproduced 3 of 3',
      detail: {
        text: 'A node that finished syncing within the last epoch accepts a refund whose deadline is the next epoch. Other nodes reject it.',
        code: 'challenge findings repro f-0193 --seed 0x7c1e…a94f\nexpected  REFUND_TOO_EARLY on all nodes\nactual    node-3 accepted at epoch 18,204 (deadline 18,205)',
        note: 'Matches no open issue.',
      },
      actions: [
        { label: 'Report privately', tool: 'challenge_report_private', args: { finding: 'f-0193' }, primary: true, tip: 'Anything that could let someone take or keep funds goes into a private report, never a public issue.' },
        { label: 'Keep as draft', tool: 'challenge_keep_draft', args: { finding: 'f-0193' } },
      ],
    },
    {
      id: 'f-0194', title: 'Confirm time jumps to 9.8 s at 380 tx/s with HTLC claims', tone: 'warn', badge: 'Medium',
      text: 'Private network · reproduced 2 of 2',
      detail: {
        text: 'Matches open issue #412. Adds a "reproduced again" comment with this run\'s data instead of a new issue.',
        code: 'challenge findings repro f-0194 --seed 0x41b0…02dd\np95 confirm  9.8 s   (beta.3: 2.6 s)\nload         380 tx/s, 60 % HTLC claims',
      },
      actions: [
        { label: 'Add to #412', tool: 'challenge_file_issue', args: { finding: 'f-0194', issue: 412 }, primary: true },
        { label: 'Keep as draft', tool: 'challenge_keep_draft', args: { finding: 'f-0194' } },
      ],
    },
  ];
}

// Panel buttons for the Challenge. Returns { status, body } for the hub's /call answer. `later(fn, ms)` schedules the
// next state, `log(entry)` writes Activity. Money actions must carry the confirmed amount.
export function challengeCall(challenge, { tool, args = {}, confirm }, { later, log, step }) {
  const now = Date.now();
  const action = validatorPanel(challenge, now).data.action;
  const declared = action && action.tool === tool ? action : null;
  if (declared?.money && (!confirm || confirm.value !== declared.money.value || confirm.unit !== declared.money.unit)) {
    return { status: 409, body: { ok: false, message: `Confirm ${declared.money.value} ${declared.money.unit} first.` } };
  }
  if (declared?.disabled) return { status: 409, body: { ok: false, message: declared.disabled } };
  switch (tool) {
    case 'challenge_request_whitelist':
      if (challenge.validator !== 'none') break;
      challenge.validator = 'requested'; challenge.requestedAt = now;
      log({ kind: 'user', text: 'You asked Trac to whitelist your node.' });
      later(() => {
        challenge.validator = 'whitelisted'; challenge.since = Date.now();
        log({ kind: 'app', text: 'Trac whitelisted your node. You can become a validator.' });
      }, step * 2);
      return ok('Request sent to Trac.');
    case 'challenge_check_whitelist':
      return ok(challenge.validator === 'requested' ? 'Still waiting for Trac.' : 'Up to date.');
    case 'challenge_become_validator':
      challenge.balance = +(challenge.balance - STAKE - FEE).toFixed(2);
      challenge.validator = 'joining';
      log({ kind: 'money', text: `You staked ${fmt(STAKE)} TNK and paid a ${fmt(FEE)} TNK fee to become a validator.`, amount: `${COST} TNK` });
      later(() => {
        challenge.validator = 'validator'; challenge.since = Date.now();
        log({ kind: 'app', text: 'Your node is a validator from this epoch on.' });
      }, step);
      return ok(`Staked ${fmt(STAKE)} TNK. Joining at the next epoch.`);
    case 'challenge_unstake':
      challenge.validator = 'whitelisted'; challenge.since = now; challenge.balance = +(challenge.balance + STAKE).toFixed(2);
      log({ kind: 'money', text: `You stopped validating. ${fmt(STAKE)} TNK stake returned.`, amount: `${fmt(STAKE)} TNK` });
      return ok(`Stopped. ${fmt(STAKE)} TNK comes back after this epoch.`);
    case 'challenge_save_finding':
      log({ kind: 'finding', text: 'Saved a finding: validator banned for conflicting signatures.' });
      return ok('Saved as a finding.');
    default:
      return null; // not a Challenge state tool; the hub's generic handler answers
  }
  return ok('Nothing to do.');
}
const ok = (message) => ({ status: 200, body: { ok: true, message } });
