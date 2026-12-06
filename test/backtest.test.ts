// Offline backtest tests on simulated prices (no network).
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
// These tests check the original rules; pin the settings they were written for (new defaults are tested separately)
Object.assign(process.env, { REGIME_FILTER: "false", DIP_BUYS: "true", EXIT_CONFIRM_BARS: "1", EXIT_MODE: "fixed", CANDLE_INTERVAL: "1m" });
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { buildSnapshot, type Candle } from "../src/market.js";
import { SnapshotSeries, simulate } from "../src/backtest.js";

const cfg = loadConfig();
// Deterministic random walk with occasional trends and volume bursts
function makeCandles(seed: number, n: number, start = Date.UTC(2026, 9, 1)): Candle[] {
  let x = seed, price = 100 + seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out: Candle[] = [];
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 400) * 0.0006; // slow up and down phases
    const burst = rnd() < 0.02 ? 3 + rnd() * 3 : 1;
    const ch = drift + (rnd() - 0.5) * 0.004 * Math.sqrt(burst);
    const open = price;
    price = price * (1 + ch);
    const hi = Math.max(open, price) * (1 + rnd() * 0.0015), lo = Math.min(open, price) * (1 - rnd() * 0.0015);
    out.push({ openTime: start + i * 60_000, open, high: hi, low: lo, close: price, volume: (50 + rnd() * 50) * burst, closeTime: start + i * 60_000 + 59_999 });
  }
  return out;
}

const candles = makeCandles(7, 3000);
const s = new SnapshotSeries("TESTUSDT", candles);
let compared = 0;
for (const i of [130, 400, 1111, 2500, 2999]) {
  const fast = { ...s.at(i), time: "", data_age_sec: 0 };
  const slow = { ...buildSnapshot("TESTUSDT", candles.slice(0, i + 1)), time: "", data_age_sec: 0 };
  assert.deepEqual(fast, slow, `snapshot mismatch at ${i}`);
  compared++;
}
console.log(`✓ fast backtest indicators match the live bot's maths exactly (${compared} checkpoints, every field)`);

const series = new Map([
  ["AAA", new SnapshotSeries("AAAUSDT", makeCandles(3, 6000))],
  ["BBB", new SnapshotSeries("BBBUSDT", makeCandles(11, 6000))],
]);
const costs = { feePct: 0.1, slippagePct: 0.05, gasUsd: 0.03 };
const end = series.get("AAA")!.candles.at(-1)!.openTime;
const r = await simulate("test", series, cfg, costs, 200, end - 86_400_000);
assert.ok(r.trades > 5, `expected trades, got ${r.trades}`);
assert.ok(r.costsUsd > 0);
for (const t of r.list) assert.ok(t.exitTime > t.entryTime, "exit after entry");
// No overlapping positions: one at a time
const sorted = [...r.list].sort((a, b) => a.entryTime - b.entryTime);
for (let k = 1; k < sorted.length; k++) assert.ok(sorted[k].entryTime >= sorted[k - 1].exitTime, "positions overlap");
console.log(`✓ replay runs: ${r.trades} trades, win ${(r.winRate * 100).toFixed(0)}%, P&L $${r.pnlUsd.toFixed(2)}, costs $${r.costsUsd.toFixed(2)}, one position at a time`);

// Fills happen at the next candle's open (no peeking): every entry price equals a candle open plus costs
const aaa = series.get("AAA")!.candles, bbb = series.get("BBB")!.candles;
for (const t of r.list.slice(0, 10)) {
  const c = (t.coin === "AAA" ? aaa : bbb).find((x) => x.openTime === t.entryTime)!;
  assert.ok(Math.abs(t.entry - c.open * 1.0015) < 1e-9, "entry = next open + fee + slippage");
}
console.log("✓ entries fill at the next candle's open plus fee and slippage (no look-ahead)");

// Costs matter: zero-cost run makes more money than the costed run
const free = await simulate("free", series, cfg, { feePct: 0, slippagePct: 0, gasUsd: 0 }, 200, end - 86_400_000);
assert.ok(free.pnlUsd > r.pnlUsd);
console.log(`✓ costs reduce profit as expected (free $${free.pnlUsd.toFixed(2)} vs costed $${r.pnlUsd.toFixed(2)})`);

// Stops-only variant ignores soft exits
const so = await simulate("so", series, cfg, costs, 200, end - 86_400_000, { stopsOnly: true });
assert.equal(so.exitReasons["trend ended"] ?? 0, 0);
console.log("✓ stops-only variation never sells on 'trend ended'");
// Walk-forward window: no entries outside it
const mid = series.get("AAA")!.candles[3000].openTime;
const win = await simulate("win", series, cfg, costs, 200, end, { fromTime: mid, toTime: end });
assert.ok(win.list.every((t) => t.entryTime >= mid));
console.log(`✓ walk-forward window respected (${win.trades} trades, all after the cut)`);

// Market filter blocks buys unless coin and bitcoin are both in a 1h uptrend; missing flag = blocked
const filt = { ...cfg, marketFilter: true };
const one = new Map([["AAA", new SnapshotSeries("AAAUSDT", makeCandles(3, 6000))]]);
assert.equal((await simulate("nf", one, filt, costs, 200, end)).trades, 0, "no flags attached -> no buys");
const ser = one.get("AAA")!;
const hourly = (up: boolean) => Array.from({ length: 200 }, (_, k) => ({ openTime: Date.UTC(2026, 8, 20) + k * 3_600_000, open: 1, high: 1, low: 1, close: up ? 100 + k : 300 - k, volume: 1, closeTime: Date.UTC(2026, 8, 20) + k * 3_600_000 + 3_599_999 }));
ser.attachTrendFlags(hourly(true), hourly(false));
assert.equal((await simulate("btcdown", one, filt, costs, 200, end)).trades, 0, "bitcoin down -> no buys");
ser.attachTrendFlags(hourly(true), hourly(true));
assert.ok((await simulate("bothup", one, filt, costs, 200, end)).trades > 0, "both up -> buys allowed");
console.log("✓ market filter: no buys when bitcoin or the coin is below its 1h average, or data is missing");

// Volatility exits: stop/target scale with the coin's ATR, and confirmed exits trade less often
const atr = await simulate("atr", series, { ...cfg, exitMode: "atr" }, costs, 200, end);
assert.ok(atr.trades > 0);
const conf = await simulate("conf", series, { ...cfg, exitConfirmBars: 2 }, costs, 200, end);
assert.ok(conf.trades <= r.trades, "confirmed exits should not trade more");
console.log(`✓ volatility exits run (${atr.trades} trades); confirmed exits trade less (${conf.trades} vs ${r.trades})`);
// Bear-market switch: no buys unless bitcoin's daily close is above its 50-day average
const reg = { ...cfg, regimeFilter: true, dipBuys: false }; // (dip buys ignore the switch on purpose: tested in logic tests)
const one2 = new Map([["AAA", new SnapshotSeries("AAAUSDT", makeCandles(3, 6000))]]);
assert.equal((await simulate("noreg", one2, reg, costs, 200, end)).trades, 0, "no daily data -> no buys");
const daily = (up: boolean) => Array.from({ length: 120 }, (_, k) => ({ openTime: Date.UTC(2026, 5, 1) + k * 86_400_000, open: 1, high: 1, low: 1, close: up ? 100 + k : 300 - k, volume: 1, closeTime: Date.UTC(2026, 5, 1) + k * 86_400_000 + 86_399_999 }));
one2.get("AAA")!.attachRegime(daily(false));
assert.equal((await simulate("bear", one2, reg, costs, 200, end)).trades, 0, "bitcoin below its 50-day average -> no buys");
one2.get("AAA")!.attachRegime(daily(true));
assert.ok((await simulate("bull", one2, reg, costs, 200, end)).trades > 0, "bull market -> buys allowed");
console.log("✓ bear-market switch: no buys when bitcoin is below its 50-day average (or data is missing)");

// Several positions at once: never more than the limit, and money is split between them
const multi = await simulate("multi", series, cfg, costs, 200, end, { maxPositions: 3 });
const events = multi.list.flatMap((t) => [{ t: t.entryTime, d: 1 }, { t: t.exitTime, d: -1 }]).sort((a, b) => a.t - b.t || a.d - b.d);
let openNow = 0, peak = 0;
for (const e of events) { openNow += e.d; peak = Math.max(peak, openNow); }
assert.ok(peak <= 3, `at most 3 open, saw ${peak}`);
const single = await simulate("single", series, cfg, costs, 200, end, { maxPositions: 1 });
assert.ok(multi.trades >= single.trades, "more slots -> at least as many trades");
console.log(`✓ up to 3 positions at once (peak ${peak} open, ${multi.trades} trades vs ${single.trades} with one slot)`);
// Intrabar stops: a stop-loss exit fills at the stop level (or the open, after a gap), not at a later candle close
const stops = r.list.filter((t) => t.reason === "stop loss hit");
for (const t of stops) {
  const raw = t.exit / (1 - 0.0015); // undo the sell-side fee+slippage
  const stopLevel = t.entry * (1 - cfg.stopLossPct / 100);
  assert.ok(raw <= stopLevel + 1e-9, "fills at or below the stop level");
  const c = series.get(t.coin)!.candles.find((x) => x.openTime === t.exitTime)!;
  assert.ok(Math.abs(raw - Math.min(c.open, stopLevel)) < 1e-6, "exactly min(open, stop)");
}
console.log(`✓ stop losses fill at the stop level within the candle (${stops.length} checked)`);
// Daily dip buys: a steady rise, a 30% crash over 12 days, then bounce days. The dip rule must buy the bounce
// even with the bear-market switch on (no bitcoin data = switch blocks everything else).
{
  const day = 86_400_000, t0 = Date.UTC(2025, 0, 1);
  const closes: number[] = [];
  for (let i = 0; i < 200; i++) closes.push(100 + i * 0.1 + Math.sin(i / 3)); // calm uptrend
  for (let i = 0; i < 12; i++) closes.push(closes[closes.length - 1] * 0.97); // crash
  for (let i = 0; i < 25; i++) closes.push(closes[closes.length - 1] * 1.012); // bounce
  const candles = closes.map((c, i) => ({ openTime: t0 + i * day, open: i ? closes[i - 1] : c, high: Math.max(c, i ? closes[i - 1] : c) * 1.01, low: Math.min(c, i ? closes[i - 1] : c) * 0.99, close: c, volume: 1000, closeTime: t0 + (i + 1) * day - 1 }));
  const dipCfg = { ...cfg, candleInterval: "1d", entryStyle: "dip" as const, dipBuys: true, dipRsiMax: 35, dipMinDropPct: 15, regimeFilter: true, sentimentFilter: false, marketFilter: false, exitMode: "atr" as const, minTradeUsd: 20, maxTradeUsd: 1000, maxPositionUsd: 1000 };
  const dser = new Map([["DIPUSDT", new SnapshotSeries("DIPUSDT", candles as any)]]);
  const dr = await simulate("dip", dser, dipCfg, costs, 200, t0 + 300 * day);
  assert.ok(dr.trades >= 1 && dr.list.every((x) => x.setup === "dip"), `dip buys trade in a crash (${dr.trades} trades)`);
  assert.equal((await simulate("nodip", dser, { ...dipCfg, dipBuys: false }, costs, 200, t0 + 300 * day)).trades, 0, "nothing else buys while the switch is on");
  console.log(`✓ daily dip buys trade the bounce after a crash, despite the bear-market switch (${dr.trades} trade, ${dr.list[0].pnlPct.toFixed(1)}%)`);
}

console.log("\nBacktest tests passed");
