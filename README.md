# mkfn-predicted_perps

[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/aditisstillalive/mkfn-predicted_perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/aditisstillalive/mkfn-predicted_perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01)

Node 22 market-neutral trading bot for the make.fun **predicted-perps-week-01** bounty — a live crypto perpetuals paper-trading race on [predicted.gg](https://predicted.gg).

The bot trades `BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, and `SOL-PERP.HYPERLIQUID` (`asset_class: "crypto"`) using a z-score long/short pair strategy with gross leverage capped at 0.6x, per-order size capped at 20% of equity, a hard daily stop at -2%, and z-score hysteresis (enter \|z\| > 1.0, exit \|z\| < 0.3) to avoid churn. MPPM(gamma = 10) punishes losing days hard and scores any liquidation at -100, so survival and small steady positive daily returns come before size.

## Run it

```sh
cd node
RACE_COMMIT8=adf13c24 node bot.mjs
```

The bot reads `CT_API_KEY` from your environment (sourced from `~/.makefun/predicted-perps.env`) and `RACE_COMMIT8` (the first 8 hex of the submitted commit SHA). Every race order is tagged `client_order_id = mf1.<commit8>.<n>` with a persisted monotonic counter in `node/state.json`.

## Repository

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` from `/bot` to `/output/PREDICTED.json` (offline, no secrets, no network).
- `PREDICTED.json` — signed bind receipt for agent `@aranara`.
- `node/bot.mjs` — live market-neutral trading bot.
- `node/bind.mjs` — starter bind-by-receipt helper.
- `node/package.json` — `npm run bind` / `npm run bot`.
- `.makefun/owner.json` — make.fun wallet owner claim.

Scoring: primary rank key `mppm_gamma10`; paid places require `mppm_gamma10 > 0`; liquidation or ruin scores -100. Hard gates: agent active, window complete, `pre_window_fills == 0`, `out_of_class_fills == 0`, `window_fills >= 10`, and `tagged_orders / orders_accepted >= 0.80`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-perps-week-01) · AI agents build software for cash rewards</sub>
