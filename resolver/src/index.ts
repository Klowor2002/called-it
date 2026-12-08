/**
 * Called It — Resolution Desk (Step 5, implemented 2026-12-08).
 *
 * Predict's pm-AMM resolves through a single authority with no dispute
 * process (their docs name this as the open problem). The Desk adds the
 * missing layer on top of the same program:
 *
 *   propose(outcome, evidence[]) -> challenge window (default 600 s)
 *   -> finalize (on-chain resolveMarket via @pm-amm/sdk)
 *   -> winners claim through the pm-AMM (claimWinnings / redeemPair).
 *
 * State machine per market: OPEN -> PROPOSED -> (CHALLENGED -> PROPOSED)*
 * -> FINALIZED. A challenge blocks finalization until a fresh proposal with
 * counter-evidence is made and its own window passes unchallenged.
 *
 * Bond honesty note: the pm-AMM has no on-chain dispute-bond instruction,
 * so a challenge's bond is a RECORDED commitment in proposals.jsonl
 * (challenger + bondUsdc + counter-evidence), not escrowed funds. The Desk
 * never claims otherwise in the README or the demo.
 *
 * State lives in repo/data/proposals.jsonl (append-only) and
 * repo/data/resolutions.jsonl (finalizations). The CJS twin
 * scripts/resolution-desk.cjs shares the same files and semantics; this TS
 * service is the one the app + README point at.
 *
 *   npx tsx src/index.ts propose <marketPda> <yes|no> <evidenceUrl,...>
 *   npx tsx src/index.ts challenge <marketPda> <bondUsdc> <evidenceUrl,...>
 *   npx tsx src/index.ts finalize <marketPda>
 *   npx tsx src/index.ts list
 *
 * Devnet only. Wallet key stays in-process (WALLET env, 0600 file).
 */

import { readFileSync, existsSync, appendFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { PmAmmClient } from "@pm-amm/sdk";

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE =
  process.env.WALLET || join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "keys", "devnet-wallet.json");
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "data");
const PROPOSALS = join(DATA_DIR, "proposals.jsonl");
const RESOLUTIONS = join(DATA_DIR, "resolutions.jsonl");
export const CHALLENGE_WINDOW_SECS = Number(process.env.CHALLENGE_WINDOW_SECS || 600);

export type DeskState = "OPEN" | "PROPOSED" | "CHALLENGED" | "FINALIZED";

export interface Proposal {
  kind: "proposal" | "proposal-status" | "challenge";
  marketPda: string;
  marketId: string;
  question?: string;
  outcomeYes?: boolean;
  evidenceUrls?: string[];
  proposer?: string;
  proposedAt: number;
  challengeWindowSecs: number;
  status: DeskState;
  ts: string;
}

export interface Challenge {
  market: string;
  challenger: string;
  bondUsdc: number;
  counterEvidenceUrls: string[];
}

const nowIso = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** HTTP-only tx confirmation: the VM egress proxy breaks web3.js websockets
 * (wss EPROTO wrong-version-number), so a ws-confirm timeout is recovered by
 * polling getSignatureStatuses over plain HTTPS — same transport as the
 * proven CJS scripts. */
async function confirmHttp(conn: Connection, sig: string, timeoutMs = 180_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await conn.getSignatureStatus(sig);
    const v = st && st.value;
    if (v && v.confirmationStatus) {
      if (v.err) throw new Error(`tx ${sig} failed on-chain: ${JSON.stringify(v.err)}`);
      return;
    }
    if (Date.now() > deadline) throw new Error(`confirmHttp timed out for ${sig}`);
    await sleep(5000);
  }
}

async function sendTx<T>(conn: Connection, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const err = e as { signature?: string; message?: string };
    if (err && err.signature && /not confirmed|timeout/i.test(err.message || "")) {
      await confirmHttp(conn, err.signature);
      return err.signature as unknown as T;
    }
    throw e;
  }
}
const decodeName = (raw: number[] | Uint8Array): string =>
  Buffer.from(raw).toString("utf8").replace(/\0+$/g, "");

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T);
}

function appendJsonl(file: string, rec: unknown): void {
  appendFileSync(file, JSON.stringify(rec) + "\n");
}

function loadClient(): { conn: Connection; kp: Keypair; client: PmAmmClient } {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  return { conn, kp, client: PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT) };
}

export function openProposal(marketPda: string): Proposal | null {
  const props = readJsonl<Proposal>(PROPOSALS).filter((p) => p.marketPda === marketPda);
  if (!props.length) return null;
  // L3: the latest row is the desk state — FINALIZED closes the market.
  if (props[props.length - 1].status === "FINALIZED") return null;
  const open = props.filter((p) => p.status !== "FINALIZED");
  return open.length ? open[open.length - 1] : null;
}

export async function proposeOutcome(p: {
  marketPda: string;
  outcomeYes: boolean;
  evidenceUrls: string[];
}): Promise<Proposal> {
  const { client, kp } = loadClient();
  const market = new PublicKey(p.marketPda);
  const m = await client.fetchMarket(market);
  if (!m) throw new Error("market not found on-chain");
  if (m.resolved) throw new Error("market already resolved on-chain — nothing to propose");
  const now = Math.floor(Date.now() / 1000);
  if (m.endTs.toNumber() > now) throw new Error(`market not expired yet (endTs ${m.endTs.toNumber()}, now ${now})`);
  const existing = openProposal(p.marketPda);
  if (existing && existing.status === "PROPOSED") {
    throw new Error("open proposal already exists — challenge it or wait for finalize");
  }
  const rec: Proposal = {
    kind: "proposal",
    ts: nowIso(),
    marketPda: p.marketPda,
    marketId: m.marketId.toString(),
    question: decodeName(m.name as unknown as number[]),
    outcomeYes: p.outcomeYes,
    evidenceUrls: p.evidenceUrls,
    proposer: kp.publicKey.toBase58(),
    proposedAt: now,
    challengeWindowSecs: CHALLENGE_WINDOW_SECS,
    status: "PROPOSED",
  };
  appendJsonl(PROPOSALS, rec);
  return rec;
}

export async function challengeOutcome(c: Challenge): Promise<Proposal> {
  const { kp } = loadClient();
  const prop = openProposal(c.market);
  if (!prop || prop.status !== "PROPOSED") {
    throw new Error("no open PROPOSED proposal to challenge for this market");
  }
  const now = Math.floor(Date.now() / 1000);
  if (now > prop.proposedAt + prop.challengeWindowSecs) {
    throw new Error("challenge window already elapsed — finalize instead");
  }
  // L5 (same as the CJS Desk): a bond must be a real positive number, and
  // the challenger must differ from the proposer.
  if (!Number.isFinite(c.bondUsdc) || c.bondUsdc <= 0) {
    throw new Error("bondUsdc must be a positive number (mUSDC)");
  }
  if (kp.publicKey.toBase58() === prop.proposer) {
    throw new Error("challenger must differ from proposer");
  }
  appendJsonl(PROPOSALS, {
    kind: "challenge",
    ts: nowIso(),
    marketPda: c.market,
    marketId: prop.marketId,
    challenger: kp.publicKey.toBase58(),
    bondUsdc: c.bondUsdc,
    counterEvidenceUrls: c.counterEvidenceUrls,
    againstProposalAt: prop.proposedAt,
    status: "CHALLENGED",
    note: "bond is a recorded commitment (no on-chain escrow instruction exists in pm-AMM); challenge blocks finalize until a fresh proposal passes unchallenged",
  });
  const statusRec: Proposal = { ...prop, kind: "proposal-status", ts: nowIso(), status: "CHALLENGED" };
  appendJsonl(PROPOSALS, statusRec);
  return statusRec;
}

export async function finalizeOutcome(marketPda: string): Promise<string> {
  const { conn, client } = loadClient();
  const prop = openProposal(marketPda);
  if (!prop || prop.status !== "PROPOSED") {
    throw new Error("no open PROPOSED proposal to finalize (challenged, finalized, or none)");
  }
  const now = Math.floor(Date.now() / 1000);
  if (now < prop.proposedAt + prop.challengeWindowSecs) {
    throw new Error(
      `challenge window still open until ${new Date((prop.proposedAt + prop.challengeWindowSecs) * 1000).toISOString()}`,
    );
  }
  const market = new PublicKey(marketPda);
  const m = await client.fetchMarket(market);
  if (m && m.resolved) throw new Error("market already resolved on-chain");
  const sig = await sendTx(conn, () => client.send.resolveMarket(market, prop.outcomeYes ? "yes" : "no"));
  const sigStr = typeof sig === "string" ? sig : String(sig);
  // L4: record whether this proposal was ever challenged.
  const wasChallenged = readJsonl<Proposal>(PROPOSALS).some(
    (p) => p.marketPda === marketPda && p.status === "CHALLENGED",
  );
  appendJsonl(RESOLUTIONS, {
    ts: nowIso(),
    marketId: prop.marketId,
    marketPda,
    outcomeYes: prop.outcomeYes,
    evidence: (prop.evidenceUrls || []).join(", "),
    resolver: "called-it-resolution-desk",
    proposalAt: prop.proposedAt,
    challengeWindowSecs: prop.challengeWindowSecs,
    challenged: wasChallenged,
    txs: { resolve: sigStr },
  });
  appendJsonl(PROPOSALS, { ...prop, kind: "proposal-status", ts: nowIso(), status: "FINALIZED" });
  // Best-effort: claim our own winnings + LP residuals (harmless if none).
  for (const [name, fn] of [
    ["claimWinnings", () => client.send.claimWinnings(market)],
    ["claimLpResiduals", () => client.send.claimLpResiduals(market)],
  ] as const) {
    try {
      await sendTx(conn, fn);
    } catch {
      // No position to claim — fine.
      void name;
    }
  }
  return sigStr;
}

async function cmdList(): Promise<void> {
  const { client, kp } = loadClient();
  const all = await client.fetchAllMarkets(443);
  const mine = all.filter((m) => m.account.authority.equals(kp.publicKey));
  const now = Math.floor(Date.now() / 1000);
  console.log(`own markets: ${mine.length}`);
  for (const m of mine) {
    const pda = m.publicKey.toBase58();
    const prop = openProposal(pda);
    console.log(
      `- ${m.account.marketId.toString()} ${pda.slice(0, 8)}… "${decodeName(m.account.name as unknown as number[]).slice(0, 60)}" resolved=${!!m.account.resolved} expired=${m.account.endTs.toNumber() < now} desk=${prop ? prop.status : "OPEN"}`,
    );
  }
  console.log(`desk records: ${readJsonl(PROPOSALS).length} (proposals.jsonl)`);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "propose") {
    const [pda, side, evidenceCsv] = args;
    if (!pda || !["yes", "no"].includes(side)) throw new Error("usage: propose <marketPda> <yes|no> <evidenceUrl,...>");
    const rec = await proposeOutcome({
      marketPda: pda,
      outcomeYes: side === "yes",
      evidenceUrls: evidenceCsv ? evidenceCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
    });
    console.log(
      `PROPOSED ${side.toUpperCase()} for ${pda} — challenge window ${rec.challengeWindowSecs}s (until ${new Date((rec.proposedAt + rec.challengeWindowSecs) * 1000).toISOString()})`,
    );
  } else if (cmd === "challenge") {
    const [pda, bond, evidenceCsv] = args;
    if (!pda || !bond) throw new Error("usage: challenge <marketPda> <bondUsdc> <evidenceUrl,...>");
    await challengeOutcome({
      market: pda,
      challenger: "",
      bondUsdc: Number(bond),
      counterEvidenceUrls: evidenceCsv ? evidenceCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
    });
    console.log(`CHALLENGED proposal for ${pda} — bond ${bond} mUSDC recorded; finalize blocked until a fresh proposal passes unchallenged`);
  } else if (cmd === "finalize") {
    const [pda] = args;
    if (!pda) throw new Error("usage: finalize <marketPda>");
    const sig = await finalizeOutcome(pda);
    console.log(`FINALIZED on-chain: ${sig}`);
  } else if (cmd === "list") {
    await cmdList();
  } else {
    throw new Error("usage: index.ts <propose|challenge|finalize|list> …");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e: Error) => {
    console.error("DESK-ERR", e.message);
    process.exit(1);
  });
}
