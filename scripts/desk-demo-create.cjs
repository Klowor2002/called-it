// Create ONE market for the Resolution Desk demo (create-only; the Desk
// proposes/challenges/finalizes it). Mirrors agent-loop.cjs market creation:
// strike = round(current SOL price), 360 s duration, 50 mUSDC seed.
// Devnet only; key in-process only, never printed.
const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE = process.env.WALLET || "../keys/devnet-wallet.json";
const DURATION_SECS = 360;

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
async function solPriceUsd() {
  for (const [name, url] of [
    ["coingecko", "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd"],
    ["coinbase", "https://api.coinbase.com/v2/prices/SOL-USD/spot"],
  ]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const j = await res.json();
      const p = name === "coingecko" ? j.solana.usd : Number(j.data.amount);
      if (p > 0) return p;
    } catch (e) { console.log(`  price source ${name} failed: ${e.message}`); }
  }
  throw new Error("all price sources failed");
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  const price = await solPriceUsd();
  const strike = Math.round(price);
  const end = new Date(Date.now() + DURATION_SECS * 1000);
  const question = `Will SOL trade above $${strike} at ${String(end.getUTCHours()).padStart(2, "0")}:${String(end.getUTCMinutes()).padStart(2, "0")} UTC? (SOL $${price.toFixed(2)} at creation)`;
  console.log(`price $${price.toFixed(2)} strike $${strike} end ${end.toISOString()}`);
  console.log(`question: ${question}`);
  let created = await sendTx(conn, () =>
    client.send.createMarket({ name: question, durationSecs: DURATION_SECS, initialPriceBps: 5000, depositUsdc: 50 }),
  );
  if (typeof created === "string") {
    // ws confirm timed out: tx landed, but the SDK returned only the sig.
    // Recover the market by its unique on-chain name (agent-loop pattern).
    const all = await client.fetchAllMarkets(443);
    const dec = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");
    const match = all.find((m) => m.account.authority.equals(kp.publicKey) && dec(m.account.name) === question);
    if (!match) throw new Error(`createMarket tx ${created} confirmed but no market named "${question}" found`);
    created = { marketPda: match.publicKey.toBase58(), marketId: match.account.marketId.toString(), signature: created };
    console.log(`  (recovered market from on-chain state after ws timeout)`);
  }
  console.log(`DESK-DEMO-MARKET pda=${created.marketPda} id=${created.marketId} sig=${created.signature}`);
  console.log(`open it: https://pm-amm-devnet.vercel.app/market/${created.marketId}`);
}
main().catch((e) => { console.error("CREATE-ERR", e.message); process.exit(1); });
