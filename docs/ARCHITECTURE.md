# Trac Testnet Challenge — architecture (draft 2026-11-28)

The Challenge runs standalone or in AgentHub. Wallet-backed sessions use the public beta for ordinary missions,
Autopilot and Explore. Walletless readers inspect public state. See [Where to run missions](../README.md#where-to-run-missions). Public findings can go to Trac-Systems/main_settlement_bus issues.
Security findings use the private GitHub reporting workflow.

Target: MSB v0.3.0-beta.9 with trac-peer 0.6.0-beta.2 (testnet channel `2222trac2network2msb2testnet2222`, bootstrap c184f4ad…; beta.3 nodes on the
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

1. Start the app in AgentHub. On a fresh install choose **Create wallet** in **Deposit TNK** to connect the public testnet. A saved Challenge wallet connects at startup.
2. Fund: faucet (https://faucet.trac.network, no wallet needed) → balance visible.
3. Node syncs on the beta testnet → "Synced".
4. Quote a mission or Autopilot run and confirm the maximum debit once. Public missions send signed testnet
   transactions, then check signed state and the node's RPC. A private fixture uses an independent, locally funded wallet.
5. To validate, save a whitelist request and give the wallet address to the testnet whitelist operator. After signed
   approval, confirm the 0.03 TNK fee and 0.30 TNK stake. Keep the session online while validating. Confirm a 0.03 TNK
   fee to stop validating and release the stake.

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

Public checks compare replicated signed state with the local node's RPC. The pinned MSB has no external public beta
RPC configured. Private checks can compare independent nodes and control their replication.

On the public testnet, the validator mission joins with a whitelisted wallet, publishes a signed transfer and leaves.
The private version uses a disposable private network and a requester that has not replicated
the validator’s writer manifest. On a reproduced rejection, the Challenge saves a draft with the mission command and evidence.
MSB beta.5 (5e4539cb) includes that fix (PR #859), so the mission now passes and stays as a regression check.

Performance uses a fresh four-node loopback network per check. Run it from a private Challenge with
`challenge performance run` or `challenge_performance_run`. The default profile fits within five minutes.
`--long` or `{"long":true}` selects 30-second load steps, a 60-second isolation interval, and ten minutes of
sustained transfers. Each node runs in its own process for the sustained check so RSS and heap refer to that node.
`challenge_performance_results` returns budgets, results and the first offered rate that crosses a limit.
The Performance cell shows the latest result for each check and capacity points from the latest ramp.

### Custom missions and Explore

Custom ES modules live in `{data}/missions/custom/<id>.mjs`. The Challenge reads `meta` as a plain literal and checks the
`async run(kit)` export without running the module, both when saving and at startup. The code runs only when the user
starts the mission. Mission code is the tester's agent's own code and is deliberately not caged: it runs as a
normal Node process with the Challenge's packages (`import 'trac-msb/...'` works), sockets and files, so it can find real
bugs. The limits sit outside the code: each run gets its own temporary working directory (removed afterwards), a 4 GiB
V8 heap limit, a 6 GiB resident-memory monitor and a wall-clock limit, and every kit action passes the daemon's TNK,
write, wallet and network checks.
The daemon dispatches supported kit actions over IPC. The kit uses the selected network. A public run uses the
Challenge wallet and up to two helper wallets. A private run can open a disposable loopback fixture. The daemon checks
the network identity, rate and declared TNK and write limits. Prepared transfers use opaque handles. Each custom result retains the exact source and its SHA-256 hash.

Autopilot runs the selected built-ins first. With Explore enabled, it then waits for the tester or coding agent to
review findings, write a functional check in a low-coverage area, and run it. The same autopilot time and TNK budget
continues across rounds. Status and the Missions tab show completed rounds, coverage, and the remaining budget.
Persistent mission settings control Explore, the maximum TNK per custom run, and the automatic issue limit.

Public reports with reproduction steps from Explore automatically queue for filing through the tester's GitHub CLI
login. The Challenge searches open and closed issues for the finding key marker in the body. Existing matches are linked.
The finding key is a hash of the whole report as filed (title, mission, steps, evidence), so different reports never
share one. The relay computes the key itself from what it receives and never trusts a client fingerprint. First credit
goes to the earliest filing: when the relay finds an issue with the key that it has no record of (filed through GitHub
CLI), that filing is recorded first and the relay submission is credited as a later report.
By default a Challenge data directory can create three new issues per UTC day. The Challenge persists reservations before issue
creation so an interrupted request still counts. Missing authentication, a reached limit, or a filing error leaves
the finding as a draft with its status. Manual filings and private reports retain their confirmation flow.

### Public testnet sessions

Both AgentHub manifests start the public testnet session. Standalone, `challenge start --network testnet` selects the
same session and bare `challenge start` selects the standalone private mode. Without a wallet, the public session starts
in setup and shows **Create wallet** in **Deposit TNK**. The same daemon connects after wallet creation and updates the
box with the address, QR code and confirmed balance.

The wallet-backed MSB node starts automatically when the data folder has a Challenge wallet.
It keeps the validator observer running and persists the Autobase store and writer key under
`{data}/testnet-node/<wallet-address>/`. Restart with the same folder to retain validator identity. The wallet session
runs until the operator stops it. Stopping closes the RPC, node and discovery sockets. Use the explicit leave action to
release the stake before stopping. Peer discovery, connection concurrency and local HTTP connections have fixed limits,
and one tester write runs at a time. The single MSB store grows with the replicated ledger.

`--read-only` uses a disposable walletless node with a ten-minute deadline.
Both session types pin the public beta discovery settings and expose read-only MSB RPC on loopback. The Node tab
and `challenge_node_status` show signed and unsigned lengths, replication health and the signed epoch. The public
diagnostics also report the first positive confirmed length and the signed admin balance. The pinned MSB OpenAPI lists
a public mainnet RPC, so the Challenge skips the external comparison for the beta.
[MSB OpenAPI](https://github.com/Trac-Systems/main_settlement_bus/blob/5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1/docs/trac_network_http_api.openapi.yaml)

#### Wallet actions

- Transfers, validator joins and validator leaves use the wallet loaded by the daemon. The local control tools check the
  pinned network identity, the signed wallet and role state, and the exact user-approved total. `challenge_testnet_quote`
  gives the total, the 0.03 TNK fee and any principal or stake. Self-transfers debit the fee. Stake and fees are counted
  against the budget even if the stake is recovered later.
- The cumulative spending budget defaults to 1 TNK per data folder and wallet. `--tnk-budget AMOUNT` on restart changes
  the cap while retaining the amount already reserved. Joining also requires budget room for the 0.03 TNK exit fee.
  A validating wallet's transfers preserve the same fee in the budget and in its liquid balance. Keep at least 0.03 TNK
  liquid to leave, including after funding a join with exactly 0.33 TNK.
- Public mission quotes cover network fees and temporary funds. The Challenge charges fees to the cumulative budget,
  keeps 0.03 TNK liquid for unstaking and holds temporary TNK until it can return it. It records pending transactions,
  escrows, validator stake and helper wallets in the spending ledger, and resumes unfinished returns once the node syncs.
  The same ledger limits the tester to one write per second and 2 TNK of fees per UTC day by default.
- For manual wallet actions, the daemon records the hash and reserves the entire debit immediately before submission. A lost response can still
  lead to signed confirmation. The last receipt per action appears in `status.spending.transactions`. A pending
  receipt remains charged and blocks a new transaction of that action until signed confirmation, or until the tester
  explicitly acknowledges the pending hash as `previousTx` and approves a new debit. Check the original hash via
  `GET /v1/tx/<hash>` before doing so.
- `challenge_request_whitelist` saves a local request in `{data}/testnet-whitelist-request.json` with the public address
  and timestamp. Only the testnet admin can whitelist it on-chain. The validator panel and `challenge_check_whitelist`
  read the real role from signed state.

## Rails (enforced in code, not only in the agent manual)

- Network allow-list: beta testnet and the private network only. Mainnet and the Trac mainnet indexers are refused in the
  tools (network id + bootstrap check before any write).
- Private Challenge sessions enforce mission submission rates and mission time and TNK budgets.
- Public testnet missions share the wallet's spending ledger with manual tools. An active public run excludes manual
  submissions. Direct public wallet tools, public RPC reads and Deposit TNK continue using the public node while a private
  fixture is up. Direct HTLC tools require standalone private mode.
- The manifests declare money-moving tools as `moneyTools` for AgentHub approvals. Mission, Autopilot and validator
  controls carry the exact testnet amounts.
- Findings require reproduction steps. Explore files eligible public findings automatically. Security-class findings
  use the private reporting workflow.
- Filing uses the tester's own `gh` login (no shared token).

## MCP tools (challenge_*)

status, wallet (address/balance), wallet_create, faucet_link, node_status, validator_status, request_whitelist, check_whitelist,
testnet_quote, become_validator, unstake, validator_request_whitelist, validator_join, validator_leave, transfer,
htlc_lock, htlc_claim, htlc_refund, epochs, endpoints_check, mission_list,
mission_write, mission_run, mission_show, mission_delete, mission_settings, mission_stop, autopilot (focus, load, budget),
performance_run, performance_results,
network_up, network_down, network_status, findings,
finding_show, finding_file (issue), finding_report_private, repro.

## Panels (generic hub panel types; see agent-hub page/API.md)

Overview: kv Node, kv Wallet, status Validator, checks Test areas, form Autopilot. Tabs: Node, Missions, Findings.

## Open owner questions

- Choose who handles public validator requests and how testers submit their addresses for manual or batch approval.
- Testnet indexers still run beta.3; moving them to beta.4 was offered, not done.
- Tester TNK allowance beyond the faucet: not built.
