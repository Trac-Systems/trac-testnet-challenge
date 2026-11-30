---
name: trac-testnet-challenge
description: Run functional checks against a private MSB network and inspect the public beta as a reader.
---

# Trac Testnet Challenge

- Start the Challenge with `challenge start`. Use `challenge status --json` for state and `challenge stop` to shut down.
- Use `challenge wallet create` or `challenge wallet import` to set up the wallet. Pass the import file as the next argument. Set `CHALLENGE_WALLET_PASSWORD` for password-protected storage. Keep wallet credentials out of tool arguments and results.
- Use `challenge_network_up` to start a private network and `challenge_mission_list` to pick a mission. All transfers, HTLCs and validator changes belong on a private network.
- `challenge start --network testnet` opens a reader session for at most ten minutes. Use it for sync and state reads. Mainnet is refused, and the Challenge never requests testnet funds.
- Testers who got test TNK in their TAP Wallet send it to the Challenge wallet themselves: on the testnet the Overview shows a Deposit TNK box with the full address, a QR code and the confirmed balance. `challenge_wallet` returns the same address. Never send funds for the tester.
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
