// BACKTEST: replays past 1-minute prices through the bot's real signal and exit code (triggers.ts).
// - Code rules only: every buy signal counts as a buy, every soft exit signal counts as a sell (Claude isn't replayed).
// - Signals are read on a closed candle; fills happen at the NEXT candle's open (no peeking ahead).
// - Each trade pays pool fees, slippage and gas. One position at a time across all coins, like the live bot.
// - Risk halts (daily loss, losing streak) pause buying until the next UTC day, as if you sent /clearhalt each morning.
// - Runs several setting variations side by side and checks Roan's bar: 30+ trades, profitable after costs,
//   profitable in the most recent stretch on its own, and not dependent on one exact setting.
import type { Asset, Config } from "./config.js";
import { ema, pct, round, type Candle, type Snapshot } from "./market.js";
import { checkTriggers } from "./triggers.js";
import type { Position } from "./state.js";

const FEED = "https://data-api.binance.vision/api/v3/klines";

export interface BacktestCosts {
  feePct: number; // pool fee per side, %
  slippagePct: number; // per side, %
  gasUsd: number; // per side
}

// ---------- 1. History ----------
export async function fetchHistory(symbol: string, days: number, onProgress?: (n: number) => void): Promise<Candle[]> {
  const out: Candle[] = [];
  let start = Date.now() - days * 86_400_000;
  for (let guard = 0; guard < 2000 && start < Date.now() - 60_000; guard++) {
    const url = `${FEED}?symbol=${symbol}&interval=1m&limit=1000&startTime=${start}`;
    let rows: unknown[][] | null = null;
    for (let attempt = 0; attempt < 3 && !rows; attempt++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        rows = (await res.json()) as unknown[][];
      } catch (e) {
        if (attempt === 2) throw new Error(`history for ${symbol}: ${(e as Error).message}`);
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
    if (!rows || !rows.length) break;
    for (const k of rows)
      out.push({ openTime: +k[0]!, open: +k[1]!, high: +k[2]!, low: +k[3]!, close: +k[4]!, volume: +k[5]!, closeTime: +k[6]! });
    start = out[out.length - 1].openTime + 60_000;
    onProgress?.(out.length);
    await new Promise((r) => setTimeout(r, 120)); // gentle on the public feed
  }
  return out.filter((c) => c.closeTime < Date.now());
}

// ---------- 2. Indicators for every minute, computed once (same maths as market.ts buildSnapshot) ----------
export class SnapshotSeries {
  private closes: number[];
  private ema9: number[];
  private ema21: number[];
  private ema55: number[];
  private rsiArr: number[];
  private atrArr: number[];

  constructor(
    public symbol: string,
    public candles: Candle[],
  ) {
    const c = candles;
    this.closes = c.map((x) => x.close);
    this.ema9 = ema(this.closes, 9);
    this.ema21 = ema(this.closes, 21);
    this.ema55 = ema(this.closes, 55);
    // RSI (Wilder), value at i equals rsi(closes[0..i])
    const period = 14;
    this.rsiArr = new Array(c.length).fill(NaN);
    let g = 0, l = 0;
    for (let i = 1; i <= Math.min(period, c.length - 1); i++) {
      const d = this.closes[i] - this.closes[i - 1];
      if (d >= 0) g += d;
      else l -= d;
    }
    let ag = g / period, al = l / period;
    const rsiOf = () => (al === 0 ? 100 : 100 - 100 / (1 + ag / al));
    if (c.length > period) this.rsiArr[period] = rsiOf();
    for (let i = period + 1; i < c.length; i++) {
      const d = this.closes[i] - this.closes[i - 1];
      ag = (ag * (period - 1) + Math.max(d, 0)) / period;
      al = (al * (period - 1) + Math.max(-d, 0)) / period;
      this.rsiArr[i] = rsiOf();
    }
    // ATR: simple average of the last 14 true ranges, value at i equals atr(candles[0..i])
    const tr: number[] = [NaN];
    for (let i = 1; i < c.length; i++) {
      const p = c[i - 1].close;
      tr.push(Math.max(c[i].high - c[i].low, Math.abs(c[i].high - p), Math.abs(c[i].low - p)));
    }
    this.atrArr = new Array(c.length).fill(NaN);
    let sum = 0;
    for (let i = 1; i < c.length; i++) {
      sum += tr[i];
      if (i > 14) sum -= tr[i - 14];
      if (i >= 15) this.atrArr[i] = sum / 14;
    }
  }

  get length() {
    return this.candles.length;
  }

  at(i: number): Snapshot {
    const c = this.candles;
    const last = c[i];
    const price = last.close;
    const e9 = this.ema9[i], e21 = this.ema21[i], e55 = this.ema55[i];
    let high20 = -Infinity, low20 = Infinity, vol = 0;
    for (let k = i - 20; k < i; k++) {
      if (c[k].high > high20) high20 = c[k].high;
      if (c[k].low < low20) low20 = c[k].low;
      vol += c[k].volume;
    }
    const avgVol20 = vol / 20;
    const cur = this.atrArr[i];
    let le = 0;
    for (let k = i - 99; k <= i; k++) if (this.atrArr[k] <= cur) le++;
    const prev = this.atrArr[i - 1];
    let lePrev = 0;
    for (let k = i - 99; k <= i - 1; k++) if (this.atrArr[k] <= prev) lePrev++;
    return {
      symbol: this.symbol,
      time: new Date(last.closeTime).toISOString(),
      price: round(price, 4),
      return_1bar_pct: round(pct(price, this.closes[i - 1])),
      return_5bars_pct: round(pct(price, this.closes[i - 5])),
      return_15bars_pct: round(pct(price, this.closes[i - 15])),
      return_60bars_pct: round(pct(price, this.closes[i - 60])),
      ema_9: round(e9, 4),
      ema_21: round(e21, 4),
      ema_55: round(e55, 4),
      ema_stack: e9 > e21 && e21 > e55 ? "bullish" : e9 < e21 && e21 < e55 ? "bearish" : "mixed",
      rsi_14: round(this.rsiArr[i], 1),
      atr_14_pct: round((cur / price) * 100),
      atr_percentile_100: round((le / 100) * 100, 0),
      atr_percentile_before_bar: round((lePrev / 99) * 100, 0),
      volume_vs_20bar_avg: round(avgVol20 > 0 ? last.volume / avgVol20 : 0, 2),
      high_20bar: round(high20, 4),
      low_20bar: round(low20, 4),
      dist_to_20bar_high_pct: round(pct(price, high20)),
      dist_to_20bar_low_pct: round(pct(price, low20)),
      data_age_sec: 0,
    };
  }
}

// ---------- 3. Replay ----------
export interface BtTrade {
  coin: string;
  setup: string;
  entryTime: number;
  exitTime: number;
  entry: number;
  exit: number;
  pnlUsd: number;
  pnlPct: number;
  reason: string;
}

export interface BtResult {
  name: string;
  trades: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  profitFactor: number;
  pnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  worstLosingStreak: number;
  tradesPerDay: number;
  recentPnlUsd: number;
  recentTrades: number;
  costsUsd: number;
  byCoin: Record<string, { trades: number; pnlUsd: number }>;
  bySetup: Record<string, { trades: number; pnlUsd: number; winRate: number }>;
  exitReasons: Record<string, number>;
  list: BtTrade[];
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

export async function simulate(
  name: string,
  series: Map<string, SnapshotSeries>,
  cfg: Config,
  costs: BacktestCosts,
  startCash: number,
  recentFrom: number,
  opts: { stopsOnly?: boolean } = {},
): Promise<BtResult> {
  const coins = [...series.keys()];
  // Align by timestamp: walk the first coin's timeline and look up the same minute in the others
  const index = new Map<string, Map<number, number>>();
  for (const [k, s] of series) index.set(k, new Map(s.candles.map((c, i) => [c.openTime, i])));
  const timeline = series.get(coins[0])!.candles.map((c) => c.openTime);

  let cash = startCash;
  let pos: (Position & { coin: string; entryTime: number; sizeUsd: number; entryCostUsd: number }) | null = null;
  let lastTradeAt = 0, haltedDay = "", curDay = "", dayPnl = 0, dayTrades = 0, losingRun = 0;
  const trades: BtTrade[] = [];
  let equityPeak = startCash, maxDd = 0, costsUsd = 0;
  const side = (costs.feePct + costs.slippagePct) / 100;

  for (let t = 0; t < timeline.length - 1; t++) {
    if (t % 1500 === 0) await new Promise((r) => setImmediate(r)); // keep the live bot responsive while replaying
    const now = timeline[t];
    const d = day(now);
    if (d !== curDay) {
      curDay = d;
      dayPnl = 0;
      dayTrades = 0;
      if (haltedDay && haltedDay !== d) haltedDay = "";
    }

    if (pos) {
      const s = series.get(pos.coin)!;
      const i = index.get(pos.coin)!.get(now);
      if (i === undefined || i < 120 || i + 1 >= s.length) continue;
      const snap = s.at(i);
      if (snap.price > pos.peakPrice) pos.peakPrice = snap.price;
      const trig = checkTriggers(snap, pos, cfg);
      if (trig.kind === "hard_exit" || (trig.kind === "exit_candidate" && !opts.stopsOnly)) {
        const fillPx = s.candles[i + 1].open * (1 - side);
        const proceeds = pos.baseAmount * fillPx - costs.gasUsd;
        const pnl = proceeds - pos.entryCostUsd;
        costsUsd += pos.baseAmount * s.candles[i + 1].open * side + costs.gasUsd;
        cash += proceeds;
        trades.push({
          coin: pos.coin,
          setup: pos.setup ?? "trend",
          entryTime: pos.entryTime,
          exitTime: s.candles[i + 1].openTime,
          entry: pos.entryPrice,
          exit: fillPx,
          pnlUsd: pnl,
          pnlPct: (pnl / pos.entryCostUsd) * 100,
          reason: trig.kind === "exit_candidate" ? "trend ended" : trig.reason.split(" (")[0],
        });
        dayPnl += pnl;
        losingRun = pnl < 0 ? losingRun + 1 : 0;
        lastTradeAt = s.candles[i + 1].openTime;
        pos = null;
        if (-dayPnl >= cfg.dailyLossLimitUsd || losingRun >= cfg.maxConsecutiveLosses) {
          haltedDay = d;
          losingRun = 0; // you'd /clearhalt the next morning
        }
        equityPeak = Math.max(equityPeak, cash);
        maxDd = Math.max(maxDd, ((equityPeak - cash) / equityPeak) * 100);
      }
      continue;
    }

    // Flat: scan every coin, take the strongest signal (same ranking as the live bot)
    if (haltedDay === d || dayTrades >= cfg.maxTradesPerDay || now - lastTradeAt < cfg.tradeCooldownSec * 1000) continue;
    let best: { coin: string; i: number; setup: "trend" | "dip"; score: number } | null = null;
    for (const coin of coins) {
      const s = series.get(coin)!;
      const i = index.get(coin)!.get(now);
      if (i === undefined || i < 120 || i + 1 >= s.length) continue;
      const snap = s.at(i);
      const trig = checkTriggers(snap, null, cfg);
      if (trig.kind !== "entry_candidate" || trig.setup === "test") continue;
      const strength = trig.setup === "dip" ? -snap.return_15bars_pct : Math.max(0, snap.return_15bars_pct);
      const score = snap.volume_vs_20bar_avg + strength / Math.max(snap.atr_14_pct, 0.01);
      if (!best || score > best.score) best = { coin, i, setup: trig.setup, score };
    }
    if (!best) continue;
    const size = Math.min(cfg.maxTradeUsd, cfg.maxPositionUsd, cash * 0.98);
    if (size < 5) continue;
    // Economics check, as in risk.ts
    const costPct = side * 2 * 100 + ((costs.gasUsd * 2) / size) * 100;
    if (costPct > cfg.takeProfitPct * cfg.maxCostVsTarget) continue;
    const s = series.get(best.coin)!;
    const fillPx = s.candles[best.i + 1].open * (1 + side);
    const base = (size - costs.gasUsd) / fillPx;
    costsUsd += size * side + costs.gasUsd;
    cash -= size;
    pos = {
      asset: best.coin,
      coin: best.coin,
      setup: best.setup,
      entryPrice: fillPx,
      peakPrice: fillPx,
      baseAmount: base,
      costUsd: size,
      entryCostUsd: size,
      sizeUsd: size,
      openedAt: "",
      entryTime: s.candles[best.i + 1].openTime,
    };
    dayTrades++;
    lastTradeAt = pos.entryTime;
  }
  // Close anything still open at the last price
  if (pos) {
    const s = series.get(pos.coin)!;
    const px = s.candles[s.length - 1].close * (1 - side);
    const pnl = pos.baseAmount * px - costs.gasUsd - pos.entryCostUsd;
    cash += pos.baseAmount * px - costs.gasUsd;
    trades.push({ coin: pos.coin, setup: pos.setup ?? "trend", entryTime: pos.entryTime, exitTime: s.candles[s.length - 1].openTime, entry: pos.entryPrice, exit: px, pnlUsd: pnl, pnlPct: (pnl / pos.entryCostUsd) * 100, reason: "end of test" });
  }
  return summarise(name, trades, startCash, cash, maxDd, costsUsd, recentFrom, timeline);
}

function summarise(name: string, list: BtTrade[], startCash: number, cash: number, maxDd: number, costsUsd: number, recentFrom: number, timeline: number[]): BtResult {
  const wins = list.filter((t) => t.pnlUsd > 0), losses = list.filter((t) => t.pnlUsd <= 0);
  const sum = (a: BtTrade[]) => a.reduce((s, t) => s + t.pnlUsd, 0);
  const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  let worst = 0, run = 0;
  for (const t of list) {
    run = t.pnlUsd <= 0 ? run + 1 : 0;
    worst = Math.max(worst, run);
  }
  const byCoin: BtResult["byCoin"] = {}, bySetup: BtResult["bySetup"] = {}, exitReasons: Record<string, number> = {};
  for (const t of list) {
    (byCoin[t.coin] ??= { trades: 0, pnlUsd: 0 }).trades++;
    byCoin[t.coin].pnlUsd += t.pnlUsd;
    const b = (bySetup[t.setup] ??= { trades: 0, pnlUsd: 0, winRate: 0 });
    b.trades++;
    b.pnlUsd += t.pnlUsd;
    exitReasons[t.reason] = (exitReasons[t.reason] ?? 0) + 1;
  }
  for (const k of Object.keys(bySetup)) {
    const ts = list.filter((t) => t.setup === k);
    bySetup[k].winRate = ts.filter((t) => t.pnlUsd > 0).length / ts.length;
  }
  const recent = list.filter((t) => t.entryTime >= recentFrom);
  const days = Math.max(1, (timeline[timeline.length - 1] - timeline[0]) / 86_400_000);
  const grossLoss = -sum(losses);
  return {
    name,
    trades: list.length,
    winRate: list.length ? wins.length / list.length : 0,
    avgWinPct: avg(wins.map((t) => t.pnlPct)),
    avgLossPct: avg(losses.map((t) => t.pnlPct)),
    profitFactor: grossLoss > 0 ? sum(wins) / grossLoss : wins.length ? Infinity : 0,
    pnlUsd: cash - startCash,
    returnPct: ((cash - startCash) / startCash) * 100,
    maxDrawdownPct: maxDd,
    worstLosingStreak: worst,
    tradesPerDay: list.length / days,
    recentPnlUsd: sum(recent),
    recentTrades: recent.length,
    costsUsd,
    byCoin,
    bySetup,
    exitReasons,
    list,
  };
}

// ---------- 4. Settings grid + verdict ----------
export interface BacktestReport {
  ranAt: string;
  days: number;
  coins: string[];
  costs: BacktestCosts;
  startCash: number;
  recentDays: number;
  results: Omit<BtResult, "list">[];
  base: BtResult;
  checks: { label: string; pass: boolean; detail: string }[];
  passed: boolean;
}

export function variants(cfg: Config): { name: string; cfg: Config; neighbour: boolean }[] {
  const v = (name: string, o: Partial<Config>, neighbour = true) => ({ name, cfg: { ...cfg, ...o }, neighbour });
  return [
    { name: "Current settings", cfg, neighbour: false },
    v(`Trailing starts at +${cfg.trailingStartPct - 0.5}%`, { trailingStartPct: cfg.trailingStartPct - 0.5 }),
    v(`Trailing starts at +${cfg.trailingStartPct + 0.5}%`, { trailingStartPct: cfg.trailingStartPct + 0.5 }),
    v(`Target ${cfg.takeProfitPct - 1}%`, { takeProfitPct: cfg.takeProfitPct - 1 }),
    v(`Target ${cfg.takeProfitPct + 1}%`, { takeProfitPct: cfg.takeProfitPct + 1 }),
    v(`Stop ${cfg.stopLossPct - 0.5}%`, { stopLossPct: cfg.stopLossPct - 0.5 }),
    v(`Stop ${cfg.stopLossPct + 0.5}%`, { stopLossPct: cfg.stopLossPct + 0.5 }),
    v("Stricter entries (1.5x vol, bigger moves)", { breakoutVolumeMult: 1.5, momentumMinPct: 0.6, momentumAtrMult: 1.5 }, false),
    v("Dip buys off", { dipBuys: false }, false),
    v("Trend exits on stops only (no 'trend ended' sells)", {}, false),
  ];
}

export async function runBacktest(
  cfg: Config,
  assets: Asset[],
  days: number,
  costs: BacktestCosts,
  progress?: (msg: string) => Promise<void> | void,
): Promise<BacktestReport> {
  const series = new Map<string, SnapshotSeries>();
  for (const a of assets) {
    await progress?.(`Downloading ${a.name} (${days} days of 1-minute prices)…`);
    const candles = await fetchHistory(a.feedSymbol, days);
    if (candles.length < 500) throw new Error(`not enough history for ${a.name}`);
    series.set(a.name, new SnapshotSeries(a.feedSymbol, candles));
  }
  await progress?.("Replaying trades…");
  const first = series.values().next().value!.candles;
  const end = first[first.length - 1].openTime;
  const recentDays = Math.max(1, Math.round(days / 4));
  const recentFrom = end - recentDays * 86_400_000;
  const startCash = cfg.paperStartUsd;

  const results: BtResult[] = [];
  const vs = variants(cfg);
  for (const v of vs) {
    // "Stops only": same settings, but ignore the soft "trend ended" sell signals (Claude might have held through them)
    const stopsOnly = v.name.startsWith("Trend exits on stops only");
    results.push(await simulate(v.name, series, v.cfg, costs, startCash, recentFrom, { stopsOnly }));
  }
  const base = results[0];
  const neighbours = results.filter((_, i) => vs[i].neighbour);
  const goodNeighbours = neighbours.filter((r) => r.pnlUsd > 0).length;
  const checks = [
    { label: "At least 30 trades", pass: base.trades >= 30, detail: `${base.trades} trades` },
    { label: "Profitable after costs", pass: base.pnlUsd > 0, detail: `${base.pnlUsd >= 0 ? "+" : ""}$${base.pnlUsd.toFixed(2)} (${base.returnPct.toFixed(1)}%)` },
    { label: `Profitable in the last ${recentDays} days alone`, pass: base.recentPnlUsd > 0, detail: `${base.recentPnlUsd >= 0 ? "+" : ""}$${base.recentPnlUsd.toFixed(2)} over ${base.recentTrades} trades` },
    { label: "Nearby settings also profitable", pass: goodNeighbours >= Math.ceil(neighbours.length * 0.67), detail: `${goodNeighbours} of ${neighbours.length}` },
  ];
  return {
    ranAt: new Date().toISOString(),
    days,
    coins: [...series.keys()],
    costs,
    startCash,
    recentDays,
    results: results.map(({ list: _list, ...r }) => r),
    base,
    checks,
    passed: checks.every((c) => c.pass),
  };
}

export function formatReport(r: BacktestReport): string {
  const b = r.base;
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const lines = [
    `📊 Backtest: ${r.days} days, ${r.coins.join(", ")}`,
    `Code rules only (every signal = buy), $${r.startCash} start, costs ${r.costs.feePct}% fee + ${r.costs.slippagePct}% slippage + $${r.costs.gasUsd} gas per side`,
    "",
    `Current settings: ${money(b.pnlUsd)} (${b.returnPct.toFixed(1)}%)`,
    `${b.trades} trades (${b.tradesPerDay.toFixed(1)}/day) · win rate ${(b.winRate * 100).toFixed(0)}% · avg win +${b.avgWinPct.toFixed(2)}% / avg loss ${b.avgLossPct.toFixed(2)}%`,
    `Profit factor ${Number.isFinite(b.profitFactor) ? b.profitFactor.toFixed(2) : "∞"} · max drawdown ${b.maxDrawdownPct.toFixed(1)}% · worst losing run ${b.worstLosingStreak} · costs paid $${b.costsUsd.toFixed(2)}`,
    `Setups: ${Object.entries(b.bySetup).map(([k, v]) => `${k} ${v.trades} trades ${money(v.pnlUsd)}`).join(" · ") || "none"}`,
    `Exits: ${Object.entries(b.exitReasons).map(([k, v]) => `${k} ${v}`).join(" · ") || "none"}`,
    "",
    "Readiness (Roan's bar):",
    ...r.checks.map((c) => `${c.pass ? "✅" : "❌"} ${c.label}: ${c.detail}`),
    r.passed ? "→ Passes the code-rules test. Next: paper results should roughly match." : "→ Not ready yet. Tune settings, then re-run.",
    "",
    "Variations:",
    ...r.results.map((x) => `${x.pnlUsd > 0 ? "🟢" : "🔴"} ${x.name}: ${money(x.pnlUsd)}, ${x.trades} trades, win ${(x.winRate * 100).toFixed(0)}%`),
  ];
  return lines.join("\n");
}
