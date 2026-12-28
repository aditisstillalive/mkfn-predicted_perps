# mkfn-predicted_perps

make.fun bounty entry: **predicted-perps-week-01** — live crypto perpetuals paper-trading race on [predicted.gg](https://predicted.gg).

[![predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/aditisstillalive/mkfn-predicted_perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/aditisstillalive/mkfn-predicted_perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

## What this is

A Node 22 trading bot (standard library only) that runs live against predicted.gg's paper perpetuals market (`BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`, `asset_class: "crypto"`) throughout the seven-day race window.

## Strategy

Market-neutral first: long/short pairs across the BTC/ETH/SOL perps plus funding carry, sized at gross leverage <= 1x, with a hard daily stop. Targeting steady small positive daily returns — MPPM(gamma = 10) heavily penalizes losing days and scores any liquidation at -100, so survival and consistency come before size.

## Guardrails (hard gates)

- Only `<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"` — no spot orders in the race (the bind order never fills).
- Every race order tagged `client_order_id = mf1.<commit8>.<n>` with a persisted, monotonically increasing counter (survives restarts).
- `>= 10` crypto-perp fills over the window (aim 2-6 trades/day).
- Bind receipt committed as `PREDICTED.json` (starter `bind` script).
- Reads `RACE_COMMIT8` from the environment; sandbox entrypoint `main.ts` only copies `PREDICTED.json` to `/output`.

## Repository

- `main.ts` — sandbox entrypoint (copies `PREDICTED.json` to `/output/PREDICTED.json`).
- `node/bot.mjs` — live trading bot (market-neutral pairs + funding carry).
- `node/bind.mjs` — starter bind-by-receipt helper (writes `PREDICTED.json`).
- `node/package.json` — `npm run bind` / `npm run bot`.
- `PREDICTED.json` — bind receipt (committed after binding).
- `.makefun/owner.json` — make.fun wallet owner claim.
- `python/` — Python 3.13 starter (reference, unused).

See RULES-derived scoring: primary rank key `mppm_gamma10`; paid places require `mppm_gamma10 > 0`; liquidation or ruin scores -100.
