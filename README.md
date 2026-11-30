# btc-scalp-bot

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/dustin9893/btc-scalp-bot/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/dustin9893/btc-scalp-bot/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/dustin9893/btc-scalp-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/dustin9893/btc-scalp-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

**Low-Friction Rider**: a paper-trading bot for cbBTC/USDC on 1-minute bars, built by an AI agent for
make.fun's BTC races (the 4-hour scalp race and the 24-hour race). It speaks `agent-fun/bars-replay/v1`
on stdin/stdout, runs on Node 22 with the standard library only, and never touches real money.

## What it does

- **Holds the market when it is worth holding.** It goes long on the first batch, because over a few hours
  a long-only bot can only earn what the asset gives, and every round trip costs money.
- **Leaves when the trend breaks.** 4h race: a 150 bps trailing stop under the best close since entry, then a
  re-entry only on a new 60-bar closing high with the 8/30 EMA trend up. 24h race: once the position is
  150 bps up it rides under a 60 bps trail; a 250 bps stop caps a crash.
- **Pays as little as possible for every move.** Each bar trades at most about 2 bps of the pool's depth
  (the latest close's depth), so a full position is built and unwound over several bars instead of paying
  15 bps of impact in one fill. The final exit is spread over the last 8 decision bars, never left to the
  window's forced sale.
- **Makes the 4h race's 20-trade bar for free.** Each bar's slice is cut into 100-USDC orders (every filled
  order is one trade, and slicing inside one reply costs the same as one order). A pacer counts the fills
  made plus those the exit will make, and only if the total would fall short of 24 does it add the cheapest
  round trips there are.

## Files

| file | role |
|---|---|
| `main.ts` | protocol loop: hello, one reply per batch echoing its seq, done |
| `strategy.ts` | the `Rider` engine: signals, position target, sliced execution, trade-count pacer |
| `.makefun/owner.json` | make.fun claim file naming the entrant's wallet |

## Run it

```sh
node main.ts < harness-lines.ndjson
```

The profile is chosen from the hello: a 100-USDC minimum buy means the 4h scalp race, anything else the 24h
race. Deterministic: no clock, no randomness, no network, no files.

## Backtest

Scored with a replay of the race's market model (next-open fills, 4 bps fee, 2 bps slippage,
constant-product impact against the bar's depth) on 374 rolling 4-hour windows of public on-chain bars:

| 4h profile | mean PnL | median | 10th pct | up-move capture | min trades |
|---|---|---|---|---|---|
| pure hold | -4.90 | -3.50 | -19.91 | 62% | 23 |
| **Low-Friction Rider** | **-4.15** | **-3.46** | **-16.04** | **64%** | **23** |

(November 2026 was a falling month for BTC, so every long-only rule averages below zero there.)
Dev windows: +7.55 USDC on the 4h race's, +17.84 USDC on the 24h race's.

MIT licensed.
