// Read-only: YES/NO token balances for all 6 of our markets.
// Hypothesis: claimLpResiduals mints YES+NO *tokens* (not USDC) to the LP;
// redeemPair (1 YES + 1 NO = 1 USDC) + claimWinnings convert them.
const fs = require("fs");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const MARKETS = [
  ["73292203070511", "8YCCPmMUQRJsdFCoFH49pLv1PafRp7HuZWkGfW7it5E2"],
  ["117273521639281", "7Ji2DEBXGX9XDz3wSj4Vr3enfHnvHLRgFTfMDjqkJyUe"],
  ["209258416305164", "6bGLUeijVXcZxU9uZdBKUK77qikdEd6qwBNYFcphxj4m"],
  ["87449436558384", "5arhDE8VYywsvFsPK12CbTdjxVjK7L7Vhc1XfRSKdf4n"],
  ["144790652191215", "9wYXhuijRuv5vem2xVXaTonK8BcSh97G2WDUdEBtjBpc"],
  ["252569493808930", "66TzWCp9oeU3SXvwgbDHvqcJ4ZqRLwAF1trd1e8D5mJh"],
];

(async () => {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync("../keys/devnet-wallet.json", "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);
  for (const [id, pdaStr] of MARKETS) {
    const market = new PublicKey(pdaStr);
    const lp = await client.fetchLpPosition(market, kp.publicKey).catch(() => null);
    const yes = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(client.yesMint(market), kp.publicKey)).then((b) => Number(b.value.uiAmount)).catch(() => 0);
    const no = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(client.noMint(market), kp.publicKey)).then((b) => Number(b.value.uiAmount)).catch(() => 0);
    const m = await client.fetchMarket(market);
    console.log(JSON.stringify({ id, resolved: m ? !!m.resolved : null,
      lpShares: lp ? lp.shares.toString() : null, lpExcessYes: lp ? lp.excessYes.toString() : null, lpExcessNo: lp ? lp.excessNo.toString() : null,
      yesTokens: yes, noTokens: no }));
  }
})().catch((e) => { console.error("ERR", e.message); process.exit(1); });
