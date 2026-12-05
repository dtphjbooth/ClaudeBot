// End-to-end strategy lab with a fake Binance feed: downloads -> 24 combinations -> walk-forward -> report.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { runBacktest, formatReport, INTERVAL_MS } from "../src/backtest.js";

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
const r = await runBacktest(cfg, assets, 30, { feePct: 0.1, slippagePct: 0.05, gasUsd: 0.03 });
assert.equal(r.combos.length, 24, "3 candle sizes x filter x exits x confirmation");
assert.ok(r.current && r.checks.length >= 1);
assert.ok(r.combos.every((c) => Number.isFinite(c.tune.pnlUsd) && Number.isFinite(c.check.pnlUsd) && c.tune.trades <= c.full.trades + 5), "both windows produce sane results");
const text = formatReport(r);
assert.ok(text.length < 4000, `Telegram limit (${text.length} chars)`);
console.log(`✓ strategy lab end to end: ${r.combos.length} combinations, ${calls} downloads, ${((Date.now() - t0) / 1000).toFixed(1)}s, report ${text.length} chars`);
console.log(text.split("\n").slice(0, 8).join("\n"));
console.log("\nLab test passed");
