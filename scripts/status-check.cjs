// One-off status check: wallet balances + stranded market states (read-only).
const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const STRANDED = [
  { pda: "5arhDE8V7mKfKxQqQqQqQqQqQqQqQqQqQqQqQqQqQqQqQqQqQq", id: 87449436558384 },
  { pda: "9wYXhuijRuv5vem2xVXaTonK8BcSh97G2WDUdEBtjBpc", id: 144790652191215 },
];

(async () => {
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("../keys/devnet-wallet.json", "utf8"))));
  const conn = new Connection(RPC, "confirmed");
  const sol = await conn.getBalance(kp.publicKey);
  const ata = getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey);
  let musdc = 0;
  try {
    const bal = await conn.getTokenAccountBalance(ata);
    musdc = Number(bal.value.amount) / 1e6;
  } catch (e) { musdc = -1; }
  console.log(JSON.stringify({ wallet: kp.publicKey.toBase58(), sol: sol / 1e9, musdc }));

  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  const markets = await client.fetchAllMarkets(443);
  console.log("totalMarkets:", markets.length);
  const decodeName = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");
  for (const m of markets) {
    if (!m.account.authority.equals(kp.publicKey)) continue;
    const a = m.account;
    console.log(JSON.stringify({
      id: a.marketId.toString(), pda: m.publicKey.toBase58(),
      name: decodeName(a.name),
      resolved: a.resolved ?? null,
      outcome: a.outcome ?? a.winningOutcome ?? null,
      endTs: a.endTs ? a.endTs.toString() : null,
      yesReserve: a.yesReserve ? a.yesReserve.toString() : null,
      noReserve: a.noReserve ? a.noReserve.toString() : null,
    }));
  }
})().catch((e) => { console.error("STATUS-ERR", e.message); process.exit(1); });
