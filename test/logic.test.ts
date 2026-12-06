// Offline tests of the decision chain: indicators -> triggers -> policy -> risk. No network needed.
process.env.ANTHROPIC_API_KEY ??= "test";
process.env.APPROVAL_MODE = "off";
// These tests check the original rules; pin the settings they were written for (new defaults are tested separately)
Object.assign(process.env, { REGIME_FILTER: "false", DIP_BUYS: "true", EXIT_CONFIRM_BARS: "1", EXIT_MODE: "fixed", CANDLE_INTERVAL: "1m" });
process.env.TRADING_MODE = "paper";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { buildSnapshot, type Candle } from "../src/market.js";
import { checkTriggers, exitLevels, isReentry } from "../src/triggers.js";
import { decide } from "../src/policy.js";
import { checkRisk, recordClose, dailyLimitUsd } from "../src/risk.js";
import type { BotState } from "../src/state.js";
import type { Verdict } from "../src/judge.js";

const cfg = loadConfig();
let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log("✓", name);
};

function series(prices: number[], volLast = 1): Candle[] {
  const now = Date.now() - 1000;
  return prices.map((p, i) => ({
    openTime: now - (prices.length - i) * 60_000,
    open: p,
    high: p * 1.0005,
    low: p * 0.9995,
    close: p,
    volume: i === prices.length - 1 ? 100 * volLast : 100,
    closeTime: now - (prices.length - i - 1) * 60_000,
  }));
}
// Calm wobble around 3000 for 280 bars, then a breakout bar
const calm = Array.from({ length: 280 }, (_, i) => 3000 + Math.sin(i / 3) * 3);
const breakout = series([...calm, 3020], 3);
const flat = series([...calm, 3000.5], 1);

const st = (): BotState => ({
  positions: [], day: new Date().toISOString().slice(0, 10), realizedPnlTodayUsd: 0, tradesToday: 0,
  consecutiveLosses: 0, lastTradeAt: 0, lastAiCallAt: {}, haltedReason: null, paused: false,
  paper: { quoteBalance: 500, holdings: {} }, pinnedModel: null,
});
const goodBuy: Verdict = { regime: "trending_up", buying_pressure_building: 0.8, setup_score: 3, trend_exhausted: 0.2, action: "buy", action_confidence: 0.8, data_problem: 0.05, reasons: {} };

t("breakout on 3x volume triggers an entry candidate", () => {
  assert.equal(checkTriggers(buildSnapshot("X", breakout), null, cfg).kind, "entry_candidate");
});
t("quiet market triggers nothing", () => {
  assert.equal(checkTriggers(buildSnapshot("X", flat), null, cfg).kind, "none");
});
t("stop loss is a hard exit with no AI vote", () => {
  const pos = { asset: "ETH", entryPrice: 3100, peakPrice: 3100, baseAmount: 0.01, costUsd: 31, openedAt: "" };
  const trig = checkTriggers(buildSnapshot("X", flat), pos, cfg);
  assert.equal(trig.kind, "hard_exit");
  assert.equal(decide(trig, null, cfg).action, "sell");
});
t("entry needs the AI: no answer means hold", () => {
  assert.equal(decide({ kind: "entry_candidate", reason: "" }, null, cfg).action, "hold");
});
t("confident trending verdict passes policy", () => {
  assert.equal(decide({ kind: "entry_candidate", reason: "" }, goodBuy, cfg).action, "buy");
});
t("low confidence is held; ranging is held unless it's a breakout", () => {
  assert.equal(decide({ kind: "entry_candidate", reason: "" }, { ...goodBuy, action_confidence: 0.5 }, cfg).action, "hold");
  assert.equal(decide({ kind: "entry_candidate", reason: "momentum" }, { ...goodBuy, regime: "ranging" }, cfg).action, "hold");
  assert.equal(decide({ kind: "entry_candidate", reason: "breakout above 20-bar high" }, { ...goodBuy, regime: "ranging" }, cfg).action, "buy");
  assert.equal(decide({ kind: "entry_candidate", reason: "breakout" }, { ...goodBuy, regime: "chaotic" }, cfg).action, "hold");
});
t("breakout on 1.3x volume now triggers", () => {
  const b = series([...calm, 3020], 1.3);
  assert.equal(checkTriggers(buildSnapshot("X", b), null, cfg).kind, "entry_candidate");
});
t("AI down on an exit signal flattens to safety", () => {
  assert.equal(decide({ kind: "exit_candidate", reason: "" }, null, cfg).action, "sell");
});

const snap = buildSnapshot("X", breakout);
const prop = { side: "buy" as const, usdValue: 50, quotedPrice: snap.price, gasUsd: 0.02, feePct: 0.05, isProtectiveExit: false };
t("normal trade passes risk", () => assert.deepEqual(checkRisk(prop, st(), snap, cfg), { ok: true }));
t("trade above MAX_TRADE_USD is vetoed", () => assert.equal(checkRisk({ ...prop, usdValue: cfg.maxTradeUsd + 50 }, st(), snap, cfg).ok, false));
t("trade under MIN_TRADE_USD is vetoed", () => assert.equal(checkRisk({ ...prop, usdValue: cfg.minTradeUsd - 1 }, st(), snap, cfg).ok, false));
t("trailing stop waits until the trade is up 1.5%, then sells on a 1.2% dip from the peak", () => {
  const p = { asset: "ETH", entryPrice: 100, peakPrice: 101, baseAmount: 1, costUsd: 100, openedAt: "" };
  const at = (price: number, peak: number) => checkTriggers({ ...buildSnapshot("X", flat), price, ema_stack: "mixed", low_20bar: 90 } as any, { ...p, peakPrice: peak }, cfg).kind;
  assert.equal(at(99.8, 101), "none"); // peak only +1%: no trailing yet, even after a 1.2% dip
  assert.equal(at(100.7, 102), "hard_exit"); // peak +2%, now 1.27% below it: trailing fires
  assert.equal(at(101.2, 102), "none"); // only 0.78% below the peak
});
t("on-chain price far from feed is vetoed", () => assert.equal(checkRisk({ ...prop, quotedPrice: snap.price * 1.02 }, st(), snap, cfg).ok, false));
t("price check uses the live price, not the last completed candle", () => {
  const moved = { ...snap, live_price: snap.price * 1.02 }; // market moved 2% since the candle closed
  assert.equal(checkRisk({ ...prop, quotedPrice: snap.price * 1.02 }, st(), moved, cfg).ok, true);
  assert.equal(checkRisk({ ...prop, quotedPrice: snap.price }, st(), moved, cfg).ok, false);
});
t("up to MAX_POSITIONS coins at once, never two positions in the same coin", () => {
  const held = (asset: string) => ({ asset, entryPrice: 1, peakPrice: 1, baseAmount: 1, costUsd: 1, openedAt: "" });
  const c2 = { ...cfg, maxPositions: 2 };
  const s = st(); s.positions = [held("ETH")];
  assert.equal(checkRisk({ ...prop, asset: "SOL" }, s, snap, c2).ok, true, "second coin allowed");
  assert.equal(checkRisk({ ...prop, asset: "ETH" }, s, snap, c2).ok, false, "same coin twice");
  s.positions.push(held("SOL"));
  const r = checkRisk({ ...prop, asset: "BTC" }, s, snap, c2);
  assert.ok(!r.ok && r.rule.includes("MAX_POSITIONS"), "third coin vetoed at the limit");
  assert.equal(checkRisk({ ...prop, side: "sell", isProtectiveExit: true }, s, snap, c2).ok, true, "sells always allowed");
});
t("daily loss limit halts entries but exits still allowed", () => {
  const s = st();
  const halted = recordClose(s, -25, cfg);
  assert.ok(halted?.startsWith("daily loss"));
  assert.equal(checkRisk(prop, s, snap, cfg).ok, false);
  assert.equal(checkRisk({ ...prop, side: "sell", isProtectiveExit: true }, s, snap, cfg).ok, true);
});
t(`${cfg.maxConsecutiveLosses} losses in a row halts the desk`, () => {
  const s = st();
  for (let k = 1; k < cfg.maxConsecutiveLosses; k++) assert.equal(recordClose(s, -1, cfg), null);
  assert.ok(recordClose(s, -1, cfg)?.includes("in a row"));
});
t("pause blocks entries but not protective exits", () => {
  const s = st(); s.paused = true;
  assert.equal(checkRisk(prop, s, snap, cfg).ok, false);
  assert.equal(checkRisk({ ...prop, side: "sell", isProtectiveExit: true }, s, snap, cfg).ok, true);
});
t("route fees count in the economics check", () => {
  assert.equal(checkRisk({ ...prop, feePct: 0.3 }, st(), snap, cfg).ok, true); // 0.05% + 0.25% hops: fine vs a 3% target
  assert.equal(checkRisk({ ...prop, feePct: 1.0 }, st(), snap, cfg).ok, false); // a 1% pool: too costly
});
t("all 10 coins load on BNB Chain; XLM and EGLD are refused", () => {
  assert.deepEqual(cfg.assets.map((a) => a.name), ["BNB", "ETH", "BTC", "SOL", "XRP", "ADA", "DOGE", "CAKE", "UNI", "DOT", "LINK", "LTC", "AVAX", "ZEC", "NEAR", "BCH", "ATOM", "FIL"]);
  process.env.ASSETS = "ETH,EGLD";
  assert.throws(() => loadConfig(), /EGLD/);
  process.env.ASSETS = "ETH,XLM";
  assert.throws(() => loadConfig(), /XLM/);
  delete process.env.ASSETS;
});
// --- Dip buys ---
const fall = Array.from({ length: 30 }, (_, i) => 3000 - i * 4); // steady 30-bar slide (~4%)
const dipUp = series([...calm.slice(0, 250), ...fall, 2886.5]); // last candle ticks up
const dipDown = series([...calm.slice(0, 250), ...fall, 2880]); // still falling
t("oversold coin whose last candle turned up triggers a DIP candidate", () => {
  const trig = checkTriggers(buildSnapshot("X", dipUp), null, cfg);
  assert.equal(trig.kind, "entry_candidate");
  assert.equal((trig as any).setup, "dip");
});
t("oversold coin still falling does not trigger", () => {
  assert.equal(checkTriggers(buildSnapshot("X", dipDown), null, cfg).kind, "none");
});
t("dip policy: needs the fall to look exhausted, never in chaos", () => {
  const dipTrig = { kind: "entry_candidate" as const, setup: "dip" as const, reason: "DIP" };
  const v = { ...goodBuy, regime: "trending_down" as const, trend_exhausted: 0.7 };
  assert.equal(decide(dipTrig, v, cfg).action, "buy");
  assert.equal(decide(dipTrig, { ...v, trend_exhausted: 0.3 }, cfg).action, "hold");
  assert.equal(decide(dipTrig, { ...v, regime: "chaotic" }, cfg).action, "hold");
  assert.equal(decide(dipTrig, null, cfg).action, "hold");
});
t("dip positions skip EMA-based soft exits but keep the stop loss", () => {
  const pos = { asset: "ETH", setup: "dip" as const, entryPrice: 2886, peakPrice: 2886, baseAmount: 0.01, costUsd: 29, openedAt: "" };
  assert.equal(checkTriggers(buildSnapshot("X", dipUp), pos, cfg).kind, "none");
  assert.equal(checkTriggers(buildSnapshot("X", dipDown), { ...pos, entryPrice: 2950, peakPrice: 2950 }, cfg).kind, "hard_exit");
});
t("DIP_BUYS=false turns dip buys off", () => {
  assert.equal(checkTriggers(buildSnapshot("X", dipUp), null, { ...cfg, dipBuys: false }).kind, "none");
});

// --- Wallet check (live mode) ---
import { reconcile, cashMove, cashGapAfterTrade } from "../src/reconcile.js";
t("wallet check: finds coins the bot isn't managing, ignores dust", () => {
  const r = reconcile([{ coin: "ETH", amount: 0.07, usd: 93 }, { coin: "DOGE", amount: 10, usd: 0.44 }], [], 5, { minUsd: 2, minGasUsd: 1 });
  assert.deepEqual(r.untracked.map((h) => h.coin), ["ETH"]);
  assert.equal(r.gone.length, 0);
});
t("wallet check: spots a position that was sold outside the bot, a short balance, and low gas", () => {
  const pos = [{ asset: "SOL", baseAmount: 1.5 }, { asset: "ETH", baseAmount: 0.1 }];
  const o = { minUsd: 2, minGasUsd: 1 };
  assert.deepEqual(reconcile([{ coin: "ETH", amount: 0.1, usd: 300 }], pos, 5, o).gone, ["SOL"]);
  assert.deepEqual(reconcile([{ coin: "SOL", amount: 1.0, usd: 56 }, { coin: "ETH", amount: 0.1, usd: 300 }], pos, 5, o).short, [{ coin: "SOL", amount: 1.0 }]);
  const both = [{ coin: "SOL", amount: 1.5, usd: 84 }, { coin: "ETH", amount: 0.1, usd: 300 }];
  assert.equal(reconcile(both, pos, 0.4, o).lowGas, true);
  const ok = reconcile(both, pos, 5, o);
  assert.equal(ok.gone.length || ok.short.length || ok.lowGas || ok.untracked.length > 0, false);
});
t("adopted positions are protected by stops but never sold on soft signals", () => {
  const pos = { asset: "ETH", setup: "adopted" as const, entryPrice: 2886, peakPrice: 2886, baseAmount: 0.01, costUsd: 29, openedAt: "" };
  assert.equal(checkTriggers(buildSnapshot("X", dipUp), pos, cfg).kind, "none");
  assert.equal(checkTriggers(buildSnapshot("X", dipDown), { ...pos, entryPrice: 2950, peakPrice: 2950 }, cfg).kind, "hard_exit");
});

// --- Pullback entries and sentiment filter ---
t("pullback entry: uptrend, touched the 21-average, bouncing, RSI in range", () => {
  const base = { ...buildSnapshot("X", flat), ema_9: 101, ema_21: 100, ema_55: 98, ema_stack: "bullish" as const, price: 100.6, touched_ema21_3bars: true, return_1bar_pct: 0.3, rsi_14: 52, high_20bar: 103, return_15bars_pct: 0, atr_percentile_before_bar: 50 };
  const pc = { ...cfg, entryStyle: "pullback" as const };
  const tr = checkTriggers(base, null, pc);
  assert.equal(tr.kind, "entry_candidate");
  assert.equal((tr as any).setup, "pullback");
  assert.equal(checkTriggers({ ...base, touched_ema21_3bars: false }, null, pc).kind, "none");
  assert.equal(checkTriggers({ ...base, ema_21: 97 }, null, pc).kind, "none"); // no uptrend
  assert.equal(checkTriggers(base, null, { ...cfg, entryStyle: "trend" as const }).kind === "entry_candidate" && (checkTriggers(base, null, { ...cfg, entryStyle: "trend" as const }) as any).setup === "pullback", false);
});
t("sentiment filter: blocks extreme fear, extreme greed, weak breadth and missing data", () => {
  const sc = { ...cfg, sentimentFilter: true };
  const b = buildSnapshot("X", breakout);
  assert.equal(checkTriggers({ ...b, fear_greed: 55, market_breadth_pct: 70 }, null, sc).kind, "entry_candidate");
  assert.equal(checkTriggers({ ...b, fear_greed: 12, market_breadth_pct: 70 }, null, sc).kind, "none");
  assert.equal(checkTriggers({ ...b, fear_greed: 95, market_breadth_pct: 70 }, null, sc).kind, "none");
  assert.equal(checkTriggers({ ...b, fear_greed: 55, market_breadth_pct: 30 }, null, sc).kind, "none");
  assert.equal(checkTriggers(b, null, sc).kind, "none");
});

t("expensive gas kills small trades on economics", () => {
  assert.equal(checkRisk({ ...prop, gasUsd: 0.9 }, st(), snap, cfg).ok, false);
});

import fs from "node:fs";
import { calibrationReport } from "../src/calibration.js";
t("calibration report buckets answers and scores them", () => {
  const dir = fs.mkdtempSync("/tmp/cal-");
  const j: string[] = [], p: string[] = [];
  const t0 = Date.parse("2026-01-01T00:00:00Z");
  for (let i = 0; i < 20; i++) {
    const t = t0 + i * 3_600_000;
    const up = i % 5 !== 0; // 80% of the time price rises
    j.push(JSON.stringify({ time: new Date(t).toISOString(), event: "decision", asset: "SOL", snapshot: { price: 100 },
      verdict: { buying_pressure_building: 0.8, trend_exhausted: 0.2, action: "buy", action_confidence: 0.8 } }));
    p.push(JSON.stringify({ t: t + 15 * 60_000, p: { SOL: up ? 101 : 99, ETH: 5 } }));
  }
  fs.writeFileSync(`${dir}/j.jsonl`, j.join("\n")); fs.writeFileSync(`${dir}/p.jsonl`, p.join("\n"));
  const r = calibrationReport(`${dir}/j.jsonl`, `${dir}/p.jsonl`, 15);
  assert.match(r, /buying_pressure_building\s+\(20 answers/);
  assert.match(r, /said 80-100%: came true 80% \(20\)/);
});

t("exit levels: caps by default, lifted with UNCAPPED_EXITS, no target with ATR_TARGET_MULT=0", () => {
  const snap = { atr_14_pct: 10 } as any; // a very volatile coin: 10% average daily move
  const atr = { ...cfg, exitMode: "atr" as const, atrStopMult: 2, atrTargetMult: 4, atrTrailMult: 2, atrTrailStartMult: 3 };
  const capped = exitLevels({ ...atr, uncappedExits: false }, snap);
  assert.deepEqual([capped.stopLossPct, capped.takeProfitPct, capped.trailingStopPct, capped.trailingStartPct], [8, 25, 8, 15]);
  const open = exitLevels({ ...atr, uncappedExits: true }, snap);
  assert.deepEqual([open.stopLossPct, open.takeProfitPct, open.trailingStopPct, open.trailingStartPct], [8, 40, 20, 30], "stop stays capped at 8%");
  assert.equal(exitLevels({ ...atr, atrTargetMult: 0 }, snap).takeProfitPct, 10_000);
});

t("re-entry: only after a recent sale, in a bullish trend, above the old peak, with filters clear", () => {
  const snap = { ema_stack: "bullish", price: 110, rsi_14: 60, atr_percentile_before_bar: 50, btc_daily_uptrend: true } as any;
  const c = { ...cfg, regimeFilter: true, marketFilter: false, sentimentFilter: false };
  assert.equal(isReentry(snap, c, { peak: 105, barsAgo: 5 }), true);
  assert.equal(isReentry(snap, c, { peak: 115, barsAgo: 5 }), false, "below the old peak");
  assert.equal(isReentry(snap, c, { peak: 105, barsAgo: 25 }), false, "too long ago");
  assert.equal(isReentry(snap, c, undefined), false, "no recent sale");
  assert.equal(isReentry({ ...snap, btc_daily_uptrend: false }, c, { peak: 105, barsAgo: 5 }), false, "bear-market switch still applies");
  assert.equal(isReentry({ ...snap, ema_stack: "mixed" }, c, { peak: 105, barsAgo: 5 }), false);
});

import { Store } from "../src/state.js";
import fsT from "node:fs";
import osT from "node:os";
import pathT from "node:path";
t("saved state from the one-coin version keeps its open trade after the upgrade", () => {
  const dir = fsT.mkdtempSync(pathT.join(osT.tmpdir(), "state-"));
  const old = { position: { asset: "ZEC", entryPrice: 500, peakPrice: 520, baseAmount: 0.2, costUsd: 100, openedAt: "" }, paper: { quoteBalance: 100, holdings: { ZEC: 0.2 } } };
  fsT.writeFileSync(pathT.join(dir, "state.json"), JSON.stringify(old));
  const store = new Store(dir, 200, true);
  assert.deepEqual(store.state.positions.map((p) => p.asset), ["ZEC"]);
  assert.equal((store.state as any).position, undefined);
  assert.equal(store.positionFor("ZEC")?.baseAmount, 0.2);
  assert.equal(new Store(fsT.mkdtempSync(pathT.join(osT.tmpdir(), "state-")), 200, true).state.positions.length, 0);
});

t("daily loss limit is 5% of the account at the start of the day (fixed $ if unknown or turned off)", () => {
  const s = st(); (s as any).dayStartEquityUsd = 2000;
  const c = { ...cfg, dailyLossLimitPct: 5, dailyLossLimitUsd: 10 };
  assert.equal(dailyLimitUsd(s, c), 100);
  assert.equal(recordClose(s, -60, c), null, "−$60 is inside 5% of $2,000");
  assert.ok(recordClose(s, -45, c)?.startsWith("daily loss"), "−$105 crosses it");
  assert.equal(dailyLimitUsd({ ...s, dayStartEquityUsd: null } as any, c), 10);
  assert.equal(dailyLimitUsd(s, { ...c, dailyLossLimitPct: 0 }), 10);
});

t("a losing-streak halt clears itself the next day (as in the lab); other halts wait for you", () => {
  const dir = fsT.mkdtempSync(pathT.join(osT.tmpdir(), "state-"));
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  fsT.writeFileSync(pathT.join(dir, "state.json"), JSON.stringify({ day: yesterday, haltedReason: "6 losing trades in a row", consecutiveLosses: 6 }));
  const a = new Store(dir, 200, true);
  assert.equal(a.state.haltedReason, null);
  assert.equal(a.state.consecutiveLosses, 0);
  fsT.writeFileSync(pathT.join(dir, "state.json"), JSON.stringify({ day: yesterday, haltedReason: "3 AI failures in a row" }));
  assert.equal(new Store(dir, 200, true).state.haltedReason, "3 AI failures in a row");
});

t("discovered coins have their own slot: they never block (or are blocked by) the main coins", () => {
  const held = (asset: string, discovered = false) => ({ asset, assetInfo: { discovered } as any, entryPrice: 1, peakPrice: 1, baseAmount: 1, costUsd: 1, openedAt: "" });
  const c = { ...cfg, maxPositions: 2, discoveryMaxPositions: 1 };
  const s = st(); s.positions = [held("ETH"), held("SOL")];
  assert.equal(checkRisk({ ...prop, asset: "NEW·1234", discovered: true }, s, snap, c).ok, true, "main slots full, discovery slot free");
  assert.equal(checkRisk({ ...prop, asset: "BTC" }, s, snap, c).ok, false);
  s.positions = [held("NEW·1234", true)];
  assert.equal(checkRisk({ ...prop, asset: "BTC" }, s, snap, c).ok, true, "a discovered coin doesn't take a main slot");
  assert.equal(checkRisk({ ...prop, asset: "OTHER·5678", discovered: true }, s, snap, c).ok, false, "discovery slot full");
});

t("deposits and withdrawals are spotted (trades aren't mistaken for them)", () => {
  assert.deepEqual(cashMove(null, 250), { first: true, move: 0 }, "first look: recorded as the starting deposit");
  assert.deepEqual(cashMove(100, 600), { first: false, move: 500 }, "a $500 deposit");
  assert.deepEqual(cashMove(600, 450), { first: false, move: -150 }, "a $150 withdrawal");
  assert.deepEqual(cashMove(100, 100.4), { first: false, move: 0 }, "dust is ignored");
  assert.equal(cashGapAfterTrade(500, -95, 405), 0, "a $95 buy explains the change");
  assert.equal(cashGapAfterTrade(500, -95, 605), 200, "a $200 deposit landed during the trade");
});

t("scorecard per lane: main coins and each discovery lane counted separately", () => {
  const dir = fsT.mkdtempSync(pathT.join(osT.tmpdir(), "state-"));
  const store = new Store(dir, 200, true);
  const fill = (asset: string, lane: string | undefined, pnlUsd: number) => fsT.appendFileSync(store.tradesFile, JSON.stringify({ event: "fill", side: "sell", asset, lane, pnlUsd }) + "\n");
  fill("ETH", "main", 5); fill("ZEC", "main", -2); fill("TAO·1a2b", "trend", 8); fill("PEPE·9f9f", "new", -1); fill("OLD·0000", undefined, -0.5);
  const by = store.totalsByLane();
  assert.deepEqual(by.main, { pnl: 3, trades: 2, wins: 1 });
  assert.deepEqual(by.trend, { pnl: 8, trades: 1, wins: 1 });
  assert.equal(by.new.trades, 1);
  assert.equal(by["discovery (older)"].trades, 1, "trades from before lanes were recorded");
});

t("dip buys get through the bear-market switch, volatility and sentiment filters (not the market filter)", () => {
  const crash = { ...snap, rsi_14: 18, return_15bars_pct: -22, return_1bar_pct: 1.5, ema_stack: "bearish", btc_daily_uptrend: false, atr_percentile_before_bar: 95, fear_greed: 9 } as any;
  const c = { ...cfg, dipBuys: true, dipRsiMax: 30, dipMinDropPct: 15, regimeFilter: true, sentimentFilter: true, marketFilter: false, entryStyle: "dip" as const };
  const tr = checkTriggers(crash, null, c);
  assert.ok(tr.kind === "entry_candidate" && tr.setup === "dip", JSON.stringify(tr));
  assert.equal(checkTriggers({ ...crash, return_1bar_pct: -1 }, null, c).kind, "none", "waits for an up candle");
  assert.equal(checkTriggers({ ...crash, return_15bars_pct: -8 }, null, c).kind, "none", "not a big enough drop");
  assert.equal(checkTriggers(crash, null, { ...c, dipBuys: false }).kind, "none", "off unless DIP_BUYS=true");
  assert.equal(checkTriggers(crash, null, { ...c, marketFilter: true }).kind, "none", "the market filter still applies");
  const lv = exitLevels({ ...c, exitMode: "atr", atrTargetMult: 8, atrTrailMult: 3, atrTrailStartMult: 2, dipAtrTargetMult: 3, dipAtrTrailMult: 1.5, dipAtrTrailStartMult: 1.5, uncappedExits: true }, { atr_14_pct: 5 } as any, "dip");
  assert.deepEqual([lv.takeProfitPct, lv.trailingStopPct, lv.trailingStartPct], [15, 7.5, 7.5], "dip buys use their own quicker exits");
});

console.log(`\nAll ${passed} tests passed`);
