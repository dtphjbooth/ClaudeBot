// /why: reads a sample log and reports where trades stopped
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectWhy, formatWhy, reasonKey } from "../src/why.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "why-"));
const file = path.join(dir, "journal.jsonl");
const at = (hAgo: number) => new Date(Date.now() - hAgo * 3_600_000).toISOString();
const lines = [
  { time: at(24 * 20), event: "halt", reason: "too old to count" },
  { time: at(100), event: "halt", reason: "3 AI failures in a row (timeout)" },
  { time: at(90), event: "candidates", ranked: [{ asset: "TAO·1a2b" }, { asset: "ZEC" }] },
  { time: at(90), event: "decision", asset: "TAO·1a2b", trigger: { kind: "entry_candidate" }, decision: { action: "hold", why: "rug risk 0.45 > 0.3" } },
  { time: at(80), event: "decision", asset: "ZEC", trigger: { kind: "entry_candidate" }, decision: { action: "hold", why: "confidence 0.41 < 0.55" } },
  { time: at(75), event: "decision", asset: "ALM·6740", trigger: { kind: "entry_candidate" }, verdict: { reasons: { data_problem: "volume is zero on most recent bars" } }, decision: { action: "hold", why: "AI flagged a likely data problem (0.7)" } },
  { time: at(74), event: "decision", asset: "ALM·6740", trigger: { kind: "entry_candidate" }, verdict: { reasons: { data_problem: "17 of 20 bars have zero volume" } }, decision: { action: "hold", why: "AI flagged a likely data problem (0.8)" } },
  { time: at(70), event: "decision", asset: "ZEC", trigger: { kind: "entry_candidate" }, decision: { action: "buy", why: "ok" } },
  { time: at(70), event: "risk_check", side: "buy", result: { ok: false, rule: "trade $14.90 under the $20 minimum" } },
  { time: at(60), event: "discovery_reject", reason: "too new (0.1h old)" },
  { time: at(59), event: "discovery_reject", reason: "too new (0.3h old)" },
  { time: at(58), event: "discovery_reject", reason: "top wallets hold 57.3%" },
  { time: at(50), event: "discovery_watch", token: "TAO·1a2b", facts: { lane: "trend" } },
  { time: at(40), event: "discovery_refresh", note: "27 coins seen, 6 checked" },
  { time: at(30), event: "scout_brief" },
  { time: at(20), event: "data_error", feed: "news https://cointelegraph.com/rss" },
];
fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");

assert.equal(reasonKey("too new (0.1h old)"), "too new");
assert.equal(reasonKey("confidence 0.41 < 0.55"), "confidence # < #");
const s = await collectWhy(file, 7);
assert.equal(s.halts.length, 1, "old halt outside the window ignored");
assert.equal(s.asked, 5); assert.equal(s.buys, 1);
assert.equal(s.discoveryRejects.get("too new"), 2);
assert.equal(s.riskBlocks.get("trade # under the # minimum"), 1);
const txt = formatWhy(s, { paused: false, halted: null, bearSwitchBlocking: true, discoveryOn: true });
assert.match(txt, /halted 1 time/);
assert.match(txt, /cointelegraph\.com/);
assert.match(txt, /Claude's latest explanation: "ALM·6740: 17 of 20 bars have zero volume"/);
assert.ok(txt.length < 4000);
assert.match(formatWhy(s, { paused: false, halted: "3 AI failures in a row", bearSwitchBlocking: true, discoveryOn: true }), /HALTED right now/);
const empty = formatWhy(await collectWhy(path.join(dir, "missing.jsonl"), 7), { paused: false, halted: null, bearSwitchBlocking: true, discoveryOn: true });
assert.match(empty, /No coin produced a buy signal/);
console.log("✓ /why: halts, signals, Claude's reasons, risk blocks, discovery and data problems summarised");
console.log("\nWhy tests passed");
