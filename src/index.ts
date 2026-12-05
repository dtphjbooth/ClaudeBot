// CHIEF OF STAFF: runs the loop. Code watches -> triggers -> AI judges -> policy -> risk -> (approval) -> execute -> journal.
import { loadConfig } from "./config.js";
import { fetchCandles, buildSnapshot, type Snapshot } from "./market.js";
import { checkTriggers, type Trigger } from "./triggers.js";
import { Judge, type Verdict } from "./judge.js";
import { decide } from "./policy.js";
import { checkRisk, recordClose } from "./risk.js";
import { Executor } from "./executor.js";
import { Store } from "./state.js";
import { Telegram } from "./telegram.js";
import { calibrationReport } from "./calibration.js";

const cfg = loadConfig();
const store = new Store(cfg.dataDir, cfg.paperStartUsd, cfg.mode === "paper");
const judge = new Judge(cfg);
const exec = new Executor(cfg);
const s = () => store.state;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (cfg.modelPin) s().pinnedModel = cfg.modelPin;

let aiFailures = 0; // consecutive failed AI calls
let tickErrors = 0; // consecutive loop errors
let lastPrice = 0; // last good market price, used if the feed dies

async function halt(reason: string) {
  if (s().haltedReason) return;
  s().haltedReason = reason;
  store.save();
  store.journal({ event: "halt", reason });
  await tg.send(`🛑 Buying halted: ${reason}.\nProtective sells still run. Send /clearhalt when it's sorted.`);
}

const tg = new Telegram(cfg, async (cmd) => {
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
      // Accept a new model version (after you've reviewed the calibration report)
      s().pinnedModel = null;
      store.save();
      return "Model pin cleared. The next version that answers becomes the new pin. Send /clearhalt if buying was halted.";
    case "/calibration":
      return calibrationReport(store.journalPath, store.pricesFile, cfg.calibrationHorizonMin);
    case "/status": {
      const b = await exec.balances(s()).catch(() => null);
      const st = s();
      return [
        `Mode: ${cfg.mode} | Chain: ${cfg.chain.name} | Approval: ${cfg.approvalMode}`,
        `Position: ${st.position ? `${st.position.baseAmount.toFixed(5)} ${cfg.chain.base.symbol} @ $${st.position.entryPrice.toFixed(2)}` : "flat"}`,
        b ? `Balances: ${b.quote.toFixed(2)} ${cfg.chain.quote.symbol}, ${b.base.toFixed(5)} ${cfg.chain.base.symbol}` : "Balances: unavailable",
        `Today: P&L $${st.realizedPnlTodayUsd.toFixed(2)}, ${st.tradesToday} trades`,
        `Paused: ${st.paused} | Halted: ${st.haltedReason ?? "no"} | Kill switch: ${cfg.killSwitch}`,
        `Model pin: ${st.pinnedModel ?? "not set yet"}`,
      ].join("\n");
    }
    default:
      return "Commands: /status /stop /resume /clearhalt /calibration /repin";
  }
});

function closePosition(fill: { quoteDelta: number; gasUsd: number }) {
  const st = s();
  const pnl = st.position ? fill.quoteDelta - fill.gasUsd - st.position.costUsd : 0;
  st.position = null;
  st.lastTradeAt = Date.now();
  st.tradesToday += 1;
  const halted = recordClose(st, pnl, cfg);
  store.save();
  return { pnl, halted };
}

async function trade(side: "buy" | "sell", snap: Snapshot, why: string, protective: boolean, verdict?: Verdict) {
  const st = s();
  const bal = await exec.balances(st);
  const amountIn =
    side === "buy" ? Math.min(cfg.maxTradeUsd, cfg.maxPositionUsd, bal.quote * 0.98) : Math.min(st.position?.baseAmount ?? bal.base, bal.base);
  if (amountIn <= 0) {
    store.journal({ event: "skip", side, why: "nothing to trade" });
    return;
  }

  const q = await exec.quote(side, amountIn, snap.price);
  const risk = checkRisk({ side, usdValue: q.usdValue, quotedPrice: q.price, gasUsd: q.gasUsd, isProtectiveExit: protective }, st, snap, cfg);
  store.journal({ event: "risk_check", side, usd: q.usdValue, quotedPrice: q.price, gasUsd: q.gasUsd, result: risk });
  if (!risk.ok) return;

  // Approval gate: buys wait for you when APPROVAL_MODE=telegram. Sells never wait, they reduce risk.
  if (side === "buy" && cfg.approvalMode === "telegram") {
    const msg = [
      `🟢 BUY ${cfg.chain.base.symbol} (${cfg.mode.toUpperCase()})`,
      `Size: $${q.usdValue.toFixed(2)} at ~$${q.price.toFixed(2)}`,
      `Stop: -${cfg.stopLossPct}% | Target: +${cfg.takeProfitPct}% | Gas: ~$${q.gasUsd.toFixed(3)}`,
      `Why: ${why}`,
      verdict ? `AI: ${verdict.reasons.action ?? ""} (confidence ${verdict.action_confidence})` : "",
    ].join("\n");
    const yes = await tg.requestApproval(msg);
    store.journal({ event: "approval", side, approved: yes });
    if (!yes) return;
    // Re-quote after waiting so we never trade on a stale price
    const fresh = await exec.quote(side, amountIn, snap.price);
    if (Math.abs(fresh.price - q.price) / q.price > 0.005) {
      store.journal({ event: "skip", side, why: "price moved >0.5% during approval, not chasing" });
      await tg.send("Price moved more than 0.5% while waiting, trade skipped.");
      return;
    }
    Object.assign(q, fresh);
  }

  const fill = await exec.execute(q, st);

  if (side === "buy") {
    st.position = {
      entryPrice: fill.price,
      peakPrice: fill.price,
      baseAmount: fill.baseDelta,
      costUsd: -fill.quoteDelta + fill.gasUsd,
      openedAt: new Date().toISOString(),
    };
    st.lastTradeAt = Date.now();
    st.tradesToday += 1;
    store.save();
    store.journal({ event: "fill", side, ...fill, why });
    await tg.send(`✅ Bought ${fill.baseDelta.toFixed(5)} ${cfg.chain.base.symbol} @ $${fill.price.toFixed(2)} (${cfg.mode})${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`);
  } else {
    const { pnl, halted } = closePosition(fill);
    store.journal({ event: "fill", side, ...fill, pnlUsd: pnl, why });
    await tg.send(`🔴 Sold @ $${fill.price.toFixed(2)} (${cfg.mode}) | P&L $${pnl.toFixed(2)}\nWhy: ${why}${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`);
    if (halted) await tg.send(`🛑 Buying halted: ${halted}. Send /clearhalt to resume.`);
  }
}

// Kiyoro: "If the data stops coming, retry twice and close anyway. A position you can't measure is a position you don't hold."
// Sells using the on-chain quote alone, since the market feed is unavailable.
async function emergencyExit(reason: string) {
  const st = s();
  if (!st.position || cfg.killSwitch) return;
  try {
    const bal = await exec.balances(st);
    const amount = Math.min(st.position.baseAmount, bal.base);
    if (amount <= 0) return;
    const q = await exec.quote("sell", amount, lastPrice || st.position.entryPrice);
    if (q.gasUsd > cfg.maxGasUsd * 3) throw new Error(`gas too high even for an emergency ($${q.gasUsd.toFixed(2)})`);
    const fill = await exec.execute(q, st);
    const { pnl } = closePosition(fill);
    store.journal({ event: "fill", side: "sell", ...fill, pnlUsd: pnl, why: `emergency exit: ${reason}` });
    await tg.send(`🚨 Emergency sell @ $${fill.price.toFixed(2)}: ${reason}. P&L $${pnl.toFixed(2)}`);
  } catch (e) {
    store.journal({ event: "error", where: "emergency_exit", error: (e as Error).message });
    await tg.send(`🚨 Emergency sell FAILED: ${(e as Error).message}. Check the position in MetaMask now.`);
  }
}

async function getSnapshot(): Promise<Snapshot> {
  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    // first try + 2 retries
    try {
      return buildSnapshot(cfg.chain.priceFeedSymbol, await fetchCandles(cfg.chain.priceFeedSymbol, cfg.candleInterval));
    } catch (e) {
      lastErr = e as Error;
      if (attempt < 2) await sleep(3000);
    }
  }
  throw lastErr!;
}

async function tick() {
  store.rollDay();
  const st = s();
  if (cfg.killSwitch) return;

  let snap: Snapshot;
  try {
    snap = await getSnapshot();
  } catch (e) {
    const msg = (e as Error).message;
    store.journal({ event: "data_error", error: msg });
    await halt(`market data stopped updating (${msg})`);
    if (st.position) await emergencyExit("market data stopped after 2 retries");
    return;
  }
  // Fresh data again: clear a data halt automatically
  if (st.haltedReason?.startsWith("market data")) {
    st.haltedReason = null;
    store.save();
    await tg.send("✅ Market data is back. Buying re-enabled.");
  }
  lastPrice = snap.price;
  store.mark(snap.price);

  if (st.position && snap.price > st.position.peakPrice) {
    st.position.peakPrice = snap.price;
    store.save();
  }

  const trigger: Trigger = checkTriggers(snap, st.position, cfg);
  if (trigger.kind === "none") return;

  let verdict: Verdict | null = null;
  let model: string | undefined;
  if (trigger.kind === "entry_candidate" || trigger.kind === "exit_candidate") {
    // Exits always get asked. Buys are rate-limited and skipped while paused or halted.
    const isEntry = trigger.kind === "entry_candidate";
    if (isEntry && (Date.now() - st.lastAiCallAt < cfg.aiCooldownSec * 1000 || st.paused || st.haltedReason)) return;
    st.lastAiCallAt = Date.now();

    const r = await judge.ask(snap, Boolean(st.position), trigger.reason);
    if (r.ok) {
      aiFailures = 0;
      // Version pin: thresholds were tuned on one exact model version
      if (!st.pinnedModel) {
        st.pinnedModel = r.model;
        store.save();
        await tg.send(`📌 Model pinned to ${r.model}`);
      }
      if (r.model !== st.pinnedModel) {
        store.journal({ event: "model_mismatch", expected: st.pinnedModel, got: r.model });
        await halt(`a different model version answered (${r.model}, pinned ${st.pinnedModel}). Review /calibration, then /repin`);
        // Unpinned answers are not trusted: treated as no answer
      } else {
        verdict = r.verdict;
        model = r.model;
      }
    } else {
      aiFailures++;
      store.journal({ event: "ai_error", error: r.error, malformed: r.malformed, consecutive: aiFailures });
      if (aiFailures >= cfg.maxAiFailures) await halt(`${aiFailures} AI failures in a row (${r.error})`);
    }
  }

  const decision = decide(trigger, verdict, cfg);
  store.journal({ event: "decision", trigger, snapshot: snap, verdict, model, decision });

  if (decision.action === "hold") return;
  await trade(decision.action, snap, decision.why, decision.action === "sell", verdict ?? undefined);
}

async function main() {
  console.log(
    `AI trader starting | mode=${cfg.mode} chain=${cfg.chain.name} pair=${cfg.chain.base.symbol}/${cfg.chain.quote.symbol} approval=${cfg.approvalMode} tokens=${cfg.tokenMode}`,
  );
  if (cfg.mode === "live") console.log(`Bot wallet: ${exec.address}`);
  tg.startPolling();
  await tg.send(`🤖 Bot started (${cfg.mode}, ${cfg.chain.name}, approval ${cfg.approvalMode}). Send /status any time.`);

  let busy = false;
  const run = async () => {
    if (busy) return; // never overlap ticks (e.g. while waiting for an approval)
    busy = true;
    try {
      await tick();
      tickErrors = 0;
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

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
