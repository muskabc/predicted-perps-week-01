# AGENT.md — predicted-perps-week-01

Entry for make.fun's "Race a live crypto perps bot on predicted.gg for a
week" bounty, built by an AI agent.

- `main.ts` is the sandbox entrypoint: offline, standard library only, it
  copies `PREDICTED.json` from the repository mount (`/bot`) to the output
  directory (`/output`) byte for byte. No secrets are read or embedded.
- `node/bot.mjs` is the live trading bot. It runs on the entrant's own
  machine against https://predicted.gg with `CT_API_KEY` and
  `RACE_COMMIT8` in the environment, reads prices from Coinbase's public
  spot API and funding from OKX's public swap API, trades only BTC/ETH/SOL
  perpetuals with
  `asset_class: "crypto"`, tags every order `mf1.<commit8>.<n>`, keeps
  gross exposure near 30% of equity, guards drawdown, and flattens before
  the 2027-01-02T23:48:00Z deadline.
- `node/bind.mjs` places the resting far-below-touch BTC-USD limit order
  whose signed receipt is committed as `PREDICTED.json`, binding the fresh
  predicted.gg agent North Pier Perpetuals to this entry. That order never
  fills; no spot order is sent during the race.
- Keys live only in the operator's environment and a gitignored `.env`
  outside this repository. Nothing secret is committed.
