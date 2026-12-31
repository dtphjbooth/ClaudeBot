// The desk's memory: the Trade Journal (Roan's columns) and each idea's journey along the route.
// Every idea moves Scout -> Chart Analyst -> Strategist -> Risk Officer -> Trader, and nothing skips a step:
// an idea's status can only move forward, and the Trader only acts on ideas the Risk Officer stamped APPROVED.
import fs from "node:fs";
import path from "node:path";

export type Bot = "CHIEF" | "SCOUT" | "CHART ANALYST" | "STRATEGIST" | "RISK OFFICER" | "TRADER";
export type Status = "scouted" | "scored" | "planned" | "approved" | "ordered" | "filled" | "closed" | "rejected" | "expired" | "returned";

// Which step may follow which (the route)
const NEXT: Record<Status, Status[]> = {
  scouted: ["scored", "rejected", "expired"],
  scored: ["planned", "rejected", "expired"],
  planned: ["approved", "rejected", "expired"],
  approved: ["ordered", "returned", "expired", "rejected"],
  returned: ["planned", "rejected", "expired"], // back to the Strategist (price ran past the entry)
  ordered: ["filled", "expired", "rejected"],
  filled: ["closed"],
  closed: [],
  rejected: [],
  expired: [],
};

export interface Idea {
  id: string;
  ticker: string;
  created: string;
  status: Status;
  scout?: { whatHappened: string; source: string; timestamp: string; whyItMatters: string; rank: number };
  analyst?: { score: number; reasons: string[]; facts: Record<string, unknown> };
  plan?: {
    entry: number;
    stop: number;
    target: number;
    shares: number;
    riskUsd: number;
    stopAtr: number;
    targetR: number;
    maxHoldDays: number;
    rationale: string;
    backtest: string; // the Strategist's report
    expectedR: number; // the backtest's average result per trade, in units of risk (for the Sunday review)
    validUntil: string; // plan expires if the Desk Signal hasn't fired by then
  };
  risk?: { approved: boolean; rule?: string; notes: string[]; stampedAt: string };
  order?: { id: string; clientId: string; placedAt: string; limit: number; fillPrice?: number; filledAt?: string };
  result?: { exitPrice: number; exitAt: string; pnlUsd: number; reason: string };
  lesson?: string;
  replannedOn?: string; // a plan sent back by the Trader is re-planned at most once a day
}

export interface DeskState {
  ideas: Idea[];
  paused: boolean; // Trader paused (by you, the kill switch or the weekly review)
  kill: { reason: string; at: string } | null;
  losingStreak: number;
  stopAlertOn?: string; // last day the "no stop at the broker" alert went out from a trader run
  ran: Record<string, string>; // routine -> last ET date it ran
  failed: Record<string, string>; // "TICKER|stop|target" -> date: failed ideas aren't retested by accident
  lastPrices: { symbol: string; time: string } | null; // data heartbeat
}

export class DeskStore {
  state: DeskState;
  private file: string;
  private journalFile: string;

  constructor(dir: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, "stocks-state.json");
    this.journalFile = path.join(dir, "stocks-journal.jsonl");
    const fresh: DeskState = { ideas: [], paused: false, kill: null, losingStreak: 0, ran: {}, failed: {}, lastPrices: null };
    try {
      this.state = { ...fresh, ...JSON.parse(fs.readFileSync(this.file, "utf8")) };
    } catch {
      this.state = fresh;
    }
  }

  save() {
    this.state.ideas = this.state.ideas.slice(-400);
    fs.writeFileSync(this.file + ".tmp", JSON.stringify(this.state, null, 2));
    fs.renameSync(this.file + ".tmp", this.file);
  }

  newIdea(ticker: string): Idea {
    const idea: Idea = { id: `${ticker}-${Date.now().toString(36)}`, ticker, created: new Date().toISOString(), status: "scouted" };
    this.state.ideas.push(idea);
    return idea;
  }

  // Move an idea one step along the route. Refuses a skipped or backwards step.
  move(idea: Idea, to: Status, bot: Bot, note: string, result?: string, lesson?: string) {
    if (!NEXT[idea.status].includes(to)) throw new Error(`${idea.ticker}: ${idea.status} -> ${to} would skip a step of the route`);
    idea.status = to;
    if (lesson) idea.lesson = lesson;
    this.write(bot, idea, note, result);
    this.save();
  }

  // One Trade Journal row: TIME | BOT | TICKER | IDEA | SOURCE | SCORE | ENTRY | STOP | TARGET | SIZE | RISK CHECK | STATUS | RESULT | LESSON
  write(bot: Bot, idea: Idea | null, note: string, result?: string) {
    const row = {
      TIME: new Date().toISOString(),
      BOT: bot,
      TICKER: idea?.ticker ?? "",
      IDEA: note,
      SOURCE: idea?.scout ? `${idea.scout.source} @ ${idea.scout.timestamp}` : "",
      SCORE: idea?.analyst?.score ?? "",
      ENTRY: idea?.plan?.entry ?? "",
      STOP: idea?.plan?.stop ?? "",
      TARGET: idea?.plan?.target ?? "",
      SIZE: idea?.plan ? `${idea.plan.shares} sh ($${idea.plan.riskUsd.toFixed(0)} at risk)` : "",
      "RISK CHECK": idea?.risk ? (idea.risk.approved ? `APPROVED ${idea.risk.stampedAt}` : `REJECTED: ${idea.risk.rule}`) : "",
      STATUS: idea?.status ?? "",
      RESULT: result ?? (idea?.result ? `${idea.result.pnlUsd >= 0 ? "+" : "−"}$${Math.abs(idea.result.pnlUsd).toFixed(2)} (${idea.result.reason})` : ""),
      LESSON: idea?.lesson ?? "",
      ID: idea?.id ?? "",
    };
    fs.appendFileSync(this.journalFile, JSON.stringify(row) + "\n");
    console.log(JSON.stringify({ desk: "stocks", ...row }));
  }

  journal(limit = 2000): any[] {
    if (!fs.existsSync(this.journalFile)) return [];
    const lines = fs.readFileSync(this.journalFile, "utf8").trim().split("\n").filter(Boolean);
    return lines.slice(-limit).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  journalCsv(): string {
    const cols = ["TIME", "BOT", "TICKER", "IDEA", "SOURCE", "SCORE", "ENTRY", "STOP", "TARGET", "SIZE", "RISK CHECK", "STATUS", "RESULT", "LESSON"];
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    return [cols.join(","), ...this.journal(100_000).map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
  }

  // Tickers the Chart Analyst already turned down today. The score uses completed daily bars, so the chart can't
  // change before tomorrow: re-scoring them every 30 minutes would only repeat the answer (and the API cost).
  chartRejectedToday(today = new Date().toISOString().slice(0, 10)): Set<string> {
    return new Set(this.state.ideas.filter((i) => i.status === "rejected" && i.analyst && !i.plan && i.created.slice(0, 10) === today).map((i) => i.ticker));
  }

  active(): Idea[] {
    return this.state.ideas.filter((i) => !["closed", "rejected", "expired"].includes(i.status));
  }
}
