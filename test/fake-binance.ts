// Loaded with --import in the lab-worker test: a fake Binance price feed (no network)
import { INTERVAL_MS } from "../src/backtest.js";
(globalThis as any).fetch = async (url: string) => {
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
