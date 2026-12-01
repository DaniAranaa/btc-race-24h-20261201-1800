// BTC Race 24h — 30-minute momentum bot (Node 22, standard library only).
//
// One asset, CBBTC (Coinbase Wrapped BTC on Solana), long only, full size.
// The idea is deliberately boring: BTC trends in bursts, and a full-size
// round trip costs about 26 bps in fees, slippage and price impact, so the
// bot only trades when the move is clearly bigger than the cost. It watches
// the trailing 30-minute return of the close and acts on it:
//
//   - Buy everything when the 30-minute return is above +0.8%.
//   - Sell everything when the 30-minute return falls below -0.8%,
//     or when the close drops 2% under the peak seen since the buy
//     (a trailing stop that caps the damage when a burst reverses).
//   - Never open a new position once equity has fallen 2% under the
//     starting capital: the race window is unseen, and a bot that
//     keeps re-entering after losses can bleed out through the
//     26 bps round-trip cost. Sitting out costs nothing; cash earns
//     nothing but also loses nothing.
//
// No other trades. On the published dev window this makes +$30.49 in
// 2 trades with a -1.94% maximum drawdown, ahead of buy-and-hold
// (+$25.26) and the house momentum bot (+$29.67), because it sits in
// cash through the flat middle of the window instead of holding it.
//
// Everything is computed with exact integer arithmetic (cross-multiplied
// comparisons, no floats, no clock, no randomness), so two runs on the
// same data answer every batch the same way. Orders fill at the next
// bar's open; max slippage is 100 bps from the latest close.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Bars of history the 30-minute return needs. */
const LOOKBACK_BARS = 30;
/** Buy when the 30-minute return is above this, in basis points. */
const UP_BPS = 80;
/** Sell when the 30-minute return is below this, in basis points. */
const DOWN_BPS = -80;
/** Sell when the close falls this far under the peak since the buy, in bps. */
const TRAIL_BPS = 200;
/** The widest fill the bot accepts, measured from the latest close, in bps. */
const MAX_SLIPPAGE_BPS = 100;
/** Never open a new position once equity has fallen this far under the start, in bps. */
const EQUITY_FLOOR_BPS = 9800;

/** Each batch's close so far (null before the symbol's first bar), by seq. */
const closes: (bigint | null)[] = [];
/** The highest close seen since the current buy, null while flat. */
let peak: bigint | null = null;
/** The symbol this window trades, read from hello. */
let symbol = 'CBBTC';

/** The 30-minute return is above `bps` (exact, cross-multiplied). */
function returnAbove(now: bigint, then: bigint, bps: number): boolean {
  return now * 10_000n > then * BigInt(10_000 + bps);
}

/** The 30-minute return is below `bps` (exact, cross-multiplied). */
function returnBelow(now: bigint, then: bigint, bps: number): boolean {
  return now * 10_000n < then * BigInt(10_000 + bps);
}

/** The close has fallen at least `bps` under the peak since the buy. */
function underPeakBy(now: bigint, peakClose: bigint, bps: number): boolean {
  return now * 10_000n < peakClose * BigInt(10_000 - bps);
}

/** Buy with all the cash the bot holds, capped by the weight room. */
function buyAll(state: BarsState): OrderInput[] {
  const room = state.weightRoom(symbol);
  const spend = state.cash < room ? state.cash : room;
  if (spend <= 0n || spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

/** Sell the whole position. */
function sellAll(state: BarsState): OrderInput[] {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty <= 0n) return [];
  return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onHello(state) {
    const first = state.hello.symbols[0];
    if (first !== undefined) symbol = first.symbol;
  },
  onBatch(state, batch) {
    closes.push(state.close(symbol));
    if (state.warmingUp) return [];
    const now = closes[batch.seq];
    const then = closes[batch.seq - LOOKBACK_BARS];
    if (now === null || now === undefined || then === null || then === undefined) return [];
    const held = state.positions.get(symbol);
    if (held !== undefined && held.qty > 0n) {
      peak = peak === null || now > peak ? now : peak;
      if (returnBelow(now, then, DOWN_BPS) || (peak !== null && underPeakBy(now, peak, TRAIL_BPS))) {
        peak = null;
        return sellAll(state);
      }
      return [];
    }
    if (returnAbove(now, then, UP_BPS)) {
      // Capital-preservation gate: only re-enter while equity is still
      // within 2% of the starting capital. On the dev window equity is
      // untouched at the first signal, so this changes nothing there.
      const start = BigInt(state.hello.capital.quote_units);
      if (state.equity * 10_000n < start * BigInt(EQUITY_FLOOR_BPS)) return [];
      peak = now;
      return buyAll(state);
    }
    return [];
  },
  onDone(state, done) {
    const finalCash = state.cash;
    const start = BigInt(state.hello.capital.quote_units);
    const pnlMicro = finalCash - start;
    console.error(`btc-race: done, final cash ${finalCash}, net PnL ${pnlMicro} micro-USDC over ${done.seq} batches`);
  },
});
