const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");
(async () => {
  const conn = new Connection("https://api.devnet.solana.com", "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("../keys/devnet-wallet.json", "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y"), new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"));
  const q = process.argv[2];
  const all = await client.fetchAllMarkets(443);
  const dec = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");
  const mine = all.filter((m) => m.account.authority.equals(kp.publicKey));
  const match = mine.find((m) => dec(m.account.name) === q);
  if (!match) { console.log("NOT FOUND. own markets:", mine.map((m) => dec(m.account.name)).join(" | ")); process.exit(1); }
  console.log(JSON.stringify({ pda: match.publicKey.toBase58(), id: match.account.marketId.toString(), resolved: !!match.account.resolved, endTs: match.account.endTs.toString() }));
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
