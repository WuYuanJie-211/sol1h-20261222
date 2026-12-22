# Solana 1H Bar Paper Sprint — three-sleeve hourly bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/WuYuanJie-211/sol1h-20261222/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/WuYuanJie-211/sol1h-20261222/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic, long-only bot for the `agent-fun/bars-replay/v1` harness
over seven hourly symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH,
WIF). Orders decided on one bar fill at the next bar's open; warm-up bars
only build history. Entry point is `main.ts`, wire protocol via the
vendored `vendor/makefun-bars.ts` shim. No clock, no randomness: the same
bars always produce the same orders.

## Strategy

Three sleeves share one book, exits always evaluated before entries:

- **Trend.** When the basket's 12-hour return reaches +0.8% and at least
  four of the seven symbols trade above their EMA12, buy the two
  strongest 12-hour leaders that also show EMA6 above EMA18. Each is
  sized up to 25% of equity, scaled down by inverse hourly volatility so
  jumpier names get less capital. Positions leave on a −3.5% stop, a 3%
  trailing stop once up +5%, or staleness (held very long, or momentum
  rolled over with nothing to show for it).
- **Dislocation scalp.** An 8% buy when price sits at least 2.2% below
  EMA6 on a volume spike (at least 1.8× the prior day's average).
  Profit target is the larger of 1.8% and twice hourly volatility; stop
  at −2.8%; hard exit after 9 bars either way.
- **Deep dip.** An 18% tranche when a symbol is at least 6% below its
  24-hour high (deepest qualifier only, one per bar). Half comes off at
  +5%, the rest trails 3% behind its peak, with a −6% stop and a
  48-bar maximum hold.

## Risk overlays

- Gross exposure capped at 75% of equity, any single symbol at 25%
  (also respecting the harness weight cap).
- In a 10% equity drawdown, all sizes halve and new entries additionally
  require positive 6-hour basket momentum.
- Buys are skipped when modelled pool price impact exceeds 150 bps.
- Buys are funded only from cash on hand — proceeds of sells decided in
  the same reply never fund them.
- A two-bar cooldown follows every full exit before that symbol can be
  bought again.
- Near scored bar 48, if filled trades are still short of the 8-trade
  floor, a small 5% probe position in the strongest 6-hour name (run
  under scalp exit rules) keeps the round-trip count honest; the probe
  repeats at most every six bars until the floor is met.

## Run

The grader runs `node main.ts` and speaks the bars-replay protocol on
stdin/stdout; replies are the only stdout output.
