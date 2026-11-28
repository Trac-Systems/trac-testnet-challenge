import { tnk } from './rails.mjs';

const areas = [
  ['transactions', 'Transactions'], ['htlc', 'HTLC'], ['epochs', 'Epochs'],
  ['endpoints', 'Endpoints'], ['subnets', 'Subnets'], ['network', 'Private network'],
];
const item = (label, value, extra = {}) => ({ label, value: value ?? '—', ...extra });

export function panels({ node, wallet, validator, privateNetwork, missions, results, findings, active }) {
  const online = Boolean(node.rpc);
  const checks = areas.map(([id, label]) => {
    const entries = missions.filter(mission => mission.area === id);
    const last = results.find(result => entries.some(mission => mission.id === result.mission));
    let state = 'idle';
    if (entries.some(mission => mission.state === 'running')) state = 'running';
    else if (entries.some(mission => mission.state === 'fail')) state = 'fail';
    else if (entries.some(mission => mission.state === 'blocked')) state = 'blocked';
    else if (entries.length && entries.every(mission => mission.state === 'pass')) state = 'pass';
    if (id === 'subnets') state = 'blocked';
    if (id === 'network' && privateNetwork.running) {
      const invariants = results.find(result => result.evidence?.nodes === privateNetwork.nodes ||
        ['transfers', 'htlc-claim', 'htlc-refund'].includes(result.mission) && result.state === 'fail');
      state = invariants?.state ?? 'idle';
    }
    return { id, label, state, tab: 'missions',
      ...(entries.length && { passed: entries.filter(mission => mission.state === 'pass').length, total: entries.length }),
      ...(last && { lastRun: last.at, text: last.message }),
      ...(id === 'subnets' && { text: 'Waiting for the trac-peer beta branch.' }),
    };
  });
  const labels = { none: 'Reader', requested: 'Whitelist requested', whitelisted: 'Whitelisted', validator: 'Validator', indexer: 'Indexer' };
  const nodeLead = {
    value: node.synced ? 'Synced' : online ? 'Syncing' : 'Offline', dot: true, tone: node.synced ? 'ok' : 'warn',
  };
  const nodeItems = [item('Network', node.network), item('Peers', node.peers), item('Epoch', node.epoch), item('MSB', '0.3.0-beta.4')];
  const readerItems = node.reader ? [
    item('First confirmed length', node.reader.firstConfirmedLength),
    item('Confirmed length advanced', node.reader.confirmedLengthAdvanced ? 'Yes' : 'Waiting'),
    item('Public beta epoch comparison', node.reader.publicEpoch.note),
    item('Beta admin address', node.reader.balance?.address, { mono: true, short: true, copy: Boolean(node.reader.balance) }),
    item('Beta admin confirmed balance', node.reader.balance && tnk(BigInt(node.reader.balance.balance)) + ' TNK'),
  ] : [];

  return {
    node: { lead: nodeLead, items: nodeItems, more: { tab: 'node', label: 'Node details' } },
    nodeDetail: { lead: nodeLead, items: [...nodeItems, item('RPC', node.rpc, { mono: true }),
      item('Confirmed length', node.signed), item('Unconfirmed length', node.unsigned), ...readerItems] },
    wallet: { lead: { value: wallet.balance ?? '—', unit: 'TNK' },
      items: [item('Address', wallet.address, { mono: true, copy: Boolean(wallet.address), short: true })] },
    validator: { state: validator.state, label: labels[validator.state], facts: [item('Stake', validator.stake + ' TNK')] },
    checks: { items: checks },
    autopilot: {
      layout: 'row',
      fields: [
        { name: 'focus', label: 'Focus', type: 'select', options: ['all', 'transactions', 'htlc', 'epochs', 'endpoints'], value: 'all' },
        { name: 'seconds', label: 'Time budget (seconds)', type: 'number', value: 285 },
        { name: 'tnk', label: 'TNK budget', type: 'text', value: '0.42' },
      ],
      submit: { label: 'Queue autopilot', to: 'inbox', template: 'Run Lab autopilot on the private network with focus {focus}, time budget {seconds} s, and TNK budget {tnk}.' },
      ...(active && { meter: {
        label: 'Time used', value: Math.max(0, Math.min(active.seconds, Math.floor((Date.now() - Date.parse(active.startedAt)) / 1000))) + ' s',
        caption: active.seconds + ' s budget', ratio: Math.max(0, Math.min(1, (Date.now() - Date.parse(active.startedAt)) / (active.seconds * 1000))),
      } }),
    },
    private: { lead: { value: privateNetwork.running ? 'Running' : 'Offline' }, items: [item('Nodes', privateNetwork.nodes)] },
    missions: { items: missions.map(mission => ({ id: mission.id, title: mission.label, text: mission.id, badge: mission.state })) },
    drafts: { items: findings.filter(finding => !finding.url).map(finding => ({
      id: finding.fingerprint, title: finding.title, text: finding.security ? 'Private report' : 'Issue draft',
    })), empty: 'No findings to file.' },
    filed: { items: findings.filter(finding => finding.url).map(finding => ({
      id: finding.fingerprint, title: finding.title, text: finding.security ? 'Reported privately' : finding.url,
    })), empty: 'No findings filed.' },
  };
}
