# Solana 1H Dip-Reversal + Strict-Trend Rotation

[![Competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![Rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/jehan771/sol-paper-1226/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![Reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/jehan771/sol-paper-1226/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-forward-72h`, ranked by net PnL) over FARTCOIN, JITOSOL, POPCAT, RAY,
SOL, WETH and WIF on 1-hour bars. Paper money only; no real funds traded.

## Strategy

Cash is the default position. Two entry modules share one risk shell:

- **Dip-reversal** — buy a symbol that is down at least 2.0% over 6 hours but
  has already bounced at least +0.3% over the last 3 hours. The bounce
  confirmation avoids catching a falling knife; the deepest dip ranks first.
- **Strict trend** — buy only when the median symbol is up at least +3.0% over
  18 hours, the symbol itself is up at least +3.0% over 18 hours, and it is not
  rolling over in the last 3 hours. This is uptrend-participation insurance that
  rarely fires in a falling market.

Risk shell: at most 4 open positions, 24.5% of equity each (under the 25%
weight cap), buys scaled to available cash. Exits are take-profit at +2.5%
versus average cost (fees included), stop-loss at -1.5%, and a time stop that
exits after 18 hours only if the position is down more than 0.5% — near-flat
positions are left to reach take-profit/stop-loss or the end-of-window flatten.
Late in the window, small 120 USDC fallback round trips guarantee the
minimum-trades guardrail if no setup ever fires.

The bot is fully deterministic (no clock, randomness, or environment reads), so
two executions produce byte-identical action logs.

## Run

Requires Node 22.18 or later (TypeScript runs as-is):

```sh
node main.ts
```

It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the
vendored SDK shim in `vendor/makefun-bars.ts` (copied verbatim from the
competition kit). Grade it locally with the kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

## License

MIT — see [LICENSE](LICENSE).
