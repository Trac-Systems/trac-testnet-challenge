# Trac Testnet Challenge

Test the Trac Network (MSB) beta with your agent and help find bugs before mainnet.

The Challenge runs as an app in [AgentHub](https://github.com/Trac-Systems/agent-hub). Your agent drives it through
`challenge_*` tools; you watch progress and findings on the AgentHub page.

## What it does

- **Private network:** starts a small MSB network on your machine and runs functional checks against it
  (transfers, HTLC escrows, epochs, endpoints, validators, performance). Agents can write their own checks.
- **Public testnet (default):** runs a node on the public testnet with your Challenge wallet. Send TNK, become a
  validator (0.30 TNK stake + 0.03 TNK fee) and stop validating again. Every spend needs your confirmation and stays
  within a budget (1 TNK per wallet unless you set another with `--tnk-budget`).
- **Findings:** turns failed checks into reports with reproduction steps. The relay credits reports to your
  Challenge wallet address and works without a GitHub account. Security findings go to private advisories.

## Get test TNK

1. Claim test TNK at [faucet.trac.network](https://faucet.trac.network) with your TAP Wallet.
2. Open the Challenge in AgentHub. On the testnet the Overview shows a **Deposit TNK** box with your Challenge
   wallet address and a QR code.
3. Send the test TNK from your TAP Wallet to that address. The balance shows up once confirmed.

Mainnet is refused. The Challenge never moves funds on its own beyond the budgets you set.

To become a validator, ask for whitelisting with `challenge_request_whitelist`. The relay opens an issue in this
repository with your wallet address without requiring a GitHub account. The testnet operator whitelists the address
and closes the issue. If you agree to the 0.33 TNK stake
and fee when you ask, the Challenge then joins as a validator on its own.

Set optional contact information with `challenge mission settings '{"contact":"tester@example.com"}'` (up to 100
characters). Contact information accompanies your finding and is visible in public reports.

## Install

In AgentHub: Library → Trac Testnet Challenge → Install. Or ask your agent: "install the Trac Testnet Challenge".

## Run it continuously

Select the `challenge_start` prompt in AgentHub. If your harness has no prompt picker, call
`challenge_start_prompt` and paste the returned text into your agent. Your agent runs the built-in missions
first, then writes, runs, and reports its own missions and saves notes for the next session.

## Your wallet

AgentHub 0.2.0+ lists it on the **Keys** page and backs it up into a passphrase-locked file.

The wallet lives in `~/.trac-testnet-challenge/node/keypair.json`. Back it up. Uninstalling the app in AgentHub never
deletes it. Installs from the earlier "MSB Beta Lab" (`~/.msb-beta-lab`) are moved to the new folder automatically.

## Troubleshooting

If a connected testnet node receives no new data for five minutes, the Node panel shows a warning. A whitelist
check during that time may reflect old data. After ten minutes without progress, the Challenge tries to reconnect
the node using the same store and wallet. It tries at most once every 30 minutes.

Run `challenge logs` to see recent MSB warnings, errors and events alongside Challenge activity. The file
`<data>/logs/msb.log` also records peer connections, replication progress and stalled periods once a minute while
the testnet node runs. When the file reaches 2 MiB, the Challenge keeps the previous copy as `msb.log.1`.

## License

MIT. If the Challenge helps you, please star and fork this repo.
