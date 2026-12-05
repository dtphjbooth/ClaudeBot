// BACKTEST: replays past 1-minute prices through the bot's real signal and exit code (triggers.ts).
// - Code rules only: every buy signal counts as a buy, every soft exit signal counts as a sell (Claude isn't replayed).
// - Signals are read on a closed candle; fills happen at the NEXT candle's open (no peeking ahead).
// - Each trade pays pool fees, slippage and gas. One position at a time across all coins, like the live bot.
// - Risk halts (daily loss, losing streak) pause buying until the next UTC day, as if you sent /clearhalt each morning.
// - Runs several setting variations side by side and checks Roan's bar: 30+ trades, profitable after costs,
//   profitable in the most recent stretch on its own, and not dependent on one exact setting.
import type { Asset, Config } from "./config.js";
import { ema, pct, round, type Candle, type Snapshot } from "./market.js";
import { checkTriggers, exitLevels } from "./triggers.js";
import type { Position } from "./state.js";

const FEED = "https://data-api.binance.vision/api/v3/klines";

export interface BacktestCosts {
  feePct: number; // pool fee per side, %
  slippagePct: number; // per side, %
  gasUsd: number; // per side
}

// ---------- 1. History ----------
export const INTERVAL_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000 };

export async function fetchHistory(symbol: string, days: number, interval = "1m", onProgress?: (n: number) => void): Promise<Candle[]> {
  const out: Candle[] = [];
  const step = INTERVAL_MS[interval] ?? 60_000;
  let start = Date.now() - days * 86_400_000;
  for (let guard = 0; guard < 2000 && start < Date.now() - step; guard++) {
    const url = `${FEED}?symbol=${symbol}&interval=${interval}&limit=1000&startTime=${start}`;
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
    start = out[out.length - 1].openTime + step;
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
  private belowArr: number[];
  coinUp?: (boolean | undefined)[]; // market filter flags, aligned to this series (set by attachTrendFlags)
  btcUp?: (boolean | undefined)[];

  constructor(
    public symbol: string,
    public candles: Candle[],
  ) {
    const c = candles;
    this.closes = c.map((x) => x.close);
    this.ema9 = ema(this.closes, 9);
    this.ema21 = ema(this.closes, 21);
    this.ema55 = ema(this.closes, 55);
    this.belowArr = new Array(c.length).fill(0);
    for (let i = 0; i < c.length; i++) {
      const isBelow = this.closes[i] < this.ema21[i];
      this.belowArr[i] = isBelow ? Math.min(5, (i > 0 ? this.belowArr[i - 1] : 0) + 1) : 0;
    }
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
      bars_below_ema21: this.belowArr[i],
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
      ...(this.coinUp ? { coin_1h_uptrend: this.coinUp[i] } : {}),
      ...(this.btcUp ? { btc_1h_uptrend: this.btcUp[i] } : {}),
    };
  }

  // For each candle, look up the latest COMPLETED 1-hour candle at that moment and whether it closed above its 50-EMA
  attachTrendFlags(coinHourly: Candle[], btcHourly: Candle[]) {
    const flags = (hourly: Candle[]) => {
      const closes = hourly.map((h) => h.close);
      const e = ema(closes, 50);
      const up = closes.map((c, k) => (k >= 59 ? c > e[k] : undefined));
      const out: (boolean | undefined)[] = [];
      let k = -1;
      for (const c of this.candles) {
        while (k + 1 < hourly.length && hourly[k + 1].closeTime <= c.closeTime) k++;
        out.push(k >= 0 ? up[k] : undefined);
      }
      return out;
    };
    this.coinUp = flags(coinHourly);
    this.btcUp = flags(btcHourly);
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
  opts: { stopsOnly?: boolean; fromTime?: number; toTime?: number } = {},
): Promise<BtResult> {
  const fromTime = opts.fromTime ?? -Infinity;
  const toTime = opts.toTime ?? Infinity;
  const coins = [...series.keys()];
  // Align by timestamp: walk the first coin's timeline and look up the same minute in the others
  const index = new Map<string, Map<number, number>>();
  for (const [k, s] of series) index.set(k, new Map(s.candles.map((c, i) => [c.openTime, i])));
  const timeline = series.get(coins[0])!.candles.map((c) => c.openTime).filter((t) => t <= toTime);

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
    if (now < fromTime) continue;
    if (haltedDay === d || dayTrades >= cfg.maxTradesPerDay || now - lastTradeAt < cfg.tradeCooldownSec * 1000) continue;
    let best: { coin: string; i: number; setup: "trend" | "dip"; score: number; snap: Snapshot } | null = null;
    for (const coin of coins) {
      const s = series.get(coin)!;
      const i = index.get(coin)!.get(now);
      if (i === undefined || i < 120 || i + 1 >= s.length) continue;
      const snap = s.at(i);
      const trig = checkTriggers(snap, null, cfg);
      if (trig.kind !== "entry_candidate" || trig.setup === "test") continue;
      const strength = trig.setup === "dip" ? -snap.return_15bars_pct : Math.max(0, snap.return_15bars_pct);
      const score = snap.volume_vs_20bar_avg + strength / Math.max(snap.atr_14_pct, 0.01);
      if (!best || score > best.score) best = { coin, i, setup: trig.setup, score, snap };
    }
    if (!best) continue;
    const size = Math.min(cfg.maxTradeUsd, cfg.maxPositionUsd, cash * 0.98);
    if (size < 5) continue;
    // Economics check, as in risk.ts
    const levels = exitLevels(cfg, best.snap);
    const costPct = side * 2 * 100 + ((costs.gasUsd * 2) / size) * 100;
    if (costPct > levels.takeProfitPct * cfg.maxCostVsTarget) continue;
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
      ...levels,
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
  return summarise(name, trades, startCash, cash, maxDd, costsUsd, recentFrom, timeline.filter((t) => t >= fromTime));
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

// ---------- 4. Strategy lab: candle size x market filter x exit style x exit confirmation, with walk-forward ----------
type Lite = Omit<BtResult, "list">;
const lite = ({ list: _l, ...r }: BtResult): Lite => r;

export interface Combo {
  name: string;
  interval: string;
  marketFilter: boolean;
  exitMode: "fixed" | "atr";
  exitConfirmBars: number;
  tune: Lite; // first two-thirds of the period: used to choose
  check: Lite; // last third: never seen when choosing
  full: Lite;
}

export interface BacktestReport {
  ranAt: string;
  days: number;
  coins: string[];
  costs: BacktestCosts;
  startCash: number;
  tuneDays: number;
  checkDays: number;
  current: Combo; // the bot as it's configured right now
  combos: Combo[];
  pick: Combo | null;
  checks: { label: string; pass: boolean; detail: string }[];
  passed: boolean;
  suggestedVariables: Record<string, string> | null;
}

export async function runBacktest(
  cfg: Config,
  assets: Asset[],
  days: number,
  costs: BacktestCosts,
  progress?: (msg: string) => Promise<void> | void,
): Promise<BacktestReport> {
  const intervals = ["15m", "1h", ...(days <= 45 ? ["1m"] : [])];
  if (!intervals.includes(cfg.candleInterval) && INTERVAL_MS[cfg.candleInterval]) intervals.push(cfg.candleInterval);
  const warmDays = (iv: string) => Math.ceil((130 * (INTERVAL_MS[iv] ?? 60_000)) / 86_400_000) + 1;

  // Hourly candles for the market filter (coins + bitcoin), with warm-up for the 50-EMA
  await progress?.("Downloading 1-hour history for the market filter…");
  const hourly = new Map<string, Candle[]>();
  for (const f of new Set([...assets.map((a) => a.feedSymbol), "BTCUSDT"])) hourly.set(f, await fetchHistory(f, days + 4, "1h"));

  const byInterval = new Map<string, Map<string, SnapshotSeries>>();
  for (const iv of intervals) {
    await progress?.(`Downloading ${iv} candles…`);
    const m = new Map<string, SnapshotSeries>();
    for (const a of assets) {
      const candles = await fetchHistory(a.feedSymbol, days + warmDays(iv), iv);
      if (candles.length < 200) continue;
      const ser = new SnapshotSeries(a.feedSymbol, candles);
      ser.attachTrendFlags(hourly.get(a.feedSymbol) ?? [], hourly.get("BTCUSDT") ?? []);
      m.set(a.name, ser);
    }
    if (m.size) byInterval.set(iv, m);
  }

  const end = Date.now();
  const start = end - days * 86_400_000;
  const tuneTo = start + ((end - start) * 2) / 3;
  const startCash = cfg.paperStartUsd;
  const recentFrom = tuneTo;

  await progress?.("Replaying every combination…");
  const run = async (iv: string, mf: boolean, em: "fixed" | "atr", conf: number): Promise<Combo | null> => {
    const series = byInterval.get(iv);
    if (!series) return null;
    const c: Config = { ...cfg, candleInterval: iv, marketFilter: mf, exitMode: em, exitConfirmBars: conf };
    const sim = (from: number, to: number) => simulate("", series, c, costs, startCash, recentFrom, { fromTime: from, toTime: to });
    const [tune, check, full] = [await sim(start, tuneTo), await sim(tuneTo, end), await sim(start, end)];
    const name = `${iv} · ${mf ? "filter on" : "no filter"} · ${em === "atr" ? "volatility exits" : "fixed exits"} · ${conf > 1 ? "confirmed exits" : "quick exits"}`;
    return { name, interval: iv, marketFilter: mf, exitMode: em, exitConfirmBars: conf, tune: lite(tune), check: lite(check), full: lite(full) };
  };

  const combos: Combo[] = [];
  for (const iv of intervals) for (const mf of [false, true]) for (const em of ["fixed", "atr"] as const) for (const conf of [1, 2]) {
    const r = await run(iv, mf, em, conf);
    if (r) combos.push(r);
  }
  const current =
    combos.find((x) => x.interval === cfg.candleInterval && x.marketFilter === cfg.marketFilter && x.exitMode === cfg.exitMode && x.exitConfirmBars === (cfg.exitConfirmBars > 1 ? 2 : 1)) ??
    combos[0];

  // Choose using ONLY the tuning period: best P&L among combos with enough trades
  const minTuneTrades = 20;
  const eligible = combos.filter((x) => x.tune.trades >= minTuneTrades);
  const pick = eligible.length ? eligible.reduce((a, b) => (b.tune.pnlUsd > a.tune.pnlUsd ? b : a)) : null;

  const neighbours = pick
    ? combos.filter((x) => x !== pick && [x.interval === pick.interval, x.marketFilter === pick.marketFilter, x.exitMode === pick.exitMode, x.exitConfirmBars === pick.exitConfirmBars].filter(Boolean).length === 3)
    : [];
  const goodNeighbours = neighbours.filter((x) => x.tune.pnlUsd > 0).length;
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const checks = pick
    ? [
        { label: "Enough trades (30+ over the whole period)", pass: pick.full.trades >= 30, detail: `${pick.full.trades} trades` },
        { label: "Profitable in the tuning period (first two-thirds)", pass: pick.tune.pnlUsd > 0, detail: `${money(pick.tune.pnlUsd)} over ${pick.tune.trades} trades` },
        { label: "Profitable on the unseen last third", pass: pick.check.pnlUsd > 0 && pick.check.trades >= 8, detail: `${money(pick.check.pnlUsd)} over ${pick.check.trades} trades` },
        { label: "Nearby combinations also profitable", pass: neighbours.length > 0 && goodNeighbours >= Math.ceil(neighbours.length / 2), detail: `${goodNeighbours} of ${neighbours.length}` },
      ]
    : [{ label: "A combination with enough trades", pass: false, detail: "none had 20+ trades in the tuning period" }];
  const passed = checks.every((c) => c.pass);
  return {
    ranAt: new Date().toISOString(),
    days,
    coins: assets.map((a) => a.name),
    costs,
    startCash,
    tuneDays: Math.round((days * 2) / 3),
    checkDays: days - Math.round((days * 2) / 3),
    current,
    combos,
    pick,
    checks,
    passed,
    suggestedVariables:
      pick && passed
        ? { CANDLE_INTERVAL: pick.interval, MARKET_FILTER: String(pick.marketFilter), EXIT_MODE: pick.exitMode, EXIT_CONFIRM_BARS: String(pick.exitConfirmBars) }
        : null,
  };
}

export function formatReport(r: BacktestReport): string {
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const line = (x: Combo) => `${x.full.pnlUsd > 0 ? "🟢" : "🔴"} ${x.name}: ${money(x.full.pnlUsd)} (${x.full.trades} trades, win ${(x.full.winRate * 100).toFixed(0)}%)`;
  const top = [...r.combos].sort((a, b) => b.full.pnlUsd - a.full.pnlUsd);
  const lines = [
    `📊 Strategy lab: ${r.days} days, ${r.coins.length} coins, code rules only`,
    `Chosen on the first ${r.tuneDays} days, checked on the last ${r.checkDays} (unseen). Costs ${r.costs.feePct}% fee + ${r.costs.slippagePct}% slippage + $${r.costs.gasUsd} gas per side.`,
    "",
    `Current bot settings: ${r.current.name}`,
    `→ ${money(r.current.full.pnlUsd)} over ${r.current.full.trades} trades, win ${(r.current.full.winRate * 100).toFixed(0)}%`,
    "",
  ];
  if (r.pick) {
    const p = r.pick;
    lines.push(
      `Best on the tuning period: ${p.name}`,
      `• Tuning: ${money(p.tune.pnlUsd)}, ${p.tune.trades} trades, win ${(p.tune.winRate * 100).toFixed(0)}%, avg win +${p.tune.avgWinPct.toFixed(2)}% / loss ${p.tune.avgLossPct.toFixed(2)}%`,
      `• Unseen last third: ${money(p.check.pnlUsd)}, ${p.check.trades} trades, win ${(p.check.winRate * 100).toFixed(0)}%`,
      `• Max drawdown ${p.full.maxDrawdownPct.toFixed(1)}% · worst losing run ${p.full.worstLosingStreak}`,
      "",
    );
  }
  lines.push("Readiness:", ...r.checks.map((c) => `${c.pass ? "✅" : "❌"} ${c.label}: ${c.detail}`));
  lines.push(
    r.passed && r.suggestedVariables
      ? `→ Passes. To use it, set in Railway: ${Object.entries(r.suggestedVariables).map(([k, v]) => `${k}=${v}`).join(", ")}. Then paper trade to confirm.`
      : "→ Nothing passes yet. Don't trade real money on this strategy.",
    "",
    "Top 6 over the whole period:",
    ...top.slice(0, 6).map(line),
    `Worst: ${line(top[top.length - 1])}`,
  );
  return lines.join("\n");
}
