# REPORT — AgentHub page (branch `hub-page`)

Status: **done for review round 1** (28 Nov 2026, about 30 min of work). All views built, flows tested, 22 views × dark/light
in `page/dev/shots/` (44 PNGs, 1440×900; 20/21 are 768 px wide).

| Shot | View |
|---|---|
| 01 | Home: money approval, findings, security update strips; app cards with key number + sparkline; Recent |
| 02–04 | App Overview: Lab (finding expanded, chart hover), DEX (money approval on top), Gator (table with trust bars) |
| 05–08 | App tabs: Dashboard (iframe), Logs, Settings (money approvals, secrets, remove), stopped app |
| 09, 09b | Library (Verified/Community), Add source dialog |
| 10–11 | Install sheet: start (prompt + Send to agent) and at "Your OK" for a community app (scan + review findings, `file:line` open, accept-warnings box, button disabled until accepted) |
| 12 | Update sheet (security first, hold/skip, steps) |
| 13 | Activity with filter chips |
| 14 | Agents (connected, connect command per agent) |
| 15–16 | ⌘K palette: free text → "Ask agent" (with app context), and fuzzy go-to/actions |
| 17 | Settings (theme, sources) |
| 18–19 | Fresh install: Home empty state, Library |
| 20–21 | 768 px: icon rail, 2-up tiles |

`page/dev/flow-test.mjs` clicks through: token stripped from URL · approve money from Home · DEX stop blocked by its
guard · start RESET · tabs by arrow keys · full install via inbox (scan → review → accept warnings → OK → running →
open) · full update · palette go-to and ask-agent (agent picks it up) · activity filter · theme switch · locked screen
without token. Result: `all flows ok`, no page errors.

## Run it

```sh
node page/dev/mock-server.mjs            # prints http://127.0.0.1:4317/#t=<token>; open that
node page/dev/mock-server.mjs --fresh    # first-run hub: no agents, no apps
```

Screenshots and the click-through test (chrome-headless-shell via playwright-core, nothing else launched):

```sh
PW_CORE=<…>/node_modules/playwright-core PW_CHROME=<…>/chrome-headless-shell node page/dev/shoot.mjs   # 21 views × dark/light
PW_CORE=… PW_CHROME=… node page/dev/flow-test.mjs                                                       # "all flows ok"
```

## What is where

| Path | What |
|---|---|
| `page/index.html` | shell, strict CSP, no inline script |
| `page/app.js` | boot (token → sessionStorage, stripped from URL), SSE store, router, overlays, ⌘K/Esc |
| `page/styles.css` | all styling; dark-first tokens from the explorer, light theme (OS or setting) |
| `page/lib/` | `api.js` (token, fetch, SSE w/ backoff), `store.js`, `router.js` (hash routes, `?install=`/`?update=` sheets), `actions.js`, `format.js` |
| `page/components/` | `ui.js` (icons, glyph, trust badge, tooltip, toggle, segmented, copy field), `charts.js`, `sidebar.js`, `home.js`, `app.js`, `panels.js`, `library.js`, `sheets.js`, `activity.js`, `agents.js` (+ Settings view), `palette.js` |
| `page/vendor/` | Preact 11.2.0 + hooks + htm 3.1.1, ESM, MIT licences included |
| `page/assets/` | Trac T logo, Exo (latin + latin-ext, variable) and JetBrains Mono (latin, variable) woff2 + OFL texts |
| `page/API.md` | the API contract (with every addition marked) |
| `page/dev/` | `mock-server.mjs` + `fixtures.mjs` (node built-ins only), `shoot.mjs`, `flow-test.mjs`, `shots/` |

## Why Preact + htm

17 KB of vendored ESM, no build step. The page has live state (SSE every few seconds), sheets that change step by step,
a palette with keyboard selection and forms. Hand-rolled DOM patching for that would be more code and would lose focus
and scroll position on re-render; Preact keeps both and lets each view be a small function. htm gives JSX-like templates
without a compiler. No other dependency.

## Design decisions

- **Gradient used three times only**: the T mark, the primary button, the active-nav/tab indicator (+ the progress bar
  fill and the chart line, which are "key highlights"). Everything else is the explorer's flat dark cards.
- **One main action per view/sheet.** Install/update sheets keep the steps in the body and the single action
  (Send to agent → Install X → Open X) in a sticky footer; the warnings checkbox sits right above it.
- **Explainers live in `i` tooltips**, not in body copy. Findings show plain words; `file:line` and evidence on "Where".
  Info-level notes fold away behind "Show 1 note".
- **No repetition**: Home card captions drop phases that repeat the number; the Lab's throughput is a tile *or* a chart,
  not both a sparkline and a chart; p95 is its own tile (no dual-axis chart).
- **Money is amber everywhere** (strips, approvals, activity text, counts). Approvals sit at the top of Home and of the
  app Overview; Approve/Decline right there.
- **Sidebar** shows each app with its glyph and a presence dot; badges only for "needs you" (pink count),
  money (amber count), update (pill, red if security). At ≤900 px it collapses to a 64 px icon rail.
- **Activity** markers are icons (bug, coin, sparkle, …) so kinds are not told apart by colour alone.
- **Glyphs** are two letters on a hue from a fixed list (stable per id), so apps are recognisable at a glance.
- **First run**: two cards, "Connect your agent" (primary) → "Install an app"; once an agent is connected the
  primary moves to the second card.
- **Locked screen** when the page is opened without a token ("Open AgentHub from your terminal").

## Accessibility

Focus rings everywhere (`:focus-visible`), sheets/palette/dialog are modal with focus trap and focus return,
tabs are a `tablist` with ←/→, palette is a combobox with `aria-activedescendant`, charts are focusable with ←/→ value
read-out (`aria-live`), toasts in a live region, `prefers-reduced-motion` disables motion, `forced-colors` keeps
button borders. Text/background pairs checked for AA in both themes (faint text 5:1, accent text 5.7:1 dark / 6.2:1
light; primary button uses dark text on the gradient, 4.8:1 at the darkest end).

## API additions (all marked in `page/API.md`)

`trend`, `installs[]` in state; `settings`, `secrets` (labels + set flag), `permissions`, structured `logsTail`,
`approvals` in app detail; `POST /app/:id/settings`; `POST /app/:id/call` (panel buttons → app tool,
money tools refused); stop-guard `blocked/guard/canForce`; `step`, `fetch`, plain-words `title` on findings in installs;
structured update `notes` + `compat`; `GET/DELETE /api/inbox`; `DELETE /api/sources/:id`; `GET /api/connect`;
structured approval `amount` + `at`; `?token=` for `/api/events` only; `app` activity kind and filter.

## Open points / for the primary

- Claude Desktop connect command is a placeholder (`agent-hub connect claude-desktop`); the real one comes from the hub via `/api/connect`.
- The Dashboard tab appears once `/api/app/:id` answers (it needs `dashboardUrl`); adding a `dashboard: true` flag to
  `/api/state` would avoid the tab appearing a moment late.
- Gator's update fixture is a security update (to show "security first"); say if you want it plain.
