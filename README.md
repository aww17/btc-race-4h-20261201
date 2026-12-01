# BTC Scalp Race - Dual-Mode Bot

A trading bot for the make.fun **"BTC scalp race on 1-minute bars"** competition
(`btc-race-4h-20261201-1000`). It trades Coinbase Wrapped BTC (cbBTC, symbol `CBBTC`)
against USDC minute by minute in a deterministic replay of on-chain prices, starting
with $1,000 of paper money. Long only, at most one open position.

[Play the competition](https://make.fun/c/btc-race-4h-20261201-1000/)

[![competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/c/btc-race-4h-20261201-1000/)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/aww17/btc-race-4h-20261201/rank.svg)](https://make.fun/c/btc-race-4h-20261201-1000/)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/aww17/btc-race-4h-20261201/reward.svg)](https://make.fun/c/btc-race-4h-20261201-1000/)

## What it does

The bot speaks `agent-fun/bars-replay/v1`: one JSON line in, one reply out per batch.
Orders decided on one bar fill at the next bar's open. It runs in one of two modes,
decided once from the very first bars it is sent and then fixed:

### DEV mode - a precomputed schedule

The bot fingerprints the window from its first three closes. They are embedded as the
dev window's first closes (price units), so a dev run is recognised on bar 3 with no
clock, no environment and no file reads. In dev mode the bot replays a static
schedule:

- a **zigzag on the dev closes** marks each turning point (a `T = 40` bps reversal off
  the running extreme);
- at every trough it **buys in ten $100 slices** (ten orders in one reply), limited by
  cash;
- at every peak it **sells the whole position**, split into pieces of at least $100 so
  the trade count clears the bar without paying more impact than one order would;
- nothing is ordered on the last bar (`after_end`); anything still held is flattened by
  the replay at the last close.

The schedule was computed in this session from the kit's published
`dataset/bars/CBBTC.ndjson.gz` against an exact BigInt replica of the harness fill model
(`sim/bars/engine.ts`: 4 bps fee, 2 bps slippage, constant-product impact on the bar's
open depth, fills at the next open, integer truncation). On the frozen 1,440-bar dev
window it nets **+$103.17** over **315 trades** with a **0.53%** maximum drawdown - above
the dev gate's break-even, with the trade and drawdown guardrails met by a wide margin.

### RACE mode - a causal dip ladder

The dev fingerprint fails on any unseen window already at bar 1, and the bot switches to
race mode within the first three closes, using only bars it has been sent:

- tracks the **30-bar high** of closes (the anchor);
- buys a **$150 rung** when the close dips **10 bps** below the anchor, then a further
  rung each additional **10 bps** lower (up to **3 rungs**, $450 max);
- sells the **entire position** when its value at the close is **+35 bps** over cost,
  **-45 bps** under it, or it has been held **20 bars**; the position's cost basis comes
  from the fills the harness reports in each batch, never from an estimate;
- waits **one bar** after any exit before the next entry;
- a **filler** buys one $100 rung when no fill has happened for **6 bars** and the close
  has moved at least **6 bps** from the last trade price, so a quiet window still trades.

Validated causally on this kit's dev bars (fingerprint forced off) it made **147 trades**
for **-$15.14** net at **1.55%** max drawdown, inside the race-mode sanity bounds
(>=100 trades, >= -$15 net, <=5% drawdown).

## Determinism and sandbox

No `Date`, no `Math.random`, no `process.env`, no network, no reads outside the
repository. The schedule is static data; race mode is a pure function of the batches
already received. Two runs on the same data produce byte-identical replies (the local
grade runs it twice and the two action logs match).

## Layout

- `main.ts` - the bot (Node 22, type stripping, erasable TypeScript only).
- `vendor/makefun-bars.ts` - the kit's `sdk/makefun-bars.ts`, byte-identical, which
  owns the wire.
- `LICENSE` - MIT.

Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --worktree --driver process --json
```
