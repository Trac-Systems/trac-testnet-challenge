# Challenge submission relay

Server-side only; not part of the Challenge app (excluded from release archives). It files wallet-signed whitelist requests
and findings from the Challenge app as GitHub issues (security findings as draft advisories) and keeps the finding ledger.

Public URL (kept for released Challenge apps): `https://openmayhem.ai/agenthub/v1/challenge/{whitelist,finding,winners}`.

- `POST /challenge/whitelist`: wallet-signed request, returns `{ url }` of the address's whitelist issue.
- `POST /challenge/finding`: wallet-signed report, returns `{ url, first }`. The first wallet to report a finding is credited.
- `GET /challenge/winners`: the finding ledger `{ findings: [{ key, first, later }] }`; needs the bearer token from
  `CHALLENGE_ADMIN_TOKEN_FILE`.

Run: `PORT=47391 DB=/var/lib/trac-challenge-relay/relay.db node relay/server.mjs` (Node 22.13+, loopback only, behind Caddy
which sets `X-Forwarded-For`). GitHub access: `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_KEY_FILE` (preferred)
or `GITHUB_TOKEN_FILE`. No IP addresses are stored; per-source limits use a salted hash kept in memory for a day.
