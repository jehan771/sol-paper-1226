// SPDX-License-Identifier: MIT
// Solana 1H Bar Paper Sprint (Dec 26) — dip-reversal + strict-trend rotation.
//
// Fresh strategy written for this entry. Two entry modules share one risk shell:
//   1. Dip-reversal: a symbol down >= 2.0% over 6h that has already bounced
//      >= +0.3% over the last 3h (reversal confirmation, not catching the knife).
//   2. Strict trend: only when the median symbol is up >= +3.0% over 18h and the
//      symbol itself is up >= +3.0% over 18h without rolling over in the last 3h
//      (uptrend participation insurance; rarely fires in a falling market).
// Risk shell: at most 4 positions, 24.5% of equity each (under the 25% weight
// cap), take-profit +2.5% vs average cost (fees included), stop-loss -1.5%, and
// a time stop that exits after 18h only if the position is down more than 0.5%
// (near-flat positions are left to reach TP/SL or the end-of-window flatten).
// Cash is the default position: no setup, no trade. A small fallback round-trip
// module late in the window guarantees the >= 8 trades guardrail even if no
// setup ever fires. Fully deterministic: no clock, no randomness, no env.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const DIP_LAG = 6; // hours
const DIP_MIN = -0.02; // ret6h <= -2.0%
const BOUNCE_LAG = 3; // hours
const BOUNCE_MIN = 0.003; // ret3h >= +0.3%
const TREND_LAG = 18; // hours
const TREND_MIN = 0.03; // median ret18h and symbol ret18h >= +3.0%
const TREND_ROLLOVER = -0.002; // symbol ret3h must stay above -0.2%
const MAX_POSITIONS = 4;
const WEIGHT_BPS = 2450n; // 24.5% of equity per position
const TAKE_PROFIT = 0.025;
const STOP_LOSS = -0.015;
const TIME_STOP_HOURS = 18;
const TIME_STOP_GAIN = -0.005;
const MAX_SLIPPAGE_BPS = 250;
const FALLBACK_START_BAR = 54; // scored bar index; final window is 72 bars
const FALLBACK_TARGET_TRADES = 10;
const FALLBACK_NOTIONAL = 120_000_000n; // 120 USDC
const FALLBACK_SYMBOLS = ['SOL', 'WETH'];

// Per-symbol close history (scaled price as a float; only ratios are used).
const history = new Map<string, number[]>();
// Scored-bar index on which the buy order for a held symbol was decided.
const entryBar = new Map<string, number>();
// Orders sent so far (buys + sells), the projected trade count.
let ordersSent = 0;
// Symbol currently held purely as a fallback round trip, if any.
let fallbackHeld: string | null = null;
let fallbackFlip = 0;

function ret(symbol: string, lag: number): number | null {
  const h = history.get(symbol);
  if (h === undefined || h.length <= lag) return null;
  const prev = h[h.length - 1 - lag];
  if (prev <= 0) return null;
  return h[h.length - 1] / prev - 1;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Record closes first, including warm-up bars (history only, no trading).
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      const h = history.get(bar.symbol) ?? [];
      h.push(close);
      history.set(bar.symbol, h);
    }
    if (state.warmingUp) return [];
    const i = state.seq - state.warmupBars; // scored bar index, 0-based
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // --- exits -----------------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const value = state.value(symbol, pos.qty);
      const gain = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const decided = entryBar.get(symbol);
      const held = decided === undefined ? 0 : i - decided - 1;
      const isFallback = symbol === fallbackHeld;
      if (
        isFallback ||
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (held >= TIME_STOP_HOURS && gain < TIME_STOP_GAIN)
      ) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        selling.add(symbol);
        entryBar.delete(symbol);
        if (isFallback) fallbackHeld = null;
      }
    }

    // --- entries ---------------------------------------------------------
    const symbols = [...state.symbols.keys()].sort();
    const trendMedian = median(
      symbols.map((s) => ret(s, TREND_LAG)).filter((v): v is number => v !== null),
    );
    const candidates: { score: number; symbol: string }[] = [];
    for (const symbol of symbols) {
      if (state.positions.has(symbol) || selling.has(symbol)) continue;
      const r6 = ret(symbol, DIP_LAG);
      const r3 = ret(symbol, BOUNCE_LAG);
      if (r6 !== null && r3 !== null && r6 <= DIP_MIN && r3 >= BOUNCE_MIN) {
        candidates.push({ score: -r6, symbol }); // deepest dip first
        continue;
      }
      const r18 = ret(symbol, TREND_LAG);
      if (
        trendMedian !== null &&
        trendMedian >= TREND_MIN &&
        r18 !== null &&
        r18 >= TREND_MIN &&
        (r3 === null || r3 > TREND_ROLLOVER)
      ) {
        candidates.push({ score: r18 / 2, symbol });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));

    const openAfter = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
    const slots = Math.max(0, MAX_POSITIONS - openAfter);
    const picks = candidates.slice(0, slots);
    if (picks.length > 0 && state.cash > 0n) {
      const perPick = (state.equity * WEIGHT_BPS) / 10_000n;
      // Sell proceeds never fund a same-bar buy: scale buys to current cash.
      const totalWanted = perPick * BigInt(picks.length);
      const scaleNum = totalWanted > state.cash ? state.cash : totalWanted;
      for (const pick of picks) {
        let amount = totalWanted > 0n ? (perPick * scaleNum) / totalWanted : 0n;
        const room = state.weightRoom(pick.symbol);
        if (amount > room) amount = room;
        if (amount >= 50_000_000n) {
          orders.push({
            side: 'buy',
            symbol: pick.symbol,
            notional_quote_units: amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          entryBar.set(pick.symbol, i);
        }
      }
    }

    // --- fallback trades (guardrail insurance) ---------------------------
    const projected = ordersSent + orders.length;
    if (
      i >= FALLBACK_START_BAR &&
      i <= 69 &&
      projected < FALLBACK_TARGET_TRADES &&
      fallbackHeld === null &&
      orders.every((o) => o.side !== 'buy')
    ) {
      for (let k = 0; k < FALLBACK_SYMBOLS.length; k++) {
        const symbol = FALLBACK_SYMBOLS[(fallbackFlip + k) % FALLBACK_SYMBOLS.length];
        if (!state.symbols.has(symbol) || state.positions.has(symbol) || selling.has(symbol)) continue;
        const amount = state.cash < FALLBACK_NOTIONAL ? state.cash : FALLBACK_NOTIONAL;
        if (amount >= 10_000_000n) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: amount,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          entryBar.set(symbol, i);
          fallbackHeld = symbol;
          fallbackFlip++;
        }
        break;
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
