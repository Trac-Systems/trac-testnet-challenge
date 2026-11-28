# MSB Beta Lab first delivery

The `lab-g` branch runs the Lab standalone. It uses MSB `0.3.0-beta.4` from GitHub commit `5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1`, `trac-wallet` 2.1.2 and MCP SDK 1.32.2. The MSB archive and npm packages are locked with integrity hashes. Corestore, Autobase and HyperDHT are resolved from MSB’s own dependencies to create the private network. The Hub manifest approves the upstream `trac-msb` stall-fix postinstall and the `protobufjs` hook in the installed dependency set.

## Standalone use

```sh
npm ci
node bin/lab.mjs wallet create
node bin/lab.mjs start
node bin/lab.mjs network up 3
node bin/lab.mjs mission autopilot
node bin/lab.mjs mission list
node bin/lab.mjs status --json
node bin/lab.mjs stop
```

`network up 3` starts one admin plus three peers. Omitting the count starts four peers plus the admin. Supply `--data DIRECTORY` or set `LAB_DATA` for an isolated Lab. The default is `~/.msb-beta-lab`. Wallet creation and import return the address. `LAB_WALLET_PASSWORD` protects the saved keypair, and `LAB_WALLET_IMPORT_PASSWORD` can unlock a source file with a different password.

## Delivered

- One daemon per data folder, a loopback control API with a mode-0600 token, a standalone CLI and console, and a stdio MCP server. The Hub manifest describes the run commands, money tools, and the Overview, Node, Missions, and Findings panels.
- MSB’s own RPC and signed-state reads. The public beta reader pins the beta bootstrap and channel, uses generic HyperDHT discovery, runs without a signing wallet or validator observer, and has a ten-minute process deadline. Private nodes use a separate signing ID, a fresh channel and bootstrap, and loopback-only HyperDHT discovery.
- A fresh private ledger on each network start. The real admin initializes balances and whitelists peers. MSB’s writer-role operations add validators. The primary wallet can join and leave, and a whitelist request writes to the local queue.
- Five bounded missions cover ordinary and self-transfers, escrow lock and claim, early refund rejection followed by settlement, RPC contract checks, and advancing epochs. Transfer and escrow checks compare confirmed account and escrow data, compare the signed view hash across nodes, and verify TNK conservation after fees burned. Budgets reserve gross principal and fees before submission. Stopping a mission prevents further submissions and can wait for a transaction already submitted.
- Findings require a listed functional mission, reproduction steps, and evidence. The Lab stores a fingerprint and checks open issues before creating a public one. MCP previews submissions. The operator’s CLI can submit an approved report via their own GitHub CLI login. Security findings use the private reporting endpoint. [GitHub private vulnerability reporting API](https://docs.github.com/en/rest/security-advisories/repository-advisories?apiVersion=2022-11-28#privately-report-a-security-vulnerability)

## Verification

- A clean, locked `npm ci --offline` completed from the populated local npm cache.
- `npm test` passed 12 unit tests. They use an injected HTTP transport and GitHub CLI runner. No GitHub issue or advisory was submitted.
- `npm run test:integration` passed the four-node run in 38 seconds on Node 22.23.1. The test exercises the background CLI, stdio MCP, daemon authentication, all five missions, all 19 routes listed in the pinned OpenAPI, the validator join and leave flow, and teardown.
- `npm run test:testnet` skipped as expected with the opt-in unset. `LAB_TESTNET=1 npm run test:testnet` enables the public beta reader check. Public sync remains unverified.
- The MSB postinstall applied the Hypercore v2 replication stall fix to the installed 11.18.3 copy. The integration run used the patched dependency.

## Remaining

- Hub installation is blocked by the current Hub schema. It rejects the `kv`, `status` and `checks` panel types documented in `page/API.md`. The current Hub status adapter also drops tab assignments. The Lab manifest follows the documented panel contract. The Hub needs to accept those panel types and forward the tab metadata.
- The public testnet remains reader-only. Private whitelist requests stay in the local queue pending the owner’s decision on the public process. Subnet missions await the dedicated trac-peer beta branch.
