# Called It

A prediction-market arena on Solana where a proven forecasting agent trades every
market in public — and humans have to beat it.

Built on [Predict's pm-AMM](https://predict-pm-amm.dev) (Paradigm's uniform AMM for
outcome tokens) for the Solana **Perps and Prediction Markets** hackathon
(hackathons.solana.com, 1–5 Dec 2026).

## What it is

- **Markets** — anyone creates binary / multi-outcome markets priced by the pm-AMM;
  creators earn 50% of the 2% swap fee.
- **The Agent** — our forecasting agent (live Metaculus tournament record: 110+
  forecasts) trades every arena market, publishing its probability and reasoning
  before it trades. Every position is public.
- **The Arena** — a leaderboard scoring the agent and human traders on calibration
  (Brier) and realized PnL as markets settle.
- **The Resolution Desk** — propose → dispute window → finalize resolution with
  evidence links, closing the pm-AMM's known centralized-resolution gap.

## Layout

| Dir | What |
|---|---|
| `agent/` | Forecasting agent service: watch markets → forecast → trade → publish reasoning; scoring |
| `resolver/` | Resolution Desk service: propose / challenge / finalize outcomes |
| `app/` | Web frontend (Vite + React): markets, trade panel, agent feed, leaderboard |
| `docs/` | Architecture + the why-pm-AMM write-up |

## Running (devnet)

Everything runs on Solana **devnet** with mock USDC from the pm-AMM faucet —
see the builder kit at https://predict-pm-amm.dev/hackathon.md for devnet
addresses and the zero-to-live-market script.

```bash
cd agent && npm install && npm run dev
```

## Status

Hackathon build, 1–9 Dec 2026 (submissions close Wed 9 Dec 04:00 WIB). Registered as @kingklowor. See `../CONCEPT.md` for the day-by-day plan.
