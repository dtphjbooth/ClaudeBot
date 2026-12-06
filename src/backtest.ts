// BACKTEST: replays past 1-minute prices through the bot's real signal and exit code (triggers.ts).
// - Code rules only: every buy signal counts as a buy, every soft exit signal counts as a sell (Claude isn't replayed).
// - Signals are read on a closed candle; fills happen at the NEXT candle's open (no peeking ahead).
// - Each trade pays pool fees, slippage and gas. One position at a time across all coins, like the live bot.
// - Risk halts (daily loss, losing streak) pause buying until the next UTC day, as if you sent /clearhalt each morning.
// - Runs several setting variations side by side and checks Roan's bar: 30+ trades, profitable after costs,
//   profitable in the most recent stretch on its own, and not dependent on one exact setting.
import type { Asset, Config } from "./config.js";
import { ema, pct, round, type Candle, type Snapshot } from "./market.js";
import { checkTriggers, costReferencePct, exitLevels, isReentry } from "./triggers.js";
import type { Position } from "./state.js";

const FEED = "https://data-api.binance.vision/api/v3/klines";

export interface BacktestCosts {
  feePct: number; // pool fee per side, %
  slippagePct: number; // per side, %
  gasUsd: number; // per side
}

// ---------- 1. History ----------
export const INTERVAL_MS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 };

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
  btcDailyUp?: (boolean | undefined)[]; // bear-market switch, aligned (set by attachRegime)
  fearGreed?: (number | undefined)[]; // sentiment, aligned (set by attachSentiment)
  breadth?: (number | undefined)[];
  private touchedArr: boolean[];
  private cache: (Snapshot | undefined)[] = [];

  constructor(
    public symbol: string,
    public candles: Candle[],
  ) {
    const c = candles;
    this.closes = c.map((x) => x.close);
    this.ema9 = ema(this.closes, 9);
    this.ema21 = ema(this.closes, 21);
    this.ema55 = ema(this.closes, 55);
    this.touchedArr = c.map((_, i) => i >= 2 && [i - 2, i - 1, i].some((k) => c[k].low <= this.ema21[k]));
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
    const hit = this.cache[i];
    if (hit) return hit;
    const snap = this.compute(i);
    this.cache[i] = snap;
    return snap;
  }

  private compute(i: number): Snapshot {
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
      touched_ema21_3bars: this.touchedArr[i],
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
      ...(this.btcDailyUp ? { btc_daily_uptrend: this.btcDailyUp[i] } : {}),
      ...(this.fearGreed ? { fear_greed: this.fearGreed[i] } : {}),
      ...(this.breadth ? { market_breadth_pct: this.breadth[i] } : {}),
    };
  }

  // Bear-market switch at each candle: bitcoin's latest COMPLETED daily close vs its 50-day EMA
  attachRegime(btcDaily: Candle[]) {
    const closes = btcDaily.map((d) => d.close);
    const e = ema(closes, 50);
    const up = closes.map((c, k) => (k >= 59 ? c > e[k] : undefined));
    const out: (boolean | undefined)[] = [];
    let k = -1;
    for (const c of this.candles) {
      while (k + 1 < btcDaily.length && btcDaily[k + 1].closeTime <= c.closeTime) k++;
      out.push(k >= 0 ? up[k] : undefined);
    }
    this.btcDailyUp = out;
    this.cache = [];
  }

  // Sentiment at each candle: the latest Fear & Greed value published before it, and breadth at the latest completed hour
  attachSentiment(fg: { t: number; v: number }[], breadthByHourClose: { t: number; v: number }[]) {
    const align = (pts: { t: number; v: number }[]) => {
      const out: (number | undefined)[] = [];
      let k = -1;
      for (const c of this.candles) {
        while (k + 1 < pts.length && pts[k + 1].t <= c.closeTime) k++;
        out.push(k >= 0 ? pts[k].v : undefined);
      }
      return out;
    };
    // The daily index is published for a day; only use it from the end of that day (no peeking)
    this.fearGreed = align(fg.map((d) => ({ t: d.t + 86_400_000, v: d.v })));
    this.breadth = align(breadthByHourClose);
    this.cache = [];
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
    this.cache = [];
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
  after10Pct?: number; // how far the coin moved in the 10 candles after the sale (positive = sold too early)
  after20Pct?: number;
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
  costs: BacktestCosts | ((coin: string) => BacktestCosts),
  startCash: number,
  recentFrom: number,
  opts: { stopsOnly?: boolean; fromTime?: number; toTime?: number; maxPositions?: number; sizePct?: number; reentry?: boolean } = {},
): Promise<BtResult> {
  const fromTime = opts.fromTime ?? -Infinity;
  const toTime = opts.toTime ?? Infinity;
  const maxPositions = Math.max(1, opts.maxPositions ?? 1);
  const coins = [...series.keys()];
  const index = new Map<string, Map<number, number>>();
  for (const [k, s] of series) index.set(k, new Map(s.candles.map((c, i) => [c.openTime, i])));
  const timeline = series.get(coins[0])!.candles.map((c) => c.openTime).filter((t) => t <= toTime);
  const costFor = typeof costs === "function" ? costs : () => costs;
  const sideOf = (coin: string) => (costFor(coin).feePct + costFor(coin).slippagePct) / 100;

  type Open = Position & { coin: string; entryTime: number; entryCostUsd: number; reentry?: boolean };
  const lastExit = new Map<string, { peak: number; time: number; reason: string }>();
  let cash = startCash;
  const open: Open[] = [];
  let lastTradeAt = 0, haltedDay = "", curDay = "", dayPnl = 0, dayTrades = 0, losingRun = 0, dayLimit = cfg.dailyLossLimitUsd;
  const trades: BtTrade[] = [];
  let equityPeak = startCash, maxDd = 0, costsUsd = 0;

  const close = (p: Open, fillOpen: number, exitTime: number, reason: string) => {
    const side = sideOf(p.coin), gas = costFor(p.coin).gasUsd;
    const fillPx = fillOpen * (1 - side);
    const proceeds = p.baseAmount * fillPx - gas;
    const pnl = proceeds - p.entryCostUsd;
    costsUsd += p.baseAmount * fillOpen * side + gas;
    cash += proceeds;
    lastExit.set(p.coin, { peak: p.peakPrice, time: exitTime, reason });
    trades.push({ coin: p.coin, setup: p.reentry ? "reentry" : (p.setup ?? "trend"), entryTime: p.entryTime, exitTime, entry: p.entryPrice, exit: fillPx, pnlUsd: pnl, pnlPct: (pnl / p.entryCostUsd) * 100, reason });
    return pnl;
  };

  for (let t = 0; t < timeline.length - 1; t++) {
    if (t % 1500 === 0) await new Promise((r) => setImmediate(r)); // keep the live bot responsive while replaying
    const now = timeline[t];
    const d = day(now);
    if (d !== curDay) {
      curDay = d;
      dayPnl = 0;
      dayTrades = 0;
      if (haltedDay && haltedDay !== d) haltedDay = "";
      // Same as live: the daily loss limit is a % of the account value at the start of the day
      const eq = cash + open.reduce((a, p) => a + p.entryCostUsd, 0);
      dayLimit = cfg.dailyLossLimitPct > 0 ? (eq * cfg.dailyLossLimitPct) / 100 : cfg.dailyLossLimitUsd;
    }

    // 1. Manage every open position
    for (let k = open.length - 1; k >= 0; k--) {
      const p = open[k];
      const s = series.get(p.coin)!;
      const i = index.get(p.coin)!.get(now);
      if (i === undefined || i < 120 || i + 1 >= s.length) continue;
      const c = s.candles[i];
      // Intrabar: did this candle's low hit the stop, or its high hit the target? (the live bot checks every 20 seconds)
      if (c.openTime >= p.entryTime) {
        const stopPx = p.entryPrice * (1 - (p.stopLossPct ?? cfg.stopLossPct) / 100);
        const tpPx = p.entryPrice * (1 + (p.takeProfitPct ?? cfg.takeProfitPct) / 100);
        let hit: { px: number; reason: string } | null = null;
        if (c.low <= stopPx) hit = { px: Math.min(c.open, stopPx), reason: "stop loss hit" }; // a gap down fills at the open
        else if (c.high >= tpPx) hit = { px: Math.max(c.open, tpPx), reason: "take profit hit" };
        if (hit) {
          const pnl = close(p, hit.px, c.openTime, hit.reason);
          open.splice(k, 1);
          dayPnl += pnl;
          losingRun = pnl < 0 ? losingRun + 1 : 0;
          lastTradeAt = c.openTime;
          if (-dayPnl >= dayLimit || losingRun >= cfg.maxConsecutiveLosses) {
            haltedDay = d;
            losingRun = 0;
          }
          continue;
        }
      }
      const snap = s.at(i);
      if (snap.price > p.peakPrice) p.peakPrice = snap.price;
      const trig = checkTriggers(snap, p, cfg);
      if (trig.kind === "hard_exit" || (trig.kind === "exit_candidate" && !opts.stopsOnly)) {
        const pnl = close(p, s.candles[i + 1].open, s.candles[i + 1].openTime, trig.kind === "exit_candidate" ? "trend ended" : trig.reason.split(" (")[0]);
        open.splice(k, 1);
        dayPnl += pnl;
        losingRun = pnl < 0 ? losingRun + 1 : 0;
        lastTradeAt = s.candles[i + 1].openTime;
        if (-dayPnl >= dayLimit || losingRun >= cfg.maxConsecutiveLosses) {
          haltedDay = d;
          losingRun = 0; // you'd /clearhalt the next morning
        }
      }
    }
    const invested = open.reduce((a, p) => a + p.entryCostUsd, 0);
    equityPeak = Math.max(equityPeak, cash + invested);
    maxDd = Math.max(maxDd, ((equityPeak - (cash + invested)) / equityPeak) * 100);

    // 2. Look for new buys while there's a free slot
    if (open.length >= maxPositions || now < fromTime) continue;
    if (haltedDay === d || dayTrades >= cfg.maxTradesPerDay || now - lastTradeAt < cfg.tradeCooldownSec * 1000) continue;
    let best: { coin: string; i: number; setup: "trend" | "dip" | "pullback" | "reentry"; score: number; snap: Snapshot } | null = null;
    for (const coin of coins) {
      if (open.some((p) => p.coin === coin)) continue;
      const s = series.get(coin)!;
      const i = index.get(coin)!.get(now);
      if (i === undefined || i < 120 || i + 1 >= s.length) continue;
      const snap = s.at(i);
      const trig = checkTriggers(snap, null, cfg);
      let setup: "trend" | "dip" | "pullback" | "reentry" | null = trig.kind === "entry_candidate" && trig.setup !== "test" ? trig.setup : null;
      if (!setup && opts.reentry) {
        const le = lastExit.get(coin);
        const ei = le && /trailing|take profit/.test(le.reason) ? index.get(coin)!.get(le.time) : undefined;
        if (le && ei !== undefined && isReentry(snap, cfg, { peak: le.peak, barsAgo: i - ei })) setup = "reentry";
      }
      if (!setup) continue;
      const strength = setup === "dip" ? -snap.return_15bars_pct : setup === "pullback" ? Math.max(0, snap.return_60bars_pct) : Math.max(0, snap.return_15bars_pct);
      const score = snap.volume_vs_20bar_avg + strength / Math.max(snap.atr_14_pct, 0.01);
      if (!best || score > best.score) best = { coin, i, setup, score, snap };
    }
    if (!best) continue;
    // Same sizing as the live bot: an equal share of the account (value ÷ positions), never touching the USDT reserve.
    // sizePct: a fixed share of the account per trade instead.
    const equityNow = cash + invested;
    const free = cash - (equityNow * cfg.cashReservePct) / 100;
    const size = Math.min(cfg.maxTradeUsd, free, opts.sizePct ? (equityNow * opts.sizePct) / 100 : equityNow / maxPositions);
    if (size < Math.max(5, cfg.minTradeUsd)) continue;
    const levels = exitLevels(cfg, best.snap, best.setup);
    const side = sideOf(best.coin), gas = costFor(best.coin).gasUsd;
    const costPct = side * 2 * 100 + ((gas * 2) / size) * 100;
    if (costPct > costReferencePct(levels.takeProfitPct) * cfg.maxCostVsTarget) continue;
    const s = series.get(best.coin)!;
    const fillPx = s.candles[best.i + 1].open * (1 + side);
    costsUsd += size * side + gas;
    cash -= size;
    open.push({
      asset: best.coin,
      coin: best.coin,
      setup: best.setup === "reentry" ? "trend" : best.setup,
      reentry: best.setup === "reentry",
      entryPrice: fillPx,
      peakPrice: fillPx,
      baseAmount: (size - gas) / fillPx,
      costUsd: size,
      entryCostUsd: size,
      openedAt: "",
      entryTime: s.candles[best.i + 1].openTime,
      ...levels,
    });
    dayTrades++;
    lastTradeAt = s.candles[best.i + 1].openTime;
  }
  // Close anything still open at the last price in the window
  for (const p of open) {
    const s = series.get(p.coin)!;
    let lastIdx = s.candles.length - 1;
    while (lastIdx > 0 && s.candles[lastIdx].openTime > toTime) lastIdx--;
    close(p, s.candles[lastIdx].close, s.candles[lastIdx].openTime, "end of test");
  }
  // What happened after each sale: did the coin keep rising? (uses later candles, so only for reporting)
  for (const t of trades) {
    if (t.reason === "end of test") continue;
    const s = series.get(t.coin)!, ei = index.get(t.coin)!.get(t.exitTime);
    if (ei === undefined) continue;
    const px = t.exit;
    if (ei + 10 < s.length) t.after10Pct = ((s.candles[ei + 10].close - px) / px) * 100;
    if (ei + 20 < s.length) t.after20Pct = ((s.candles[ei + 20].close - px) / px) * 100;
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

// ---------- 4. Strategy lab v4 ----------
// Grid: candle size (4h, daily) x entry (trend / pullback / both) x bear-market switch x sentiment filter x exit style x positions (1 or 3).
// The pick comes from the strongest family on the first two-thirds of the period, checked on the unseen last third. Dip buys off; exits need 2-candle confirmation.
type Lite = Omit<BtResult, "list">;
type EntryStyle = "trend" | "pullback" | "both";

export interface Family {
  name: string;
  profitable: number; // variations profitable over the whole period
  total: number;
  avgPnl: number;
  avgTrades: number;
  tuneProfitable: number; // what the pick is chosen on
  avgTunePnl: number;
  checkProfitable: number; // the unseen last third
  avgCheckPnl: number;
}

export interface SizeRun {
  label: string;
  pct: number | null; // null = the current fixed cap
  pnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  trades: number;
  worstLosingStreak: number;
}
const lite = ({ list: _l, ...r }: BtResult): Lite => r;

export interface Combo {
  name: string;
  interval: string;
  entryStyle: EntryStyle;
  regimeFilter: boolean;
  sentimentFilter: boolean;
  exitMode: "fixed" | "atr";
  maxPositions: number;
  tune: Lite;
  check: Lite;
  totalPnl: number;
  totalTrades: number;
  totalWinRate: number;
}

export interface ExitVariant {
  name: string;
  targetMult: number | null; // null = current setting (with caps); 0 = no target
  trailMult: number;
  startMult: number;
  uncapped: boolean;
  reentry: boolean;
  tune: Lite;
  check: Lite;
  totalPnl: number;
  trades: number;
}

export interface ExitStudy {
  variants: ExitVariant[];
  baseline: ExitVariant;
  best: ExitVariant | null; // best on the tuning period
  winnersByExit: { reason: string; count: number; avgPct: number }[]; // current exits, winning trades only
  afterSale: { label: string; count: number; after10: number; after20: number }[]; // what coins did after the bot sold
  targetEffect: { label: string; avgTune: number; avgCheck: number }[]; // averaged over the trailing/re-entry variations
  reentryEffect: { avgWith: number; avgWithout: number; reentryTrades: number };
  passes: boolean;
  suggested: Record<string, string> | null;
}

export interface DipVariant {
  name: string;
  rsiMax: number;
  dropPct: number;
  exits: "main" | "bounce" | "quick";
  tune: Lite;
  check: Lite;
  totalPnl: number;
  trades: number;
}

export interface DipStudy {
  variants: DipVariant[];
  best: DipVariant | null; // best on the tuning period
  byExit: { label: string; avgTune: number; avgCheck: number }[];
  byRsi: { label: string; avgTune: number; avgCheck: number }[];
  current: { tune: Lite; check: Lite }; // the live setup, no dip buys
  combined: { tune: Lite; check: Lite } | null; // the live setup plus the best dip rule
  passes: boolean;
  suggested: Record<string, string> | null;
}

export interface CoinCost extends BacktestCosts {
  measured: boolean; // from a live on-chain quote, rather than the default assumption
  tradable: boolean; // can the bot actually trade it on its chain
}

export interface BacktestReport {
  ranAt: string;
  days: number;
  wide: boolean;
  coins: string[];
  tradableCoins: string[];
  costs: Record<string, CoinCost>;
  startCash: number;
  tuneDays: number;
  checkDays: number;
  hold: { tuneAvgPct: number; checkAvgPct: number; btcTunePct: number; btcCheckPct: number };
  combos: Combo[];
  pick: Combo | null;
  pickFamily: Family | null;
  bestSingle: Combo | null; // best single combination on the tuning period (the old way of choosing)
  pickTradable: { tune: Lite; check: Lite } | null; // wide runs: the pick on the bot's own coins only
  sizes: SizeRun[]; // the pick over the whole period holding 1, 2 or 3 coins at once
  maxPositions?: number; // the live setting when the lab ran
  exits: ExitStudy | null; // are we selling too early? the pick with different exits, plus re-entry
  dips: DipStudy | null; // daily dip buys (oversold bounces), alone and added to the live setup
  families: Family[];
  pickByCoin: Record<string, { trades: number; pnlUsd: number }>;
  checks: { label: string; pass: boolean; detail: string; info?: boolean }[];
  passed: boolean;
  suggestedVariables: Record<string, string> | null;
  fearGreedAvailable: boolean;
}

const EXCLUDE = /^(USDC|FDUSD|TUSD|BUSD|DAI|USDP|EUR|GBP|TRY|BRL|AEUR|USD1|PAXG|XUSD|WBTC|WBETH|BFUSD|USDE)/;
// Most traded USDT pairs on Binance right now (for the wide research run). Survivorship bias: today's winners only.
export async function topBinanceSymbols(n: number): Promise<string[]> {
  const res = await fetch("https://data-api.binance.vision/api/v3/ticker/24hr", { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`ticker ${res.status}`);
  const rows = (await res.json()) as { symbol: string; quoteVolume: string }[];
  return rows
    .filter((r) => r.symbol.endsWith("USDT") && !EXCLUDE.test(r.symbol) && !/(UP|DOWN|BULL|BEAR)USDT$/.test(r.symbol))
    .sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume))
    .slice(0, n)
    .map((r) => r.symbol);
}

export async function runBacktest(
  cfg: Config,
  assets: Asset[],
  days: number,
  defaultCosts: BacktestCosts,
  opts: {
    progress?: (msg: string) => Promise<void> | void;
    measuredCosts?: Record<string, BacktestCosts>; // by coin name, from live quotes
    wide?: boolean;
    fearGreed?: { t: number; v: number }[];
    capital?: number; // starting money for the test (trade size scales with it)
  } = {},
): Promise<BacktestReport> {
  const { progress } = opts;
  // Larger test sums: keep the same proportions as the live settings (trade = MAX_TRADE_USD / PAPER_START_USD of the account)
  if (opts.capital && opts.capital !== cfg.paperStartUsd) {
    const ratio = opts.capital / cfg.paperStartUsd;
    cfg = { ...cfg, paperStartUsd: opts.capital, maxTradeUsd: cfg.maxTradeUsd * ratio, maxPositionUsd: cfg.maxPositionUsd * ratio, dailyLossLimitUsd: cfg.dailyLossLimitUsd * ratio };
  }
  // Universe: the bot's coins, plus (wide) the most traded coins on Binance for research
  const universe = new Map<string, { feed: string; tradable: boolean }>();
  for (const a of assets) universe.set(a.name, { feed: a.feedSymbol, tradable: true });
  if (opts.wide) {
    await progress?.("Finding the most traded coins on Binance…");
    for (const sym of await topBinanceSymbols(30)) {
      const name = sym.replace(/USDT$/, "");
      if (![...universe.values()].some((u) => u.feed === sym)) universe.set(name, { feed: sym, tradable: false });
    }
  }
  const costs: Record<string, CoinCost> = {};
  for (const [name, u] of universe) {
    const m = opts.measuredCosts?.[name];
    costs[name] = m ? { ...m, measured: true, tradable: u.tradable } : { ...defaultCosts, measured: false, tradable: u.tradable };
  }

  const intervals = ["4h", "1d"];
  const warmDays = (iv: string) => Math.ceil((130 * INTERVAL_MS[iv]) / 86_400_000) + 1;

  await progress?.("Downloading 1-hour history (trend, breadth and buy-and-hold)…");
  const hourly = new Map<string, Candle[]>();
  for (const f of new Set([...[...universe.values()].map((u) => u.feed), "BTCUSDT"])) {
    try {
      hourly.set(f, await fetchHistory(f, days + 4, "1h"));
    } catch {
      /* skip coins without history */
    }
  }

  // Breadth: % of the universe above its 1h 50-EMA, by hour
  const upByCoin = new Map<string, Map<number, boolean>>();
  for (const [f, h] of hourly) {
    const closes = h.map((x) => x.close);
    const e = ema(closes, 50);
    upByCoin.set(f, new Map(h.map((x, k) => [x.closeTime, k >= 59 && closes[k] > e[k]] as [number, boolean]).filter((_, k) => k >= 59)));
  }
  const btcH = hourly.get("BTCUSDT") ?? [];
  const breadth = btcH.map((x) => {
    let up = 0, n = 0;
    for (const m of upByCoin.values()) {
      const v = m.get(x.closeTime);
      if (v !== undefined) {
        n++;
        if (v) up++;
      }
    }
    return { t: x.closeTime, v: n ? Math.round((up / n) * 100) : NaN };
  }).filter((b) => Number.isFinite(b.v));

  const fg = opts.fearGreed ?? [];
  await progress?.("Downloading bitcoin's daily history (bear-market switch)…");
  const btcDaily = await fetchHistory("BTCUSDT", days + 80, "1d");
  const byInterval = new Map<string, Map<string, SnapshotSeries>>();
  for (const iv of intervals) {
    await progress?.(`Downloading ${iv} candles…`);
    const m = new Map<string, SnapshotSeries>();
    for (const [name, u] of universe) {
      try {
        const candles = iv === "1h" ? (hourly.get(u.feed) ?? []) : await fetchHistory(u.feed, days + warmDays(iv), iv);
        if (candles.length < 140) continue; // indicators need 120 candles of history
        const ser = new SnapshotSeries(u.feed, candles);
        ser.attachTrendFlags(hourly.get(u.feed) ?? [], btcH);
        ser.attachSentiment(fg, breadth);
        ser.attachRegime(btcDaily);
        m.set(name, ser);
      } catch {
        /* skip */
      }
    }
    if (m.size) byInterval.set(iv, m);
  }

  const end = Date.now();
  const start = end - days * 86_400_000;
  const tuneTo = start + ((end - start) * 2) / 3;
  const startCash = cfg.paperStartUsd;

  // Buy and hold, for context
  const change = (h: Candle[], from: number, to: number) => {
    const a = h.find((x) => x.openTime >= from), b = [...h].reverse().find((x) => x.openTime <= to);
    return a && b ? ((b.close - a.open) / a.open) * 100 : NaN;
  };
  const avg = (xs: number[]) => {
    const v = xs.filter(Number.isFinite);
    return v.length ? v.reduce((p, q) => p + q, 0) / v.length : NaN;
  };
  const hold = {
    tuneAvgPct: avg([...universe.values()].map((u) => change(hourly.get(u.feed) ?? [], start, tuneTo))),
    checkAvgPct: avg([...universe.values()].map((u) => change(hourly.get(u.feed) ?? [], tuneTo, end))),
    btcTunePct: change(btcH, start, tuneTo),
    btcCheckPct: change(btcH, tuneTo, end),
  };

  const styles: EntryStyle[] = ["trend", "pullback", "both"];
  const posOptionB = cfg.maxPositions > 1 ? cfg.maxPositions : 3; // 1 coin vs the live setting (or 3 if the bot is set to 1)
  await progress?.(`Replaying ${intervals.length * styles.length * 16} combinations…`);
  const cfgFor = (iv: string, entryStyle: EntryStyle, regimeFilter: boolean, sentimentFilter: boolean, exitMode: "fixed" | "atr"): Config => ({
    ...cfg,
    candleInterval: iv,
    entryStyle,
    regimeFilter,
    sentimentFilter,
    exitMode,
    marketFilter: false,
    exitConfirmBars: 2,
    dipBuys: false,
  });
  const costFn = (coin: string) => costs[coin] ?? defaultCosts;
  const combos: Combo[] = [];
  for (const iv of intervals) {
    const series = byInterval.get(iv);
    if (!series) continue;
    for (const entryStyle of styles)
      for (const regimeFilter of [false, true])
        for (const sentimentFilter of [false, true])
          for (const exitMode of ["fixed", "atr"] as const)
            for (const maxPositions of [1, posOptionB]) {
              const c = cfgFor(iv, entryStyle, regimeFilter, sentimentFilter, exitMode);
              const tune = lite(await simulate("", series, c, costFn, startCash, tuneTo, { fromTime: start, toTime: tuneTo, maxPositions }));
              const check = lite(await simulate("", series, c, costFn, startCash, tuneTo, { fromTime: tuneTo, toTime: end, maxPositions }));
              const totalTrades = tune.trades + check.trades;
              combos.push({
                name: `${iv} · ${entryStyle === "both" ? "trend+pullback" : entryStyle} · ${regimeFilter ? "bear switch" : "no bear switch"} · ${sentimentFilter ? "sentiment" : "no sentiment"} · ${exitMode === "atr" ? "volatility exits" : "fixed exits"} · ${maxPositions === 1 ? "1 position" : `${maxPositions} positions`}`,
                interval: iv,
                entryStyle,
                regimeFilter,
                sentimentFilter,
                exitMode,
                maxPositions,
                tune,
                check,
                totalPnl: tune.pnlUsd + check.pnlUsd,
                totalTrades,
                totalWinRate: totalTrades ? (tune.winRate * tune.trades + check.winRate * check.trades) / totalTrades : 0,
              });
            }
  }

  // Families: candle size + entry style + exit style, across the filter/position variations
  const famKey = (x: Combo) => `${x.interval} · ${x.entryStyle === "both" ? "trend+pullback" : x.entryStyle} · ${x.exitMode === "atr" ? "volatility exits" : "fixed exits"}`;
  const famMap = new Map<string, Combo[]>();
  for (const x of combos) famMap.set(famKey(x), [...(famMap.get(famKey(x)) ?? []), x]);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((p, q) => p + q, 0) / xs.length : 0);
  const families: Family[] = [...famMap.entries()]
    .map(([name, xs]) => ({
      name,
      profitable: xs.filter((x) => x.totalPnl > 0).length,
      total: xs.length,
      avgPnl: mean(xs.map((x) => x.totalPnl)),
      avgTrades: mean(xs.map((x) => x.totalTrades)),
      tuneProfitable: xs.filter((x) => x.tune.pnlUsd > 0).length,
      avgTunePnl: mean(xs.map((x) => x.tune.pnlUsd)),
      checkProfitable: xs.filter((x) => x.check.pnlUsd > 0).length,
      avgCheckPnl: mean(xs.map((x) => x.check.pnlUsd)),
    }))
    .sort((a, b) => b.avgPnl - a.avgPnl);

  // Choose by family, using the tuning period only: the family where most variations made money wins
  // (ties go to the higher average), then its best variation with enough trades. One lucky setting can't win on its own.
  const minTune = 15;
  const eligible = combos.filter((x) => x.tune.trades >= minTune);
  const bestSingle = eligible.length ? eligible.reduce((a, b) => (b.tune.pnlUsd > a.tune.pnlUsd ? b : a)) : null;
  // Every family that traded is ranked, even one with few trades: a strong family is never skipped for a weaker one
  // just because it trades rarely. Low trade counts are caught by the "enough trades" check instead.
  const famRank = families
    .filter((f) => combos.some((x) => famKey(x) === f.name && x.tune.trades > 0))
    .sort((a, b) => b.tuneProfitable / b.total - a.tuneProfitable / a.total || b.avgTunePnl - a.avgTunePnl);
  const pickFamily = famRank[0] ?? null;
  const members = pickFamily ? combos.filter((x) => famKey(x) === pickFamily.name && x.tune.trades > 0) : [];
  const pool = members.some((x) => x.tune.trades >= minTune) ? members.filter((x) => x.tune.trades >= minTune) : members;
  const pick = pool.length ? pool.reduce((a, b) => (b.tune.pnlUsd > a.tune.pnlUsd ? b : a)) : null;

  // The bot's own coins only (matters for wide runs, where research coins can flatter the numbers)
  const tradableSet = new Set([...universe.entries()].filter(([, u]) => u.tradable).map(([k]) => k));
  const ownSeries = (iv: string) => new Map([...byInterval.get(iv)!.entries()].filter(([k]) => tradableSet.has(k)));
  let pickByCoin: Record<string, { trades: number; pnlUsd: number }> = {};
  let pickTradable: { tune: Lite; check: Lite } | null = null;
  const sizes: SizeRun[] = [];
  if (pick) {
    const c = cfgFor(pick.interval, pick.entryStyle, pick.regimeFilter, pick.sentimentFilter, pick.exitMode);
    const all = byInterval.get(pick.interval)!;
    pickByCoin = (await simulate("", all, c, costFn, startCash, tuneTo, { fromTime: start, toTime: end, maxPositions: pick.maxPositions })).byCoin;
    const own = ownSeries(pick.interval);
    if (opts.wide && own.size) {
      pickTradable = {
        tune: lite(await simulate("", own, c, costFn, startCash, tuneTo, { fromTime: start, toTime: tuneTo, maxPositions: pick.maxPositions })),
        check: lite(await simulate("", own, c, costFn, startCash, tuneTo, { fromTime: tuneTo, toTime: end, maxPositions: pick.maxPositions })),
      };
    }
    // Coins at once: the pick over the whole period holding 1, 2 or 3 coins, each an equal share of the account
    await progress?.("Testing 1, 2 and 3 coins at once…");
    const sizeSeries = own.size ? own : all;
    for (const n of [1, 2, 3]) {
      const r = await simulate("", sizeSeries, c, costFn, startCash, tuneTo, { fromTime: start, toTime: end, maxPositions: n });
      sizes.push({
        label: `${n} coin${n > 1 ? "s" : ""} at a time (~${Math.round((100 - cfg.cashReservePct) / n)}% each)${n === cfg.maxPositions ? " ← live setting" : ""}`,
        pct: Math.round(100 / n),
        pnlUsd: r.pnlUsd,
        returnPct: r.returnPct,
        maxDrawdownPct: r.maxDrawdownPct,
        trades: r.trades,
        worstLosingStreak: r.worstLosingStreak,
      });
    }
  }
  // Exit study: the pick, holding as many coins as the live bot (MAX_POSITIONS), on the bot's own coins, with different exits and re-entry
  let exits: ExitStudy | null = null;
  if (pick) {
    await progress?.("Testing exits and re-entry…");
    const base = cfgFor(pick.interval, pick.entryStyle, pick.regimeFilter, pick.sentimentFilter, pick.exitMode);
    const ser = ownSeries(pick.interval).size ? ownSeries(pick.interval) : byInterval.get(pick.interval)!;
    const run = async (c: Config, reentry: boolean, from: number, to: number) =>
      simulate("", ser, c, costFn, startCash, tuneTo, { fromTime: from, toTime: to, maxPositions: cfg.maxPositions, reentry });
    const variant = async (targetMult: number | null, trailMult: number, startMult: number, reentry: boolean): Promise<ExitVariant> => {
      const c: Config =
        targetMult === null
          ? base
          : { ...base, exitMode: "atr", atrTargetMult: targetMult, atrTrailMult: trailMult, atrTrailStartMult: startMult, uncappedExits: true };
      const tune = lite(await run(c, reentry, start, tuneTo));
      const check = lite(await run(c, reentry, tuneTo, end));
      const tName = targetMult === null ? "current exits" : targetMult === 0 ? "no target" : `target ${targetMult}×`;
      return {
        name: `${tName}${targetMult === null ? "" : ` · trail ${trailMult}× from ${startMult}×`}${reentry ? " · re-entry" : ""}`,
        targetMult,
        trailMult,
        startMult,
        uncapped: targetMult !== null,
        reentry,
        tune,
        check,
        totalPnl: tune.pnlUsd + check.pnlUsd,
        trades: tune.trades + check.trades,
      };
    };
    const variants: ExitVariant[] = [await variant(null, cfg.atrTrailMult, cfg.atrTrailStartMult, false), await variant(null, cfg.atrTrailMult, cfg.atrTrailStartMult, true)];
    for (const t of [4, 6, 8, 0]) for (const tr of [2, 3]) for (const st of [2, 3]) for (const re of [false, true]) variants.push(await variant(t, tr, st, re));
    const baseline = variants[0];
    const okTrades = variants.filter((v) => v.tune.trades >= 8);
    const bestV = okTrades.length ? okTrades.reduce((a, b) => (b.tune.pnlUsd > a.tune.pnlUsd ? b : a)) : null;
    // Current exits over the whole period: how the winners exited, and what the coins did after each sale
    const full = await run(base, false, start, end);
    const reasons = new Map<string, number[]>();
    for (const t of full.list.filter((x) => x.pnlUsd > 0)) reasons.set(t.reason, [...(reasons.get(t.reason) ?? []), t.pnlPct]);
    const winnersByExit = [...reasons.entries()].map(([reason, xs]) => ({ reason, count: xs.length, avgPct: mean(xs) })).sort((a, b) => b.count - a.count);
    const after = (label: string, ts: BtTrade[]) => {
      const a10 = ts.map((t) => t.after10Pct).filter((x): x is number => x !== undefined);
      const a20 = ts.map((t) => t.after20Pct).filter((x): x is number => x !== undefined);
      return { label, count: ts.length, after10: mean(a10), after20: mean(a20) };
    };
    const sold = full.list.filter((t) => t.reason !== "end of test");
    const afterSale = [
      after("all sales", sold),
      ...[...new Set(sold.map((t) => t.reason))].map((r) => after(r, sold.filter((t) => t.reason === r))),
    ].filter((x) => x.count > 0);
    const graded = variants.slice(2);
    const targetEffect = [
      { label: `current settings (${cfg.atrTargetMult > 0 ? cfg.atrTargetMult + "×" : "no target"}, trail ${cfg.atrTrailMult}×${cfg.uncappedExits ? "" : ", capped"})`, avgTune: mean(variants.slice(0, 2).map((v) => v.tune.pnlUsd)), avgCheck: mean(variants.slice(0, 2).map((v) => v.check.pnlUsd)) },
      ...[4, 6, 8, 0].map((t) => {
        const xs = graded.filter((v) => v.targetMult === t);
        return { label: t === 0 ? "no target" : `target ${t}×`, avgTune: mean(xs.map((v) => v.tune.pnlUsd)), avgCheck: mean(xs.map((v) => v.check.pnlUsd)) };
      }),
    ];
    const withR = variants.filter((v) => v.reentry), without = variants.filter((v) => !v.reentry);
    const reentryTrades = (await run(base, true, start, end)).bySetup.reentry?.trades ?? 0;
    const passes =
      !!bestV && bestV !== baseline && bestV.tune.pnlUsd > baseline.tune.pnlUsd && bestV.check.pnlUsd > baseline.check.pnlUsd && bestV.check.pnlUsd > 0;
    exits = {
      variants,
      baseline,
      best: bestV,
      winnersByExit,
      afterSale,
      targetEffect,
      reentryEffect: { avgWith: mean(withR.map((v) => v.totalPnl)), avgWithout: mean(without.map((v) => v.totalPnl)), reentryTrades },
      passes,
      suggested:
        passes && bestV && bestV.targetMult !== null
          ? {
              ATR_TARGET_MULT: String(bestV.targetMult),
              ATR_TRAIL_MULT: String(bestV.trailMult),
              ATR_TRAIL_START_MULT: String(bestV.startMult),
              UNCAPPED_EXITS: "true",
              ...(bestV.reentry ? { REENTRY: "lab only for now: ask Claude to add re-entry to the live bot" } : {}),
            }
          : passes && bestV?.reentry
            ? { REENTRY: "lab only for now: ask Claude to add re-entry to the live bot" }
            : null,
    };
  }
  // Dip-buy study (daily candles, the bot's own coins): buy after a big drop once an up-day appears, aiming for the bounce.
  // Dips ignore the bear-market switch on purpose. Tested alone, then added on top of the live setup.
  let dips: DipStudy | null = null;
  const daySeries = byInterval.get("1d");
  if (daySeries) {
    await progress?.("Testing dip buys…");
    const dser = opts.wide && ownSeries("1d").size ? ownSeries("1d") : daySeries;
    const exitSets = {
      main: { dipAtrTargetMult: 0, dipAtrTrailMult: 0, dipAtrTrailStartMult: 0 },
      bounce: { dipAtrTargetMult: 3, dipAtrTrailMult: 1.5, dipAtrTrailStartMult: 1.5 },
      quick: { dipAtrTargetMult: 2, dipAtrTrailMult: 1, dipAtrTrailStartMult: 1 },
    } as const;
    const exitLabel = { main: "main exits", bounce: "bounce exits (target 3×, trail 1.5×)", quick: "quick exits (target 2×, trail 1×)" };
    const dipCfg = (rsiMax: number, dropPct: number, ex: keyof typeof exitSets, base: Partial<Config> = { entryStyle: "dip" }): Config => ({
      ...cfg,
      candleInterval: "1d",
      exitMode: "atr",
      exitConfirmBars: 2,
      marketFilter: false,
      sentimentFilter: false,
      ...base,
      dipBuys: true,
      dipRsiMax: rsiMax,
      dipMinDropPct: dropPct,
      ...exitSets[ex],
    });
    const runD = async (c: Config) => ({
      tune: lite(await simulate("", dser, c, costFn, startCash, tuneTo, { fromTime: start, toTime: tuneTo, maxPositions: cfg.maxPositions })),
      check: lite(await simulate("", dser, c, costFn, startCash, tuneTo, { fromTime: tuneTo, toTime: end, maxPositions: cfg.maxPositions })),
    });
    const variants: DipVariant[] = [];
    for (const rsiMax of [25, 30, 35])
      for (const dropPct of [10, 20])
        for (const ex of ["main", "bounce", "quick"] as const) {
          const r = await runD(dipCfg(rsiMax, dropPct, ex));
          variants.push({
            name: `RSI ≤ ${rsiMax} after a ${dropPct}%+ drop · ${exitLabel[ex]}`,
            rsiMax,
            dropPct,
            exits: ex,
            ...r,
            totalPnl: r.tune.pnlUsd + r.check.pnlUsd,
            trades: r.tune.trades + r.check.trades,
          });
        }
    const ok = variants.filter((v) => v.tune.trades >= 5);
    const bestD = ok.length ? ok.reduce((a, b) => (b.tune.pnlUsd > a.tune.pnlUsd ? b : a)) : null;
    const avgBy = <K extends keyof DipVariant>(k: K, vals: DipVariant[K][], label: (v: DipVariant[K]) => string) =>
      vals.map((val) => {
        const xs = variants.filter((v) => v[k] === val);
        return { label: label(val), avgTune: mean(xs.map((v) => v.tune.pnlUsd)), avgCheck: mean(xs.map((v) => v.check.pnlUsd)) };
      });
    // The live setup as it is (no dips), and with the best dip rule added on top
    const liveBase: Partial<Config> = { entryStyle: cfg.entryStyle, regimeFilter: cfg.regimeFilter, sentimentFilter: cfg.sentimentFilter };
    const current = await runD({ ...dipCfg(30, 10, "main", liveBase), dipBuys: false });
    const combined = bestD ? await runD(dipCfg(bestD.rsiMax, bestD.dropPct, bestD.exits, liveBase)) : null;
    const passes =
      !!bestD && !!combined &&
      bestD.tune.pnlUsd > 0 && bestD.check.pnlUsd > 0 && bestD.check.trades >= 5 &&
      combined.tune.pnlUsd > current.tune.pnlUsd && combined.check.pnlUsd > current.check.pnlUsd;
    dips = {
      variants,
      best: bestD,
      byExit: avgBy("exits", ["main", "bounce", "quick"], (v) => exitLabel[v as keyof typeof exitLabel]),
      byRsi: avgBy("rsiMax", [25, 30, 35], (v) => `RSI ≤ ${v}`),
      current,
      combined,
      passes,
      suggested:
        passes && bestD
          ? {
              DIP_BUYS: "true",
              DIP_RSI_MAX: String(bestD.rsiMax),
              DIP_MIN_DROP_PCT: String(bestD.dropPct),
              ...(bestD.exits !== "main"
                ? { DIP_ATR_TARGET_MULT: String(exitSets[bestD.exits].dipAtrTargetMult), DIP_ATR_TRAIL_MULT: String(exitSets[bestD.exits].dipAtrTrailMult), DIP_ATR_TRAIL_START_MULT: String(exitSets[bestD.exits].dipAtrTrailStartMult) }
                : {}),
            }
          : null,
    };
  }
  const differsByOne = (x: Combo) =>
    pick &&
    x !== pick &&
    [x.interval === pick.interval, x.entryStyle === pick.entryStyle, x.regimeFilter === pick.regimeFilter, x.sentimentFilter === pick.sentimentFilter, x.exitMode === pick.exitMode, x.maxPositions === pick.maxPositions].filter(Boolean).length === 5;
  const neighbours = combos.filter(differsByOne);
  const goodN = neighbours.filter((x) => x.tune.pnlUsd > 0).length;
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const checks: BacktestReport["checks"] = pick
    ? [
        { label: "Enough trades (30+ in total)", pass: pick.totalTrades >= 30, detail: `${pick.totalTrades} trades${pick.tune.trades < minTune ? ` (only ${pick.tune.trades} in the tuning period)` : ""}` },
        { label: "Profitable in the tuning period", pass: pick.tune.pnlUsd > 0, detail: `${money(pick.tune.pnlUsd)} over ${pick.tune.trades} trades` },
        { label: "Profitable on the unseen last third", pass: pick.check.pnlUsd > 0 && pick.check.trades >= 8, detail: `${money(pick.check.pnlUsd)} over ${pick.check.trades} trades` },
        { label: "Nearby combinations mostly profitable", pass: neighbours.length > 0 && goodN >= Math.ceil(neighbours.length / 2), detail: `${goodN} of ${neighbours.length}` },
        {
          label: "Its family holds up on the unseen third",
          pass: !!pickFamily && pickFamily.checkProfitable >= Math.ceil(pickFamily.total / 2) && pickFamily.avgCheckPnl > 0,
          detail: pickFamily ? `${pickFamily.checkProfitable} of ${pickFamily.total} variations profitable, average ${money(pickFamily.avgCheckPnl)}` : "no family",
        },
        ...(pickTradable
          ? [
              {
                label: "Works on the coins the bot can trade",
                pass: pickTradable.tune.pnlUsd + pickTradable.check.pnlUsd > 0 && pickTradable.check.pnlUsd > 0,
                detail: `${money(pickTradable.tune.pnlUsd)} then ${money(pickTradable.check.pnlUsd)} unseen, ${pickTradable.tune.trades + pickTradable.check.trades} trades`,
              },
            ]
          : []),
        {
          label: "For context: unseen third vs buy-and-hold",
          pass: pick.check.returnPct > r1(hold.checkAvgPct),
          detail: `${pick.check.returnPct >= 0 ? "+" : ""}${pick.check.returnPct.toFixed(1)}% vs holding ${Number.isFinite(hold.checkAvgPct) ? (hold.checkAvgPct >= 0 ? "+" : "") + hold.checkAvgPct.toFixed(1) + "%" : "?"}`,
          info: true,
        },
      ]
    : [{ label: "A combination with enough trades", pass: false, detail: `none had ${minTune}+ trades in the tuning period` }];
  const passed = checks.filter((c) => !c.info).every((c) => c.pass);
  return {
    ranAt: new Date().toISOString(),
    days,
    wide: Boolean(opts.wide),
    coins: [...universe.keys()],
    tradableCoins: [...universe.entries()].filter(([, u]) => u.tradable).map(([k]) => k),
    costs,
    startCash,
    tuneDays: Math.round((days * 2) / 3),
    checkDays: days - Math.round((days * 2) / 3),
    hold,
    combos,
    pick,
    pickFamily,
    bestSingle,
    pickTradable,
    sizes,
    maxPositions: cfg.maxPositions,
    exits,
    dips,
    families,
    pickByCoin,
    checks,
    passed,
    suggestedVariables:
      pick && passed
        ? {
            CANDLE_INTERVAL: pick.interval,
            ENTRY_STYLE: pick.entryStyle,
            REGIME_FILTER: String(pick.regimeFilter),
            SENTIMENT_FILTER: String(pick.sentimentFilter),
            EXIT_MODE: pick.exitMode,
            EXIT_CONFIRM_BARS: "2",
            DIP_BUYS: "false",
            MAX_POSITIONS: String(pick.maxPositions),
          }
        : null,
    fearGreedAvailable: fg.length > 0,
  };
}

export function formatReport(r: BacktestReport): string {
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const pc = (n: number) => (Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${n.toFixed(1)}%` : "?");
  const line = (x: Combo) => `${x.totalPnl > 0 ? "🟢" : "🔴"} ${x.name}: ${money(x.totalPnl)} (${x.totalTrades} trades, win ${(x.totalWinRate * 100).toFixed(0)}%)`;
  const top = r.combos.filter((x) => x.totalTrades > 0).sort((a, b) => b.totalPnl - a.totalPnl);
  const idle = r.combos.length - top.length;
  const measured = Object.entries(r.costs).filter(([, c]) => c.measured);
  const lines = [
    `📊 Strategy lab v4: ${r.days} days, $${Math.round(r.startCash)} start, ${r.coins.length} coins${r.wide ? ` (wide: ${r.tradableCoins.length} tradable + top Binance coins for research)` : ""}, code rules only`,
    `Chosen on the first ${r.tuneDays} days, checked on the last ${r.checkDays} (unseen). ${measured.length ? `Real costs measured for ${measured.length} coins` : "Default costs"}${r.fearGreedAvailable ? "" : " · Fear & Greed unavailable (sentiment tests can't buy)"}.`,
    `Buy and hold for comparison: coins avg ${pc(r.hold.tuneAvgPct)} then ${pc(r.hold.checkAvgPct)} · BTC ${pc(r.hold.btcTunePct)} then ${pc(r.hold.btcCheckPct)}`,
    "",
  ];
  if (r.pick) {
    const p = r.pick;
    const coins = Object.entries(r.pickByCoin).sort((a, b) => b[1].pnlUsd - a[1].pnlUsd);
    lines.push(
      `Pick (strongest family on the tuning period): ${p.name}`,
      r.pickFamily ? `• Family ${r.pickFamily.name}: ${r.pickFamily.tuneProfitable}/${r.pickFamily.total} variations profitable when tuning, ${r.pickFamily.checkProfitable}/${r.pickFamily.total} on the unseen third` : "",
      `• Tuning: ${money(p.tune.pnlUsd)}, ${p.tune.trades} trades, win ${(p.tune.winRate * 100).toFixed(0)}%, avg win +${p.tune.avgWinPct.toFixed(2)}% / loss ${p.tune.avgLossPct.toFixed(2)}%`,
      `• Unseen last third: ${money(p.check.pnlUsd)}, ${p.check.trades} trades, win ${(p.check.winRate * 100).toFixed(0)}%`,
      coins.length ? `• Best coins: ${coins.slice(0, 4).map(([k, v]) => `${k}${r.tradableCoins.includes(k) ? "" : "*"} ${money(v.pnlUsd)}`).join(", ")}` : "",
      coins.length > 4 ? `• Worst coins: ${coins.slice(-3).map(([k, v]) => `${k}${r.tradableCoins.includes(k) ? "" : "*"} ${money(v.pnlUsd)}`).join(", ")}` : "",
      r.wide ? "  (* = research only, not tradable by the bot on its chain)" : "",
      r.pickTradable ? `• Bot's own coins only: ${money(r.pickTradable.tune.pnlUsd)} tuning, ${money(r.pickTradable.check.pnlUsd)} unseen (${r.pickTradable.tune.trades + r.pickTradable.check.trades} trades)` : "",
      r.bestSingle && r.bestSingle !== p ? `• (Best single combination was ${r.bestSingle.name}: ${money(r.bestSingle.tune.pnlUsd)} tuning, ${money(r.bestSingle.check.pnlUsd)} unseen)` : "",
      "",
    );
    if (r.sizes.length)
      lines.push(
        `Coins at once (pick over all ${r.days} days${r.wide ? ", bot's coins only" : ""}: P&L · worst drop from a peak · trades):`,
        ...r.sizes.map((z) => `• ${z.label}: ${money(z.pnlUsd)} (${pc(z.returnPct)}) · −${z.maxDrawdownPct.toFixed(1)}% · ${z.trades}`),
        "",
      );
  }
  lines.push("Readiness:", ...r.checks.map((c) => `${c.info ? (c.pass ? "➕" : "➖") : c.pass ? "✅" : "❌"} ${c.label}: ${c.detail}`));
  lines.push(
    r.passed && r.suggestedVariables
      ? `→ Passes. To use it, set in Railway: ${Object.entries(r.suggestedVariables).map(([k, v]) => `${k}=${v}`).join(", ")}. Then paper trade to confirm.`
      : "→ Nothing passes yet. Don't trade real money on this strategy.",
    "",
    "Strategy families (variations profitable · average P&L · trades):",
    ...r.families.slice(0, 5).map((f) => `${f.profitable === f.total ? "🟢" : f.profitable > f.total / 2 ? "🟡" : "🔴"} ${f.name}: ${f.profitable}/${f.total} · ${money(f.avgPnl)} · ~${Math.round(f.avgTrades)}`),
    "",
    "Top 6 over the whole period:",
    ...top.slice(0, 6).map(line),
    top.length ? `Worst: ${line(top[top.length - 1])}` : "",
    idle ? `(${idle} combinations made no trades)` : "",
  );
  return lines.filter((l) => l !== "").join("\n").replace(/\nReadiness:/, "\n\nReadiness:").replace(/\nTop 6/, "\n\nTop 6");
}

export function formatDipStudy(r: BacktestReport): string {
  const d = r.dips;
  if (!d) return "";
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const two = (x: { tune: Lite; check: Lite }) => `${money(x.tune.pnlUsd)} tuning, ${money(x.check.pnlUsd)} unseen, ${x.tune.trades + x.check.trades} trades`;
  const top = [...d.variants].sort((a, b) => b.tune.pnlUsd - a.tune.pnlUsd).slice(0, 5);
  const winRate = (v: DipVariant) => {
    const w = v.tune.winRate * v.tune.trades + v.check.winRate * v.check.trades;
    return v.trades ? Math.round((w / v.trades) * 100) : 0;
  };
  return [
    `📉 Dip-buy study: buying oversold bounces (daily candles, ${r.maxPositions ?? 1} coin${(r.maxPositions ?? 1) > 1 ? "s" : ""} at a time${r.wide ? ", bot's coins only" : ""}, ${d.variants.length} variations, ignores the bear-market switch)`,
    "",
    "Dip buys alone, best 5 on the tuning period:",
    ...top.map((v) => `${v.check.pnlUsd > 0 && v.tune.pnlUsd > 0 ? "🟢" : "🔴"} ${v.name}: ${money(v.tune.pnlUsd)} tuning, ${money(v.check.pnlUsd)} unseen, ${v.trades} trades, ${winRate(v)}% won`),
    "",
    "Exits (average, tuning · unseen):",
    ...d.byExit.map((x) => `• ${x.label}: ${money(x.avgTune)} · ${money(x.avgCheck)}`),
    "How oversold (average, tuning · unseen):",
    ...d.byRsi.map((x) => `• ${x.label}: ${money(x.avgTune)} · ${money(x.avgCheck)}`),
    "",
    `Your live setup now: ${two(d.current)}`,
    d.combined && d.best ? `Live setup + best dip rule: ${two(d.combined)}` : "No dip rule had enough trades to add.",
    "",
    d.passes && d.suggested
      ? `→ Dip buys made money in both periods and improve the live setup. To use them, set: ${Object.entries(d.suggested).map(([k, v]) => `${k}=${v}`).join(", ")}`
      : "→ Dip buys don't pass: they didn't make money in both periods, or didn't improve the live setup. Keep them off.",
  ].join("\n");
}

export function formatExitStudy(r: BacktestReport): string {
  const e = r.exits;
  if (!e) return "";
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;
  const pc = (n: number) => (Number.isFinite(n) ? `${n >= 0 ? "+" : ""}${n.toFixed(1)}%` : "?");
  const v = (x: ExitVariant) => `${x.name}: ${money(x.tune.pnlUsd)} tuning, ${money(x.check.pnlUsd)} unseen, ${x.trades} trades, avg win +${((x.tune.avgWinPct * x.tune.trades + x.check.avgWinPct * x.check.trades) / Math.max(1, x.trades)).toFixed(1)}%`;
  const top = [...e.variants].sort((a, b) => b.tune.pnlUsd - a.tune.pnlUsd).slice(0, 5);
  const lines = [
    `🚪 Exit study: is the bot selling too early? (pick, ${r.maxPositions ?? 1} coin${(r.maxPositions ?? 1) > 1 ? "s" : ""} at a time${r.wide ? ", bot's coins only" : ""}, ${e.variants.length} exit variations)`,
    "",
    "How winners exited with the current settings:",
    ...e.winnersByExit.map((w) => `• ${w.reason}: ${w.count} (avg ${pc(w.avgPct)})`),
    "",
    "What the coin did after each sale (10 / 20 candles later; positive = sold too early):",
    ...e.afterSale.map((a) => `• ${a.label} (${a.count}): ${pc(a.after10)} / ${pc(a.after20)}`),
    "",
    "Profit target (average over the trailing/re-entry variations, tuning · unseen):",
    ...e.targetEffect.map((t) => `• ${t.label}: ${money(t.avgTune)} · ${money(t.avgCheck)}`),
    "",
    `Re-entry: average ${money(e.reentryEffect.avgWith)} with vs ${money(e.reentryEffect.avgWithout)} without (${e.reentryEffect.reentryTrades} re-entries over the year with current exits)`,
    "",
    `Baseline: ${v(e.baseline)}`,
    "Best 5 on the tuning period:",
    ...top.map((x) => `${x.check.pnlUsd > 0 ? "🟢" : "🔴"} ${v(x)}`),
    "",
    e.passes && e.best
      ? `→ ${e.best.name} beats the current exits in both periods.${e.suggested ? ` To use it, set: ${Object.entries(e.suggested).map(([k, val]) => `${k}=${val}`).join(", ")}` : ""}`
      : "→ No exit change beats the current settings in both periods. Keep the current exits.",
  ];
  return lines.join("\n");
}

const r1 = (n: number) => (Number.isFinite(n) ? n : Infinity);
