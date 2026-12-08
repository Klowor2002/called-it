// Withdraw LP principal from all 6 of our resolved markets (2026-12-08).
// SUPERSEDED — DO NOT RUN: withdrawLiquidity is REJECTED on resolved markets
// (6000 MarketAlreadyResolved, proven 2026-12-08 on all 6 markets). The
// post-resolution LP exit is redeem-lp-tokens.cjs: claimLpResiduals mints the
// LP's YES+NO tokens -> redeemPair (1 YES + 1 NO = 1 USDC) -> claimWinnings
// for the remainder. That path recovered +311.65 mUSDC on 2026-12-08.
// Kept on disk only as the record of the dead route.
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

const MARKETS = [
  "8YCCPmMUQRJsdFCoFH49pLv1PafRp7HuZWkGfW7it5E2", // 73292203070511
  "7Ji2DEBXGX9XDz3wSj4Vr3enfHnvHLRgFTfMDjqkJyUe", // 117273521639281
  "6bGLUeijVXcZxU9uZdBKUK77qikdEd6qwBNYFcphxj4m", // 209258416305164
  "5arhDE8VYywsvFsPK12CbTdjxVjK7L7Vhc1XfRSKdf4n", // 87449436558384
  "9wYXhuijRuv5vem2xVXaTonK8BcSh97G2WDUdEBtjBpc", // 144790652191215
  "66TzWCp9oeU3SXvwgbDHvqcJ4ZqRLwAF1trd1e8D5mJh", // 252569493808930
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
  // L7: this script is SUPERSEDED (audit F3) — withdrawLiquidity is rejected
  // after resolution, so an unconditional run over resolved markets is pure
  // noise. It only runs behind an explicit flag, and skips resolved markets.
  if (process.env.WITHDRAW_LP_CONFIRM !== "1") {
    console.error("withdraw-lp.cjs is SUPERSEDED: withdrawLiquidity is rejected post-resolution (audit F3). Set WITHDRAW_LP_CONFIRM=1 to run anyway (pre-resolution markets only).");
    process.exit(1);
  }
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  const usdc0 = await bal(conn, USDC_MINT, kp.publicKey);
  console.log(`before ${(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL} SOL · ${usdc0} mUSDC`);

  const recs = [];
  for (const pdaStr of MARKETS) {
    const market = new PublicKey(pdaStr);
    const rec = { ts: new Date().toISOString(), marketPda: pdaStr, txs: {} };
    try {
      const lp = await client.fetchLpPosition(market, kp.publicKey);
      const shares = lp ? Number(lp.shares.toString()) : 0;
      const deposited = lp ? Number(lp.collateralDeposited.toString()) / 1e6 : 0;
      console.log(`\n--- ${pdaStr.slice(0, 8)}… shares=${shares} deposited=${deposited} mUSDC`);
      rec.shares = shares; rec.collateralDepositedUsdc = deposited;
      if (!shares) { rec.note = "no LP shares"; console.log("  no LP shares — skip"); recs.push(rec); continue; }
      const mkt = await client.fetchMarket(market);
      if (mkt && mkt.resolved) { rec.note = "resolved — withdrawLiquidity is rejected post-resolution; use redeem-lp-tokens.cjs"; console.log("  resolved — skip (use redeem-lp-tokens.cjs)"); recs.push(rec); continue; }
      const w = await sendTx(conn, () => client.send.withdrawLiquidity(market, lp.shares));
      rec.txs.withdrawLiquidity = typeof w === "string" ? w : w.signature || String(w);
      console.log(`  withdraw: ${rec.txs.withdrawLiquidity}`);
      await sleep(1000);
      const yesMint = client.yesMint(market);
      const noMint = client.noMint(market);
      const yes = await bal(conn, yesMint, kp.publicKey);
      const no = await bal(conn, noMint, kp.publicKey);
      console.log(`  tokens after withdraw: YES ${yes} · NO ${no}`);
      rec.tokensAfterWithdraw = { yes, no };
      const pair = Math.min(yes, no);
      if (pair > 0) {
        const r = await sendTx(conn, () => client.send.redeemPair(market, Math.floor(pair * 1e6)));
        rec.txs.redeemPair = typeof r === "string" ? r : r.signature || String(r);
        console.log(`  redeemPair ${pair}: ${rec.txs.redeemPair}`);
        await sleep(1000);
      }
      // Any winning-side remainder: claimWinnings (idempotent-ish; skip on error).
      try {
        const c = await sendTx(conn, () => client.send.claimWinnings(market));
        rec.txs.claimWinnings = typeof c === "string" ? c : c.signature || String(c);
        console.log(`  claimWinnings: ${rec.txs.claimWinnings}`);
      } catch (e) {
        console.log(`  claimWinnings skipped: ${e.message.slice(0, 100)}`);
        rec.txs.claimWinnings = null;
      }
      try {
        const l = await sendTx(conn, () => client.send.claimLpResiduals(market));
        rec.txs.claimLpResiduals = typeof l === "string" ? l : l.signature || String(l);
        console.log(`  claimLpResiduals: ${rec.txs.claimLpResiduals}`);
      } catch (e) {
        console.log(`  claimLpResiduals skipped: ${e.message.slice(0, 100)}`);
        rec.txs.claimLpResiduals = null;
      }
    } catch (e) {
      console.log(`  FAILED: ${e.message}`);
      rec.error = e.message;
    }
    recs.push(rec);
  }
  const usdc1 = await bal(conn, USDC_MINT, kp.publicKey);
  console.log(`\nafter ${(await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL} SOL · ${usdc1} mUSDC (delta ${(usdc1 - usdc0).toFixed(6)} mUSDC)`);
  fs.appendFileSync(path.join(DATA_DIR, "lp-withdrawals.jsonl"), recs.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log("LP WITHDRAWAL DONE");
}

main().catch((e) => { console.error("WITHDRAW-ERR", e); process.exit(1); });
