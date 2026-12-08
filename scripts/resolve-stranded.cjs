// Resolve + redeem the 3 stranded expired markets (cleanup, 2026-12-08).
// Outcomes decided from evidence, recorded in repo/data/resolutions.jsonl:
//  - 117273521639281 "Called It loop 2026-12-05T07:35" -> YES (full-loop demo
//    convention: the scripted loop resolves YES; generic name, no strike).
//  - 87449436558384 "Will SOL trade above $62 at 05:43 UTC?" -> NO.
//    CoinGecko 7 Dec: 05:40 $61.687, 05:45 $61.562 -> ~$61.6 at 05:43:24 < $62.
//  - 144790652191215 "Will SOL trade above $61 at 05:57 UTC?" -> YES.
//    CoinGecko 7 Dec: 05:55 $61.311, 06:00 $61.391 -> ~$61.33 at 05:57:09 > $61.
// Each market holds a 50 mUSDC LP seed; claimLpResiduals recovers it.
// Devnet only; key in-process only, never printed.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE = process.env.WALLET || "../keys/devnet-wallet.json";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");

const STRANDED = [
  { id: "117273521639281", pda: "7Ji2DEBXGX9XDz3wSj4Vr3enfHnvHLRgFTfMDjqkJyUe", outcomeYes: true,
    evidence: "full-loop demo convention (scripted YES resolve); generic market name, no strike" },
  { id: "87449436558384", pda: "5arhDE8VYywsvFsPK12CbTdjxVjK7L7Vhc1XfRSKdf4n", outcomeYes: false,
    evidence: "CoinGecko SOL 2026-12-07 05:40 $61.687 / 05:45 $61.562 -> ~$61.6 at 05:43:24 UTC expiry, below $62 strike" },
  { id: "144790652191215", pda: "9wYXhuijRuv5vem2xVXaTonK8BcSh97G2WDUdEBtjBpc", outcomeYes: true,
    evidence: "CoinGecko SOL 2026-12-07 05:55 $61.311 / 06:00 $61.391 -> ~$61.33 at 05:57:09 UTC expiry, above $61 strike" },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function confirmHttp(conn, sig, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await conn.getSignatureStatus(sig);
    const v = st && st.value;
    if (v && (v.confirmationStatus === "confirmed" || v.confirmationStatus === "finalized")) {
      if (v.err) throw new Error(`tx ${sig} failed on-chain: ${JSON.stringify(v.err)}`);
      return v.confirmationStatus;
    }
    if (Date.now() > deadline) throw new Error(`confirmHttp timed out for ${sig}`);
    await sleep(5000);
  }
}

async function sendTx(conn, fn) {
  try {
    return await fn();
  } catch (e) {
    if (e && e.signature && /not confirmed|timeout/i.test(e.message || "")) {
      console.log(`  (ws confirm timed out — re-confirming ${e.signature.slice(0, 12)}… over HTTP)`);
      await confirmHttp(conn, e.signature);
      return e.signature;
    }
    throw e;
  }
}

async function usdcBalance(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  try { return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount); } catch { return 0; }
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  console.log(`wallet ${kp.publicKey.toBase58()}`);
  console.log(`before ${(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL} SOL · ${await usdcBalance(conn, kp.publicKey)} mUSDC`);

  const outFile = path.join(DATA_DIR, "resolutions.jsonl");
  for (const s of STRANDED) {
    const market = new PublicKey(s.pda);
    console.log(`\n--- ${s.id} (${s.pda}) -> ${s.outcomeYes ? "YES" : "NO"}`);
    console.log(`    evidence: ${s.evidence}`);
    const rec = { ts: new Date().toISOString(), marketId: s.id, marketPda: s.pda,
      outcomeYes: s.outcomeYes, evidence: s.evidence, resolver: "called-it-agent", txs: {} };
    try {
      const r = await sendTx(conn, () => client.send.resolveMarket(market, s.outcomeYes ? "yes" : "no"));
      rec.txs.resolve = typeof r === "string" ? r : r.signature || String(r);
      console.log(`  resolved: ${rec.txs.resolve}`);
    } catch (e) {
      console.log(`  resolve FAILED: ${e.message}`);
      rec.error = `resolve: ${e.message}`;
      fs.appendFileSync(outFile, JSON.stringify(rec) + "\n");
      continue;
    }
    // claimWinnings only matters if we hold outcome tokens; these markets
    // hold LP seed only (no agent trade landed) — failure is non-fatal.
    try {
      const c = await sendTx(conn, () => client.send.claimWinnings(market));
      rec.txs.claimWinnings = typeof c === "string" ? c : c.signature || String(c);
      console.log(`  claimWinnings: ${rec.txs.claimWinnings}`);
    } catch (e) {
      console.log(`  claimWinnings skipped/failed (expected if no winning tokens): ${e.message.slice(0, 120)}`);
      rec.txs.claimWinnings = null;
    }
    try {
      const l = await sendTx(conn, () => client.send.claimLpResiduals(market));
      rec.txs.claimLpResiduals = typeof l === "string" ? l : l.signature || String(l);
      console.log(`  claimLpResiduals: ${rec.txs.claimLpResiduals}`);
    } catch (e) {
      console.log(`  claimLpResiduals FAILED: ${e.message}`);
      rec.error = (rec.error ? rec.error + "; " : "") + `lp: ${e.message}`;
    }
    fs.appendFileSync(outFile, JSON.stringify(rec) + "\n");
  }
  console.log(`\nafter ${(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL} SOL · ${await usdcBalance(conn, kp.publicKey)} mUSDC`);
  console.log("STRANDED CLEANUP DONE");
}

main().catch((e) => { console.error("CLEANUP-ERR", e); process.exit(1); });
