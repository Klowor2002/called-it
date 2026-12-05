# Architecture — Called It

```
                +----------------------+
  creators ---> |  pm-AMM (Predict)    | <--- traders (humans, Phantom)
                |  program GV1FMGH...  |
                |  markets, swaps, LP, |
                |  claims — devnet     |
                +----+-----------+-----+
                     |           |
            reads +  |           |  resolution
            trades   |           |
                +----v---+  +----v-----------+
                | AGENT  |  | RESOLUTION DESK|
                | watch→ |  | propose →      |
                |forecast|  | challenge win- |
                | →trade |  | dow → finalize |
                +----+---+  +----------------+
                     |
              publishes probability
              + reasoning (pre-trade)
                     |
                +----v-------------------+
                | APP (Vite + React)     |
                | markets · trade panel  |
                | agent feed · leaderboard|
                +------------------------+
```

## Why pm-AMM

Constant-product AMMs and LMSR bleed liquidity providers unevenly and can wipe
them at expiry. The pm-AMM (Moallemi & Robinson, Paradigm 2024) is a *uniform*
AMM: expected arbitrage loss (LVR) is a constant fraction of pool value at every
price, and the dynamic variant withdraws liquidity toward expiry so LPs end
with ~half their wealth in expectation instead of ~zero. That is what makes it
safe for casual users to LP small event markets — and what lets a long tail of
small markets be priced from the first trade, where an order book cannot
bootstrap. Every market, trade, LP position and claim in Called It runs through
the pm-AMM; it is the engine, not a component.

## Trust model

- Trading/settlement solvency: enforced on-chain by the pm-AMM (vault must
  always cover outstanding winning tokens).
- Resolution: the Desk's propose/challenge/finalize window replaces a single
  silent authority call with a public, disputable process (evidence required,
  bonded challenges).
- The agent's edge is verifiable: probabilities and reasoning are published
  before trades, and scoring (Brier + PnL) is computed from settled outcomes.
