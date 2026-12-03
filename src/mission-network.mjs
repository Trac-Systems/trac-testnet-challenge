export const missionNetworkRule = `Missions, Autopilot and Explore use the live testnet with your wallet by default.

Test on the live testnet
- Transfers, balances, escrows, RPC reads, validator actions and other things a normal user or app does.
- Custom missions default to the live testnet. Choose it when unsure.

Test on the private network only
- Heavy load checks.
- Checks that need several nodes you control, such as stopping a node or changing indexers.
- Checks that send invalid or very large messages that could slow the shared testnet.`;

export const testnetMissionLimits = Object.freeze({ testnetWritesPerSecond: 1, testnetDailyFeeCap: '2' });
export const testnetFee = '0.03';
export const testnetStake = '0.30';
export const testnetJoinCost = '0.33';
