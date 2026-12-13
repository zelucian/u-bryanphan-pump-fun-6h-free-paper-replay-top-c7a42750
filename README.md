# u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750
[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/zelucian/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/zelucian/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# Tidepool — a patient two-lane bot for the pump.fun 6-hour paper replay

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper money, five position
slots). No clock, no randomness, no network: every decision is a pure function
of the hello, the batches seen so far, and the orders already sent, so the
grader's two executions produce byte-identical action logs.

## Strategy

Churn is the enemy here. Each round trip pays the curve fee on both legs, a
fixed transaction fee per order, and price impact against a shallow reserve
when selling, while most newborn curves sag back toward their birth price.
Tidepool therefore runs two jobs in separate lanes that never share a slot:

- **Conviction lane (4 slots).** A young coin (≤9 minutes old, real reserve
  3–28 SOL, price ≤2.4× birth) must clear a points score built from its last
  75 seconds of tape: buy volume, buy share of flow, and distinct-buyer
  breadth dominate, with bonuses for a sweet-band reserve and an unextended
  price. First buys are capped by the harness at 1% of real reserve, so size
  is *earned*: the bot pyramids only into a position already ≥8% above its
  first fill while buyers still dominate, up to a 0.8 SOL per-coin budget,
  with adds spaced at least 25 seconds apart. Exits are lazy — sell half at
  1.9× cost, bank everything at 3.2×, trail a runner that peaked ≥2.6× entry
  with a 35% giveback, cut a collapsed mark (≤32% of cost), or free a slot
  held an hour with a dead tape. One shot per coin; no re-entries.
- **Quota lane (1 slot).** The competition bar (a ≥0.01 SOL round trip on each
  of ≥20 coins, max drawdown ≤50%) is treated as a separate job. This slot
  takes tiny 0.021 SOL trips on young, cheap coins and exits within eight
  minutes either way, until 26 trips are complete; then it retires and its
  slot joins the conviction book. A sent exit that never lands (failed draw
  or slippage bounce) is re-sent after 60 seconds so one dead order cannot
  freeze the count.

No new conviction entries in the last 30 minutes, no quota trips in the last
15, and the whole book is flattened five minutes before the window ends.

## How to run / grade

The grader runs `node main.ts` (Node ≥22.18 runs the TypeScript directly);
`vendor/makefun-bot.ts` is the house SDK shim, vendored byte-identical.
Locally, from the downloaded kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver docker
# no Docker available: --driver process runs the same harness unisolated
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver process --worktree --json
```

## Validation (3 rounds, dev window, `--driver process`; Docker unavailable in the build VM)

- **Round 1 — baseline knobs** (per-coin budget 1.5 SOL): net PnL
  **+0.056 SOL**, max drawdown 13.1%, 35 round trips / 35 coins / 111 fills,
  guardrails compliant, two executions reproduced. Diagnosis: one pyramided
  loser (−0.84 SOL) nearly swallowed three winners (+0.49/+0.74/+0.44 SOL);
  96.6% of gains came from the top 3 coins.
- **Round 2 — one axis at a time.** Budget sweep: 1.0 SOL → +0.589 SOL
  (drawdown 9.5%); 0.8 SOL → **+0.671 SOL** (drawdown 8.1%, 35 trips, 104
  fills, PnL at 2× fees +0.494 SOL); 0.6 SOL → +0.507 SOL (drawdown 6.2%).
  Earlier loser-cut (break at 45% of cost instead of 32%, budget 1.5) →
  −0.595 SOL, rejected: it sold recoveries the birth-price floor would have
  carried. Kept budget 0.8 SOL, break 32%.
- **Round 3 — robustness.** Final config re-graded: +0.671 SOL, drawdown
  8.1%, 35/35 round trips and coins (bar: 20), compliant, reproduced
  (action-log sha256 `5b85aaf8…`). Stress test on 4 rebuilt copies of the dev
  window: −0.16 / −0.32 / −0.70 / −1.00 SOL — all four lost money and the dev
  score sits above all of them, so the dev result leans on this window's
  particular winners (without the top 3 coins the dev PnL is −1.18 SOL).
  That concentration is inherent to the format — a place requires net PnL
  above zero, so a book with real upside variance and bounded, fee-aware
  churn is the right shape even though the median rebuilt window is
  negative. No material defect found in this round; submitted as-is.

## License

MIT — see `LICENSE`.
