// CHIEF OF STAFF: runs the loop. Code watches -> triggers -> AI judges -> policy -> risk -> (approval) -> execute -> journal.
import { loadConfig } from "./config.js";
import { fetchCandles, buildSnapshot, type Snapshot } from "./market.js";
import { checkTriggers, type Trigger } from "./triggers.js";
import { Judge } from "./judge.js";
import { decide } from "./policy.js";
import { checkRisk, recordClose } from "./risk.js";
import { Executor } from "./executor.js";
import { Store } from "./state.js";
import { Telegram } from "./telegram.js";

const cfg = loadConfig();
const store = new Store(cfg.dataDir, cfg.paperStartUsd, cfg.mode === "paper");
const judge = new Judge(cfg);
const exec = new Executor(cfg);
const s = () => store.state;

const tg = new Telegram(cfg, async (cmd) => {
  switch (cmd) {
    case "/stop":
      s().paused = true;
      store.save();
      return "⏸ Paused. No new entries. Protective exits (stops) still run.";
    case "/resume":
      s().paused = false;
      store.save();
      return "▶️ Resumed.";
    case "/clearhalt":
      s().haltedReason = null;
      s().consecutiveLosses = 0;
      store.save();
      return "Risk halt cleared.";
    case "/status": {
      const b = await exec.balances(s()).catch(() => null);
      const st = s();
      return [
        `Mode: ${cfg.mode} | Chain: ${cfg.chain.name} | Approval: ${cfg.approvalMode}`,
        `Position: ${st.position ? `${st.position.baseAmount.toFixed(5)} ${cfg.chain.base.symbol} @ $${st.position.entryPrice.toFixed(2)}` : "flat"}`,
        b ? `Balances: ${b.quote.toFixed(2)} ${cfg.chain.quote.symbol}, ${b.base.toFixed(5)} ${cfg.chain.base.symbol}` : "Balances: unavailable",
        `Today: P&L $${st.realizedPnlTodayUsd.toFixed(2)}, ${st.tradesToday} trades`,
        `Paused: ${st.paused} | Halted: ${st.haltedReason ?? "no"} | Kill switch: ${cfg.killSwitch}`,
      ].join("\n");
    }
    default:
      return "Commands: /status /stop /resume /clearhalt";
  }
});

let dataFailures = 0;

async function trade(side: "buy" | "sell", snap: Snapshot, why: string, protective: boolean, verdictInfo?: unknown) {
  const st = s();
  const bal = await exec.balances(st);
  let amountIn: number;
  if (side === "buy") {
    amountIn = Math.min(cfg.maxTradeUsd, cfg.maxPositionUsd, bal.quote * 0.98);
  } else {
    amountIn = Math.min(st.position?.baseAmount ?? bal.base, bal.base);
  }
  if (amountIn <= 0) {
    store.journal({ event: "skip", side, why: "nothing to trade" });
    return;
  }

  const q = await exec.quote(side, amountIn, snap.price);
  const risk = checkRisk({ side, usdValue: q.usdValue, quotedPrice: q.price, gasUsd: q.gasUsd, isProtectiveExit: protective }, st, snap, cfg);
  store.journal({ event: "risk_check", side, usd: q.usdValue, quotedPrice: q.price, gasUsd: q.gasUsd, result: risk });
  if (!risk.ok) return;

  // Approval gate: entries wait for you when APPROVAL_MODE=telegram. Exits never wait, they reduce risk.
  if (side === "buy" && cfg.approvalMode === "telegram") {
    const msg = [
      `🟢 BUY ${cfg.chain.base.symbol} (${cfg.mode.toUpperCase()})`,
      `Size: $${q.usdValue.toFixed(2)} at ~$${q.price.toFixed(2)}`,
      `Stop: -${cfg.stopLossPct}% | Target: +${cfg.takeProfitPct}% | Gas: ~$${q.gasUsd.toFixed(3)}`,
      `Why: ${why}`,
      verdictInfo ? `AI: ${(verdictInfo as { reason?: string }).reason ?? ""}` : "",
    ].join("\n");
    const yes = await tg.requestApproval(msg);
    store.journal({ event: "approval", side, approved: yes });
    if (!yes) return;
    // Re-quote after waiting so we don't trade on a stale price
    const fresh = await exec.quote(side, amountIn, snap.price);
    if (Math.abs(fresh.price - q.price) / q.price > 0.005) {
      store.journal({ event: "skip", side, why: "price moved >0.5% during approval, not chasing" });
      await tg.send("Price moved more than 0.5% while waiting, trade skipped.");
      return;
    }
    Object.assign(q, fresh);
  }

  const fill = await exec.execute(q, st);
  st.lastTradeAt = Date.now();
  st.tradesToday += 1;

  if (side === "buy") {
    st.position = {
      entryPrice: fill.price,
      peakPrice: fill.price,
      baseAmount: fill.baseDelta,
      costUsd: -fill.quoteDelta + fill.gasUsd,
      openedAt: new Date().toISOString(),
    };
    store.journal({ event: "fill", side, ...fill, why });
    await tg.send(`✅ Bought ${fill.baseDelta.toFixed(5)} ${cfg.chain.base.symbol} @ $${fill.price.toFixed(2)} (${cfg.mode})${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`);
  } else {
    const pos = st.position;
    const pnl = pos ? fill.quoteDelta - fill.gasUsd - pos.costUsd : 0;
    st.position = null;
    const halted = recordClose(st, pnl, cfg);
    store.journal({ event: "fill", side, ...fill, pnlUsd: pnl, why });
    await tg.send(
      `🔴 Sold @ $${fill.price.toFixed(2)} (${cfg.mode}) | P&L $${pnl.toFixed(2)}\nWhy: ${why}${fill.txHash ? `\ntx: ${fill.txHash}` : ""}`,
    );
    if (halted) await tg.send(`🛑 Desk halted: ${halted}. Send /clearhalt to resume.`);
  }
  store.save();
}

async function tick() {
  store.rollDay();
  const st = s();
  if (cfg.killSwitch) return;

  let snap: Snapshot;
  try {
    snap = buildSnapshot(cfg.chain.priceFeedSymbol, await fetchCandles(cfg.chain.priceFeedSymbol, cfg.candleInterval));
    dataFailures = 0;
  } catch (e) {
    dataFailures++;
    store.journal({ event: "data_error", error: (e as Error).message, failures: dataFailures });
    if (dataFailures === 3) {
      // A position we can't measure is a position we don't hold
      st.haltedReason = "market data stopped updating";
      store.save();
      await tg.send(`⚠️ Market data failing (${(e as Error).message}). Entries halted.${st.position ? " Holding a position: check it." : ""}`);
    }
    return;
  }

  if (st.position && snap.price > st.position.peakPrice) {
    st.position.peakPrice = snap.price;
    store.save();
  }

  const trigger: Trigger = checkTriggers(snap, st.position, cfg);
  if (trigger.kind === "none") return;

  let verdict = null;
  let model: string | undefined;
  if (trigger.kind === "entry_candidate" || trigger.kind === "exit_candidate") {
    // Exits always get an answer. Entries are rate-limited to keep AI costs down.
    const cooling = trigger.kind === "entry_candidate" && Date.now() - st.lastAiCallAt < cfg.aiCooldownSec * 1000;
    const blocked = trigger.kind === "entry_candidate" && (st.paused || st.haltedReason);
    if (cooling || blocked) return;
    st.lastAiCallAt = Date.now();
    const r = await judge.ask(snap, Boolean(st.position), trigger.reason);
    verdict = r?.verdict ?? null;
    model = r?.model;
  }

  const decision = decide(trigger, verdict, cfg);
  store.journal({ event: "decision", trigger, snapshot: snap, verdict, model, decision });

  if (decision.action === "hold") return;
  const protective = decision.action === "sell";
  await trade(decision.action, snap, decision.why, protective, verdict ?? undefined);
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
    } catch (e) {
      store.journal({ event: "error", error: (e as Error).message });
      await tg.send(`⚠️ Error: ${(e as Error).message}`);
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
