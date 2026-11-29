# Lab Performance

The measurements use MSB 0.3.0-beta.4, Node 22.23.1 and an Apple M5 Max. Each check creates and discards a four-node loopback ledger with private funds.

## Run the checks

```sh
mkdir -p .tmp
data=$(mktemp -d "$PWD/.tmp/performance.XXXXXX")
export AGENT_HUB_HOME="$data"
node bin/lab.mjs start --data "$data"
node bin/lab.mjs performance run --data "$data"
```

Run `node bin/lab.mjs performance results --data "$data"` until `active` is null, then stop the daemon with `node bin/lab.mjs stop --data "$data"`. Add `--long` to `performance run` for the full profile. The CLI returns the run ID, which can be passed to `performance results` to select one run. The MCP tools are `lab_performance_run` and `lab_performance_results`. The run tool accepts `long`, `p95Ms` and `errorPercent`. The Performance cell shows passed/total and both capacity points from the latest ramp. Functional Autopilot's All focus retains its original scope.

## Budgets and pass rules

| Check | Short wall / CPU | Full wall / CPU | Pass rule |
|---|---:|---:|---|
| Load steps | 90 s / 120 s | 340 s / 420 s | Measure all eight steps and meet both limits at 5 transfers/s and 1 HTLC pair/s. |
| Validator catch-up | 36 s / 30 s | 90 s / 75 s | Sustain 3 transfers/s while the validator is disconnected. Within 15 s of reconnecting, match the signed checkpoint and every confirmed transfer from the interval. |
| Indexer changes | 55 s / 50 s | 55 s / 50 s | Verify signed epoch progress with the indexer added and after its removal. Confirm transfers in each phase at an offered 3/s, with at most 6 s between confirmations. |
| Input validation | 65 s / 45 s | 85 s / 60 s | Match every documented refusal code and verify signed state. Sustain 3 valid transfers/s with at most 6 s between confirmations. |
| Sustained load | 45 s / 45 s | 640 s / 600 s | Sustain 3 transfers/s and keep each node's fitted resource growth within its limits. |

All steady-load checks require p95 at or below 3,000 ms and at most 5% errors by default. CPU is cumulative user and system time and can exceed wall time on multiple cores. The sustained check measures CPU, RSS and V8 heap used in individual node processes. Listener counts cover the node, state, replication and connection emitters and active sockets. Connection counts include swarm sockets, with separate validator and indexer counts in the tool output.

The short profile offers each ramp step for 5 s, isolates the validator for 6 s and samples a 15 s sustained run every 3 s. The full profile uses 30 s steps, 60 s of isolation and 10 minutes of sustained load with samples every 30 s, including both endpoints. Full-run slope limits are 30 MiB/min RSS, 12 MiB/min heap, 4 listeners/min and 1 connection/min. The short profile allows 200 MiB/min RSS, 120 MiB/min heap, 80 listeners/min and 20 connections/min to account for startup and GC over a shorter window.

Transfers use different sender and receiver accounts and one V1 request per submission. Timing starts at the scheduled slot and ends when the transaction is observed in both the admin's and the requester's signed ledgers. An HTLC pair completes when the claim is signed after its lock. Tables report signed confirmations during the offer window per second. The tool also reports totals and throughput with the drain period included. Error counts include missed generator slots, request errors and confirmation timeouts. The first offered rate over either limit is the capacity point for that run.

## Short run

The default run completed in 136.1 s with **4/5** checks passing. Transfer capacity crossed at **20 tx/s** after the load generator missed 18 scheduled slots. All 200 submissions at 40 tx/s confirmed, and the 80 tx/s step also crossed the error limit. HTLC stayed within limits through **4 pairs/s**.

| Workload | Offered/s | Confirmed/s | p50 ms | p95 ms | Errors |
|---|---:|---:|---:|---:|---:|
| Transfer | 5 | 5.00 | 103 | 105 | 0% |
| Transfer | 10 | 9.80 | 102 | 466 | 0% |
| Transfer | 20 | 16.00 | 103 | 1,251 | 18.00% |
| Transfer | 40 | 39.20 | 103 | 107 | 0% |
| Transfer | 80 | 30.20 | 116 | 766 | 74.75% |
| HTLC pair | 1 | 1.00 | 206 | 208 | 0% |
| HTLC pair | 2 | 2.00 | 205 | 207 | 0% |
| HTLC pair | 4 | 4.00 | 205 | 427 | 0% |

| Check | State | Wall s | CPU s | Signed transfers | p95 ms | Errors |
|---|---|---:|---:|---:|---:|---:|
| Load steps | Pass | 48.59 | 17.51 | See ramp | See ramp | See ramp |
| Validator catch-up | Pass | 7.91 | 1.03 | 18 / 18 | 105 | 0% |
| Indexer changes | Fail | 34.68 | 7.21 | 97 / 99 | 4,462 | 2.02% |
| Input validation | Pass | 27.41 | 4.30 | 72 / 72 | 288 | 0% |
| Sustained load | Pass | 17.46 | 6.30 | 45 / 45 | 108 | 0% |

The validator spent 6.002 s disconnected, reached the matching signed checkpoint in 111 ms, and agreed on all 18 transactions. Indexers went from one to two and back to one. Epochs progressed from 0 to 1 to 2, with 5, 26 and 66 confirmations in the three phases. The longest gap was 4,921 ms. The five refusal requests matched code 12 for an invalid HTLC application fee, 17 for an expired indexer validity value, 18 for an already-signed hash and 16 for a bad transaction signature. All four signed views agreed on each refusal.

| Node | RSS MiB/min | Heap MiB/min | Listeners/min | Connections/min |
|---|---:|---:|---:|---:|
| Admin | -18.55 | -1.59 | 5.71 | 0 |
| Peer 1 | -40.75 | 0.69 | 2.86 | 0 |
| Peer 2 | -48.77 | 18.68 | 2.86 | 0 |
| Peer 3 | -53.49 | 19.09 | 0 | 0 |

## Full run

The full run completed in 16 min 33.7 s with **4/5** checks passing. With 30-second steps, the transfer ramp crossed the error limit at **80 tx/s**. The stage reached the 128-request in-flight cap for 1,109 offered slots while other requests awaited replies or signed confirmation. Eight replies returned V1 rate-limit code 3. HTLC stayed within limits through **4 pairs/s**.

| Workload | Offered/s | Confirmed/s | p50 ms | p95 ms | Errors |
|---|---:|---:|---:|---:|---:|
| Transfer | 5 | 5.00 | 104 | 556 | 0% |
| Transfer | 10 | 9.90 | 102 | 409 | 0.67% |
| Transfer | 20 | 19.77 | 103 | 393 | 0.83% |
| Transfer | 40 | 39.00 | 103 | 482 | 3.17% |
| Transfer | 80 | 25.83 | 105 | 124 | 69.42% |
| HTLC pair | 1 | 0.97 | 207 | 519 | 3.33% |
| HTLC pair | 2 | 2.00 | 206 | 626 | 0% |
| HTLC pair | 4 | 3.83 | 206 | 418 | 4.17% |

| Check | State | Wall s | CPU s | Signed transfers | p95 ms | Errors |
|---|---|---:|---:|---:|---:|---:|
| Load steps | Pass | 250.17 | 96.59 | See ramp | See ramp | See ramp |
| Validator catch-up | Pass | 62.22 | 8.98 | 180 / 180 | 255 | 0% |
| Indexer changes | Fail | 34.67 | 5.99 | 99 / 99 | 4,048 | 0% |
| Input validation | Pass | 44.14 | 8.74 | 117 / 120 | 677 | 2.50% |
| Sustained load | Pass | 602.52 | 157.47 | 1,800 / 1,800 | 232 | 0% |

The validator spent 60.001 s disconnected, matched the signed checkpoint in 398 ms and agreed on all 180 transfers. Indexer counts moved from one to two and back to one, signed epochs advanced from 0 to 1 to 2, and the confirmation counts by phase were 5, 23 and 71. The longest gap was 4,945 ms. Each refusal code matched twice, with the signed result unchanged on all four nodes.

Each of the four nodes produced 21 samples. All resource slopes stayed within the configured limits, and each node held three swarm connections for the full run.

| Node | RSS start → end MiB | RSS MiB/min | Heap start → end MiB | Heap MiB/min | Listeners start → end | Listeners/min | Connections/min |
|---|---:|---:|---:|---:|---:|---:|---:|
| Admin | 155.97 → 242.78 | 8.29 | 42.97 → 76.27 | 2.75 | 69 → 71 | 0.05 | 0 |
| Peer 1 | 155.70 → 254.08 | 9.58 | 39.61 → 74.47 | 3.15 | 72 → 74 | 0.05 | 0 |
| Peer 2 | 156.11 → 236.59 | 7.18 | 40.21 → 65.54 | 2.36 | 74 → 75 | 0.03 | 0 |
| Peer 3 | 156.63 → 236.38 | 7.15 | 40.13 → 63.96 | 2.39 | 77 → 77 | 0 | 0 |

## Reproduced finding

**Confirmation p95 can exceed 3 seconds during indexer membership changes.** The short and full profiles measured 4,462 ms and 4,048 ms, respectively. Epochs advanced and every submitted transfer confirmed in both runs. An earlier short run measured 2,604 ms, so the breach varies between runs.

1. Start the Lab in a fresh private data folder using the commands above.
2. Run `node bin/lab.mjs mission run performance-indexers --data "$data"`. This offers 3 transfers/s as an ordinary validator joins and leaves the indexer set.
3. Poll `performance results` until the check finishes. Compare `evidence.stats.p95Ms` with `evidence.limits.p95Ms` and check the signed epochs and confirmation counts in `evidence`.

## Verification

Both profiles ran through the CLI in separate temporary data folders. The full run's output matched between the loopback control API and the stdio MCP tool. The checks panel data returned four of five passing and the full capacity point, and the daemon cleaned up all five temporary ledgers.

`npm test` passed all 18 unit tests. `npm run test:performance` passed the integration assertions for measurements, MCP output, panel data and teardown. That run also recorded an indexer latency breach. `npm run test:integration` passed with 16 of 17 functional missions green and the expected beta.4 publication finding from Lab round 2.
