# REPORT: AgentHub page, round 2 (branch `hub-page`)

Status: **done for review** (28 Nov 2026, about 15 min of work). I kept the round 1 look and changed only what the brief asked for.
There are 28 views in dark and light in `page/dev/shots/` (56 PNGs, all re-shot). `page/dev/flow-test.mjs` passes
(`all flows ok`) and now includes the Lab flows.

## 1. MSB Beta Lab: one real node, used for everything

### The split, and why

I used tabs: **Overview · Node · Missions · Findings · Logs · Settings**. The app declares the first four; the hub adds Logs and Settings.

- **Overview is the glance and nothing else.** It has one strip ("2 findings ready to file → Review", which opens
  Findings), then one row of three compact cards (**Node**, **Wallet**, **Validator**), one **Test areas** strip
  with six cells, and one **Autopilot** row (time budget + focus/load + Send to agent). It has five blocks and fits
  in 900 px with no scrolling. Each block answers one question: is my node OK, do I have TNK, am I a validator, what passed or
  failed today, what is autopilot doing.
- **Details are one click away and are not repeated.** Node details (uptime, HTTP/RPC endpoints with copy, folder, confirm-time chart, node events) are on **Node**. The
  mission queue, the private network and its load chart are on **Missions**. The full finding UI from round 1 is on **Findings**
  (expand → plain text, repro command, Report privately / Add to #412 / Keep as draft), plus a "Filed" list.
  Overview only *points* at findings, so the finding cards don't appear twice.
- A failing test-area cell links to Findings. The other cells link to Missions.
- **Validating is one card, not the page.** That matches "one part, not the core".

### The cards

| Card | Shows | Action |
|---|---|---|
| Node | ● Synced · Beta testnet · 31 peers · MSB `0.3.0-beta.4` · epoch `18,204` | Details → Node tab |
| Wallet | **4.67 TNK** (test TNK · beta testnet) · address shortened, copy button copies the full address | "Get test TNK" → https://faucet.trac.network/. Below 1 TNK the amount turns amber ("Low. Tests that send TNK wait.") and the link becomes an amber button. It stays amber, not gradient, so the state's main action is the only gradient button |
| Validator | state, how long, stake/fee or the plain reason, a 4-step stepper | one action per state (below) |
| Test areas | Transactions 12/12 · HTLC 10/11 "Refund accepted early" · Epochs 6/6 · Endpoints 14/14 · Subnets "Needs the trac-peer beta" · Private network "Load test · 412 tx/s"; last run per cell; header "46/47 passed today" | cell → Missions/Findings |

Validator states (all in `02g-lab-validator-states-*.png`):

| State | Main action |
|---|---|
| Not whitelisted | **Request whitelisting** |
| Whitelist requested (pulsing step) | Check again |
| Whitelisted | **Become a validator · 0.33 TNK** → inline amber confirm "Stakes 0.30 TNK and pays a 0.03 TNK fee from your test wallet." → **Confirm · 0.33 TNK**. Disabled with "Needs 0.33 TNK. Get test TNK first." if the wallet is short |
| Joining… | none, waits for the next epoch |
| Validator · for 2 h | facts: Stake 0.30 TNK, Fee paid 0.03 TNK; quiet "Stop validating" with a confirm |
| Downgraded (amber, off-path) | plain reason ("offline for 12 of the last 50 epochs. Stake returned.") → Become a validator again |
| Banned (red, off-path) | plain reason ("signed two different blocks in epoch 18,190. The 0.30 TNK stake is kept.") → Save as a finding |

The fixtures are consistent: the 5 TNK faucet claim − 0.30 stake − 0.03 fee leaves **4.67 TNK**. The node has been a validator for 2 h, with
31 peers at epoch 18,204. Node events and Activity tell the same story (faucet 5 h ago → synced → whitelisted → staked 2 h ago).

### Generic, not Lab-specific (API.md)

The page has no Lab code. Everything above comes from declared data:

- **Tabs**: `tabs: [{ id, label, count?, tone? }]` on the app (also allowed in `/api/state` so the tabs don't appear late).
  Panels carry `tab` (default overview) and optional `wide`.
- **New panel types**:
  - `kv`: a lead value plus labelled values with copy, `short` for long ids, one external `link`, and `more` → tab.
  - `status`: a state machine with steps, tone, `off` for off-path states, `text` reason or `facts`, and **one** `Action`.
  - `checks`: areas with pass/fail/running/blocked/idle, `passed/total`, last run, a one-line text, and a link to a tab.
- **Form**: `layout: 'row'` and `meter` (the autopilot budget).
- **Action**: `money: { value, unit, text }` (inline amber confirm), `confirm: "…"`, `disabled: "reason"`.
  `POST /api/app/:id/call` now accepts a money tool **only** if the panel declared it and the request carries the
  confirmed amount. Otherwise it returns 409. Money that an agent starts still goes through approvals.
- **Home**: `keyNumber.of` and `keyNumber.segments` (below).
- The layout rules are in API.md: tiles → card row (up to 3, a single card spreads across the row) → full-width → two columns.
  The Lab's panel-per-tab table and the state/action table are in API.md as the worked example.

Mock: the Lab lives in `page/dev/lab.mjs` (state, panels, state machine). `POST /api/dev/lab` sets a state for
shots and tests. In the mock, Trac whitelists after about 2 steps, and joining becomes validator after one epoch-step.

## 2. Install sheet warning count

The scan line, the review line and the checkbox now use one count (warn only; info notes are not warnings, and failures are
counted separately as "1 failure"). The review step says "**1 warning.**" in amber before its summary. The checkbox says
where the warnings are: *"I read the 3 warnings (2 from the scan, 1 from the review) and want to install anyway."*
(`11-install-review-*`).

## 3. Home card for the Lab

The key number is **checks passed today, "46 /47 passed today"**, with the caption "Autopilot · Validator". The sparkline
is replaced by **six bars, one per test area** (green passed, red failing, blue running, grey waiting) and one line that names
only failures ("HTLC failing"). Why: a tester's job is testing. Pass/fail tells them whether to look, and the red bar
says where. Throughput belongs to the private network, not to the tester. The validator state is one word in the caption.

## 4. Shots and flows

All views were re-shot in dark and light (`page/dev/shots/`, replaced). Changed or new:

| Shot | View |
|---|---|
| 01 | Home with the new Lab card |
| 02 | Lab Overview (validator) |
| 02b | Lab Node tab (chart hover) |
| 02c | Lab Missions tab |
| 02d | Lab Findings tab (finding expanded, round 1 UI) |
| 02e | Lab Overview for a new tester: not whitelisted, 0.00 TNK, amber faucet button |
| 02f | Lab whitelisted with the money confirm open |
| 02g | All 9 validator states as cards (montage) |
| 06 | Lab logs (beta node + private network lines) |
| 11 | Install review with the consistent warning count |
| 20, 21 | 768 px Home and Lab (cards stack 2 + 1, test areas 3 × 2) |

The other shots are unchanged in design and were re-shot.

New flow-test steps (with the mock):

- Home "Review" opens the Lab's Findings tab.
- **Lab: Not whitelisted → Request whitelisting → Whitelist requested → Whitelisted → Become a validator → money
  confirm (checks the text names 0.30 and 0.03 TNK) → Confirm · 0.33 TNK → Validator.** The wallet shows 4.67, the Node
  tab has "Became a validator", and Activity has the amber money entry.
- A money call without the confirmed amount gets 409.

The round 1 flows pass as before. Result: `all flows ok`, no page errors.

## Fixes found on the way

- The app detail reload was throttled to every 2.5 s and **dropped** changes inside that window. It could
  miss the last state, so a state could show stale until the next event. Now it loads once at the end of the window and also loads right after a
  panel action.
- In `--fast` mode (shots and tests) the mock no longer adds a passed check every 21 s, so all shots show the same numbers.
  Normal mode still ticks.

## Notes for the primary

- The repo's unit suite on this worktree: 59 of 63 pass. The 4 failing files (`daemon`, `hub-tools`, `hub`, `runtime`)
  fail on `ERR_MODULE_NOT_FOUND` because this worktree has no `node_modules` (the MCP SDK). I did not touch `src/` or `test/`
  and did not install anything.
- The address in the fixtures is invented (`trac1q8v6…x4mz`) and is not a real wallet. The faucet URL is the one from the brief.
- "Stop validating" and "Check again" are tool names I made up for the mock (`lab_unstake`, `lab_check_whitelist`). The real
  Lab manifest should name its own. The page only needs them declared on the `status` action.
- Subnets show "Needs the trac-peer beta" as a `blocked` cell. When trac-peer ships, the app flips the cell to
  `idle`/`pass`; the page needs no change.
