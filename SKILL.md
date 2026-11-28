---
name: msb-beta-lab
description: Run functional checks against a private MSB network and inspect the public beta as a reader.
---

- Start the lab with `lab start`. Use `lab status --json` for state and `lab stop` to shut down.
- Use `lab wallet create` or `lab wallet import` to set up the wallet. Pass the import file as the next argument. Set `LAB_WALLET_PASSWORD` for password-protected storage. Keep wallet credentials out of tool arguments and results.
- Use `lab_network_up` to start a private network and `lab_missions_list` to pick a mission. All transfers, HTLCs and validator changes belong on that private network. Start it only when ready to allocate private test funds.
- `lab start --network testnet` opens a reader session for at most ten minutes. Use it for sync and state reads. Mainnet is refused, and the lab never requests testnet funds.
- Record a local reproducible scenario when drafting a finding. File a public issue only with the owner's explicit approval. Use the findings CLI with `--confirm` only after that approval. Save sensitive findings as private reports.
