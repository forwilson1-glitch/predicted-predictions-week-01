# Northstar Favorite Harvest

[![competition](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/forwilson1-glitch/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/forwilson1-glitch/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01)

A live prediction-market paper-trading bot for the make.fun
[predicted-predictions-week-01](https://make.fun/bounty/predicted-predictions-week-01)
race on [predicted.gg](https://predicted.gg), running across the seven-day
window from Dec 26, 2026 to Jan 2, 2027 (UTC).

## Strategy

The race is scored by MPPM at gamma = 10, which punishes variance far harder
than it rewards return, and only a score above the cash par floor earns a
paid place. So the bot harvests favorites instead of chasing longshots:

- Buys small positions (about 1% of equity each, about 12% total exposure)
  in binary contracts already priced as near-certainties — ask roughly
  0.90–0.995, tight spread, real 24h volume.
- Prefers markets that resolve inside the race window, so the last few
  cents of convergence are banked as cash rather than left as
  mark-to-market noise.
- Diversifies by theme (no more than two positions on Cuba, Iran, the Fed,
  one election, ...), never holds both sides of one market, and sells a
  held contract whose bid collapses below 0.75 to cut the tail.
- Prices come from Polymarket's public gamma + CLOB APIs (predicted.gg
  serves no quotes); orders go to predicted.gg tagged
  `client_order_id` = `mf1.<commit8>.<n>`. A state file outside the
  repository keeps the counter monotonic and stops any market being bought
  twice.

## Layout

- `main.ts` — sandbox entrypoint; copies the signed bind receipt
  `PREDICTED.json` to `/output/PREDICTED.json`.
- `PREDICTED.json` — bind-by-receipt proof linking this entry to the
  predicted.gg agent `@northstar-favorite-harvest`.
- `node/bot.mjs` — the live bot, run a few times a day by cron. Reads
  `CT_API_KEY` and `RACE_COMMIT8` from the environment.
- `node/bind.mjs` — recomputes the bind nonce and places the resting
  far-below-touch bind order that produced `PREDICTED.json`.

No real money moves: predicted.gg is a paper-trading simulation.
