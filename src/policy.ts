// STRATEGIST: turns the AI's answers into an action using fixed thresholds in code.
// Edit the thresholds here or in env vars, never in a prompt.
import type { Verdict } from "./judge.js";
import type { Trigger } from "./triggers.js";
import type { Config } from "./config.js";

export type Decision = { action: "buy" | "sell" | "hold"; why: string };

export function decide(trigger: Trigger, verdict: Verdict | null, cfg: Config, opts: { discovered?: boolean; newsRisk?: number } = {}): Decision {
  if (trigger.kind === "hard_exit") return { action: "sell", why: trigger.reason };
  if (trigger.kind === "none") return { action: "hold", why: trigger.reason };

  if (trigger.kind === "entry_candidate") {
    // No answer from the AI means nothing passes.
    if (!verdict) return { action: "hold", why: "AI unavailable, entries need its confirmation" };
    if (verdict.data_problem > 0.5) return { action: "hold", why: `AI flagged a likely data problem (${verdict.data_problem})` };
    // The Scout's news check: no buying into serious bad news (hacks, delistings, lawsuits...)
    if (opts.newsRisk != null && opts.newsRisk > cfg.scoutMaxNewsRisk)
      return { action: "hold", why: `Scout: news risk ${opts.newsRisk} > ${cfg.scoutMaxNewsRisk}` };
    if (opts.discovered) {
      if (verdict.rug_risk == null) return { action: "hold", why: "discovered coin: no rug-risk answer" };
      if (verdict.rug_risk > cfg.discoveryMaxRugRisk) return { action: "hold", why: `discovered coin: rug risk ${verdict.rug_risk} > ${cfg.discoveryMaxRugRisk}` };
    }
    if (trigger.setup === "dip") {
      // Dip buy: the AI must see the fall as running out of steam, not a crash in progress
      if (verdict.regime === "chaotic") return { action: "hold", why: "dip: market chaotic" };
      if (verdict.setup_score < cfg.minSetupScore) return { action: "hold", why: `dip: setup score ${verdict.setup_score}` };
      if (verdict.action !== "buy") return { action: "hold", why: `dip: AI action is ${verdict.action}` };
      if (verdict.action_confidence < cfg.minBuyConfidence) return { action: "hold", why: `dip: confidence ${verdict.action_confidence} < ${cfg.minBuyConfidence}` };
      if (verdict.trend_exhausted < 0.5) return { action: "hold", why: `dip: fall doesn't look exhausted (${verdict.trend_exhausted})` };
      return { action: "buy", why: `dip bounce confirmed: ${trigger.reason}` };
    }
    const regimeOk =
      verdict.regime === "trending_up" ||
      (verdict.regime === "ranging" && ((cfg.allowRangingBreakouts && trigger.reason.startsWith("breakout")) || trigger.setup === "pullback"));
    if (!regimeOk) return { action: "hold", why: `regime is ${verdict.regime}` };
    if (verdict.setup_score < cfg.minSetupScore) return { action: "hold", why: `setup score ${verdict.setup_score} < ${cfg.minSetupScore}` };
    if (verdict.action !== "buy") return { action: "hold", why: `AI action is ${verdict.action}` };
    if (verdict.action_confidence < cfg.minBuyConfidence)
      return { action: "hold", why: `confidence ${verdict.action_confidence} < ${cfg.minBuyConfidence}` };
    if (verdict.trend_exhausted > cfg.maxExhaustion) return { action: "hold", why: `move looks exhausted (${verdict.trend_exhausted})` };
    return { action: "buy", why: `trend confirmed: ${trigger.reason}` };
  }

  // exit_candidate
  if (!verdict) return { action: "sell", why: "AI unavailable on an exit signal, flattening to safety" };
  if (verdict.data_problem > 0.5) return { action: "sell", why: "AI flagged a likely data problem while holding, flattening" };
  const wantsOut =
    (verdict.action === "sell" && verdict.action_confidence >= cfg.minSellConfidence) ||
    (opts.newsRisk != null && opts.newsRisk >= cfg.scoutExitNewsRisk && verdict.action !== "buy") ||
    verdict.trend_exhausted >= 0.7 ||
    verdict.regime === "trending_down";
  return wantsOut ? { action: "sell", why: `exit confirmed: ${trigger.reason}` } : { action: "hold", why: "AI judges trend intact" };
}
