# Pump.fun 6H Paper Sprint: Cash-Default Early Momentum

[![Make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/Jhoni1098/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL on 10 SOL of paper capital). Paper money
only; no real funds are traded.

## Strategy

Cash is the default state. Every round trip starts roughly 2.5-3% underwater (about
1.25% curve fee each way, plus tx fees, plus 2-slot fill latency), and holding cash
scores exactly 0, so the bot only trades when the tape argues for it:

- **Main positions (max 3, 0.045-0.09 SOL each).** Young coins only, with broad and
  accelerating demand: at least 9 distinct buyers overall and 5 in the recent
  800-slot window, recent net inflow of at least 0.45 SOL, sell share under 34%,
  no single buyer over 45% of recent buy flow, and recent flow still running at
  least 55% of the prior window's rate. Price must be 1.22x-3.6x its launch price
  and real SOL reserve 4.5-38 SOL, which also keeps stakes inside the 1%-of-reserve
  per-batch size cap. One entry per coin, ever; at most one new main entry per batch,
  the best-scoring candidate.
- **Mechanical exits.** Stop loss at 78% of cost (realizable value into the curve,
  net of fees), take profit at 162%, a trailing exit that arms at 132% and sells on
  an 18% give-back from peak, a flow-fade exit when sellers take over the tape, and
  a 9,000-slot time stop for positions that are not clearly winning.
- **Guardrail pacing.** The competition requires a round trip of at least 0.01 SOL
  on at least 20 distinct coins. If completed plus in-flight round trips fall behind
  a schedule that finishes by about 42,000 elapsed slots, the bot places tiny
  0.011 SOL probes on the most liquid untouched coins still trading, and sells them
  again after about 30 slots. Probes are a compliance cost kept as cheap as
  possible; on a lively tape, main trades may cover the bar with few or no probes.

The bot is a pure function of the batches it receives: no clock, no network, no
randomness, all windows measured in slots, ties broken by mint address. Two
executions of the same replay produce identical orders. `main.ts` carries the full
reasoning and parameter choices in comments.

## Run

The grader runs the entry as `node /bot/main.ts` (Node 22.18+ runs the TypeScript
as-is; the vendored SDK shim in `vendor/makefun-bot.ts` speaks the
`agent-fun/replay/v2` protocol on stdin/stdout). Locally, with the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver docker --bundle <transcripts.tar.gz>
```

## License

MIT. See [LICENSE](LICENSE).
