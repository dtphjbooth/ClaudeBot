// End-to-end strategy lab with a fake Binance feed: downloads -> 24 combinations -> walk-forward -> report.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
// Older, tighter exits make more trades on this short fake history, so the pick, family, coins-at-once and exit-study paths all run
Object.assign(process.env, { ATR_TARGET_MULT: "4", ATR_TRAIL_MULT: "2", ATR_TRAIL_START_MULT: "3", UNCAPPED_EXITS: "false" });
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { runBacktest, formatReport, formatExitStudy, formatDipStudy, INTERVAL_MS } from "../src/backtest.js";

const cfg = loadConfig();
let calls = 0;
(globalThis as any).fetch = async (url: string) => {
  calls++;
  const u = new URL(url);
  const iv = u.searchParams.get("interval")!, start = +u.searchParams.get("startTime")!, sym = u.searchParams.get("symbol")!;
  const step = INTERVAL_MS[iv];
  const seed = [...sym].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rows: unknown[][] = [];
  for (let t = Math.ceil(start / step) * step, n = 0; t < Date.now() - step && n < 1000; t += step, n++) {
    const k = t / step;
    const p = 100 * (1 + 0.05 * Math.sin(k / 50 + seed) + 0.01 * Math.sin(k / 7 + seed * 3));
    rows.push([t, p, p * 1.002, p * 0.998, p * (1 + 0.001 * Math.sin(k)), 100 + 50 * Math.abs(Math.sin(k / 3)), t + step - 1]);
  }
  return { ok: true, status: 200, json: async () => rows };
};
const assets = cfg.assets.slice(0, 3);
const t0 = Date.now();
const fearGreed = Array.from({ length: 400 }, (_, k) => ({ t: Date.now() - (400 - k) * 86_400_000, v: 30 + (k % 50) }));
const r = await runBacktest(cfg, assets, 120, { feePct: 0.1, slippagePct: 0.05, gasUsd: 0.03 }, {
  measuredCosts: { [assets[0].name]: { feePct: 0.05, slippagePct: 0.02, gasUsd: 0.02 } },
  fearGreed,
});
assert.equal(r.combos.length, 96, "2 candle sizes x 3 entries x bear switch x sentiment x exits x positions");
assert.ok(r.combos.some((c) => c.entryStyle === "both"), "trend+pullback combined is tested");
assert.ok(r.combos.some((c) => c.maxPositions === cfg.maxPositions) && r.combos.some((c) => c.regimeFilter), "1 coin vs the live MAX_POSITIONS");
assert.ok(r.checks.length >= 1 && Number.isFinite(r.hold.btcTunePct));
assert.equal(r.costs[assets[0].name].measured, true);
assert.ok(r.families.length === 12 && r.families.every((f) => f.total === 8), "12 families x 8 variations");
if (r.pick) {
  const fam = r.pickFamily!;
  assert.ok(r.pick.name.startsWith(fam.name.split(" · ").slice(0, 2).join(" · ")), "pick comes from the chosen family");
  const famOf = (c: (typeof r.combos)[number]) => { const x = c.name.split(" · "); return `${x[0]} · ${x[1]} · ${x[4]}`; };
  const live = r.families.filter((f) => r.combos.some((c) => c.tune.trades > 0 && famOf(c) === f.name));
  assert.equal(famOf(r.pick), fam.name, "pick belongs to its family");
  assert.ok(live.every((f) => f.tuneProfitable / f.total <= fam.tuneProfitable / fam.total), "chosen family has the most profitable variations");
  assert.equal(r.sizes.length, 3, "1, 2 and 3 coins at once");
  assert.ok(r.sizes.every((z) => Number.isFinite(z.pnlUsd) && z.maxDrawdownPct >= 0));
  const e = r.exits!;
  assert.equal(e.variants.length, 34, "current ± re-entry + 4 targets x 2 trails x 2 starts x re-entry");
  assert.ok(e.variants.every((v) => Number.isFinite(v.tune.pnlUsd) && Number.isFinite(v.check.pnlUsd)));
  assert.ok(e.afterSale.length >= 1 && e.targetEffect.length === 5);
  if (e.passes) assert.ok(e.best!.tune.pnlUsd > e.baseline.tune.pnlUsd && e.best!.check.pnlUsd > e.baseline.check.pnlUsd);
  const exitText = formatExitStudy(r);
  assert.ok(exitText.length < 4000, `exit study fits a Telegram message (${exitText.length})`);
  console.log(`✓ exit study: ${e.variants.length} variations, ${e.reentryEffect.reentryTrades} re-entries, ${exitText.length} chars`);
  console.log(`✓ family pick (${fam.name}) and trade sizes: ${r.sizes.map((z) => `${z.label.split(" ")[0]} coins ${z.pnlUsd.toFixed(2)}`).join(", ")}`);
} else console.log("(no pick on fake data: family/size checks skipped)");
assert.equal(r.pickTradable, null, "tradable-only result is for wide runs");
const dp = r.dips!;
assert.ok(dp, "dip study ran on daily candles");
assert.equal(dp.variants.length, 18, "3 RSI levels x 2 drop sizes x 3 exit sets");
assert.ok(dp.variants.every((v) => Number.isFinite(v.tune.pnlUsd) && Number.isFinite(v.check.pnlUsd)));
if (dp.passes) assert.ok(dp.best!.tune.pnlUsd > 0 && dp.best!.check.pnlUsd > 0 && dp.combined!.check.pnlUsd > dp.current.check.pnlUsd);
const dipText = formatDipStudy(r);
assert.ok(dipText.length < 4000, `dip study fits a Telegram message (${dipText.length})`);
console.log(`✓ dip study: ${dp.variants.length} variations, ${dp.variants.reduce((a, v) => a + v.trades, 0)} dip trades in total, ${dipText.length} chars`);
const big = await runBacktest(cfg, assets.slice(0, 1), 120, { feePct: 0.1, slippagePct: 0.05, gasUsd: 0.03 }, { capital: 2000, fearGreed });
assert.equal(big.startCash, 2000);
console.log("✓ capital option and strategy families");
assert.equal(r.costs[assets[1].name].measured, false);
assert.ok(r.combos.every((c) => Number.isFinite(c.tune.pnlUsd) && Number.isFinite(c.check.pnlUsd)), "both windows produce sane results");
assert.ok(r.combos.some((c) => c.sentimentFilter && c.totalTrades > 0), "sentiment combinations can trade when data exists");
const text = formatReport(r);
assert.ok(text.length < 4000, `Telegram limit (${text.length} chars)`);
console.log(`✓ strategy lab v2 end to end: ${r.combos.length} combinations, ${calls} downloads, ${((Date.now() - t0) / 1000).toFixed(1)}s, report ${text.length} chars`);
console.log(text.split("\n").slice(0, 8).join("\n"));
// Wide universe: picks the most traded USDT pairs, skipping stablecoins and leveraged tokens
import { topBinanceSymbols } from "../src/backtest.js";
(globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => [
  { symbol: "BTCUSDT", quoteVolume: "900" }, { symbol: "USDCUSDT", quoteVolume: "800" }, { symbol: "PEPEUSDT", quoteVolume: "700" },
  { symbol: "ETHUPUSDT", quoteVolume: "650" }, { symbol: "ETHBTC", quoteVolume: "640" }, { symbol: "FDUSDUSDT", quoteVolume: "600" }, { symbol: "SUIUSDT", quoteVolume: "500" },
] });
assert.deepEqual(await topBinanceSymbols(3), ["BTCUSDT", "PEPEUSDT", "SUIUSDT"]);
console.log("✓ wide universe: top traded coins, no stablecoins or leveraged tokens");
console.log("\nLab test passed");
