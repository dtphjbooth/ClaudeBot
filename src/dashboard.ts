// Read-only web dashboard, served by the bot itself (on Railway: Settings → Networking → Generate Domain).
// Protected by DASHBOARD_PASSWORD. If no password is set, the dashboard does not start.
// It has no buttons that trade or change settings: control stays in Telegram and Railway.
import http from "node:http";
import crypto from "node:crypto";
import type { Config } from "./config.js";
import { dailyLimitUsd } from "./risk.js";
import type { Store } from "./state.js";

export interface LiveView {
  prices: () => Record<string, number>;
  coins: () => string[];
  cash: () => Promise<number | null>;
  scan: () => { rows: any[]; lastTickAt: number; note: string; sentiment?: any };
  discovery: () => any;
  scout: () => any;
  backtest: () => any;
  stockJournal?: () => any[] | null; // the stock desk's Trade Journal (null if the desk is off)
  stockCsv?: () => string | null;
}

function safeEqual(a: string, b: string) {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function startDashboard(cfg: Config, store: Store, live: LiveView) {
  const password = process.env.DASHBOARD_PASSWORD?.trim();
  if (!password) {
    console.log("Dashboard off: set DASHBOARD_PASSWORD to enable it.");
    return;
  }
  const port = Number(process.env.PORT || 8080);

  const server = http.createServer(async (req, res) => {
    // Basic auth: any username, the password must match
    const auth = req.headers.authorization ?? "";
    const given = auth.startsWith("Basic ") ? Buffer.from(auth.slice(6), "base64").toString().split(":").slice(1).join(":") : "";
    if (!safeEqual(given, password)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="ClaudeBot"', "content-type": "text/plain" });
      res.end("Password required");
      return;
    }
    const sec = { "x-frame-options": "DENY", "x-content-type-options": "nosniff", "cache-control": "no-store" };

    if (req.url === "/api/data") {
      try {
        res.writeHead(200, { "content-type": "application/json", ...sec });
        res.end(JSON.stringify(await buildData(cfg, store, live)));
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json", ...sec });
        res.end(JSON.stringify({ error: (e as Error).message }));
      }
      return;
    }
    // The stock desk's Trade Journal (Roan's columns), as a page and as a CSV to open in a spreadsheet
    if (req.url === "/stocks.csv") {
      const csv = live.stockCsv?.();
      res.writeHead(csv ? 200 : 404, { "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="trade-journal.csv"', ...sec });
      res.end(csv ?? "stock desk off");
      return;
    }
    if (req.url === "/stocks") {
      const rows = live.stockJournal?.();
      const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
      const cols = ["TIME", "BOT", "TICKER", "IDEA", "SCORE", "ENTRY", "STOP", "TARGET", "SIZE", "RISK CHECK", "STATUS", "RESULT", "LESSON"];
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...sec });
      res.end(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Stock desk journal</title>` +
          `<style>body{font:13px system-ui;margin:12px;background:#0f1115;color:#e6e6e6}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #2a2f3a;padding:6px;text-align:left;vertical-align:top}th{position:sticky;top:0;background:#161a22}a{color:#8ab4ff}</style>` +
          `<h2>📈 Stock desk · Trade Journal</h2><p><a href="/">← crypto dashboard</a> · <a href="/stocks.csv">download CSV</a></p>` +
          (rows
            ? `<div style="overflow-x:auto"><table><tr>${cols.map((c) => `<th>${c}</th>`).join("")}</tr>${[...rows].reverse().slice(0, 400).map((r) => `<tr>${cols.map((c) => `<td>${esc(c === "TIME" ? String(r[c]).slice(0, 16).replace("T", " ") : r[c])}</td>`).join("")}</tr>`).join("")}</table></div>`
            : "<p>The stock desk is off: add ALPACA_KEY_ID and ALPACA_SECRET.</p>"),
      );
      return;
    }
    if (req.url === "/" || req.url?.startsWith("/?")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...sec });
      res.end(PAGE);
      return;
    }
    res.writeHead(404, sec);
    res.end();
  });
  server.listen(port, () => console.log(`Dashboard listening on port ${port}`));
}

async function buildData(cfg: Config, store: Store, live: LiveView) {
  const st = store.state;
  const prices = live.prices();
  const trades = store.readTail(store.tradesFile, 2_000_000);
  const journal = store.readTail(store.journalPath, 600_000);

  // Equity curve: starting cash plus cumulative realised P&L after each sell
  let cum = 0;
  const equity = [{ t: trades[0]?.time ?? new Date().toISOString(), v: 0 }];
  for (const t of trades) if (t.side === "sell" && typeof t.pnlUsd === "number") equity.push({ t: t.time, v: +(cum += t.pnlUsd).toFixed(2) });

  const sells = trades.filter((t) => t.side === "sell" && typeof t.pnlUsd === "number");
  const wins = sells.filter((t) => t.pnlUsd > 0).length;

  const positions = st.positions.map((p) => {
    const price = prices[p.asset];
    return { ...p, assetInfo: undefined, price: price ?? null, unrealised: price ? p.baseAmount * price - p.costUsd : null };
  });

  const decisions = journal
    .filter((e) => e.event === "decision")
    .slice(-40)
    .reverse()
    .map((e) => ({
      time: e.time,
      asset: e.asset,
      trigger: e.trigger?.reason,
      action: e.decision?.action,
      why: e.decision?.why,
      regime: e.verdict?.regime,
      confidence: e.verdict?.action_confidence,
      setup: e.verdict?.setup_score,
    }));
  const alerts = journal
    .filter((e) => ["halt", "ai_error", "error", "data_error", "model_mismatch"].includes(e.event))
    .slice(-8)
    .reverse()
    .map((e) => ({ time: e.time, event: e.event, detail: e.reason ?? e.error ?? `${e.expected} → ${e.got}` }));

  return {
    mode: cfg.mode,
    chain: cfg.chain.name,
    dex: cfg.chain.dexName,
    approval: cfg.approvalMode,
    paused: st.paused,
    halted: st.haltedReason,
    killSwitch: cfg.killSwitch,
    model: st.pinnedModel,
    cash: await live.cash().catch(() => null),
    // What you've put in: paper start + deposits (live: deposits, including the first funding)
    startCash: (cfg.mode === "paper" ? cfg.paperStartUsd : 0) + st.netDepositsUsd || null,
    todayPnl: st.realizedPnlTodayUsd,
    startedAt: st.startedAt,
    tradesToday: st.tradesToday,
    totalPnl: +cum.toFixed(2),
    closedTrades: sells.length,
    byLane: store.totalsByLane(),
    winRate: sells.length ? wins / sells.length : null,
    positions,
    maxPositions: cfg.maxPositions,
    reservePct: cfg.cashReservePct,
    prices: live.coins().map((c) => ({ coin: c, price: prices[c] ?? null })),
    equity,
    trades: trades.slice(-20).reverse(),
    decisions,
    alerts,
    limits: {
      maxTradeUsd: cfg.maxTradeUsd,
      dailyLossLimitUsd: dailyLimitUsd(st, cfg),
      stopLossPct: cfg.stopLossPct,
      takeProfitPct: cfg.takeProfitPct,
    },
    scan: live.scan(),
    discovery: live.discovery(),
    scout: live.scout(),
    backtest: live.backtest(),
    updated: new Date().toISOString(),
  };
}

const PAGE = /* html */ `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClaudeBot</title>
<style>
  :root { --bg:#111; --card:#191919; --line:#2a2a2a; --t1:#efefef; --t2:#9c9c9c; --series:#338ced; --good:#0aac23; --bad:#dc3c3d; --warn:#fbb315; }
  * { box-sizing:border-box } body { margin:0; background:var(--bg); color:var(--t1); font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  header { display:flex; flex-wrap:wrap; gap:8px; align-items:center; padding:14px 16px; border-bottom:1px solid var(--line); }
  h1 { font-size:17px; margin:0 8px 0 0 } .pill { white-space:nowrap; display:inline-block; margin:2px 0; padding:3px 9px; border-radius:99px; background:var(--card); border:1px solid var(--line); color:var(--t2); font-size:12px }
  .pill.on { color:var(--t1) } .pill.warn { border-color:var(--warn); color:var(--warn) } .pill.bad { border-color:var(--bad); color:var(--bad) }
  main { padding:16px; display:grid; grid-template-columns:minmax(0,1fr); gap:14px; max-width:1100px; margin:auto }
  main > * { min-width:0 }
  .tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px }
  .label { color:var(--t2); font-size:12px } .big { font-size:24px; font-weight:600; margin-top:4px; font-variant-numeric:tabular-nums }
  .good { color:var(--good) } .bad { color:var(--bad) } .muted { color:var(--t2) }
  h2 { font-size:14px; margin:0 0 10px; font-weight:600 }
  table { width:100%; border-collapse:collapse; font-variant-numeric:tabular-nums } th,td { text-align:left; padding:7px 6px; border-bottom:1px solid var(--line); vertical-align:top }
  th { color:var(--t2); font-weight:500; font-size:12px } .scroll { overflow-x:auto } .nw { white-space:nowrap }
  .prices { display:flex; flex-wrap:wrap; gap:8px } .prices span { background:#222; border-radius:8px; padding:5px 9px }
  #chart { position:relative } #chart svg { width:100%; height:220px; display:block }
  #tip { position:absolute; pointer-events:none; background:#000; border:1px solid var(--line); border-radius:8px; padding:6px 8px; font-size:12px; display:none; white-space:nowrap }
  footer { color:var(--t2); font-size:12px; text-align:center; padding:6px 0 18px }
</style></head>
<body>
<header><h1>🤖 ClaudeBot</h1><span id="pills"></span></header>
<main>
  <div class="tiles" id="tiles"></div>
  <div class="card"><h2>Scanner: how close each coin is to a buy signal</h2><div id="scanNote" class="muted" style="margin-bottom:8px"></div><div class="scroll"><table id="scan"></table></div></div>
  <div class="card" id="scoutCard"><h2>📰 Scout (news agent)</h2><div id="scoutNote" class="muted" style="margin-bottom:8px"></div><div id="scoutBody"></div></div>
  <div class="card" id="discCard"><h2>🔎 Coin discovery</h2><div id="discNote" class="muted" style="margin-bottom:8px"></div><div class="scroll"><table id="disc"></table></div><h2 style="margin-top:14px">Recently rejected</h2><div class="scroll"><table id="rej"></table></div></div>
  <div class="card"><h2>Realised P&amp;L over time (USD)</h2><div id="chart"><svg id="svg"></svg><div id="tip"></div></div><div id="chartNote" class="muted"></div></div>
  <div class="card"><h2>📊 Backtest</h2><div id="btNote" class="muted" style="margin-bottom:8px"></div><div id="btChecks"></div><div class="scroll"><table id="bt"></table></div></div>
  <div class="card"><h2>Recent trades</h2><div class="scroll"><table id="trades"></table></div></div>
  <div class="card"><h2>What the bot looked at (latest first)</h2><div class="scroll"><table id="decisions"></table></div></div>
  <div class="card" id="alertsCard"><h2>Alerts</h2><div class="scroll"><table id="alerts"></table></div></div>
</main>
<footer id="foot"></footer>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c]));
const usd = (n, d=2) => n == null ? "–" : (n < 0 ? "−$" : "$") + Math.abs(n).toFixed(d);
const signed = (n) => n == null ? "–" : (n > 0 ? "▲ +" : n < 0 ? "▼ " : "") + usd(n).replace("−", "−");
const cls = (n) => n > 0 ? "good" : n < 0 ? "bad" : "";
const price = (p) => p == null ? "?" : p >= 100 ? p.toFixed(2) : p >= 1 ? p.toFixed(3) : p.toPrecision(4);
const time = (t) => new Date(t).toLocaleString([], { day:"numeric", month:"short", hour:"2-digit", minute:"2-digit" });

function render(d) {
  const pills = [
    ['<b>' + d.mode.toUpperCase() + '</b>', 'on'],
    [d.chain + ' · ' + d.dex, ''],
    ['approval: ' + d.approval, ''],
    d.halted ? ['🛑 halted: ' + esc(d.halted), 'bad'] : d.paused ? ['⏸ paused', 'warn'] : ['● running', 'on'],
  ];
  if (d.killSwitch) pills.push(['KILL SWITCH ON', 'bad']);
  $("pills").innerHTML = pills.map(([t, c]) => '<span class="pill ' + c + '">' + t + '</span>').join(" ");

  const ps = d.positions || [];
  const tiles = [
    (() => {
      const posVal = ps.reduce((a, p) => a + (p.price ? p.baseAmount * p.price : p.costUsd), 0);
      const eq = d.cash == null ? null : d.cash + posVal;
      return d.startCash && eq != null
        ? ["Account value", usd(eq), cls(eq - d.startCash), "cash " + usd(d.cash) + " · put in " + usd(d.startCash, 0) + " (" + signed(eq - d.startCash) + ")"]
        : ["Cash", usd(d.cash), "", ""];
    })(),
    ["Total realised P&L", signed(d.totalPnl), cls(d.totalPnl), d.closedTrades + " closed trades since " + new Date(d.startedAt).toLocaleDateString([], { day: "numeric", month: "short" })],
    ["By lane", Object.keys(d.byLane || {}).length ? "" : "–", "", Object.entries(d.byLane || {}).map(([k, v]) => ({ main: "main coins", trend: "🔭 trending", new: "🆕 new", mover: "📈 movers" }[k] || esc(k)) + ' <span class="' + cls(v.pnl) + '">' + signed(v.pnl) + '</span> (' + v.trades + ')').join("<br>") || "no closed trades yet"],
    ["Today", signed(d.todayPnl), cls(d.todayPnl), d.tradesToday + " trades · limit −" + usd(d.limits.dailyLossLimitUsd, 0)],
    ["Win rate", d.winRate == null ? "–" : Math.round(d.winRate * 100) + "%", "", "target +" + d.limits.takeProfitPct + "% · stop −" + d.limits.stopLossPct + "%"],
    ["Positions", ps.length ? ps.length + " of " + d.maxPositions : "Flat", "", ps.length ? ps.map((p) => esc(p.asset) + " @ $" + price(p.entryPrice) + (p.unrealised != null ? ' <span class="' + cls(p.unrealised) + '">' + signed(p.unrealised) + '</span>' : "")).join("<br>") : "up to " + d.maxPositions + " coins · " + d.reservePct + "% kept in USDT"],
  ];
  $("tiles").innerHTML = tiles.map(([l, v, c, sub]) => '<div class="card"><div class="label">' + l + '</div><div class="big ' + c + '">' + v + '</div><div class="label">' + sub + '</div></div>').join("");
  const sc = d.scan;
  const se = sc.sentiment || {};
  $("scanNote").innerHTML = '<div>Bear-market switch: <b>' + (se.btcDailyUp === undefined ? "?" : se.btcDailyUp ? "BTC above its 50-day average: buying allowed" : "BTC below its 50-day average: no buying") + '</b></div><div>Sentiment: <b>Fear &amp; Greed ' + (se.fearGreed ?? "?") + '</b> <span class="muted">(Crypto Fear &amp; Greed Index by alternative.me)</span> · ' + (se.breadthPct ?? "?") + '% of coins in 1h uptrends · BTC 1h ' + (se.btcUp === undefined ? "?" : se.btcUp ? "up" : "down") + '</div>' + (sc.lastTickAt ? "Last check " + Math.round((Date.now() - sc.lastTickAt) / 1000) + "s ago · " : "") +
    (sc.note.startsWith("NOT") ? '<b class="bad">' + esc(sc.note) + '</b>' : esc(sc.note));
  $("scan").innerHTML = '<tr><th>Coin</th><th>Price</th><th>To breakout</th><th>Volume</th><th>15-min move</th><th>Trend / RSI</th><th>Signal</th></tr>' +
    sc.rows.map((r) => r.missing ? '<tr><td>' + esc(r.coin) + '</td><td colspan="6" class="muted">no data</td></tr>' :
      '<tr><td><b>' + esc(r.coin) + '</b></td><td class="nw">$' + price(r.price) + '</td>' +
      '<td class="nw ' + (r.pctToBreakout <= 0 ? 'good' : '') + '">' + (r.pctToBreakout <= 0 ? '▲ above' : r.pctToBreakout.toFixed(2) + '% below') + '</td>' +
      '<td class="nw ' + (r.volume >= r.volumeNeed ? 'good' : '') + '">' + r.volume + 'x <span class="muted">/ ' + r.volumeNeed + 'x</span></td>' +
      '<td class="nw ' + (r.move15 >= r.move15Need ? 'good' : '') + '">' + r.move15 + '% <span class="muted">/ ' + r.move15Need + '%</span></td>' +
      '<td class="nw">' + esc(r.emas) + ' · RSI ' + r.rsi + (r.dipReady ? ' <span class="good">· oversold</span>' : '') + (r.chaotic ? ' <span class="bad">· too volatile</span>' : '') + '</td>' +
      '<td>' + (r.result.kind === 'entry_candidate' ? '🟢 <b>yes</b>' : '<span class="muted">' + esc(r.result.reason) + '</span>') + '</td></tr>').join("");

  const dc = d.discovery;
  $("discCard").style.display = dc.on ? "" : "none";
  if (dc.on) {
    $("discNote").textContent = (dc.lastRefreshAt ? "Last refresh " + Math.round((Date.now() - dc.lastRefreshAt) / 60000) + " min ago · " : "") + dc.note;
    $("disc").innerHTML = dc.watching.length
      ? '<tr><th>Coin</th><th>Lane</th><th>Liquidity</th><th>Pool age</th><th>Holders</th><th>Top wallet</th><th>Tax</th><th>Round trip</th></tr>' +
        dc.watching.map((w) => '<tr><td class="nw"><b>' + esc(w.coin) + '</b></td><td class="nw">' + (w.facts.lane === 'mover' ? '📈 mover ' + (w.facts.priceChange1hPct > 0 ? '+' : '') + w.facts.priceChange1hPct + '% · ' + w.facts.volumeSpike + 'x vol' : w.facts.lane === 'trend' ? '🔭 trending (daily)' : '🆕 new') + (w.facts.scoutTip ? ' · 📰' : '') + '</td><td class="nw">$' + Math.round(w.facts.liquidityUsd / 1000) + 'k</td><td class="nw">' + (w.facts.poolAgeHours < 48 ? w.facts.poolAgeHours.toFixed(1) + 'h' : Math.round(w.facts.poolAgeHours / 24) + 'd') + '</td><td>' + (w.facts.holderCount ?? '?') + '</td><td>' + (w.facts.topHolderPct ?? '?') + '%</td><td class="nw">' + (w.facts.buyTaxPct ?? '?') + ' / ' + (w.facts.sellTaxPct ?? '?') + '%</td><td>−' + (w.facts.roundTripLossPct ?? '?') + '%</td></tr>').join("")
      : '<tr><td class="muted">No coins have passed every check yet. That\'s normal: most new coins fail.</td></tr>';
    $("rej").innerHTML = dc.rejections.length
      ? dc.rejections.map((r) => '<tr><td class="nw">' + time(r.time) + '</td><td class="nw">' + esc(r.token) + '</td><td class="muted">' + esc(r.reason) + '</td></tr>').join("")
      : '<tr><td class="muted">Nothing checked yet.</td></tr>';
  }

  const sco = d.scout;
  $("scoutCard").style.display = sco.on ? "" : "none";
  if (sco.on) {
    $("scoutNote").textContent = (sco.lastRunAt ? "Last run " + Math.round((Date.now() - sco.lastRunAt) / 60000) + " min ago · " : "") + sco.note;
    const b = sco.brief;
    $("scoutBody").innerHTML = (b
      ? '<div style="margin-bottom:6px"><b>Mood:</b> ' + esc(b.marketMood) + '</div>' +
        Object.values(b.coins).map((c) => '<div>' + (c.newsRisk >= 0.6 ? '🔴' : c.sentiment > 0.3 ? '🟢' : '⚪️') + ' <b>' + esc(c.coin) + '</b> ' + esc(c.summary) + ' <span class="muted">risk ' + c.newsRisk + ' · sentiment ' + c.sentiment + '</span></div>').join("") +
        (b.watch.length ? '<div style="margin-top:6px"><b>Suggested to Discovery:</b> ' + b.watch.map((w) => esc(w.symbol) + ' <span class="muted">(' + esc(w.why) + ')</span>').join(" · ") + '</div>' : '')
      : '<div class="muted">No brief yet.</div>') +
      (sco.headlines.length ? '<div class="muted" style="margin-top:8px">' + sco.headlines.map((h) => esc(h.source) + ': ' + esc(h.title)).join("<br>") + '</div>' : '');
  }

  const bt = d.backtest, br = bt.report;
  if (!br || !br.combos || !br.hold) {
    $("btNote").textContent = bt.running ? "Running… results will appear here." : "No strategy-lab run yet. Send /backtest in Telegram (e.g. /backtest 365, or /backtest 365 wide).";
    $("btChecks").innerHTML = ""; $("bt").innerHTML = "";
  } else {
    const pc = (n) => (n == null || !isFinite(n) ? "?" : (n >= 0 ? "+" : "") + n.toFixed(1) + "%");
    $("btNote").textContent = (bt.running ? "New run in progress · " : "") + "Last run " + time(br.ranAt) + " · " + br.days + " days (chosen on " + br.tuneDays + ", checked on " + br.checkDays + " unseen) · " + br.coins.length + " coins" + (br.wide ? " (wide)" : "") + " · code rules only";
    const p = br.pick;
    $("btChecks").innerHTML =
      '<div style="margin-bottom:6px">Buy and hold: coins ' + pc(br.hold.tuneAvgPct) + ' then ' + pc(br.hold.checkAvgPct) + ' · BTC ' + pc(br.hold.btcTunePct) + ' then ' + pc(br.hold.btcCheckPct) + '</div>' +
      (p ? '<div style="margin-bottom:6px">Pick (strongest family): <b>' + esc(p.name) + '</b> · tuning <span class="' + cls(p.tune.pnlUsd) + '">' + signed(p.tune.pnlUsd) + '</span> · unseen <span class="' + cls(p.check.pnlUsd) + '">' + signed(p.check.pnlUsd) + '</span></div>' : '') +
      (br.pickTradable ? '<div style="margin-bottom:6px">Bot\'s own coins only: tuning <span class="' + cls(br.pickTradable.tune.pnlUsd) + '">' + signed(br.pickTradable.tune.pnlUsd) + '</span> · unseen <span class="' + cls(br.pickTradable.check.pnlUsd) + '">' + signed(br.pickTradable.check.pnlUsd) + '</span></div>' : '') +
      (br.sizes && br.sizes.length ? '<div style="margin:6px 0"><b>Coins at once</b> <span class="muted">(pick over the whole period · P&amp;L · worst drop · trades)</span>' + br.sizes.map((z) => '<div>' + esc(z.label) + ': <span class="' + cls(z.pnlUsd) + '">' + signed(z.pnlUsd) + '</span> <span class="muted">(' + pc(z.returnPct) + ') · −' + z.maxDrawdownPct.toFixed(1) + '% · ' + z.trades + '</span></div>').join("") + '</div>' : '') +
      (br.families ? '<div style="margin:6px 0"><b>Strategy families</b> ' + br.families.slice(0, 5).map((f) => '<div>' + (f.profitable === f.total ? '🟢' : f.profitable > f.total / 2 ? '🟡' : '🔴') + ' ' + esc(f.name) + ' <span class="muted">' + f.profitable + '/' + f.total + ' profitable · avg ' + signed(f.avgPnl) + ' · ~' + Math.round(f.avgTrades) + ' trades</span></div>').join("") + '</div>' : '') +
      (br.exits ? '<div style="margin:6px 0"><b>Exit study</b> <span class="muted">(is it selling too early? pick, live number of coins)</span>' +
        '<div class="muted">After each sale, 10 / 20 candles later: ' + br.exits.afterSale.map((a) => esc(a.label) + ' ' + pc(a.after10) + ' / ' + pc(a.after20)).join(' · ') + '</div>' +
        br.exits.targetEffect.map((t) => '<div>' + esc(t.label) + ': tuning <span class="' + cls(t.avgTune) + '">' + signed(t.avgTune) + '</span> · unseen <span class="' + cls(t.avgCheck) + '">' + signed(t.avgCheck) + '</span></div>').join('') +
        '<div>Re-entry: avg ' + signed(br.exits.reentryEffect.avgWith) + ' with vs ' + signed(br.exits.reentryEffect.avgWithout) + ' without</div>' +
        '<div><b class="' + (br.exits.passes ? 'good' : 'muted') + '">' + (br.exits.passes && br.exits.best ? 'Better: ' + esc(br.exits.best.name) : 'No exit change beats the current settings') + '</b></div></div>' : '') +
      br.checks.map((c) => '<div>' + (c.info ? (c.pass ? '➕' : '➖') : c.pass ? '✅' : '❌') + ' ' + esc(c.label) + ' <span class="muted">' + esc(c.detail) + '</span></div>').join("") +
      '<div style="margin:6px 0 10px"><b class="' + (br.passed ? 'good' : 'bad') + '">' + (br.passed ? 'Passes: set ' + Object.entries(br.suggestedVariables).map(([k, v]) => k + '=' + v).join(', ') : 'Nothing passes yet') + '</b></div>';
    const rows = [...br.combos].sort((a, b) => b.totalPnl - a.totalPnl);
    $("bt").innerHTML = '<tr><th>Combination</th><th>Total</th><th>Tuning</th><th>Unseen</th><th>Trades</th><th>Win</th></tr>' +
      rows.map((x) => '<tr><td>' + esc(x.name) + '</td><td class="nw ' + cls(x.totalPnl) + '">' + signed(x.totalPnl) + '</td><td class="nw ' + cls(x.tune.pnlUsd) + '">' + signed(x.tune.pnlUsd) + '</td><td class="nw ' + cls(x.check.pnlUsd) + '">' + signed(x.check.pnlUsd) + '</td><td>' + x.totalTrades + '</td><td>' + Math.round(x.totalWinRate * 100) + '%</td></tr>').join("");
  }

  drawChart(d.equity);

  $("trades").innerHTML = d.trades.length
    ? '<tr><th>Time</th><th>Coin</th><th>Side</th><th>Price</th><th>P&amp;L</th><th>Why</th></tr>' +
      d.trades.map((t) => '<tr><td class="nw">' + time(t.time) + '</td><td>' + esc(t.asset) + '</td><td class="nw">' + (t.side === "buy" ? "🟢 buy" : "🔴 sell") + '</td><td class="nw">$' + price(t.price) + '</td><td class="nw ' + cls(t.pnlUsd) + '">' + (t.pnlUsd == null ? "" : signed(t.pnlUsd)) + '</td><td class="muted">' + esc(t.why) + '</td></tr>').join("")
    : '<tr><td class="muted">No trades yet.</td></tr>';

  $("decisions").innerHTML = d.decisions.length
    ? '<tr><th>Time</th><th>Coin</th><th>Signal</th><th>AI</th><th>Result</th></tr>' +
      d.decisions.map((x) => '<tr><td class="nw">' + time(x.time) + '</td><td>' + esc(x.asset) + '</td><td class="muted">' + esc(x.trigger) + '</td><td class="muted">' +
        (x.regime ? esc(x.regime) + ' · setup ' + x.setup + ' · ' + Math.round((x.confidence ?? 0) * 100) + '%' : '–') +
        '</td><td><b>' + esc(x.action) + '</b> <span class="muted">' + esc(x.why) + '</span></td></tr>').join("")
    : '<tr><td class="muted">Nothing has triggered yet. The bot only logs here when a coin shows a signal.</td></tr>';

  $("alertsCard").style.display = d.alerts.length ? "" : "none";
  $("alerts").innerHTML = d.alerts.map((a) => '<tr><td>' + time(a.time) + '</td><td>' + esc(a.event) + '</td><td class="muted">' + esc(a.detail) + '</td></tr>').join("");
  $("foot").textContent = "Model: " + (d.model ?? "not pinned yet") + " · updated " + new Date(d.updated).toLocaleTimeString() + " · refreshes every 15s · read-only";
}

function drawChart(pts) {
  const svg = $("svg"), tip = $("tip");
  const W = svg.clientWidth || 600, H = 220, L = 52, R = 12, T = 12, B = 26;
  if (pts.length < 2) { svg.innerHTML = ""; $("chartNote").textContent = "The line appears after the first closed trade."; return; }
  $("chartNote").textContent = "";
  let xs = pts.map((p) => +new Date(p.t)); const ys = pts.map((p) => p.v);
  if (Math.max(...xs) - Math.min(...xs) < 60000) xs = xs.map((x, i) => x + i * 60000); // trades within a minute: space them out
  const x0 = Math.min(...xs), x1 = Math.max(...xs) || x0 + 1;
  let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys); if (y0 === y1) { y0 -= 1; y1 += 1; }
  const pad = (y1 - y0) * 0.1; y0 -= pad; y1 += pad;
  const X = (v) => L + ((v - x0) / (x1 - x0 || 1)) * (W - L - R), Y = (v) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const ticks = [y0 + pad, (y0 + y1) / 2, y1 - pad];
  let g = ticks.map((v) => '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="#2a2a2a"/><text x="' + (L - 6) + '" y="' + (Y(v) + 4) + '" fill="#9c9c9c" font-size="11" text-anchor="end">' + usd(v) + '</text>').join("");
  g += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" stroke="#555" stroke-dasharray="3 3"/>';
  const path = pts.map((p, i) => (i ? "L" : "M") + X(xs[i]).toFixed(1) + "," + Y(p.v).toFixed(1)).join(" ");
  g += '<path d="' + path + '" fill="none" stroke="var(--series)" stroke-width="2" stroke-linejoin="round"/>';
  g += '<line id="cross" y1="' + T + '" y2="' + (H - B) + '" stroke="#9c9c9c" stroke-width="1" visibility="hidden"/><circle id="dot" r="5" fill="var(--series)" stroke="#191919" stroke-width="2" visibility="hidden"/>';
  g += '<text x="' + L + '" y="' + (H - 6) + '" fill="#9c9c9c" font-size="11">' + time(x0) + '</text><text x="' + (W - R) + '" y="' + (H - 6) + '" fill="#9c9c9c" font-size="11" text-anchor="end">' + time(x1) + '</text>';
  g += '<rect x="' + L + '" y="' + T + '" width="' + (W - L - R) + '" height="' + (H - T - B) + '" fill="transparent" id="hit"/>';
  svg.setAttribute("viewBox", "0 0 " + W + " " + H); svg.innerHTML = g;
  const hit = $("hit"), cross = $("cross"), dot = $("dot");
  const move = (ev) => {
    const r = svg.getBoundingClientRect(), cx = ((ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left) * (W / r.width);
    let i = 0; for (let k = 1; k < xs.length; k++) if (Math.abs(X(xs[k]) - cx) < Math.abs(X(xs[i]) - cx)) i = k;
    const px = X(xs[i]), py = Y(ys[i]);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("visibility", "visible");
    dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("visibility", "visible");
    tip.style.display = "block"; tip.innerHTML = time(xs[i]) + '<br><b class="' + cls(ys[i]) + '">' + signed(ys[i]) + '</b> total';
    const left = (px / W) * r.width; tip.style.left = Math.min(Math.max(left - 60, 0), r.width - 130) + "px"; tip.style.top = "4px";
  };
  const leave = () => { tip.style.display = "none"; cross.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
  hit.addEventListener("mousemove", move); hit.addEventListener("touchmove", move, { passive: true });
  hit.addEventListener("mouseleave", leave); hit.addEventListener("touchend", leave);
}

let last;
async function load() {
  try {
    const r = await fetch(location.origin + "/api/data", { cache: "no-store", credentials: "same-origin" });
    last = await r.json();
    if (last.error) throw new Error(last.error);
    render(last);
  } catch (e) { $("foot").textContent = "Couldn't load data: " + e.message; }
}
window.addEventListener("resize", () => last && drawChart(last.equity));
load(); setInterval(load, 15000);
</script>
</body></html>`;
