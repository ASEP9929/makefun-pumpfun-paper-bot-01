# Pump.fun 6H Paper Bot

[![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ASEP9929/makefun-pumpfun-paper-bot-01/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/ASEP9929/makefun-pumpfun-paper-bot-01/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for [Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) — `pumpfun-replay/v2`, template `pumpfun-forward-6h`, ranked by `net_pnl`. Starting balance 10 SOL (paper money only, no real funds).

## Strategy

Two tiers, found by analysing the kit's frozen dev window (1,222 coins, 24h):

- **Tier A — deep-reserve runners (the edge).** Real SOL reserve ≥ 50 SOL
  and price up ≥ 5% over the last 60 slots. Size 0.20 SOL. Exits: sell
  half at +40%, the rest at +120%, hard stop −15%, trailing stop −20% from
  peak after TP1, time stop 500 slots.
- **Tier B — flat mid-reserve filler (the volume).** Real reserve in
  [20, 50) SOL and price up < 5% over the last 60 slots. Size 0.03 SOL,
  max 3 concurrent. Exits: half at +30%, rest at +80%, hard stop −20%,
  trailing stop −20% from peak after TP1, time stop 300 slots.

A coin entered in one tier may later be entered in the other tier, but
never twice in the same tier. Max 5 open positions. Buys 500 bps slippage,
sells 1500 bps.

Why: momentum-chasing young coins loses (after a coin reaches 5 SOL reserve
or 2x creation price, its median price keeps falling), and buying every
newborn loses (~18% win rate). Depth is the durable signal: coins that
reach 50+ SOL of real reserve are proven survivors.

## Local results (`grade-local --driver process`, dev window)

| Version | Net PnL | Round trips | Win rate | Max drawdown |
| --- | --- | --- | --- | --- |
| v1 momentum-chase | −1.42 SOL | 123 | 26% | 15.4% |
| v2 two-tier | +0.52 SOL | 103 | 42% | 3.1% |
| v3 two-tier + 180-slot reject cooldown | +0.09 SOL | 101 | 38% | 3.6% |
| v4 two-tier + dedup buys per reply | +0.25 SOL | 103 | 41% | 2.9% |

v4 still passes the guardrails (85 coins with a ≥0.01 SOL round trip,
drawdown 2.9% ≤ 50%) and reproduces byte-for-byte across the two
executions; it stays positive (+0.05 SOL) at 2x fees. Stress test (20
block resamples): median −0.17 SOL, 15/20 copies lost money — the dev
score leans on this window's own coins, so treat the final 6h window as
a ~25% shot at a positive score, not a reliable edge.

## Determinism

Every decision is a pure function of harness events. No clock, no
environment, no randomness, no network. See [SPEC.md](SPEC.md).
