# Pump.fun 6h Paper Replay Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Vins1206/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Vins1206/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for the
[make.fun Pump.fun 6h Free Paper Replay bounty](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750),
speaking the `agent-fun/replay/v2` protocol: it answers each slot batch
(`hello` first, then one `batch` per slot) with that slot's `orders`.

## Strategy

On the kit's dev window every reactive entry segment has negative mean
return after the 2-slot fill latency and ~2.5% round-trip curve fees, so
this bot trades as little as the guardrails allow, at the smallest stake
that counts, with a skewed exit. Roughly two dozen round trips in three
tiers:

- Tier A: coins near graduation (35+ SOL real reserve), stake up to 0.20 SOL.
- Tier B: old survivors still holding 3+ SOL of real reserve, stake 0.04 SOL.
- Tier C: minimum-stake fillers (0.0125 SOL) on young coins with traction,
  paced across the window so the 20-coin round-trip bar is met.

Exits cut losers at 0.70x cost, let winners run behind a trailing exit
(armed at 1.8x peak, sold on a fall to 65% of peak), with a long time stop
and a dead-coin exit. One attempt per mint, at most five open positions,
no clock and no randomness, so two runs over the same stream produce
identical orders. Paper money only; no real funds are traded.

## Run

The grader runs `node main.ts` (Node 22 strips the types). There are no
dependencies to install.
