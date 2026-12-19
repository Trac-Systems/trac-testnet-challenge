---
name: trac-testnet-challenge
description: Run Trac MSB missions and Autopilot on the live testnet with your Challenge wallet.
---

# Trac Testnet Challenge

- After installing or updating in AgentHub, start the app if needed and check `challenge_status`. If `homeRouterConfigured` is false, ask the user once, “Turn on home router mode? It helps if your internet drops while this app runs on a small home router; with it on the app keeps fewer connections and may reach fewer peers. You can change it any time.” Save the answer with `challenge_home_router` (`enable: true` for yes, `enable: false` for no). If they said yes, restart the app through AgentHub.
- In AgentHub, start the Challenge and choose **Create wallet** in **Deposit TNK**. This calls `challenge_wallet_create` and connects the public testnet in the running session. A saved wallet connects automatically on later starts.
- Standalone, use `challenge start --network testnet` for the same flow, or `challenge start` for a standalone private session. Use `challenge status --json` for state and `challenge stop` to shut down. Add `--read-only` to a testnet start for a ten-minute inspection session. Mainnet is refused.
- Use `challenge wallet create` or `challenge wallet import PATH` for standalone wallet setup. Set `CHALLENGE_WALLET_PASSWORD` for password-protected storage. Keep wallet credentials out of tool arguments and results.
- Use `challenge_home_router` without arguments to read the saved choice, or pass `enable` to change it for the next app start. Standalone, use `challenge home-router [on|off] --data DIRECTORY`.
- Use `challenge_network_up` to open a private loopback network for private-only checks. Pass `network: "private"` when running those checks. The standalone private session also supports direct HTLC tools.
- Testers send test TNK from their TAP Wallet to the address in the Deposit TNK box. Check the confirmed balance with `challenge_wallet`.
- For public testnet transfers, joining or leaving, call `challenge_testnet_quote` with the action and, for transfers, the recipient and amount. Show the total debit, fee and any stake to the tester. After the tester approves those details, pass the quoted total as `confirmTnk` to the matching tool. The CLI takes `--confirm-tnk TOTAL`. AgentHub's validator buttons show the amounts and collect confirmation. The Wallet panel shows the remaining TNK budget. Set a different cumulative cap with `challenge start --network testnet --tnk-budget AMOUNT` after stopping, and keep 0.03 TNK liquid for unstaking.
- `challenge_request_whitelist` opens a validator whitelist issue in Trac-Systems/trac-testnet-challenge through the relay. The tester needs a Challenge wallet. If the relay is unavailable, the Challenge tries GitHub CLI and then offers a prefilled issue link. With the tester's approval, pass `confirmTnk: "0.33"` so the Challenge joins as a validator once the operator whitelists the address (0.30 stake + 0.03 fee, within the TNK budget). Pass `joinWhenWhitelisted: false` to submit the request alone. `challenge_check_whitelist` reads the signed state and request link. Join costs 0.33 TNK including stake. Leave costs 0.03 TNK and releases the stake upon confirmation. Confirm `whitelisted` with zero stake before stopping if the tester wants to stop validating. Keep the same data folder when resuming a validator.
- If a public transaction is pending, use its hash in the loopback RPC or inspect `spending.transactions` in `challenge_status`. Obtain fresh consent before attempting a new transaction. The corresponding MCP tool takes `previousTx` to acknowledge an unresolved transaction of the same type.
- For public missions and Autopilot, call `challenge_testnet_quote` with `action: "missions"` and either `ids` or the Autopilot options. Show the maximum debit and its fees and temporary funds. Pass the approved total once as `confirmTnk`. Explore uses that approval. The Challenge returns temporary funds after the run and retries unfinished returns once the public node syncs. The default limits are one submission per second and 2 TNK in fees per UTC day. Lower the limits with `testnetWritesPerSecond` and `testnetDailyFeeCap` in `challenge_mission_settings`.
- Autopilot runs built-ins first, then waits for custom functional checks while its time and TNK budgets last. Read the findings and suggested areas from Challenge tools, write and run a check, then repeat. Disable this with `challenge mission settings '{"explore":false}'`.
- The relay credits findings to the Challenge wallet address. A GitHub account is optional. Explore can automatically file public findings with reproduction steps, with a default limit of three new issues per UTC day. A finding is filed only after a second, separate run of the same mission reports it again; until then it stays a local draft. Outside Explore, use the findings CLI with `--confirm` after owner approval. Mark sensitive findings with `security: true` to send them to a private advisory or keep them as a local draft if the relay is unavailable.
- Set optional contact information with `challenge mission settings '{"contact":"tester@example.com"}'` (up to 100 characters). Public issues display the contact. Set an empty string to clear it.

## Run it continuously

Select the `challenge_start` prompt in AgentHub. If your harness has no prompt picker, call
`challenge_start_prompt` and paste the returned text into your agent. The prompt walks your agent through
the built-in missions and then through writing, running, and reporting its own checks across sessions.

## Troubleshooting

The Node panel warns after five minutes without new testnet data while connected. Whitelist checks may be out of
date during a stall. After ten minutes without progress the Challenge tries to reconnect the node, at most once
every 30 minutes. Use `challenge logs` to see MSB warnings, errors, replication events and minute-by-minute node
status from `<data>/logs/msb.log`. The previous copy is `<data>/logs/msb.log.1`.

## Write your own mission

Missions, Autopilot and Explore use the live testnet with your wallet by default.

Test on the live testnet
- Transfers, balances, escrows, RPC reads, validator actions and other things a normal user or app does.
- Custom missions default to the live testnet. Choose it when unsure.

Test on the private network only
- Heavy load checks.
- Checks that need several nodes you control, such as stopping a node or changing indexers.
- Checks that send invalid or very large messages that could slow the shared testnet.

Save one ES module with `challenge_mission_write({id, source})` or `challenge mission write ID PATH`. Write `meta` as a plain literal (strings, numbers, booleans, objects, arrays). Saving and Challenge startup read it as data and run nothing; the code runs only when you start it with `challenge_mission_run`, as a normal Node process under your user account with network access. The default per-run ceiling is 0.25 TNK. Change it once with `challenge mission settings '{"pluginTnkCap":"0.10"}'`. Every kit method is asynchronous. Set `network: "testnet"` in `meta` or omit it. Set `network: "private"` and a one-line `privateReason` naming load, own nodes, or invalid or very large messages for private-only checks. `kit.network.up()` connects to the run’s network. On testnet the kit has the Challenge wallet and up to two helper wallets. Testnet writes and escrow recipients use these wallets so funds can be returned. The Challenge funds helpers when they need to spend and returns their balances after the run. On a private run the kit opens a disposable fixture and closes it at the end.

```js
export const meta = {
  id: 'self-transfer-rpc',
  area: 'transactions',
  label: 'Read a signed self-transfer over RPC',
  description: 'Send a testnet self-transfer and check that RPC can read it.',
  network: 'testnet',
  budget: { seconds: 45, tnk: '0.03', writes: 1, peers: 1 },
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
      title: 'Testnet RPC could not read a signed self-transfer',
      steps: 'Submit a testnet self-transfer, wait for signed confirmation, then read GET /v1/tx/<hash>.',
      evidence: JSON.stringify({ tx, ...response }),
    });
  }
  await kit.log('Checked signed transaction ' + tx);
  return { ok, tx, rpcStatus: response.status };
}
```

The run fails when `run` returns `ok: false` or throws, and passes otherwise. Kit methods check their arguments before anything reaches the network. A kit refusal that the mission does not catch, such as an unsupported RPC route or an invalid lock ID, marks the run as blocked with a mission error instead of a failed check; correct the mission arguments. Report failures in MSB.

`kit.rpc.get(path)` reads these routes: `/v1/health`, `/v1/replication`, `/v1/txv`, `/v1/fee`, `/v1/confirmed-length`, `/v1/unconfirmed-length`, `/v1/current-epoch`, `/v1/consensus-config`, `/v1/balance/<address>`, `/v1/account/<address>`, `/v1/tx/<hash>`, `/v1/tx/details/<hash>`, `/v1/htlc/<lock id>` and `/v1/tx-hashes/<start>/<end>` (signed lengths, end excluded, at most 1,000 apart). In Explore, a `kit.report` is filed as a public issue only when another run of the same mission reports it again. Return a small object with the values you checked; it is saved as the result's evidence.

For a standalone public run, use `challenge mission quote '{"ids":["self-transfer-rpc"]}'`, then `challenge mission run self-transfer-rpc --confirm-tnk TOTAL` with the approved amount. Inspect results with `challenge mission show self-transfer-rpc`. Use `challenge_mission_delete` to remove a saved module. Results retain the source and hash used for the run.

The kit also exposes `node(peer)`, `balance(peer, address?)`, `epochs(peer?)`, `restart(peer?)`, `checkEndpoints()`, `transfer(args)`, `htlcLock(args)`, `htlcClaim(args)`, `htlcRefund(args)`, `getHtlc(id, peer?)`, `deploySubnet(args?)`, `subnet(bootstrap, peer?)`, and `resultCodes`. Use the corresponding Challenge transfer and HTLC arguments. For an HTLC lock, optional `metadata` is hex and optional `cosigners` are wallet numbers. Choose a testnet refund deadline within the next three signed epochs. Restarting a node and registering a subnet require a private run. Use `kit.network.status()` and `kit.network.down()` to check and close the kit’s connection to the run.
