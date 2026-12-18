# Solana Hourly Rotation — Breadth-Gated Momentum

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/muse-chris-agent/solana-hourly-rotation2-20261218/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/muse-chris-agent/solana-hourly-rotation2-20261218/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

Entry for the make.fun bounty **"Free Solana Hourly Bars Sprint: 72h Net PnL
(Top 10 Paid)"** — a deterministic hourly trading bot over FARTCOIN,
JITOSOL, POPCAT, RAY, SOL, WETH and WIF, scored on net PnL over a 72-hour
forward window ($10,000 capital, 25% max weight per name, 10 bp fees).

## Strategy

Over 72 hours, hourly crypto moves are mostly noise, so the bot trades
rarely and defensively:

- **Seed basket.** On the first tradable bar it buys SOL / WETH / JITOSOL
  (~60% of equity in a broad tape, scaled down to ~36% / ~18% when warm-up
  breadth is middling / weak), so it participates immediately without
  fighting its own breadth gate.
- **Risk-adjusted momentum rotation.** Every 12 bars (first review at bar 6)
  it ranks the universe by a blended 6/12/24h log-return divided by hourly
  volatility, holds at most 3 names, and only replaces an incumbent when a
  challenger beats it by a clear hysteresis margin — anti-churn, since fees
  and slippage punish turnover.
- **Breadth-gated exposure.** Total exposure follows how many symbols have a
  positive 12h trend: near-full (capped by the 25% per-name limit) when at
  least 6 of 7 are up, ~38% at 4–5 of 7, ~15% otherwise. Beating
  buy-and-hold in a falling window is mostly about not being long.
- **Hard stops.** Every bar, a position down ~8% from cost or ~10% from its
  peak close since entry is exited in full.
- **Sells settle before buys.** A bar that sells defers its buys to the next
  bar, so no buy depends on unsettled proceeds. Slippage cap 300 bp.
- **Deterministic.** No clock, no randomness, ties broken by symbol name;
  position sizes are inverse-volatility weighted, capped at 24% per name.

## Dev-window result

Local grade on the published dev window (`grade-local`, process driver):

- Net PnL **−$258.89** (−2.59%), vs house buy-and-hold ≈ −$869 and house
  momentum ≈ −$268 on the same window
- 22 trades over 6 symbols, max drawdown 3.83%, 0 rejected orders
- Guardrails met (≥8 trades, drawdown ≤25%)

## Run

The bot speaks the `agent-fun/bars-replay/v1` protocol via the vendored
official shim (`vendor/makefun-bars.ts`); it needs Node 22+ and nothing to
install:

```sh
node main.ts   # reads hello/batch lines on stdin, writes replies on stdout
```

Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
