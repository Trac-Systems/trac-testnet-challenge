export const testAreas = [
  ['transactions', 'Transactions'], ['htlc', 'HTLC'], ['epochs', 'Epochs'],
  ['endpoints', 'Endpoints'], ['subnets', 'Subnets'], ['network', 'Private network'],
  ['performance', 'Performance'],
];

export const missionFocus = [['all', 'All'], ...testAreas];
export const maxMissionSeconds = 300;
export const defaultExploreSeconds = 1800;
export const maxAutopilotSeconds = 3600;
export const maxWaitSeconds = 300;
export const testnetFaucet = 'https://faucet.trac.network';
