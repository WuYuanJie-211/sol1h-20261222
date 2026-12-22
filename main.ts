// Solana 1H Bar Paper Sprint bot (bars-replay/v1).
//
// Three long-only sleeves over seven hourly symbols, decided on bar k and
// filled at bar k+1's open by the harness:
//   1. Trend   — when the basket's 12h return is at least +0.8% and at
//      least four of seven symbols sit above their EMA12, buy the two
//      strongest 12h leaders that also have EMA6 > EMA18, sized up to
//      25% of equity each, scaled down by inverse hourly volatility.
//      Exits: -3.5% stop, 3% trailing stop once up +5%, or staleness
//      (very old, or momentum rolled over with nothing to show).
//   2. Scalp   — a dislocation buy of 8% when price is at least 2.2%
//      below EMA6 on a volume spike. Take profit at max(1.8%, twice
//      hourly vol), stop at -2.8%, never hold more than 9 bars.
//   3. Deep dip — an 18% tranche at least 6% below the 24h high. Sell
//      half at +5%, trail the rest by 3% from its peak, stop at -6%,
//      never hold more than 48 bars.
// Risk overlays: 75% gross cap, 25% per-symbol cap, sizes halve in a
// 10% equity drawdown and fresh entries then also need positive 6h
// basket momentum, buys are skipped when modelled pool impact exceeds
// 150 bps, same-reply sells never fund buys, a 2-bar cooldown follows
// every full exit, and a small probe trade near bar 48 keeps the run
// above the 8-trade floor. Exits are evaluated before entries each bar.
// Everything is a pure function of the bars seen: no clock, no random.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

type Sleeve = 'trend' | 'scalp' | 'dip';
interface Held {
  sleeve: Sleeve;
  since: number; // seq of the buy decision
  peakPnl: number;
  halved: boolean;
}

const closes = new Map<string, number[]>();
const highs = new Map<string, number[]>();
const volumes = new Map<string, (number | null)[]>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let lastProbeSeq = -100;

function push(map: Map<string, number[]>, sym: string, v: number): void {
  const a = map.get(sym) ?? [];
  a.push(v);
  if (a.length > 400) a.shift();
  map.set(sym, a);
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let e = 0;
  for (let i = 0; i < period; i++) e += values[i]!;
  e /= period;
  for (let i = period; i < values.length; i++) e = values[i]! * k + e * (1 - k);
  return e;
}

function ret(sym: string, bars: number): number | null {
  const c = closes.get(sym);
  if (!c || c.length <= bars) return null;
  const then = c[c.length - 1 - bars]!;
  return then > 0 ? c[c.length - 1]! / then - 1 : null;
}

function hourlyVol(sym: string): number {
  const c = closes.get(sym) ?? [];
  const rs: number[] = [];
  for (let i = Math.max(1, c.length - 24); i < c.length; i++) {
    if (c[i - 1]! > 0) rs.push(Math.log(c[i]! / c[i - 1]!));
  }
  if (rs.length < 6) return 0.01;
  const mean = rs.reduce((s, r) => s + r, 0) / rs.length;
  const sd = Math.sqrt(rs.reduce((s, r) => s + (r - mean) ** 2, 0) / rs.length);
  return Math.max(sd, 0.001);
}

function basketReturn(bars: number): number | null {
  const rs: number[] = [];
  for (const s of SYMBOLS) {
    const r = ret(s, bars);
    if (r !== null) rs.push(r);
  }
  if (rs.length < 4) return null;
  return rs.reduce((a, b) => a + b, 0) / rs.length;
}

await runBars({
  onBatch(state, batch) {
    // Record history first (warm-up bars included; they only build state).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      push(closes, bar.symbol, Number(BigInt(bar.c)) / scale);
      push(highs, bar.symbol, Number(BigInt(bar.h)) / scale);
      const vols = volumes.get(bar.symbol) ?? [];
      vols.push(bar.v === null ? null : Number(BigInt(bar.v)) / 10 ** meta.qty_scale);
      if (vols.length > 400) vols.shift();
      volumes.set(bar.symbol, vols);
    }
    for (const f of batch.fills) if (f.status === 'filled') filledTrades++;

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    if (state.warmingUp || equity <= 0) return [];

    const seq = state.seq;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const sizeFactor = drawdown >= 0.1 ? 0.5 : 1;
    const basket6 = basketReturn(6);
    const entriesAllowed = drawdown < 0.1 || (basket6 !== null && basket6 > 0);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // ---- exits first -------------------------------------------------
    const exiting = new Set<string>();
    for (const [sym, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const meta = held.get(sym) ?? { sleeve: 'trend' as Sleeve, since: seq, peakPnl: 0, halved: false };
      held.set(sym, meta);
      const value = state.value(sym, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      if (pnl > meta.peakPnl) meta.peakPnl = pnl;
      const age = seq - meta.since;
      const c = closes.get(sym) ?? [];
      const e6 = ema(c, 6);
      const e18 = ema(c, 18);

      let sellQty: bigint | null = null;
      if (meta.sleeve === 'trend') {
        const stale = age >= 96 || (age >= 18 && e6 !== null && e18 !== null && e6 < e18 && pnl < 0.01);
        if (pnl <= -0.035 || (meta.peakPnl >= 0.05 && pnl <= meta.peakPnl - 0.03) || stale) sellQty = pos.qty;
      } else if (meta.sleeve === 'scalp') {
        const tp = Math.max(0.018, 2 * hourlyVol(sym));
        if (pnl >= tp || pnl <= -0.028 || age >= 9) sellQty = pos.qty;
      } else {
        // deep dip
        if (pnl <= -0.06 || age >= 48) sellQty = pos.qty;
        else if (!meta.halved && pnl >= 0.05) sellQty = pos.qty / 2n;
        else if (meta.halved && pnl <= meta.peakPnl - 0.03) sellQty = pos.qty;
      }

      if (sellQty !== null && sellQty > 0n && orders.length < maxOrders) {
        orders.push({ side: 'sell', symbol: sym, qty: sellQty, max_slippage_bps: 400 });
        if (sellQty >= pos.qty) {
          exiting.add(sym);
          held.delete(sym);
          // Full 2-bar cooldown: the exit fills next bar, and entries stay
          // blocked for that bar and the one after (tryBuy blocks while
          // cooldownUntil > seq), so the earliest re-entry is seq + 3.
          cooldownUntil.set(sym, seq + 3);
        } else {
          meta.halved = true;
        }
      }
    }
    // Drop metadata for positions the harness no longer reports.
    for (const sym of [...held.keys()]) {
      if (!state.positions.has(sym) && !exiting.has(sym)) held.delete(sym);
    }

    // ---- entries ------------------------------------------------------
    let gross = 0;
    for (const [sym, pos] of state.positions) {
      if (!exiting.has(sym)) gross += Number(state.value(sym, pos.qty));
    }
    let cashLeft = Number(state.cash); // sells this reply never fund buys
    const grossCap = 0.75 * equity;
    const perSymbolCap = 0.25 * equity;

    const tryBuy = (sym: string, frac: number, sleeve: Sleeve): boolean => {
      if (orders.length >= maxOrders) return false;
      if (state.positions.has(sym) || exiting.has(sym)) return false;
      if ((cooldownUntil.get(sym) ?? -1) > seq) return false;
      const existing = 0; // one position per symbol; held names are skipped above
      let amount = Math.min(frac * equity, perSymbolCap - existing, grossCap - gross, cashLeft * 0.99);
      const room = Number(state.weightRoom(sym));
      amount = Math.min(amount, room);
      if (!(amount > 0)) return false;
      const amountBig = BigInt(Math.floor(amount));
      if (amountBig < minNotional) return false;
      const impact = state.impactBps(sym, amountBig);
      if (impact !== null && impact > 150n) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: amountBig, max_slippage_bps: 300 });
      gross += amount;
      cashLeft -= amount;
      held.set(sym, { sleeve, since: seq, peakPnl: 0, halved: false });
      return true;
    };

    if (entriesAllowed) {
      // Trend sleeve.
      const basket12 = basketReturn(12);
      let breadth = 0;
      for (const s of SYMBOLS) {
        const c = closes.get(s) ?? [];
        const e12 = ema(c, 12);
        if (e12 !== null && c.length > 0 && c[c.length - 1]! > e12) breadth++;
      }
      if (basket12 !== null && basket12 >= 0.008 && breadth >= 4) {
        const leaders = SYMBOLS
          .map((s) => ({ s, r12: ret(s, 12) }))
          .filter((x): x is { s: string; r12: number } => x.r12 !== null)
          .sort((a, b) => b.r12 - a.r12);
        let bought = 0;
        for (const { s } of leaders) {
          if (bought >= 2) break;
          const c = closes.get(s) ?? [];
          const e6 = ema(c, 6);
          const e18 = ema(c, 18);
          if (e6 === null || e18 === null || e6 <= e18) continue;
          const invVolScale = Math.min(1, Math.max(0.4, 0.01 / hourlyVol(s)));
          if (tryBuy(s, 0.25 * invVolScale * sizeFactor, 'trend')) bought++;
        }
      }

      // Deep-dip sleeve: deepest qualifying dip only, one per bar.
      let dipSym: string | null = null;
      let dipDepth = 0;
      for (const s of SYMBOLS) {
        const c = closes.get(s) ?? [];
        const h = highs.get(s) ?? [];
        if (c.length < 24 || h.length < 24) continue;
        const high24 = Math.max(...h.slice(-24));
        const depth = high24 > 0 ? 1 - c[c.length - 1]! / high24 : 0;
        if (depth >= 0.06 && depth > dipDepth) {
          dipDepth = depth;
          dipSym = s;
        }
      }
      if (dipSym !== null) tryBuy(dipSym, 0.18 * sizeFactor, 'dip');

      // Dislocation scalp: up to two per bar, deepest first.
      const scalps: { s: string; gap: number }[] = [];
      for (const s of SYMBOLS) {
        const c = closes.get(s) ?? [];
        if (c.length < 25) continue;
        const e6 = ema(c, 6);
        if (e6 === null || e6 <= 0) continue;
        const gap = 1 - c[c.length - 1]! / e6;
        if (gap < 0.022) continue;
        const vols = volumes.get(s) ?? [];
        const lastVol = vols[vols.length - 1] ?? null;
        const prior = vols.slice(-25, -1).filter((v): v is number => v !== null);
        const spike = lastVol === null || prior.length < 8
          ? true // no usable volume feed: do not block the sleeve on it
          : lastVol >= 1.8 * (prior.reduce((a, b) => a + b, 0) / prior.length);
        if (spike) scalps.push({ s, gap });
      }
      scalps.sort((a, b) => b.gap - a.gap);
      let scalpBuys = 0;
      for (const { s } of scalps) {
        if (scalpBuys >= 2) break;
        if (tryBuy(s, 0.08 * sizeFactor, 'scalp')) scalpBuys++;
      }
    }

    // Trade-floor probe: from scored bar 48, if fills are short of the
    // 8-trade floor, take a small scalp-tagged position in the strongest
    // 6h name not already held; its exit rules close the round trip.
    const scoredBar = seq - state.warmupBars;
    if (scoredBar >= 48 && filledTrades < 8 && seq - lastProbeSeq >= 6 && orders.length < maxOrders) {
      const ranked = SYMBOLS
        .map((s) => ({ s, r6: ret(s, 6) ?? -Infinity }))
        .sort((a, b) => b.r6 - a.r6);
      for (const { s } of ranked) {
        if (tryBuy(s, 0.05 * sizeFactor, 'scalp')) {
          lastProbeSeq = seq;
          break;
        }
      }
    }

    return orders;
  },
});
