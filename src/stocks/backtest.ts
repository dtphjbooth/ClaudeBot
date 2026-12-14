// STRATEGIST'S BACKTEST (Roan): "backtest the same rules on at least 3 years of price history, including fees and
// slippage. Report: number of trades, win rate, average win vs average loss, max drawdown, and results for the most
// recent year on its own. Reject the plan if it has fewer than 30 trades, fails on the most recent year, or only works
// with one exact setting."
//
// The rules a plan is made of (Roan's flow: the plan is approved first, then the Trader acts when the Desk Signal prints BUY):
//   entry   the breakout level (the 20-day high). Bought on the day the Desk Signal prints BUY, at that level, never
//           more than 0.5% past it (if the stock opens further above, the trade is skipped: no chasing)
//   stop    entry - (stop multiple x ATR14 of the day before)
//   target  entry + (target multiple x the stop distance), i.e. a reward:risk ratio
//   time    sold at the close after max-hold days (swing trades, 2 to 10 day holds)
//   size    1% of the account at risk (shares = 1% / stop distance), never more cash than the account has (no leverage)
// The desk's limits apply as in live trading: at most 5 positions, no new entries after a 2% daily loss.
// One honest simplification: the daily bar's final volume and RSI decide the signal; live, the Trader checks them
// during the day (volume scaled by how much of the session has passed).
import type { Bar } from "./alpaca.js";
import { buildSeries, type Series } from "./indicators.js";

export interface PlanRules {
  stopAtr: number; // e.g. 2
  targetR: number; // e.g. 2 (target = 2x the stop distance)
  maxHoldDays: number; // 10
}

export interface BtCosts {
  feePct: number; // each way (Trading 212 FX 0.15%)
  slippagePct: number; // on stop and time-stop exits
}

export interface BtTrade {
  symbol: string;
  signalDay: string;
  entryDay: string;
  entry: number;
  exitDay: string;
  exit: number;
  reason: "stop" | "target" | "time" | "end of test";
  shares: number;
  pnlUsd: number;
  pnlPct: number;
  r: number; // result in units of the risk taken
}

export interface BtResult {
  trades: number;
  wins: number;
  winRate: number;
  avgWinPct: number;
  avgLossPct: number;
  pnlUsd: number;
  returnPct: number;
  maxDrawdownPct: number;
  longestLosingStreak: number;
  killSwitchStreaks: number; // times 3+ losses came in a row (the live kill switch would have fired)
  latestYear: { trades: number; pnlUsd: number; winRate: number };
  byYear: Record<string, { trades: number; pnlUsd: number }>;
  list: BtTrade[];
}

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

// One portfolio over many tickers, day by day
export function simulate(
  data: Record<string, Bar[]>,
  rules: PlanRules,
  costs: BtCosts,
  opts: { startUsd: number; riskPct: number; maxPositions: number; dailyLossPct: number; from: number; to: number; latestYearFrom?: number; maxChasePct?: number },
): BtResult {
  const series: Record<string, Series> = {};
  const idx: Record<string, Map<number, number>> = {};
  for (const [sym, bars] of Object.entries(data)) {
    if (bars.length < 230) continue;
    series[sym] = buildSeries(bars);
    idx[sym] = new Map(bars.map((b, i) => [b.t, i]));
  }
  const days = [...new Set(Object.values(series).flatMap((s) => s.bars.map((b) => b.t)))].filter((t) => t >= opts.from && t <= opts.to).sort((a, b) => a - b);
  type Open = { symbol: string; shares: number; entry: number; stop: number; target: number; entryIdx: number; signalDay: string; entryDay: string; risk: number };
  let cash = opts.startUsd, peak = cash, maxDd = 0;
  const open: Open[] = [];
  const trades: BtTrade[] = [];
  const fee = costs.feePct / 100, slip = costs.slippagePct / 100, chase = (opts.maxChasePct ?? 0.5) / 100;

  const close = (p: Open, px: number, t: number, reason: BtTrade["reason"]) => {
    const proceeds = p.shares * px * (1 - fee);
    cash += proceeds;
    const cost = p.shares * p.entry * (1 + fee);
    const pnl = proceeds - cost;
    trades.push({ symbol: p.symbol, signalDay: p.signalDay, entryDay: p.entryDay, entry: p.entry, exitDay: day(t), exit: px, reason, shares: p.shares, pnlUsd: pnl, pnlPct: (pnl / cost) * 100, r: pnl / p.risk });
    open.splice(open.indexOf(p), 1);
    return pnl;
  };
  const markAt = (t: number, field: "o" | "c") =>
    cash + open.reduce((a, p) => {
      const i = idx[p.symbol].get(t);
      return a + p.shares * (i === undefined ? p.entry : series[p.symbol].bars[i][field]);
    }, 0);

  for (const t of days) {
    let dayPnl = 0;
    const equityStart = markAt(t, "o");
    // 1. Stops, targets and time stops on positions bought on earlier days (stop first if both are touched)
    for (const p of [...open]) {
      const i = idx[p.symbol].get(t);
      if (i === undefined) continue;
      const b = series[p.symbol].bars[i];
      if (b.o <= p.stop) dayPnl += close(p, b.o * (1 - slip), t, "stop"); // gapped through the stop
      else if (b.l <= p.stop) dayPnl += close(p, p.stop * (1 - slip), t, "stop");
      else if (b.o >= p.target) dayPnl += close(p, b.o, t, "target");
      else if (b.h >= p.target) dayPnl += close(p, p.target, t, "target");
      else if (i - p.entryIdx >= rules.maxHoldDays) dayPnl += close(p, b.c * (1 - slip), t, "time"); // time stop at the close
    }
    // 2. Today's Desk Signal BUYs (no new entries after a 2% daily loss, at most 5 positions)
    const blocked = -dayPnl >= (equityStart * opts.dailyLossPct) / 100;
    const signals: { sym: string; i: number; score: number }[] = [];
    if (!blocked)
      for (const [sym, s] of Object.entries(series)) {
        const i = idx[sym].get(t);
        if (i === undefined || i < 1 || !s.buy[i] || open.some((p) => p.symbol === sym)) continue;
        signals.push({ sym, i, score: s.bars[i].v / s.vol20[i] });
      }
    signals.sort((a, b) => b.score - a.score);
    for (const sg of signals) {
      if (open.length >= opts.maxPositions) break;
      const s = series[sg.sym], b = s.bars[sg.i];
      const level = s.high20[sg.i];
      if (b.o > level * (1 + chase)) continue; // opened too far above the planned entry: don't chase
      const entry = Math.max(b.o, level) * (1 + slip);
      const stopDist = rules.stopAtr * s.atr14[sg.i - 1];
      if (!(stopDist > 0) || entry < 5) continue;
      const riskUsd = (equityStart * opts.riskPct) / 100;
      const shares = Math.floor(Math.min(riskUsd / stopDist, cash / (entry * (1 + fee))));
      if (shares < 1) continue;
      cash -= shares * entry * (1 + fee);
      const p: Open = { symbol: sg.sym, shares, entry, stop: level - stopDist, target: level + rules.targetR * stopDist, entryIdx: sg.i, signalDay: day(t), entryDay: day(t), risk: shares * stopDist };
      open.push(p);
      if (b.c <= p.stop) close(p, b.c * (1 - slip), t, "stop"); // broke back below the stop the same day
    }
    // 3. Mark to market at the close
    const eq = markAt(t, "c");
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, ((peak - eq) / peak) * 100);
  }
  // Anything still open is valued at the last close
  const lastT = days[days.length - 1];
  for (const p of [...open]) {
    const s = series[p.symbol];
    close(p, s.bars[(idx[p.symbol].get(lastT) ?? s.bars.length - 1)].c, lastT, "end of test");
  }
  return summarise(trades, opts.startUsd, maxDd, opts.latestYearFrom ?? opts.to - 365 * 86_400_000);
}

function summarise(trades: BtTrade[], startUsd: number, maxDd: number, latestFrom: number): BtResult {
  const wins = trades.filter((t) => t.pnlUsd > 0), losses = trades.filter((t) => t.pnlUsd <= 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  let run = 0, longest = 0, streaks = 0;
  for (const t of [...trades].sort((a, b) => a.exitDay.localeCompare(b.exitDay))) {
    if (t.pnlUsd <= 0) {
      run++;
      if (run === 3) streaks++;
      longest = Math.max(longest, run);
    } else run = 0;
  }
  const latest = trades.filter((t) => Date.parse(t.exitDay) >= latestFrom);
  const byYear: BtResult["byYear"] = {};
  for (const t of trades) {
    const y = t.exitDay.slice(0, 4);
    (byYear[y] ??= { trades: 0, pnlUsd: 0 }).trades++;
    byYear[y].pnlUsd += t.pnlUsd;
  }
  const pnl = trades.reduce((a, t) => a + t.pnlUsd, 0);
  return {
    trades: trades.length,
    wins: wins.length,
    winRate: trades.length ? wins.length / trades.length : 0,
    avgWinPct: mean(wins.map((t) => t.pnlPct)),
    avgLossPct: mean(losses.map((t) => t.pnlPct)),
    pnlUsd: pnl,
    returnPct: (pnl / startUsd) * 100,
    maxDrawdownPct: maxDd,
    longestLosingStreak: longest,
    killSwitchStreaks: streaks,
    latestYear: { trades: latest.length, pnlUsd: latest.reduce((a, t) => a + t.pnlUsd, 0), winRate: latest.length ? latest.filter((t) => t.pnlUsd > 0).length / latest.length : 0 },
    byYear,
    list: trades,
  };
}

// The settings a Strategist may choose from (so every plan can be tested and compared)
export const STOP_CHOICES = [1.5, 2, 2.5, 3];
export const TARGET_CHOICES = [1.5, 2, 2.5, 3];

// Roan's three reasons to reject a plan. Neighbours = the same rules with one setting moved one step.
export function gates(main: BtResult, neighbours: BtResult[], minTrades: number): { pass: boolean; checks: { label: string; pass: boolean; detail: string }[] } {
  const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(0)}`;
  const goodN = neighbours.filter((n) => n.pnlUsd > 0).length;
  const checks = [
    { label: `${minTrades}+ trades`, pass: main.trades >= minTrades, detail: `${main.trades} trades` },
    { label: "Works on the most recent year", pass: main.latestYear.pnlUsd > 0 && main.latestYear.trades > 0, detail: `${money(main.latestYear.pnlUsd)} over ${main.latestYear.trades} trades` },
    { label: "Not just one exact setting", pass: neighbours.length > 0 && goodN >= Math.ceil(neighbours.length / 2), detail: `${goodN} of ${neighbours.length} nearby settings profitable` },
    { label: "Profitable overall (after fees and slippage)", pass: main.pnlUsd > 0, detail: `${money(main.pnlUsd)}, ${(main.winRate * 100).toFixed(0)}% won` },
  ];
  return { pass: checks.every((c) => c.pass), checks };
}

export function neighboursOf(r: PlanRules): PlanRules[] {
  const step = (xs: number[], v: number, d: number) => xs[xs.indexOf(v) + d];
  const out: PlanRules[] = [];
  for (const d of [-1, 1]) {
    const s = step(STOP_CHOICES, r.stopAtr, d);
    if (s !== undefined) out.push({ ...r, stopAtr: s });
    const tg = step(TARGET_CHOICES, r.targetR, d);
    if (tg !== undefined) out.push({ ...r, targetR: tg });
  }
  return out;
}
