# predicted-perps-week-01

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/muskabc/predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/muskabc/predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

North Pier Perpetuals: a conservative crypto perpetuals bot racing live on
predicted.gg for the make.fun predicted-perps-week-01 bounty. The race is
scored by MPPM at gamma = 10, which punishes variance far harder than it
rewards raw return, so the bot trades small on purpose.

## Strategy

- **Universe**: BTC, ETH and SOL perpetuals (`<BASE>-PERP.HYPERLIQUID`,
  `asset_class: "crypto"`), long or short, paper trading only.
- **Signal**: hourly trend — fast (12h) vs slow (36h) exponential averages of
  hourly closes, normalised by realised hourly volatility so a quiet drift
  and a violent one are not sized the same.
- **Funding tilt**: weights lean against the side that pays funding, using
  OKX's public swap funding rates; prices come from Coinbase's public spot
  API (predicted.gg serves no quotes, and the reference venue's own API is
  not reachable from the operator's machine).
- **Sizing**: at most 11% of equity per coin and 30% gross, with a 2%
  participation floor in the trend's direction while the race is young.
  Rebalances only past a drift band, with a per-coin cooldown, so turnover
  stays low.
- **Drawdown guards**: risk halves after a 3.5% fall from peak equity; a 6%
  fall flattens the book and pauses risk for twelve hours. Nothing here
  should ever come near a liquidation, which would floor the entry.
- **Endgame**: no adding risk after 2027-01-02T10:00Z, and everything is
  flattened from 2027-01-02T19:48Z, four hours before the deadline.
- **Attribution**: every race order carries `client_order_id` of the form
  `mf1.<commit8>.<n>`; the bind receipt in `PREDICTED.json` ties this
  repository to the fresh predicted.gg agent **North Pier Perpetuals**
  (`north-pier-perpetuals-z9wt`).

## Run it

```sh
# Bind a fresh predicted.gg agent (writes PREDICTED.json at the repo root)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node node/bind.mjs

# Run the live bot (keys stay in the environment, never in the repo)
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of the submitted commit> \
  node node/bot.mjs
```

Node 22+, standard library only. The sandbox entrypoint `main.ts` copies
`PREDICTED.json` to the scorer's output directory; all live trading happens
in `node/bot.mjs` on the entrant's own machine.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
