// Called It — Resolution Desk CLI (Step 5).
//
// Predict's pm-AMM resolves through a single authority with no dispute
// process. The Desk adds the missing layer on top of the same program:
//
//   propose(outcome, evidence[]) -> challenge window (default 600 s)
//   -> finalize (on-chain resolveMarket) -> winners claim via pm-AMM.
//
// State machine per market: OPEN -> PROPOSED -> (CHALLENGED -> PROPOSED)*
// -> FINALIZED. A challenge blocks finalization until a fresh proposal with
// counter-evidence is made and its own window passes unchallenged.
//
// Bond honesty note: the pm-AMM has no on-chain dispute-bond instruction,
// so a challenge's bond is a RECORDED commitment in proposals.jsonl
// (challenger + bondUsdc + counter-evidence), not escrowed funds. The Desk
// never claims otherwise in the README or the demo.
//
//   node resolution-desk.cjs propose <marketPda> <yes|no> <evidenceUrl,...>
//   node resolution-desk.cjs challenge <marketPda> <bondUsdc> <evidenceUrl,...>
//   node resolution-desk.cjs finalize <marketPda>
//   node resolution-desk.cjs list
//
// Devnet only; key in-process only, never printed.
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const WALLET_FILE = process.env.WALLET || "../keys/devnet-wallet.json";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const PROPOSALS = path.join(DATA_DIR, "proposals.jsonl");
const RESOLUTIONS = path.join(DATA_DIR, "resolutions.jsonl");
const CHALLENGE_WINDOW_SECS = Number(process.env.CHALLENGE_WINDOW_SECS || 600);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const decodeName = (raw) => Buffer.from(Array.isArray(raw) ? raw : Array.from(raw || [])).toString("utf8").replace(/\0+$/g, "");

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
function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
function appendJsonl(file, rec) { fs.appendFileSync(file, JSON.stringify(rec) + "\n"); }
function loadClient() {
  const conn = new Connection(RPC, "confirmed");
  const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"))));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  return { conn, kp, client: PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT) };
}
async function fetchOwnMarkets(client, kp) {
  const all = await client.fetchAllMarkets(443);
  return all.filter((m) => m.account.authority.equals(kp.publicKey));
}
function openProposal(pdaStr) {
  const props = readJsonl(PROPOSALS).filter((p) => p.marketPda === pdaStr);
  if (!props.length) return null;
  // L3: the LATEST row for the market is the desk state — a FINALIZED row
  // closes the market, even though the earlier PROPOSED row is still in
  // the file. (Before this fix, list showed desk=PROPOSED for finalized
  // markets and re-propose was refused.)
  if (props[props.length - 1].status === "FINALIZED") return null;
  const open = props.filter((p) => p.status !== "FINALIZED");
  return open.length ? open[open.length - 1] : null;
}

async function cmdPropose(args) {
  const [pdaStr, side, evidenceCsv] = args;
  if (!pdaStr || !["yes", "no"].includes(side)) {
    console.error("usage: propose <marketPda> <yes|no> <evidenceUrl,...>");
    process.exit(2);
  }
  const { client, kp } = loadClient();
  const market = new PublicKey(pdaStr);
  const m = await client.fetchMarket(market);
  if (!m) { console.error("market not found on-chain"); process.exit(1); }
  if (m.resolved) { console.error("market already resolved on-chain — nothing to propose"); process.exit(1); }
  const now = Math.floor(Date.now() / 1000);
  if (m.endTs.toNumber() > now) { console.error(`market not expired yet (endTs ${m.endTs.toNumber()}, now ${now})`); process.exit(1); }
  const existing = openProposal(pdaStr);
  if (existing && existing.status === "PROPOSED") {
    console.error(`open proposal already exists (proposed ${existing.proposedAt}, window ${existing.challengeWindowSecs}s) — challenge it or wait for finalize`);
    process.exit(1);
  }
  const rec = {
    kind: "proposal", ts: nowIso(), marketPda: pdaStr,
    marketId: m.marketId.toString(), question: decodeName(m.account ? m.account.name : m.name),
    outcomeYes: side === "yes",
    evidenceUrls: evidenceCsv ? evidenceCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
    proposer: kp.publicKey.toBase58(), proposedAt: now,
    challengeWindowSecs: CHALLENGE_WINDOW_SECS, status: "PROPOSED",
  };
  appendJsonl(PROPOSALS, rec);
  console.log(`PROPOSED ${side.toUpperCase()} for ${pdaStr} — challenge window ${CHALLENGE_WINDOW_SECS}s (until ${new Date((now + CHALLENGE_WINDOW_SECS) * 1000).toISOString()})`);
}

async function cmdChallenge(args) {
  const [pdaStr, bondUsdc, evidenceCsv] = args;
  if (!pdaStr || !bondUsdc) { console.error("usage: challenge <marketPda> <bondUsdc> <evidenceUrl,...>"); process.exit(2); }
  const { kp } = loadClient();
  const prop = openProposal(pdaStr);
  if (!prop || prop.status !== "PROPOSED") { console.error("no open PROPOSED proposal to challenge for this market"); process.exit(1); }
  const now = Math.floor(Date.now() / 1000);
  if (now > prop.proposedAt + prop.challengeWindowSecs) { console.error("challenge window already elapsed — finalize instead"); process.exit(1); }
  // L5: a bond must be a real positive number, and the challenger must differ
  // from the proposer — otherwise a zero/NaN/negative "bond" (or a self-
  // challenge) could stall finalization for free.
  const bond = Number(bondUsdc);
  if (!Number.isFinite(bond) || bond <= 0) { console.error("bondUsdc must be a positive number (mUSDC)"); process.exit(2); }
  if (kp.publicKey.toBase58() === prop.proposer) { console.error("challenger must differ from proposer"); process.exit(2); }
  const rec = {
    kind: "challenge", ts: nowIso(), marketPda: pdaStr, marketId: prop.marketId,
    challenger: kp.publicKey.toBase58(), bondUsdc: bond,
    counterEvidenceUrls: evidenceCsv ? evidenceCsv.split(",").map((s) => s.trim()).filter(Boolean) : [],
    againstProposalAt: prop.proposedAt, status: "CHALLENGED",
    note: "bond is a recorded commitment (no on-chain escrow instruction exists in pm-AMM); challenge blocks finalize until a fresh proposal passes unchallenged",
  };
  appendJsonl(PROPOSALS, rec);
  // Mark the proposal challenged (append a status record; openProposal reads latest).
  appendJsonl(PROPOSALS, { ...prop, kind: "proposal-status", ts: nowIso(), status: "CHALLENGED" });
  console.log(`CHALLENGED proposal for ${pdaStr} — bond ${bondUsdc} mUSDC recorded; finalize is blocked until a fresh proposal passes its window unchallenged`);
}

async function cmdFinalize(args) {
  const [pdaStr] = args;
  if (!pdaStr) { console.error("usage: finalize <marketPda>"); process.exit(2); }
  const { conn, client, kp } = loadClient();
  const prop = openProposal(pdaStr);
  if (!prop || prop.status !== "PROPOSED") { console.error("no open PROPOSED proposal to finalize (challenged, finalized, or none)"); process.exit(1); }
  const now = Math.floor(Date.now() / 1000);
  if (now < prop.proposedAt + prop.challengeWindowSecs) {
    console.error(`challenge window still open until ${new Date((prop.proposedAt + prop.challengeWindowSecs) * 1000).toISOString()} (${prop.proposedAt + prop.challengeWindowSecs - now}s left)`);
    process.exit(1);
  }
  const market = new PublicKey(pdaStr);
  const m = await client.fetchMarket(market);
  if (m && m.resolved) { console.error("market already resolved on-chain"); process.exit(1); }
  const sig = await sendTx(conn, () => client.send.resolveMarket(market, prop.outcomeYes ? "yes" : "no"));
  const sigStr = typeof sig === "string" ? sig : sig.signature || String(sig);
  console.log(`FINALIZED ${prop.outcomeYes ? "YES" : "NO"} on-chain: ${sigStr}`);
  // L4: record whether this proposal was ever challenged (the Desk demo
  // market 191071031061202 went through a real CHALLENGED arc).
  const wasChallenged = readJsonl(PROPOSALS).some((p) => p.marketPda === pdaStr && p.status === "CHALLENGED");
  appendJsonl(RESOLUTIONS, {
    ts: nowIso(), marketId: prop.marketId, marketPda: pdaStr, outcomeYes: prop.outcomeYes,
    evidence: prop.evidenceUrls.join(", "), resolver: "called-it-resolution-desk",
    proposalAt: prop.proposedAt, challengeWindowSecs: prop.challengeWindowSecs,
    challenged: wasChallenged, txs: { resolve: sigStr },
  });
  appendJsonl(PROPOSALS, { ...prop, kind: "proposal-status", ts: nowIso(), status: "FINALIZED" });
  // Best-effort: claim our own winnings + LP residuals (harmless if none).
  for (const [name, fn] of [["claimWinnings", () => client.send.claimWinnings(market)], ["claimLpResiduals", () => client.send.claimLpResiduals(market)]]) {
    try { await sendTx(conn, fn); console.log(`  ${name}: ok`); } catch (e) { console.log(`  ${name}: skipped (${e.message.slice(0, 80)})`); }
  }
}

async function cmdList() {
  const { client, kp } = loadClient();
  const mine = await fetchOwnMarkets(client, kp);
  const now = Math.floor(Date.now() / 1000);
  console.log(`own markets: ${mine.length}`);
  for (const m of mine) {
    const pda = m.publicKey.toBase58();
    const prop = openProposal(pda);
    console.log(`- ${m.account.marketId.toString()} ${pda.slice(0, 8)}… "${decodeName(m.account.name).slice(0, 60)}" resolved=${!!m.account.resolved} expired=${m.account.endTs.toNumber() < now} desk=${prop ? prop.status : "OPEN"}`);
  }
  const props = readJsonl(PROPOSALS);
  console.log(`desk records: ${props.length} (proposals.jsonl)`);
}

(async () => {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === "propose") await cmdPropose(args);
  else if (cmd === "challenge") await cmdChallenge(args);
  else if (cmd === "finalize") await cmdFinalize(args);
  else if (cmd === "list") await cmdList();
  else { console.error("usage: resolution-desk.cjs <propose|challenge|finalize|list> …"); process.exit(2); }
})().catch((e) => { console.error("DESK-ERR", e.message); process.exit(1); });
