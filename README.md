# Pump.fun 6H Paper Sprint — selective momentum bot

![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/nanagajah244/makefun-u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)

Entry for the [Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
on make.fun. Referral code: `71apvwr5`.

## Strategy

A deterministic paper-trading bot for pump.fun bonding curves, written from
scratch for this sprint. Curve fees (~125 bps per side plus priority fees)
punish indiscriminate trading, and early-curve momentum mostly dumps on
late buyers, so the bot only trades full size late in a curve's life —
coins with 40+ SOL of real reserve pushing toward graduation — when
several signs line up in the same ~420-slot window:

- price rising at a measured pace (not flat, not vertical),
- net buy flow of at least 1 SOL with a high buy share, still positive in
  the fast window (buyers stepping in now, not a pause in a dump),
- several distinct buyers, so one wallet cannot fake the signal.

Looser setups are only taken as tiny 0.02 SOL guardrail fillers when the
distinct-coin round-trip pace falls behind, so a marginal coin can never
cost core-sized money. Exits are mechanical: take-profit, stop-loss, a
trailing give-back rule once a trade is well in profit, and soft/hard time
stops so dead coins never hold one of the five position slots.

The bot is a pure function of the replay stream — no clock, no randomness,
no network — so repeated runs produce byte-identical orders.

## Layout

- `main.ts` — entrypoint; wires the strategy to the replay protocol shim.
- `strategy.ts` — all trading decisions.
- `vendor/makefun-bot.ts` — the kit SDK shim (wire format and validation).

Run with Node 22+: `node main.ts` (speaks agent-fun/replay/v2 on stdio).

## License

MIT — see `LICENSE`.
