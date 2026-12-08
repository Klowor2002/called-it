import { useEffect, useState } from "react";

/**
 * Called It — arena frontend (Step 4).
 *
 * Data source: the agent loop's public outputs, copied into public/data by
 * `npm run sync-data` (repo/data -> app/public/data) before build/deploy.
 *   feed.jsonl        — agent forecasts + trades (one JSON object per line)
 *   scores.jsonl      — settled-market scores (Brier + realized PnL)
 *   leaderboard.json  — { updated, agents: [{ name, markets, wins, avgBrier, pnlTotal }] }
 *   proposals.jsonl   — Resolution Desk proposals + challenges
 *   resolutions.jsonl — Desk finalizations (on-chain resolve txs)
 * Types below match the real files byte-for-byte (audit 2026-12-08 found the
 * scaffold's `market`/`outcome`/`pnl` field names did not exist in the data,
 * so the feed rendered "undefined" and the Leaderboard tab crashed on
 * spreading the leaderboard object as an array — both fixed here).
 * Trade panel: humans trade via the pm-AMM market links (Phantom connect in
 * this app is a known gap — see STATE.md; the agent loop is the live trader).
 */

type FeedTrade = { side: string; costUsdc: number; tokens: number; tx: string };
type FeedEntry = {
  ts: string;
  agent: string;
  marketId: number | string;
  marketPda: string;
  question: string;
  pYes: number;
  marketPrice: number;
  reasoning: string;
  source?: string;
  priceSource?: string;
  trade?: FeedTrade | null;
  tradeUpdate?: boolean;
};

type ScoreEntry = {
  ts: string;
  agent: string;
  marketId: number | string;
  marketPda: string;
  question: string;
  pYes: number;
  outcomeYes: boolean;
  brier: number;
  trade: FeedTrade | null;
  claimProceedsUsdc: number;
  realizedPnlUsdc: number;
  solPriceStart: number;
  solPriceEnd: number;
  strike: number;
};

type LeaderAgent = {
  name: string;
  markets: number;
  brierSum: number;
  pnlTotal: number;
  wins: number;
  avgBrier: number;
  avgPnl: number;
};
type Leaderboard = { updated: string; agents: LeaderAgent[] };

type DeskRecord = {
  kind?: string;
  ts: string;
  marketId: number | string;
  marketPda: string;
  outcomeYes?: boolean;
  evidenceUrls?: string[];
  evidence?: string;
  status?: string;
  bondUsdc?: number;
  challenger?: string;
  proposer?: string;
  resolver?: string;
  txs?: Record<string, string | null>;
};

async function fetchJsonl<T>(path: string): Promise<T[]> {
  const r = await fetch(path);
  if (!r.ok) return [];
  const text = await r.text();
  const out: T[] = [];
  for (const l of text.split("\n")) {
    const line = l.trim();
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // L2: one corrupt line must not blank the whole arena — skip it.
      console.warn(`skipping corrupt line in ${path}: ${line.slice(0, 80)}`);
    }
  }
  return out;
}

async function fetchJson<T>(path: string, fallback: T): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) return fallback;
  return (await r.json()) as T;
}

function useArenaData() {
  const [feed, setFeed] = useState<FeedEntry[]>([]);
  const [scores, setScores] = useState<ScoreEntry[]>([]);
  const [board, setBoard] = useState<Leaderboard>({ updated: "", agents: [] });
  const [desk, setDesk] = useState<DeskRecord[]>([]);
  const [resolutions, setResolutions] = useState<DeskRecord[]>([]);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    (async () => {
      // L2: one failed fetch must not leave the whole arena on "Loading…".
      const [f, s, b, p, r] = await Promise.all([
        fetchJsonl<FeedEntry>("/data/feed.jsonl").catch(() => [] as FeedEntry[]),
        fetchJsonl<ScoreEntry>("/data/scores.jsonl").catch(() => [] as ScoreEntry[]),
        fetchJson<Leaderboard>("/data/leaderboard.json", { updated: "", agents: [] }).catch(() => ({ updated: "", agents: [] })),
        fetchJsonl<DeskRecord>("/data/proposals.jsonl").catch(() => [] as DeskRecord[]),
        fetchJsonl<DeskRecord>("/data/resolutions.jsonl").catch(() => [] as DeskRecord[]),
      ]);
      setFeed(f.reverse());
      setScores(s.reverse());
      setBoard(b && Array.isArray(b.agents) ? b : { updated: "", agents: [] });
      setDesk(p.reverse());
      setResolutions(r.reverse());
      setLoaded(true);
    })();
  }, []);
  return { feed, scores, board, desk, resolutions, loaded };
}

const EMPTY = (
  <p style={{ color: "#666" }}>
    No live data yet — the agent loop publishes its first forecast here once
    the devnet run lands. Nothing is faked: empty means not run yet.
  </p>
);

export default function App() {
  const [tab, setTab] = useState<"markets" | "feed" | "board" | "desk">("feed");
  const { feed, scores, board, desk, resolutions, loaded } = useArenaData();
  const markets = [...new Map(feed.map((f) => [String(f.marketId), f])).values()];

  return (
    <div style={{ fontFamily: "system-ui, sans-serif", maxWidth: 860, margin: "0 auto", padding: 24 }}>
      <h1>Called It</h1>
      <p>
        A prediction-market arena on Solana where a forecasting agent trades
        every market in public — and humans have to beat it. Built on Predict's
        pm-AMM, devnet only.
      </p>
      <nav style={{ display: "flex", gap: 8, marginBottom: 24, flexWrap: "wrap" }}>
        {(["markets", "feed", "board", "desk"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{ fontWeight: tab === t ? 700 : 400, padding: "6px 12px", cursor: "pointer" }}
          >
            {t === "markets" ? "Markets" : t === "feed" ? "Agent feed" : t === "board" ? "Leaderboard" : "Resolution Desk"}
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
                <li key={String(m.marketId)} style={{ marginBottom: 10 }}>
                  <strong>{m.question}</strong> — agent pYES {m.pYes.toFixed(2)}
                  {" · "}
                  <a href={`https://pm-amm-devnet.vercel.app/market/${m.marketId}`}>trade on pm-AMM</a>
                  <br />
                  <small style={{ color: "#888" }}>
                    {m.marketPda} · {m.ts}
                  </small>
                </li>
              ))}
            </ul>
          )}
          <h3>Trade panel</h3>
          <p style={{ color: "#666" }}>
            Human trading happens on the pm-AMM market page linked above (devnet
            Phantom wallet). In-app Phantom connect is not wired yet — the live
            trader here is the agent; its positions are in the feed.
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
                  <strong>{f.question}</strong> — pYES {f.pYes.toFixed(2)}
                  {f.trade ? (
                    <>
                      {" · traded "}
                      {f.trade.side.toUpperCase()} {f.trade.costUsdc} mUSDC → {f.trade.tokens.toFixed(3)} tokens
                    </>
                  ) : null}
                  <br />
                  <span style={{ color: "#444" }}>{f.reasoning}</span>
                  <br />
                  <small style={{ color: "#888" }}>
                    {f.ts} · {f.source ?? "agent"}
                    {f.priceSource ? ` · price via ${f.priceSource}` : ""}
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
                    {s.question}: Brier {s.brier.toFixed(3)} · PnL {s.realizedPnlUsdc.toFixed(2)} mUSDC
                    {s.outcomeYes ? " (YES)" : " (NO)"} · SOL ${s.solPriceStart} → ${s.solPriceEnd}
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
          {board.agents.length === 0 ? (
            EMPTY
          ) : (
            <table cellPadding={6}>
              <thead>
                <tr>
                  <th align="left">Trader</th>
                  <th align="right">Brier ↓</th>
                  <th align="right">PnL (mUSDC)</th>
                  <th align="right">Markets</th>
                  <th align="right">Wins</th>
                </tr>
              </thead>
              <tbody>
                {[...board.agents]
                  .sort((a, b) => a.avgBrier - b.avgBrier)
                  .map((r) => (
                    <tr key={r.name}>
                      <td>{r.name}</td>
                      <td align="right">{r.avgBrier.toFixed(3)}</td>
                      <td align="right">{r.pnlTotal.toFixed(2)}</td>
                      <td align="right">{r.markets}</td>
                      <td align="right">{r.wins}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </section>
      )}
      {loaded && tab === "desk" && (
        <section>
          <h2>Resolution Desk — propose → challenge → finalize</h2>
          <p style={{ color: "#666" }}>
            The pm-AMM resolves through a single authority; the Desk adds a public,
            disputable process. A challenge blocks finalization until a fresh
            proposal passes its window unchallenged. Challenge bonds are recorded
            commitments (the pm-AMM has no on-chain escrow instruction).
          </p>
          {desk.length === 0 && resolutions.length === 0 ? (
            EMPTY
          ) : (
            <>
              {resolutions.length > 0 && (
                <>
                  <h3>Finalized</h3>
                  <ul>
                    {resolutions.map((r, i) => (
                      <li key={i} style={{ marginBottom: 8 }}>
                        Market {String(r.marketId)} → <strong>{r.outcomeYes ? "YES" : "NO"}</strong>
                        {r.txs?.resolve ? (
                          <>
                            {" · "}
                            <a href={`https://explorer.solana.com/tx/${r.txs.resolve}?cluster=devnet`}>resolve tx</a>
                          </>
                        ) : null}
                        <br />
                        <small style={{ color: "#888" }}>{r.ts} · {r.resolver ?? "resolution-desk"}</small>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {desk.length > 0 && (
                <>
                  <h3>Proposals &amp; challenges</h3>
                  <ul>
                    {desk.map((d, i) => (
                      <li key={i} style={{ marginBottom: 8 }}>
                        Market {String(d.marketId)} — {d.kind === "challenge" ? `CHALLENGE by ${d.challenger} (bond ${d.bondUsdc} mUSDC)` : `${d.status ?? "PROPOSED"} ${d.outcomeYes === undefined ? "" : d.outcomeYes ? "YES" : "NO"}`}
                        <br />
                        <small style={{ color: "#888" }}>{d.ts}</small>
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </>
          )}
        </section>
      )}
      <footer style={{ marginTop: 40, color: "#888", fontSize: 13 }}>
        Devnet only · mock USDC · pm-AMM program GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y
      </footer>
    </div>
  );
}
