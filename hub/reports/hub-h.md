# AgentHub brief H

## Built-in registry

A fresh hub lists Trac Systems first and finds DEX 0.1.64 and Gator 0.1.20 as Verified. The hub reads the signed index from its own installation and verifies it with the pinned Trac key. A missing or tampered bundle produces an explicit error and an Activity entry. The built-in source can be refreshed with `hub_sources` using `{ "action": "refresh", "id": "trac" }`.

`TRAC_INDEX_URL` is optional. The configured remote must pass signature and manifest verification. For a legacy index without a publication date, the hub looks for a new app or a higher release version. A newer signed `generatedAt` can also publish metadata-only changes. For either comparison, a downgrade of an app present in both indexes keeps the bundle. A remote failure keeps the bundled catalog and records a security warning in Activity.

## Claude Desktop

`npm run pack:desktop` builds `dist/agent-hub.mcpb` with the `node` entry point `bin/agent-hub.mjs mcp`. The manifest uses MCPB **0.3** and requests Claude Desktop’s bundled Node with AgentHub’s existing Node version requirement. The build invokes the official `@anthropic-ai/mcpb@2.1.2` validator and packer through `npm exec`. The hub's npm dependency is the Model Context Protocol SDK. [MCPB manifest 0.3](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md) · [Official CLI](https://github.com/modelcontextprotocol/mcpb/blob/main/CLI.md) · [Claude Desktop extensions](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)

The 3.5 MB archive passed ZIP and secret scans. Its dependency tree matched the production lockfile, and the payload inspection found zero tests, fixtures, or screenshots. Running its extracted manifest entry point started the connector, daemon, and page and returned both verified apps to an SDK client. Installation through the Claude Desktop UI remains unverified.

The first extracted run exposed a missing runtime schema. The packer now includes the schema and runs a startup check before packaging. `agent-hub connect claude`, `agent-hub connect codex`, and `agent-hub connect desktop` print the exact strings from the Agents view.

## Real Gator release

Reproduce with `AGENT_HUB_E2E=1 node --test test/real/gator-network.test.mjs`. The test uses a disposable hub and a separate disposable user home for all Gator data and locks. It verifies the signed catalog, downloads Gator v0.1.20 from GitHub, checks the pinned SHA-256, runs both OSV and npm publication-date checks, submits the review, and confirms through the token-authenticated page endpoint.

| Step | Time |
| --- | ---: |
| Start daemon, connect SDK client, search signed catalog | 0.38 s |
| Download and verify GitHub archive, stage dependencies | 3.19 s |
| Online scan | 4.77 s |
| Submit review, confirm through page API, start Gator | 31.36 s |
| List 50 Gator tools and call `gator_node_status` | 0.09 s |
| Stop Gator and hub | 6.44 s |
| Total before temporary-folder cleanup | **46.23 s** |

The scan returned **0 failures, 6 warnings, and 19 notes**. The review named `SEC-DYNAMIC-IMPORT` (2), `SEC-NETWORK` (1), `SEC-SCAN-SIZE` (1), `SEC-SHELL` (1), and `SEC-WRITE-OUTSIDE` (1). Both online checks completed. The first attempt stopped at the hub’s data-path check because the test nested its isolated user home inside the hub folder. Making the two folders siblings resolved the failure. Gator completed installation and shutdown without changes to the release.

`npm test` finished with 113 passes and one skip for the optional Chrome Headless Shell test. The network test skips unless `AGENT_HUB_E2E=1` is set.
