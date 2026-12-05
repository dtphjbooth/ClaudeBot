// RISK OFFICER: deterministic, hard-coded, checked before every order. No model gets a vote.
import type { Config } from "./config.js";
import type { BotState } from "./state.js";
import type { Snapshot } from "./market.js";

export type RiskResult = { ok: true } | { ok: false; rule: string };

export interface TradeProposal {
  side: "buy" | "sell";
  asset?: string; // which coin (for the one-position-per-coin rule)
  usdValue: number;
  quotedPrice: number; // effective price from the on-chain quote
  gasUsd: number;
  feePct: number; // pool fees along the route, one way, in %
  isProtectiveExit: boolean; // stop loss / take profit / trailing / flatten-to-safety
  maxTradeUsd?: number; // per-trade cap (smaller for discovered coins)
  targetPct?: number; // take-profit target this trade is aiming for (for the economics check)
  priceTolerancePct?: number; // how far the on-chain price may sit from the market feed
  maxDataAgeSec?: number; // override for feeds on a different candle size (discovered coins use 1-minute candles)
}

const intervalSec = (i: string) => {
  const n = parseInt(i, 10);
  return i.endsWith("m") ? n * 60 : i.endsWith("h") ? n * 3600 : i.endsWith("d") ? n * 86400 : n;
};

export function checkRisk(p: TradeProposal, s: BotState, snap: Snapshot, cfg: Config): RiskResult {
  if (cfg.killSwitch) return { ok: false, rule: "KILL_SWITCH is on" };
  if (s.paused && !p.isProtectiveExit) return { ok: false, rule: "paused from Telegram" };

  // Exits: only gas is checked (slippage is still capped on the swap itself). Never block a sell on stale data.
  if (p.side === "sell") {
    if (p.gasUsd > cfg.maxGasUsd * 3) return { ok: false, rule: `gas $${p.gasUsd.toFixed(2)} too high even for a sell` };
    return { ok: true };
  }

  // Entries only from here
  // Stale data: never buy on an old picture of the market (for discovered coins this also means "nobody is trading it")
  const maxAge = p.maxDataAgeSec ?? intervalSec(cfg.candleInterval) * 2 + 30;
  if (snap.data_age_sec > maxAge) return { ok: false, rule: `stale data (${snap.data_age_sec}s old)` };

  // Price sanity: the on-chain quote must agree with the market feed
  const ref = snap.live_price ?? snap.price; // current price, not the last completed candle
  const impact = Math.abs((p.quotedPrice - ref) / ref) * 100;
  const tolerance = p.priceTolerancePct ?? cfg.maxPriceImpactPct + 0.3;
  if (impact > tolerance) return { ok: false, rule: `on-chain price is ${impact.toFixed(2)}% off the market feed` };

  if (p.gasUsd > cfg.maxGasUsd) return { ok: false, rule: `gas $${p.gasUsd.toFixed(2)} > max $${cfg.maxGasUsd}` };

  if (s.haltedReason) return { ok: false, rule: `desk halted: ${s.haltedReason}` };
  if (s.positions.length >= cfg.maxPositions) return { ok: false, rule: `already holding ${s.positions.length} coins (MAX_POSITIONS=${cfg.maxPositions})` };
  if (p.asset && s.positions.some((x) => x.asset === p.asset)) return { ok: false, rule: `already holding ${p.asset}` };
  if (p.usdValue > (p.maxTradeUsd ?? cfg.maxTradeUsd) + 0.01) return { ok: false, rule: `trade $${p.usdValue.toFixed(2)} > trade limit` };
  if (p.usdValue > cfg.maxPositionUsd) return { ok: false, rule: "MAX_POSITION_USD" };
  // Minimum size (discovered coins have a small cap of their own, so their minimum is half that cap)
  const minUsd = Math.max(5, Math.min(cfg.minTradeUsd, (p.maxTradeUsd ?? Infinity) * 0.5));
  if (p.usdValue < minUsd) return { ok: false, rule: `trade $${p.usdValue.toFixed(2)} under the $${minUsd} minimum` };
  if (-s.realizedPnlTodayUsd >= cfg.dailyLossLimitUsd) return { ok: false, rule: "daily loss limit reached" };
  if (s.tradesToday >= cfg.maxTradesPerDay) return { ok: false, rule: "MAX_TRADES_PER_DAY reached" };
  if (s.consecutiveLosses >= cfg.maxConsecutiveLosses) return { ok: false, rule: `${s.consecutiveLosses} losses in a row` };
  if (Date.now() - s.lastTradeAt < cfg.tradeCooldownSec * 1000) return { ok: false, rule: "trade cooldown" };

  // Economics: round-trip fees + gas must be small next to the expected move (use the take-profit target)
  const poolFeePct = p.feePct * 2; // round trip
  const gasPct = ((p.gasUsd * 2) / p.usdValue) * 100;
  const target = p.targetPct ?? cfg.takeProfitPct;
  if (poolFeePct + gasPct > target * cfg.maxCostVsTarget)
    return { ok: false, rule: `fees+gas ${(poolFeePct + gasPct).toFixed(2)}% too big vs ${target}% target` };

  return { ok: true };
}

// After each closed trade: update counters and halt the desk if a limit is crossed.
export function recordClose(s: BotState, pnlUsd: number, cfg: Config): string | null {
  s.realizedPnlTodayUsd += pnlUsd;
  s.consecutiveLosses = pnlUsd < 0 ? s.consecutiveLosses + 1 : 0;
  if (-s.realizedPnlTodayUsd >= cfg.dailyLossLimitUsd) s.haltedReason = `daily loss limit hit ($${s.realizedPnlTodayUsd.toFixed(2)})`;
  else if (s.consecutiveLosses >= cfg.maxConsecutiveLosses) s.haltedReason = `${s.consecutiveLosses} losing trades in a row`;
  return s.haltedReason;
}
