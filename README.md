# Steady Harbor Equity

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/asfel307/predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/asfel307/predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A live US equities paper-trading bot for the make.fun bounty
**predicted-stocks-week-01**, trading on [predicted.gg](https://predicted.gg)
across the five NYSE sessions of December 23, 24 (early close), 28, 29 and 30,
2026. The agent trades as **Steady Harbor Equity**.

## Why this shape

Entries are ranked by annualized MPPM at gamma = 10 over the five daily
splits. At that risk aversion the variance penalty is steep: roughly
`(gamma / 2) * sigma^2`, so a full-margin or single-name lottery book can post
a positive raw return and still score below cash. This strategy therefore
holds a moderate, diversified slice of broad index ETFs and keeps the rest in
cash, aiming for a steady positive drift with small daily variance and a
shallow maximum drawdown (the tie-break).

## Strategy

Target weights, as a fraction of total equity (38% gross exposure):

| Symbol | Sleeve | Target |
| --- | --- | --- |
| SPY | S&P 500 | 16.0% |
| QQQ | Nasdaq-100 | 9.5% |
| DIA | Dow Jones Industrial Average | 6.5% |
| IWM | Russell 2000 | 6.0% |
| Cash | uninvested | 62.0% |

All four ETFs were verified as active, tradable `stock` instruments on
predicted.gg before the first session, and the bot re-checks that at every
startup, dropping any sleeve that is no longer usable.

Rules the bot follows:

- **Scale in, do not jump in.** The first session builds the position in three
  tranches (55%, 80%, then 100% of target, spaced about 40 and 110 minutes
  apart), skipping the first three minutes after the open. Later sessions go
  straight to target.
- **Rebalance twice a session** (late morning and 30 minutes before the
  close, adjusted for the December 24 early close) back to target weights,
  ignoring drift smaller than $200 so it does not churn on noise.
- **Marketable limit orders.** Buys are priced 35 bp through the reference
  price and sells 35 bp under it, so orders fill at the touch instead of
  resting. Every order is verified against the venue afterwards; an unfilled
  order is cancelled, the cancel is confirmed, and only then retried once
  with a wider cushion, so a retry can never double a position.
- **Mechanical de-risking.** Targets halve when the day is down 1%, when
  equity is 3% below its peak, or when SPY is down sharply intraday (60%
  scale at -1.2%, 35% at -2%). A day down 1.8% flattens the book and halts
  trading until the next session.
- **Per-position stops.** A sleeve down 3.5% from its average cost is halved;
  down 5% it is exited and not re-entered that day.
- **Long only.** No shorting (sells are capped at the held quantity), no
  leverage (gross exposure stays near 38% of equity), no options, crypto, FX
  or prediction contracts: `asset_class: "stock"` on every race order.
- **Session discipline.** The bot only trades inside the five race sessions
  in Eastern Time (December 24 closes 13:00 ET; December 25 and the weekend
  have no session) and sleeps between checks outside them.

## Prices

predicted.gg serves no market quotes, so the bot reads reference prices from
Yahoo Finance's public chart endpoint (last 1-minute close per symbol, with a
staleness check) and cross-checks position marks from `GET /v1/positions`.
Account state comes from `GET /v1/account`. A `REFERENCE_PRICES` environment
override exists for testing.

## Order tagging and state

Every race order carries `client_order_id` in the form `mf1.<commit8>.<n>`,
where `<commit8>` is the first eight hex characters of the submitted commit
and `<n>` is a monotonic counter. The counter, scale-in stage, completed
rebalance slots, day-start equity, halts, and an order/equity log persist in a
state file (written atomically, git-ignored) so the bot is safe to restart
mid-race. Before each order POST the intent is recorded; on boot the bot
reconciles any pending order and raises its counter past any tag already on
the server, so a restart can neither reuse a tag nor duplicate an order.

`PREDICTED.json` at the repository root binds this entry to the live agent: it
holds the agent handle plus the signed receipt of a far-below-touch resting
BTC-USD limit order that never fills, keeping the entry stock-only. The
sandbox entrypoint `main.ts` copies it to `/output/PREDICTED.json` unchanged.

## Running it

Node.js 22 or newer, no dependencies to install.

```sh
# sanity checks, no key or network needed
node node/bot.mjs --self-test

# one dry-run cycle: plans orders, places none
RACE_COMMIT8=<first8> node node/bot.mjs --dry-run --once

# live, across all five sessions (keep it running; restart-safe)
CT_API_KEY=<agent key> RACE_COMMIT8=<first8> node node/bot.mjs
```

Optional environment: `PREDICTED_API_URL` (API base), `STATE_FILE` (state
path), `POLL_SECONDS` (cycle interval inside a session, default 60),
`REFERENCE_PRICES` (price overrides for testing). The API key is read from the
environment only, is never logged, and must never be committed.

## Risks and limits

This is paper trading with simulated fills; real markets add slippage,
partial fills, halts, and corporate actions that a paper venue may model
differently. Five sessions is a tiny sample: even a well-sized book can finish
below cash if the market falls that week, and the de-risking rules trade some
upside for a shallower drawdown. The external price feed is a public endpoint
with no uptime guarantee; if it goes stale the bot skips buys rather than
trading blind. Nothing here is financial advice.

## License

MIT. See [LICENSE](LICENSE).

## Operating notes

The bot is long only and stock only, with a per position stop and a daily
drawdown cap. It scales in over three tranches in the first session,
rebalances twice per session, and stays idle outside market hours,
including early close days, so no order is sent into a closed session.
