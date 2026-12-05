// The funnel: cheap code checks run every poll. The AI is only asked when code spots something.
import type { Snapshot } from "./market.js";
import type { Position } from "./state.js";
import type { Config } from "./config.js";

export type Trigger =
  | { kind: "none"; reason: string }
  | { kind: "entry_candidate"; reason: string } // ask the AI: buy?
  | { kind: "exit_candidate"; reason: string } // ask the AI: sell?
  | { kind: "hard_exit"; reason: string }; // code sells immediately, no AI vote

export function checkTriggers(snap: Snapshot, position: Position | null, cfg: Config): Trigger {
  if (position) {
    // Exits on a number: stop loss, take profit, trailing stop. Final authority, no model involved.
    const changePct = ((snap.price - position.entryPrice) / position.entryPrice) * 100;
    const fromPeakPct = ((snap.price - position.peakPrice) / position.peakPrice) * 100;
    if (changePct <= -cfg.stopLossPct) return { kind: "hard_exit", reason: `stop loss hit (${changePct.toFixed(2)}%)` };
    if (changePct >= cfg.takeProfitPct) return { kind: "hard_exit", reason: `take profit hit (+${changePct.toFixed(2)}%)` };
    if (changePct > 0.5 && fromPeakPct <= -cfg.trailingStopPct)
      return { kind: "hard_exit", reason: `trailing stop hit (${fromPeakPct.toFixed(2)}% from peak)` };

    // Softer signs the trend is ending: let the AI judge it
    if (snap.ema_stack === "bearish") return { kind: "exit_candidate", reason: "EMA stack turned bearish" };
    if (snap.price < snap.low_20bar) return { kind: "exit_candidate", reason: "price broke below 20-bar low" };
    return { kind: "none", reason: "holding, no exit signal" };
  }

  // Flat: look for a trend starting
  // Chaos filter: judged on the bars BEFORE the signal, otherwise every breakout bar would block itself
  if (snap.atr_percentile_before_bar >= 90) return { kind: "none", reason: "market already in top-10% volatility, too chaotic to enter" };

  const breakout = snap.price > snap.high_20bar && snap.volume_vs_20bar_avg >= cfg.breakoutVolumeMult && snap.ema_stack !== "bearish";
  if (breakout) return { kind: "entry_candidate", reason: `breakout above 20-bar high on ${snap.volume_vs_20bar_avg}x volume` };

  const momentum =
    snap.ema_stack === "bullish" &&
    snap.return_15bars_pct > Math.max(cfg.momentumMinPct, cfg.momentumAtrMult * snap.atr_14_pct) &&
    snap.rsi_14 < 75;
  if (momentum) return { kind: "entry_candidate", reason: "bullish EMA stack with strong 15-bar momentum" };

  return { kind: "none", reason: "no entry signal" };
}

// Scanner view: how close each coin is to an entry signal (for /scan and the dashboard)
export function nearMiss(snap: Snapshot, cfg: Config) {
  const momentumNeed = Math.max(cfg.momentumMinPct, cfg.momentumAtrMult * snap.atr_14_pct);
  return {
    price: snap.price,
    pctToBreakout: +(((snap.high_20bar - snap.price) / snap.price) * 100).toFixed(3), // <= 0 means above the 20-bar high
    volume: snap.volume_vs_20bar_avg,
    volumeNeed: cfg.breakoutVolumeMult,
    move15: snap.return_15bars_pct,
    move15Need: +momentumNeed.toFixed(3),
    emas: snap.ema_stack,
    rsi: snap.rsi_14,
    chaotic: snap.atr_percentile_before_bar >= 90,
    dataAgeSec: snap.data_age_sec,
    result: checkTriggers(snap, null, cfg),
  };
}
