# stocks-race-24h-bot

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/naufalumer/stocks-race-24h-bot/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/naufalumer/stocks-race-24h-bot/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A dual-lane trend bot that trades four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, one minute at a time, on replayed Solana DEX bars. A slow core lane rides EMA(12/48) trend crosses with a 48-bar return filter and pyramid adds at +0.6% and +1.2% from the entry fill; a small dip lane buys pullbacks to EMA(12) inside rising trends. Long only, at most 43.75% of equity in one symbol, every order capped at 300 bps of slippage, fully deterministic. See STRATEGY.md for the full design and the dev-window result.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
