// Offline test of coin discovery: fake GeckoTerminal / GoPlus / honeypot.is responses and fake on-chain quotes.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import fs from "node:fs";
import { loadConfig } from "../src/config.js";
import { Store } from "../src/state.js";
import { Discovery, parsePools, fillMinutes } from "../src/discovery.js";
import { checkRisk } from "../src/risk.js";
import { checkTriggers } from "../src/triggers.js";
import { decide } from "../src/policy.js";

const cfg = loadConfig();
assert.equal(cfg.tokenMode, "discover", "paper mode defaults to discovery");
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const addr = (n: number) => "0x" + n.toString(16).padStart(40, "0");

// Pools: 1 good, then one failing each free-cut rule, then ones failing safety checks
const specs = [
  { n: 1, sym: "GOOD", age: 10, liq: 120_000, vol: 60_000, buyers: 80, sellers: 60 },
  { n: 2, sym: "BABY", age: 1, liq: 120_000, vol: 60_000, buyers: 80, sellers: 60 },
  { n: 3, sym: "THIN", age: 10, liq: 9_000, vol: 60_000, buyers: 80, sellers: 60 },
  { n: 4, sym: "QUIET", age: 10, liq: 120_000, vol: 500, buyers: 80, sellers: 60 },
  { n: 5, sym: "TRAP", age: 10, liq: 120_000, vol: 60_000, buyers: 300, sellers: 2 },
  { n: 6, sym: "HONEY", age: 10, liq: 120_000, vol: 59_000, buyers: 80, sellers: 60 },
  { n: 7, sym: "TAXED", age: 10, liq: 120_000, vol: 58_000, buyers: 80, sellers: 60 },
  { n: 8, sym: "WHALE", age: 10, liq: 120_000, vol: 57_000, buyers: 80, sellers: 60 },
  { n: 9, sym: "MINTY", age: 10, liq: 120_000, vol: 56_000, buyers: 80, sellers: 60 },
  { n: 10, sym: "PUMPED", age: 10, liq: 120_000, vol: 90_000, buyers: 80, sellers: 60, ch: 85 },
  // Movers lane: established coins (pool older than 30 days)
  { n: 11, sym: "SLEEPY", age: 2000, liq: 2_000_000, vol: 30_000, h24: 720_000, buyers: 80, sellers: 60, ch: 0.4 },
  { n: 12, sym: "SPIKER", age: 2000, liq: 2_000_000, vol: 100_000, h24: 720_000, buyers: 120, sellers: 90, ch: 3.1 },
  { n: 13, sym: "SMALLPROXY", age: 2000, liq: 300_000, vol: 80_000, h24: 400_000, buyers: 80, sellers: 60, ch: 5 },
  // Trend lane: big, long-established coin, not spiking (checked later on daily candles)
  { n: 14, sym: "BIGTREND", age: 4000, liq: 3_000_000, vol: 30_000, h24: 900_000, buyers: 80, sellers: 60, ch: 0.4 },
];
const gtPools = {
  data: specs.map((p) => ({
    id: `bsc_pool${p.n}`,
    attributes: {
      address: addr(1000 + p.n),
      base_token_price_usd: "0.5",
      quote_token_price_usd: "600",
      reserve_in_usd: String(p.liq),
      pool_created_at: hoursAgo(p.age),
      volume_usd: { h1: String(p.vol), h24: String((p as any).h24 ?? p.vol * 24) },
      transactions: { h1: { buys: p.buyers * 2, sells: p.sellers * 2, buyers: p.buyers, sellers: p.sellers } },
      price_change_percentage: { h1: String((p as any).ch ?? 4.2), h24: "6" },
    },
    relationships: { base_token: { data: { id: `bsc_${addr(p.n)}` } }, quote_token: { data: { id: `bsc_${WBNB}` } } },
  })),
  included: specs.map((p) => ({ id: `bsc_${addr(p.n)}`, attributes: { symbol: p.sym, name: p.sym, decimals: 18 } })),
};
const goplus = (n: number) => {
  const base: any = {
    is_open_source: "1", is_proxy: "0", is_mintable: "0", is_honeypot: "0", cannot_sell_all: "0", owner_change_balance: "0",
    hidden_owner: "0", selfdestruct: "0", transfer_pausable: "0", is_blacklisted: "0", slippage_modifiable: "0",
    can_take_back_ownership: "0", trading_cooldown: "0", buy_tax: "0.01", sell_tax: "0.01", holder_count: "2400",
    holders: [{ percent: "0.05", is_contract: "0", is_locked: "0" }, { percent: "0.30", is_contract: "1", is_locked: "0" }],
  };
  if (n === 6) base.is_honeypot = "1";
  if (n === 7) base.sell_tax = "0.12";
  if (n === 8) base.holders = [{ percent: "0.22", is_contract: "0", is_locked: "0" }];
  if (n === 9) base.is_mintable = "1";
  if (n === 12) Object.assign(base, { is_proxy: "1", is_mintable: "1", holder_count: "20000" }); // bridged token: issuer can upgrade/mint
  if (n === 13) base.is_proxy = "1";
  if (n === 14) Object.assign(base, { is_proxy: "1", holder_count: "50000" });
  return base;
};
(globalThis as any).fetch = async (url: string) => {
  const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b });
  if (url.includes("geckoterminal") && url.includes("sort=h24_volume_usd_desc")) wideScans++;
  if (url.includes("geckoterminal") && url.includes("/networks/bsc/")) return json(gtPools); // new, trending and top pools
  if (url.includes("geckoterminal") && url.includes("/search/pools")) {
    searched.push(new URL(url).searchParams.get("query")!);
    return json(gtPools);
  }
  if (url.includes("gopluslabs")) {
    const a = url.split("contract_addresses=")[1].toLowerCase();
    return json({ code: 1, result: { [a]: goplus(parseInt(a, 16)) } });
  }
  if (url.includes("honeypot.is")) return json({ simulationSuccess: true, honeypotResult: { isHoneypot: false }, summary: { risk: "low" } });
  throw new Error("unexpected url " + url);
};
const searched: string[] = [];
let wideScans = 0;
const fakeExec: any = {
  quote: async (_a: any, side: string, amt: number) =>
    side === "buy"
      ? { price: 0.502, amountOut: BigInt(Math.round((amt / 0.502) * 1e6)) * 10n ** 12n, usdValue: amt }
      : { price: 0.495, usdValue: amt * 0.495 },
};

const dir = fs.mkdtempSync("/tmp/disc-");
const store = new Store(dir, 200, true);
const d = new Discovery({ ...cfg, discoveryMaxChecksPerRefresh: 10 }, fakeExec, store, () => [{ symbol: "BIGTREND", why: "listed on a major exchange" }, { symbol: "NOPE", why: "x" }]);
(d as any).gt = async (path: string) => (await (globalThis as any).fetch("https://api.geckoterminal.com" + path)).json(); // skip rate-limit wait
await d.refresh(600);

const why = (sym: string) => d.rejections.find((r) => r.token.startsWith(sym))?.reason ?? "(not rejected)";
assert.deepEqual([...d.watch.values()].map((w) => w.asset.symbol).sort(), ["BIGTREND", "GOOD", "SPIKER"]);
console.log("✓ the clean new coin, the spiking established coin and the big trending candidate reach the watchlist");
const big = [...d.watch.values()].find((w) => w.asset.symbol === "BIGTREND")!;
assert.equal(big.facts.lane, "trend");
assert.equal(big.asset.feedSymbol, `gtd:${addr(1014)}`, "trend-lane coins are read on daily candles");
assert.equal(big.facts.scoutTip, "listed on a major exchange", "the Scout's reason travels with the coin");
assert.deepEqual(searched.sort(), ["BIGTREND", "NOPE"], "Discovery looked up the Scout's suggestions");
assert.equal(wideScans, 4, "busiest pools by 24h volume, 4 pages deep, for the trend lane");
console.log("✓ trend lane: big established coin on daily candles, found via the Scout's tip and the hourly wide scan");
{
  // Thin trading: 40 of the last 60 minutes empty -> 67%, over the 50% limit; Claude is told how gaps are filled
  const w = [...d.watch.values()].find((x) => x.asset.symbol === "GOOD")!;
  const t0 = Date.now() - 61 * 60_000;
  w.candles = Array.from({ length: 60 }, (_, i) => ({ openTime: t0 + i * 60_000, open: 1, high: 1, low: 1, close: 1, volume: i % 3 === 0 ? 50 : 0, closeTime: t0 + i * 60_000 + 59_999 }));
  assert.equal(d.emptyMinutesPct(w.asset.name), 67);
  const notes = d.dataNotesFor(w.asset.name)!;
  assert.match(String(notes.empty_candles), /40 of the last 60 minutes had no trades/);
  assert.match(String(notes.token_facts_measured), /minutes ago/);
  assert.equal(d.emptyMinutesPct(big.asset.name), null, "daily coins aren't judged on empty minutes");
  console.log("✓ thin trading measured (67% empty minutes) and explained to Claude, with the age of the token facts");
}
assert.equal([...d.watch.values()].find((w) => w.asset.symbol === "SPIKER")!.facts.lane, "mover");
console.log("✓ SPIKER is in the movers lane, allowed despite issuer upgrade/mint rights (big, widely held)");
for (const [sym, expect] of [["BABY", /too new/], ["THIN", /liquidity/], ["QUIET", /volume/], ["TRAP", /nobody selling/], ["HONEY", /honeypot/], ["TAXED", /tax too high/], ["WHALE", /one wallet/], ["MINTY", /mint/], ["PUMPED", /too late/], ["SLEEPY", /not moving/], ["SMALLPROXY", /upgradeable/]] as const) {
  assert.match(why(sym), expect);
  console.log(`✓ ${sym} rejected: ${why(sym)}`);
}
const b = store.state.bench;
assert.equal(b[addr(6)].until, -1, "honeypot benched forever");
assert.ok(b[addr(2)].until > Date.now() && b[addr(2)].until < Date.now() + 2 * 3_600_000, "too-new benched ~1h");
console.log("✓ benched by reason: honeypot forever, too-new for an hour");
assert.ok(b[addr(11)].until < Date.now() + 3_600_000, "quiet established coin re-checked within the hour");
assert.notEqual(b[addr(13)].until, -1, "established coin's contract flag benched for a day, not forever");
const w = [...d.watch.values()].find((x) => x.asset.symbol === "GOOD")!;
assert.equal(w.asset.discovered, true);
assert.equal(w.asset.feedSymbol, `gt:${addr(1001)}`);
assert.ok(w.facts.roundTripLossPct! > 0 && w.facts.roundTripLossPct! < 3);
console.log("✓ facts recorded, round trip loss", w.facts.roundTripLossPct + "%");

// Parsing edge: new coin on the quote side, both sides unknown skipped
const flipped = parsePools({ data: [{ attributes: { ...gtPools.data[0].attributes, quote_token_price_usd: "0.7" }, relationships: { base_token: { data: { id: `bsc_${WBNB}` } }, quote_token: { data: { id: `bsc_${addr(1)}` } } } },
  { attributes: gtPools.data[0].attributes, relationships: { base_token: { data: { id: `bsc_${addr(77)}` } }, quote_token: { data: { id: `bsc_${addr(78)}` } } } }], included: gtPools.included }, (a) => a.toLowerCase() === WBNB);
assert.equal(flipped.length, 1); assert.equal(flipped[0].priceUsd, 0.7);
console.log("✓ pool parsing handles the new coin on either side and skips pairs of two unknowns");

// Candle gap filling
const t0 = Math.floor(Date.now() / 60000) * 60 - 600;
const filled = fillMinutes([[t0 + 300, 1, 1, 1, 1.2, 5], [t0, 1, 1, 1, 1, 3]]);
assert.equal(filled.length, 6); assert.equal(filled[3].close, 1); assert.equal(filled[3].volume, 0); assert.equal(filled[5].close, 1.2);
console.log("✓ missing minutes are filled flat with zero volume");
const d0 = Math.floor(Date.now() / 86_400_000) * 86_400 - 5 * 86_400;
const days = fillMinutes([[d0, 1, 1, 1, 1, 3], [d0 + 2 * 86_400, 1, 1, 1, 2, 3]], 86_400_000);
assert.equal(days.length, 3); assert.equal(days[1].volume, 0);
console.log("✓ missing days are filled the same way for daily candles");

// Policy and risk for discovered coins
const v: any = { regime: "trending_up", buying_pressure_building: 0.8, setup_score: 2, trend_exhausted: 0.2, action: "buy", action_confidence: 0.7, data_problem: 0.05, reasons: {} };
const trig = { kind: "entry_candidate" as const, setup: "trend" as const, reason: "breakout" };
assert.equal(decide(trig, { ...v, rug_risk: 0.1 }, cfg, { discovered: true }).action, "buy");
assert.equal(decide(trig, { ...v, rug_risk: 0.6 }, cfg, { discovered: true }).action, "hold");
assert.equal(decide(trig, v, cfg, { discovered: true }).action, "hold");
console.log("✓ discovered coins need a low rug-risk answer from Claude");
const snap: any = { price: 0.5, data_age_sec: 900 };
const st: any = { positions: [], dayStartEquityUsd: 200, realizedPnlTodayUsd: 0, tradesToday: 0, consecutiveLosses: 0, lastTradeAt: 0, haltedReason: null, paused: false };
assert.equal(checkRisk({ side: "buy", usdValue: 15, quotedPrice: 0.5, gasUsd: 0.02, feePct: 0.25, isProtectiveExit: false, maxTradeUsd: 15, targetPct: 8, maxDataAgeSec: 150 }, st, snap, cfg).ok, false);
assert.equal(checkRisk({ side: "sell", usdValue: 15, quotedPrice: 0.4, gasUsd: 0.02, feePct: 0.25, isProtectiveExit: true }, st, snap, cfg).ok, true);
console.log("✓ a coin nobody has traded for 15 min can't be bought, but a sell is never blocked by stale data");
assert.equal(checkRisk({ side: "buy", usdValue: 20, quotedPrice: 0.5, gasUsd: 0.02, feePct: 0.25, isProtectiveExit: false, maxTradeUsd: 15, targetPct: 8, maxDataAgeSec: 150 }, st, { ...snap, data_age_sec: 30 }, cfg).ok, false);
console.log("✓ discovered trades are capped at DISCOVERY_MAX_TRADE_USD");
const pos: any = { asset: "GOOD·0000", entryPrice: 1, peakPrice: 1, baseAmount: 10, costUsd: 10, stopLossPct: 4, takeProfitPct: 8, trailingStopPct: 3 };
const base: any = { price: 0.97, ema_stack: "mixed", low_20bar: 0.9 };
assert.equal(checkTriggers({ ...base }, pos, cfg).kind, "none"); // -3% is inside a 4% stop
assert.equal(checkTriggers({ ...base, price: 0.955 }, pos, cfg).kind, "hard_exit");
console.log("✓ discovered positions use their own wider stop (4%) and target (8%)");
console.log("\nDiscovery tests passed");
{
  const b = store.state.bench;
  for (let k = 0; k < 50; k++) b["0xold" + k] = { until: Date.now() - 1000, reason: "too new" };
  for (let k = 0; k < 3010; k++) b["0xjunk" + k] = { until: -1, reason: "honeypot" };
  d.pruneBench();
  assert.ok(!Object.keys(b).some((k) => k.startsWith("0xold")), "expired entries dropped");
  assert.ok(Object.values(b).filter((v) => v.until === -1).length <= 3000, "permanent list capped");
  console.log("✓ the rejected-coin list tidies itself (expired dropped, permanent capped at 3,000)");
}
