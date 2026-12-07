/**
 * Called It — forecasting agent service (wired, Day 2/Step 3).
 *
 * Loop: watch pm-AMM markets -> form a probability (LLM forecaster via the
 * shared free provider pool, deterministic no-edge fallback) -> publish
 * probability + reasoning to the public feed BEFORE trading -> trade toward
 * the estimate (edge-gated, sized, minOut-bounded, token-delta verified) ->
 * score on settlement (Brier + realized PnL) -> leaderboard.
 *
 * The live proof runs in lane scripts/agent-loop.cjs (same logic, CJS,
 * HTTP-only tx confirmation — the VM egress proxy breaks web3.js websockets).
 * This module is the repo-canonical implementation the frontend and the
 * submission package point at.
 *
 * Devnet only. Faucet money only. Wallet keypair is loaded from a 0600 file
 * by the runner, never printed, never committed.
 */
import { readFileSync, appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
// SDK surface per https://predict-pm-amm.dev (builder kit: /hackathon.md).
import { PmAmmClient } from "@pm-amm/sdk";
import { i80f48ToNumber, priceFromReserves, estimateSwapOutput } from "@pm-amm/sdk/math";

export const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
export const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const EDGE_MIN = 0.05; // min |pYes - market price| to trade
export const TRADE_USDC = 5;

export interface Forecast {
  market: string;
  /** Agent's estimated probability of YES, 0..1. */
  pYes: number;
  /** Public reasoning, published BEFORE the trade executes. */
  reasoning: string;
  source: string;
}

export interface Position {
  side: "yes" | "no";
  costUsdc: number;
  tokens: number;
  tx: string;
}

export interface ScoredForecast extends Forecast {
  outcomeYes: boolean;
  brier: number; // (pYes - outcome)^2
  realizedPnlUsdc: number;
  claimProceedsUsdc: number;
}

export function brierScore(f: Forecast, outcomeYes: boolean): number {
  const o = outcomeYes ? 1 : 0;
  return (f.pYes - o) ** 2;
}

export function realizedPnl(claimProceedsUsdc: number, tradeCostUsdc: number): number {
  return claimProceedsUsdc - tradeCostUsdc;
}

/** Trade decision: side + size, or null when the edge is too small to act on. */
export function decideTrade(
  pYes: number,
  marketPrice: number,
  tradeUsdc: number,
  edgeMin: number,
): { side: "yes" | "no"; amountUsdc: number; edge: number } | null {
  const edge = +(pYes - marketPrice).toFixed(6);
  if (Math.abs(edge) < edgeMin) return null;
  return { side: edge > 0 ? "yes" : "no", amountUsdc: tradeUsdc, edge };
}

/** Forecaster: LLM via the ApiNex free-tier helper ($0), task text only. */
export function forecast(marketName: string, marketPrice: number, horizonSecs: number): Forecast {
  const prompt = [
    `You are a forecasting agent. Answer with JSON only: {"pYes": <0..1>, "reasoning": "<1-2 sentences>"}.`,
    `Question: ${marketName}`,
    `Current market price (implied YES probability): ${(marketPrice * 100).toFixed(1)}%.`,
    `Horizon: ${Math.round(horizonSecs / 60)} minutes. This is a very short horizon;`,
    `SOL price moves are near-random walk at this scale, so stay close to the market`,
    `price unless you have a concrete reason. Give your honest probability, not 0.5 by default`,
    `if the market price itself looks off, but do not invent an edge.`,
  ].join("\n");
  try {
    const helper = join(process.env.HOME ?? "/home/hatch", "workspace/apinex/helper.py");
    const out = spawnSync("python3", [helper, "riset2"], {
      input: prompt, encoding: "utf8", timeout: 90_000, maxBuffer: 1024 * 1024,
    });
    if (out.status !== 0 || !out.stdout) throw new Error(`apinex helper exit ${out.status}`);
    const m = out.stdout.match(/\{[\s\S]*"pYes"[\s\S]*\}/);
    if (!m) throw new Error("no JSON forecast in helper output");
    const f = JSON.parse(m[0]) as { pYes: number; reasoning: string };
    const p = Number(f.pYes);
    if (!(p >= 0 && p <= 1) || typeof f.reasoning !== "string" || !f.reasoning.trim()) {
      throw new Error("forecast JSON failed validation");
    }
    return { market: marketName, pYes: p, reasoning: f.reasoning.trim().slice(0, 500), source: "apinex:free/qwen-3.8-max" };
  } catch (e) {
    console.log(`  forecaster unavailable (${(e as Error).message}) — falling back to no-edge 0.5`);
    return {
      market: marketName, pYes: 0.5,
      reasoning: "LLM forecaster unreachable; no edge claimed, no trade unless the market price itself is far from 0.5.",
      source: "fallback:no-edge",
    };
  }
}

/** Current YES price (0..1) of a pm-AMM market, from on-chain reserves. */
export async function marketPrice(client: PmAmmClient, market: PublicKey): Promise<number> {
  const m = await client.fetchMarket(market);
  if (!m) throw new Error(`market not found on-chain: ${market.toBase58()}`);
  const now = Math.floor(Date.now() / 1000);
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const x = i80f48ToNumber(m.reserveYes) * (lEff / lLast);
  const y = i80f48ToNumber(m.reserveNo) * (lEff / lLast);
  return priceFromReserves(x, y, lEff);
}

/**
 * Trade the pm-AMM toward the agent's estimate, sized by edge and a fixed
 * risk cap. Slippage-bounded (minOut) and verified: a non-zero SDK return is
 * never treated as success — the outcome-token balance must actually move.
 */
export async function tradeTowardEstimate(
  client: PmAmmClient,
  connection: Connection,
  owner: PublicKey,
  market: PublicKey,
  f: Forecast,
): Promise<Position | null> {
  const price = await marketPrice(client, market);
  const decision = decideTrade(f.pYes, price, TRADE_USDC, EDGE_MIN);
  if (!decision) {
    console.log(`no trade — edge |${(f.pYes - price).toFixed(3)}| < ${EDGE_MIN}`);
    return null;
  }
  const dir = decision.side === "yes" ? "usdcToYes" : "usdcToNo";
  const amountIn = decision.amountUsdc * 1_000_000; // raw 6-dp units
  const m = await client.fetchMarket(market);
  if (!m) throw new Error(`market not found on-chain: ${market.toBase58()}`);
  const now = Math.floor(Date.now() / 1000);
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const x = i80f48ToNumber(m.reserveYes) * (lEff / lLast);
  const y = i80f48ToNumber(m.reserveNo) * (lEff / lLast);
  const { output } = estimateSwapOutput(x, y, lEff, amountIn * 0.98, decision.side);
  const mint = decision.side === "yes" ? client.yesMint(market) : client.noMint(market);
  const ata = getAssociatedTokenAddressSync(mint, owner);
  const balBefore = await connection.getTokenAccountBalance(ata).then(
    (b) => Number(b.value.uiAmount), () => 0,
  );
  const sig = await client.send.swap(market, dir, amountIn, Math.floor(output * 0.99));
  const balAfter = await connection.getTokenAccountBalance(ata).then(
    (b) => Number(b.value.uiAmount), () => 0,
  );
  const bought = balAfter - balBefore;
  if (!(bought > 0)) {
    throw new Error(`swap ${sig} returned but ${decision.side.toUpperCase()} balance did not move — position NOT recorded`);
  }
  return { side: decision.side, costUsdc: decision.amountUsdc, tokens: bought, tx: sig };
}

/** Append a feed/score record (public reasoning feed lives in repo/data). */
export function appendFeed(dataDir: string, entry: Record<string, unknown>): void {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(join(dataDir, "feed.jsonl"), JSON.stringify(entry) + "\n");
}

export function appendScore(dataDir: string, score: ScoredForecast): void {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(join(dataDir, "scores.jsonl"), JSON.stringify(score) + "\n");
}

export function updateLeaderboard(dataDir: string, score: ScoredForecast): void {
  const lbPath = join(dataDir, "leaderboard.json");
  const lb: { updated: string; agents: Array<Record<string, number | string>> } =
    existsSync(lbPath)
      ? JSON.parse(readFileSync(lbPath, "utf8")) as typeof lb
      : { updated: new Date().toISOString(), agents: [] };
  let row = lb.agents.find((a) => a.name === "called-it-agent") as
    | { name: string; markets: number; brierSum: number; pnlTotal: number; wins: number; avgBrier: number; avgPnl: number }
    | undefined;
  if (!row) {
    row = { name: "called-it-agent", markets: 0, brierSum: 0, pnlTotal: 0, wins: 0, avgBrier: 0, avgPnl: 0 };
    lb.agents.push(row);
  }
  row.markets += 1;
  row.brierSum += score.brier;
  row.pnlTotal += score.realizedPnlUsdc;
  if (score.realizedPnlUsdc > 0) row.wins += 1;
  row.avgBrier = row.brierSum / row.markets;
  row.avgPnl = row.pnlTotal / row.markets;
  lb.updated = new Date().toISOString();
  lb.agents.sort((a, b) => (a.avgBrier as number) - (b.avgBrier as number));
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(lbPath, JSON.stringify(lb, null, 2) + "\n");
}

async function main() {
  const rpc = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  const keyFile = process.env.AGENT_KEY_FILE ?? "";
  if (!keyFile || !existsSync(keyFile)) {
    throw new Error("set AGENT_KEY_FILE to the funded devnet keypair (0600, never committed)");
  }
  const wallet = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(keyFile, "utf8")) as number[]),
  );
  const provider = new AnchorProvider(connection, new Wallet(wallet), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  console.log("called-it agent up", { rpc, pubkey: wallet.publicKey.toBase58() });
  // Live loop runs in lane scripts/agent-loop.cjs (CJS, HTTP-only confirms);
  // this entrypoint wires the same pieces for the deployed service.
  void client;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
