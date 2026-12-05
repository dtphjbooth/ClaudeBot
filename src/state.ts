// Persistent state (open position, daily P&L, counters) and the trade journal.
// On Railway, point DATA_DIR at a mounted volume so this survives restarts and redeploys.
import fs from "node:fs";
import path from "node:path";

export interface Position {
  asset: string; // ETH, BTC, SOL...
  setup?: "trend" | "dip" | "test" | "adopted" | "pullback"; // which signal opened it ("adopted" = found in the wallet, managed by stops only)
  lane?: Lane; // which part of the bot bought it, for the per-lane scorecard
  assetInfo?: import("./config.js").Asset; // full coin details (needed to sell a discovered coin after a restart)
  takeProfitPct?: number; // exit levels fixed at entry (discovered coins use wider ones)
  stopLossPct?: number;
  trailingStopPct?: number;
  trailingStartPct?: number;
  entryPrice: number;
  peakPrice: number;
  baseAmount: number; // how many coins we hold from this position
  costUsd: number;
  openedAt: string;
}

export type Lane = "main" | "trend" | "new" | "mover";

export interface BotState {
  positions: Position[]; // up to MAX_POSITIONS coins at once, at most one position per coin
  day: string; // YYYY-MM-DD (UTC)
  realizedPnlTodayUsd: number;
  tradesToday: number;
  consecutiveLosses: number;
  lastTradeAt: number;
  lastAiCallAt: Record<string, number>; // per coin
  haltedReason: string | null; // set by the risk engine; needs a human to clear
  paused: boolean; // set from Telegram /stop and /resume
  paper: { quoteBalance: number; holdings: Record<string, number> } | null;
  pinnedModel: string | null; // the exact model version the thresholds were tuned on
  bench: Record<string, { until: number; reason: string }>; // rejected discovered coins (until -1 = forever)
  startedAt: string; // when this paper/live account's history began (survives restarts only with a volume)
  dayStartEquityUsd: number | null; // account value at the start of today (the daily loss limit is a % of it)
  netDepositsUsd: number; // cash you added minus cash you took out (live: includes the first funding)
  lastQuoteBalance: number | null; // live: USDT the bot last saw, to spot deposits and withdrawals
  cashMoves: { time: string; usd: number }[]; // deposits (+) and withdrawals (−), newest last
}

const today = () => new Date().toISOString().slice(0, 10);

export class Store {
  private file: string;
  private journalFile: string;
  readonly pricesFile: string;
  readonly tradesFile: string;
  private lastMark = 0;
  freshStart = false; // true when no saved state was found at startup
  state: BotState;

  constructor(dataDir: string, paperStartUsd: number, isPaper: boolean) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "state.json");
    this.journalFile = path.join(dataDir, "journal.jsonl");
    this.pricesFile = path.join(dataDir, "prices.jsonl");
    this.tradesFile = path.join(dataDir, "trades.jsonl"); // fills only, for the dashboard's equity curve
    const fresh: BotState = {
      positions: [],
      day: today(),
      realizedPnlTodayUsd: 0,
      tradesToday: 0,
      consecutiveLosses: 0,
      lastTradeAt: 0,
      lastAiCallAt: {},
      haltedReason: null,
      paused: false,
      paper: isPaper ? { quoteBalance: paperStartUsd, holdings: {} } : null,
      pinnedModel: null,
      bench: {},
      startedAt: new Date().toISOString(),
      dayStartEquityUsd: null,
      netDepositsUsd: 0,
      lastQuoteBalance: null,
      cashMoves: [],
    };
    this.state = fs.existsSync(this.file) ? { ...fresh, ...JSON.parse(fs.readFileSync(this.file, "utf8")) } : fresh;
    if (isPaper && (!this.state.paper || !this.state.paper.holdings)) this.state.paper = fresh.paper;
    if (typeof this.state.lastAiCallAt !== "object") this.state.lastAiCallAt = {};
    if (!this.state.bench) this.state.bench = {};
    if (!this.state.startedAt) this.state.startedAt = new Date().toISOString();
    if (typeof this.state.netDepositsUsd !== "number") this.state.netDepositsUsd = 0;
    if (!Array.isArray(this.state.cashMoves)) this.state.cashMoves = [];
    if (this.state.dayStartEquityUsd === undefined) this.state.dayStartEquityUsd = null;
    if (this.state.lastQuoteBalance === undefined) this.state.lastQuoteBalance = null;
    this.freshStart = !fs.existsSync(this.file);
    // Older saves held a single `position`: carry it over so an open trade isn't forgotten
    const old = (this.state as any).position as Position | null | undefined;
    if (!Array.isArray(this.state.positions)) this.state.positions = [];
    if (old && old.asset && !this.state.positions.some((p) => p.asset === old.asset)) this.state.positions.push(old);
    delete (this.state as any).position;
    this.state.positions = this.state.positions.filter((p) => p && p.asset);
    this.rollDay();
  }

  rollDay() {
    if (this.state.day !== today()) {
      this.state.day = today();
      this.state.realizedPnlTodayUsd = 0;
      this.state.tradesToday = 0;
      this.state.dayStartEquityUsd = null; // re-measured on the first check of the day
      // Daily-loss and losing-streak halts clear at midnight UTC (as in the lab). Other halts need you.
      if (this.state.haltedReason?.startsWith("daily loss")) this.state.haltedReason = null;
      if (this.state.haltedReason?.includes("losing trades in a row")) {
        this.state.haltedReason = null;
        this.state.consecutiveLosses = 0;
      }
      this.save();
    }
  }

  save() {
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    fs.renameSync(tmp, this.file);
  }

  // A price mark once a minute, so the calibration report can see what happened after each AI answer.
  mark(prices: Record<string, number>) {
    if (Date.now() - this.lastMark < 60_000) return;
    this.lastMark = Date.now();
    fs.appendFileSync(this.pricesFile, JSON.stringify({ t: Date.now(), p: prices }) + "\n");
  }

  // Scorecard per lane: closed trades, P&L and wins for the main coins and each discovery lane
  totalsByLane() {
    const out: Record<string, { pnl: number; trades: number; wins: number }> = {};
    for (const t of this.readTail(this.tradesFile, 5_000_000)) {
      if (t.side !== "sell" || typeof t.pnlUsd !== "number") continue;
      const k = t.lane ?? (String(t.asset ?? "").includes("·") ? "discovery (older)" : "main");
      const r = (out[k] ??= { pnl: 0, trades: 0, wins: 0 });
      r.pnl += t.pnlUsd;
      r.trades++;
      if (t.pnlUsd > 0) r.wins++;
    }
    return out;
  }

  // Totals across every closed trade in the log (not just today)
  totals() {
    const sells = this.readTail(this.tradesFile, 5_000_000).filter((t) => t.side === "sell" && typeof t.pnlUsd === "number");
    const pnl = sells.reduce((a, t) => a + t.pnlUsd, 0);
    const wins = sells.filter((t) => t.pnlUsd > 0).length;
    return { pnl, trades: sells.length, wins };
  }

  // Last `bytes` of a JSONL file, parsed (for the dashboard; avoids reading huge files)
  readTail(file: string, bytes = 400_000): any[] {
    if (!fs.existsSync(file)) return [];
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // first line may be cut
    return lines.filter(Boolean).map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  positionFor(asset: string) {
    return this.state.positions.find((p) => p.asset === asset) ?? null;
  }

  get journalPath() {
    return this.journalFile;
  }

  // Every snapshot that triggered, every AI answer, every risk check and every trade gets a line here.
  journal(entry: Record<string, unknown>) {
    const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
    fs.appendFileSync(this.journalFile, line + "\n");
    if (entry.event === "fill") fs.appendFileSync(this.tradesFile, line + "\n");
    console.log(line);
  }
}
