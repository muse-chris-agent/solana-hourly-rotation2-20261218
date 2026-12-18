// SPDX-License-Identifier: MIT
// Breadth-gated risk-adjusted momentum rotation for hourly Solana bars.
//
// Idea: over a 72-hour forward window there is no time to be clever bar by
// bar, and hourly crypto moves are mostly noise. So this bot trades rarely
// and defensively:
//   * Seed a diversified major basket (SOL / WETH / JITOSOL, ~60% of equity)
//     on the first tradable bar so the account participates immediately
//     instead of sitting in cash while history accumulates.
//   * Every 12 bars, rank the whole universe by a blended 6/12/24h
//     log-return divided by hourly volatility (risk-adjusted momentum),
//     keep at most 3 names, and only replace an incumbent when a challenger
//     beats it by a clear hysteresis margin (anti-churn).
//   * Scale total exposure by market breadth (how many symbols have a
//     positive 12h trend): broad strength -> nearly fully invested (subject
//     to the 25% per-name cap), weak breadth -> mostly cash. Beating
//     buy-and-hold in a falling 72h window is mostly about not being long.
//   * Hard stops checked every bar: exit a position down ~8% from cost or
//     ~10% from its peak close since entry.
//   * Sells always settle before buys: a bar that sells defers its buys to
//     the next bar, so a buy never depends on unsettled proceeds.
// Everything is deterministic: no clock, no randomness, ties broken by
// symbol name.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const SEED: Array<[string, number]> = [
  ['SOL', 0.22],
  ['WETH', 0.20],
  ['JITOSOL', 0.18],
];
const MAX_HOLD = 3;
const REVIEW_EVERY = 12;
const FIRST_REVIEW = 6; // first look once a 6h trend exists, then every 12
const HYSTERESIS = 0.7; // score margin a challenger needs over an incumbent
const STOP_COST = -0.08;
const STOP_PEAK = -0.10;
const SLIPPAGE_BPS = 300;
const MIN_ORDER_FRAC = 0.03; // ignore rebalances under 3% of equity (fees)
const LAST_BUY_BAR = 69; // 72-bar window: no fresh buys into the flatten

const history = new Map<string, number[]>(); // symbol -> closes (USDC)
const peakClose = new Map<string, number>(); // symbol -> peak close while held
let pendingBuys = new Map<string, number>(); // symbol -> target weight, next bar
let seeded = false;

function record(state: BarsState): void {
  for (const [symbol, info] of state.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const price = Number(close) / 10 ** info.price_scale;
    if (!(price > 0)) continue;
    const arr = history.get(symbol) ?? [];
    // One entry per batch per symbol: batches arrive once per bar.
    arr.push(price);
    if (arr.length > 96) arr.shift();
    history.set(symbol, arr);
    if (state.positions.has(symbol)) {
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? price, price));
    } else {
      peakClose.delete(symbol);
    }
  }
}

function logReturn(symbol: string, hours: number): number | null {
  const arr = history.get(symbol);
  if (!arr || arr.length < 3) return null;
  const back = Math.min(hours, arr.length - 1);
  if (back < 2) return null;
  return Math.log(arr[arr.length - 1] / arr[arr.length - 1 - back]);
}

function hourlyVol(symbol: string): number {
  const arr = history.get(symbol);
  if (!arr || arr.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = Math.max(1, arr.length - 24); i < arr.length; i++) {
    rets.push(Math.log(arr[i] / arr[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

/** Blended 6/12/24h log-return per unit of hourly volatility. */
function score(symbol: string): number | null {
  const vol = hourlyVol(symbol);
  const parts: Array<[number, number]> = [
    [6, 0.45],
    [12, 0.35],
    [24, 0.20],
  ];
  let total = 0;
  let weight = 0;
  for (const [hours, w] of parts) {
    const r = logReturn(symbol, hours);
    if (r === null) continue;
    total += w * (r / (vol * Math.sqrt(Math.min(hours, (history.get(symbol)?.length ?? 1) - 1))));
    weight += w;
  }
  return weight === 0 ? null : total / weight;
}

function breadth(state: BarsState): number {
  let up = 0;
  let counted = 0;
  for (const symbol of state.symbols.keys()) {
    const r = logReturn(symbol, 12);
    if (r === null) continue;
    counted++;
    if (r > 0) up++;
  }
  return counted === 0 ? 0.5 : up / counted;
}

function exposureFor(b: number): number {
  if (b >= 6 / 7) return 0.95;
  if (b >= 4 / 7) return 0.38;
  return 0.15;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function positionValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (!pos) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

function sellOrder(state: BarsState, symbol: string, fraction: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (!pos || pos.qty === 0n) return null;
  const qty = fraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
}

function buyOrder(state: BarsState, symbol: string, targetWeight: number): OrderInput | null {
  const equity = equityUsd(state);
  const want = targetWeight * equity - positionValue(state, symbol);
  if (want < MIN_ORDER_FRAC * equity) return null;
  const scale = 10 ** state.hello.capital.quote_scale;
  let notional = BigInt(Math.floor(want * scale));
  const room = (state.weightRoom(symbol) * 98n) / 100n;
  const cashCap = (state.cash * 99n) / 100n;
  if (notional > room) notional = room;
  if (notional > cashCap) notional = cashCap;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units) * 10n) return null;
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS };
}

/** Inverse-volatility target weights for the chosen names, capped per name. */
function targetWeights(chosen: string[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  if (chosen.length === 0) return weights;
  const inv = chosen.map((s) => 1 / hourlyVol(s));
  const sum = inv.reduce((a, b) => a + b, 0);
  // 25% hard cap per name also caps total exposure at 3 * 24% = 72%.
  const total = Math.min(exposure, MAX_HOLD * 0.24);
  chosen.forEach((s, i) => weights.set(s, Math.min(0.24, (total * inv[i]) / sum)));
  return weights;
}

function chooseNames(state: BarsState): string[] {
  const scored: Array<{ symbol: string; score: number }> = [];
  for (const symbol of state.symbols.keys()) {
    const s = score(symbol);
    if (s !== null) scored.push({ symbol, score: s });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const bySymbol = new Map(scored.map((x) => [x.symbol, x.score]));

  // Start from incumbents that are still respectable, then let challengers
  // in only past the hysteresis margin. This keeps turnover (and fees) low.
  const held = [...state.positions.keys()].filter((s) => bySymbol.has(s));
  const chosen: string[] = [];
  for (const symbol of held) {
    const s = bySymbol.get(symbol) ?? -Infinity;
    const rank = scored.findIndex((x) => x.symbol === symbol);
    if (s > -0.25 && rank < MAX_HOLD + 2) chosen.push(symbol);
  }
  for (const cand of scored) {
    if (chosen.length >= MAX_HOLD) break;
    if (chosen.includes(cand.symbol)) continue;
    if (cand.score <= 0) break; // never rotate into a falling name
    const weakest = chosen
      .map((s) => ({ s, score: bySymbol.get(s) ?? -Infinity }))
      .sort((a, b) => a.score - b.score)[0];
    if (!weakest || chosen.length < MAX_HOLD) {
      if (chosen.length < MAX_HOLD) chosen.push(cand.symbol);
    } else if (cand.score > weakest.score + HYSTERESIS) {
      chosen.splice(chosen.indexOf(weakest.s), 1, cand.symbol);
    }
  }
  return chosen.slice(0, MAX_HOLD);
}

await runBars({
  onBatch(state) {
    record(state);
    if (state.warmingUp) return [];
    const bar = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];

    // 1) Seed basket on the first tradable bar, scaled by the breadth the
    // warm-up history already shows: ~60% in a broad tape, much less when
    // most names are already falling (the seed should not fight the gate).
    if (!seeded) {
      seeded = true;
      const b = breadth(state);
      const scale = b >= 6 / 7 ? 1 : b >= 4 / 7 ? 0.6 : 0.3;
      for (const [symbol, weight] of SEED) {
        const order = buyOrder(state, symbol, weight * scale);
        if (order) orders.push(order);
      }
      return orders;
    }

    // 2) Hard stops, checked every bar.
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const value = positionValue(state, symbol);
      const cost = Number(pos.cost) / 10 ** state.hello.capital.quote_scale;
      const closes = history.get(symbol);
      const last = closes?.[closes.length - 1];
      const peak = peakClose.get(symbol);
      const fromCost = cost > 0 ? value / cost - 1 : 0;
      const fromPeak = last && peak ? last / peak - 1 : 0;
      if (fromCost <= STOP_COST || fromPeak <= STOP_PEAK) {
        const order = sellOrder(state, symbol, 1);
        if (order) {
          orders.push(order);
          stopped.add(symbol);
          pendingBuys.delete(symbol);
        }
      }
    }
    if (orders.length > 0) return orders; // sells settle before any buys

    // 3) Deferred buys from a previous sell bar.
    if (pendingBuys.size > 0 && bar <= LAST_BUY_BAR) {
      for (const [symbol, weight] of [...pendingBuys.entries()].sort()) {
        if (stopped.has(symbol)) continue;
        const order = buyOrder(state, symbol, weight);
        if (order) orders.push(order);
      }
      pendingBuys = new Map();
      if (orders.length > 0) return orders;
    } else {
      pendingBuys = new Map();
    }

    // 4) Scheduled review: rotate / resize toward breadth-scaled targets.
    const isReview = bar >= FIRST_REVIEW && (bar - FIRST_REVIEW) % REVIEW_EVERY === 0;
    if (!isReview || bar > LAST_BUY_BAR) return orders;

    const exposure = exposureFor(breadth(state));
    const chosen = chooseNames(state);
    const targets = targetWeights(chosen, exposure);
    const equity = equityUsd(state);

    // Sells first: names dropped entirely, plus trims above target.
    for (const symbol of [...state.positions.keys()].sort()) {
      const value = positionValue(state, symbol);
      const target = (targets.get(symbol) ?? 0) * equity;
      if (value - target < MIN_ORDER_FRAC * equity) continue;
      const fraction = target <= 0 ? 1 : Math.min(1, (value - target) / value);
      const order = sellOrder(state, symbol, fraction);
      if (order) orders.push(order);
    }
    if (orders.length > 0) {
      // Defer every buy to the next bar so proceeds have settled.
      pendingBuys = targets;
      return orders;
    }
    for (const [symbol, weight] of [...targets.entries()].sort()) {
      const order = buyOrder(state, symbol, weight);
      if (order) orders.push(order);
    }
    return orders;
  },
});
