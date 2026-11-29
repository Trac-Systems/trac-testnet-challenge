# AgentHub brief E

The daemon serves the checked-in page and its API over IPv4 loopback. The CLI starts the daemon and opens the owner page using the selected port. The session token rotates on each daemon start and is stored with private permissions. The API checks Host, session token, and write-request Origin. The shared path API gained a `page` entry for `page.json`.

The page reads live app, source, install, update, connector, activity, inbox, and approval state. Pending inbox requests are stored on disk and removed when an agent reads `hub_inbox`. A page click or MCP reply can settle a money request. A page install confirmation is bound to the staged tree, scan and review. The install service still performs its release checks. A publisher key change also requires explicit confirmation through `hub_confirm_update`.

The dashboard API obtains DEX links from status and Gator links through the owner ticket command. Its framing probe sends a credential-free HEAD request. The existing page uses a short-lived navigation link that obtains a fresh owner ticket each time the dashboard opens. The iframe shows an open-in-browser fallback if the app denies framing. The supervisor passes the selected hub origin into new app processes.

## Verification

| Repository | Verification | Result |
| --- | --- | --- |
| AgentHub | `node --test test/*.test.mjs` with the headless browser enabled | 92 passed |
| Gator | `npm test` on local `hub-ready` | 1,019 passed, 1 skipped |
| DEX | `npm test` with Node 24.22.1 and both dependency trees on local `hub-ready` | 1,595 passed, 2 skipped |

The browser ran against the real daemon and a disposable fixture app with signed fixture releases. It covered token removal, startup and guarded stop, real panels and logs, dashboard framing and standalone opening, the inbox, money approval, a reviewed install with warnings, a signed update, activity filtering, theme selection, and the locked screen. Tests used temporary hub and app data and Chrome Headless Shell.

To rerun the browser fixture, set the paths to the locally installed Playwright driver and Chrome Headless Shell.

```sh
PW_CORE=/path/to/playwright-core PW_CHROME=/path/to/chrome-headless-shell node --test test/page-browser.test.mjs
```

## Handoff

- Gator framing is in local `hub-ready` commit `d0779e8`. DEX framing is in local `hub-ready` commit `f804864a`. Both app checkouts are back on `main`.
- Production registry entries depend on configuring the signed registry URL and verification key in the source service. The signed fixture registry exercises that integration.
- The install sheet shows fetch progress immediately for catalog IDs and updates. Explicit source URLs and paths first appear after the installer resolves the release metadata and assigns its staging ID.
