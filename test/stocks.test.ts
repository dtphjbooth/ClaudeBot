// Stock desk (Roan's build), offline: fake Alpaca, fake AI answers, synthetic prices.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.ALPACA_KEY_ID = "k";
process.env.ALPACA_SECRET = "s";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadStockConfig } from "../src/stocks/config.js";
import { buildSeries, chartFacts, ribbon } from "../src/stocks/indicators.js";
import { simulate, gates, neighboursOf } from "../src/stocks/backtest.js";
import { riskCheck, correlation } from "../src/stocks/risk.js";
import { DeskStore, type Idea } from "../src/stocks/journal.js";
import { Earnings, macroEventsOn, isLeveragedName, isEtfName } from "../src/stocks/events.js";
import { StockDesk, nyNow } from "../src/stocks/desk.js";
import { Alpaca, type Bar } from "../src/stocks/alpaca.js";
import { funnel, stopReason } from "../src/stocks/why.js";

const cfg = { ...loadStockConfig(), watchlist: ["AAA", "BBB", "CCC", "SPY"] };
const DAY = 86_400_000;
let passed = 0;
const t = async (name: string, fn: () => unknown | Promise<unknown>) => {
  await fn();
  passed++;
  console.log(`✓ ${name}`);
};

// Synthetic daily bars: a steady uptrend with pauses and breakouts on rising volume
function trend(seed: number, n: number, endT = Date.now() - DAY, start = 100): Bar[] {
  let p = start, s = seed;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const phase = i % 30; // 20 quiet days of drift, then a 10-day push
    const drift = phase < 20 ? (rnd() - 0.5) * 0.006 - 0.0025 : 0.004 + rnd() * 0.006; // ease off while quiet, push up on breakouts (about +2% a month overall)
    const o = p;
    p = Math.max(5, p * (1 + drift));
    const hi = Math.max(o, p) * (1 + rnd() * 0.006), lo = Math.min(o, p) * (1 - rnd() * 0.006);
    out.push({ t: endT - (n - 1 - i) * DAY, o, h: hi, l: lo, c: p, v: phase >= 20 ? 3_000_000 : 1_000_000 + rnd() * 200_000 });
  }
  return out;
}

await t("Desk Signal: BUY on a breakout above the 20-bar high with 1.5x volume and RSI > 50; ribbon reads the trend", () => {
  const bars = trend(1, 400);
  const s = buildSeries(bars);
  const buys = s.buy.map((b, i) => (b ? i : -1)).filter((i) => i >= 0);
  assert.ok(buys.length > 3, `some BUYs (${buys.length})`);
  for (const i of buys) assert.ok(bars[i].c > s.high20[i] && bars[i].v >= 1.5 * s.vol20[i] && s.rsi14[i] > 50 && !s.atrTop10[i]);
  const up = buildSeries(Array.from({ length: 300 }, (_, i) => ({ t: i * DAY, o: 100 + i, h: 101 + i, l: 99 + i, c: 100.5 + i, v: 1e6 })));
  assert.equal(ribbon(up, 299), "bullish");
  const down = buildSeries(Array.from({ length: 300 }, (_, i) => ({ t: i * DAY, o: 400 - i, h: 401 - i, l: 399 - i, c: 399.5 - i, v: 1e6 })));
  assert.equal(ribbon(down, 299), "bearish");
});

await t("Desk Signal filter: no signals when ATR(14) is in its top 10% of the last 100 bars", () => {
  const bars = trend(2, 300);
  // A wild breakout day: huge range lifts ATR into its top 10%
  const last = bars[bars.length - 1];
  bars.push({ t: last.t + DAY, o: last.c, h: last.c * 1.25, l: last.c * 0.92, c: last.c * 1.2, v: 9_000_000 });
  bars.push({ t: last.t + 2 * DAY, o: last.c * 1.2, h: last.c * 1.4, l: last.c * 1.1, c: last.c * 1.38, v: 9_000_000 });
  const s = buildSeries(bars), i = bars.length - 1;
  assert.equal(s.atrTop10[i], true);
  assert.equal(s.buy[i], false, "filtered");
});

await t("Chart facts: everything the Chart Analyst reads, or an honest 'not enough history'", () => {
  const f = chartFacts(trend(3, 400), trend(4, 300));
  assert.ok(f.ok && typeof f.daily_trend === "string" && f.sma200 !== null && "desk_signal_today" in f && f.last_swing_low !== undefined);
  const short = chartFacts(trend(3, 100), undefined);
  assert.equal(short.ok, false);
});

await t("Backtest: buys the breakout level the same day, never chases a gap, stops/targets/time stop, costs included", () => {
  const data = { AAA: trend(5, 1300), BBB: trend(6, 1300, Date.now() - DAY, 50) };
  const opts = { startUsd: 10_000, riskPct: 1, maxPositions: 5, dailyLossPct: 2, from: Date.now() - 3 * 365 * DAY, to: Date.now(), maxChasePct: 0.5 };
  const r = simulate(data, { stopAtr: 2, targetR: 2, maxHoldDays: 10 }, { feePct: 0.15, slippagePct: 0.05 }, opts);
  assert.ok(r.trades > 5, `${r.trades} trades`);
  for (const x of r.list) {
    assert.ok(["stop", "target", "time", "end of test"].includes(x.reason));
    assert.ok(Math.abs(x.r) < 5, "results sized to ~1% risk");
  }
  // A gap open more than 0.5% over the breakout level is skipped
  const s = buildSeries(data.AAA);
  const gapDays = data.AAA.map((b, i) => (s.buy[i] && b.o > s.high20[i] * 1.005 ? new Date(b.t).toISOString().slice(0, 10) : null)).filter(Boolean);
  for (const d of gapDays) assert.ok(!r.list.some((x) => x.symbol === "AAA" && x.entryDay === d), `no chase on ${d}`);
  const costless = simulate(data, { stopAtr: 2, targetR: 2, maxHoldDays: 10 }, { feePct: 0, slippagePct: 0 }, opts);
  assert.ok(costless.pnlUsd > r.pnlUsd, "fees and slippage cost money");
});

await t("Strategist gates: 30+ trades, latest year, not one exact setting, profitable", () => {
  const base = { trades: 40, wins: 20, winRate: 0.5, avgWinPct: 3, avgLossPct: -2, pnlUsd: 500, returnPct: 5, maxDrawdownPct: 4, longestLosingStreak: 3, killSwitchStreaks: 1, latestYear: { trades: 12, pnlUsd: 100, winRate: 0.5 }, byYear: {}, list: [] };
  const n = (p: number) => ({ ...base, pnlUsd: p });
  assert.equal(gates(base, [n(10), n(20), n(-5)], 30).pass, true);
  assert.equal(gates({ ...base, trades: 20 }, [n(10), n(20)], 30).pass, false);
  assert.equal(gates({ ...base, latestYear: { trades: 10, pnlUsd: -1, winRate: 0.3 } }, [n(10), n(20)], 30).pass, false);
  assert.equal(gates(base, [n(-10), n(-20), n(5)], 30).pass, false, "only works with one exact setting");
  assert.deepEqual(neighboursOf({ stopAtr: 2, targetR: 2, maxHoldDays: 10 }).map((r) => `${r.stopAtr}/${r.targetR}`).sort(), ["1.5/2", "2.5/2", "2/1.5", "2/2.5"]);
});

await t("Events: Fed decision and CPI days 2027; leveraged/inverse funds and ETFs recognised", () => {
  assert.deepEqual(macroEventsOn(["2027-01-12", "2027-01-13", "2027-01-27"]).map((e) => e.what), ["CPI release", "Fed decision (FOMC)"]);
  assert.ok(isLeveragedName("ProShares UltraPro QQQ") && isLeveragedName("Direxion Daily Semiconductor Bull 3X Shares"));
  assert.ok(!isLeveragedName("Apple Inc.") && isEtfName("SPDR S&P 500 ETF Trust"));
});

await t("Earnings calendar: Nasdaq first; a day that couldn't be loaded makes the answer 'unknown', never 'clear'", async () => {
  const today = new Date("2027-02-01T12:00:00Z"); // a Monday
  const ok = new Earnings("", (async (url: string) => ({ ok: true, json: async () => ({ data: { rows: url.includes("2027-02-03") ? [{ symbol: "AAA" }] : [] } }) })) as any);
  await ok.refresh(today);
  assert.deepEqual(ok.reportsWithin("AAA", ["2027-02-01", "2027-02-02", "2027-02-03"]), { status: "reports", day: "2027-02-03" });
  assert.equal(ok.reportsWithin("BBB", ["2027-02-01", "2027-02-02"]).status, "clear");
  const broken = new Earnings("", (async () => ({ ok: false, status: 403 })) as any);
  await broken.refresh(today);
  assert.equal(broken.reportsWithin("BBB", ["2027-02-01"]).status, "unknown");
});

// Risk Officer
const plan = (over: Partial<NonNullable<Idea["plan"]>> = {}): Idea => ({
  id: "AAA-1", ticker: "AAA", created: new Date().toISOString(), status: "planned",
  plan: { entry: 100, stop: 96, target: 108, shares: 25, riskUsd: 100, stopAtr: 2, targetR: 2, maxHoldDays: 10, rationale: "", backtest: "", expectedR: 0.2, validUntil: "2099-01-01", ...over },
});
const ctx = (over: any = {}) => ({
  account: { equity: 10_000, last_equity: 10_000, cash: 10_000, status: "ACTIVE" },
  positions: [], pendingBuys: [], openRisk: [], assetName: "AAA Corp", tradable: true, price: 99.5,
  bars: { AAA: trend(7, 300) }, nextTradingDays: ["2027-02-01", "2027-02-02", "2027-02-03", "2027-02-04", "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12", "2027-02-16", "2027-02-17"],
  earnings: { status: "clear" }, ...over,
});

await t("Risk Officer approves a clean plan and stamps the time", () => {
  const v = riskCheck(plan(), ctx(), cfg);
  assert.ok(v.approved, v.rule);
  assert.ok(v.stampedAt && v.notes.some((n) => n.includes("no earnings")));
});

await t("Risk Officer vetoes, naming the exact rule", () => {
  const cases: [string, Idea, any, RegExp][] = [
    ["penny stock", plan(), { price: 3 }, /penny/],
    ["leveraged fund", plan(), { assetName: "Direxion Daily Bull 3X" }, /leverage/],
    ["more than 1% risk", plan({ shares: 30 }), {}, /max 1% per trade/],
    ["not enough cash (no leverage)", plan(), { account: { equity: 10_000, last_equity: 10_000, cash: 1_000, status: "ACTIVE" } }, /cash free/],
    ["5 positions already", plan(), { positions: ["P1", "P2", "P3", "P4", "P5"].map((s) => ({ symbol: s, qty: 1, avg_entry_price: 1, current_price: 1, unrealized_pl: 0 })) }, /max 5 open positions/],
    ["2% daily loss", plan({ shares: 20 }), { account: { equity: 9_790, last_equity: 10_000, cash: 9_790, status: "ACTIVE" } }, /daily loss/],
    ["earnings in the hold", plan(), { earnings: { status: "reports", day: "2027-02-04" } }, /into earnings/],
    ["earnings date unknown", plan(), { earnings: { status: "unknown" } }, /HONESTY/],
    ["Fed/CPI tomorrow", plan(), { nextTradingDays: ["2027-01-12", "2027-01-13", "2027-01-14"] }, /Fed or CPI/],
    ["skipped step", { ...plan(), status: "scored" as const }, {}, /ROUTE/],
  ];
  for (const [name, idea, over, re] of cases) {
    const v = riskCheck(idea, ctx(over), cfg);
    assert.equal(v.approved, false, name);
    assert.match(v.rule!, re, `${name}: ${v.rule}`);
  }
  // Correlation: a near-copy of an open position is the same bet
  const a = trend(8, 200), b = a.map((x) => ({ ...x, c: x.c * 2, o: x.o * 2, h: x.h * 2, l: x.l * 2 }));
  assert.ok((correlation(a, b) ?? 0) > 0.99);
  const v = riskCheck(plan(), ctx({ positions: [{ symbol: "BBB", qty: 1, avg_entry_price: 1, current_price: 1, unrealized_pl: 0 }], bars: { AAA: a, BBB: b } }), cfg);
  assert.match(v.rule!, /correlation/);
  // An ETF has no earnings to wait for
  assert.ok(riskCheck(plan(), ctx({ assetName: "SPDR S&P 500 ETF Trust", earnings: { status: "unknown" } }), cfg).approved);
});

await t("The route: an idea can't skip a step; every step writes a Trade Journal row with Roan's columns", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
  const st = new DeskStore(dir);
  const idea = st.newIdea("AAA");
  assert.throws(() => st.move(idea, "approved", "RISK OFFICER", "x"), /skip a step/);
  st.move(idea, "scored", "CHART ANALYST", "score 8");
  const rows = st.journal();
  assert.deepEqual(Object.keys(rows[0]).slice(0, 14), ["TIME", "BOT", "TICKER", "IDEA", "SOURCE", "SCORE", "ENTRY", "STOP", "TARGET", "SIZE", "RISK CHECK", "STATUS", "RESULT", "LESSON"]);
  assert.match(st.journalCsv().split("\n")[0], /^TIME,BOT,TICKER,IDEA/);
});

await t("Schedule (New York time): 6:30 Scout, 7:30 brief, 8:30 Analyst, Trader every 15 min, 4:15 review, 4:30 report, 9 PM Strategist, Sunday review", () => {
  const at = (h: number, m: number, day = "Tue", trading = true) => StockDesk.due(h * 60 + m, day, trading).map((x) => x.split("@")[0]);
  assert.deepEqual(at(6, 30), ["scout"]);
  assert.deepEqual(at(7, 31), ["brief"]);
  assert.deepEqual(at(8, 30), ["analyst"]);
  assert.ok(at(10, 0).includes("scout") && at(10, 0).includes("trader"));
  assert.ok(at(10, 30).includes("analyst"));
  assert.deepEqual(at(16, 15), ["review"]);
  assert.deepEqual(at(16, 36), ["report"], "the 4:15 review's catch-up window has passed");
  assert.deepEqual(at(21, 0), ["nightly"]);
  assert.deepEqual(at(12, 0, "Sat", false), []);
  assert.deepEqual(at(18, 0, "Sun", false), ["sunday"]);
  // Early close (1 PM, e.g. Christmas Eve): no trader runs after the bell (a stale SPY price would trip the kill switch)
  const early = (h: number, m: number) => StockDesk.due(h * 60 + m, "Thu", true, 13 * 60).map((x) => x.split("@")[0]);
  assert.ok(early(12, 45).includes("trader"));
  assert.deepEqual(early(12, 45).filter((x) => x === "timestops"), ["timestops"]);
  assert.ok(!early(13, 15).includes("trader") && !early(14, 0).includes("trader") && !early(15, 30).includes("scout"));
  assert.deepEqual(early(13, 15), ["review"]);
  assert.ok(early(13, 30).includes("report"));
  assert.match(nyNow(new Date("2027-07-01T14:00:00Z")).hhmm, /^10:00$/, "summer time");
  assert.match(nyNow(new Date("2027-01-04T14:00:00Z")).hhmm, /^09:00$/, "winter time");
});

// Whole route with fakes: Scout -> Chart Analyst -> Strategist -> Risk Officer -> Trader -> fill -> stop -> kill switch
await t("Full route: Scout finds AAA, Analyst scores 8, Strategist plans and backtests, Risk Officer approves, Trader buys on the Desk Signal, the stop closes it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
  const store = new DeskStore(dir);
  const today = nyNow().date;
  const days: string[] = [];
  for (let k = 0; days.length < 40; k++) {
    const d = new Date(Date.now() + k * DAY).toISOString().slice(0, 10);
    if (![0, 6].includes(new Date(d + "T12:00:00Z").getUTCDay())) days.push(d);
  }
  const hist: Record<string, Bar[]> = { AAA: trend(11, 1500), BBB: trend(12, 1500, Date.now() - DAY, 40), CCC: trend(13, 1500, Date.now() - DAY, 70), SPY: trend(14, 1500, Date.now() - DAY, 400) };
  const sent: string[] = [], calls: string[] = [];
  let orderStatus = "new";
  let positions: any[] = [];
  const lastA = hist.AAA[hist.AAA.length - 1];
  const sA = buildSeries(hist.AAA);
  let level = sA.high20[hist.AAA.length - 1]; // replaced by the plan's own entry once the Strategist has written it
  const fake: any = {
    feed: "iex",
    async bars(syms: string[]) { return Object.fromEntries(syms.filter((s) => hist[s]).map((s) => [s, hist[s]])); },
    async calendar() { return days.map((date) => ({ date, open: "09:30", close: "16:00" })); },
    async movers() { return { gainers: [{ symbol: "AAA", percent_change: 4.2, price: lastA.c }], losers: [] }; },
    async mostActives() { return []; },
    async news() { return [{ id: 7, headline: "AAA wins a big contract", summary: "", source: "benzinga", url: "", symbols: ["AAA"], time: new Date().toISOString() }]; },
    async account() { return { equity: 10_000, last_equity: 10_000, cash: 10_000, status: "ACTIVE" }; },
    async positions() { return positions; },
    async orders(status: string) { return status === "closed" ? ["AAA", "BBB"].map((symbol) => ({ symbol, side: "sell", status: "filled", filled_avg_price: String(level * 0.95), stop_price: String(level * 0.95), filled_at: new Date().toISOString(), client_order_id: "leg" })) : []; },
    async order() { return { status: orderStatus, filled_avg_price: String(level), filled_qty: "10", filled_at: new Date().toISOString() }; },
    async asset() { return { symbol: "AAA", name: "AAA Corp", tradable: true, status: "active", exchange: "NASDAQ", class: "us_equity" }; },
    async snapshot(sym: string) {
      // Today's bar: breaking out above the level on heavy volume, within 0.5% of the planned entry
      // (an ordinary-sized day: a wild one would trip the volatility filter, which is tested separately)
      return { price: sym === "SPY" ? 500 : level * 1.002, tradeTime: new Date().toISOString(), today: { t: Date.now(), o: level * 0.999, h: level * 1.0025, l: level * 0.998, c: level * 1.002, v: 5_000_000 }, prev: null };
    },
    async limitBracketBuy(p: any) { calls.push(`buy ${p.symbol} ${p.qty} @ ${p.limit.toFixed(2)} stop ${p.stop.toFixed(2)} target ${p.target.toFixed(2)} id ${p.clientId}`); return { id: "o1" }; },
    async cancelAll() { calls.push("cancelAll"); },
    async closeAll() { calls.push("closeAll"); },
  };
  const ai: any = {
    async scout() { return { no_signal: false, findings: [{ ticker: "AAA", what_happened: "won a contract", source: "news:7", why_it_matters: "fresh demand", likelihood: 0.8 }, { ticker: "ZZZZ", what_happened: "made up", source: "news:999", why_it_matters: "x", likelihood: 0.9 }] }; },
    async analyse() { return { score: 8, line1: "uptrend on daily and 4h", line2: "above 50/200", line3: "volume rising", broken_chart: false }; },
    async plan() { return { stop_atr_multiple: 2, target_multiple: 2, rationale: "normal volatility" }; },
    async brief() { return "brief"; },
  };
  const earnings = new Earnings("", (async () => ({ ok: true, json: async () => ({ data: { rows: [] } }) })) as any);
  const desk = new StockDesk({ ...cfg, minBacktestTrades: 5, minAvgDollarVolume: 1 }, fake, ai, store, earnings, async (m) => void sent.push(m));
  // The Strategist's backtest has to pass on this synthetic data; if it doesn't, the route stops at the Strategist (also correct)
  await desk.scoutRun();
  const idea = store.state.ideas.find((i) => i.ticker === "AAA")!;
  assert.ok(idea, "Scout's AAA reached the desk");
  assert.ok(!store.state.ideas.some((i) => i.ticker === "ZZZZ"), "a finding with a made-up source is dropped");
  assert.equal(idea.scout!.source, "benzinga news:7");
  assert.equal(idea.analyst!.score, 8);
  assert.equal(idea.status, "approved", JSON.stringify(store.journal().slice(-1)));
  assert.match(idea.risk!.stampedAt, /T/);
  // Trader: Desk Signal BUY now, within 0.5% of the planned entry -> limit bracket order
  const ny = nyNow();
  level = idea.plan!.entry;
  (desk as any).daily = async (syms: string[]) => Object.fromEntries(syms.map((s) => [s, hist[s]]));
  idea.plan!.validUntil = "2099-01-01";
  await desk.traderRun();
  assert.equal(idea.status, "ordered", `${ny.hhmm}: ${JSON.stringify(store.journal().slice(-2))}`);
  assert.match(calls[0], /^buy AAA \d+ @ .* stop .* target .* id AAA-/);
  // The order fills at the plan, then the stop leg closes it
  orderStatus = "filled";
  positions = [{ symbol: "AAA", qty: 10, avg_entry_price: level, current_price: level, unrealized_pl: 0 }];
  await desk.syncOrders();
  assert.equal(idea.status, "filled");
  positions = [];
  await desk.syncOrders();
  assert.equal(idea.status, "closed");
  assert.equal(idea.result!.reason, "stop");
  assert.ok(idea.result!.pnlUsd < 0);
  assert.equal(store.state.losingStreak, 1);
  // Kill switch: 3 losers in a row cancels everything, closes everything, pauses the Trader
  store.state.losingStreak = 2;
  const idea2 = store.newIdea("BBB");
  Object.assign(idea2, { status: "filled", plan: idea.plan, order: { ...idea.order, filledAt: new Date().toISOString() } });
  await desk.syncOrders();
  assert.ok(calls.includes("cancelAll") && calls.includes("closeAll"));
  assert.ok(store.state.paused && store.state.kill?.reason.includes("3 losing trades"));
  assert.ok(sent.some((m) => m.includes("KILL SWITCH")));
});

await t("Trader doesn't chase: price more than 0.5% past the entry sends the plan back to the Strategist", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
  const store = new DeskStore(dir);
  const hist = trend(21, 400);
  const idea = store.newIdea("AAA");
  Object.assign(idea, { status: "approved", risk: { approved: true, notes: [], stampedAt: "x" }, plan: { entry: 100, stop: 96, target: 108, shares: 10, riskUsd: 40, stopAtr: 2, targetR: 2, maxHoldDays: 10, rationale: "", backtest: "", expectedR: 0, validUntil: "2099-01-01" }, analyst: { score: 8, reasons: [], facts: {} } });
  const fake: any = {
    feed: "iex",
    async snapshot(sym: string) { return { price: sym === "SPY" ? 500 : 101, tradeTime: new Date().toISOString(), today: { t: Date.now(), o: 100, h: 101, l: 99, c: 101, v: 1 }, prev: null }; },
    async orders() { return []; }, async positions() { return []; },
    async account() { return { equity: 10_000, last_equity: 10_000, cash: 10_000, status: "ACTIVE" }; },
    async limitBracketBuy() { throw new Error("must not buy"); },
  };
  const desk = new StockDesk(cfg, fake, {} as any, store, new Earnings("", (async () => ({ ok: false })) as any), async () => {});
  (desk as any).daily = async () => ({ AAA: hist });
  (desk as any).strategistReplan = async () => {};
  await desk.traderRun();
  assert.equal(idea.status, "returned");
  assert.match(store.journal().slice(-1)[0].IDEA, /not chasing/);
});

await t("Stops outlive the day: GTC bracket; a missing stop is put back, never doubled; part fills and unfilled entries handled", async () => {
  // What is actually sent to Alpaca
  const bodies: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => (bodies.push(JSON.parse(init.body)), new Response(JSON.stringify({ id: "x" }), { status: 200 }))) as any;
  try {
    const api = new Alpaca("k", "s");
    await api.limitBracketBuy({ symbol: "MA", qty: 41, limit: 685.52, stop: 657.99, target: 730.35, clientId: "a" });
    await api.protect({ symbol: "MA", qty: 41, stop: 657.99, target: 730.35, clientId: "b" });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(bodies[0].time_in_force, "gtc", "a day bracket's stop expires at the first close");
  assert.deepEqual([bodies[1].order_class, bodies[1].time_in_force, bodies[1].side, bodies[1].stop_loss.stop_price], ["oco", "gtc", "sell", "657.99"]);

  const store = new DeskStore(fs.mkdtempSync(path.join(os.tmpdir(), "desk-")));
  const plan = { entry: 682.11, stop: 657.99, target: 730.35, shares: 41, riskUsd: 989, stopAtr: 2, targetR: 2, maxHoldDays: 10, rationale: "", backtest: "", expectedR: 0, validUntil: "2099-01-01" };
  const idea = store.newIdea("MA");
  Object.assign(idea, { status: "filled", plan, order: { id: "e1", clientId: "c", placedAt: new Date().toISOString(), limit: 685, fillPrice: 684.56, filledAt: new Date().toISOString() } });
  const calls: string[] = [], sent: string[] = [];
  let price = 676.52, open: any[] = [], legs: any[] = [{ symbol: "MA", side: "sell", stop_price: "657.99", status: "expired" }], entry: any = null;
  const fake: any = {
    async positions() { return [{ symbol: "MA", qty: 41, avg_entry_price: 684.56, current_price: price, unrealized_pl: 0 }]; },
    async orders() { return open; },
    async order() { return entry ?? { status: "filled", filled_qty: "41", legs }; },
    async protect(p: any) { calls.push(`protect ${p.qty} ${p.stop} ${p.target}`); open = [{ symbol: "MA", side: "sell", status: "new", stop_price: null, legs: [{ symbol: "MA", side: "sell", status: "held", stop_price: String(p.stop) }] }]; },
    async limitSellAll(_s: string, q: number) { calls.push(`sell ${q}`); },
    async cancel(id: string) { calls.push(`cancel ${id}`); entry = { status: "canceled", filled_qty: "5", filled_avg_price: "100" }; },
  };
  const desk = new StockDesk(cfg, fake, {} as any, store, new Earnings("", fetch), async (m) => void sent.push(m));
  assert.deepEqual((await desk.ensureStops(true)).missing, []);
  assert.deepEqual(calls, ["protect 41 657.99 730.35"]);
  await desk.ensureStops(true);
  assert.equal(calls.length, 1, "a resting stop isn't doubled");
  open = []; legs = [{ symbol: "MA", side: "sell", stop_price: "657.99", status: "new" }];
  await desk.ensureStops(true);
  assert.equal(calls.length, 1, "the entry's own live leg counts");
  legs = []; price = 650;
  assert.equal((await desk.ensureStops(false)).missing.length, 1, "through the stop with the market closed: warn");
  await desk.ensureStops(true);
  assert.equal(calls[1], "sell 41");
  open = [{ symbol: "MA", side: "sell", status: "new", stop_price: null, client_order_id: "time-x" }];
  await desk.ensureStops(true);
  assert.equal(calls.length, 2, "a working time-stop sell is left alone");
  // After the close: an entry still working is cancelled; the 5 shares that did fill are kept, at that size
  const b = store.newIdea("BB");
  Object.assign(b, { status: "ordered", plan: { ...plan, entry: 100 }, order: { id: "e2", clientId: "d", placedAt: new Date().toISOString(), limit: 100.5 } });
  entry = { status: "partially_filled", filled_qty: "5" };
  await (desk as any).cancelUnfilledEntries();
  assert.ok(calls.includes("cancel e2"));
  assert.equal(b.status, "filled");
  assert.equal(b.plan!.shares, 5);
});

await t("Kill switch on stale prices: SPY not updating during the session", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
  const store = new DeskStore(dir);
  const calls: string[] = [];
  const fake: any = { async snapshot() { return { price: 500, tradeTime: new Date(Date.now() - 3_600_000).toISOString(), today: null, prev: null }; }, async cancelAll() { calls.push("c"); }, async closeAll() { calls.push("x"); } };
  const desk = new StockDesk(cfg, fake, {} as any, store, new Earnings("", fetch), async () => {});
  await desk.traderRun();
  assert.match(store.state.kill!.reason, /prices stopped updating/);
  assert.deepEqual(calls, ["c", "x"]);
});

await t("/stockwhy funnel: counts how far ideas got and groups why they stopped", async () => {
  const now = new Date().toISOString();
  const row = (BOT: string, TICKER: string, STATUS: string, IDEA: string, ID = `${TICKER}-1`) => ({ TIME: now, BOT, TICKER, STATUS, IDEA, ID });
  const rows = [
    row("SCOUT", "", "", "no signal", ""),
    row("SCOUT", "AAA", "scouted", "AAA | news"),
    row("CHART ANALYST", "AAA", "rejected", "AAA | score 5/10: weak / x / y | NEXT: none"),
    row("CHART ANALYST", "BBB", "scored", "BBB | score 8/10: a / b / c | NEXT: Strategist"),
    row("STRATEGIST", "BBB", "rejected", "BBB | plan rejected: works on the latest year | Backtest ... | NEXT: logged"),
    row("RISK OFFICER", "CCC", "rejected", "CCC | REJECTED: HONESTY: earnings date for CCC unknown (calendar unavailable), can't confirm it's clear | NEXT: none"),
    row("RISK OFFICER", "DDD", "approved", "DDD | APPROVED"),
    row("TRADER", "DDD", "expired", "DDD | the Desk Signal didn't fire before 2026-12-20 | NEXT: none"),
    row("CHIEF", "", "", "trader failed: HTTP 500"),
    row("CHIEF", "", "", "morning brief: MORNING BRIEF. No errors, nothing failed, kill switch not triggered", ""),
    { TIME: new Date(Date.now() - 10 * DAY).toISOString(), BOT: "CHART ANALYST", TICKER: "OLD", STATUS: "rejected", IDEA: "OLD | score 2/10", ID: "OLD-1" },
  ];
  const f = funnel(rows, Date.now() - 3 * DAY);
  assert.equal(f.counts.scored, 3); // BBB, CCC, DDD (AAA scored under 7)
  assert.equal(f.counts.planned, 2); // CCC (reached Risk) and DDD
  assert.equal(f.counts.approved, 1);
  assert.equal(f.counts.ordered, 0);
  assert.equal(f.noSignal, 1);
  const whys = f.reasons.map((r) => r.why);
  assert.ok(whys.includes("Chart Analyst: score 5/10 (needs 7+)"));
  assert.ok(whys.includes("Strategist backtest: works on the latest year"));
  assert.ok(whys.includes("Risk Officer: earnings date unknown (calendar unavailable)"));
  assert.ok(whys.includes("Trader: approved, but no Desk Signal BUY before the plan expired"));
  assert.ok(!whys.some((w) => w.includes("2/10")), "old rows are outside the window");
  assert.equal(f.errors.length, 1);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
  const store = new DeskStore(dir);
  const a = store.newIdea("META");
  a.analyst = { score: 5, reasons: [], facts: {} };
  store.move(a, "rejected", "CHART ANALYST", "META | score 5/10");
  const b = store.newIdea("GE");
  store.move(b, "rejected", "CHART ANALYST", "GE | can't read");
  assert.deepEqual([...store.chartRejectedToday()], ["META"], "only charts actually scored and turned down today are skipped");
  assert.equal(store.chartRejectedToday("2000-01-01").size, 0);
  assert.equal(stopReason({ TIME: now, BOT: "TRADER", TICKER: "X", STATUS: "returned", IDEA: "" }), "Trader: price ran past the entry (not chasing), sent back to the Strategist");
});

console.log(`\nAll ${passed} stock desk tests passed`);
