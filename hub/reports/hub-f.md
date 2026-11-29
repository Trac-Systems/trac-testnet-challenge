# AgentHub brief F

## DEX install and parity

DEX 0.1.64 installed from a temporary clone of `intercom-dex-public` at `add88f5e`. The test used a new hub home
and a separate temporary DEX data folder. It drove the real MCP install tools through planning, scanning, review,
explicit confirmation, and community warning consent. The production manifest declares `peer` as an independent
npm project and asks the hub to check DEX readiness after startup.

The hub downloaded the full GitHub commit snapshots for `trac-msb` and `trac-peer`. Repacking produced the exact
SHA-512 digests in DEX's original peer lockfile. The install plan listed both commits, local tarballs, digests, and
rewritten files. The original checkout's npm files stayed byte-for-byte identical. The offline scan found
0 failures, 100 warnings and 8 notes. The warnings covered native binaries, computed imports, Git sources,
one npm name similarity, optional Pear invocations and the pinned `node-gyp-build` helper's shell commands.

Both Hypercore replicator markers (11.18.3 and 11.8.3) and the DEX peer's bounded-flush patch marker were absent
before confirmation and present in the installed tree. The parity run used the installed package for both MCP
connections and matched 17 tool definitions, 9 successful paired reads and 11 paired validation errors. It also
checked CLI status, logs, balance, stake and reward output, dashboard sign-in, attachment and graceful stop.
The test substituted the loopback trader at the production launch call. Peer and chain traffic were simulated.
The app used fixture identities and balances, with no wallets or funds.

Run `AGENT_HUB_REAL=1 node --test test/real/dex.test.mjs` for the DEX-only proof. It requires the reference checkout,
a compatible local Node, and access to GitHub codeload and the npm registry. The final run passed in 69.5 seconds.

The installer accepts full GitHub commit pins in npm lockfile versions 2 and 3, including transitive pins. It stages
each declared project with scripts disabled and lets npm run declared hooks after the gate. Git packages requiring
preparation before packaging, workspaces or bundled dependencies need a built, locked npm tarball. The implementation
uses Node built-ins and the existing runtime helpers.

## Registry

The default trust key matches `registry/publisher-key.txt`. The builder reads `registry/manifests` by default
and built an unsigned index for DEX 0.1.64 and Gator 0.1.20 at `.tmp/registry-f/index.json`. Reproduce it with
`node scripts/registry-build.mjs --unsigned --out-dir .tmp/registry-f`. The builder defaults to unsigned when
called without a key. For signing, pass `--key-file`. Registry tests use generated signing keys.

## Flake

The unmodified main suite reproduced four failures over 84 runs, including 60 runs under concurrent test load.
All failures came from the two-session MCP test. Three runs reached the status-ready assertion before the hub had
captured the fixture's startup stderr. One run received a list-change notification while the previous tool list
was still visible. The test now waits for the redacted log line and for the tool list to reflect removal, with
the existing bounded polling helper.

The final `npm test` suite passed all 100 tests in 24 consecutive runs on Node 22.23.1.
