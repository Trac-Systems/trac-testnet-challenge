# AgentHub brief D

## Offline reference scans

Both passes used fresh temporary copies of the reference repositories. The copies included Gator’s existing dependencies and DEX’s source and lockfile. The original repositories and app data were read-only inputs. The scans skipped the online advisory and npm publication checks.

| App | Before fail / warn / info | After fail / warn / info | Final scan | MCP summary |
| --- | ---: | ---: | --- | ---: |
| Gator | 5 / 304 / 1 | 0 / 10 / 25 | Warn | 9,780 bytes |
| DEX | 0 / 14 / 1 | 0 / 11 / 6 | Warn | 6,270 bytes |

The Gator manifest declares hosts from its bundled chain, API and exchange data, and names extra destinations used by the release. The DEX manifest names its five built-in Solana RPC hosts. Both manifests include the dashboard’s TradingView attribution link. The final scans have one runtime network warning, for KuCoin’s WebSocket host supplied by its bootstrap response.

## Gator warnings

| Rule and count | What the agent should check |
| --- | --- |
| `SEC-SHELL` (5) | Four warnings are in vendored OpenZeppelin tools. `contracts/lib/openzeppelin-contracts/fv/run.js:49` builds a shell string for Certora, `scripts/solc-versions.js:11` does the same for Foundry, and `scripts/update-docs-branch.js:2` and `:4` are shell wrappers for the documentation workflow. These are real shell invocations if those tools are run. The fifth is `packages/engine/test/add-token-network.test.js:158`, where a test extracts a pinned Git snapshot into a temporary directory. The scan found no path from a release entry point to any of these files. Check that the staged commands and package entry points still exclude them. |
| `SEC-DYNAMIC-IMPORT` (2) | `node_modules/require-addon/lib/node.js:33` loads a resolved native add-on. Line 70 reads package metadata using a computed path. Check which package directories provide candidates and which platform binary is selected. |
| `SEC-NETWORK` (1) | `packages/bundle/data/exchanges.json:4590` defines a WebSocket URL whose authority comes from KuCoin’s bootstrap response. The HTTPS bootstrap host is declared. Check how the response’s destination is validated before reconnecting or sending its session token. |
| `SEC-SCAN-SIZE` (1) | `packages/bundle/data/tokens.json` is 1,004,542 bytes. The text check inspected its first 768 KiB. Check the full token catalog, including its source and link fields, against the verified bundle. |
| `SEC-WRITE-OUTSIDE` (1) | `packages/social/src/identity-lock.js:11` uses a shared per-user identity lock. It defaults to `~/.intercom-locks` and can be redirected with `GATOR_IDENTITY_LOCKS`. Verify that the staged release uses the expected lock directory and writes only its lock records there. |

## DEX warnings

| Rule and count | What the agent should check |
| --- | --- |
| `SEC-INSTALL-DEP` (4) | The lockfile flags install hooks in `bigint-buffer`, `bufferutil` and `utf-8-validate`. Review the resolved packages and their build hooks once dependencies are staged. `peer/package.json:1` declares a separate postinstall that applies patches, including hooks in `trac-msb` and `trac-peer`. Review those patch scripts and where they write. The current manifest authorizes `sodium-native` and `udx-native`. |
| `SEC-DYNAMIC-IMPORT` (4) | `peer/index.js:13` loads the optional local Trac handlers. `peer/scripts/pear-runner.mjs:135` resolves and loads the installed Bare sidecar. Check the handlers path and the sidecar package and platform binary. `peer/src/trac/reset-reader.js:24` and `:25` import two RESET files after the source verifier checks the commit pin, file list and file digests. Check that the active profile supplies the intended pin and that a local directory override is limited to development. |
| `SEC-PROCESS` (2) | `peer/scripts/pear-runner.mjs:50` and `:149` call the external `pear` executable for version detection and legacy launch. Check whether legacy launch is enabled and which executable the process would find on its path. |
| `SEC-BINARY` (1) | `vendor/ln_usdt_escrow.mainnet.so` is the vendored Solana program image used by the local chain test. Its SHA-256 matches the value documented in `src/solana/README.md`. Check the artifact’s release provenance when reviewing the native payload. |

## Review and registry handoff

- `hub_security_scan` gives severity totals, rule groups, reachability counts and examples. Read all findings by passing the same `stagingId`, a `rule` and `page: 1`, then following `nextPage`. The scan AND the agent review must have zero failures. Each warning rule ID goes in `review.checked`. Both source types need explicit installation consent. Community warnings also require `acceptWarnings`.
- The graph follows static references within the release and reports computed module names separately. The graph limits are 64 edges of depth, 10,000 files and 12 seconds. If the scanner reaches a graph limit or cannot inspect a reachable source file for imports, findings keep their original severity. Static reachability still requires an agent to inspect computed paths, custom loaders and runtime configuration. The scanner reuses the shared release-tree and npm helpers.
- Build with `node scripts/registry-build.mjs --key-file /path/to/private.pem`. It pins archive checksums in the index’s manifest copies and writes `registry/index.json` and `registry/index.json.sig`. The private key file must have group and other read bits cleared. Verify with `node scripts/registry-build.mjs --verify --key-file /path/to/public.pem`. Both commands accept `--out-dir`, and build also accepts `--manifests-dir`. Tests used generated keys and fake GitHub and HTTPS downloads. Production signing and key configuration remain with the primary.

## Flake and verification

The sixth baseline suite run failed in the two-session MCP test. It checked the Unix socket mode after the socket appeared and before the daemon set mode 0600. The fixture now sends a startup acknowledgment after the daemon finishes setting permissions. The test waits for that message before checking the socket.

The full suite passed 24 consecutive runs after the socket fix. The final suite passed all 87 tests on Node 22.23.1, including the registry output failure and overlapping build cases.
