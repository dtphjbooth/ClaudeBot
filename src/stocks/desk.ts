// THE STOCK DESK (Roan's build): a Chief of Staff running five specialists on a fixed New York schedule.
//   Scout          6:30 AM ET pre-market sweep, then every 30 minutes until the close
//   Chart Analyst  8:30 AM ET screener scan, then every hour until the close (and every idea the Scout sends)
//   Strategist     writes and backtests each plan as it arrives; every night at 9:00 PM ET re-tests the day's plans
//   Risk Officer   before every order, plus a full review at 4:15 PM ET
//   Trader         every 15 minutes during market hours: acts on APPROVED plans when the Desk Signal prints BUY
//   Chief of Staff morning brief 7:30 AM ET, close report 4:30 PM ET, full desk review every Sunday 6:00 PM ET
// Every idea moves Scout -> Chart Analyst -> Strategist -> Risk Officer -> Trader. Nothing skips a step.
import type { Alpaca, Bar, Order } from "./alpaca.js";
import type { DeskAI } from "./agents.js";
import { gates, neighboursOf, simulate, type BtResult, type PlanRules } from "./backtest.js";
import type { StockConfig } from "./config.js";
import { Earnings, isEtfName, isLeveragedName, macroEventsOn } from "./events.js";
import { buildSeries, chartFacts, ribbon } from "./indicators.js";
import type { DeskStore, Idea } from "./journal.js";
import { riskCheck } from "./risk.js";
import { funnel } from "./why.js";

const DAY = 86_400_000;
export const IEX_SHARE = 0.025; // IEX's rough share of US stock volume

// New York time, the desk's clock
export function nyNow(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hour12: false })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const hh = Number(parts.hour) % 24;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: hh * 60 + Number(parts.minute), weekday: String(parts.weekday), hhmm: `${String(hh).padStart(2, "0")}:${parts.minute}` };
}

const t = (h: number, m = 0) => h * 60 + m;
const fmt = (n: number) => `$${n.toFixed(2)}`;
const money = (n: number) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;

export class StockDesk {
  private dailyCache = new Map<string, { date: string; bars: Bar[] }>();
  private stopsChecked = false;
  private calendarCache: { from: string; days: string[]; closes: Record<string, number> } | null = null;
  private btCache = new Map<string, BtResult>();
  lastNote = "starting";
  private busy = false;

  constructor(
    private cfg: StockConfig,
    private alpaca: Alpaca,
    private ai: DeskAI,
    readonly store: DeskStore,
    private earnings: Earnings,
    private notify: (text: string) => Promise<void>,
  ) {}

  // ---------- the schedule ----------
  start() {
    const go = () => void this.tick().catch((e) => this.store.write("CHIEF", null, `error: ${(e as Error).message}`));
    setTimeout(go, 20_000);
    setInterval(go, 60_000).unref?.();
  }

  // Which routine slots are due now (each runs once a day, and only within 20 minutes of its time)
  // close: the session's closing time (1 PM on early-close days), so nothing trades or checks prices after the bell
  static due(minutes: number, weekday: string, tradingDay: boolean, close = t(16)): string[] {
    const slots: [string, number][] = [];
    if (tradingDay) {
      slots.push(["scout", t(6, 30)], ["brief", t(7, 30)], ["analyst", t(8, 30)], ["timestops", close - 15], ["review", close + 15], ["report", close + 30], ["nightly", t(21)]);
      for (let m = t(9, 30); m <= close - 30; m += 30) slots.push(["scout", m]);
      for (let m = t(9, 30); m <= close - 30; m += 60) slots.push(["analyst", m]);
      for (let m = t(9, 30); m < close; m += 15) slots.push(["trader", m]);
    }
    if (weekday === "Sun") slots.push(["sunday", t(18)]);
    return slots.filter(([, at]) => minutes >= at && minutes < at + 20).map(([name, at]) => `${name}@${at}`);
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const ny = nyNow();
      const tradingDay = (await this.tradingDays(ny.date, 1))[0] === ny.date;
      const close = await this.sessionClose(ny.date);
      if (!this.stopsChecked && !this.store.state.kill) {
        // Once after every start: don't wait for the next trader run to find an unprotected position
        this.stopsChecked = true;
        const sessionOpen = tradingDay && ny.minutes >= t(9, 30) && ny.minutes < close;
        await this.ensureStops(sessionOpen).catch((e) => this.store.write("RISK OFFICER", null, `stop check failed: ${(e as Error).message}`));
      }
      for (const slot of StockDesk.due(ny.minutes, ny.weekday, tradingDay, close)) {
        const key = slot;
        if (this.store.state.ran[key] === ny.date) continue;
        this.store.state.ran[key] = ny.date;
        this.store.save();
        const name = slot.split("@")[0];
        this.lastNote = `${ny.hhmm} ET: ${name}`;
        try {
          if (name === "scout") await this.scoutRun();
          else if (name === "analyst") await this.analystRun(true);
          else if (name === "trader") await this.traderRun();
          else if (name === "timestops") await this.timeStops();
          else if (name === "review") await this.riskReview();
          else if (name === "brief") await this.chiefBrief("morning brief");
          else if (name === "report") await this.chiefBrief("close report");
          else if (name === "nightly") await this.nightlyStrategist();
          else if (name === "sunday") await this.sundayReview();
        } catch (e) {
          this.store.write("CHIEF", null, `${name} failed: ${(e as Error).message}`);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  // ---------- data ----------
  async tradingDays(from: string, n: number): Promise<string[]> {
    if (!this.calendarCache || this.calendarCache.from !== from || this.calendarCache.days.length < n) {
      const to = new Date(Date.parse(from) + Math.max(40, n * 2) * DAY).toISOString().slice(0, 10);
      const cal = await this.alpaca.calendar(from, to);
      const closes: Record<string, number> = {};
      for (const d of cal) {
        const [h, m] = String(d.close ?? "16:00").split(":").map(Number);
        closes[d.date] = Number.isFinite(h) ? h * 60 + (m || 0) : t(16);
      }
      this.calendarCache = { from, days: cal.map((d) => d.date), closes };
    }
    return this.calendarCache.days.slice(0, n);
  }

  // The session's closing time in New York minutes: 4 PM, or 1 PM on early-close days (Christmas Eve, the day after Thanksgiving...)
  async sessionClose(date: string): Promise<number> {
    try {
      await this.tradingDays(date, 1);
    } catch {
      // calendar unreachable: assume a normal 4 PM close (the tick that schedules the trader needs the calendar anyway)
    }
    return this.calendarCache?.closes[date] ?? t(16);
  }

  // Share of today's session gone (for the volume pace). Outside the session the snapshot's daily bar is a whole session.
  private sessionElapsed(minutes: number, close: number): number {
    if (minutes < t(9, 30) || minutes >= close) return 1;
    return Math.min(1, Math.max(0.05, (minutes - t(9, 30)) / (close - t(9, 30))));
  }

  // Daily bars, cached for the day (years of history for backtests, ~1.3 years for charts)
  async daily(symbols: string[], days: number): Promise<Record<string, Bar[]>> {
    const today = nyNow().date, out: Record<string, Bar[]> = {}, need: string[] = [];
    for (const s of symbols) {
      const c = this.dailyCache.get(s);
      if (c && c.date === today && c.bars.length && c.bars[0].t <= Date.now() - (days - 10) * DAY) out[s] = c.bars;
      else need.push(s);
    }
    if (need.length) {
      const got = await this.alpaca.bars(need, "1Day", new Date(Date.now() - days * DAY));
      for (const s of need) {
        // Keep only completed days: today's bar is still forming during the session
        const bars = (got[s] ?? []).filter((b) => new Date(b.t).toISOString().slice(0, 10) < today || nyNow().minutes >= t(16, 20));
        this.dailyCache.set(s, { date: today, bars });
        out[s] = bars;
      }
    }
    return out;
  }

  // ---------- SCOUT ----------
  async scoutRun() {
    const s = this.store;
    const watch = this.cfg.watchlist;
    const candidates: { ticker: string; why_listed: string }[] = watch.map((x) => ({ ticker: x, why_listed: "watchlist" }));
    const clean = (x: string) => /^[A-Z]{1,5}$/.test(x); // ordinary US tickers: no warrants, units or OTC suffixes
    try {
      const mv = await this.alpaca.movers(20);
      for (const g of mv.gainers) if (clean(g.symbol) && g.price >= this.cfg.minPrice) candidates.push({ ticker: g.symbol, why_listed: `screener:movers ${g.percent_change.toFixed(1)}% today at $${g.price}` });
      for (const g of mv.losers) if (clean(g.symbol) && g.price >= this.cfg.minPrice) candidates.push({ ticker: g.symbol, why_listed: `screener:movers ${g.percent_change.toFixed(1)}% today at $${g.price}` });
      const act = await this.alpaca.mostActives(20);
      for (const a of act) if (clean(a.symbol)) candidates.push({ ticker: a.symbol, why_listed: `screener:most-actives volume ${a.volume}` });
    } catch (e) {
      s.write("SCOUT", null, `screener unavailable: ${(e as Error).message}`);
    }
    const since = new Date(Date.now() - DAY);
    let news = [] as Awaited<ReturnType<Alpaca["news"]>>;
    try {
      news = [...(await this.alpaca.news(watch.slice(0, 40), since, 50)), ...(await this.alpaca.news(null, new Date(Date.now() - 12 * 3_600_000), 50))];
    } catch (e) {
      s.write("SCOUT", null, `news unavailable: ${(e as Error).message}`);
    }
    const seen = new Set<number>();
    news = news.filter((n) => !seen.has(n.id) && seen.add(n.id));
    const r = await this.ai.scout({ candidates: dedupe(candidates), news });
    // Check every finding: known ticker, a real source, its timestamp from that source
    const known = new Set([...candidates.map((c) => c.ticker), ...news.flatMap((n) => n.symbols)]);
    const findings = (r.findings ?? [])
      .filter((f) => clean(f.ticker) && known.has(f.ticker))
      .map((f) => {
        const id = Number(String(f.source).replace(/^news:/, ""));
        const item = news.find((n) => n.id === id);
        const screener = String(f.source).startsWith("screener:");
        return item || screener ? { ...f, source: item ? `${item.source} news:${item.id}` : String(f.source), timestamp: item ? item.time : new Date().toISOString() } : null;
      })
      .filter((f): f is NonNullable<typeof f> => !!f)
      .sort((a, b) => b.likelihood - a.likelihood)
      .slice(0, 5);
    if (r.no_signal || !findings.length) {
      s.write("SCOUT", null, "no signal");
      this.lastNote = "Scout: no signal";
      return;
    }
    let added = 0, repeats = 0;
    const turnedDown = s.chartRejectedToday();
    for (const [k, f] of findings.entries()) {
      if (s.active().some((i) => i.ticker === f.ticker)) continue; // already on the desk
      if (turnedDown.has(f.ticker)) {
        repeats++; // the Chart Analyst already said no today; the daily chart hasn't changed since
        continue;
      }
      const idea = s.newIdea(f.ticker);
      idea.scout = { whatHappened: f.what_happened, source: f.source, timestamp: f.timestamp, whyItMatters: f.why_it_matters, rank: k + 1 };
      s.write("SCOUT", idea, `${f.ticker} | ${f.what_happened} | ${f.source} @ ${f.timestamp} | ${f.why_it_matters} | NEXT: Chart Analyst`);
      added++;
    }
    s.save();
    if (repeats) s.write("SCOUT", null, `${repeats} finding${repeats === 1 ? "" : "s"} skipped: chart already turned down today`);
    this.lastNote = `Scout: ${findings.length} findings, ${added} new to the desk${repeats ? `, ${repeats} already turned down today` : ""}`;
    if (added) await this.analystRun(false); // the Chart Analyst reads every ticker the Scout sends
  }

  // ---------- CHART ANALYST ----------
  async analystRun(withScreener: boolean) {
    const s = this.store;
    if (withScreener) await this.screenerScan();
    const todo = s.state.ideas.filter((i) => i.status === "scouted");
    if (!todo.length) return;
    const bars = await this.daily(todo.map((i) => i.ticker), 460);
    let h4: Record<string, Bar[]> = {};
    try {
      h4 = await this.alpaca.bars(todo.map((i) => i.ticker), "4Hour", new Date(Date.now() - 200 * DAY));
    } catch {
      /* 4-hour trend is reported as missing */
    }
    for (const idea of todo) {
      const daily = bars[idea.ticker] ?? [];
      const facts = chartFacts(daily, h4[idea.ticker]);
      if (!facts.ok) {
        s.move(idea, "rejected", "CHART ANALYST", `${idea.ticker} | can't read the chart: ${facts.reason} | NEXT: none`);
        continue;
      }
      const last = daily.slice(-20);
      const dollarVol = last.reduce((a, b) => a + b.v * b.c, 0) / last.length;
      // IEX is one exchange, about 2.5% of US volume: scale the bar so the same stocks pass as on full-market data
      const minDollarVol = this.alpaca.feed === "iex" ? this.cfg.minAvgDollarVolume * IEX_SHARE : this.cfg.minAvgDollarVolume;
      if (dollarVol < minDollarVol) {
        s.move(idea, "rejected", "CHART ANALYST", `${idea.ticker} | too thinly traded ($${(dollarVol / 1e6).toFixed(1)}M a day on the ${this.alpaca.feed.toUpperCase()} feed, needs $${(minDollarVol / 1e6).toFixed(1)}M) | NEXT: none`);
        continue;
      }
      const story = idea.scout ? `${idea.scout.whatHappened} (${idea.scout.whyItMatters})` : "";
      const a = await this.ai.analyse(idea.ticker, story, facts);
      const score = Math.max(1, Math.min(10, Math.round(a.score)));
      idea.analyst = { score, reasons: [a.line1, a.line2, a.line3], facts };
      const pass = score >= this.cfg.minScore && !a.broken_chart;
      s.move(
        idea,
        pass ? "scored" : "rejected",
        "CHART ANALYST",
        `${idea.ticker} | score ${score}/10${a.broken_chart ? " (broken chart)" : ""}: ${a.line1} / ${a.line2} / ${a.line3} | NEXT: ${pass ? "Strategist" : "none"}`,
      );
      if (pass) await this.strategistRun(idea);
    }
  }

  // The Chart Analyst's own scan of the watchlist: in an uptrend, close to a breakout. Hits go through the Scout's door.
  async screenerScan() {
    const s = this.store;
    const bars = await this.daily(this.cfg.watchlist, 460);
    const turnedDown = s.chartRejectedToday();
    const hits: { ticker: string; gap: number; line: string }[] = [];
    for (const [ticker, daily] of Object.entries(bars)) {
      if (daily.length < 230 || s.active().some((i) => i.ticker === ticker) || turnedDown.has(ticker)) continue;
      const se = buildSeries(daily), i = daily.length - 1, b = daily[i];
      const gap = ((se.high20[i] - b.c) / b.c) * 100;
      if (b.c > se.sma50[i] && b.c > se.sma200[i] && ribbon(se, i) === "bullish" && gap >= -0.5 && gap <= 3)
        hits.push({ ticker, gap, line: `above its 50- and 200-day averages, EMAs stacked bullish, ${gap.toFixed(1)}% under its 20-day high` });
    }
    hits.sort((a, b) => a.gap - b.gap);
    for (const h of hits.slice(0, 3)) {
      const idea = s.newIdea(h.ticker);
      idea.scout = { whatHappened: `Desk screener: ${h.line}`, source: "screener:desk-scan", timestamp: new Date().toISOString(), whyItMatters: "a breakout above the 20-day high would print a Desk Signal BUY", rank: 0 };
      s.write("CHART ANALYST", idea, `${h.ticker} | screener scan: ${h.line} | NEXT: score the chart`);
    }
    s.save();
  }

  // ---------- STRATEGIST ----------
  private async universeBacktest(rules: PlanRules, extra: string): Promise<{ main: BtResult; neighbours: BtResult[]; ticker: BtResult }> {
    const syms = [...new Set([...this.cfg.watchlist, extra])];
    const years = Math.max(3, this.cfg.backtestYears);
    const data = await this.daily(syms, Math.round(years * 365 + 330)); // 3+ years tested, plus a year of warm-up for the 200-day average
    const to = Date.now(), from = to - years * 365 * DAY;
    const acct = { startUsd: 10_000, riskPct: this.cfg.riskPerTradePct, maxPositions: this.cfg.maxPositions, dailyLossPct: this.cfg.dailyLossPct, from, to, maxChasePct: this.cfg.maxChasePct };
    const costs = { feePct: this.cfg.feePct, slippagePct: this.cfg.slippagePct };
    const run = (r: PlanRules) => {
      const key = `${nyNow().date}|${r.stopAtr}|${r.targetR}|${r.maxHoldDays}|${extra}`;
      if (!this.btCache.has(key)) this.btCache.set(key, simulate(data, r, costs, acct));
      return this.btCache.get(key)!;
    };
    const single = simulate({ [extra]: data[extra] ?? [] }, rules, costs, acct);
    return { main: run(rules), neighbours: neighboursOf(rules).map(run), ticker: single };
  }

  async strategistRun(idea: Idea) {
    const s = this.store;
    const f = idea.analyst?.facts as any;
    if (!f) return;
    const choice = await this.ai.plan(idea.ticker, {
      ticker: idea.ticker,
      story: idea.scout,
      chart_score: idea.analyst?.score,
      chart_notes: idea.analyst?.reasons,
      chart: f,
      template: "entry = breakout above the 20-day high (breakout_level); stop = entry - multiple x ATR14; target = entry + multiple x stop distance; time stop after 10 trading days",
    });
    const rules: PlanRules = { stopAtr: choice.stop_atr_multiple, targetR: choice.target_multiple, maxHoldDays: this.cfg.maxHoldDays };
    const failedKey = `${idea.ticker}|${rules.stopAtr}|${rules.targetR}`;
    const failedOn = s.state.failed[failedKey];
    if (failedOn && Date.parse(failedOn) > Date.now() - 30 * DAY) {
      s.move(idea, "rejected", "STRATEGIST", `${idea.ticker} | same plan failed its backtest on ${failedOn.slice(0, 10)}: not retested | NEXT: none`);
      return;
    }
    const entry = +f.breakout_level, atr = +f.atr14;
    const stopDist = rules.stopAtr * atr;
    const acct = await this.alpaca.account();
    const shares = Math.floor(Math.min((acct.equity * this.cfg.riskPerTradePct) / 100 / stopDist, acct.cash / (entry * 1.005)));
    const bt = await this.universeBacktest(rules, idea.ticker);
    const g = gates(bt.main, bt.neighbours, this.cfg.minBacktestTrades);
    const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
    const report =
      `Backtest ${this.cfg.backtestYears}y, ${this.cfg.watchlist.length + 1} stocks, fees+slippage: ${bt.main.trades} trades, ${pct(bt.main.winRate)} won, ` +
      `avg win ${bt.main.avgWinPct.toFixed(1)}% vs loss ${bt.main.avgLossPct.toFixed(1)}%, max drawdown ${bt.main.maxDrawdownPct.toFixed(1)}%, ` +
      `latest year ${money(bt.main.latestYear.pnlUsd)} (${bt.main.latestYear.trades} trades); ${idea.ticker} alone: ${bt.ticker.trades} trades, ${money(bt.ticker.pnlUsd)}. ` +
      g.checks.map((c) => `${c.pass ? "✓" : "✗"} ${c.label} (${c.detail})`).join("; ");
    const validUntil = (await this.tradingDays(nyNow().date, 6))[5] ?? new Date(Date.now() + 7 * DAY).toISOString().slice(0, 10);
    idea.plan = {
      entry: +entry.toFixed(2),
      stop: +(entry - stopDist).toFixed(2),
      target: +(entry + rules.targetR * stopDist).toFixed(2),
      shares,
      riskUsd: shares * stopDist,
      stopAtr: rules.stopAtr,
      targetR: rules.targetR,
      maxHoldDays: rules.maxHoldDays,
      rationale: choice.rationale,
      backtest: report,
      expectedR: bt.main.trades ? bt.main.list.reduce((a, x) => a + x.r, 0) / bt.main.trades : 0,
      validUntil,
    };
    if (!g.pass || shares < 1) {
      s.state.failed[failedKey] = new Date().toISOString();
      const why = shares < 1 ? "position size rounds to 0 shares" : g.checks.filter((c) => !c.pass).map((c) => c.label).join(", ");
      s.move(idea, "rejected", "STRATEGIST", `${idea.ticker} | plan rejected: ${why} | ${report} | NEXT: logged, not retested`, undefined, `failed: ${why}`);
      return;
    }
    s.move(idea, "planned", "STRATEGIST", `${idea.ticker} | buy ${shares} on a Desk Signal BUY above ${fmt(entry)}, stop ${fmt(entry - stopDist)}, target ${fmt(entry + rules.targetR * stopDist)}, max ${rules.maxHoldDays} days. ${choice.rationale} | ${report} | NEXT: Risk Officer`);
    await this.riskRun(idea);
  }

  // ---------- RISK OFFICER ----------
  async riskRun(idea: Idea) {
    const s = this.store;
    const [account, positions, open] = await Promise.all([this.alpaca.account(), this.alpaca.positions(), this.alpaca.orders("open")]);
    const pendingIdeas = s.state.ideas.filter((i) => i.status === "ordered" && i.plan);
    const pendingBuys = pendingIdeas.map((i) => ({ symbol: i.ticker, cost: i.plan!.shares * i.plan!.entry * 1.005, risk: i.plan!.riskUsd }));
    // Buy orders at the broker the desk doesn't know about still count
    for (const o of open) if (o.side === "buy" && !pendingBuys.some((p) => p.symbol === o.symbol)) pendingBuys.push({ symbol: o.symbol, cost: +o.qty * +(o.limit_price ?? 0), risk: 0 });
    const openRisk = positions.map((p) => {
      const i = s.state.ideas.find((x) => x.ticker === p.symbol && x.status === "filled");
      return { symbol: p.symbol, risk: i?.plan ? Math.max(0, (p.current_price - i.plan.stop) * p.qty) : (p.current_price * p.qty * this.cfg.riskPerTradePct) / 100 };
    });
    const asset = await this.alpaca.asset(idea.ticker).catch(() => null);
    const snap = await this.alpaca.snapshot(idea.ticker).catch(() => null);
    const bars = await this.daily([idea.ticker, ...positions.map((p) => p.symbol), ...pendingBuys.map((p) => p.symbol)], 460);
    const days = await this.tradingDays(nyNow().date, 15);
    await this.earnings.refresh(new Date());
    const v = riskCheck(
      idea,
      {
        account,
        positions,
        pendingBuys,
        openRisk,
        assetName: asset?.name ?? "",
        tradable: !!asset?.tradable && asset.status === "active",
        price: snap?.price || idea.plan!.entry,
        bars,
        nextTradingDays: days,
        earnings: isEtfName(asset?.name ?? "") ? { status: "clear" } : this.earnings.reportsWithin(idea.ticker, days.slice(0, idea.plan!.maxHoldDays + 1)),
      },
      this.cfg,
    );
    idea.risk = v;
    if (v.approved) s.move(idea, "approved", "RISK OFFICER", `${idea.ticker} | APPROVED ${v.stampedAt} | ${v.notes.join("; ")} | NEXT: Trader (waits for the Desk Signal BUY)`);
    else {
      s.move(idea, "rejected", "RISK OFFICER", `${idea.ticker} | REJECTED: ${v.rule} | NEXT: none`);
      // An attempt to trade outside the rules from inside the desk is a kill switch event; ordinary vetoes aren't
      if (v.rule?.startsWith("ROUTE")) await this.killSwitch(`a plan tried to skip the route (${v.rule})`);
    }
  }

  // 4:15 PM ET: every open position against its stop
  async riskReview() {
    const s = this.store;
    await this.cancelUnfilledEntries();
    const { lines, missing } = await this.ensureStops(false);
    s.write("RISK OFFICER", null, `4:15 review: ${lines.length ? lines.join("; ") : "no open positions"}`);
    if (missing.length) await this.notify(`⚠️ Stock desk: a position has no stop at the broker.\n${missing.join("\n")}`);
  }

  // Entries are good-till-cancelled so their stop and target survive the close, but an entry itself is only valid on its day
  private async cancelUnfilledEntries() {
    let cancelled = 0;
    for (const idea of this.store.state.ideas.filter((i) => i.status === "ordered" && i.order)) {
      const o = await this.alpaca.order(idea.order!.id);
      if (["filled", "canceled", "expired", "rejected"].includes(o.status)) continue;
      await this.alpaca.cancel(idea.order!.id).catch(() => {}); // filled in the meantime: syncEntries sees it
      cancelled++;
    }
    if (cancelled) await new Promise((r) => setTimeout(r, 1500)); // give the broker a moment to confirm
    await this.syncEntries();
  }

  // Every position must have its stop resting at the broker. Any that's missing is put back at the plan's stop and target;
  // if the price is already through the stop, the position is sold. missing = positions still unprotected afterwards.
  async ensureStops(sessionOpen: boolean): Promise<{ lines: string[]; missing: string[] }> {
    const s = this.store;
    const [positions, open] = await Promise.all([this.alpaca.positions(), this.alpaca.orders("open")]);
    const flat = open.flatMap((o) => [o, ...(o.legs ?? [])]);
    const lines: string[] = [], missing: string[] = [];
    const dead = ["canceled", "expired", "rejected", "filled", "replaced"];
    for (const p of positions) {
      const idea = s.state.ideas.find((i) => i.ticker === p.symbol && i.status === "filled");
      const isStop = (o: Order) => o.symbol === p.symbol && o.side === "sell" && !!o.stop_price && !dead.includes(o.status);
      let stop = flat.find(isStop)?.stop_price;
      if (!stop && idea?.order) stop = ((await this.alpaca.order(idea.order.id)).legs ?? []).find(isStop)?.stop_price; // the entry's own legs
      if (stop) {
        lines.push(`${p.symbol}: ${fmt(p.current_price)} vs stop $${(+stop).toFixed(2)} (${(((p.current_price - +stop) / p.current_price) * 100).toFixed(1)}% above)`);
        continue;
      }
      if (flat.some((o) => o.symbol === p.symbol && o.side === "sell" && o.client_order_id?.startsWith("time-") && !dead.includes(o.status))) {
        lines.push(`${p.symbol}: time-stop sell is working`);
        continue;
      }
      if (s.state.kill) {
        lines.push(`${p.symbol}: no stop, kill switch is on (positions were told to close)`);
        continue;
      }
      const fail = (why: string) => {
        lines.push(`${p.symbol}: NO STOP AT THE BROKER (${why})`);
        missing.push(`${p.symbol}: ${why}`);
        s.write("RISK OFFICER", idea ?? null, `${p.symbol} | no stop at the broker: ${why} | NEXT: human`);
      };
      if (!idea?.plan) {
        fail("not opened by this desk, so there's no planned stop to place");
        continue;
      }
      const { stop: st, target } = idea.plan;
      try {
        if (p.current_price <= st) {
          if (!sessionOpen) {
            fail(`price ${fmt(p.current_price)} is already below the planned stop ${fmt(st)}; the desk sells it when the market opens`);
            continue;
          }
          const limit = p.current_price * 0.995;
          await this.alpaca.limitSellAll(p.symbol, p.qty, limit, `stop-${idea.id}-${Date.now()}`);
          lines.push(`${p.symbol}: below its stop, selling`);
          s.write("RISK OFFICER", idea, `${p.symbol} | stop was missing and price ${fmt(p.current_price)} is below it (${fmt(st)}): limit sell ${p.qty} @ ${fmt(limit)}`);
          await this.notify(`🔻 Stock desk (paper): ${p.symbol} is below its stop ${fmt(st)}, selling ${p.qty} now`);
        } else {
          await this.alpaca.protect({ symbol: p.symbol, qty: p.qty, stop: st, target, clientId: `oco-${idea.id}-${Date.now()}` });
          lines.push(`${p.symbol}: stop was missing, put back at ${fmt(st)}`);
          s.write("RISK OFFICER", idea, `${p.symbol} | stop was missing at the broker: stop ${fmt(st)} and target ${fmt(target)} placed again (good till cancelled)`);
          await this.notify(`🛡 Stock desk (paper): ${p.symbol} had no stop at the broker. Put back: stop ${fmt(st)}, target ${fmt(target)}`);
        }
      } catch (e) {
        fail(`couldn't place it: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    return { lines, missing };
  }

  // ---------- TRADER ----------
  async traderRun() {
    const s = this.store;
    const ny = nyNow();
    // Heartbeat: prices must be updating during the session
    const spy = await this.alpaca.snapshot("SPY");
    if (!spy.tradeTime || Date.now() - Date.parse(spy.tradeTime) > 20 * 60_000) return this.killSwitch(`prices stopped updating (SPY last trade ${spy.tradeTime || "unknown"})`);
    s.state.lastPrices = { symbol: "SPY", time: spy.tradeTime };
    await this.syncOrders();
    if (s.state.kill) return;
    const { missing } = await this.ensureStops(true); // also while paused: open positions stay protected
    if (missing.length && s.state.stopAlertOn !== ny.date) {
      s.state.stopAlertOn = ny.date; // once a day, not every 15 minutes
      await this.notify(`⚠️ Stock desk: a position has no stop at the broker.\n${missing.join("\n")}`);
    }
    if (s.state.paused) return;
    const elapsed = this.sessionElapsed(ny.minutes, await this.sessionClose(ny.date)); // share of the session gone
    for (const idea of s.state.ideas.filter((i) => i.status === "approved" && i.plan)) {
      const p = idea.plan!;
      if (ny.date > p.validUntil) {
        s.move(idea, "expired", "TRADER", `${idea.ticker} | the Desk Signal didn't fire before ${p.validUntil} | NEXT: none`);
        continue;
      }
      const snap = await this.alpaca.snapshot(idea.ticker);
      const daily = (await this.daily([idea.ticker], 460))[idea.ticker] ?? [];
      if (!snap.today || daily.length < 230) continue;
      // Desk Signal BUY on the forming daily bar: price above the 20-day high, volume pace 1.5x, RSI above 50, filter off
      const live = [...daily, { ...snap.today, c: snap.price }];
      const se = buildSeries(live), i = live.length - 1;
      const volPace = snap.today.v / (se.vol20[i] * elapsed);
      const signal = snap.price > se.high20[i] && volPace >= 1.5 && se.rsi14[i] > 50 && !se.atrTop10[i];
      if (snap.price > p.entry * (1 + this.cfg.maxChasePct / 100)) {
        s.move(idea, "returned", "TRADER", `${idea.ticker} | price ${fmt(snap.price)} is more than ${this.cfg.maxChasePct}% past the planned entry ${fmt(p.entry)}: not chasing | NEXT: Strategist`);
        continue;
      }
      if (!signal) continue;
      if (idea.risk?.approved !== true) continue; // only plans stamped APPROVED
      // Limit at the most the plan allows (entry + 0.5%), not the last trade: on a breakout the price is rising, and a limit
      // at the last tick is often left behind. The backtest buys at the level or the open, capped the same way.
      const limit = p.entry * (1 + this.cfg.maxChasePct / 100);
      try {
        const o = await this.alpaca.limitBracketBuy({ symbol: idea.ticker, qty: p.shares, limit, stop: p.stop, target: p.target, clientId: idea.id });
        idea.order = { id: o.id, clientId: idea.id, placedAt: new Date().toISOString(), limit: +limit.toFixed(2) };
        s.move(idea, "ordered", "TRADER", `${idea.ticker} | Desk Signal BUY: limit order ${p.shares} @ ${fmt(limit)}, stop ${fmt(p.stop)} and target ${fmt(p.target)} attached on fill | NEXT: confirm the fill`);
        await this.notify(`🟢 Stock desk (paper): order placed for ${p.shares} ${idea.ticker}, limit ${fmt(limit)} (you'll get a message when it fills or expires)\nStop ${fmt(p.stop)} · target ${fmt(p.target)} · risk ${fmt(p.riskUsd)}\n${idea.analyst?.reasons[0] ?? ""}`);
      } catch (e) {
        s.write("TRADER", idea, `${idea.ticker} | order refused: ${(e as Error).message}`);
      }
    }
    // Plans sent back by the Trader go to the Strategist again
    for (const idea of s.state.ideas.filter((i) => i.status === "returned" && i.replannedOn !== ny.date)) {
      idea.replannedOn = ny.date;
      const facts = chartFacts((await this.daily([idea.ticker], 460))[idea.ticker] ?? [], undefined);
      if (facts.ok && idea.analyst) {
        idea.analyst.facts = facts;
        try {
          await this.strategistReplan(idea);
        } catch (e) {
          s.write("STRATEGIST", idea, `re-plan failed: ${(e as Error).message}`);
        }
      }
    }
  }

  private async strategistReplan(idea: Idea) {
    // A returned plan is re-planned from scratch (new entry level from fresh prices) and re-checked by the Risk Officer
    const s = this.store;
    const f = idea.analyst!.facts as any;
    const p = idea.plan!;
    const entry = +f.breakout_level, stopDist = p.stopAtr * +f.atr14;
    const acct = await this.alpaca.account();
    const shares = Math.floor(Math.min((acct.equity * this.cfg.riskPerTradePct) / 100 / stopDist, acct.cash / (entry * 1.005)));
    idea.plan = { ...p, entry: +entry.toFixed(2), stop: +(entry - stopDist).toFixed(2), target: +(entry + p.targetR * stopDist).toFixed(2), shares, riskUsd: shares * stopDist };
    idea.risk = undefined;
    s.move(idea, "planned", "STRATEGIST", `${idea.ticker} | re-planned from fresh prices: entry ${fmt(entry)}, stop ${idea.plan.stop}, target ${idea.plan.target} (same tested rules) | NEXT: Risk Officer`);
    await this.riskRun(idea);
  }

  // Confirm fills, record exits, watch the kill switch conditions
  private async syncEntries() {
    const s = this.store;
    const today = nyNow().date;
    for (const idea of s.state.ideas.filter((i) => i.status === "ordered" && i.order)) {
      const o = await this.alpaca.order(idea.order!.id);
      const over = ["canceled", "expired", "rejected", "done_for_day"].includes(o.status);
      if (o.status === "filled" || (over && +o.filled_qty > 0)) {
        // (a part-filled entry that was cancelled is a real position too, at the size that filled)
        if (+o.filled_qty > 0) idea.plan = { ...idea.plan!, riskUsd: (idea.plan!.riskUsd * +o.filled_qty) / idea.plan!.shares, shares: +o.filled_qty };
        const fill = +(o.filled_avg_price ?? 0);
        idea.order!.fillPrice = fill;
        idea.order!.filledAt = o.filled_at ?? new Date().toISOString();
        s.move(idea, "filled", "TRADER", `${idea.ticker} | filled ${o.filled_qty} @ ${fmt(fill)} (planned ${fmt(idea.plan!.entry)}), stop and target live | NEXT: manage`);
        const off = Math.abs(fill - idea.plan!.entry) / idea.plan!.entry * 100;
        await this.notify(`✅ Stock desk (paper): bought ${o.filled_qty} ${idea.ticker} @ ${fmt(fill)}\nStop ${fmt(idea.plan!.stop)} · target ${fmt(idea.plan!.target)} are live with the broker`);
        if (off > this.cfg.maxFillSlipPct + this.cfg.maxChasePct) await this.killSwitch(`${idea.ticker} filled ${off.toFixed(2)}% away from the planned price`);
      } else if (over) {
        s.move(idea, "expired", "TRADER", `${idea.ticker} | limit order ${o.status}, not filled | NEXT: none`);
        await this.notify(`⚪ Stock desk (paper): ${idea.ticker} limit order ${o.status}, not filled (price ran above the limit ${fmt(idea.order!.limit)}). Nothing was bought.`);
      } else if (nyNow(new Date(idea.order!.placedAt)).date < today) {
        await this.alpaca.cancel(idea.order!.id).catch(() => {}); // left over from an earlier day (the desk was offline at the close)
      }
    }
  }

  async syncOrders() {
    const s = this.store;
    await this.syncEntries();
    const positions = await this.alpaca.positions();
    for (const idea of s.state.ideas.filter((i) => i.status === "filled")) {
      if (positions.some((p) => p.symbol === idea.ticker)) continue;
      // Position gone: find the sell that closed it (stop, target or time stop)
      const recent = await this.alpaca.orders("closed", new Date(Date.parse(idea.order?.filledAt ?? idea.created) - 60_000));
      const legs = recent.flatMap((o) => [o, ...(o.legs ?? [])]).filter((o: Order) => o.symbol === idea.ticker && o.side === "sell" && o.status === "filled");
      const exit = legs.sort((a, b) => String(b.filled_at).localeCompare(String(a.filled_at)))[0];
      const px = exit ? +(exit.filled_avg_price ?? 0) : NaN;
      const pnl = Number.isFinite(px) ? (px - (idea.order?.fillPrice ?? idea.plan!.entry)) * idea.plan!.shares : 0;
      const reason = !exit ? "closed (exit not found)" : exit.stop_price || exit.client_order_id?.startsWith("stop-") ? "stop" : exit.client_order_id?.startsWith("time-") ? "time stop" : "target";
      idea.result = { exitPrice: px, exitAt: exit?.filled_at ?? new Date().toISOString(), pnlUsd: pnl, reason };
      s.state.losingStreak = pnl < 0 ? s.state.losingStreak + 1 : 0;
      s.move(idea, "closed", "TRADER", `${idea.ticker} | closed at ${Number.isFinite(px) ? fmt(px) : "?"} (${reason})`, `${money(pnl)} (${reason})`, pnl < 0 ? "loss: review in the Sunday desk review" : undefined);
      await this.notify(`${pnl >= 0 ? "✅" : "🔻"} Stock desk (paper): ${idea.ticker} closed (${reason}) ${money(pnl)}`);
      if (s.state.losingStreak >= this.cfg.maxLosingStreak) await this.killSwitch(`${s.state.losingStreak} losing trades in a row`);
    }
    // Daily loss
    const acct = await this.alpaca.account();
    const dayPct = ((acct.equity - acct.last_equity) / acct.last_equity) * 100;
    if (dayPct <= -this.cfg.dailyLossPct) await this.killSwitch(`daily loss ${dayPct.toFixed(2)}% hit the ${this.cfg.dailyLossPct}% limit`);
    s.save();
  }

  // 3:45 PM ET: sell positions held for the maximum number of days (limit order a touch under the price)
  async timeStops() {
    const s = this.store;
    const positions = await this.alpaca.positions();
    const today = nyNow().date;
    for (const idea of s.state.ideas.filter((i) => i.status === "filled" && i.order?.filledAt)) {
      const pos = positions.find((p) => p.symbol === idea.ticker);
      if (!pos) continue;
      const days = await this.tradingDays(idea.order!.filledAt!.slice(0, 10), 30);
      const held = days.filter((d) => d <= today).length - 1;
      if (held < idea.plan!.maxHoldDays) continue;
      const limit = pos.current_price * 0.998;
      await this.alpaca.limitSellAll(idea.ticker, pos.qty, limit, `time-${idea.id}`);
      s.write("TRADER", idea, `${idea.ticker} | time stop: held ${held} days, limit sell ${pos.qty} @ ${fmt(limit)}`);
    }
  }

  // ---------- KILL SWITCH ----------
  async killSwitch(reason: string) {
    const s = this.store;
    if (s.state.kill) return;
    s.state.kill = { reason, at: new Date().toISOString() };
    s.state.paused = true;
    s.save();
    let done = "cancelled all orders and closed all positions";
    try {
      await this.alpaca.cancelAll();
      await this.alpaca.closeAll();
    } catch (e) {
      done = `FAILED to cancel/close: ${(e as Error).message}. Check the Alpaca paper account now`;
    }
    s.write("CHIEF", null, `KILL SWITCH: ${reason}. ${done}. Trader paused.`);
    await this.notify(`🛑 Stock desk KILL SWITCH: ${reason}.\nIt ${done}, and paused the Trader.\nSend /stockclear when it's sorted.`);
  }

  // ---------- CHIEF OF STAFF ----------
  async chiefBrief(kind: "morning brief" | "close report") {
    const s = this.store;
    const acct = await this.alpaca.account();
    const positions = await this.alpaca.positions();
    const today = nyNow().date;
    const rows = s.journal(400).filter((r) => String(r.TIME).slice(0, 10) >= new Date(Date.now() - DAY).toISOString().slice(0, 10));
    const days = await this.tradingDays(today, 6);
    const facts = {
      date: today,
      account: { equity: acct.equity, change_today_pct: +(((acct.equity - acct.last_equity) / acct.last_equity) * 100).toFixed(2), cash: acct.cash },
      positions: positions.map((p) => ({ ticker: p.symbol, qty: p.qty, entry: p.avg_entry_price, now: p.current_price, pnl: p.unrealized_pl })),
      approved_plans_waiting: s.state.ideas.filter((i) => i.status === "approved").map((i) => ({ ticker: i.ticker, entry: i.plan?.entry, stop: i.plan?.stop, target: i.plan?.target, score: i.analyst?.score })),
      fed_and_cpi_next_week: macroEventsOn(days),
      scout_top: s.state.ideas.filter((i) => i.scout && i.created.slice(0, 10) >= today).slice(-5).map((i) => ({ ticker: i.ticker, what: i.scout!.whatHappened, status: i.status })),
      journal_today: rows.slice(-40).map((r) => `${r.BOT}: ${r.TICKER} ${String(r.IDEA).slice(0, 160)}`),
      paused: s.state.paused,
      kill: s.state.kill,
      stage: "PAPER. The desk trades by itself: approved plans need nothing from the human, they wait for the Desk Signal BUY at the entry. The human approval gate only exists later, when live.",
      stops_at_broker: (await this.ensureStops(false).catch(() => ({ lines: ["couldn't check"] }))).lines,
      filled_today: s.state.ideas.filter((i) => i.order?.filledAt && nyNow(new Date(i.order.filledAt)).date === today).map((i) => ({ ticker: i.ticker, shares: i.plan?.shares, price: i.order!.fillPrice })),
      closed_today: s.state.ideas.filter((i) => i.result && nyNow(new Date(i.result.exitAt)).date === today).map((i) => ({ ticker: i.ticker, ...i.result })),
    };
    const text = await this.ai.brief(kind, facts);
    s.write("CHIEF", null, `${kind}: ${text.slice(0, 300)}`);
    await this.notify(`${kind === "morning brief" ? "🌅" : "🔔"} Stock desk ${kind}\n${text}`);
  }

  // Every night at 9 PM ET: re-test the day's open plans on fresh prices
  async nightlyStrategist() {
    const s = this.store;
    for (const idea of s.state.ideas.filter((i) => i.status === "approved" && i.plan)) {
      const bt = await this.universeBacktest({ stopAtr: idea.plan!.stopAtr, targetR: idea.plan!.targetR, maxHoldDays: idea.plan!.maxHoldDays }, idea.ticker);
      const g = gates(bt.main, bt.neighbours, this.cfg.minBacktestTrades);
      if (!g.pass) s.move(idea, "expired", "STRATEGIST", `${idea.ticker} | nightly re-test failed: ${g.checks.filter((c) => !c.pass).map((c) => c.label).join(", ")} | NEXT: none`);
    }
    s.write("STRATEGIST", null, "nightly re-test done");
  }

  // Sunday 6 PM ET: paper results vs the backtest. A strategy drifting below expectations gets paused.
  async sundayReview() {
    const s = this.store;
    const closed = s.state.ideas.filter((i) => i.status === "closed" && i.result);
    const pnl = closed.reduce((a, i) => a + i.result!.pnlUsd, 0);
    const wins = closed.filter((i) => i.result!.pnlUsd > 0).length;
    const rs = closed.map((i) => i.result!.pnlUsd / Math.max(1, i.plan!.riskUsd));
    const avgR = rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : 0;
    // What the backtests of the plans actually traded expected, on average
    const expR = closed.length ? closed.reduce((a, i) => a + (i.plan!.expectedR ?? 0), 0) / closed.length : 0;
    let drift = "";
    if (closed.length >= 10 && avgR < 0 && expR > 0) {
      s.state.paused = true;
      s.save();
      drift = `Paper results (${avgR.toFixed(2)}R a trade over ${closed.length} trades) are below the backtest (${expR.toFixed(2)}R): Trader PAUSED. Send /stockresume to restart.`;
    }
    const text = await this.ai.brief("Sunday desk review", {
      closed_trades: closed.length,
      wins,
      pnl_usd: +pnl.toFixed(2),
      average_result_in_R: +avgR.toFixed(2),
      backtest_average_R: +expR.toFixed(2),
      drift_action: drift || "none",
      rejected_this_week: s.state.ideas.filter((i) => i.status === "rejected" && Date.parse(i.created) > Date.now() - 7 * DAY).map((i) => ({ ticker: i.ticker, why: s.journal(2000).reverse().find((r) => r.ID === i.id)?.IDEA })).slice(0, 15),
      losing_streak: s.state.losingStreak,
    });
    s.write("CHIEF", null, `Sunday review: ${text.slice(0, 300)}`);
    await this.notify(`📋 Stock desk Sunday review\n${text}${drift ? `\n\n⏸ ${drift}` : ""}`);
  }

  // ---------- STOCK LAB (/stocklab): the Desk Signal plan template on the whole watchlist ----------
  // Every stop/target setting the Strategist may choose, over YEARS of prices, with Roan's three gates, vs holding SPY.
  async lab(years: number, progress?: (m: string) => Promise<void>): Promise<string> {
    const yrs = Math.max(3, Math.min(8, years));
    const syms = [...new Set([...this.cfg.watchlist, "SPY"])];
    await progress?.(`🧪 Stock lab: downloading ${yrs + 1} years of daily prices for ${syms.length} stocks…`);
    const data = await this.daily(syms, Math.round(yrs * 365 + 330));
    const to = Date.now(), from = to - yrs * 365 * DAY;
    const acct = { startUsd: 10_000, riskPct: this.cfg.riskPerTradePct, maxPositions: this.cfg.maxPositions, dailyLossPct: this.cfg.dailyLossPct, from, to, maxChasePct: this.cfg.maxChasePct };
    const costs = { feePct: this.cfg.feePct, slippagePct: this.cfg.slippagePct };
    const results: { r: PlanRules; bt: BtResult; pass: boolean; checks: string }[] = [];
    const grid: PlanRules[] = [];
    for (const stopAtr of [1.5, 2, 2.5, 3]) for (const targetR of [1.5, 2, 2.5, 3]) grid.push({ stopAtr, targetR, maxHoldDays: this.cfg.maxHoldDays });
    const all = new Map(grid.map((r) => [`${r.stopAtr}|${r.targetR}`, simulate(data, r, costs, acct)]));
    for (const r of grid) {
      const bt = all.get(`${r.stopAtr}|${r.targetR}`)!;
      const g = gates(bt, neighboursOf(r).map((n) => all.get(`${n.stopAtr}|${n.targetR}`)!), this.cfg.minBacktestTrades);
      results.push({ r, bt, pass: g.pass, checks: g.checks.filter((c) => !c.pass).map((c) => c.label).join(", ") });
    }
    const spy = data.SPY ?? [];
    const sIn = spy.filter((b) => b.t >= from);
    const spyPct = sIn.length > 1 ? ((sIn[sIn.length - 1].c / sIn[0].c - 1) * 100) : NaN;
    const passed = results.filter((x) => x.pass);
    const best = [...results].sort((a, b) => b.bt.pnlUsd - a.bt.pnlUsd);
    const line = (x: (typeof results)[number]) =>
      `${x.pass ? "✅" : "❌"} stop ${x.r.stopAtr}× ATR · target ${x.r.targetR}×: ${money(x.bt.pnlUsd)} (${x.bt.returnPct.toFixed(1)}%), ${x.bt.trades} trades, ${(x.bt.winRate * 100).toFixed(0)}% won, ` +
      `avg win ${x.bt.avgWinPct.toFixed(1)}% / loss ${x.bt.avgLossPct.toFixed(1)}%, max drop ${x.bt.maxDrawdownPct.toFixed(1)}%, latest year ${money(x.bt.latestYear.pnlUsd)}${x.pass ? "" : ` · fails: ${x.checks}`}`;
    const b0 = best[0]?.bt;
    return [
      `🧪 Stock lab: Roan's Desk Signal plan on ${Object.keys(data).length} US stocks/ETFs, ${yrs} years, $10,000 paper`,
      `Rules: buy the breakout above the 20-day high when the Desk Signal prints BUY (1.5× volume, RSI > 50, volatility filter), never chase > ${this.cfg.maxChasePct}%, 1% risk a trade, max ${this.cfg.maxPositions} positions, 2% daily loss limit, ${this.cfg.maxHoldDays}-day time stop. Costs: ${this.cfg.feePct}% FX each way (Trading 212) + ${this.cfg.slippagePct}% slippage. Data: ${this.alpaca.feed.toUpperCase()} feed${this.alpaca.feed === "iex" ? " (one exchange's volume)" : ""}.`,
      `Holding SPY over the same period: ${Number.isFinite(spyPct) ? `${spyPct >= 0 ? "+" : ""}${spyPct.toFixed(1)}%` : "?"}`,
      "",
      `Strategist's gates (30+ trades, works on the latest year, not one exact setting, profitable): ${passed.length} of ${results.length} settings pass`,
      ...best.slice(0, 8).map(line),
      "",
      b0 ? `Best setting by year: ${Object.entries(b0.byYear).map(([y, v]) => `${y} ${money(v.pnlUsd)} (${v.trades})`).join(" · ")}` : "",
      b0 ? `Worst losing streak ${b0.longestLosingStreak}; the 3-in-a-row kill switch would have fired ${b0.killSwitchStreaks} times.` : "",
      "Not in the backtest: earnings, Fed and CPI blackouts and the AI agents' judgement (the live desk trades fewer of these signals).",
    ].join("\n").slice(0, 3900);
  }

  // /stockwhy: where ideas stopped on the route, and how close each approved plan is to its Desk Signal
  async why(days = 3): Promise<string> {
    const s = this.store;
    const ny = nyNow();
    const f = funnel(s.journal(20_000), Date.now() - days * DAY);
    const c = f.counts;
    const out: string[] = [
      `🔎 Stock desk, last ${days} day${days === 1 ? "" : "s"} (${ny.hhmm} ET ${ny.weekday})`,
      `Trader: ${s.state.kill ? `🛑 KILL SWITCH (${s.state.kill.reason})` : s.state.paused ? "⏸ paused" : "running"}`,
      `Route: ${c.scouted} ideas → ${c.scored} scored 7+ → ${c.planned} passed the backtest → ${c.approved} approved by Risk → ${c.ordered} ordered → ${c.filled} filled`,
      `Scout: ${f.scoutFindings} findings sent on, "no signal" ${f.noSignal} times`,
    ];
    const ranToday = Object.entries(s.state.ran).filter(([, d]) => d === ny.date).map(([k]) => k.split("@")[0]);
    const tally = (name: string) => ranToday.filter((x) => x === name).length;
    out.push(`Ran today (ET): scout ${tally("scout")}, analyst ${tally("analyst")}, trader ${tally("trader")} times${ranToday.length ? "" : " (nothing yet: not a trading day, or before 6:30 AM ET)"}`);
    if (f.reasons.length) {
      out.push("", "Where ideas stopped:");
      for (const r of f.reasons.slice(0, 10)) out.push(`• ${r.why}: ${r.n} (${r.tickers.slice(0, 6).join(", ")}${r.tickers.length > 6 ? "…" : ""})`);
    }
    if (f.errors.length) {
      out.push("", "Problems logged:");
      for (const e of f.errors.slice(0, 5)) out.push(`• ${e.what} ×${e.n}`);
    }
    if (this.earnings.lastError) out.push("", `Earnings calendar: ${this.earnings.lastError.slice(0, 160)} (stocks are refused while dates are unknown; ETFs still trade). Adding ALPHAVANTAGE_KEY in Railway gives a backup.`);
    // Approved plans: what the Desk Signal still needs
    const waiting = s.state.ideas.filter((i) => i.status === "approved" && i.plan);
    if (waiting.length) {
      out.push("", "Approved, waiting for the Desk Signal:");
      const close = await this.sessionClose(ny.date);
      const open = ny.minutes >= t(9, 30) && ny.minutes < close;
      if (!open) out.push("(Market closed: volume is the last full session's.)");
      const elapsed = this.sessionElapsed(ny.minutes, close);
      for (const idea of waiting.slice(0, 8)) {
        try {
          const snap = await this.alpaca.snapshot(idea.ticker);
          const daily = (await this.daily([idea.ticker], 460))[idea.ticker] ?? [];
          if (!snap.today || daily.length < 230) {
            out.push(`• ${idea.ticker}: no price data yet`);
            continue;
          }
          const live = [...daily, { ...snap.today, c: snap.price }];
          const se = buildSeries(live), i = live.length - 1;
          const pace = snap.today.v / (se.vol20[i] * elapsed);
          const gap = ((se.high20[i] - snap.price) / snap.price) * 100;
          const needs = [
            snap.price > se.high20[i] ? "✓ above 20-day high" : `✗ ${gap.toFixed(1)}% below the 20-day high ${fmt(se.high20[i])}`,
            pace >= 1.5 ? `✓ volume ${pace.toFixed(1)}×` : `✗ volume ${pace.toFixed(1)}× (needs 1.5×)`,
            se.rsi14[i] > 50 ? `✓ RSI ${se.rsi14[i].toFixed(0)}` : `✗ RSI ${se.rsi14[i].toFixed(0)} (needs 50+)`,
            se.atrTop10[i] ? "✗ volatility filter on" : "✓ volatility normal",
          ];
          out.push(`• ${idea.ticker} at ${fmt(snap.price)}, entry ${fmt(idea.plan!.entry)}, valid to ${idea.plan!.validUntil}: ${needs.join(", ")}`);
        } catch (e) {
          out.push(`• ${idea.ticker}: couldn't check (${(e as Error).message.slice(0, 60)})`);
        }
      }
    } else out.push("", "No approved plans waiting for a signal.");
    return out.join("\n").slice(0, 3900);
  }

  // ---------- for Telegram ----------
  async status(): Promise<string> {
    const s = this.store;
    const [acct, positions] = await Promise.all([this.alpaca.account(), this.alpaca.positions()]);
    const by = (st: string) => s.state.ideas.filter((i) => i.status === st);
    const ny = nyNow();
    return [
      `📈 Stock desk (paper, Alpaca) · ${ny.hhmm} ET ${ny.weekday}`,
      `Account: $${acct.equity.toFixed(2)} (${(((acct.equity - acct.last_equity) / acct.last_equity) * 100).toFixed(2)}% today) · cash $${acct.cash.toFixed(2)}`,
      `Trader: ${s.state.kill ? `🛑 KILL SWITCH (${s.state.kill.reason})` : s.state.paused ? "⏸ paused" : "running"} · losing streak ${s.state.losingStreak}`,
      `Positions (${positions.length} of ${this.cfg.maxPositions}): ${positions.map((p) => `${p.symbol} ${p.qty} @ ${fmt(p.avg_entry_price)} now ${fmt(p.current_price)} (${money(p.unrealized_pl)})`).join(" · ") || "none"}`,
      `Approved, waiting for the Desk Signal: ${by("approved").map((i) => `${i.ticker} above ${fmt(i.plan!.entry)}`).join(", ") || "none"}`,
      `Orders working: ${by("ordered").map((i) => i.ticker).join(", ") || "none"}`,
      `On the route today: ${s.state.ideas.filter((i) => i.created.slice(0, 10) === new Date().toISOString().slice(0, 10)).length} ideas · rejected ${by("rejected").filter((i) => i.created.slice(0, 10) === new Date().toISOString().slice(0, 10)).length}`,
      `Last: ${this.lastNote} · data feed ${this.alpaca.feed.toUpperCase()}${this.earnings.lastError ? ` · earnings calendar: ${this.earnings.lastError.slice(0, 80)}` : ""}`,
      "",
      "/stockwhy · /stockjournal · /stockscan (run Scout now) · /stocklab · /stockpause · /stockresume",
    ].join("\n");
  }
}

function dedupe<T extends { ticker: string }>(xs: T[]): T[] {
  const m = new Map<string, T>();
  for (const x of xs) if (!m.has(x.ticker)) m.set(x.ticker, x);
  return [...m.values()];
}

export { isLeveragedName };
