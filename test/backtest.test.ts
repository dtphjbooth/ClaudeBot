// Offline backtest tests on simulated prices (no network).
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { buildSnapshot, type Candle } from "../src/market.js";
import { SnapshotSeries, simulate, variants } from "../src/backtest.js";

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
assert.equal(variants(cfg).length, 10);
console.log("\nBacktest tests passed");
