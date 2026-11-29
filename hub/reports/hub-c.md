# AgentHub C handoff

Gator 0.1.20 and DEX 0.1.64 now have opt-in parity tests against their real MCP servers. Gator ran as a reviewed local install and joined the public P2P network with a disposable identity. DEX ran as an isolated loopback trader because the full DEX install could not pass dependency staging. The inventories in [registry/parity](registry/parity) record the tested behavior and remaining gaps.

## Reproduce the run

```sh
npm ci --ignore-scripts
npm test
AGENT_HUB_REAL=1 npm run test:real
```

The opt-in command expects the local Gator checkout at `/Applications/MAMP/htdocs/intercom-gator` with branch `hub-ready`, and the DEX checkout at `/Applications/MAMP/htdocs/intercom-dex-public`. Override them with `AGENT_HUB_GATOR_REPO`, `AGENT_HUB_GATOR_REF`, or `AGENT_HUB_DEX_REPO`. DEX needs an installed Node matching `>=23.11.0`. The real run needs npm registry access, GitHub access for a pinned DEX dependency, and public DHT connectivity for Gator. Each runner copies its source to a temporary directory and creates an isolated hub home, app data, and local credentials. The tests skip unless `AGENT_HUB_REAL=1`.

`npm test` passed all 80 hub tests. The opt-in run passed both real app tests in 83.3 seconds on macOS.
Gator's test took 83.2 seconds including staging. DEX's test took 12.3 seconds in parallel.
Running `npm run test:real` without the opt-in skipped both tests.

## Gator

- Compared all 50 MCP definitions, including tool names after prefixing, schemas, descriptions and annotations. Ran 48 paired calls against the same live node. Forty calls tested safe behavior, including local alerts, focus, watchlist, mute and portfolio writes. Seven calls matched safe refusals, and one matched an unsupported-asset response. Structural comparisons preserve stable values and normalize the documented timestamps, generated alert IDs and live counters.
- `feed_post`, `reply`, `like`, and `repost` matched Gator’s posting-disabled refusal. Successful calls publish signed feed activity. `set_avatar` and `profile_set` matched the same refusal because successful calls broadcast a signed profile update.
- `follow` succeeded for the built-in channel, which Gator already follows. `unfollow` matched the refusal for that channel. Follow and unfollow actions for other peers can publish signed changes and were excluded.
- `announce_placement` and `add_token` were excluded because they can broadcast verified placement or pool data. `risk_check` used Bitcoin to verify the unsupported path. The EVM path publishes signed risk evidence.
- The full checkout’s developer tests include a shell invocation, which the scanner correctly blocks. The runner uses Gator’s original release packer on the temporary checkout and stages the resulting runtime as a `local` source. The offline scan returned 277 warnings, largely undeclared network destinations. The test verifies that confirmation requires the scan, a review for that stage, and explicit consent. The approved installation ran Gator’s bundle check and started the foreground daemon. The hub reported readiness, captured its logs and waited for shutdown. Gator reported slow cleanup in its transport and engine work, then exited.
- The hub owner service obtained a 60-second ticket, exchanged it for an owner session, accessed owner settings and verified that the ticket could only be redeemed once. The ticket stayed out of MCP and logs.
- Gator branch `hub-ready` commit `420214f7bcfa37de3083b15bdc4af5205fb28cb9` adds the gated JSON ticket command. Gator’s own suite reported 1,018 passes, one skip and zero failures. The branch was kept local.

## DEX

- Compared all 17 MCP tool definitions. Nine successful read calls matched exactly, including the seven requested reads, stake status and chat read. The book used a fixture TNK/USDC quote. Eleven invalid mutation calls returned the same DEX validation errors, covering every order, wallet, locks, stake and chat write operation. The control server permitted only GET and the lifecycle stop route.
- The loopback run uses DEX’s original MCP server, Trader, wallet accounting, Locks client, control handlers and dashboard, with its test fixtures in place of peer and chain connections. DEX’s CLI agreed with the hub on status and logs and with MCP on balances, stake status and rewards status. Hub start attached through DEX’s lifecycle status. Hub stop invoked DEX’s own command and a repeat stop succeeded. The owner dashboard URL worked over loopback and stayed out of agent status.
- The real staging attempt stopped at `peer/package.json`. It pins `trac-msb` and `trac-peer` to GitHub sources, and its lifecycle script applies patches. The hub’s install service rejects those sources before npm can run Git dependency scripts. The fallback installs locked registry dependencies with scripts disabled and copies only the MSB config modules that DEX imports from the exact locked Git revision. The test points the hub at that disposable checkout. It never runs a Pear peer, a wallet transaction, a public DEX connection, or the full local deployment.
- Full background launch, peer and trader restart, and funded workflows remain unverified. DEX’s own full local lifecycle test requires a RESET source tree, proof zkey, Solana validator, and the prepared Pear dependencies. Both dashboards prohibit framing. The owner links are covered here, and browser tab integration and visual interactions are outside this branch.

## Hub changes proved by the run

- The hub keeps its own Node when compatible. When an app needs another version, it checks local version managers, Homebrew, `/usr/local`, and PATH and picks the highest match for installation, checks, and runtime. This run selected Node 24.22.1 for DEX under a Node 22.23.1 hub.
- Gator’s standalone stopped status exits nonzero without JSON. The supervisor now recognizes that response and waits through foreground startup. Gator also needs more than five seconds for orderly shutdown. After accepting a stop, the supervisor allows time for cleanup and keeps restart disabled even if shutdown outlasts the wait.
- DEX returns the private dashboard link directly in its `dashboard` status field. The owner service reads it there and the supervisor removes the credential-bearing field from agent responses. DEX’s own guarded stop also handles a stopped trader and supports its explicit force option. The scanner reviews the optional force argv.
- `hub-c` merges the existing `hub-b` install service to exercise the real review path. No npm packages were added. Shared path, exec and placeholder APIs are unchanged.
