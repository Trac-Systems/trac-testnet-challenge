import { amountInUnits, tnk } from './rails.mjs';
import { defaultExploreSeconds, maxAutopilotSeconds, maxMissionSeconds, missionFocus, testAreas, testnetFaucet } from './mission-options.mjs';
import { performanceArea, performanceCapacity } from './performance-options.mjs';
import { testnetFee, testnetJoinCost, testnetStake } from './testnet-writes.mjs';
import { missionNetworkRule } from './mission-network.mjs';
import { msbVersion } from './versions.mjs';

const item = (label, value, extra = {}) => ({ label, value: value ?? '—', ...extra });
const validatorCost = amountInUnits('0.33');

function validatorPanel(validator, wallet, node, spending) {
  const labels = {
    none: 'Not whitelisted', requested: 'Whitelist requested', whitelisted: 'Whitelisted',
    validator: 'Validator', indexer: 'Indexer',
  };
  const actions = {
    none: { label: 'Request whitelisting', tool: 'challenge_request_whitelist',
      money: { value: testnetJoinCost, unit: 'TNK', text: 'Opens a whitelist request on GitHub. Once the testnet operator ' +
        'whitelists the address, the Challenge stakes ' + testnetStake + ' TNK and pays a ' + testnetFee + ' TNK fee to become a validator.' },
      ...(!wallet.address && { disabled: 'Create or import a Challenge wallet first.' }) },
    requested: { label: 'Check again', tool: 'challenge_check_whitelist' },
    whitelisted: { label: 'Become a validator', tool: 'challenge_become_validator',
      money: { value: testnetJoinCost, unit: 'TNK', text: 'Stake ' + testnetStake + ' TNK and pay a ' + testnetFee + ' TNK network fee.' },
      ...(amountInUnits(wallet.balance ?? '0', { allowZero: true }) < validatorCost && { disabled: 'You need at least 0.33 TNK.' }) },
    validator: { label: 'Stop validating', tool: 'challenge_unstake',
      money: { value: testnetFee, unit: 'TNK', text: 'Release your stake and pay a ' + testnetFee + ' TNK network fee.' } },
  };
  const action = actions[validator.state];
  if (action && node.network === 'testnet' && validator.state !== 'requested') {
    if (node.testnetSession === 'setup') {
      action.disabled = 'Connect a Challenge wallet first.';
    } else if (node.testnetSession !== 'wallet') {
      action.disabled = 'This public beta session is read-only.';
    } else if (action.money) {
      action.args = { confirmTnk: action.money.value };
      const receipt = spending?.transactions?.[action.tool.slice('challenge_'.length)];
      const fee = amountInUnits(testnetFee);
      const remaining = amountInUnits(spending?.remaining ?? '0', { allowZero: true });
      if (spending?.mission) action.disabled = 'Wait for the public testnet run and any TNK return.';
      else if (spending?.busy) action.disabled = 'A public testnet write is in progress.';
      else if (receipt?.status === 'pending') action.disabled = 'Waiting for signed confirmation of the previous transaction.';
      else if (validator.state === 'validator' && amountInUnits(wallet.balance ?? '0', { allowZero: true }) < fee) {
        action.disabled = 'You need at least ' + testnetFee + ' TNK for the network fee.';
      } else if (!action.disabled && remaining < (validator.state === 'whitelisted' ? validatorCost + fee : fee)) {
        action.disabled = 'The remaining testnet TNK budget is too low.';
      }
    }
  }
  const request = validator.request;
  const facts = [item('Stake', validator.stake + ' TNK')];
  let label = labels[validator.state];
  let link;
  if (request && validator.state === 'requested') {
    if (request.url) link = { label: 'Open the request', href: request.url };
    else {
      label = 'Request not sent yet';
      link = { label: 'File the request on GitHub', href: request.link, primary: true };
    }
    facts.push(item('After whitelisting', request.joinWhenWhitelisted ? 'Joins as a validator (' + testnetJoinCost + ' TNK)' : 'Waits for you'));
  }
  if (request?.join?.status === 'waiting' && validator.state === 'whitelisted') facts.push(item('Automatic join', request.join.message));
  if (request?.join?.status === 'submitted' && validator.state === 'whitelisted') facts.push(item('Automatic join', 'Sent, waiting for confirmation'));
  return { state: validator.state, label, facts, ...(link && { link }),
    ...(action && { action: { args: {}, primary: true, ...action } }) };
}

export const depositText = 'Send test TNK from your TAP Wallet to this address. It shows up here once confirmed.';
const noWalletText = 'The Challenge has no wallet yet. Ask your agent to create or import one, then send test TNK to it.';

function depositPanel(wallet) {
  if (!wallet.address) {
    return { lead: { value: '—', unit: 'TNK', caption: 'Confirmed balance' }, items: [],
      text: noWalletText };
  }
  return {
    lead: { value: wallet.balance ?? '—', unit: 'TNK', caption: 'Confirmed balance' },
    text: depositText,
    items: [item('Deposit address', wallet.address, { mono: true, copy: true, wrap: true, qr: true })],
  };
}

export function panels({ node, wallet, validator, privateNetwork, missions, results, findings, active, autopilot, automaticIssues,
  autopilotBudget, explore = true, spending, testnetQuote }) {
  const online = Boolean(node.rpc);
  const walletSetup = node.testnetSession === 'setup';
  const publicRun = node.testnetSession === 'wallet' && testnetQuote;
  const testnetDisabled = active || spending?.busy ? 'Wait for the running testnet operation to finish.'
    : spending?.mission ? 'Wait for the previous run to return its test TNK.'
      : !node.synced ? 'Wait for the public testnet node to sync.' : undefined;
  const missionApproval = 'This approves the maximum test TNK debit for this run. The Challenge returns temporary TNK and stake after the run. Network fees are spent.';
  const missionAction = mission => {
    const quote = mission.testnetQuote;
    if (!publicRun || !quote) return [];
    const reserve = amountInUnits(quote.total, { allowZero: true }) > 0n ? amountInUnits(testnetFee) : 0n;
    const available = amountInUnits(spending.remaining, { allowZero: true });
    const liquid = amountInUnits(wallet.balance ?? '0', { allowZero: true });
    const debit = amountInUnits(quote.total, { allowZero: true }) + reserve;
    const daily = amountInUnits(spending.dailyFeesRemaining ?? '0', { allowZero: true });
    const disabled = testnetDisabled ?? (debit > available || debit > liquid ? 'The wallet or testnet TNK budget is too low.'
      : amountInUnits(quote.fees, { allowZero: true }) > daily ? 'The remaining daily testnet fee budget is too low.' : undefined);
    return [{ label: 'Run on testnet', tool: 'challenge_mission_run', primary: true,
      args: { id: mission.id, network: 'testnet', confirmTnk: quote.total },
      money: { value: quote.total, unit: 'TNK', text: missionApproval + ' Maximum fees are ' + quote.fees + ' TNK.' }, disabled }];
  };
  const checks = testAreas.map(([id, label]) => {
    const entries = missions.filter(mission => mission.area === id);
    const last = results.find(result => entries.some(mission => mission.id === result.mission));
    let state = 'idle';
    if (entries.some(mission => mission.state === 'running')) state = 'running';
    else if (entries.some(mission => mission.state === 'fail')) state = 'fail';
    else if (entries.some(mission => mission.state === 'blocked')) state = 'blocked';
    else if (entries.length && entries.every(mission => mission.state === 'pass')) state = 'pass';
    const message = results.find(result => result.state === state && entries.some(mission =>
      mission.id === result.mission && mission.state === state && mission.lastRun === result.at))?.message;
    const capacity = id === performanceArea && performanceCapacity(results.find(result => result.mission === 'performance-load'));
    const points = capacity && [
      capacity.transfersPerSecond === null ? 'Transfer limit not reached'
        : 'Transfer capacity point ' + capacity.transfersPerSecond + ' tx/s',
      capacity.htlcPairsPerSecond === null ? 'HTLC limit not reached'
        : 'HTLC capacity point ' + capacity.htlcPairsPerSecond + ' pairs/s',
    ].join(' · ');
    const optional = id === performanceArea && state === 'idle' && 'Optional load tests. Autopilot "All" skips them; ask your agent to run them.';
    const text = [points, message, optional].filter(Boolean).join(' · ');
    return { id, label, state, tab: 'missions',
      passed: entries.filter(mission => mission.state === 'pass').length, total: entries.length,
      ...(last && { lastRun: last.at }), ...(text && { text }), ...(capacity && { capacity }),
    };
  });
  // A private Challenge has no node until its network starts; that is not an outage.
  const notStarted = !online && node.network === 'private' && !privateNetwork.running;
  const nodeLead = node.warning ? {
    value: node.frozen ? 'Testnet data stalled' : 'No peers found', dot: true, tone: 'warn', caption: node.warning,
  } : {
    value: node.synced ? 'Synced' : online ? 'Syncing' : walletSetup ? 'Wallet setup' : notStarted ? 'Not started' : 'Offline', dot: true,
    tone: node.synced ? 'ok' : notStarted || walletSetup ? 'info' : 'warn',
    ...(notStarted && { caption: 'Run autopilot to start the private network.' }),
  };
  const nodeItems = [item('Network', node.network), item('Peers', node.peers), item('Epoch', node.epoch),
    item('Confirmed length', node.signed), item('MSB', msbVersion())];
  const sessionItems = node.network === 'testnet' ? [
    item('Session', { wallet: 'Wallet', setup: 'Wallet setup', reader: 'Read-only' }[node.testnetSession]),
    ...(spending ? [item('Local writer', spending.localWriter ? 'Active' : 'Inactive'),
      ...(spending.mission && !active ? [item('Mission TNK', 'Waiting to return temporary TNK')] : [])] : []),
  ] : [];
  const readerItems = node.reader ? [
    item('First confirmed length', node.reader.firstConfirmedLength),
    item('Confirmed length advanced', node.reader.confirmedLengthAdvanced ? 'Yes' : 'Waiting'),
    item('Public beta epoch comparison', node.reader.publicEpoch.note),
    item('Beta admin address', node.reader.balance?.address, { mono: true, short: true, copy: Boolean(node.reader.balance) }),
    item('Beta admin confirmed balance', node.reader.balance && tnk(BigInt(node.reader.balance.balance)) + ' TNK'),
  ] : [];
  const autopilotItems = autopilot ? [
    item('Network', autopilot.network === 'testnet' ? 'Live testnet' : 'Private network'),
    item('Phase', { 'built-ins': 'Built-in checks', explore: 'Explore', finished: 'Finished' }[autopilot.phase]),
    item('Explore rounds', autopilot.rounds),
    item('Remaining time', autopilot.remainingSeconds + ' s'),
    item('Remaining TNK', autopilot.remainingTnk + ' TNK'),
    ...(autopilot.message ? [item('Run result', autopilot.message)] : []),
    ...testAreas.map(([area, label]) => item(label, autopilot.coverage[area])),
    ...(autopilot.next ? [item('Next functional check', autopilot.next.instruction),
      item('Suggested area', testAreas.find(([area]) => area === autopilot.next.suggestedAreas[0])?.[1])] : []),
  ] : [];

  return {
    node: { lead: nodeLead, items: nodeItems, more: { tab: 'node', label: 'Node details' } },
    nodeDetail: { lead: nodeLead, items: [...nodeItems, item('RPC', node.rpc, { mono: true }),
      item('Unconfirmed length', node.unsigned), ...sessionItems, ...readerItems] },
    ...(node.network === 'testnet' && !walletSetup && { deposit: depositPanel(wallet) }),
    ...(walletSetup && { depositSetup: {
      state: 'setup', label: wallet.address ? 'Wallet ready' : 'Wallet needed',
      text: wallet.address ? 'Connect your Challenge wallet to the public testnet.' : noWalletText,
      action: { label: wallet.address ? 'Connect wallet' : 'Create wallet', tool: 'challenge_wallet_create', args: {}, primary: true },
    } }),
    wallet: { lead: { value: wallet.balance ?? '—', unit: 'TNK' },
      items: [item('Address', wallet.address, { mono: true, copy: Boolean(wallet.address), short: true }),
        ...(spending ? [item('Testnet TNK budget remaining', spending.remaining + ' / ' + spending.cap + ' TNK')] : [])],
      ...(node.network === 'testnet' && { link: { label: 'Get test TNK', href: testnetFaucet, primary: true } }) },
    validator: validatorPanel(validator, wallet, node, spending),
    checks: { items: checks },
    ...((node.network === 'private' || walletSetup || node.testnetSession === 'wallet') && { autopilot: {
      layout: 'row',
      tip: missionNetworkRule,
      // While a run is active the form shows its progress and a Stop button instead of a second Run.
      fields: active ? [] : [
        ...(!publicRun ? [{ name: 'focus', label: 'Focus', type: 'select',
          options: missionFocus.filter(([id]) => id !== performanceArea).map(([, label]) => label), value: 'All' }] : []),
        { name: 'minutes', label: 'Time budget (minutes)', type: 'number', value: (publicRun ? maxAutopilotSeconds : explore ? defaultExploreSeconds : maxMissionSeconds) / 60 },
        ...(publicRun ? [{ name: 'confirmTnk', label: 'Maximum test TNK debit', type: 'text', value: testnetQuote.total }]
          : [{ name: 'tnk', label: 'TNK budget', type: 'text', value: autopilotBudget }]),
      ],
      submit: active ? { label: 'Stop autopilot', to: 'tool', tool: 'challenge_mission_stop' }
        : { label: 'Run autopilot', to: 'tool', tool: 'challenge_autopilot',
          money: publicRun ? { field: 'confirmTnk', unit: 'TNK', text: missionApproval }
            : { field: 'tnk', unit: 'TNK', text: 'Autopilot spends up to {tnk} private TNK and starts the private network if needed.' } },
      ...(active && { meter: {
        label: active.mission ? 'Running: ' + active.mission : 'Explore · waiting for a custom mission',
        value: Math.max(0, Math.min(active.seconds, Math.floor((Date.now() - Date.parse(active.startedAt)) / 1000))) + ' s',
        caption: active.seconds + ' s budget', ratio: Math.max(0, Math.min(1, (Date.now() - Date.parse(active.startedAt)) / (active.seconds * 1000))),
      } }),
    } }),
    private: { tip: missionNetworkRule, lead: { value: privateNetwork.running ? 'Running' : 'Not started' }, items: [item('Nodes', privateNetwork.nodes)] },
    missionProgress: { items: [...autopilotItems, ...(automaticIssues ? [
      item('Automatic issue usage today', automaticIssues.used + ' / ' + automaticIssues.limit),
      ...(automaticIssues.last ? [item('Latest automatic issue status', automaticIssues.last.message)] : []),
    ] : [])] },
    // Load tests are optional: Autopilot "All" never runs them, so "idle" read like something was stuck.
    missions: { tip: missionNetworkRule, items: missions.map(mission => ({
      id: mission.id, title: mission.label, text: mission.testnet ? 'Live testnet' : 'Private network only',
      badge: mission.area === performanceArea && mission.state === 'idle' ? 'optional' : mission.state,
      actions: missionAction(mission),
    })) },
    drafts: { items: findings.filter(finding => !finding.url).map(finding => ({
      id: finding.fingerprint, title: finding.title, text: finding.security ? 'Private report' : finding.automatic?.message ?? 'Issue draft',
    })), empty: 'No findings to file.' },
    filed: { items: findings.filter(finding => finding.url).map(finding => ({
      id: finding.fingerprint, title: finding.title, text: [
        finding.security ? 'Reported privately' : finding.url,
        ...(finding.address ? [(finding.first ? 'First reporter' : 'Additional reporter') + ' ' + finding.address] : []),
      ].join('\n'),
    })), empty: 'No findings filed.' },
  };
}
