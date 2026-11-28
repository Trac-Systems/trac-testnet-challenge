# MSB Beta Lab — architecture (draft 2026-11-28)

A harness (trac-harness.json, works standalone and in Trac Hub) that installs and runs ONE real MSB node on the beta
testnet with the tester's own wallet and testnet TNK, and uses it for everything: transactions, the new beta features,
subnets, and validating. Heavy and destructive tests run on a private local network. Findings go to
Trac-Systems/main_settlement_bus issues (security findings: private vulnerability report).

Target: MSB v0.3.0-beta.4 (testnet channel `2222trac2network2msb2testnet2222`, bootstrap c184f4ad…; beta.3 nodes on the
same network are compatible: same channel, bootstrap and wire format).

## Processes

```
lab daemon (Node >= 22.13, one per data folder)
 ├─ node: MainSettlementBus (trac-msb at the beta tag, by full commit) embedded as a library, with the tester's wallet
 │        (trac-wallet keypair file in {data}/node/keypair.json, encrypted with LAB_WALLET_PASSWORD when set)
 │        + its RPC server on 127.0.0.1 (MSB's own rpc/, so every HTTP endpoint is tested against the tester's node)
 ├─ missions runner: missions = small scripted scenarios with a pass rule, budgets and rate caps
 ├─ private network: on demand, N in-process/child MSB nodes on network `development` with overrides
 │        (own bootstrap = admin node's writer key, own channel, local hyperdht testnet as dhtBootstrap) —
 │        same approach as MSB's tests/helpers/StateNetworkFactory.js and integration tests
 ├─ findings store: {data}/findings/*.json (fingerprint, repro, evidence, status draft|filed|private)
 └─ control API (127.0.0.1, token file 0600) used by the CLI, the MCP server and the hub panels
lab mcp  — stdio MCP server talking to the control API (tools below)
lab CLI  — start | stop | status --json | logs | wallet | validator | mission | findings | network
```

Driving the node: no console automation. The MSB class exposes what the interactive CLI calls:
`requestWriterRole(true|false)` (become/stop validator), `prepareTransferOperation(to, amount)` +
`submitPreparedTransferOperation(prepared)`, `deployBootstrap(bootstrap, channel)`, HTLC operations, state reads
(`state.*`: balance, node entry, fee, signed/unsigned length, epochs) and the Handlers class (node status, tx details…).
The interactive console stays available for humans (`lab console`).

## Tester journey (one main action at each step)

1. Install (through the hub or standalone) → wallet created or imported → address shown.
2. Fund: faucet (https://faucet.trac.network, no wallet needed) → balance visible.
3. Node syncs on the beta testnet → "Synced".
4. Missions start (autopilot or individually). All mission writes use the private Lab network. Subnet coverage
   uses the local trac-peer beta checkout during development. The release will pin a GitHub commit from its beta branch.
5. Validating (optional, one part): whitelist request (OPEN OWNER QUESTION — default: the Lab files a request with the
   node address to a queue the testnet admin approves in batches) → become validator (0.03 TNK fee + 0.3 TNK stake) →
   health (stake, fees earned, epochs signed; downgraded/banned with the plain reason).

## Test areas and pass rules (first set)

| Area | Missions (examples) | Pass rule |
|---|---|---|
| Transactions | self-transfer, transfer to another tester, burst within rate cap, fee check | balance deltas == amount + FEE (0.03), confirmed within N s, result codes as documented (docs/v1_result_code_policies.md) |
| HTLC | lock → claim; lock → refund after deadline; refund before deadline must fail; multisig lock auth; app fee; signed metadata; /v1/htlc endpoints; RPC broadcast of HTLC | state + balances match docs/htlc_lock_operation.md on our node and on the network |
| Epochs | observe epoch proposals/appends; /v1/current-epoch; consensus-config; churn on the private network | monotonic epochs, interval within config, no divergent epoch between nodes |
| Endpoints | every /v1 route of the tester's node (health, balance, txv, fee, confirmed-length, tx, tx/details, tx-hashes, account, current-epoch, consensus-config, htlc…) | matches openapi (docs/trac_network_http_api.openapi.yaml) and the node's own state |
| Subnets | deploy bootstrap, submit two subnet transactions via trac-peer beta | every MSB node confirms the registration and transactions, and the signed subnet counter and fee distribution agree |
| Private network | fresh-node sync, ordinary-validator publication | signed ledger matches across nodes and the requester verifies the publication proof |
| Performance | transfer and HTLC ramps, validator catch-up, indexer changes, V1 refusals, sustained load | baseline confirmation latency and errors meet the limits, signed state agrees after recovery, and per-node resource growth stays within budget |

Invariants are checked from the node's own state plus a second view (another tester's node or the public RPC), never by
trusting one source.

The ordinary-validator publication mission uses a disposable private network and a requester that has not replicated
the validator’s writer manifest. On a reproduced rejection, the Lab saves a draft with the mission command and evidence.
The default MSB dependency stays on beta.4. The fixed comparison suite loads the PR commit in a disposable Lab copy.

Performance uses a fresh four-node loopback network per check. Run it from a private Lab with
`lab performance run` or `lab_performance_run`. The default profile fits within five minutes.
`--long` or `{"long":true}` selects 30-second load steps, a 60-second isolation interval, and ten minutes of
sustained transfers. Each node runs in its own process for the sustained check so RSS and heap refer to that node.
`lab_performance_results` returns budgets, results and the first offered rate that crosses a limit.
The Performance cell shows the latest result for each check and capacity points from the latest ramp.

### Public beta reader

The current public beta mode uses a fresh store and MSB's beta discovery configuration. It opens the node without a
signing wallet or validator role and serves read requests on loopback. The Lab records the first positive signed
length during replication. `lab_node_status` and the Node tab show peers, current and first confirmed lengths, whether
the confirmed length advanced, the signed epoch and the confirmed balance of the admin address from the signed ledger.
The pinned MSB OpenAPI lists a public mainnet RPC. The beta reader reports the external comparison as skipped.
[MSB OpenAPI](https://github.com/Trac-Systems/main_settlement_bus/blob/5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1/docs/trac_network_http_api.openapi.yaml)

## Rails (enforced in code, not only in the agent manual)

- Network allow-list: beta testnet and the private network only. Mainnet and the Trac mainnet indexers are refused in the
  tools (network id + bootstrap check before any write).
- Testnet rate caps per node (tx/s and per-day budget); heavy/destructive missions refuse to run on the testnet.
- Budgets: time and TNK per autopilot run; money-moving tools (transfer, validator, HTLC lock) declared as moneyTools.
- Findings: no finding without a repro; fingerprint dedupe against open issues; autopilot only drafts; filing needs the
  tester's OK; security-class findings only via private vulnerability reporting.
- Filing uses the tester's own `gh` login (no shared token).

## MCP tools (lab_*)

status, wallet (address/balance, never secrets), faucet_link, node_status, validator_status, validator_request_whitelist,
validator_join, validator_leave, transfer, htlc_lock, htlc_claim, htlc_refund, epochs, endpoints_check, missions_list,
mission_run, mission_stop, autopilot (focus, load, budget), performance_run, performance_results,
network_up, network_down, network_status, findings,
finding_show, finding_file (issue), finding_report_private, repro.

## Panels (generic hub panel types; see trac-hub page/API.md)

Overview: kv Node, kv Wallet, status Validator, checks Test areas, form Autopilot. Tabs: Node, Missions, Findings.

## Open owner questions

- Who whitelists lab validators and how testers ask (default: request queue, batch approval).
- Testnet indexers still run beta.3; moving them to beta.4 was offered, not done.
- Tester TNK allowance beyond the faucet: not built.
