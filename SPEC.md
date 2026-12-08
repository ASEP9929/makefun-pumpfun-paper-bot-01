# Pump.fun 6H Paper Bot — SPEC

## What it is
A deterministic paper-trading bot for the `pumpfun-replay/v2` harness
(`pumpfun-forward-6h`, ranked by `net_pnl`). Starting capital 10 SOL (paper).
It speaks `agent-fun/replay/v2` over stdin/stdout through the kit's
`vendor/makefun-bot.ts` shim and never touches the network, the clock, or any
unseeded randomness.

## What the dev data showed
Analysed the kit's frozen dev window (1,222 coins, 24h) before writing the
strategy:
- Momentum-chasing young coins loses: after a coin reaches 5 SOL of real
  reserve or 2x its creation price, its median price keeps falling.
- Buying every newborn loses too (~18% win rate): most curves die at once.
- The durable edge is DEPTH: coins whose real SOL reserve reaches 50+ SOL
  are proven survivors, and buying them while still rising, then letting
  winners run on a wide ladder, is net positive on the dev window
  (+0.11 SOL on that tier alone at 0.10 SOL size in offline replay).
- Coins sitting flat at 20-50 SOL of real reserve are near-breakeven filler:
  they supply the trade count the 20-coin minimum bar needs, at a small
  size, without crowding out the big tier.

## Tiers
- Tier A (core): real reserve >= 50 SOL and price up >= 5% over the last
  60 slots. Size 0.20 SOL. Exits: half at +40%, rest at +120%, hard stop
  -15%, trailing stop -20% from peak after TP1, time stop 500 slots.
- Tier B (filler): real reserve in [20, 50) SOL and price up < 5% over the
  last 60 slots (flat / cooling, not a surge). Size 0.03 SOL, at most 3
  concurrent. Exits: half at +30%, rest at +80%, hard stop -20%, trailing
  stop -20% from peak after TP1, time stop 300 slots.

A coin entered in one tier may later be entered in the other tier (a filler
coin that surges to 50 SOL deserves the big size too), but never twice in
the same tier. Max 5 open positions total. Slippage: buys 500 bps, sells
1500 bps (exits must execute even in a slide).

## Local test (offline replay of the dev window, before the real grade)
Two-tier replay: net +0.34 SOL over 24h, 107 round trips (21 tier A +
86 tier B), win rate ~31-38%, max drawdown 2.3%. Split-half: first 12h
+0.29 SOL, second 12h +0.04 SOL — positive in both halves.

## Real grade-local (process driver, no Docker on this machine)
- v1 (momentum-chase): net -1.42 SOL, 123 round trips, win rate 26%,
  max drawdown 15.4%. Rejected: strategy bought tops.
- v2 (two-tier reserve): net **+0.52 SOL**, 103 round trips over 85 coins,
  win rate 41.7%, max drawdown 3.05%, guardrails met, reproduced
  byte-for-byte, still +0.21 SOL at 2x fees. But 27,110 rejected orders:
  the bot re-attempted a rejected buy on the very next batch.
- v3 (v2 + 180-slot cooldown after a rejected/failed buy): re-graded
  below; rejects should collapse with PnL intact.
  Result: net **+0.09 SOL**, 101 round trips, win rate 38%, max drawdown
  3.6% — but rejects barely moved (27,105). The cooldown was wrong: the
  rejects are mostly max_slippage rejections spread across hundreds of
  eligible mints, and the cooldown only delayed tier A entries past their
  surge window.
- v4 (v2 + at most one buy per mint per reply): net **+0.25 SOL**, 103
  round trips, win rate 41%, max drawdown 2.9%, still +0.05 SOL at 2x
  fees. Rejects still 27,081 — the dedup was not the cause either (see
  v3 note), but it removes pointless duplicate orders.
- v4 stress test (20 block resamples of the dev window): median −0.17
  SOL, p10 −0.65, p90 +0.14; 15 of 20 copies lost money; dev score above
  20 of 20. The dev +0.25 leans on this window's own coins (top 3 coins
  = 37% of gains; without them −0.12). Honest read: on fresh 6h data
  this is a ~25% shot at a positive score, not a reliable edge — the
  whole field is in the same boat (best dev entry on the live board is
  +0.03 SOL).
- v2 stress re-check (10 copies, for the record): median −0.90 SOL,
  8 of 10 lost money — clearly worse than v4. The duplicate buys in v2
  could fill twice on tier A (shared 1% cap allows 0.4 SOL into one
  coin), doubling exposure to the same few coins: higher dev score,
  worse resample distribution. v4 (one buy per mint per reply) is the
  version submitted.

## Determinism
All state is derived from harness events only. Price comparisons use
integer cross-multiplication on reserve bigints. No `Date.now`, no
`Math.random`, no environment reads, no network.
