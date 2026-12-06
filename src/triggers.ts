// The funnel: cheap code checks run every poll. The AI is only asked when code spots something.
import type { Snapshot } from "./market.js";
import type { Position } from "./state.js";
import type { Config } from "./config.js";

export type Trigger =
  | { kind: "none"; reason: string }
  | { kind: "entry_candidate"; reason: string; setup: "trend" | "dip" | "test" | "pullback" } // ask the AI: buy?
  | { kind: "exit_candidate"; reason: string } // ask the AI: sell?
  | { kind: "hard_exit"; reason: string }; // code sells immediately, no AI vote

export function checkTriggers(snap: Snapshot, position: Position | null, cfg: Config, opts: { allowDip?: boolean } = {}): Trigger {
  if (position) {
    // Exits on a number: stop loss, take profit, trailing stop. Final authority, no model involved.
    const changePct = ((snap.price - position.entryPrice) / position.entryPrice) * 100;
    const fromPeakPct = ((snap.price - position.peakPrice) / position.peakPrice) * 100;
    const sl = position.stopLossPct ?? cfg.stopLossPct;
    const tp = position.takeProfitPct ?? cfg.takeProfitPct;
    const trail = position.trailingStopPct ?? cfg.trailingStopPct;
    const trailStart = position.trailingStartPct ?? cfg.trailingStartPct;
    if (changePct <= -sl) return { kind: "hard_exit", reason: `stop loss hit (${changePct.toFixed(2)}%)` };
    if (changePct >= tp) return { kind: "hard_exit", reason: `take profit hit (+${changePct.toFixed(2)}%)` };
    const peakGainPct = ((position.peakPrice - position.entryPrice) / position.entryPrice) * 100;
    if (peakGainPct >= trailStart && fromPeakPct <= -trail)
      return { kind: "hard_exit", reason: `trailing stop hit (${fromPeakPct.toFixed(2)}% from peak)` };

    // Dip buys are bought while EMAs point down, so trend-based soft exits don't apply: stops/targets manage them
    if (position.setup === "dip" || position.setup === "test" || position.setup === "adopted")
      return { kind: "none", reason: `holding a ${position.setup} position, exits on stop/target only` };

    // Softer signs the trend is ending: let the AI judge it.
    // With EXIT_CONFIRM_BARS > 1, the signal must be confirmed by that many closes in a row below the 21-period average.
    const confirmed = cfg.exitConfirmBars <= 1 || snap.bars_below_ema21 >= cfg.exitConfirmBars;
    if (snap.ema_stack === "bearish" && confirmed) return { kind: "exit_candidate", reason: "EMA stack turned bearish" };
    if (snap.price < snap.low_20bar && confirmed) return { kind: "exit_candidate", reason: "price broke below 20-bar low" };
    return { kind: "none", reason: "holding, no exit signal" };
  }

  // Flat: look for a trend starting
  // Dip: sharply oversold and the latest candle closed up (a first sign of a bounce). Dips are bear-market trades by
  // nature, so the bear-market switch, the volatility filter and the sentiment filter don't block them
  // (the optional market filter, MARKET_FILTER, still does).
  const dip =
    cfg.dipBuys && opts.allowDip !== false && snap.rsi_14 <= cfg.dipRsiMax && snap.return_15bars_pct <= -cfg.dipMinDropPct && snap.return_1bar_pct > 0;
  const dipEntry: Trigger = {
    kind: "entry_candidate",
    setup: "dip",
    reason: `DIP: oversold (RSI ${snap.rsi_14}) after a ${snap.return_15bars_pct}% drop, latest candle turned up`,
  };
  const blocked = entryBlock(snap, cfg);
  if (blocked) {
    const marketOk = !cfg.marketFilter || (snap.coin_1h_uptrend === true && snap.btc_1h_uptrend === true);
    return dip && marketOk ? dipEntry : { kind: "none", reason: blocked };
  }

  const trendStyle = cfg.entryStyle === "trend" || cfg.entryStyle === "both";
  const pullbackStyle = cfg.entryStyle === "pullback" || cfg.entryStyle === "both";

  // Pullback: uptrend on this timeframe, price dipped to the 21-average in the last 3 candles and is bouncing back above it
  const pullback =
    pullbackStyle &&
    snap.ema_21 > snap.ema_55 &&
    snap.price > snap.ema_21 &&
    snap.touched_ema21_3bars &&
    snap.return_1bar_pct > 0 &&
    snap.rsi_14 >= 40 &&
    snap.rsi_14 <= 65;
  if (pullback) return { kind: "entry_candidate", setup: "pullback", reason: "pullback to the 21-average in an uptrend, bouncing" };

  const breakout = trendStyle && snap.price > snap.high_20bar && snap.volume_vs_20bar_avg >= cfg.breakoutVolumeMult && snap.ema_stack !== "bearish";
  if (breakout) return { kind: "entry_candidate", setup: "trend", reason: `breakout above 20-bar high on ${snap.volume_vs_20bar_avg}x volume` };

  const momentum =
    trendStyle &&
    snap.ema_stack === "bullish" &&
    snap.return_15bars_pct > Math.max(cfg.momentumMinPct, cfg.momentumAtrMult * snap.atr_14_pct) &&
    snap.rsi_14 < 75;
  if (momentum) return { kind: "entry_candidate", setup: "trend", reason: "bullish EMA stack with strong 15-bar momentum" };

  if (dip) return dipEntry;

  return { kind: "none", reason: "no entry signal" };
}

// The gain the economics check measures costs against. With no (or a huge) target, use 25%: costs must still be
// small next to a realistic win, not next to 10,000%.
export const costReferencePct = (takeProfitPct: number) => Math.min(takeProfitPct, 25);

// Market-wide reasons not to buy anything right now (null = clear). Shared by every entry type, re-entries included.
export function entryBlock(snap: Snapshot, cfg: Config): string | null {
  // Chaos filter: judged on the bars BEFORE the signal, otherwise every breakout bar would block itself
  if (snap.atr_percentile_before_bar >= 90) return "market already in top-10% volatility, too chaotic to enter";
  // Bear-market switch: sit out entirely unless bitcoin is above its 50-day average (missing data = no)
  if (cfg.regimeFilter && snap.btc_daily_uptrend !== true) return "bear-market switch: bitcoin below its 50-day average";
  // Market filter: sit out unless both this coin and bitcoin are in a bigger-picture uptrend (missing data = no)
  if (cfg.marketFilter && (snap.coin_1h_uptrend !== true || snap.btc_1h_uptrend !== true))
    return `market filter: ${snap.coin_1h_uptrend !== true ? "coin" : "bitcoin"} not in a 1h uptrend`;
  // Sentiment filter: Fear & Greed in range, and enough coins in uptrends (missing data = no)
  if (cfg.sentimentFilter) {
    const fg = snap.fear_greed, br = snap.market_breadth_pct;
    if (fg === undefined || br === undefined) return "sentiment filter: sentiment data missing";
    if (fg < cfg.sentimentMinFearGreed) return `sentiment filter: extreme fear (${fg})`;
    if (fg > cfg.sentimentMaxFearGreed) return `sentiment filter: extreme greed (${fg})`;
    if (br < cfg.sentimentMinBreadthPct) return `sentiment filter: only ${br}% of coins in uptrends`;
  }
  return null;
}

// Re-entry (lab only for now): a coin sold by its trailing stop or target within the last 20 candles,
// still in a bullish EMA stack, closes above the peak it reached before the sale = the trend has resumed.
export function isReentry(snap: Snapshot, cfg: Config, last: { peak: number; barsAgo: number } | undefined): boolean {
  return !!last && last.barsAgo <= 20 && !entryBlock(snap, cfg) && snap.ema_stack === "bullish" && snap.price > last.peak && snap.rsi_14 < 80;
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
    dipReady: cfg.dipBuys && snap.rsi_14 <= cfg.dipRsiMax && snap.return_15bars_pct <= -cfg.dipMinDropPct,
    emas: snap.ema_stack,
    rsi: snap.rsi_14,
    chaotic: snap.atr_percentile_before_bar >= 90,
    dataAgeSec: snap.data_age_sec,
    result: checkTriggers(snap, null, cfg),
  };
}

// Stop, target and trailing levels for a new position, in %. "atr" mode scales them to the coin's volatility.
export function exitLevels(cfg: Config, snap: Snapshot, setup?: string) {
  // Dip buys may use their own quicker exits (DIP_ATR_*), falling back to the main ones
  if (setup === "dip" && (cfg.dipAtrTargetMult > 0 || cfg.dipAtrTrailMult > 0 || cfg.dipAtrTrailStartMult > 0))
    cfg = {
      ...cfg,
      atrTargetMult: cfg.dipAtrTargetMult || cfg.atrTargetMult,
      atrTrailMult: cfg.dipAtrTrailMult || cfg.atrTrailMult,
      atrTrailStartMult: cfg.dipAtrTrailStartMult || cfg.atrTrailStartMult,
    };
  if (cfg.exitMode !== "atr" || !(snap.atr_14_pct > 0)) {
    return { stopLossPct: cfg.stopLossPct, takeProfitPct: cfg.takeProfitPct, trailingStopPct: cfg.trailingStopPct, trailingStartPct: cfg.trailingStartPct };
  }
  const a = snap.atr_14_pct;
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  const open = cfg.uncappedExits;
  const stop = clamp(cfg.atrStopMult * a, 0.4, 8);
  return {
    stopLossPct: +stop.toFixed(2),
    // No target (ATR_TARGET_MULT=0): 10,000% is never reached, so only the trailing stop or a trend exit sells
    takeProfitPct: cfg.atrTargetMult <= 0 ? 10_000 : +clamp(cfg.atrTargetMult * a, stop * 1.5, open ? 1000 : 25).toFixed(2),
    trailingStopPct: +clamp(cfg.atrTrailMult * a, 0.3, open ? 30 : 8).toFixed(2),
    trailingStartPct: +clamp(cfg.atrTrailStartMult * a, 0.3, open ? 50 : 15).toFixed(2),
  };
}
