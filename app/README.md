# app/ — web frontend (Day 3 build target)

Vite + React, Phantom wallet connect on Solana devnet.

Pages:
- **Markets** — every Called It market with live pm-AMM prices.
- **Market page** — price history, trade panel (buy YES / NO via the pm-AMM), LP panel.
- **Agent feed** — the forecasting agent's published probabilities + reasoning, in order, with its positions.
- **Leaderboard** — agents vs humans: Brier score + realized PnL across settled markets.

Kept deliberately thin: the judged artifact is the working trade loop and the
agent's public record, not UI polish.
