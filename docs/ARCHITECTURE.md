# Trac Testnet Challenge — architecture (draft 2026-11-28)

The Challenge runs standalone or in AgentHub. It reads public beta state with a walletless MSB node and runs functional
missions on private loopback networks. Public findings can go to Trac-Systems/main_settlement_bus issues.
Security findings use the private GitHub reporting workflow.

Target: MSB v0.3.0-beta.5 (testnet channel `2222trac2network2msb2testnet2222`, bootstrap c184f4ad…; beta.3 nodes on the
same network are compatible: same channel, bootstrap and wire format).

## Processes

```
challenge daemon (Node >= 22.13, one per data folder)
 ├─ node: MainSettlementBus (trac-msb at the beta tag, by full commit) embedded as a library, with the tester's wallet
 │        (trac-wallet keypair file in {data}/node/keypair.json, encrypted with CHALLENGE_WALLET_PASSWORD when set)
 │        + its RPC server on 127.0.0.1 (MSB's own rpc/, so every HTTP endpoint is tested against the tester's node)
 ├─ missions runner: built-in scenarios and custom functional checks with budgets and rate caps
 │   └─ child Node process per custom mission (agent-written code, not caged), with Challenge actions over IPC
 ├─ private network: on demand, N in-process/child MSB nodes on network `development` with overrides
 │        (own bootstrap = admin node's writer key, own channel, local hyperdht testnet as dhtBootstrap) —
 │        same approach as MSB's tests/helpers/StateNetworkFactory.js and integration tests
 ├─ findings store: {data}/findings/*.json (fingerprint, repro, evidence, status draft|filed|private)
 └─ control API (127.0.0.1, token file 0600) used by the CLI, the MCP server and the hub panels
challenge mcp  — stdio MCP server talking to the control API (tools below)
challenge CLI  — start | stop | status --json | logs | wallet | validator | mission | findings | network
```

Driving the node: no console automation. The MSB class exposes what the interactive CLI calls:
`requestWriterRole(true|false)` (become/stop validator), `prepareTransferOperation(to, amount)` +
`submitPreparedTransferOperation(prepared)`, `deployBootstrap(bootstrap, channel)`, HTLC operations, state reads
(`state.*`: balance, node entry, fee, signed/unsigned length, epochs) and the Handlers class (node status, tx details…).
The interactive console stays available for humans (`challenge console`).

The default data directory is `~/.trac-testnet-challenge`. A standalone
`challenge status --json` or `challenge start` migrates the legacy
`~/.msb-beta-lab` directory by renaming it on disk and creating a compatibility
symlink at the old path. If a daemon still owns the legacy directory, run
`challenge stop` and then retry the default-path command. If both directories
exist separately, the Challenge uses the new one and warns about the old one.
If the rename fails, the Challenge warns and continues using the old directory.

An explicit `--data` path, `CHALLENGE_DATA`, or the `LAB_DATA` fallback bypasses
migration. AgentHub passes the data directory explicitly. To move a legacy
default directory before starting the Challenge in AgentHub, run the
standalone status command first without a data override. Set
`CHALLENGE_WALLET_PASSWORD` for the migrated wallet. The Challenge also accepts
`LAB_WALLET_PASSWORD` when the new variable is unset.

## Tester journey (one main action at each step)

1. Install (through the hub or standalone) → wallet created or imported → address shown.
2. Fund: faucet (https://faucet.trac.network, no wallet needed) → balance visible.
3. Node syncs on the beta testnet → "Synced".
4. Missions start through autopilot or individually. All mission writes use private Challenge networks.
5. Validating (optional, one part): whitelist request (OPEN OWNER QUESTION — default: the Challenge files a request with the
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
the validator’s writer manifest. On a reproduced rejection, the Challenge saves a draft with the mission command and evidence.
MSB beta.5 (5e4539cb) includes that fix (PR #859), so the mission now passes and stays as a regression check.

Performance uses a fresh four-node loopback network per check. Run it from a private Challenge with
`challenge performance run` or `challenge_performance_run`. The default profile fits within five minutes.
`--long` or `{"long":true}` selects 30-second load steps, a 60-second isolation interval, and ten minutes of
sustained transfers. Each node runs in its own process for the sustained check so RSS and heap refer to that node.
`challenge_performance_results` returns budgets, results and the first offered rate that crosses a limit.
The Performance cell shows the latest result for each check and capacity points from the latest ramp.

### Custom missions and Explore

Custom ES modules live in `{data}/missions/custom/<id>.mjs`. The Challenge checks `meta` and `async run(kit)` in a
child process before saving. Mission code is the tester's agent's own code and is deliberately not caged: it runs as a
normal Node process with the Challenge's packages (`import 'trac-msb/...'` works), sockets and files, so it can find real
bugs. The limits sit outside the code: each run gets its own temporary working directory (removed afterwards), a 4 GiB
V8 heap limit, a 6 GiB resident-memory monitor and a wall-clock limit, and every kit action passes the daemon's TNK,
write, peer and private-network checks.
The daemon dispatches the kit's allow-listed actions over IPC. Each plugin can open a disposable loopback fixture.
The daemon uses private-network identity checks, opaque prepared transfer handles, a submission rate limit, and the
declared TNK, write, and peer limits. Each custom result retains the exact source and its SHA-256 hash.

Autopilot runs the selected built-ins first. With Explore enabled, it then waits for the tester or coding agent to
review findings, write a functional check in a low-coverage area, and run it. The same autopilot time and TNK budget
continues across rounds. Status and the Missions tab show completed rounds, coverage, and the remaining budget.
Persistent mission settings control Explore, the maximum TNK per custom run, and the automatic issue limit.

Public reports with reproduction steps from Explore automatically queue for filing through the tester's GitHub CLI
login. The Challenge searches open and closed issues for the fingerprint marker in the body. Existing matches are linked.
By default a Challenge data directory can create three new issues per UTC day. The Challenge persists reservations before issue
creation so an interrupted request still counts. Missing authentication, a reached limit, or a filing error leaves
the finding as a draft with its status. Manual filings and private reports retain their confirmation flow.

### Public beta reader

The current public beta mode uses a fresh store and MSB's beta discovery configuration. It opens the node without a
signing wallet or validator role and serves read requests on loopback. The Challenge records the first positive signed
length during replication. `challenge_node_status` and the Node tab show peers, current and first confirmed lengths, whether
the confirmed length advanced, the signed epoch and the confirmed balance of the admin address from the signed ledger.
The pinned MSB OpenAPI lists a public mainnet RPC. The beta reader reports the external comparison as skipped.
[MSB OpenAPI](https://github.com/Trac-Systems/main_settlement_bus/blob/5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1/docs/trac_network_http_api.openapi.yaml)

## Rails (enforced in code, not only in the agent manual)

- Network allow-list: beta testnet and the private network only. Mainnet and the Trac mainnet indexers are refused in the
  tools (network id + bootstrap check before any write).
- Public beta sessions serve reads. Private Challenge sessions enforce mission submission rates.
- Budgets: time and TNK per autopilot run; money-moving tools (transfer, validator, HTLC lock) declared as moneyTools.
- Findings require reproduction steps. Explore files eligible public findings automatically. Security-class findings
  use the private reporting workflow.
- Filing uses the tester's own `gh` login (no shared token).

## MCP tools (challenge_*)

status, wallet (address/balance, never secrets), faucet_link, node_status, validator_status, validator_request_whitelist,
validator_join, validator_leave, transfer, htlc_lock, htlc_claim, htlc_refund, epochs, endpoints_check, mission_list,
mission_write, mission_run, mission_show, mission_delete, mission_settings, mission_stop, autopilot (focus, load, budget),
performance_run, performance_results,
network_up, network_down, network_status, findings,
finding_show, finding_file (issue), finding_report_private, repro.

## Panels (generic hub panel types; see agent-hub page/API.md)

Overview: kv Node, kv Wallet, status Validator, checks Test areas, form Autopilot. Tabs: Node, Missions, Findings.

## Open owner questions

- Who whitelists challenge validators and how testers ask (default: request queue, batch approval).
- Testnet indexers still run beta.3; moving them to beta.4 was offered, not done.
- Tester TNK allowance beyond the faucet: not built.
