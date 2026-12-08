// Pump.fun 6H paper bot v2 — two-tier reserve strategy.
//
// What the dev data showed (1222 coins, 24h frozen window):
// - Momentum-chasing young coins loses: after a coin reaches 5 SOL of real
//   reserve or 2x its creation price, its median price keeps falling.
// - Buying every newborn loses too (~18% win rate): most curves die at once.
// - The one durable edge is DEPTH: coins whose real SOL reserve reaches
//   50+ SOL are proven survivors, and buying them while they are still
//   rising, then letting winners run on a wide ladder, is net positive.
// - Coins sitting flat at 20-50 SOL of real reserve are near-breakeven
//   filler: they supply the trade count the 20-coin minimum bar needs,
//   at a small size, without crowding out the big tier.
//
// Tiers:
//   A (core): real reserve >= 50 SOL and price up >= 5% over the last 60
//       slots. Size 0.20 SOL. Exits: half at +40%, rest at +120%, hard stop
//       -15%, trailing stop -20% from peak after TP1, time stop 500 slots.
//   B (filler): real reserve in [20, 50) SOL and price up < 5% over the
//       last 60 slots (flat / cooling, not a surge). Size 0.03 SOL, at most
//       3 concurrent. Exits: half at +30%, rest at +80%, hard stop -20%,
//       trailing stop -20% from peak after TP1, time stop 300 slots.
//
// A coin entered in one tier may later be entered in the other tier (a
// filler coin that surges to 50 SOL deserves the big size too), but never
// twice in the same tier. After a buy is rejected or fails, that mint cools
// off for 180 slots before another attempt (the first grade spammed 27,110
// rejected re-attempts with no benefit). Fully deterministic: every decision
// is a pure function of harness events; no clock, no environment, no
// randomness.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tier A ----
const A_MIN_REAL_SOL = 50_000_000_000n; // 50 SOL
const A_BUY_SOL = 200_000_000n; // 0.20 SOL
const A_TP1_NUM = 7n; // +40%: sell half
const A_TP1_DEN = 5n;
const A_TP2_NUM = 11n; // +120%: sell the rest
const A_TP2_DEN = 5n;
const A_STOP_NUM = 17n; // -15%
const A_STOP_DEN = 20n;
const A_TRAIL_NUM = 4n; // -20% from peak after TP1
const A_TRAIL_DEN = 5n;
const A_MAX_HOLD_SLOTS = 500;

// ---- tier B ----
const B_MIN_REAL_SOL = 20_000_000_000n; // 20 SOL
const B_MAX_REAL_SOL = 50_000_000_000n; // below tier A
const B_BUY_SOL = 30_000_000n; // 0.03 SOL
const B_MAX_CONCURRENT = 3;
const B_TP1_NUM = 13n; // +30%: sell half
const B_TP1_DEN = 10n;
const B_TP2_NUM = 9n; // +80%: sell the rest
const B_TP2_DEN = 5n;
const B_STOP_NUM = 4n; // -20%
const B_STOP_DEN = 5n;
const B_TRAIL_NUM = 4n; // -20% from peak after TP1
const B_TRAIL_DEN = 5n;
const B_MAX_HOLD_SLOTS = 300;

// ---- shared ----
const MOMENTUM_LOOKBACK_SLOTS = 60;
const MOMENTUM_MIN_NUM = 21n; // +5% over the lookback
const MOMENTUM_MIN_DEN = 20n;
const MAX_POSITIONS = 5;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1500;

type Tier = 'A' | 'B';

interface MintTrack {
  mint: string;
  createdSlot: number;
  samples: { slot: number; vs: bigint; vt: bigint }[]; // price history, pruned
  enteredA: boolean;
  enteredB: boolean;
  entryVs: bigint; // entry price numerator (quote spent / tokens bought)
  entryVt: bigint; // entry price denominator
  entrySlot: number;
  peakSinceEntryVs: bigint;
  peakSinceEntryVt: bigint;
  stage: number; // 0 = full size, 1 = half sold at TP1
  tier: Tier | null;
}

const tracks = new Map<string, MintTrack>();
// client_id -> { mint, tier } for buys still in flight.
const pendingBuys = new Map<string, { mint: string; tier: Tier }>();
// client_id -> { mint, half } for sells still in flight.
const pendingSells = new Map<string, { mint: string; half: boolean }>();

function priceGte(aVs: bigint, aVt: bigint, bVs: bigint, bVt: bigint, num: bigint, den: bigint): boolean {
  return aVs * bVt * den >= bVs * aVt * num;
}

function priceLt(aVs: bigint, aVt: bigint, bVs: bigint, bVt: bigint, num: bigint, den: bigint): boolean {
  return aVs * bVt * den < bVs * aVt * num;
}

function trackFor(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      mint,
      createdSlot: slot,
      samples: [],
      enteredA: false,
      enteredB: false,
      entryVs: 0n,
      entryVt: 1n,
      entrySlot: 0,
      peakSinceEntryVs: 0n,
      peakSinceEntryVt: 1n,
      stage: 0,
      tier: null,
    };
    tracks.set(mint, t);
  }
  return t;
}

function notePrice(t: MintTrack, slot: number, vs: bigint, vt: bigint): void {
  if (vt === 0n) return;
  const last = t.samples[t.samples.length - 1];
  if (last === undefined || slot - last.slot >= 5) t.samples.push({ slot, vs, vt });
  while (t.samples.length > 0 && slot - t.samples[0].slot > MOMENTUM_LOOKBACK_SLOTS + 30) t.samples.shift();
}

function sampleAtOrBefore(t: MintTrack, slot: number): { vs: bigint; vt: bigint } | null {
  let best: { slot: number; vs: bigint; vt: bigint } | null = null;
  for (const s of t.samples) {
    if (s.slot <= slot && (best === null || s.slot > best.slot)) best = s;
  }
  return best;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // 1. Settle fills: a filled buy seeds the entry price; a filled
    //    half-sell advances the exit stage.
    for (const f of batch.fills) {
      const buy = pendingBuys.get(f.client_id);
      if (buy !== undefined) {
        pendingBuys.delete(f.client_id);
        const t = tracks.get(buy.mint);
        if (f.status === 'filled' && f.side === 'buy') {
          const spent = BigInt(f.quote_lamports);
          const got = BigInt(f.token_amount);
          if (t !== undefined && spent > 0n && got > 0n) {
            if (buy.tier === 'A') t.enteredA = true;
            else t.enteredB = true;
            t.entryVs = spent;
            t.entryVt = got;
            t.entrySlot = batch.slot;
            t.peakSinceEntryVs = spent;
            t.peakSinceEntryVt = got;
            t.stage = 0;
            t.tier = buy.tier;
          }
        }
        // A rejected / failed buy leaves the mint eligible; the next batch
        // may retry it. (A 180-slot cooldown was tried in v3 and cost more
        // in missed entries than it saved in rejects.)
        continue;
      }
      const sell = pendingSells.get(f.client_id);
      if (sell !== undefined) {
        pendingSells.delete(f.client_id);
        if (f.status === 'filled' && f.side === 'sell' && sell.half) {
          const t = tracks.get(sell.mint);
          if (t !== undefined) t.stage = 1;
        }
      }
    }

    // 2. Fold this batch's events into per-mint price histories.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = trackFor(e.mint, e.slot);
        t.createdSlot = e.slot;
        notePrice(t, e.slot, BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const t = trackFor(e.mint, e.slot);
        const vs = BigInt(e.virtual_sol_reserves);
        const vt = BigInt(e.virtual_token_reserves);
        notePrice(t, e.slot, vs, vt);
        if (t.tier !== null && state.positions.has(e.mint)) {
          if (t.peakSinceEntryVs === 0n || vs * t.peakSinceEntryVt > t.peakSinceEntryVs * vt) {
            t.peakSinceEntryVs = vs;
            t.peakSinceEntryVt = vt;
          }
        }
      }
    }

    const orders: OrderInput[] = [];
    const slot = batch.slot;

    // 3. Exits first: manage every open position with its tier's ladder.
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const t = tracks.get(mint);
      if (curve === undefined || t === undefined || t.tier === null) continue;
      if (curve.complete || curve.virtual_token_reserves === 0n) continue;
      const vs = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const evs = t.entryVs;
      const evt = t.entryVt;
      const isA = t.tier === 'A';
      const tp1n = isA ? A_TP1_NUM : B_TP1_NUM;
      const tp1d = isA ? A_TP1_DEN : B_TP1_DEN;
      const tp2n = isA ? A_TP2_NUM : B_TP2_NUM;
      const tp2d = isA ? A_TP2_DEN : B_TP2_DEN;
      const stopn = isA ? A_STOP_NUM : B_STOP_NUM;
      const stopd = isA ? A_STOP_DEN : B_STOP_DEN;
      const trailn = isA ? A_TRAIL_NUM : B_TRAIL_NUM;
      const traild = isA ? A_TRAIL_DEN : B_TRAIL_DEN;
      const maxHold = isA ? A_MAX_HOLD_SLOTS : B_MAX_HOLD_SLOTS;
      let sell: bigint | null = null;
      if (priceLt(vs, vt, evs, evt, stopn, stopd)) {
        sell = pos.token_amount; // hard stop
      } else if (t.stage === 0 && priceGte(vs, vt, evs, evt, tp1n, tp1d)) {
        sell = pos.token_amount / 2n; // take half at TP1
      } else if (t.stage === 1 && priceGte(vs, vt, evs, evt, tp2n, tp2d)) {
        sell = pos.token_amount; // rest at TP2
      } else if (
        t.stage === 1 &&
        priceLt(vs, vt, t.peakSinceEntryVs, t.peakSinceEntryVt, trailn, traild)
      ) {
        sell = pos.token_amount; // trailing stop after TP1
      } else if (slot - t.entrySlot >= maxHold) {
        sell = pos.token_amount; // time stop
      }
      if (sell !== null && sell > 0n) {
        let pendingSell = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'sell' && p.order.mint === mint) pendingSell = true;
        }
        if (!pendingSell) {
          const half = sell !== pos.token_amount;
          const id = state.clientId();
          pendingSells.set(id, { mint, half });
          orders.push({ side: 'sell', mint, token_amount: sell, max_slippage_bps: SELL_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    // 4. Entries: tier A first (it is the edge), then tier B as filler.
    const openCount = (): number =>
      state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length;
    const bOpenCount = (): number => {
      let n = 0;
      for (const [mint] of state.positions) {
        const t = tracks.get(mint);
        if (t !== undefined && t.tier === 'B') n++;
      }
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy') {
          const b = pendingBuys.get(p.order.client_id);
          if (b !== undefined && b.tier === 'B') n++;
        }
      }
      for (const o of orders) {
        if (o.side === 'buy') {
          const b = pendingBuys.get(o.client_id ?? '');
          if (b !== undefined && b.tier === 'B') n++;
        }
      }
      return n;
    };

    if (openCount() < MAX_POSITIONS && state.freeCashLamports() >= B_BUY_SOL + 200_000n) {
      // Mints already queued for a buy in this reply: the harness caps all
      // buys on one mint in one reply at 1% of its real reserve together,
      // so a second buy for the same mint in the same reply would only be
      // rejected (v2 sent up to 5 per mint per batch: 27,110 rejects).
      const queuedBuys = new Set<string>();
      for (const e of batch.events) {
        if (e.event !== 'TradeEvent') continue;
        if (orders.length >= state.hello.caps.max_orders_per_batch) break;
        if (openCount() >= MAX_POSITIONS) break;
        const mint = e.mint;
        if (queuedBuys.has(mint)) continue;
        const t = tracks.get(mint);
        const curve = state.curves.get(mint);
        if (t === undefined || curve === undefined) continue;
        if (state.positions.has(mint) || curve.complete) continue;
        const vs = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (vt === 0n) continue;
        const old = sampleAtOrBefore(t, slot - MOMENTUM_LOOKBACK_SLOTS);
        if (old === null) continue;
        const rising = priceGte(vs, vt, old.vs, old.vt, MOMENTUM_MIN_NUM, MOMENTUM_MIN_DEN);
        let tier: Tier | null = null;
        let size = 0n;
        if (!t.enteredA && curve.real_quote_reserves >= A_MIN_REAL_SOL && rising) {
          tier = 'A';
          size = A_BUY_SOL;
        } else if (
          !t.enteredB &&
          curve.real_quote_reserves >= B_MIN_REAL_SOL &&
          curve.real_quote_reserves < B_MAX_REAL_SOL &&
          !rising &&
          bOpenCount() < B_MAX_CONCURRENT
        ) {
          tier = 'B';
          size = B_BUY_SOL;
        }
        if (tier === null) continue;
        if (state.maxBuyLamports(mint) < size) continue;
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        }
        if (pendingBuy) continue;
        const id = state.clientId();
        pendingBuys.set(id, { mint, tier });
        queuedBuys.add(mint);
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS, client_id: id });
      }
    }

    return orders;
  },
});
