// /stockwhy: where the desk's ideas stopped on the route, from the Trade Journal.
// Counts how far each idea got (Scout -> Chart Analyst -> Strategist -> Risk Officer -> Trader) and groups the reasons
// it stopped, so "why no trades?" is one message instead of scrolling the journal.

export interface FunnelRow {
  TIME: string;
  BOT: string;
  TICKER: string;
  IDEA: string;
  STATUS: string;
  ID?: string;
}

// One short, groupable reason for a row that ended an idea (numbers and tickers taken out)
export function stopReason(r: FunnelRow): string | null {
  const t = String(r.IDEA ?? "");
  if (r.STATUS === "rejected") {
    if (r.BOT === "CHART ANALYST") {
      if (/can't read the chart/.test(t)) return "Chart Analyst: chart unreadable (too little history)";
      if (/too thinly traded/.test(t)) return "Chart Analyst: too thinly traded";
      if (/broken chart/.test(t)) return "Chart Analyst: broken chart";
      const m = t.match(/score (\d+)\/10/);
      return m ? `Chart Analyst: score ${m[1]}/10 (needs 7+)` : "Chart Analyst: rejected";
    }
    if (r.BOT === "STRATEGIST") {
      if (/same plan failed/.test(t)) return "Strategist: same plan failed in the last 30 days";
      const m = t.match(/plan rejected: ([^|]+)\|/);
      return `Strategist backtest: ${m ? m[1].trim() : "failed"}`;
    }
    if (r.BOT === "RISK OFFICER") {
      const m = t.match(/REJECTED: ([^|]+)/);
      const rule = m ? m[1].trim() : "rejected";
      if (/earnings date .* unknown/.test(rule)) return "Risk Officer: earnings date unknown (calendar unavailable)";
      if (/Fed\/CPI calendar needs updating/.test(rule)) return "Risk Officer: Fed/CPI calendar needs updating";
      // keep the rule's name, drop the specifics after the colon (ticker, amounts, dates)
      return `Risk Officer: ${rule.replace(/:.*$/, "").replace(/ for [A-Z.]+ /, " ")}`;
    }
    return `${r.BOT}: rejected`;
  }
  if (r.STATUS === "expired") {
    if (/didn't fire/.test(t)) return "Trader: approved, but no Desk Signal BUY before the plan expired";
    if (/not filled/.test(t)) return "Trader: limit order not filled";
    return `${r.BOT}: expired`;
  }
  if (r.STATUS === "returned") return "Trader: price ran past the entry (not chasing), sent back to the Strategist";
  return null;
}

export function funnel(rows: FunnelRow[], sinceMs: number) {
  const recent = rows.filter((r) => Date.parse(r.TIME) >= sinceMs);
  const reached = { scouted: new Set<string>(), scored: new Set<string>(), planned: new Set<string>(), approved: new Set<string>(), ordered: new Set<string>(), filled: new Set<string>() };
  const reasons = new Map<string, { n: number; tickers: Set<string> }>();
  const errors = new Map<string, number>();
  let noSignal = 0, scoutRuns = 0, traderNotes = 0;
  for (const r of recent) {
    const key = r.ID || `${r.TICKER}`;
    if (r.ID) {
      reached.scouted.add(key);
      if (["scored", "planned", "approved", "ordered", "filled", "closed", "returned"].includes(r.STATUS)) reached.scored.add(key);
      if (["planned", "approved", "ordered", "filled", "closed", "returned"].includes(r.STATUS)) reached.planned.add(key);
      if (["approved", "ordered", "filled", "closed", "returned"].includes(r.STATUS)) reached.approved.add(key);
      if (["ordered", "filled", "closed"].includes(r.STATUS)) reached.ordered.add(key);
      if (["filled", "closed"].includes(r.STATUS)) reached.filled.add(key);
      // A strategist rejection means the idea was scored first; a risk rejection means it was planned first
      if (r.STATUS === "rejected" && r.BOT === "STRATEGIST") reached.scored.add(key);
      if (r.STATUS === "rejected" && r.BOT === "RISK OFFICER") (reached.scored.add(key), reached.planned.add(key));
    }
    const why = stopReason(r);
    if (why) {
      const e = reasons.get(why) ?? { n: 0, tickers: new Set<string>() };
      e.n++;
      if (r.TICKER) e.tickers.add(r.TICKER);
      reasons.set(why, e);
    }
    if (r.BOT === "SCOUT" && !r.TICKER) {
      if (/no signal/.test(r.IDEA)) noSignal++;
    }
    if (r.BOT === "SCOUT" && r.TICKER) scoutRuns++;
    if (r.BOT === "TRADER" && /order refused/.test(r.IDEA)) traderNotes++;
    // Only real failures: "<routine> failed: ...", "error: ...", a source unavailable, the kill switch (not words inside a brief)
    if (!r.TICKER && /^(\w[\w -]{0,30} failed: |error: |[\w ]{0,30}unavailable: |KILL SWITCH)/.test(r.IDEA)) {
      const k = r.IDEA.replace(/\d[\d.:,%$-]*/g, "#").slice(0, 140);
      errors.set(k, (errors.get(k) ?? 0) + 1);
    }
  }
  return {
    counts: Object.fromEntries(Object.entries(reached).map(([k, v]) => [k, v.size])) as Record<keyof typeof reached, number>,
    reasons: [...reasons.entries()].sort((a, b) => b[1].n - a[1].n).map(([why, e]) => ({ why, n: e.n, tickers: [...e.tickers] })),
    errors: [...errors.entries()].sort((a, b) => b[1] - a[1]).map(([what, n]) => ({ what, n })),
    noSignal,
    scoutFindings: scoutRuns,
    ordersRefused: traderNotes,
    rows: recent.length,
  };
}
