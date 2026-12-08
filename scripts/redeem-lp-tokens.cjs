// Convert LP residual YES/NO tokens to mUSDC (2026-12-08).
// claimLpResiduals mints the LP's share of pool YES+NO tokens (not USDC).
// redeemPair burns 1 YES + 1 NO -> 1 USDC; claimWinnings pays any
// winning-side remainder. withdrawLiquidity is REJECTED post-resolution
// (6000 MarketAlreadyResolved) — this is the only post-resolution LP exit.
// Devnet only; key in-process only, never printed.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE = process.env.WALLET || "../keys/devnet-wallet.json";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
// Markets: argv PDAs, or auto-discover all own markets on-chain.
const ARG_MARKETS = process.argv.slice(2).filter((a) => a.length >= 32);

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
  try { return await fn(); } catch (e) {
    if (e && e.signature && /not confirmed|timeout/i.test(e.message || "")) {
      await confirmHttp(conn, e.signature);
      return e.signature;
    }
    throw e;
  }
}
async function bal(conn, mint, owner) {
  try { return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.uiAmount); }
  catch { return 0; }
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  const usdc0 = await bal(conn, USDC_MINT, kp.publicKey);
  console.log(`before ${usdc0} mUSDC`);
  let MARKETS = ARG_MARKETS;
  if (!MARKETS.length) {
    const all = await client.fetchAllMarkets(443);
    MARKETS = all.filter((m) => m.account.authority.equals(kp.publicKey) && m.account.resolved)
      .map((m) => m.publicKey.toBase58());
    console.log(`auto-discovered ${MARKETS.length} own resolved markets`);
  }
  const recs = [];
  for (const pdaStr of MARKETS) {
    const market = new PublicKey(pdaStr);
    const rec = { ts: new Date().toISOString(), marketPda: pdaStr, txs: {} };
    try {
      try {
        const l = await sendTx(conn, () => client.send.claimLpResiduals(market));
        rec.txs.claimLpResiduals = typeof l === "string" ? l : l.signature || String(l);
      } catch (e) { rec.txs.claimLpResiduals = null; rec.notes = `residuals: ${e.message.slice(0, 80)}`; }
      await sleep(1000);
      const yes = await bal(conn, client.yesMint(market), kp.publicKey);
      const no = await bal(conn, client.noMint(market), kp.publicKey);
      rec.tokensBefore = { yes, no };
      const pair = Math.min(yes, no);
      console.log(`${pdaStr.slice(0, 8)}… YES ${yes} NO ${no} -> redeem ${pair}`);
      if (pair > 0.000001) {
        try {
          const r = await sendTx(conn, () => client.send.redeemPair(market, Math.floor(pair * 1e6)));
          rec.txs.redeemPair = typeof r === "string" ? r : r.signature || String(r);
        } catch (e) { rec.txs.redeemPair = null; rec.notes = `redeemPair: ${e.message.slice(0, 80)}`; }
        await sleep(1000);
      }
      try {
        const c = await sendTx(conn, () => client.send.claimWinnings(market));
        rec.txs.claimWinnings = typeof c === "string" ? c : c.signature || String(c);
      } catch (e) { rec.txs.claimWinnings = null; }
      const yes2 = await bal(conn, client.yesMint(market), kp.publicKey);
      const no2 = await bal(conn, client.noMint(market), kp.publicKey);
      rec.tokensAfter = { yes: yes2, no: no2 };
      console.log(`  after: YES ${yes2} NO ${no2} | txs ${JSON.stringify(rec.txs)}`);
    } catch (e) {
      console.log(`  FAILED ${pdaStr.slice(0, 8)}: ${e.message.slice(0, 160)}`);
      rec.error = e.message;
    }
    recs.push(rec);
  }
  const usdc1 = await bal(conn, USDC_MINT, kp.publicKey);
  console.log(`after ${usdc1} mUSDC (delta ${(usdc1 - usdc0).toFixed(6)} mUSDC)`);
  fs.appendFileSync(path.join(DATA_DIR, "lp-redemptions.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log("LP REDEMPTION DONE");
}
main().catch((e) => { console.error("REDEEM-ERR", e); process.exit(1); });
