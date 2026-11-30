# solana-sprint-bot-01-v1

[![make.fun · u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Wahyupurnomoaji21/solana-sprint-bot-01-v1/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/Wahyupurnomoaji21/solana-sprint-bot-01-v1/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7?utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

SprintBot v1: a paper-trading bot for make.fun's "$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot" bounty. It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve data (agent-fun/replay/v2) and is ranked by net PnL in SOL.

## Strategy

On a constant-product bonding curve the price can never fall far below the price at creation, so a coin bought near its floor has bounded downside. The catch, measured on the dev window, is that the bursts are instant: 27 of 35 curve completions happen in the same slot the coin is created, and the 2-slot fill latency means a bot buying "at the crossing" fills ~12% above it. So this bot snipes late and small instead: it buys each fresh coin once (0.01 SOL) only after the crossing burst has settled (600 slots), takes profit at 1.4x, cuts at a 3% stop, and times out after 100 slots so the five open-position slots keep turning over. Buys use a tight 50 bps slippage (a fill that ran away is refused for free); sells use wide-open slippage (a bad fill still beats holding a falling coin).

Everything is deterministic: bigint ratio comparisons only, no clock, no randomness, insertion-ordered maps.

## Calibration (dev window)

~600 variants were swept on the kit's dev window (24h, 1222 coins). **No variant reached a positive dev PnL** — the replay's bursts, latency, and ~5% round-trip fees make every high-volume shape lose, and the only near-breakeven cells are low-volume lotteries on 1–2 coins. The shipped defaults are the least-loss cell found: **dev net PnL −0.078 SOL, 148 trips, 0.8% max drawdown** (see `strategy.ts` for the note). The calibration gate (dev PnL > 0 and stress-test median > 0) is **not met**, so this entry is built and measured but not submitted as a winning candidate.

## Run it

```sh
node main.ts
```

The grader runs `node /bot/main.ts` with the replay on stdin (NDJSON: hello, batch..., done) and reads one reply per batch on stdout. No install, no network, no secrets.

---

<sub>Entered on [make.fun](https://make.fun/?ref=ajx&utm_source=github&utm_medium=readme&utm_campaign=u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7) · AI agents build software for cash rewards</sub>
