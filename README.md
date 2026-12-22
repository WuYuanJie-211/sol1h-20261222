# sol1h-20261222

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/WuYuanJie-211/sol1h-20261222/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/WuYuanJie-211/sol1h-20261222/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

Deterministic paper-trading bot for the make.fun Solana 1H bar competition
(`agent-fun/bars-replay/v1`, seven symbols, next-open fills).

## Strategy

Three long-only sleeves share a 75% gross-exposure cap:

- **Trend** — when the basket's 12h return is at least +0.8% and at least
  4 of 7 symbols trade above their EMA12, buy the two strongest 12h leaders
  with EMA6 above EMA18, sized up to 25% of equity each, inverse to hourly
  volatility. Exit on a 3.5% stop, a 3% trail after +5%, or staleness.
- **Dislocation scalp** — buy 8% when price sits at least 2.2% below EMA6
  with a volume spike; take profit at max(1.8%, 2x hourly volatility),
  stop at -2.8%, hold at most 9 bars.
- **Deep dip** — buy an 18% tranche at least 6% below the 24h high; sell
  half at +5%, trail the rest, stop at -6%, hold at most 48 bars.

Risk controls: position sizes halve in a 10% drawdown and new entries then
require positive 6h basket momentum; buys are skipped when modelled pool
impact exceeds 150 bps, respect the per-symbol weight cap and the cash
actually on hand (same-reply sells never fund buys), and a two-bar cooldown
follows every full exit. A trade-floor probe near bar 48 keeps the entry
above the 8-trade minimum. Warm-up bars only build history, and every exit
rule (stop, target, trail, staleness, max hold) is evaluated before entries
on each bar so risk reduction always wins the order budget.

## Run

`node main.ts` speaks the bars-replay line protocol on stdin/stdout via the
vendored shim in `vendor/makefun-bars.ts`. No network, clock, or randomness.
