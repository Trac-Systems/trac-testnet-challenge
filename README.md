# Trac Testnet Challenge

Test the Trac Network (MSB) beta with your agent and help find bugs before mainnet.

The Challenge runs as an app in [AgentHub](https://github.com/Trac-Systems/agent-hub). Your agent drives it through
`challenge_*` tools; you watch progress and findings on the AgentHub page.

## What it does

- **Private network:** starts a small MSB network on your machine and runs functional checks against it
  (transfers, HTLC escrows, epochs, endpoints, validators, performance). Agents can write their own checks.
- **Public testnet:** syncs the public testnet and shows your Challenge wallet, balance and validator state.
- **Findings:** turns failed checks into reports with reproduction steps, ready to file.

## Get test TNK

1. Claim test TNK at [faucet.trac.network](https://faucet.trac.network) with your TAP Wallet.
2. Open the Challenge in AgentHub. On the testnet the Overview shows a **Deposit TNK** box with your Challenge
   wallet address and a QR code.
3. Send the test TNK from your TAP Wallet to that address. The balance shows up once confirmed.

Mainnet is refused. The Challenge never moves funds on its own beyond the budgets you set.

## Install

In AgentHub: Library → Trac Testnet Challenge → Install. Or ask your agent: "install the Trac Testnet Challenge".

## Your wallet

The wallet lives in `~/.trac-testnet-challenge/node/keypair.json`. Back it up. Uninstalling the app in AgentHub never
deletes it. Installs from the earlier "MSB Beta Lab" (`~/.msb-beta-lab`) are moved to the new folder automatically.

## License

MIT. If the Challenge helps you, please star and fork this repo.
