// CHIEF OF STAFF: runs the loop.
// Every POLL_SEC: code scans every coin -> triggers -> best candidate goes to the AI -> policy -> risk -> (approval) -> execute -> journal.
// Up to MAX_POSITIONS coins at once, one position per coin. Every held coin is managed each tick; the buy scan runs while a slot is free.
import { loadConfig, type Asset } from "./config.js";
import { fetchCandles, buildSnapshot, uptrend1h, uptrendDaily, fetchFearGreed, fetchLivePrices, type Snapshot } from "./market.js";
import { checkTriggers, nearMiss, exitLevels, costReferencePct, type Trigger } from "./triggers.js";
import { Judge, type Verdict } from "./judge.js";
import { decide } from "./policy.js";
import { checkRisk, recordClose } from "./risk.js";
import { Executor } from "./executor.js";
import { Store } from "./state.js";
import { Telegram } from "./telegram.js";
import { calibrationReport } from "./calibration.js";
import { startDashboard } from "./dashboard.js";
import { Discovery } from "./discovery.js";
import { reconcile } from "./reconcile.js";
import { runBacktest, formatReport, formatExitStudy, type BacktestReport } from "./backtest.js";
import fs from "node:fs";
import path from "node:path";

// If startup fails (e.g. a missing setting), tell you on Telegram as well as in the Railway logs.
async function reportFatal(err: unknown): Promise<never> {
  const msg = err instanceof Error ? err.message : String(err);
  console.error("FATAL:", msg);
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const chat = process.env.TELEGRAM_CHAT_ID?.trim();
  if (token && chat) {
    try {
      await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chat, text: `❌ Bot failed to start:\n${msg}` }),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      /* nothing more we can do */
    }
  }
  process.exit(1);
}

const cfg: ReturnType<typeof loadConfig> = await (async () => {
  try {
    return loadConfig();
  } catch (e) {
    return reportFatal(e);
  }
})();
const store = new Store(cfg.dataDir, cfg.paperStartUsd, cfg.mode === "paper");
const judge = new Judge(cfg);
const exec = new Executor(cfg);
const s = () => store.state;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (cfg.modelPin) s().pinnedModel = cfg.modelPin;

let activeAssets: Asset[] = cfg.assets; // narrowed at startup by the on-chain token check
let aiFailures = 0;
let tickErrors = 0;
const lastPrice: Record<string, number> = {};
let nativeUsd = 0;
const lastSnaps: Record<string, Snapshot> = {}; // latest snapshot per coin, for /scan and the dashboard

// Sentiment: Fear & Greed Index (alternative.me, daily) refreshed hourly; breadth from the 1h trends below
let fearGreed: { at: number; v: number | undefined } = { at: 0, v: undefined };
async function currentFearGreed(): Promise<number | undefined> {
  if (Date.now() - fearGreed.at < 3_600_000) return fearGreed.v;
  try {
    const d = await fetchFearGreed(1);
    fearGreed = { at: Date.now(), v: d[d.length - 1]?.v };
  } catch {
    fearGreed.at = Date.now() - 3_000_000; // retry in ~10 minutes, keep the last value
  }
  return fearGreed.v;
}

// Bear-market switch: bitcoin's daily trend, refreshed hourly
let btcDaily: { at: number; up: boolean | undefined } = { at: 0, up: undefined };
async function btcDailyUp(): Promise<boolean | undefined> {
  if (Date.now() - btcDaily.at < 3_600_000) return btcDaily.up;
  try {
    btcDaily = { at: Date.now(), up: uptrendDaily(await fetchCandles("BTCUSDT", "1d", 120)) };
  } catch {
    btcDaily.at = Date.now() - 3_000_000;
  }
  return btcDaily.up;
}

// Ask Claude at most once per candle per coin (a 4-hour signal stays "on" for 4 hours)
const lastAiCandle: Record<string, string> = {};

// Market filter: 1-hour trend per coin, refreshed every 10 minutes
const hourlyTrend = new Map<string, { at: number; up: boolean | undefined }>();
async function trend1h(feed: string): Promise<boolean | undefined> {
  const c = hourlyTrend.get(feed);
  if (c && Date.now() - c.at < 10 * 60_000) return c.up;
  try {
    const up = uptrend1h(await fetchCandles(feed, "1h", 120));
    hourlyTrend.set(feed, { at: Date.now(), up });
    return up;
  } catch {
    return c?.up; // keep the last known value briefly; undefined blocks buys when the filter is on
  }
}
let lastTickAt = 0;
let lastSentiment: { fearGreed?: number; breadthPct?: number; btcUp?: boolean; btcDailyUp?: boolean } = {};
let lastTickNote = "not run yet";
let pendingTestBuy: string | null = null; // set by /testbuy, handled on the next check
let backtestRunning = false;
let lastReconcileAt = 0;

// Live mode: compare the real wallet with the bot's memory. Runs after the first price check, then hourly.
async function reconcileWallet() {
  if (cfg.mode !== "live") return;
  lastReconcileAt = Date.now();
  try {
    const st = s();
    const coins = [...activeAssets];
    for (const p of st.positions) if (p.assetInfo && !coins.some((a) => a.name === p.asset)) coins.push(p.assetInfo);
    const holdings = [];
    for (const a of coins) {
      const b = await exec.balances(st, a);
      if (b.base > 0) holdings.push({ coin: a.name, amount: b.base, usd: b.base * (lastPrice[a.name] ?? 0) });
    }
    const nativeWei = await exec.pub.getBalance({ address: exec.address });
    const gasUsd = (Number(nativeWei) / 1e18) * nativeUsd;
    const r = reconcile(holdings, st.positions, gasUsd, { minUsd: cfg.reconcileMinUsd, minGasUsd: cfg.minGasUsd });
    store.journal({ event: "reconcile", holdings, gasUsd, result: r });

    for (const coin of r.gone) {
      const was = store.positionFor(coin)!;
      st.positions = st.positions.filter((p) => p.asset !== coin);
      store.save();
      await tg.send(
        `⚠️ Wallet check: the bot thought it held ${was.baseAmount.toPrecision(5)} ${coin}, but the wallet has almost none. ` +
          `Was it sold in MetaMask? The bot has stopped tracking it (no profit/loss recorded for it).`,
      );
    }
    for (const h of r.short) {
      store.positionFor(h.coin)!.baseAmount = h.amount;
      store.save();
      await tg.send(`⚠️ Wallet check: less ${h.coin} in the wallet than expected. Now tracking the ${h.amount.toPrecision(5)} that's really there.`);
    }
    if (r.untracked.length) {
      const list = r.untracked.map((h) => `• ${h.coin}: ${h.amount.toPrecision(5)} (~$${h.usd.toFixed(2)})`).join("\n");
      await tg.send(
        `⚠️ Wallet check: coins in the bot wallet that it is NOT managing (no stop loss on them):\n${list}\n\n` +
          `If the bot lost track after a redeploy (storage missing), send /adopt COIN to protect one with the normal stop loss, target and trailing stop from today's price. ` +
          `Otherwise sell them in MetaMask.`,
      );
    }
    if (r.lowGas) await tg.send(`⛽ Low gas: the bot wallet has ~$${gasUsd.toFixed(2)} of ${cfg.chain.nativeSymbol}. Top up a few dollars or trades and stop-loss sells will fail.`);
  } catch (e) {
    store.journal({ event: "error", where: "reconcile", error: (e as Error).message });
  }
}
const backtestFile = path.join(cfg.dataDir, "backtest.json");
const lastBacktest = (): BacktestReport | null => {
  try {
    return JSON.parse(fs.readFileSync(backtestFile, "utf8"));
  } catch {
    return null;
  }
};

async function startBacktest(days: number, wide: boolean, capital?: number) {
  backtestRunning = true;
  try {
    // Real costs: quote a normal-sized buy on-chain for each coin (pool fees along the route, price impact, gas)
    const measuredCosts: Record<string, { feePct: number; slippagePct: number; gasUsd: number }> = {};
    for (const a of activeAssets) {
      try {
        // Price impact = how much worse a normal-sized buy fills than a tiny one (both include the same pool fees)
        const tradeSize = capital ? (cfg.maxTradeUsd * capital) / cfg.paperStartUsd : cfg.maxTradeUsd; // measure at the size the test will trade
        const q = await exec.quote(a, "buy", tradeSize, nativeUsd || 600);
        const tiny = await exec.quote(a, "buy", 1, nativeUsd || 600);
        const impact = Math.max(0, ((q.price - tiny.price) / tiny.price) * 100);
        measuredCosts[a.name] = { feePct: +q.feePct.toFixed(3), slippagePct: +Math.min(impact + 0.02, 5).toFixed(3), gasUsd: +q.gasUsd.toFixed(3) };
      } catch {
        /* falls back to the default assumption */
      }
    }
    // A coin with no working on-chain route can't really be traded, so leave it out rather than assume cheap costs.
    // (If nothing could be quoted, e.g. the RPC is down, test them all on the default costs.)
    const quoted = activeAssets.filter((a) => measuredCosts[a.name]);
    const labAssets = quoted.length ? quoted : activeAssets;
    const skipped = quoted.length ? activeAssets.filter((a) => !measuredCosts[a.name]).map((a) => a.name) : [];
    let fearGreed: { t: number; v: number }[] = [];
    try {
      fearGreed = await fetchFearGreed(0);
    } catch {
      /* sentiment combinations will simply never buy */
    }
    const report = await runBacktest(
      cfg,
      labAssets,
      days,
      { feePct: cfg.backtestFeePct, slippagePct: cfg.backtestSlippagePct, gasUsd: cfg.backtestGasUsd },
      { progress: (msg) => console.log("backtest:", msg), measuredCosts, wide, fearGreed, capital },
    );
    fs.writeFileSync(backtestFile, JSON.stringify(report));
    store.journal({ event: "backtest", days, wide, passed: report.passed, pick: report.pick?.name });
    await tg.send(formatReport(report) + (skipped.length ? `\n\n⚠️ Left out (no working swap route to price them): ${skipped.join(", ")}` : ""));
    if (report.exits) await tg.send(formatExitStudy(report));
  } catch (e) {
    await tg.send(`❌ Backtest failed: ${(e as Error).message}`);
  } finally {
    backtestRunning = false;
  }
}

function scanRows() {
  const list = [...activeAssets, ...(discovery ? [...discovery.watch.values()].map((w) => w.asset) : [])];
  return list.map((a) => {
    const snap = lastSnaps[a.name];
    return { coin: a.name, ...(snap ? nearMiss(snap, cfg) : { missing: true }) };
  });
}

const discovery = cfg.tokenMode === "discover" ? new Discovery(cfg, exec, store) : null;

// Main coins first, then coins on the discovery watchlist, then the coin we're holding (survives restarts)
const assetByName = (n: string): Asset => {
  const a = cfg.chain.assets[n] ?? discovery?.find(n) ?? store.positionFor(n)?.assetInfo;
  if (!a) throw new Error(`unknown coin ${n}`);
  return a;
};

async function halt(reason: string) {
  if (s().haltedReason) return;
  s().haltedReason = reason;
  store.save();
  store.journal({ event: "halt", reason });
  await tg.send(`🛑 Buying halted: ${reason}.\nProtective sells still run. Send /clearhalt when it's sorted.`);
}

const tg = new Telegram(cfg, async (cmd, arg) => {
  switch (cmd) {
    case "/stop":
      s().paused = true;
      store.save();
      return "⏸ Paused. No new buys. Protective sells (stops) still run.";
    case "/resume":
      s().paused = false;
      store.save();
      return "▶️ Resumed.";
    case "/clearhalt":
      s().haltedReason = null;
      s().consecutiveLosses = 0;
      aiFailures = 0;
      tickErrors = 0;
      store.save();
      return "Halt cleared.";
    case "/repin":
      s().pinnedModel = null;
      store.save();
      return "Model pin cleared. The next version that answers becomes the new pin. Send /clearhalt if buying was halted.";
    case "/scan": {
      const age = lastTickAt ? Math.round((Date.now() - lastTickAt) / 1000) + "s ago" : "never";
      const lines = [
        `Last check: ${age} | ${lastTickNote}`,
        `Trend: breakout on ${cfg.breakoutVolumeMult}x vol, or 15-bar move ≥ shown with EMAs bullish`,
        cfg.dipBuys ? `Dip: RSI ≤ ${cfg.dipRsiMax} after a ≥${cfg.dipMinDropPct}% drop, then an up candle` : "Dip buys: off",
        "",
      ];
      for (const r of scanRows() as any[]) {
        if (r.missing) {
          lines.push(`${r.coin}: no data`);
          continue;
        }
        const bo = r.pctToBreakout <= 0 ? "ABOVE 20-bar high" : `${r.pctToBreakout}% below high`;
        lines.push(
          `${r.result.kind === "entry_candidate" ? "🟢" : "⚪️"} ${r.coin}: ${bo}, vol ${r.volume}x | 15m ${r.move15}% (need ${r.move15Need}%) | EMAs ${r.emas} | RSI ${r.rsi}${r.dipReady ? " | DIP: oversold, waiting for an up candle" : ""}${r.chaotic ? " | too volatile" : ""}`,
        );
      }
      return lines.join("\n");
    }
    case "/testbuy": {
      if (cfg.mode !== "paper") return "/testbuy only works in paper mode.";
      const coin = (arg ?? "").split(/\s+/)[0].toUpperCase();
      if (!activeAssets.some((a) => a.name === coin)) return `Usage: /testbuy COIN (one of ${activeAssets.map((a) => a.name).join(", ")})`;
      if (s().positions.length >= cfg.maxPositions) return `Already holding ${s().positions.map((p) => p.asset).join(", ")} (max ${cfg.maxPositions} coins).`;
      if (store.positionFor(coin)) return `Already holding ${coin}.`;
      pendingTestBuy = coin;
      return `🧪 Test buy of ${coin} queued for the next check (within ${cfg.pollSec}s). Claude will be asked as normal, then the risk checks and your approval run.`;
    }
    case "/discover": {
      if (!discovery) return "Coin discovery is off (TOKEN_MODE=whitelist).";
      const ago = discovery.lastRefreshAt ? Math.round((Date.now() - discovery.lastRefreshAt) / 60000) + " min ago" : "not yet";
      const lines = [`🔎 Discovery: last refresh ${ago}`, discovery.lastRefreshNote, "", `Watching (${discovery.watch.size}):`];
      for (const w of discovery.watch.values()) lines.push(`• ${w.asset.name}: ${discoveryFactsLine(w.asset)}`);
      if (!discovery.watch.size) lines.push("• none yet");
      lines.push("", "Recent rejections:");
      for (const r of discovery.rejections.slice(0, 10)) lines.push(`✗ ${r.token}: ${r.reason}`);
      if (!discovery.rejections.length) lines.push("✗ none yet");
      return lines.join("\n");
    }
    case "/backtest": {
      if (backtestRunning) return "A backtest is already running. Results will arrive here.";
      const parts = (arg ?? "").toLowerCase().split(/\s+/);
      const days = Math.min(Math.max(parseInt(parts[0] ?? "", 10) || 365, 60), 730);
      const wide = parts.includes("wide");
      const capArg = parts.find((x) => x.startsWith("capital="));
      const capital = capArg ? Math.min(Math.max(Number(capArg.split("=")[1]) || 0, 50), 1_000_000) : undefined;
      void startBacktest(days, wide, capital || undefined);
      return `📊 Strategy lab v4 started: ${days} days, $${capital ?? cfg.paperStartUsd} start, ${activeAssets.length} coins${wide ? " + the 30 most traded Binance coins (research)" : ""}. Testing 4-hour and daily candles × trend vs pullback vs both × bear-market switch × sentiment × fixed vs volatility exits × 1 vs ${cfg.maxPositions > 1 ? cfg.maxPositions : 3} coins at once (96 combinations, chosen by family), then the pick holding 1, 2 and 3 coins and with 34 exit/re-entry variations (a second message), with real per-coin costs and a buy-and-hold comparison. Takes several minutes${wide ? " (longer for wide)" : ""}; results will arrive here and on the dashboard.`;
    }
    case "/adopt": {
      if (cfg.mode !== "live") return "/adopt is for live mode (paper holdings are always tracked).";
      const coin = (arg ?? "").split(/\s+/)[0].toUpperCase();
      if (store.positionFor(coin)) return `Already managing ${coin}.`;
      if (s().positions.length >= cfg.maxPositions) return `Already managing ${s().positions.length} coins (MAX_POSITIONS=${cfg.maxPositions}). Raise MAX_POSITIONS or wait for one to close.`;
      const asset = activeAssets.find((a) => a.name === coin);
      if (!asset) return `Usage: /adopt COIN (one of ${activeAssets.map((a) => a.name).join(", ")})`;
      const price = lastPrice[coin];
      if (!price) return "No price for that coin yet. Try again in a minute.";
      const b = await exec.balances(s(), asset);
      if (b.base * price < 1) return `The wallet holds almost no ${coin}.`;
      s().positions.push({
        asset: coin,
        setup: "adopted",
        assetInfo: asset,
        entryPrice: price,
        peakPrice: price,
        baseAmount: b.base,
        costUsd: b.base * price,
        openedAt: new Date().toISOString(),
      });
      store.save();
      store.journal({ event: "adopt", asset: coin, amount: b.base, price });
      return `🛡 Now managing ${b.base.toPrecision(5)} ${coin} from $${price.toPrecision(6)}: stop −${cfg.stopLossPct}%, target +${cfg.takeProfitPct}%, trailing after +${cfg.trailingStartPct}%. Profit/loss is measured from today's price (the real buy price is unknown).`;
    }
    case "/calibration":
      return calibrationReport(store.journalPath, store.pricesFile, cfg.calibrationHorizonMin);
    case "/status": {
      const st = s();
      const b = await exec.balances(st, activeAssets[0]).catch(() => null);
      const prices = activeAssets.map((a) => `${a.name} $${lastPrice[a.name]?.toPrecision(5) ?? "?"}`).join(" | ");
      const tot = store.totals();
      const posValue = positionsValue();
      const equity = b ? b.quote + posValue : null;
      const posLines = st.positions.map((p) => {
        const now = lastPrice[p.asset];
        const chg = now ? ((now - p.entryPrice) / p.entryPrice) * 100 : null;
        return `• ${p.baseAmount.toPrecision(6)} ${p.asset} @ $${p.entryPrice.toPrecision(6)} (now $${now?.toPrecision(6) ?? "?"}${chg === null ? "" : `, ${chg >= 0 ? "+" : ""}${chg.toFixed(1)}%`})`;
      });
      const since = new Date(st.startedAt).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
      return [
        `Mode: ${cfg.mode} | ${cfg.chain.name} (${cfg.chain.dexName}) | Approval: ${cfg.approvalMode}`,
        `Coins: ${activeAssets.map((a) => a.name).join(", ")}`,
        `Positions (${st.positions.length} of ${cfg.maxPositions}): ${st.positions.length ? "\n" + posLines.join("\n") : "flat"}`,
        b ? `Cash: ${b.quote.toFixed(2)} ${cfg.chain.quote.symbol}` : "Cash: unavailable",
        equity != null && cfg.mode === "paper"
          ? `Account value: $${equity.toFixed(2)} (${equity >= cfg.paperStartUsd ? "+" : "−"}$${Math.abs(equity - cfg.paperStartUsd).toFixed(2)} vs $${cfg.paperStartUsd} start)`
          : "",
        `Total since ${since}: P&L ${tot.pnl >= 0 ? "+" : "−"}$${Math.abs(tot.pnl).toFixed(2)} over ${tot.trades} closed trades${tot.trades ? ` (${Math.round((tot.wins / tot.trades) * 100)}% won)` : ""}`,
        `Today: P&L $${st.realizedPnlTodayUsd.toFixed(2)}, ${st.tradesToday} trades`,
        `Paused: ${st.paused} | Halted: ${st.haltedReason ?? "no"} | Kill switch: ${cfg.killSwitch}`,
        `Bear-market switch: BTC daily ${lastSentiment.btcDailyUp === undefined ? "?" : lastSentiment.btcDailyUp ? "above 50-day avg (buying allowed)" : "below 50-day avg (no buying)"}${cfg.regimeFilter ? "" : " [switch off]"} · candles ${cfg.candleInterval}`,
        `Sentiment: Fear & Greed ${lastSentiment.fearGreed ?? "?"} (alternative.me) · ${lastSentiment.breadthPct ?? "?"}% of coins in 1h uptrends · BTC 1h ${lastSentiment.btcUp === undefined ? "?" : lastSentiment.btcUp ? "up" : "down"}`,
        `Model pin: ${st.pinnedModel ?? "not set yet"}`,
        storageWarning() ?? "",
        prices,
      ].join("\n");
    }
    default:
      return "Commands: /status /scan /discover /backtest DAYS [wide] [capital=N] /testbuy COIN /adopt COIN /stop /resume /clearhalt /calibration /repin";
  }
});

// On Railway, history only survives a redeploy if DATA_DIR is on an attached volume
function storageWarning(): string | null {
  if (!cfg.onRailway) return null;
  const onVolume = cfg.railwayVolumePath && (cfg.dataDir === cfg.railwayVolumePath || cfg.dataDir.startsWith(cfg.railwayVolumePath + "/"));
  if (onVolume) return null;
  return cfg.railwayVolumePath
    ? `⚠️ Storage: DATA_DIR is ${cfg.dataDir} but the volume is mounted at ${cfg.railwayVolumePath}. History will reset on every deploy. Set DATA_DIR=${cfg.railwayVolumePath} (or delete DATA_DIR).`
    : "⚠️ Storage: no Railway volume attached. Cash, positions and P&L reset on every deploy. Attach a volume at /data.";
}

function discoveryFactsLine(asset: Asset) {
  const f = discovery?.factsFor(asset.name);
  if (!f) return "";
  const lane = f.lane === "mover" ? `MOVER (1h ${f.priceChange1hPct > 0 ? "+" : ""}${f.priceChange1hPct}%, volume ${f.volumeSpike}x)` : "NEW";
  return `${lane} · liquidity $${Math.round(f.liquidityUsd / 1000)}k · pool ${f.poolAgeHours < 48 ? f.poolAgeHours.toFixed(1) + "h" : Math.round(f.poolAgeHours / 24) + "d"} old · ${f.holderCount ?? "?"} holders · top wallet ${f.topHolderPct ?? "?"}% · tax ${f.buyTaxPct ?? "?"}/${f.sellTaxPct ?? "?"}% · round trip −${f.roundTripLossPct ?? "?"}%`;
}

// What the open positions are worth now (last price; cost if there's no price yet)
function positionsValue() {
  return s().positions.reduce((a, p) => a + (lastPrice[p.asset] ? p.baseAmount * lastPrice[p.asset] : p.costUsd), 0);
}

function closePosition(asset: string, fill: { quoteDelta: number; gasUsd: number }) {
  const st = s();
  const pos = store.positionFor(asset);
  const pnl = pos ? fill.quoteDelta - fill.gasUsd - pos.costUsd : 0;
  st.positions = st.positions.filter((p) => p.asset !== asset);
  st.lastTradeAt = Date.now();
  st.tradesToday += 1;
  const halted = recordClose(st, pnl, cfg);
  store.save();
  return { pnl, halted };
}

async function trade(
  asset: Asset,
  side: "buy" | "sell",
  snap: Snapshot,
  why: string,
  protective: boolean,
  verdict?: Verdict,
  setup: "trend" | "dip" | "test" | "pullback" = "trend",
) {
  const st = s();
  const bal = await exec.balances(st, asset);
  const tradeCap = asset.discovered ? Math.min(cfg.discoveryMaxTradeUsd, cfg.maxTradeUsd) : cfg.maxTradeUsd;
  const levels = asset.discovered
    ? {
        takeProfitPct: cfg.discoveryTakeProfitPct,
        stopLossPct: cfg.discoveryStopLossPct,
        trailingStopPct: cfg.discoveryTrailingStopPct,
        trailingStartPct: cfg.discoveryTrailingStartPct,
      }
    : exitLevels(cfg, snap);
  const targetPct = costReferencePct(levels.takeProfitPct);
  // Buys: an equal share of the account (value ÷ MAX_POSITIONS), never touching the USDT reserve
  let amountIn: number;
  if (side === "buy") {
    const equity = bal.quote + positionsValue();
    const reserve = (equity * cfg.cashReservePct) / 100;
    amountIn = Math.min(tradeCap, cfg.maxPositionUsd, equity / cfg.maxPositions, bal.quote - reserve);
    const minUsd = asset.discovered ? Math.min(cfg.minTradeUsd, tradeCap * 0.5) : cfg.minTradeUsd;
    if (amountIn < minUsd) {
      store.journal({ event: "skip", asset: asset.name, side, why: `only $${Math.max(0, amountIn).toFixed(2)} free after the ${cfg.cashReservePct}% USDT reserve (minimum $${minUsd})` });
      return;
    }
  } else {
    amountIn = Math.min(store.positionFor(asset.name)?.baseAmount ?? bal.base, bal.base);
  }
  if (amountIn <= 0) {
    store.journal({ event: "skip", asset: asset.name, side, why: "nothing to trade" });
    return;
  }

  const q = await exec.quote(asset, side, amountIn, nativeUsd);
  const risk = checkRisk(
    {
      side,
      asset: asset.name,
      usdValue: q.usdValue,
      quotedPrice: q.price,
      gasUsd: q.gasUsd,
      feePct: q.feePct,
      isProtectiveExit: protective,
      maxTradeUsd: tradeCap,
      targetPct,
      priceTolerancePct: asset.discovered ? 3 : undefined,
      maxDataAgeSec: asset.discovered ? 150 : undefined,
    },
    st,
    snap,
    cfg,
  );
  store.journal({ event: "risk_check", asset: asset.name, side, usd: q.usdValue, quotedPrice: q.price, gasUsd: q.gasUsd, route: q.route.label, result: risk });
  if (!risk.ok) return;

  // Approval gate: buys wait for you when APPROVAL_MODE=telegram. Sells never wait, they reduce risk.
  if (side === "buy" && cfg.approvalMode === "telegram") {
    const msg = [
      `🟢 BUY ${asset.name} (${cfg.mode.toUpperCase()})${setup === "dip" ? " · DIP BUY" : setup === "test" ? " · TEST" : ""}${asset.discovered ? " · ⚠️ NEW COIN" : ""}`,
      `Size: $${q.usdValue.toFixed(2)} at ~$${q.price.toPrecision(6)} · position ${st.positions.length + 1} of ${cfg.maxPositions}${st.positions.length ? ` (holding ${st.positions.map((p) => p.asset).join(", ")})` : ""}`,
      `Stop: -${levels.stopLossPct}% | Target: +${levels.takeProfitPct}% | Trailing ${levels.trailingStopPct}% after +${levels.trailingStartPct}% | Gas: ~$${q.gasUsd.toFixed(3)}`,
      asset.discovered ? discoveryFactsLine(asset) : "",
      asset.discovered ? `Contract: ${asset.address}` : "",
      `Route: ${q.route.label}`,
      `Why: ${why}`,
      verdict ? `AI: ${verdict.reasons.action ?? ""} (confidence ${verdict.action_confidence})` : "",
    ].join("\n");
    const yes = await tg.requestApproval(msg);
    store.journal({ event: "approval", asset: asset.name, side, approved: yes });
    if (!yes) return;
    const fresh = await exec.quote(asset, side, amountIn, nativeUsd);
    if (Math.abs(fresh.price - q.price) / q.price > 0.005) {
      store.journal({ event: "skip", asset: asset.name, side, why: "price moved >0.5% during approval, not chasing" });
      await tg.send("Price moved more than 0.5% while waiting, trade skipped.");
      return;
    }
    Object.assign(q, fresh);
  }

  const fill = await exec.execute(q, st);

  if (side === "buy") {
    st.positions.push({
      asset: asset.name,
      setup,
      assetInfo: asset,
      ...levels, // exit levels fixed at entry
      entryPrice: fill.price,
      peakPrice: fill.price,
      baseAmount: fill.baseDelta,
      costUsd: -fill.quoteDelta + fill.gasUsd,
      openedAt: new Date().toISOString(),
    });
    st.lastTradeAt = Date.now();
    st.tradesToday += 1;
    store.save();
    store.journal({ event: "fill", asset: asset.name, side, ...fill, why });
    await tg.send(`✅ Bought ${fill.baseDelta.toPrecision(6)} ${asset.name} @ $${fill.price.toPrecision(6)} (${cfg.mode})${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`);
  } else {
    const { pnl, halted } = closePosition(asset.name, fill);
    store.journal({ event: "fill", asset: asset.name, side, ...fill, pnlUsd: pnl, why });
    if (asset.discovered) discovery?.remove(asset.name, "already traded", 6);
    await tg.send(`🔴 Sold ${asset.name} @ $${fill.price.toPrecision(6)} (${cfg.mode}) | P&L $${pnl.toFixed(2)}\nWhy: ${why}${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`);
    if (halted) await tg.send(`🛑 Buying halted: ${halted}. Send /clearhalt to resume.`);
  }
}

// Kiyoro: "If the data stops coming, retry twice and close anyway." Sells on the on-chain quote alone.
async function emergencyExit(coin: string, reason: string) {
  const st = s();
  const pos = store.positionFor(coin);
  if (!pos || cfg.killSwitch) return;
  const asset = assetByName(coin);
  try {
    const bal = await exec.balances(st, asset);
    const amount = Math.min(pos.baseAmount, bal.base);
    if (amount <= 0) return;
    const q = await exec.quote(asset, "sell", amount, nativeUsd || 1);
    if (nativeUsd && q.gasUsd > cfg.maxGasUsd * 3) throw new Error(`gas too high even for an emergency ($${q.gasUsd.toFixed(2)})`);
    const fill = await exec.execute(q, st);
    const { pnl } = closePosition(asset.name, fill);
    store.journal({ event: "fill", asset: asset.name, side: "sell", ...fill, pnlUsd: pnl, why: `emergency exit: ${reason}` });
    await tg.send(`🚨 Emergency sell of ${asset.name} @ $${fill.price.toPrecision(6)}: ${reason}. P&L $${pnl.toFixed(2)}`);
  } catch (e) {
    store.journal({ event: "error", where: "emergency_exit", error: (e as Error).message });
    await tg.send(`🚨 Emergency sell of ${coin} FAILED: ${(e as Error).message}. Check the position in MetaMask now.`);
  }
}

async function getSnapshot(feedSymbol: string, cacheSec = 60): Promise<Snapshot> {
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (feedSymbol.startsWith("gt:")) {
        if (!discovery) throw new Error("discovery is off");
        return buildSnapshot(feedSymbol, await discovery.candles(feedSymbol.slice(3), cacheSec));
      }
      return buildSnapshot(feedSymbol, await fetchCandles(feedSymbol, cfg.candleInterval));
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 2) await sleep(3000);
    }
  }
  throw lastErr!;
}

// Ask the AI, enforce the version pin and count failures. Returns a verdict or null.
async function askJudge(asset: Asset, snap: Snapshot, holding: boolean, reason: string): Promise<{ verdict: Verdict | null; model?: string }> {
  const st = s();
  st.lastAiCallAt[asset.name] = Date.now();
  const facts = asset.discovered ? discovery?.factsFor(asset.name) : undefined;
  const r = await judge.ask(snap, holding, `${asset.name}: ${reason}`, facts as Record<string, unknown> | undefined);
  if (!r.ok) {
    aiFailures++;
    store.journal({ event: "ai_error", asset: asset.name, error: r.error, malformed: r.malformed, consecutive: aiFailures });
    if (aiFailures >= cfg.maxAiFailures) await halt(`${aiFailures} AI failures in a row (${r.error})`);
    return { verdict: null };
  }
  aiFailures = 0;
  if (!st.pinnedModel) {
    st.pinnedModel = r.model;
    store.save();
    await tg.send(`📌 Model pinned to ${r.model}`);
  }
  if (r.model !== st.pinnedModel) {
    store.journal({ event: "model_mismatch", expected: st.pinnedModel, got: r.model });
    await halt(`a different model version answered (${r.model}, pinned ${st.pinnedModel}). Review /calibration, then /repin`);
    return { verdict: null };
  }
  return { verdict: r.verdict, model: r.model };
}

// Exits for one held coin. Returns true if its data stopped and the desk was halted.
async function managePosition(pos: import("./state.js").Position, snapByFeed: Record<string, Snapshot>): Promise<boolean> {
  const st = s();
  const asset = assetByName(pos.asset);
  let snap = snapByFeed[asset.feedSymbol];
  if (asset.discovered) {
    try {
      snap = await getSnapshot(asset.feedSymbol, cfg.pollSec);
      // Use the live on-chain sell price for exits: thin coins can move between candles
      const q = await exec.quote(asset, "sell", pos.baseAmount, nativeUsd);
      snap = { ...snap, price: q.price };
      lastPrice[asset.name] = q.price;
      lastSnaps[asset.name] = snap;
    } catch (e) {
      store.journal({ event: "data_error", feed: asset.feedSymbol, error: (e as Error).message });
      snap = undefined as unknown as Snapshot;
    }
  }
  if (!snap) {
    await halt(`market data for ${asset.name} stopped updating`);
    await emergencyExit(asset.name, `${asset.name} market data stopped after 2 retries`);
    return true;
  }
  clearDataHalt();
  store.mark(lastPrice);
  if (snap.live_price) snap = { ...snap, price: snap.live_price }; // manage the position on the current price
  if (snap.price > pos.peakPrice) {
    pos.peakPrice = snap.price;
    store.save();
  }
  const trigger = checkTriggers(snap, pos, cfg);
  if (trigger.kind === "none") return false;
  let verdict: Verdict | null = null;
  let model: string | undefined;
  if (trigger.kind === "exit_candidate") {
    // Soft exit signals can persist for many ticks. Re-ask at most every EXIT_AI_COOLDOWN_SEC to keep AI costs down.
    // Hard exits (stop loss, take profit, trailing stop) are checked by code every tick regardless.
    if (Date.now() - (st.lastAiCallAt[asset.name] ?? 0) < cfg.exitAiCooldownSec * 1000) return false;
    if (lastAiCandle[asset.name] === snap.time) return false; // already asked about this candle
    lastAiCandle[asset.name] = snap.time;
    ({ verdict, model } = await askJudge(asset, snap, true, trigger.reason));
  }
  const decision = decide(trigger, verdict, cfg);
  store.journal({ event: "decision", asset: asset.name, trigger, snapshot: snap, verdict, model, decision });
  if (decision.action === "sell") await trade(asset, "sell", snap, decision.why, true, verdict ?? undefined);
  return false;
}

async function tick() {
  store.rollDay();
  const st = s();
  if (cfg.killSwitch) return;

  // 1. Scout: snapshots for every coin (plus the gas coin), in parallel
  const feeds = new Set(activeAssets.map((a) => a.feedSymbol));
  feeds.add(cfg.chain.nativeFeedSymbol);
  const feedList = [...feeds];
  const results = await Promise.allSettled(feedList.map((f) => getSnapshot(f)));
  const snapByFeed: Record<string, Snapshot> = {};
  results.forEach((r, i) => {
    if (r.status === "fulfilled") snapByFeed[feedList[i]] = r.value;
    else store.journal({ event: "data_error", feed: feedList[i], error: (r.reason as Error).message });
  });
  // Live prices: stops, trailing stops and price-safety checks use the current price, not the last completed candle
  try {
    const live = await fetchLivePrices(Object.keys(snapByFeed));
    for (const [f, sn] of Object.entries(snapByFeed)) if (live[f]) sn.live_price = live[f];
  } catch (e) {
    store.journal({ event: "data_error", feed: "live prices", error: (e as Error).message });
  }
  if (snapByFeed[cfg.chain.nativeFeedSymbol]) nativeUsd = snapByFeed[cfg.chain.nativeFeedSymbol].live_price ?? snapByFeed[cfg.chain.nativeFeedSymbol].price;
  // Bigger picture and sentiment: always fetched (cached) so Claude sees them; the filters decide whether they block buys
  const btcUp = await trend1h("BTCUSDT");
  const ups: (boolean | undefined)[] = [];
  for (const a of activeAssets) ups.push(await trend1h(a.feedSymbol));
  const known = ups.filter((u) => u !== undefined);
  const breadth = known.length ? Math.round((known.filter(Boolean).length / known.length) * 100) : undefined;
  const fg = await currentFearGreed();
  const btcDay = await btcDailyUp();
  for (const f of Object.keys(snapByFeed)) {
    snapByFeed[f].btc_daily_uptrend = btcDay;
    snapByFeed[f].btc_1h_uptrend = btcUp;
    snapByFeed[f].coin_1h_uptrend = await trend1h(f);
    snapByFeed[f].fear_greed = fg;
    snapByFeed[f].market_breadth_pct = breadth;
  }
  lastSentiment = { fearGreed: fg, breadthPct: breadth, btcUp, btcDailyUp: btcDay };
  for (const a of activeAssets) {
    const sn = snapByFeed[a.feedSymbol];
    if (sn) {
      lastPrice[a.name] = sn.live_price ?? sn.price;
      lastSnaps[a.name] = sn;
    }
  }
  lastTickAt = Date.now();

  // 2. Manage every coin we hold (exits are checked for each, every tick)
  for (const pos of [...st.positions]) {
    try {
      const stopped = await managePosition(pos, snapByFeed);
      if (stopped) return; // data stopped: halted and sold, skip buying this tick
    } catch (e) {
      store.journal({ event: "error", where: `manage ${pos.asset}`, error: (e as Error).message });
    }
  }
  const holding = st.positions.map((p) => p.asset);
  const slotsFree = st.positions.length < cfg.maxPositions;
  if (!slotsFree) {
    lastTickNote = `holding ${holding.join(", ")} (max ${cfg.maxPositions}): watching exits only`;
    return;
  }

  // 3. A slot is free: scan every coin we don't hold for a trend starting
  const available = activeAssets.filter((a) => snapByFeed[a.feedSymbol] && !holding.includes(a.name));
  if (!available.length) {
    if (!activeAssets.some((a) => snapByFeed[a.feedSymbol])) await halt("market data stopped updating for every coin");
    return;
  }
  clearDataHalt();
  store.mark(lastPrice);
  if (st.paused || st.haltedReason) {
    lastTickNote = st.haltedReason ? `NOT scanning for buys: halted (${st.haltedReason})` : "NOT scanning for buys: paused (/resume)";
    return;
  }
  lastTickNote = holding.length ? `holding ${holding.join(", ")}; scanning for buys (${cfg.maxPositions - holding.length} slot${cfg.maxPositions - holding.length > 1 ? "s" : ""} free)` : "scanning for buys";

  // A queued /testbuy skips the signal but runs everything else for real (paper only)
  if (pendingTestBuy && cfg.mode === "paper") {
    const asset = assetByName(pendingTestBuy);
    pendingTestBuy = null;
    const snap = lastSnaps[asset.name];
    if (!snap) {
      await tg.send(`🧪 Test buy of ${asset.name}: no market data right now.`);
      return;
    }
    const trigger: Trigger = { kind: "entry_candidate", setup: "test", reason: "TEST: manual test buy requested via Telegram" };
    const { verdict, model } = await askJudge(asset, snap, false, trigger.reason);
    const wouldHave = decide({ ...trigger, setup: "trend" }, verdict, cfg);
    await tg.send(
      `🧪 Test buy of ${asset.name}. Claude's view: ${verdict ? `${verdict.regime}, setup ${verdict.setup_score}/3, action ${verdict.action} (${verdict.action_confidence})` : "no answer"}\n` +
        `Normal rules would have said: ${wouldHave.action.toUpperCase()} (${wouldHave.why}). Continuing as a test anyway.`,
    );
    store.journal({ event: "decision", asset: asset.name, trigger, snapshot: snap, verdict, model, decision: { action: "buy", why: "test buy (rules bypassed)" } });
    await trade(asset, "buy", snap, "test buy via /testbuy", false, verdict ?? undefined, "test");
    return;
  }

  // Coin discovery: refresh the watchlist (rate-limited inside) and add watched coins to this scan
  const scanList: Asset[] = [...available];
  if (discovery) {
    try {
      await discovery.refresh(nativeUsd);
    } catch (e) {
      store.journal({ event: "error", where: "discovery", error: (e as Error).message });
    }
    for (const w of discovery.watch.values()) {
      if (holding.includes(w.asset.name)) continue;
      try {
        const sn = await getSnapshot(w.asset.feedSymbol, 60);
        sn.btc_1h_uptrend = lastSentiment.btcUp;
        sn.btc_daily_uptrend = lastSentiment.btcDailyUp;
        sn.coin_1h_uptrend = true; // no 1h feed for discovered coins: the bitcoin check still applies
        sn.fear_greed = lastSentiment.fearGreed;
        sn.market_breadth_pct = lastSentiment.breadthPct;
        snapByFeed[w.asset.feedSymbol] = sn;
        lastSnaps[w.asset.name] = sn;
        lastPrice[w.asset.name] = sn.price;
        scanList.push(w.asset);
      } catch (e) {
        store.journal({ event: "data_error", feed: w.asset.feedSymbol, error: (e as Error).message });
      }
    }
  }

  const candidates: { asset: Asset; snap: Snapshot; trigger: Trigger; score: number }[] = [];
  for (const asset of scanList) {
    const snap = snapByFeed[asset.feedSymbol];
    const trigger = checkTriggers(snap, null, cfg, { allowDip: !asset.discovered }); // no dip-buying unknown coins
    if (trigger.kind !== "entry_candidate") continue;
    if (Date.now() - (st.lastAiCallAt[asset.name] ?? 0) < cfg.aiCooldownSec * 1000) continue; // asked recently
    if (lastAiCandle[asset.name] === snap.time) continue; // already asked about this candle
    // Rank in code: volume surge plus momentum relative to the coin's own volatility
    const strength = trigger.setup === "dip" ? -snap.return_15bars_pct : Math.max(0, snap.return_15bars_pct);
    const score = snap.volume_vs_20bar_avg + strength / Math.max(snap.atr_14_pct, 0.01);
    candidates.push({ asset, snap, trigger, score });
  }
  if (!candidates.length) return;
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0]; // only the strongest signal costs an AI call this tick
  store.journal({ event: "candidates", ranked: candidates.map((c) => ({ asset: c.asset.name, score: +c.score.toFixed(2), why: c.trigger.reason })) });

  lastAiCandle[best.asset.name] = best.snap.time;
  const { verdict, model } = await askJudge(best.asset, best.snap, false, best.trigger.reason);
  const decision = decide(best.trigger, verdict, cfg, { discovered: best.asset.discovered });
  if (best.asset.discovered && decision.action === "hold" && decision.why.includes("rug risk")) discovery?.remove(best.asset.name, decision.why, 24);
  store.journal({ event: "decision", asset: best.asset.name, trigger: best.trigger, snapshot: best.snap, verdict, model, decision });
  if (decision.action === "buy" && best.trigger.kind === "entry_candidate")
    await trade(best.asset, "buy", best.snap, decision.why, false, verdict ?? undefined, best.trigger.setup);
}

function clearDataHalt() {
  const st = s();
  if (st.haltedReason?.startsWith("market data")) {
    st.haltedReason = null;
    store.save();
    void tg.send("✅ Market data is back. Buying re-enabled.");
  }
}

async function main() {
  console.log(`AI trader starting | mode=${cfg.mode} chain=${cfg.chain.name} dex=${cfg.chain.dexName} approval=${cfg.approvalMode} coins=${cfg.assets.map((a) => a.name).join(",")}`);
  if (cfg.mode === "live") console.log(`Bot wallet: ${exec.address}`);
  tg.startPolling();
  startDashboard(cfg, store, {
    prices: () => lastPrice,
    coins: () => activeAssets.map((a) => a.name),
    cash: async () => (await exec.balances(s(), activeAssets[0])).quote,
    scan: () => ({ rows: scanRows(), lastTickAt, note: lastTickNote, sentiment: lastSentiment }),
    backtest: () => {
      const r = lastBacktest();
      return { running: backtestRunning, report: r };
    },
    discovery: () =>
      discovery
        ? {
            on: true,
            lastRefreshAt: discovery.lastRefreshAt,
            note: discovery.lastRefreshNote,
            watching: [...discovery.watch.values()].map((w) => ({ coin: w.asset.name, address: w.asset.address, facts: w.facts })),
            rejections: discovery.rejections.slice(0, 15),
          }
        : { on: false },
  });
  await tg.send(`⏳ Starting up (${cfg.mode}, ${cfg.chain.name}). Checking coins on-chain...`);
  const warn = storageWarning();
  if (warn) await tg.send(warn);
  else if (store.freshStart) await tg.send("🗂 No saved history found: starting a fresh account. (Expected on the first run after attaching storage.)");
  else {
    const tot = store.totals();
    await tg.send(`🗂 History restored: ${tot.trades} closed trades, total P&L ${tot.pnl >= 0 ? "+" : "−"}$${Math.abs(tot.pnl).toFixed(2)}${s().positions.length ? `, holding ${s().positions.map((p) => p.asset).join(", ")}` : ""}.`);
  }

  // Check every coin's token contract on-chain before trading anything
  const { ok, problems } = await exec.verifyAssets(cfg.assets);
  activeAssets = ok;
  if (problems.length) {
    console.error("Token check problems:", problems);
    await tg.send(`⚠️ Token check disabled some coins:\n${problems.join("\n")}`);
  }
  if (!activeAssets.length) throw new Error("No coins passed the on-chain token check");

  await tg.send(
    `🤖 Bot started (${cfg.mode}, ${cfg.chain.name}, approval ${cfg.approvalMode}).\nCoins: ${activeAssets.map((a) => a.name).join(", ")}${discovery ? "\n🔎 Coin discovery ON (/discover)" : ""}\nSend /status any time.`,
  );

  let busy = false;
  const run = async () => {
    if (busy) return; // never overlap ticks (e.g. while waiting for an approval)
    busy = true;
    try {
      await tick();
      tickErrors = 0;
      // Live: wallet check once prices are known, then hourly
      if (cfg.mode === "live" && Object.keys(lastPrice).length && Date.now() - lastReconcileAt > 3_600_000) await reconcileWallet();
    } catch (e) {
      tickErrors++;
      store.journal({ event: "error", error: (e as Error).message, consecutive: tickErrors });
      if (tickErrors === 1) await tg.send(`⚠️ Error: ${(e as Error).message}`);
      if (tickErrors >= cfg.maxTickErrors) await halt(`${tickErrors} errors in a row (${(e as Error).message})`);
    } finally {
      busy = false;
    }
  };
  await run();
  setInterval(run, cfg.pollSec * 1000);
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    store.save();
    process.exit(0);
  });
}

main().catch((e) => reportFatal(e));
