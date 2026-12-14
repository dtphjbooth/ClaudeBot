// RISK OFFICER (Roan): "Your veto is final. Before any plan reaches Trader, check: risk per trade and total exposure
// against the DESK RULES; today's loss so far against the daily limit; correlation with open positions, two similar
// bets count as one; earnings, Fed, CPI or other major events before the target date. If any rule breaks, reject the
// plan and name the exact rule. If everything passes, stamp it APPROVED with the time."
// Written as code on purpose: a prompt is a rule, code is a wall. Nothing here can be talked round.
import type { Account, Bar, Position } from "./alpaca.js";
import type { StockConfig } from "./config.js";
import { CALENDAR_GOOD_UNTIL, isEtfName, isLeveragedName, macroEventsOn } from "./events.js";
import type { Idea } from "./journal.js";

export interface RiskContext {
  account: Account;
  positions: Position[];
  pendingBuys: { symbol: string; cost: number; risk: number }[]; // open buy orders not yet filled
  openRisk: { symbol: string; risk: number }[]; // $ at risk on each open position (price to stop)
  assetName: string;
  tradable: boolean;
  price: number;
  bars: Record<string, Bar[]>; // daily bars for the candidate and the open positions (for correlation)
  nextTradingDays: string[]; // today first, then the next trading days (enough to cover the holding period)
  earnings: { status: "clear" | "reports" | "unknown"; day?: string };
}

export interface RiskVerdict {
  approved: boolean;
  rule?: string; // the exact rule that broke
  notes: string[];
  stampedAt: string;
}

// 60 trading days of daily returns
export function correlation(a: Bar[], b: Bar[], n = 60): number | null {
  const mb = new Map(b.map((x) => [x.t, x.c]));
  const pairs: [number, number][] = [];
  for (let i = 1; i < a.length; i++) {
    const p0 = mb.get(a[i - 1].t), p1 = mb.get(a[i].t);
    if (p0 && p1) pairs.push([a[i].c / a[i - 1].c - 1, p1 / p0 - 1]);
  }
  const xs = pairs.slice(-n);
  if (xs.length < 30) return null;
  const mx = xs.reduce((s, p) => s + p[0], 0) / xs.length, my = xs.reduce((s, p) => s + p[1], 0) / xs.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of xs) {
    sxy += (x - mx) * (y - my);
    sxx += (x - mx) ** 2;
    syy += (y - my) ** 2;
  }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

export function riskCheck(idea: Idea, ctx: RiskContext, cfg: StockConfig): RiskVerdict {
  const stampedAt = new Date().toISOString();
  const notes: string[] = [];
  const no = (rule: string): RiskVerdict => ({ approved: false, rule, notes, stampedAt });
  const p = idea.plan;
  if (!p) return no("ROUTE: no Strategist plan (nothing skips a step)");
  if (idea.status !== "planned") return no(`ROUTE: plan is "${idea.status}", not waiting for the Risk Officer`);
  const eq = ctx.account.equity;

  // NEVER TRADE
  if (!ctx.tradable) return no("NEVER TRADE: not tradable at the broker");
  if (ctx.price < cfg.minPrice) return no(`NEVER TRADE penny stocks: $${ctx.price.toFixed(2)} < $${cfg.minPrice}`);
  if (isLeveragedName(ctx.assetName)) return no(`NEVER TRADE leverage: ${ctx.assetName} looks like a leveraged or inverse fund`);
  // RISK: max 1% per trade
  const riskUsd = p.shares * (p.entry - p.stop);
  if (!(p.entry > p.stop) || !(p.target > p.entry) || p.shares < 1) return no("PLAN: entry, stop, target or size don't make sense");
  if (riskUsd > (eq * cfg.riskPerTradePct) / 100 + 0.5) return no(`RISK max ${cfg.riskPerTradePct}% per trade: $${riskUsd.toFixed(2)} > $${((eq * cfg.riskPerTradePct) / 100).toFixed(2)}`);
  // No leverage: the cost must fit in cash (after other buy orders waiting to fill)
  const cost = p.shares * p.entry * 1.005;
  const reserved = ctx.pendingBuys.reduce((a, o) => a + o.cost, 0);
  if (cost > ctx.account.cash - reserved) return no(`NEVER TRADE leverage: costs $${cost.toFixed(0)}, only $${(ctx.account.cash - reserved).toFixed(0)} cash free`);
  // RISK: max 5 open positions (positions + buy orders waiting)
  const count = ctx.positions.length + ctx.pendingBuys.length;
  if (count >= cfg.maxPositions) return no(`RISK max ${cfg.maxPositions} open positions: ${count} open or pending`);
  if (ctx.positions.some((x) => x.symbol === idea.ticker) || ctx.pendingBuys.some((x) => x.symbol === idea.ticker)) return no(`RISK: already holding or buying ${idea.ticker}`);
  // Total exposure: all risk on the book can't exceed max positions x 1%
  const totalRisk = ctx.openRisk.reduce((a, r) => a + r.risk, 0) + ctx.pendingBuys.reduce((a, r) => a + r.risk, 0) + riskUsd;
  const cap = (eq * cfg.riskPerTradePct * cfg.maxPositions) / 100;
  if (totalRisk > cap + 0.5) return no(`RISK total exposure: $${totalRisk.toFixed(0)} at risk would exceed $${cap.toFixed(0)}`);
  // RISK: max 2% daily loss (today's change in account value)
  const todayPct = ((eq - ctx.account.last_equity) / ctx.account.last_equity) * 100;
  if (todayPct <= -cfg.dailyLossPct) return no(`RISK max ${cfg.dailyLossPct}% daily loss: down ${todayPct.toFixed(2)}% today`);
  // Correlation: two similar bets count as one (each is 1% risk, so together they'd be 2% on one bet)
  const mine = ctx.bars[idea.ticker];
  for (const pos of [...ctx.positions.map((x) => x.symbol), ...ctx.pendingBuys.map((x) => x.symbol)]) {
    const other = ctx.bars[pos];
    if (!mine || !other) {
      notes.push(`correlation with ${pos} unknown (no price history)`);
      continue;
    }
    const c = correlation(mine, other);
    if (c === null) notes.push(`correlation with ${pos}: not enough shared history`);
    else if (c > cfg.maxCorrelation) return no(`RISK correlation: moves with ${pos} (${c.toFixed(2)} > ${cfg.maxCorrelation}), two similar bets count as one`);
    else notes.push(`correlation with ${pos} ${c.toFixed(2)}`);
  }
  // NEVER TRADE into earnings: no report before the target date (the whole holding period)
  const holding = ctx.nextTradingDays.slice(0, p.maxHoldDays + 1);
  const etf = isEtfName(ctx.assetName);
  if (!etf) {
    if (ctx.earnings.status === "reports") return no(`NEVER TRADE into earnings: ${idea.ticker} reports on ${ctx.earnings.day}, inside the ${p.maxHoldDays}-day hold`);
    if (ctx.earnings.status === "unknown") return no(`HONESTY: earnings date for ${idea.ticker} unknown (calendar unavailable), can't confirm it's clear`);
    notes.push("no earnings inside the holding period");
  } else notes.push("ETF: no earnings");
  // NEVER TRADE into Fed or CPI days: not on the entry day or the trading day before an event
  if (holding[0] > CALENDAR_GOOD_UNTIL) return no("HONESTY: the Fed/CPI calendar needs updating for these dates");
  const into = macroEventsOn(holding.slice(0, 2));
  if (into.length) return no(`NEVER TRADE into Fed or CPI days: ${into.map((e) => `${e.what} ${e.day}`).join(", ")}`);
  const later = macroEventsOn(holding.slice(2));
  if (later.length) notes.push(`during the hold: ${later.map((e) => `${e.what} ${e.day}`).join(", ")} (stop is in place)`);
  notes.push(`risk $${riskUsd.toFixed(2)} (${((riskUsd / eq) * 100).toFixed(2)}%), ${count + 1} of ${cfg.maxPositions} positions, total at risk $${totalRisk.toFixed(0)}`);
  return { approved: true, notes, stampedAt };
}
