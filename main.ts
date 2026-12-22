// Hybrid scalp + trend bot for agent-fun/bars-replay/v1 (1h bars, long only).
// Three sleeves share one risk budget: (A) basket-confirmed trend leaders,
// (B) volume-backed dislocation scalps, (C) deep-dip tranches. Deterministic:
// no clock, no randomness, no environment reads; all state from batches.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

type Sleeve = 'trend' | 'scalp' | 'dip' | 'floor';
interface Meta { sleeve: Sleeve; entrySeq: number; entry: number; peak: number; tp: number; half: boolean }
interface Series { closes: number[]; highs: number[]; vols: number[] }

const hist = new Map<string, Series>();
const meta = new Map<string, Meta>();
const pending = new Map<string, { sleeve: Sleeve; tp: number; seq: number }>();
const cooldown = new Map<string, number>();
let peakEquity = 0;
let ordersPlaced = 0;

function ema(xs: number[], span: number): number {
  if (!xs.length) return 0;
  const k = 2 / (span + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e += k * (xs[i] - e);
  return e;
}
function ret(xs: number[], bars: number): number {
  if (xs.length <= bars) return 0;
  const a = xs[xs.length - 1 - bars];
  return a > 0 ? xs[xs.length - 1] / a - 1 : 0;
}
function volOf(xs: number[]): number {
  const r: number[] = [];
  for (let i = Math.max(1, xs.length - 24); i < xs.length; i++) if (xs[i - 1] > 0) r.push(Math.log(xs[i] / xs[i - 1]));
  if (r.length < 4) return 0.01;
  const m = r.reduce((s, x) => s + x, 0) / r.length;
  return Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / r.length) || 0.01;
}
function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

await runBars({
  onBatch(state: BarsState, batch: { bars: { symbol: string; h: string; c: string; v: string | null }[] }): OrderInput[] {
    for (const b of batch.bars) {
      const info = state.symbols.get(b.symbol);
      if (!info) continue;
      const scale = 10 ** info.price_scale;
      let s = hist.get(b.symbol);
      if (!s) { s = { closes: [], highs: [], vols: [] }; hist.set(b.symbol, s); }
      s.closes.push(Number(b.c) / scale);
      s.highs.push(Number(b.h) / scale);
      s.vols.push(b.v === null ? 0 : Number(b.v) / 10 ** info.qty_scale);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity > peakEquity) peakEquity = equity;
    const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const scored = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const symbols = [...state.symbols.keys()].filter((s) => (hist.get(s)?.closes.length ?? 0) >= 8);
    const price = (s: string) => hist.get(s)!.closes.at(-1)!;

    // Adopt filled positions into sleeve metadata (entry from average cost).
    for (const [sym, pos] of state.positions) {
      if (!meta.has(sym) && pos.qty > 0n) {
        const info = state.symbols.get(sym)!;
        const qty = Number(pos.qty) / 10 ** info.qty_scale;
        const entry = qty > 0 ? Number(pos.cost) / 1e6 / qty : price(sym);
        const p = pending.get(sym);
        meta.set(sym, { sleeve: p?.sleeve ?? 'trend', entrySeq: p?.seq ?? state.seq, entry, peak: Math.max(entry, price(sym)), tp: p?.tp ?? 0.05, half: false });
        pending.delete(sym);
      }
    }
    for (const sym of [...meta.keys()]) if (!state.positions.has(sym)) meta.delete(sym);
    for (const [sym, p] of [...pending]) if (state.seq - p.seq > 2) pending.delete(sym);

    // ---- Exits first: stops, targets, trails, staleness.
    const selling = new Set<string>();
    for (const [sym, pos] of state.positions) {
      const m = meta.get(sym);
      if (!m || pos.qty === 0n) continue;
      const px = price(sym);
      if (px > m.peak) m.peak = px;
      const pnl = m.entry > 0 ? px / m.entry - 1 : 0;
      const age = state.seq - m.entrySeq;
      let frac = 0;
      if (m.sleeve === 'trend') {
        if (pnl <= -0.035) frac = 1;
        else if (m.peak / m.entry - 1 >= 0.05 && px <= m.peak * 0.97) frac = 1;
        else if (age >= 12 && pnl < 0.02) frac = 1;
        else if (age >= 24) frac = 1;
      } else if (m.sleeve === 'scalp' || m.sleeve === 'floor') {
        if (pnl <= -0.028) frac = 1;
        else if (age >= 3 && pnl >= m.tp) frac = 1;
        else if (age >= (m.sleeve === 'floor' ? 6 : 9)) frac = 1;
      } else { // dip
        if (pnl <= -0.06) frac = 1;
        else if (!m.half && pnl >= 0.05) { frac = 0.5; m.half = true; }
        else if (m.half && px <= m.peak * 0.97 && pnl > 0) frac = 1;
        else if (age >= 48) frac = 1;
      }
      if (frac > 0) {
        const qty = frac >= 1 ? pos.qty : pos.qty / 2n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: 500 });
          selling.add(sym);
          if (frac >= 1) { meta.delete(sym); cooldown.set(sym, state.seq + 2); }
        }
      }
    }

    // ---- Entries under a 75% gross cap; halve size in a 10% drawdown and
    // then only re-enter when 6h basket momentum is positive again.
    const basketRet = (bars: number) => symbols.length
      ? symbols.reduce((s, x) => s + ret(hist.get(x)!.closes, bars), 0) / symbols.length : 0;
    const throttle = dd >= 0.10 ? 0.5 : 1;
    if (dd >= 0.10 && basketRet(6) <= 0) { ordersPlaced += orders.length; return orders; }
    let gross = equity > 0 ? (equity - cash) / equity : 0;
    let cashLeft = cash; // sells in this reply never fund its buys
    const held = new Set([...state.positions.keys(), ...pending.keys(), ...selling]);
    const buy = (sym: string, fracOfEquity: number, sleeve: Sleeve, tp: number): boolean => {
      if (held.has(sym) || orders.length >= 6) return false;
      if ((cooldown.get(sym) ?? -1) >= state.seq) return false;
      const room = Math.min(fracOfEquity * throttle, 0.75 - gross);
      if (room < 0.03) return false;
      let notional = Math.min(room * equity, cashLeft * 0.98);
      const weightRoom = Number(state.weightRoom(sym)) / 1e6;
      notional = Math.min(notional, weightRoom * 0.99);
      const minNotional = Number(state.hello.fees.min_notional_quote_units) / 1e6;
      if (notional < Math.max(50, minNotional * 1.05)) return false;
      const impact = state.impactBps(sym, BigInt(Math.floor(notional * 1e6)));
      if (impact !== null && impact > 150n) return false;
      orders.push({ side: 'buy', symbol: sym, notional_quote_units: BigInt(Math.floor(notional * 1e6)), max_slippage_bps: 300 });
      pending.set(sym, { sleeve, tp, seq: state.seq });
      held.add(sym);
      gross += notional / equity;
      cashLeft -= notional;
      return true;
    };

    // Sleeve A: basket trend confirmation, then the two strongest leaders.
    const breadth = symbols.filter((s) => price(s) > ema(hist.get(s)!.closes, 12)).length;
    if (symbols.length >= 5 && basketRet(12) >= 0.008 && breadth >= 4) {
      const vols = symbols.map((s) => volOf(hist.get(s)!.closes));
      const medVol = median(vols) || 0.01;
      const leaders = symbols
        .filter((s) => ema(hist.get(s)!.closes, 6) > ema(hist.get(s)!.closes, 18))
        .sort((a, b) => ret(hist.get(b)!.closes, 12) - ret(hist.get(a)!.closes, 12))
        .slice(0, 2);
      for (const s of leaders) {
        const sized = Math.max(0.12, Math.min(0.25, 0.25 * medVol / volOf(hist.get(s)!.closes)));
        buy(s, sized, 'trend', 0.05);
      }
    }
    // Sleeve B: dislocation scalp, volume spike required when volume exists.
    for (const s of symbols) {
      const h = hist.get(s)!;
      const e6 = ema(h.closes, 6);
      if (price(s) > e6 * 0.978 || ret(h.closes, 3) < -0.08) continue;
      const recentVol = h.vols.at(-1) ?? 0;
      const baseVol = median(h.vols.slice(-25, -1).filter((v) => v > 0));
      if (baseVol > 0 && recentVol < 1.15 * baseVol) continue;
      buy(s, 0.08, 'scalp', Math.max(0.018, 2 * volOf(h.closes)));
    }
    // Sleeve C: deep dip below the 24h high, one 18% tranche per symbol.
    for (const s of symbols) {
      const h = hist.get(s)!;
      const high24 = Math.max(...h.highs.slice(-24));
      if (high24 > 0 && price(s) <= high24 * 0.94 && ret(h.closes, 6) > -0.10) buy(s, 0.18, 'dip', 0.05);
    }
    // Trade floor: by scored bar 48, ensure the 8-trade minimum is reachable
    // with small momentum probes that exit on the scalp rules.
    if (scored >= 48 && ordersPlaced + orders.length < 10) {
      const ranked = [...symbols].sort((a, b) => ret(hist.get(b)!.closes, 6) - ret(hist.get(a)!.closes, 6));
      for (const s of ranked) {
        if (ordersPlaced + orders.length >= 10) break;
        buy(s, 0.05, 'floor', 0.015);
      }
    }
    ordersPlaced += orders.length;
    return orders;
  },
});
