# AgentHub brief B

## Delivered

- The v1 JSON Schema and validator cover both bundled manifests. The registry-build flag accepts the checksum placeholder for validation. Archive installation requires a real digest.
- The hub persists installed versions, sources, staged scan results and reviews with atomic JSON writes. The same staged release can be scanned, reviewed and confirmed after a daemon restart.
- Source resolution supports signed Trac indexes, GitHub releases with conditional list requests, HTTPS archives with sidecars, and local development directories. Remote archives have download and extraction limits. GitHub and HTTPS releases carry a root manifest whose contents agree with the detached manifest apart from the archive digest.
- Install and update plans stage dependencies with npm lifecycle scripts disabled. Confirmation checks the release verification, exact tree hash, hub scan, agent review and explicit user consent. A Community warning requires separate user acceptance. Verified releases require a clean scan and review.
- After confirmation, npm rebuilds approved packages using their installed paths, which prevents npm aliases from selecting a different package. Activation keeps the previous version. A failed install check, start or health check restores the previous state and restarts it if it was running.
- Update discovery supports compatibility, hold, skip, publisher key changes and security-first ordering. The daemon can call `service.scheduleUpdates()` at startup and stop the returned scheduler on shutdown. The scheduler refreshes metadata without installing updates.

All 59 tests passed on Node 22.23.1. The lifecycle tests run real npm with local workspaces. Source, advisory and publication-date tests use injected responses.

## Offline reference scans

Copied both reference trees into a temporary directory under the worktree and scanned them in offline mode with their bundled registry manifests.

| Copy | Scan status | Fail | Warn | Info | Elapsed |
| --- | --- | ---: | ---: | ---: | ---: |
| intercom-gator | Fail | 5 | 304 | 1 | 1.141 s |
| intercom-dex-public | Warn | 0 | 14 | 1 | 0.189 s |

Gator's five failures are shell invocations in vendored contract tools and an engine test. Its warnings comprise 282 network destinations, 17 process invocations, four writes outside declared paths and one source file larger than the inspection limit. The bundle includes active RPC and exchange endpoints. The manifest describes groups of endpoints in prose.

DEX has four install-script warnings, including three package names identified by lockfile flags and the separate peer package's script. Its other warnings cover six process invocations, three network destinations and one write outside declared paths. The Gator copy had installed dependencies available for entry-point inspection. The DEX copy had its lockfile and project files.

The first pass counted URLs in reference links, logos, licenses and test data as runtime destinations. The scanner now looks for network calls and endpoint configuration, filters reserved test hosts in test files, and reports each destination once per file. Wallet checks now distinguish the `.bitcoin` folder from a JavaScript property such as `data.bitcoin`. Shell checks follow `child_process` bindings so `execFile` can safely be aliased as `exec`. The shared Intercom identity-lock path is reported as a write outside the app's declared data. Text hooks are distinguished from native executables. The npm preflight was also checked on both snapshots with an injected runner, including standalone nested packages outside the npm workspace.

## Scan rules

| Rule | Severity | Finding |
| --- | --- | --- |
| SEC-LOCK-MISSING, SEC-LOCK-INVALID | Fail | Missing or unusable npm lockfile |
| SEC-LOCK-URL | Warn | Git, HTTP or local file dependency source |
| SEC-OSV-MALWARE | Fail | OSV malware advisory |
| SEC-OSV-HIGH, SEC-OSV-UNSCORED | Warn | High or critical OSV advisory, or an advisory whose severity could not be scored |
| SEC-NPM-RECENT | Warn | Package version published within 72 hours |
| SEC-NPM-TYPO | Warn | One edit or adjacent transposition from a name on the 369-package baseline |
| SEC-SCAN-OFFLINE | Info | Online checks were skipped |
| SEC-SCAN-UNAVAILABLE | Warn | Online dependency checks were incomplete |
| SEC-SCAN-INPUT | Fail | Unsafe or unreadable scan input |
| SEC-SCAN-SIZE | Warn | Source text exceeded the inspection limit |
| SEC-INSTALL-ROOT, SEC-INSTALL-DEP | Fail / Warn | Undeclared lifecycle scripts in the root package / a dependency |
| SEC-SSH-READ, SEC-WALLET-READ, SEC-BROWSER-READ, SEC-KEYCHAIN-READ | Fail | Access to SSH, wallet, browser or OS credential files |
| SEC-APP-DATA, SEC-ENV-READ | Fail | Access to another app's data, private hub files or another project's environment file |
| SEC-SHELL, SEC-DOWNLOAD-EXEC | Fail | Shell command strings or execution of downloaded code |
| SEC-DYNAMIC-EVAL, SEC-OBFUSCATION | Warn | Evaluation near network reads or encoded or packed JavaScript |
| SEC-PERSISTENCE | Fail | Access to system or shell startup locations |
| SEC-NETWORK, SEC-PROCESS | Warn | Undeclared network destination or subprocess |
| SEC-BINARY | Warn | Native binary outside a package approved to run install scripts |
| SEC-WRITE-OUTSIDE | Warn | Write outside data and declared file paths |
| SEC-MONEY-TOOLS | Fail | Money permissions with no listed money tools |

## Integration and remaining gaps

- The production registry URL, public key and signed index are pending. The defaults are in `src/sources/registry.mjs`. Tests verify raw index signatures using generated keys. The implemented index format is `{version: 1, apps: [...]}` with inline manifests or relative manifest URLs bound by `manifestSha256`. That format and the release signature payload in `src/sources/signatures.mjs` should match the owner’s publishing step.
- The shared paths, exec and expansion helpers were used as supplied. Daemon and MCP wiring belong to brief A. The update confirmation tool should pass `acceptNewPublisherKey` through to `service.confirm`. After an initial publisher pin, updates need a signature that authenticates the staged release and publisher key.
- Gator declares a running-status install check identical to its runtime health probe. The service runs this check after start. Other install checks run before start. It retains one previous version even when a manifest requests otherwise, per brief B.
- Pre-review npm supports lockfile v2/v3, integrity-pinned HTTPS or in-tree tarballs, and internal workspace links. It refuses Git preparation, unpinned archives, project npm configuration and directory dependencies that npm could prepare. Package checks use the hub's Node version unless the caller supplies a different one.
- The static scanner uses bounded pattern matching. Dynamically assembled paths, destinations and commands can evade these checks. It calculates CVSS 3 base scores and handles advisory severity labels or numeric scores. Unsupported vectors with no severity label are reported as unscored.
- Rollback covers reported install, start and health failures. App processes share the user's privileges after confirmation. Rollback restores application versions and hub state. Changes made to app data persist. Uninstall can remove hub-managed data. Standalone data directories are kept.
