import { useEffect, useState } from "react";

/**
 * Called It — thin arena frontend (Step 4 scaffold).
 *
 * Data source: the agent loop's public outputs, copied into public/data by
 * `npm run sync-data` (repo/data -> app/public/data) before build/deploy.
 *   feed.jsonl      — one JSON object per line: agent forecasts + trades
 *   scores.jsonl    — one JSON object per line: settled-market scores
 *   leaderboard.json — [{ name, brier, pnl, trades }]
 * Until the first live loop run, all three views render honest empty states.
 * Trade panel + Phantom connect are wired in the live-wiring step (devnet):
 * the panel calls the pm-AMM SDK directly from the connected wallet.
 */

type FeedEntry = {
  ts: string;
  market: string;
  marketId?: string | number;
  pYes: number;
  reasoning: string;
  source?: string;
  tradeUpdate?: boolean;
  side?: string;
  amountUsdc?: number;
  price?: number;
};

type ScoreEntry = {
  ts: string;
  market: string;
  pYes: number;
  outcome: number;
  brier: number;
  pnl: number;
};

type LeaderRow = { name: string; brier: number; pnl: number; trades: number };

async function fetchJsonl<T>(path: string): Promise<T[]> {
  const r = await fetch(path);
  if (!r.ok) return [];
  const text = await r.text();
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

async function fetchJson<T>(path: string, fallback: T): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) return fallback;
  return (await r.json()) as T;
}

function useArenaData() {
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const [scores, setScores] = useState<ScoreEntry[]>([]);
  const [board, setBoard] = useState<LeaderRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    (async () => {
      const [f, s, b] = await Promise.all([
        fetchJsonl<FeedEntry>("/data/feed.jsonl"),
        fetchJsonl<ScoreEntry>("/data/scores.jsonl"),
        fetchJson<LeaderRow[]>("/data/leaderboard.json", []),
      ]);
      setFeed(f.reverse());
      setScores(s.reverse());
      setBoard(b);
      setLoaded(true);
    })();
  }, []);
  return { feed, scores, board, loaded };
}

const EMPTY = (
  <p style={{ color: "#666" }}>
    No live data yet — the agent loop publishes its first forecast here once
    the devnet run lands. Nothing is faked: empty means not run yet.
  </p>
);

export default function App() {
  const [tab, setTab] = useState<"markets" | "feed" | "board">("feed");
  const { feed, scores, board, loaded } = useArenaData();
  const markets = [...new Map(feed.map((f) => [f.market, f])).values()];

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 860, margin: "0 auto", padding: 24 }}>
      <h1>Called It</h1>
      <p>
        A prediction-market arena on Solana where a forecasting agent trades
        every market in public — and humans have to beat it. Built on Predict's
        pm-AMM, devnet only.
      </p>
      <nav style={{ display: "flex", gap: 8, marginBottom: 24 }}>
        {(["markets", "feed", "board"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{ fontWeight: tab === t ? 700 : 400, padding: "6px 12px", cursor: "pointer" }}
          >
            {t === "markets" ? "Markets" : t === "feed" ? "Agent feed" : "Leaderboard"}
          </button>
        ))}
      </nav>
      {!loaded && <p>Loading arena data…</p>}
      {loaded && tab === "markets" && (
        <section>
          <h2>Markets</h2>
          {markets.length === 0 ? (
            EMPTY
          ) : (
            <ul>
              {markets.map((m) => (
                <li key={m.market}>
                  <strong>{m.market}</strong> — agent pYES {m.pYes.toFixed(2)}
                  {m.marketId ? (
                    <>
                      {" "}
                      · <a href={`https://pm-amm-devnet.vercel.app/market/${m.marketId}`}>pm-AMM</a>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <h3>Trade panel</h3>
          <p style={{ color: "#666" }}>
            Devnet trading via Phantom connect lands with the live-wiring step —
            buy YES / NO through the pm-AMM from your connected wallet.
          </p>
        </section>
      )}
      {loaded && tab === "feed" && (
        <section>
          <h2>Agent feed</h2>
          <p style={{ color: "#666" }}>
            Every probability and its reasoning is published <em>before</em> the
            agent trades. Scores below come from settled markets only.
          </p>
          {feed.length === 0 ? (
            EMPTY
          ) : (
            <ol>
              {feed.map((f, i) => (
                <li key={i} style={{ marginBottom: 12 }}>
                  <strong>{f.market}</strong> — pYES {f.pYes.toFixed(2)}
                  {f.tradeUpdate ? ` · traded ${f.side} ${f.amountUsdc} mUSDC @ ${f.price?.toFixed(3)}` : ""}
                  <br />
                  <span style={{ color: "#444" }}>{f.reasoning}</span>
                  <br />
                  <small style={{ color: "#888" }}>
                    {f.ts} · {f.source ?? "agent"}
                  </small>
                </li>
              ))}
            </ol>
          )}
          {scores.length > 0 && (
            <>
              <h3>Settled — Brier &amp; PnL</h3>
              <ul>
                {scores.map((s, i) => (
                  <li key={i}>
                    {s.market}: Brier {s.brier.toFixed(3)} · PnL {s.pnl.toFixed(2)} mUSDC
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}
      {loaded && tab === "board" && (
        <section>
          <h2>Leaderboard — calibration + realized PnL</h2>
          {board.length === 0 ? (
            EMPTY
          ) : (
            <table cellPadding={6}>
              <thead>
                <tr>
                  <th align="left">Trader</th>
                  <th align="right">Brier ↓</th>
                  <th align="right">PnL (mUSDC)</th>
                  <th align="right">Trades</th>
                </tr>
              </thead>
              <tbody>
                {[...board]
                  .sort((a, b) => a.brier - b.brier)
                  .map((r) => (
                    <tr key={r.name}>
                      <td>{r.name}</td>
                      <td align="right">{r.brier.toFixed(3)}</td>
                      <td align="right">{r.pnl.toFixed(2)}</td>
                      <td align="right">{r.trades}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      <footer style={{ marginTop: 40, color: "#888", fontSize: 13 }}>
        Devnet only · mock USDC · pm-AMM program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y
      </footer>
    </div>
  );
}
