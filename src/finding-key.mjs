import { createHash } from 'node:crypto';

// The key the Challenge relay files a finding under: the whole report (title, mission, steps, evidence), so two
// different reports never share one and nobody can claim a report by guessing its title. Visibility is left out:
// the same report filed public and private is one finding, which the relay refuses (409).
// Keep identical to findingKey in relay/challenge.mjs (a test checks both).
export function findingKey({ title, repro, evidence }) {
  return createHash('sha256').update(JSON.stringify(['challenge-finding/v2', title.trim().toLowerCase().replace(/\s+/g, ' '),
    repro.mission.trim(), repro.steps.trim(), evidence.trim()])).digest('hex');
}

/** The evidence as it is filed: a public testnet finding starts with the network and its transactions. */
export function filedEvidence({ evidence, network, txIds }) {
  if (network !== 'testnet') return evidence;
  const networkEvidence = ['Network: public testnet', ...(txIds?.length ? ['Transactions: ' + txIds.join(', ')] : [])].join('\n');
  return networkEvidence + '\n\n' + evidence.slice(0, Math.max(0, 12_000 - networkEvidence.length - 2));
}

/** The relay key of a stored finding, computed over exactly what is filed. */
export function filingKey(finding) {
  return findingKey({ title: finding.title, repro: finding.repro, evidence: filedEvidence(finding) });
}
