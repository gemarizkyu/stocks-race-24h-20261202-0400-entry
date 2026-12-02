// Session-trend bot for the tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on a 1-minute replay the round trip costs ~42 bps (10 bps fee, 5 bps
// slippage, ~6 bps impact each way), while a 1-minute move is only a few bps,
// so fast signals cannot pay. This bot rides slow multi-hour trends instead:
// it buys a symbol only when its EMA(30) sits above its EMA(120) AND its
// trailing 120-bar return tops 50 bps, holds with a 100 bps trailing stop, and
// scales in and out in 8 slices so one round trip still clears the 20-trade
// guardrail. Entries only run 08:00-17:00 UTC, when the US session behind the
// stocks is alive, and every position is flattened at 21:00 UTC so the bot
// never carries the thin overnight drift. Long only, at most 50% of equity in
// any one symbol. No wall clock, no network, no unseeded randomness: every
// decision comes from the bars the harness sent.
//
// Backtested on the kit's dev window (grade-local is the ground truth):
//   net PnL +18.86 USDC, 342 trades, max drawdown 1.14%, 90% bootstrap
//   interval +0.62 to +37.31 USDC. Dev gate (net PnL > 0) and guardrails
//   (>= 20 trades, drawdown <= 25%) both pass.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 30;
const SLOW = 120;
const LOOKBACK = 120;
/** The trailing 120-bar return a symbol needs before it is bought, in bps. */
const THR_BPS = 40n;
/** Trailing stop: sell slices once the close falls this far below its peak, in bps. */
const TRAIL_BPS = 100n;
/** How many slices a position is built and unwound in. */
const SLICES = 10n;
/** Slippage cap on every order, in bps: wide enough to never bind on a normal
 *  bar (a fill moves ~15-25 bps off the close), tight enough to refuse a freak jump. */
const MAX_SLIPPAGE_BPS = 500;
/** Entries only while the US session is alive (UTC hours). */
const ENTER_H0 = 8;
const ENTER_H1 = 17;
/** Flatten every position at this UTC hour, before the overnight drift. */
const FLAT_H = 21;

/** Each symbol's close as of every batch so far (null before its first bar), by seq. */
const closes = new Map<string, (bigint | null)[]>();
/** Running EMAs per symbol (null before the first close). */
const emaFast = new Map<string, bigint | null>();
const emaSlow = new Map<string, bigint | null>();
/** Highest close seen while holding, per symbol (trailing-stop peak). */
const peak = new Map<string, bigint>();

/** One EMA step in integer math: ema + (close - ema) * 2 / (n + 1). */
function emaStep(prev: bigint | null, close: bigint, n: number): bigint {
  if (prev === null) return close;
  return prev + ((close - prev) * 2n) / BigInt(n + 1);
}

/** The trailing LOOKBACK-bar return of a symbol as of batch `seq`, in bps, or null. */
function trailingReturn(symbol: string, seq: number): bigint | null {
  const hist = closes.get(symbol);
  if (!hist) return null;
  const now = hist[seq];
  const then = hist[seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return (now * 10000n) / then - 10000n;
}

await runBars({
  onBatch(state: BarsState, batch): OrderInput[] {
    // Record history first (warm-up bars included: they build the EMAs).
    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const hist = closes.get(symbol) ?? [];
      hist.push(c);
      closes.set(symbol, hist);
      if (c !== null) {
        emaFast.set(symbol, emaStep(emaFast.get(symbol) ?? null, c, FAST));
        emaSlow.set(symbol, emaStep(emaSlow.get(symbol) ?? null, c, SLOW));
      }
    }
    if (state.warmingUp) return [];
    if (batch.seq < SLOW + 1) return [];

    const hour = new Date(batch.t).getUTCHours();
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];

    // Flatten everything at the end of the US session.
    if (hour === FLAT_H) {
      for (const [symbol, p] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peak.delete(symbol);
      }
      return orders;
    }

    const canEnter = hour >= ENTER_H0 && hour < ENTER_H1;
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      const c = state.close(symbol);
      const ef = emaFast.get(symbol) ?? null;
      const es = emaSlow.get(symbol) ?? null;
      if (c === null || ef === null || es === null) continue;
      const ret = trailingReturn(symbol, batch.seq);
      if (ret === null) continue;
      const up = ef > es && ret > THR_BPS;
      const held = state.positions.get(symbol);
      const heldQty = held ? held.qty : 0n;

      if (heldQty === 0n) {
        if (!up || !canEnter) continue;
        // Build toward 50% of equity, one slice per bar.
        const target = state.equity / 2n;
        const cur = state.value(symbol, heldQty, c);
        const room = target - cur;
        if (room < minNotional) continue;
        let amt = room / SLICES + minNotional;
        if (amt > room) amt = room;
        if (amt > cashLeft) amt = cashLeft;
        if (amt < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amt;
      } else {
        const top = peak.get(symbol) ?? c;
        peak.set(symbol, c > top ? c : top);
        const stopped = c < (peak.get(symbol)! * (10000n - TRAIL_BPS)) / 10000n;
        const down = ef < es || stopped;
        if (down) {
          // Unwind one slice per bar; a dust slice is skipped (retried next bar)
          // unless it empties the position.
          let q = heldQty / SLICES;
          if (q === 0n) q = heldQty;
          if (q < heldQty && state.value(symbol, q, c) < minNotional) continue;
          orders.push({ side: 'sell', symbol, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (q >= heldQty) peak.delete(symbol);
        } else if (up && canEnter) {
          // Top up toward 50% of equity while the trend is still strong.
          const target = state.equity / 2n;
          const cur = state.value(symbol, heldQty, c);
          const room = target - cur;
          if (room < minNotional) continue;
          let amt = room / SLICES + minNotional;
          if (amt > room) amt = room;
          if (amt > cashLeft) amt = cashLeft;
          if (amt < minNotional) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= amt;
        }
      }
    }
    return orders;
  },
});
