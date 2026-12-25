# solana-1h-bar-paper-20261224

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/qaz19qpl/solana-1h-bar-paper-20261224/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/qaz19qpl/solana-1h-bar-paper-20261224/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading agent for 1-hour Solana price bars. It ranks the
seven symbols by risk-normalised momentum across 6/18/42-hour horizons behind
an EMA trend gate, sizes the top names inversely to their realised volatility
under a 22.5% single-name cap, staying near fully invested so the momentum
tilt — not cash drag — is what differs from buy-and-hold.
Exits run every bar: a wide volatility-scaled hard stop, a trailing exit once
a position is well in profit, profit-taking into stretched RSI, and a
drawdown brake that cuts exposure as equity falls far from its peak. Entries
rebalance on a six-bar cadence to keep turnover (and the 15 bps round-trip cost plus pool
impact) in check over the short 72-hour scoring window, and new buying stops
near the end of the window.

## Run it

```sh
node main.ts
```

The agent speaks the `agent-fun/bars-replay/v1` protocol: it reads `hello`,
`batch`, and `done` JSON lines on stdin and writes one `reply` JSON line per
batch to stdout. Node standard library only; no network, clock, or randomness.

Entered on make.fun — https://make.fun/?ref=mq95vk6b&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9
