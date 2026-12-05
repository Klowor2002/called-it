/**
 * Called It — forecasting agent service (skeleton, Day 2 build target).
 *
 * Loop: watch pm-AMM markets -> form a probability -> publish probability +
 * reasoning -> trade toward the estimate -> score on settlement (Brier + PnL).
 *
 * The forecaster is the same pipeline behind our live Metaculus tournament
 * forecasts; here its output is a trade, and its track record is on-chain.
 */
import { Connection, Keypair } from "@solana/web3.js";
// SDK surface per https://predict-pm-amm.dev (builder kit: /hackathon.md).
import { PmAmmClient } from "@pm-amm/sdk";

export interface Forecast {
  market: string;
  /** Agent's estimated probability of YES, 0..1. */
  pYes: number;
  /** Public reasoning, published BEFORE the trade executes. */
  reasoning: string;
}

export interface ScoredForecast extends Forecast {
  outcomeYes: boolean;
  brier: number; // (pYes - outcome)^2
  realizedPnlUsdc: number;
}

/** Pluggable forecaster: Metaculus-honed prompt pipeline goes behind this. */
export async function forecast(marketName: string): Promise<Forecast> {
  // TODO Day 2: wire the forecasting pipeline (base rates -> evidence -> estimate).
  throw new Error("forecaster not wired yet");
}

/** Trade the pm-AMM toward the agent's estimate, sized by edge and a fixed risk cap. */
export async function tradeTowardEstimate(
  client: PmAmmClient,
  f: Forecast,
): Promise<void> {
  // TODO Day 2: read market price from the SDK, compute edge vs f.pYes,
  // swap usdcToYes / usdcToNo with slippage bound (minOut), record the position.
  throw new Error("trader not wired yet");
}

export function brierScore(f: Forecast, outcomeYes: boolean): number {
  const o = outcomeYes ? 1 : 0;
  return (f.pYes - o) ** 2;
}

async function main() {
  const rpc = process.env.SOLANA_RPC_URL ?? "https://api.devnet.solana.com";
  const connection = new Connection(rpc, "confirmed");
  // Agent wallet: devnet only, faucet-funded. Keypair loaded from env/file in Day 1 setup.
  const wallet = Keypair.generate(); // placeholder — replaced by the funded devnet keypair
  const client = new PmAmmClient({ connection, wallet });
  console.log("called-it agent up", { rpc, pubkey: wallet.publicKey.toBase58() });
  // TODO Day 2: poll open markets -> forecast -> publish -> trade -> score.
  void client;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
