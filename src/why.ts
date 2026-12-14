// /why: reads the bot's own log for the last N days and shows where every possible trade stopped.
// Streams the file line by line, so a large log doesn't use much memory.
import fs from "node:fs";
import readline from "node:readline";

// Group similar reasons: drop numbers and anything in brackets ("too new (0.1h old)" -> "too new")
export const reasonKey = (s: unknown) =>
  String(s ?? "")
    .replace(/\([^)]*\)/g, "")
    .replace(/\$?-?\d+(\.\d+)?%?x?/g, "#")
    .replace(/\s+/g, " ")
    .replace(/[\s:,]+$/, "")
    .trim()
    .slice(0, 90);

export interface WhyStats {
  days: number;
  halts: { time: string; reason: string }[];
  signalTicks: number; // times at least one coin had a buy signal
  signalCoins: Map<string, number>; // coin -> times it had a signal
  asked: number; // buy questions to Claude
  buys: number; // Claude + policy said buy
  holdReasons: Map<string, number>;
  holdExplained: Map<string, string>; // Claude's own latest explanation for each reason
  aiErrors: number;
  riskBlocks: Map<string, number>;
  skips: Map<string, number>;
  fills: number;
  refreshes: number;
  lastRefreshNote: string;
  watchAdds: Map<string, string>; // coin -> lane
  discoveryRejects: Map<string, number>;
  scoutBriefs: number;
  scoutLookups: number;
  dataErrors: Map<string, number>;
  linesRead: number;
}

export async function collectWhy(file: string, days: number): Promise<WhyStats> {
  const since = Date.now() - days * 86_400_000;
  const st: WhyStats = {
    days,
    halts: [],
    signalTicks: 0,
    signalCoins: new Map(),
    asked: 0,
    buys: 0,
    holdReasons: new Map(),
    holdExplained: new Map(),
    aiErrors: 0,
    riskBlocks: new Map(),
    skips: new Map(),
    fills: 0,
    refreshes: 0,
    lastRefreshNote: "",
    watchAdds: new Map(),
    discoveryRejects: new Map(),
    scoutBriefs: 0,
    scoutLookups: 0,
    dataErrors: new Map(),
    linesRead: 0,
  };
  if (!fs.existsSync(file)) return st;
  const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of rl) {
    // Cheap time check before parsing: lines start {"time":"2026-...
    const t = Date.parse(line.slice(9, 33));
    if (!(t >= since)) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    st.linesRead++;
    switch (e.event) {
      case "halt":
        st.halts.push({ time: e.time, reason: String(e.reason ?? "") });
        break;
      case "candidates":
        st.signalTicks++;
        for (const c of e.ranked ?? []) inc(st.signalCoins, String(c.asset));
        break;
      case "decision":
        if (e.trigger?.kind !== "entry_candidate") break;
        st.asked++;
        if (e.decision?.action === "buy") st.buys++;
        else {
          const k = reasonKey(e.decision?.why);
          inc(st.holdReasons, k);
          const r = e.verdict?.reasons ?? {};
          const why = String(e.decision?.why ?? "");
          const text = /data problem/i.test(why) ? r.data_problem : /rug/i.test(why) ? r.rug_risk : r.action;
          if (text) st.holdExplained.set(k, `${e.asset}: ${String(text).slice(0, 220)}`);
        }
        break;
      case "ai_error":
        st.aiErrors++;
        break;
      case "risk_check":
        if (e.side === "buy" && e.result && !e.result.ok) inc(st.riskBlocks, reasonKey(e.result.rule));
        break;
      case "skip":
        if (e.side !== "sell") inc(st.skips, reasonKey(e.why));
        break;
      case "fill":
        st.fills++;
        break;
      case "discovery_refresh":
        st.refreshes++;
        st.lastRefreshNote = String(e.note ?? "");
        break;
      case "discovery_watch":
        st.watchAdds.set(String(e.token), String(e.facts?.lane ?? "?"));
        break;
      case "discovery_reject":
        inc(st.discoveryRejects, reasonKey(e.reason));
        break;
      case "scout_brief":
        st.scoutBriefs++;
        break;
      case "scout_lookup":
        st.scoutLookups++;
        break;
      case "data_error":
        inc(st.dataErrors, reasonKey(String(e.feed ?? "").replace(/https?:\/\/([^/]+).*/, "$1")));
        break;
    }
  }
  return st;
}

const top = (m: Map<string, number>, n: number) =>
  [...m.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `  • ${k || "?"}: ${v}`);

export function formatWhy(s: WhyStats, now: { paused: boolean; halted: string | null; bearSwitchBlocking: boolean; discoveryOn: boolean }): string {
  const L: string[] = [`🔍 Why no trades? Last ${s.days} days, ${s.linesRead.toLocaleString()} log entries`];
  // The single most likely reason, first
  const verdict = now.halted
    ? `Buying is HALTED right now (${now.halted}). Nothing can buy until /clearhalt.`
    : now.paused
      ? "Buying is PAUSED right now. Send /resume."
      : s.halts.length
        ? `The desk was halted ${s.halts.length} time(s) this period; buys were blocked while halted.`
        : s.signalTicks === 0
          ? `No coin produced a buy signal at all.${now.bearSwitchBlocking ? " The bear-market switch is blocking the main coins," : ""}${now.discoveryOn ? ` and discovery ${s.watchAdds.size ? "watched coins that never broke out" : "found no coin that passed its checks"}.` : ""}`
          : s.asked === 0
            ? "Signals appeared, but Claude was never asked (check AI errors below)."
            : s.buys === 0
              ? `Signals appeared ${s.signalTicks} times; Claude/the rules said no every time (reasons below).`
              : s.fills === 0
                ? `Claude said buy ${s.buys} time(s), but the risk checks or sizing stopped it (below).`
                : `${s.fills} fills happened.`;
  L.push(`→ ${verdict}`, "");
  if (s.halts.length) L.push("Halts:", ...s.halts.slice(-4).map((h) => `  • ${h.time.slice(0, 16).replace("T", " ")}: ${h.reason}`), "");
  L.push(`1. Signals: ${s.signalTicks} times a coin had a buy signal${s.signalCoins.size ? ` (${[...s.signalCoins.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ×${v}`).join(", ")})` : ""}`);
  L.push(`2. Claude asked: ${s.asked} · said buy (after rules): ${s.buys} · AI errors: ${s.aiErrors}`);
  if (s.holdReasons.size) {
    L.push("   Reasons for no:", ...top(s.holdReasons, 5).map((x) => "  " + x));
    const main = [...s.holdReasons.entries()].sort((a, b) => b[1] - a[1])[0][0];
    if (s.holdExplained.get(main)) L.push(`   Claude's latest explanation: "${s.holdExplained.get(main)}"`);
  }
  L.push(`3. Blocked by risk checks: ${[...s.riskBlocks.values()].reduce((a, b) => a + b, 0)} · skipped (size/cash/price): ${[...s.skips.values()].reduce((a, b) => a + b, 0)}`);
  if (s.riskBlocks.size) L.push(...top(s.riskBlocks, 4).map((x) => "  " + x));
  if (s.skips.size) L.push(...top(s.skips, 4).map((x) => "  " + x));
  L.push(`4. Trades filled: ${s.fills}`, "");
  if (now.discoveryOn) {
    L.push(`Discovery: ${s.refreshes} refreshes · ${s.watchAdds.size} coins added to the watchlist${s.watchAdds.size ? ` (${[...s.watchAdds.entries()].slice(-8).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}`);
    if (s.lastRefreshNote) L.push(`  Last refresh: ${s.lastRefreshNote}`);
    if (s.discoveryRejects.size) L.push("  Top rejection reasons:", ...top(s.discoveryRejects, 6).map((x) => "  " + x));
    L.push("");
  }
  L.push(`Scout: ${s.scoutBriefs} briefs written · ${s.scoutLookups} coins looked up for discovery`);
  if (s.dataErrors.size) L.push("Data problems:", ...top(s.dataErrors, 4));
  return L.join("\n").slice(0, 3900);
}
