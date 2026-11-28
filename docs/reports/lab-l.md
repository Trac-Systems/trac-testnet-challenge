# Lab round 2 (branch lab-l) — 2026-11-28

Built by the Sol helper (L1, run twice; both runs were stopped by OpenAI's content filter after progress) and finished
by the primary.

## Feature checks on the private network (beta.4)

- HTLC: multisig lock authorization, app fees, signed metadata, refund and claim deadlines, second claim/refund refused.
- Consensus and replication: epochs, consensus settings, replicated state compared across nodes.
- Transfers and fees with TNK conservation; all OpenAPI routes.
- Subnets: deploy + subnet transactions through the local trac-peer beta branch (beta/msb-0.3), green.
- Panel data: validator action per state with exact funding, current check failures, passed/total per area.

## The Lab catches a real MSB bug

- `npm run test:integration` (MSB v0.3.0-beta.4): the ordinary-validator publication check fails with
  "Proof of publication verification failed" and is recorded as ONE reproducible finding
  (fingerprint 2127fe15a934b688e2597553ccbc50a856c4da3a0eb497499129b9b869e38a36). Pass.
- `npm run test:fixed` (MSB fix branch for PR Trac-Systems/main_settlement_bus#859, cd3ea2f7): all checks pass, zero
  findings. Pass.
- Unit: 13/13.

## Not done in this round

- Performance and long-run checks (load steps, split-and-rejoin, resource growth) — brief L2-later.md, to be reworded
  for the GPT filter or done by the primary.
- The default MSB pin stays at the beta.4 release; trac-peer beta is a local dependency until its branch is published.
