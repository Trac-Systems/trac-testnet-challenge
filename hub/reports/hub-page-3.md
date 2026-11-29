# REPORT: AgentHub page, round 3 (branch `hub-page`)

Status: **done for review** (28 Nov 2026). This round is visual only. It fixes what the real Lab exposed in
`docs/reports/lab-in-hub.png` and keeps the approved look: the same card, the coloured top bar per area, the same
colours and type. The new shot to look at first is `page/dev/shots/02h-lab-test-areas-widths-{dark,light}.png`, which
shows the Lab's seven areas at 1440, 1280, 1024 and 768 px.

## 1. Test areas: balanced rows for any number of areas

**Before:** a fixed `repeat(6, …)` grid, with a 3-column override below 1240 px. With the real Lab's 7 areas, Performance
wrapped alone under Transactions.

**Now:** the column count comes from the number of areas. With at most `max` columns, the page uses the fewest rows and
spreads the cells evenly over them (`ceil(n / ceil(n / max))`). It works out this count for three tiers (at most 7, 4
and 2 columns), and CSS container queries on the card pick the tier that fits the card's own width. There is no JS
resize code and no media query tied to the sidebar.

| Width | Card | 7 areas | 6 | 5 | 8 |
|---|---|---|---|---|---|
| 1440 | 1130 px | 7 in one row | 6 | 5 | 4 + 4 |
| 1280 | 970 px | 7 in one row | 6 | 5 | 4 + 4 |
| 1024 | 714 px | 4 + 3 | 3 + 3 | 3 + 2 | 4 + 4 |
| 768 | 662 px | 4 + 3 | 3 + 3 | 3 + 2 | 4 + 4 |

- **No horizontal scroll at any of the four widths.** The flow test now checks this and the column count at each width.
- **Dividers:** each cell draws its own left line and a bottom line, and a clip hides the lines on the outer edges. So
  any column count gets clean dividers. A short last row (the "3" of 4 + 3) sits under a full-width line, and the empty
  slot stays open instead of looking like a broken grid.
- **The cell is more compact, so 7 fit at 1280.** The label has its own line, and below it sit the state icon, the
  `passed/total` count and the last run. At 1440 a cell is about 161 px wide; at 1280 it is about 138 px. In a cell
  narrower than 125 px of content, the run time moves to its own line instead of being cut off. The flow test also
  asserts that no label or time is cut off.

## 2. A failure reads as a link; idle cells

- **Failure reason:** it is now body-colour text (`--ink`, so it has full contrast in both themes) with a red underline
  and a red arrow. On hover the underline turns fully red and the arrow moves 2 px. The `10/11` count is red and
  semibold. The cell stays one link (to whatever `tab` the cell names). Only the reason is styled as the link, so the
  red is only on the failing part.
- **Run affordance: none, on purpose.** The real Lab's `checks` items (`msb-beta-lab/src/panels.mjs`) carry
  `{ id, label, state, tab, passed, total, lastRun?, text?, capacity? }` and **no action**, and API.md defines no action
  on `checks` items. So per the brief I did not invent one. Idle cells now say **"Not run yet"** (before, they said
  nothing) and still link to Missions, where the agent runs them.
  - If you want a Run button later, it would need three things:
    - an `action?: Action` per `checks` item in API.md;
    - the hub's action path (`panelViews(..., { actionsOnly })` in `src/page/views.mjs` only takes `status` and
      `list` panels) to accept it;
    - the Lab to declare, e.g., `{ label: 'Run', tool: 'lab_performance_run' }`.

  The cell already has room for a small button.
- Blocked cells say "Waiting" next to their icon and keep their reason in faint text.

## 3. The header count (the one API.md change)

The real Lab's header read **"15/22 passed today"** with only one failure. That is because the sum included Subnets
(blocked, 0/1) and Performance (idle, 0/5), which have missions but no results. The header now counts only cells that
ran (`pass`, `fail`, `running`), so the real Lab would read **15/16**.

I changed **one sentence in `page/API.md`** (`checks`: "The header sums `passed/total` over cells that ran …", marked
round 3), because the documented rule changed. Nothing else in API.md changed. The worked Lab example there still lists
six areas, as an illustration; it is not part of the contract.

## 4. Fixture and shots

- **Mock Lab, 7 areas** (`page/dev/lab.mjs`), matching the real Lab: Transactions, HTLC (**failing**, "Refund accepted
  one epoch early", links to Findings), Epochs, Endpoints, Subnets (blocked), Private network (running) and
  **Performance (idle, 0/5)**. The mock's Home `keyNumber` uses the same "only areas that ran" rule, so Home still reads
  46/47 and now shows 7 bars.
- **Re-shot** (dark + light): `01-home`, `02-lab-overview`, `02e-lab-not-whitelisted`, `02f-lab-whitelisted-confirm`,
  `15-palette` (the Lab overview is behind it), `20-narrow-home`, `21-narrow-app`.
- **New:** `02h-lab-test-areas-widths` (the shot `page/dev/shoot.mjs` now makes, as a montage).
- The other shots have no design change, so I kept them as they were.

## Checks

- `page/dev/flow-test.mjs`: `all flows ok`. New step: 7 areas give 7/7/4/4 columns at 1440/1280/1024/768, with no
  horizontal scroll and nothing cut off. The header reads 46/47. Clicking the failure's reason opens Findings.
- `test/page.test.mjs`: 10/10 pass. To run it, I symlinked the main checkout's `node_modules` for the run and removed
  the link afterwards. I did not install anything.
- Full suite (`node --test test/*.test.mjs`, the `npm test` pattern, run the same way): 118 tests, 117 pass,
  0 fail, 0 cancelled, 1 skipped. I did not touch `src/` or `test/`. A first attempt with a bare `node --test` also
  collected files outside `test/` and hit the 10-minute background limit, so it was stopped and re-run with the package
  pattern.
- `gitleaks protect --staged` was clean before every commit. I used chrome-headless-shell only and spawned no sub-agents.

## Commits

- `ebd4b10` Balance the test-area rows for any count and make a failure read as a link
- `49f3278` Mock Lab: seven test areas, like the real Lab (Performance not run yet)
- `86079a8` Test areas: wrap the run time instead of cutting it; no separator dot
- `6e4aa94` Re-shoot the Lab views with seven test areas; add the test-areas-at-four-widths shot
