# Brief P handoff

The Performance area is implemented on `lab-p`. The CLI, MCP tools and checks panel carry the same measured results. The short profile took 136.1 seconds and the full profile took 16 minutes 33.7 seconds. Both passed four of five checks.

The full transfer ramp crossed its error limit at 80 tx/s and HTLC stayed within limits through 4 pairs/s. After a 60-second disconnect, the validator matched the signed ledger in 398 ms. All 1,800 sustained transfers confirmed and all four nodes stayed within the resource slope limits.

Indexer changes exceeded the 3-second p95 limit in both profiles while signed epochs advanced. The measurements and reproduction commands are in [docs/reports/lab-p.md](docs/reports/lab-p.md). The common brief's manifest, path and execution helper files are absent from this worktree.

All 18 unit tests, the private feature integration test and the short Performance integration test passed. The full CLI run was verified through MCP and the checks panel data.
