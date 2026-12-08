/**
 * sync-data.cjs — copy the agent loop's public outputs (repo/data) into the
 * frontend's public/data so `vite build` / Vercel serves them as static files.
 * Run before build/deploy: `npm run sync-data`. Missing files are skipped
 * (the app renders honest empty states until the first live loop run).
 */
const fs = require("node:fs");
const path = require("node:path");

const src = path.join(__dirname, "..", "..", "data");
const dst = path.join(__dirname, "..", "public", "data");
fs.mkdirSync(dst, { recursive: true });
for (const f of ["feed.jsonl", "scores.jsonl", "leaderboard.json", "proposals.jsonl", "resolutions.jsonl"]) {
  const from = path.join(src, f);
  if (fs.existsSync(from)) {
    fs.copyFileSync(from, path.join(dst, f));
    console.log(`synced ${f}`);
  } else {
    console.log(`skip ${f} (not yet produced by the agent loop)`);
  }
}
