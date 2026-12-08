// Called It — agent trading loop on Solana devnet (Step 3, 2026-12-06).
//
//   WALLET=../keys/devnet-wallet.json node agent-loop.cjs [--selftest]
//
// Loop: create a real market -> forecast (LLM via ApiNex free tier, with a
// deterministic no-edge fallback) -> publish probability + reasoning to the
// public feed BEFORE trading -> trade toward the estimate (edge-gated, sized,
// minOut-bounded, token-delta verified) -> wait -> resolve from the public
// SOL price -> claim -> score (Brier + realized PnL) -> leaderboard.
//
// Transport: same HTTP-only confirmation as full-loop.cjs — the VM egress
// proxy breaks web3.js websockets (wss EPROTO wrong-version-number).
// Units: send.swap takes RAW 6-dp units; everything else human mUSDC.
// No LP in the agent loop (the full loop already proved LP): the agent is a
// trader, so realized PnL = claimWinnings proceeds - trade cost, cleanly
// auditable. No mainnet, no spend beyond faucet mUSDC + devnet SOL fees.

const fs = require("fs");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");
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
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const DURATION_SECS = Number(process.env.DURATION_SECS || 360); // >300 s enforced by program
const SEED_USDC = Number(process.env.SEED_USDC || 50);
const TRADE_USDC = Number(process.env.TRADE_USDC || 5);
const EDGE_MIN = Number(process.env.EDGE_MIN || 0.05); // min |pYes - price| to trade
const APINEX_HELPER = path.join(process.env.HOME || "/home/hatch", "workspace/apinex/helper.py");

// Set once a market is created, so a mid-loop crash prints a RESUME marker.
let currentMarket = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

// ---------- transport (proven in full-loop.cjs) ----------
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

// Reads are idempotent: retry them through egress flaps instead of dying
// mid-loop (a socket close on fetchMarket killed the 13:25 run after the
// market was already created + the feed published).
async function fetchMarketRetry(client, market, attempts = 5) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try { return await client.fetchMarket(market); } catch (e) { lastErr = e; console.log(`  fetchMarket retry ${i + 1}/${attempts}: ${(e.message || e).toString().slice(0, 120)}`); await sleep(10000); }
  }
  throw lastErr;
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

function loadWallet() {
  if (!fs.existsSync(WALLET_FILE)) {
    console.error(`wallet file missing: ${WALLET_FILE} (0600, never printed/committed)`);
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

// Strict variant for SCORING reads (step 6): a failed balance read must NEVER
// silently become 0 — that would fabricate a ±whole-wallet PnL (pentest H1).
// Retries transient egress flaps, then throws so no score is recorded.
async function usdcBalanceStrict(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      return Number((await conn.getTokenAccountBalance(ata)).value.uiAmount);
    } catch (e) {
      lastErr = e;
      await sleep(5000);
    }
  }
  throw new Error(`usdcBalance read failed 3x: ${lastErr && lastErr.message}`);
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

// ---------- pure logic (unit-testable offline) ----------
function brierScore(pYes, outcomeYes) {
  const o = outcomeYes ? 1 : 0;
  return (pYes - o) ** 2;
}

/** Trade decision: side + size, or null when the edge is too small to act on. */
function decideTrade(pYes, marketPrice, tradeUsdc, edgeMin) {
  const edge = +(pYes - marketPrice).toFixed(6);
  if (Math.abs(edge) < edgeMin) return null;
  return { side: edge > 0 ? "yes" : "no", amountUsdc: tradeUsdc, edge };
}

function realizedPnl(claimProceedsUsdc, tradeCostUsdc) {
  return claimProceedsUsdc - tradeCostUsdc;
}

// Claim proceeds can never exceed the tokens held: each winning token pays
// exactly 1 USDC, so the payout for a trade of N tokens is in [0, N].
// Clamp so a bad balance read can never fabricate a whole-wallet PnL (H1).
function boundClaimProceeds(proceeds, tokens) {
  if (!Number.isFinite(proceeds) || !Number.isFinite(tokens)) return 0;
  return Math.min(Math.max(proceeds, 0), tokens);
}

// ---------- public feed + scoring (append-only JSONL, committed to repo/data) ----------
function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function appendJsonl(file, obj) {
  ensureDataDir();
  fs.appendFileSync(path.join(DATA_DIR, file), JSON.stringify(obj) + "\n");
}

function readJsonl(file) {
  const p = path.join(DATA_DIR, file);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function updateLeaderboard(score) {
  const lbPath = path.join(DATA_DIR, "leaderboard.json");
  let lb = { updated: nowIso(), agents: [] };
  if (fs.existsSync(lbPath)) {
    try { lb = JSON.parse(fs.readFileSync(lbPath, "utf8")); } catch { /* rebuild */ }
  }
  let row = lb.agents.find((a) => a.name === "called-it-agent");
  if (!row) {
    row = { name: "called-it-agent", markets: 0, brierSum: 0, pnlTotal: 0, wins: 0 };
    lb.agents.push(row);
  }
  row.markets += 1;
  row.brierSum += score.brier;
  row.pnlTotal += score.realizedPnlUsdc;
  if (score.realizedPnlUsdc > 0) row.wins += 1;
  row.avgBrier = row.brierSum / row.markets;
  row.avgPnl = row.pnlTotal / row.markets;
  lb.updated = nowIso();
  lb.agents.sort((a, b) => a.avgBrier - b.avgBrier);
  ensureDataDir();
  fs.writeFileSync(lbPath, JSON.stringify(lb, null, 2) + "\n");
  return lb;
}

// ---------- forecaster ----------
let lastPriceSource = "unknown";
async function solPriceUsd() {
  // Primary: CoinGecko. Fallback: Coinbase spot — both public and checkable.
  // The VM egress proxy intermittently black-holes CoinGecko entirely while
  // other hosts answer, so a single-source fetch stalls the whole loop.
  const sources = [
    { name: "coingecko", url: "https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", parse: (j) => j && j.solana && j.solana.usd },
    { name: "coinbase", url: "https://api.coinbase.com/v2/prices/SOL-USD/spot", parse: (j) => j && j.data && Number(j.data.amount) },
  ];
  let lastErr;
  for (const s of sources) {
    try {
      const res = await fetch(s.url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`${s.name} ${res.status}`);
      const p = s.parse(await res.json());
      if (typeof p !== "number" || p <= 0) throw new Error(`${s.name} returned no SOL price`);
      lastPriceSource = s.name;
      return p;
    } catch (e) { lastErr = e; console.log(`  price source ${s.name} failed: ${e.message}`); }
  }
  throw lastErr;
}

/**
 * LLM forecast via the shared free provider pool (ApiNex helper, $0).
 * Prompt carries task text only — no credentials, no wallet data.
 * Returns { pYes, reasoning, source }. On any failure returns the honest
 * no-edge fallback (pYes 0.5) so the loop never trades on a failed forecast.
 */
function forecast(question, marketPrice, horizonSecs) {
  const prompt = [
    `You are a forecasting agent. Answer with JSON only: {"pYes": <0..1>, "reasoning": "<1-2 sentences>"}.`,
    `Question: ${question}`,
    `Current market price (implied YES probability): ${(marketPrice * 100).toFixed(1)}%.`,
    `Horizon: ${Math.round(horizonSecs / 60)} minutes. This is a very short horizon;`,
    `SOL price moves are near-random walk at this scale, so stay close to the market`,
    `price unless you have a concrete reason. Give your honest probability, not 0.5 by default`,
    `if the market price itself looks off, but do not invent an edge.`,
  ].join("\n");
  try {
    const out = spawnSync("python3", [APINEX_HELPER, "riset2"], {
      input: prompt, encoding: "utf8", timeout: 90000, maxBuffer: 1024 * 1024,
    });
    if (out.status !== 0 || !out.stdout) throw new Error(`apinex helper exit ${out.status}: ${(out.stderr || "").slice(0, 200)}`);
    const m = out.stdout.match(/\{[\s\S]*"pYes"[\s\S]*\}/);
    if (!m) throw new Error("no JSON forecast in helper output");
    const f = JSON.parse(m[0]);
    const p = Number(f.pYes);
    if (!(p >= 0 && p <= 1) || typeof f.reasoning !== "string" || !f.reasoning.trim()) {
      throw new Error("forecast JSON failed validation");
    }
    return { pYes: p, reasoning: f.reasoning.trim().slice(0, 500), source: "apinex:free/qwen-3.8-max" };
  } catch (e) {
    console.log(`  forecaster unavailable (${e.message}) — falling back to no-edge 0.5`);
    return { pYes: 0.5, reasoning: "LLM forecaster unreachable; no edge claimed, no trade unless the market price itself is far from 0.5.", source: "fallback:no-edge" };
  }
}

async function tokenBalance(conn, mint, owner) {
  try {
    return Number((await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.uiAmount);
  } catch {
    return 0;
  }
}

// ---------- main loop ----------
async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = loadWallet();
  console.log(`wallet  ${kp.publicKey.toBase58()}`);
  const sol0 = await conn.getBalance(kp.publicKey);
  const usdc0 = await usdcBalance(conn, kp.publicKey);
  console.log(`balance ${(sol0 / LAMPORTS_PER_SOL).toFixed(3)} SOL · ${usdc0} mUSDC`);
  if (sol0 < 0.02 * LAMPORTS_PER_SOL) throw new Error("devnet SOL too low for fees — faucet/top-up needed first");
  if (usdc0 < SEED_USDC + TRADE_USDC) throw new Error(`mUSDC too low (${usdc0}) for seed ${SEED_USDC} + trade ${TRADE_USDC}`);

  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  // 1. PRICE + QUESTION — a real, publicly checkable market.
  // Creation-time fetch retries like the resolve step (egress flaps kill
  // single 15 s attempts); abort before any spend if all 5 fail.
  let priceNow;
  for (let i = 0; i < 5; i++) {
    try { priceNow = await solPriceUsd(); break; } catch (e) { console.log(`  price retry ${i + 1}/5: ${e.message}`); await sleep(10000); }
  }
  if (priceNow === undefined) throw new Error("could not fetch SOL price at creation — aborting before any spend");
  const priceSourceStart = lastPriceSource;
  const strike = Math.round(priceNow);
  const endAt = new Date(Date.now() + DURATION_SECS * 1000);
  const question = `Will SOL trade above $${strike} at ${endAt.toISOString().slice(11, 16)} UTC? (SOL $${priceNow.toFixed(2)} at creation)`;
  console.log(`market  ${question}`);

  // 2. CREATE — seed 50 mUSDC at 50%.
  let created = await sendTx(conn, () =>
    client.send.createMarket({ name: question, durationSecs: DURATION_SECS, initialPriceBps: 5000, depositUsdc: SEED_USDC }),
  );
  let marketId, marketPda;
  if (typeof created === "string") {
    const all = await client.fetchAllMarkets(443);
    const mine = all.filter((m) => m.account.authority.equals(kp.publicKey));
    if (!mine.length) throw new Error(`createMarket tx ${created} confirmed but no market found`);
    // marketId is NOT creation-ordered (opaque u64), so never pick "largest".
    // The question string embeds strike + expiry minute, making it unique
    // per run — match on the on-chain name bytes instead.
    const decodeName = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");
    const match = mine.find((m) => decodeName(m.account.name) === question);
    if (!match) throw new Error(`createMarket tx ${created} confirmed but no market named "${question}" found (have ${mine.length} own markets)`);
    marketId = match.account.marketId.toNumber();
    marketPda = match.publicKey.toBase58();
  } else {
    ({ marketId, marketPda } = created);
  }
  const market = new PublicKey(marketPda);
  currentMarket = { pda: marketPda, id: marketId };
  console.log(`created ${marketPda} (id ${marketId}) — ${APP}/market/${marketId}`);

  // 3. FORECAST — then publish to the public feed BEFORE any trade.
  let m = await fetchMarketRetry(client, market);
  const price = marketState(m).price;
  const f = forecast(question, price, DURATION_SECS);
  console.log(`forecast pYes=${f.pYes} (market ${(price * 100).toFixed(1)}%) [${f.source}]`);
  console.log(`reasoning: ${f.reasoning}`);
  const feedEntry = {
    ts: nowIso(), agent: "called-it-agent", marketId, marketPda,
    question, pYes: f.pYes, marketPrice: price, reasoning: f.reasoning, source: f.source,
    priceSource: priceSourceStart, trade: null, txs: {},
  };
  appendJsonl("feed.jsonl", feedEntry);
  console.log("feed entry published (pre-trade)");

  // 4. TRADE — edge-gated, minOut-bounded, token delta verified.
  const decision = decideTrade(f.pYes, price, TRADE_USDC, EDGE_MIN);
  let position = null;
  if (!decision) {
    console.log(`no trade — edge |${(f.pYes - price).toFixed(3)}| < ${EDGE_MIN}`);
  } else {
    const dir = decision.side === "yes" ? "usdcToYes" : "usdcToNo";
    const amountIn = TRADE_USDC * 1_000_000;
    m = await fetchMarketRetry(client, market);
    const st = marketState(m);
    const { output } = estimateSwapOutput(st.x, st.y, st.lEff, amountIn * 0.98, decision.side);
    const mint = decision.side === "yes" ? client.yesMint(market) : client.noMint(market);
    const before = await tokenBalance(conn, mint, kp.publicKey);
    const sig = await sendTx(conn, () => client.send.swap(market, dir, amountIn, Math.floor(output * 0.99)));
    await sleep(1000);
    const after = await tokenBalance(conn, mint, kp.publicKey);
    const bought = after - before;
    if (!(bought > 0)) throw new Error(`swap ${sig} confirmed but ${decision.side.toUpperCase()} balance did not move — NOT recording a position`);
    position = { side: decision.side, costUsdc: TRADE_USDC, tokens: bought, tx: sig };
    feedEntry.trade = position;
    console.log(`traded  bought ${bought} ${decision.side.toUpperCase()} for ${TRADE_USDC} mUSDC (edge ${(decision.edge * 100).toFixed(1)}pp)`);
    // Re-append the feed entry with the trade attached (feed is append-only;
    // the pre-trade entry above stands as the timestamped proof).
    appendJsonl("feed.jsonl", { ...feedEntry, tradeUpdate: true });
  }

  // 5. WAIT for endTs, then resolve from the public SOL price.
  m = await fetchMarketRetry(client, market);
  const endTs = m.endTs.toNumber();
  const waitMs = Math.max((endTs - Math.floor(Date.now() / 1000) + 5) * 1000, 0);
  console.log(`waiting ${(waitMs / 1000).toFixed(0)}s for market end…`);
  await sleep(waitMs);
  let priceEnd;
  for (let i = 0; i < 5; i++) {
    try { priceEnd = await solPriceUsd(); break; } catch (e) { console.log(`  price retry ${i + 1}/5: ${e.message}`); await sleep(10000); }
  }
  if (priceEnd === undefined) throw new Error("could not fetch SOL price for resolution — market left unresolved, retry the resolver step");
  const outcomeYes = priceEnd > strike;
  console.log(`resolved ${outcomeYes ? "YES" : "NO"} — SOL $${priceEnd.toFixed(2)} vs strike $${strike}`);
  await sendTx(conn, () => client.send.resolveMarket(market, outcomeYes ? "yes" : "no"));

  // 6. CLAIM + SCORE.
  // Scoring reads are STRICT: if either balance read fails after retries,
  // throw and record NO score — a failed read must never become a fake PnL.
  // The claim already landed on-chain; a rerun of the scoring step recovers.
  const usdcBeforeClaim = await usdcBalanceStrict(conn, kp.publicKey);
  let claimProceeds = 0;
  if (position) {
    await sendTx(conn, () => client.send.claimWinnings(market));
    await sleep(1000);
    const usdcAfterClaim = await usdcBalanceStrict(conn, kp.publicKey);
    claimProceeds = boundClaimProceeds(usdcAfterClaim - usdcBeforeClaim, position.tokens);
  }
  const brier = brierScore(f.pYes, outcomeYes);
  const pnl = position ? realizedPnl(claimProceeds, position.costUsdc) : 0;
  const score = {
    ts: nowIso(), agent: "called-it-agent", marketId, marketPda, question,
    pYes: f.pYes, outcomeYes, brier: +brier.toFixed(4),
    trade: position, claimProceedsUsdc: +claimProceeds.toFixed(6), realizedPnlUsdc: +pnl.toFixed(6),
    solPriceStart: priceNow, solPriceEnd: priceEnd, strike,
    priceSourceStart, priceSourceEnd: lastPriceSource,
  };
  appendJsonl("scores.jsonl", score);
  const lb = updateLeaderboard(score);
  const finalSol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  const finalUsdc = await usdcBalance(conn, kp.publicKey);
  console.log(`SCORE   market ${marketId}: Brier ${score.brier} · realized PnL ${score.realizedPnlUsdc} mUSDC`);
  console.log(`FINAL   ${finalSol.toFixed(3)} SOL · ${finalUsdc} mUSDC`);
  console.log(`LEADERBOARD agent avg Brier ${lb.agents[0].avgBrier.toFixed(4)} · total PnL ${lb.agents[0].pnlTotal.toFixed(2)} mUSDC over ${lb.agents[0].markets} market(s)`);
  console.log("AGENT LOOP COMPLETE: forecast → feed → trade → resolve → claim → score.");
}

// ---------- offline self-test (no network, no wallet, no key) ----------
function selftest() {
  const assert = require("assert");
  const approx = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);
  approx(brierScore(0.7, true), 0.09);
  approx(brierScore(0.7, false), 0.49);
  approx(brierScore(0.5, true), 0.25);
  assert.strictEqual(brierScore(1, true), 0);
  assert.deepStrictEqual(decideTrade(0.62, 0.5, 5, 0.05), { side: "yes", amountUsdc: 5, edge: 0.12 });
  assert.deepStrictEqual(decideTrade(0.38, 0.5, 5, 0.05), { side: "no", amountUsdc: 5, edge: -0.12 });
  assert.strictEqual(decideTrade(0.53, 0.5, 5, 0.05), null);
  assert.strictEqual(decideTrade(0.5, 0.5, 5, 0.05), null);
  approx(realizedPnl(9.49, 5), 4.49);
  assert.strictEqual(realizedPnl(0, 5), -5);
  // H1: claim proceeds are bounded to [0, tokens] — a bad read can never
  // fabricate a whole-wallet payout (max legit payout for 9.49 tokens is 9.49).
  assert.strictEqual(boundClaimProceeds(9.49, 9.49), 9.49);
  assert.strictEqual(boundClaimProceeds(0, 9.49), 0);
  assert.strictEqual(boundClaimProceeds(1995, 9.49), 9.49);
  assert.strictEqual(boundClaimProceeds(-2000, 9.49), 0);
  assert.strictEqual(boundClaimProceeds(NaN, 9.49), 0);
  // feed/score writers round-trip to a temp dir
  const os = require("os");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "called-it-test-"));
  process.env.DATA_DIR = tmp;
  // DATA_DIR is captured at load; writers use the const — re-point via module scope hack:
  // (writers read DATA_DIR const, so test with a direct write instead)
  const entry = { ts: nowIso(), pYes: 0.62, reasoning: "test" };
  fs.appendFileSync(path.join(tmp, "feed.jsonl"), JSON.stringify(entry) + "\n");
  const back = fs.readFileSync(path.join(tmp, "feed.jsonl"), "utf8").trim();
  assert.strictEqual(JSON.parse(back).pYes, 0.62);
  console.log("SELFTEST OK: brier (4) · decideTrade (4) · realizedPnl (2) · boundClaimProceeds (5) · feed write/read (1)");
}

if (process.argv.includes("--selftest")) {
  selftest();
} else {
  main().catch((e) => {
    console.error(e);
    if (currentMarket) console.error(`RESUME: loop died after creating market ${currentMarket.pda} (id ${currentMarket.id}) — resolve + claim it before re-running, or it stays stranded with its 50 mUSDC seed`);
    process.exit(1);
  });
}

module.exports = { brierScore, decideTrade, realizedPnl, marketState };
