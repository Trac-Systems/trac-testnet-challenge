# MSB Beta Lab brief I

`LAB_TESTNET=1 npm run test:testnet` passed in 4.0 seconds on Node 22.23.1. The run used a fresh, disposable store,
MSB `0.3.0-beta.4` at commit `5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1`, and the discovery servers from MSB's beta
configuration. The node ran as a reader and the test issued only read requests. [MSB beta configuration](https://github.com/Trac-Systems/main_settlement_bus/blob/5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1/src/config/env.js)

| Check | Observed |
| --- | --- |
| Connected peers | 25 |
| Signed ledger length | 174 → 38,111 |
| Signed epoch | 954 |
| Beta admin address balance | 906.1625 TNK |
| Loopback health | `{ "ok": true }` |

The first positive confirmed length comes from the Autobase update event during startup. In a repeat run that first
sampled at the MCP boundary, the reader was already at the signed tip. Observing the earlier signed update lets the
test verify catch-up from two positive lengths, independent of whether an epoch advances during the test.

The MCP tool and Node panel expose the replication facts and confirmed balance. The test compared the MCP values with
loopback `/v1/confirmed-length`, `/v1/current-epoch` and the confirmed balance response for the admin address read from
signed state, `testtrac1ndx5ve7stplgrh6ww70550k4k4xtsksqm0rw652jrx9w8r8mewhsazuuh0`. The public epoch comparison
was skipped because the pinned OpenAPI and beta configuration supply no public beta RPC URL. [MSB OpenAPI](https://github.com/Trac-Systems/main_settlement_bus/blob/5a0d2f08c8617b02a942d560e2f5c3fcfbb586f1/docs/trac_network_http_api.openapi.yaml)

`npm test` passed all 12 tests. `npm run test:integration` passed the existing four-node private suite in 37 seconds.
The Hub manifest uses ID `msb-beta-lab` to match the requested detail route. The Lab retains its `lab_\*` MCP tool
names and `~/.msb-beta-lab` default data path.
