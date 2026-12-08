// Called It — full pm-AMM loop proof on Solana devnet (DRAFT, 2026-12-05).
//
//   WALLET=../keys/devnet-wallet.json node full-loop.cjs
//   (deps: @pm-amm/sdk @solana/web3.js @anchor-lang/core @solana/spl-token)
//
// create market -> swap YES -> deposit LP -> wait for endTs -> resolve ->
// claimWinnings -> claimLpResiduals -> print final balances.
//
// Signatures verified against installed @pm-amm/sdk v0.2.0 .d.ts (2026-12-05):
// depositLiquidity(market, amountUsdc), claimWinnings(market),
// claimLpResiduals(market), resolveMarket(market, "yes"|"no").
//
// CommonJS on purpose: @anchor-lang/core is CJS (see kit §6 gotchas).
// Units: send.* takes USDC in HUMAN units except send.swap / send.redeemPair
// (raw 6-dp units). Quotes via @pm-amm/sdk/math, fee-aware (see quickstart).

const fs = require("fs");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber, priceFromReserves, estimateSwapOutput } = require("@pm-amm/sdk/math");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const APP = "https://pm-amm-devnet.vercel.app";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"); // devnet mUSDC, 6 dp
const WALLET_FILE = process.env.WALLET || "../keys/devnet-wallet.json";
// Minimum on-chain duration is 5 min EXCLUSIVE (program rejects exactly 300 s:
// "Invalid market duration: must be 5 min ≤ d ≤ 30 days" is enforced as d > 300).
// 360 s clears the floor and keeps the loop provable inside one run.
const DURATION_SECS = Number(process.env.DURATION_SECS || 360);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * HTTP-only confirmation: the VM egress proxy breaks web3.js websockets
 * (wss EPROTO wrong-version-number), so confirmTransaction() times out even
 * when the tx lands (proven 2026-12-05: faucet tx finalized on-chain while
 * confirmTransaction threw TransactionExpiredTimeoutError). Poll
 * getSignatureStatuses over plain HTTPS instead.
 */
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

/**
 * Run an SDK send; if its ws-based confirm times out, recover by confirming
 * the signature (carried on the error) over HTTP instead of failing the run.
 */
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

function loadWallet() {
  if (!fs.existsSync(WALLET_FILE)) {
    console.error(`wallet file missing: ${WALLET_FILE} (created 2026-12-05, 0600)`);
    process.exit(1);
  }
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
}

async function usdcBalance(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  try {
    return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount);
  } catch {
    return 0;
  }
}

async function ensureUsdc(conn, owner) {
  if ((await usdcBalance(conn, owner)) >= 100) return;
  console.log("claiming 1,000 mUSDC from the faucet…");
  const res = await fetch(`${APP}/api/faucet`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet: owner.toBase58() }),
  });
  const body = await res.json();
  if (!res.ok) {
    console.error(`faucet ${res.status}: ${body.error}`);
    process.exit(1);
  }
  await confirmHttp(conn, body.signature);
  if (body.sol) console.log(`faucet also sent ${body.sol} devnet SOL`);
}

async function ensureSol(conn, pubkey) {
  const bal = await conn.getBalance(pubkey);
  if (bal >= 0.05 * LAMPORTS_PER_SOL) return bal;
  console.log("requesting a devnet SOL airdrop…");
  const sig = await conn.requestAirdrop(pubkey, 1 * LAMPORTS_PER_SOL);
  await confirmHttp(conn, sig);
  return conn.getBalance(pubkey);
}

function marketState(m) {
  const now = Math.floor(Date.now() / 1000);
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - m.lastAccrualTs.toNumber(), 1));
  const x = i80f48ToNumber(m.reserveYes) * (lEff / lLast);
  const y = i80f48ToNumber(m.reserveNo) * (lEff / lLast);
  return { x, y, lEff, price: priceFromReserves(x, y, lEff) };
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = loadWallet();
  console.log(`wallet  ${kp.publicKey.toBase58()}`);

  await ensureUsdc(conn, kp.publicKey);
  const sol = await ensureSol(conn, kp.publicKey);
  console.log(
    `balance ${(sol / LAMPORTS_PER_SOL).toFixed(3)} SOL · ${await usdcBalance(conn, kp.publicKey)} mUSDC`,
  );

  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  // 1. CREATE — binary market, 50 mUSDC seed liquidity, 50% YES.
  // If the ws confirm times out, recover the PDA from our own markets on-chain.
  const marketName = `Called It loop ${new Date().toISOString().slice(0, 16)}`;
  let created = await sendTx(conn, () =>
    client.send.createMarket({
      name: marketName,
      durationSecs: DURATION_SECS,
      initialPriceBps: 5000,
      depositUsdc: 50,
    }),
  );
  let marketId;
  let marketPda;
  if (typeof created === "string") {
    // sendTx recovered only the signature: find our market on-chain.
    // marketId is NOT creation-ordered (opaque u64), so never pick "largest"
    // — match on the on-chain name bytes instead (pentest H3; the 7 Dec
    // agent-loop failure proved largest-id recovery lands on resolved markets).
    const all = await client.fetchAllMarkets(443);
    const mine = all.filter((m) => m.account.authority.equals(kp.publicKey));
    if (!mine.length) throw new Error(`createMarket tx ${created} confirmed but no market found`);
    const decodeName = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");
    const match = mine.find((m) => decodeName(m.account.name) === marketName);
    if (!match) throw new Error(`createMarket tx ${created} confirmed but no market named "${marketName}" found (have ${mine.length} own markets)`);
    marketId = match.account.marketId.toNumber();
    marketPda = match.publicKey.toBase58();
    console.log(`  (recovered market ${marketId} from on-chain state after ws timeout)`);
  } else {
    ({ marketId, marketPda } = created);
  }
  const market = new PublicKey(marketPda);
  console.log(`market  ${marketPda}  (id ${marketId})`);
  console.log(`open it: ${APP}/market/${marketId}`);

  // 2. SWAP — buy YES with 5 mUSDC (raw units, fee-aware quote, 1% slippage).
  let m = await client.fetchMarket(market);
  const before = marketState(m);
  const amountIn = 5_000_000;
  const { output } = estimateSwapOutput(before.x, before.y, before.lEff, amountIn * 0.98, "yes");
  await sendTx(conn, () => client.send.swap(market, "usdcToYes", amountIn, Math.floor(output * 0.99)));
  await sleep(1000);
  m = await client.fetchMarket(market);
  const yes = await conn.getTokenAccountBalance(
    getAssociatedTokenAddressSync(client.yesMint(market), kp.publicKey),
  );
  console.log(
    `bought  ${yes.value.uiAmountString} YES for 5 mUSDC → YES now ${(marketState(m).price * 100).toFixed(2)}%`,
  );

  // 3. LP — add 10 mUSDC of liquidity.
  await sendTx(conn, () => client.send.depositLiquidity(market, 10));
  await sleep(1000);
  m = await client.fetchMarket(market);
  console.log(`LP      +10 mUSDC deposited → YES ${(marketState(m).price * 100).toFixed(2)}%`);

  // 4. WAIT for endTs, then RESOLVE as market authority (YES wins this test).
  const endTs = m.endTs.toNumber();
  const waitMs = Math.max((endTs - Math.floor(Date.now() / 1000) + 5) * 1000, 0);
  console.log(`waiting ${(waitMs / 1000).toFixed(0)}s for market end…`);
  await sleep(waitMs);
  await sendTx(conn, () => client.send.resolveMarket(market, "yes"));
  console.log("resolved YES");

  // 5. CLAIM — winnings on the YES tokens, then LP residuals.
  await sendTx(conn, () => client.send.claimWinnings(market));
  await sendTx(conn, () => client.send.claimLpResiduals(market));
  await sleep(1000);
  const finalUsdc = await usdcBalance(conn, kp.publicKey);
  const finalSol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  console.log(`FINAL   ${finalSol.toFixed(3)} SOL · ${finalUsdc} mUSDC`);
  console.log("LOOP PROVEN: create → swap → LP → resolve → claim on devnet.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
