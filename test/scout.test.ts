// Offline test of the Scout agent: fake news feeds and a fake Claude reply.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/state.js";
import { Scout, parseRss, matchHeadlines, cleanBrief, COIN_NAMES } from "../src/scout.js";
import { decide } from "../src/policy.js";

const cfg = loadConfig();
const now = new Date();
const rss = (items: [string, number][]) =>
  `<?xml version="1.0"?><rss><channel>${items
    .map(([t, hAgo]) => `<item><title><![CDATA[${t}]]></title><link>https://x/${encodeURIComponent(t)}</link><pubDate>${new Date(now.getTime() - hAgo * 3_600_000).toUTCString()}</pubDate></item>`)
    .join("")}</channel></rss>`;

// RSS parsing: CDATA, entities, dates
const parsed = parseRss(rss([["Zcash &amp; privacy coins rally", 1], ["Old story", 100]]), "coindesk.com");
assert.equal(parsed[0].title, "Zcash & privacy coins rally");
assert.equal(parsed.length, 2);
console.log("✓ RSS parsing (CDATA, entities, dates)");

// Matching: tickers as whole capital words, full names in any case; no false hits on common words
const heads = parseRss(rss([["Hackers drain $40M from NEAR bridge", 1], ["Bitcoin is near $90k", 2], ["Chainlink unveils new oracle", 3], ["Zcash surges 20%", 4], ["We link up with partners", 5]]), "x");
const m = (coin: string) => matchHeadlines(heads, { name: coin, symbol: coin, aliases: COIN_NAMES[coin] ?? [] }).map((h) => h.title);
assert.deepEqual(m("NEAR"), ["Hackers drain $40M from NEAR bridge"], "'near' in lower case isn't NEAR");
assert.deepEqual(m("LINK"), ["Chainlink unveils new oracle"], "'link' in lower case isn't LINK");
assert.deepEqual(m("ZEC"), ["Zcash surges 20%"]);
console.log("✓ headline matching: tickers in capitals, full names, no false hits on everyday words");

// Cleaning Claude's brief: unknown coins dropped, numbers clamped, tracked coins not suggested back, bad tickers dropped
const coins = ["ETH", "NEAR", "ZEC"].map((c) => ({ name: c, symbol: c, aliases: COIN_NAMES[c] }));
const b = cleanBrief(
  {
    market_mood: "Cautious",
    coins: [{ coin: "NEAR", news_risk: 1.4, sentiment: -2, summary: "Bridge hack" }, { coin: "FAKE", news_risk: 0.1, sentiment: 0, summary: "x" }],
    watch: [{ symbol: "$tao", why: "ETF filing" }, { symbol: "ETH", why: "x" }, { symbol: "not a ticker!", why: "x" }, { symbol: "TAO", why: "dupe" }],
  },
  coins, "m", 5,
);
assert.deepEqual(Object.keys(b.coins), ["NEAR"]);
assert.equal(b.coins.NEAR.newsRisk, 1); assert.equal(b.coins.NEAR.sentiment, -1);
assert.deepEqual(b.watch.map((w) => w.symbol), ["TAO"]);
console.log("✓ the brief is checked: unknown coins dropped, numbers clamped, only new tickers suggested");

// A full run: feeds -> Claude -> brief, then the same headlines don't trigger a second (paid) call
let calls = 0;
(globalThis as any).fetch = async () => ({ ok: true, status: 200, text: async () => rss([["Hackers drain $40M from NEAR bridge", 1], ["Bittensor (TAO) jumps on listing", 2]]) });
const store = new Store(fs.mkdtempSync("/tmp/scout-"), 200, true);
const scout = new Scout({ ...cfg, scoutFeeds: ["https://a.example/rss", "https://b.example/rss"] }, store, () => coins);
(scout as any).client = {
  messages: {
    create: async (body: any) => {
      calls++;
      assert.match(body.messages[0].content, /NEAR bridge/);
      assert.match(body.system, /untrusted/);
      return { model: "claude-haiku-5-5", content: [{ type: "text", text: JSON.stringify({ market_mood: "Risk-off after a hack", coins: [{ coin: "NEAR", news_risk: 0.9, sentiment: -0.8, summary: "Bridge hacked for $40M" }], watch: [{ symbol: "TAO", why: "new listing" }] }) }] };
    },
  },
};
await scout.run();
assert.equal(scout.headlines.length, 2, "duplicates across feeds removed");
assert.equal(scout.intelFor("NEAR")?.newsRisk, 0.9);
assert.deepEqual(scout.watchSymbols().map((w) => w.symbol), ["TAO"]);
await scout.run();
assert.equal(calls, 1, "no new headlines: no second AI call");
console.log("✓ Scout run: reads feeds, writes a brief, skips the AI when nothing is new");

// The brief fuels the policy: no buying into bad news; a held coin with serious news is sold unless the Analyst says buy
const trig: any = { kind: "entry_candidate", setup: "trend", reason: "breakout above 20-bar high" };
const v: any = { regime: "trending_up", buying_pressure_building: 0.8, setup_score: 3, trend_exhausted: 0.2, action: "buy", action_confidence: 0.8, data_problem: 0.05, reasons: {} };
assert.equal(decide(trig, v, cfg).action, "buy");
assert.equal(decide(trig, v, cfg, { newsRisk: 0.9 }).action, "hold");
assert.equal(decide(trig, v, cfg, { newsRisk: 0.2 }).action, "buy");
const exit: any = { kind: "exit_candidate", reason: "Scout flagged serious news" };
assert.equal(decide(exit, { ...v, action: "hold", trend_exhausted: 0.2 }, cfg, { newsRisk: 0.9 }).action, "sell");
assert.equal(decide(exit, { ...v, action: "hold", trend_exhausted: 0.2 }, cfg, { newsRisk: 0.3 }).action, "hold");
console.log("✓ policy: buys blocked on bad news; serious news on a held coin leads to a sale");

console.log("\nScout tests passed");
