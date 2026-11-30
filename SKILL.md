---
name: trac-testnet-challenge
description: Use test TNK on the public MSB testnet and run functional checks on private loopback networks.
---

# Trac Testnet Challenge

- Start a private Challenge with `challenge start`. Use `challenge status --json` for state and `challenge stop` to shut down. Mainnet is refused.
- Use `challenge wallet create` or `challenge wallet import` to set up the wallet. Pass the import file as the next argument. Set `CHALLENGE_WALLET_PASSWORD` for password-protected storage. Keep wallet credentials out of tool arguments and results.
- Use `challenge_network_up` to start a private network and `challenge_mission_list` to pick a mission. Missions, load checks, HTLCs and custom mission validation run in private mode.
- `challenge start --network testnet` opens a wallet-backed session when the Challenge wallet exists. It runs until stopped. Use `--read-only` for a ten-minute inspection session. With an empty data folder, testnet starts as a reader. If you create a wallet during that session, stop and start again to use it.
- Testers send test TNK from their TAP Wallet to the address in the Deposit TNK box. Check the confirmed balance with `challenge_wallet`.
- For public testnet transfers, joining or leaving, call `challenge_testnet_quote` with the action and, for transfers, the recipient and amount. Show the total debit, fee and any stake to the tester. After the tester approves those details, pass the quoted total as `confirmTnk` to the matching tool. The CLI takes `--confirm-tnk TOTAL`. AgentHub's validator buttons show the amounts and collect confirmation. The Wallet panel shows the remaining TNK budget. Set a different cumulative cap with `challenge start --network testnet --tnk-budget AMOUNT` after stopping, and keep 0.03 TNK liquid for unstaking.
- `challenge_request_whitelist` saves the wallet address locally for the testnet whitelist operator. The tester shares the address with the operator, then uses `challenge_check_whitelist` to read signed approval. Join costs 0.33 TNK including stake. Leave costs 0.03 TNK and releases the stake upon confirmation. Confirm `whitelisted` with zero stake before stopping if the tester wants to stop validating. Keep the same data folder when resuming a validator.
- If a public transaction is pending, use its hash in the loopback RPC or inspect `spending.transactions` in `challenge_status`. Obtain fresh consent before attempting a new transaction. The corresponding MCP tool takes `previousTx` to acknowledge an unresolved transaction of the same type.
- Autopilot runs built-ins first, then waits for custom functional checks while its time and TNK budgets last. Read the findings and suggested areas from Challenge tools, write and run a check, then repeat. Disable this with `challenge mission settings '{"explore":false}'`.
- Explore can automatically file public findings with reproduction steps using the tester's GitHub CLI login. The default is three new issues per UTC day. Outside Explore, use the findings CLI with `--confirm` after owner approval. Mark sensitive findings with `security: true` so they use the private report workflow.

## Write your own mission

Save one ES module with `challenge_mission_write({id, source})` or `challenge mission write ID PATH`. The default per-run ceiling is 0.25 TNK. Change it once with `challenge mission settings '{"pluginTnkCap":"0.10"}'`. Every kit method is asynchronous. `kit.network.up()` starts a disposable private fixture with the declared number of funded peers. The Challenge cleans it up at the end of the run.

```js
export const meta = {
  id: 'self-transfer-rpc',
  area: 'transactions',
  label: 'Read a signed self-transfer over RPC',
  description: 'Send a private self-transfer and check that local RPC can read it.',
  budget: { seconds: 45, tnk: '0.03', writes: 1, peers: 2 },
};

export async function run(kit) {
  await kit.network.up();
  const { address } = await kit.node(1);
  const prepared = await kit.prepareTransfer({ from: 1, to: address, amount: '0.1' });
  const { tx } = await kit.sendPrepared(prepared);
  const response = await kit.rpc.get('/v1/tx/' + tx);
  const ok = response.status === 200 && Boolean(response.body.txDetails);
  if (!ok) {
    await kit.report({
      title: 'Private RPC could not read a signed self-transfer',
      steps: 'Start a two-peer private fixture. Submit a self-transfer, wait for signed confirmation, then read GET /v1/tx/<hash>.',
      evidence: JSON.stringify({ tx, ...response }),
    });
  }
  await kit.log('Checked signed transaction ' + tx);
  return { ok, tx, rpcStatus: response.status };
}
```

Run it with `challenge mission run self-transfer-rpc` and inspect results with `challenge mission show self-transfer-rpc`. Use `challenge_mission_delete` to remove a saved module. Results retain the source and hash used for the run.

The kit also exposes `node(peer)`, `balance(peer, address?)`, `epochs(peer?)`, `restart(peer?)`, `checkEndpoints()`, `transfer(args)`, `htlcLock(args)`, `htlcClaim(args)`, `htlcRefund(args)`, `getHtlc(id, peer?)`, `deploySubnet(args?)`, `subnet(bootstrap, peer?)`, and `resultCodes`. Use the corresponding Challenge transfer and HTLC arguments. For an HTLC lock, optional `metadata` is hex and optional `cosigners` are funded peer numbers. Use `kit.network.status()` and `kit.network.down()` to check fixture lifecycle.
