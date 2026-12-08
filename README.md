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
| `agent/` | Forecasting agent service (typed reference implementation): watch markets → forecast → trade → publish reasoning; scoring. **The runnable loop is `scripts/agent-loop.cjs`** — `agent/src/index.ts` `main()` is a stub pending the TS port of the HTTP-confirm/retry safety net; run the CJS loop, not the TS entrypoint. |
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

## Live results (devnet — verified on-chain 2026-12-08 ~13:00 WIB)

Live demo: **https://called-it-238.netlify.app** (Markets · Agent feed ·
Leaderboard · Resolution Desk — all rendering live data, no placeholders).

Videos (recorded 2026-12-08, narrated, all footage is the live demo + real
on-chain numbers — nothing staged):

- **Pitch (2:18):** https://called-it-238.netlify.app/videos/called-it-pitch.mp4
- **Technical walkthrough (4:40):** https://called-it-238.netlify.app/videos/called-it-walkthrough.mp4

| What | Number |
|---|---|
| Markets created by us on devnet | **9 — all resolved** |
| Agent trading loop runs scored | **3 markets, 3 wins** |
| Agent avg Brier score | **0.0951** (lower is better; 0.25 = coin flip) |
| Agent realized PnL | **+13.42 mUSDC** (+4.47 / +4.47 / +4.48 per market) |
| Agent trades | 3 × 5 mUSDC (edge-gated, minOut-bounded, token-delta verified) |
| LP seeded across the 9 markets | 480 mUSDC (50/market + 10 extra on the 3 Dec-5 full-loop markets) |
| LP principal recovered post-resolution | **452.49 mUSDC** (residuals → redeemPair → claimWinnings) |
| Wallet after everything | 0.150 SOL · **1,999.70 mUSDC** (2,000 faucet mUSDC in, −0.30 net) |
| Resolution Desk | 1 full dispute arc on-chain: propose NO → challenged (5 mUSDC bond recorded) → finalize refused → re-propose YES on finer evidence → finalized `5bJviWyo…` |

Per-market agent record (all on devnet, all settled):

- `252569493808930` — "Will SOL trade above $61 at 06:00 UTC?" pYes 0.75 → **YES**, Brier 0.0625, PnL +4.47 mUSDC
- `156158648435042` — "Will SOL trade above $60 at 05:33 UTC?" pYes 0.28 → **NO**, Brier 0.0784, PnL +4.47 mUSDC
- `154654987267088` — "Will SOL trade above $60 at 05:44 UTC?" pYes 0.38 → **NO**, Brier 0.1444, PnL +4.48 mUSDC

Every forecast + reasoning was published to the public feed **before** the
trade; every resolution carries its evidence in `data/resolutions.jsonl`.
Full pre-submission self-audit: `docs/AUDIT-2026-12-08.md` (2 real defects
found and fixed: frontend data-shape mismatch, stale full-loop copy).

Known gaps, stated plainly: in-app Phantom trade panel is not wired yet
(humans trade via the pm-AMM market links); challenge bonds are recorded
commitments, not on-chain escrow (the pm-AMM has no dispute-bond
instruction); the seeded slate is 9 live SOL-price markets from loop runs,
not hand-curated real-world events.

## Status

Hackathon build, 1–9 Dec 2026 (submissions close Wed 9 Dec 04:00 WIB). Registered as @kingklowor. See `../CONCEPT.md` for the day-by-day plan.
