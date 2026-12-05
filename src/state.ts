// Persistent state (open position, daily P&L, counters) and the trade journal.
// On Railway, point DATA_DIR at a mounted volume so this survives restarts and redeploys.
import fs from "node:fs";
import path from "node:path";

export interface Position {
  asset: string; // ETH, BTC, SOL...
  entryPrice: number;
  peakPrice: number;
  baseAmount: number; // how many coins we hold from this position
  costUsd: number;
  openedAt: string;
}

export interface BotState {
  position: Position | null;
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
}

const today = () => new Date().toISOString().slice(0, 10);

export class Store {
  private file: string;
  private journalFile: string;
  readonly pricesFile: string;
  private lastMark = 0;
  state: BotState;

  constructor(dataDir: string, paperStartUsd: number, isPaper: boolean) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "state.json");
    this.journalFile = path.join(dataDir, "journal.jsonl");
    this.pricesFile = path.join(dataDir, "prices.jsonl");
    const fresh: BotState = {
      position: null,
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
    };
    this.state = fs.existsSync(this.file) ? { ...fresh, ...JSON.parse(fs.readFileSync(this.file, "utf8")) } : fresh;
    if (isPaper && (!this.state.paper || !this.state.paper.holdings)) this.state.paper = fresh.paper;
    if (typeof this.state.lastAiCallAt !== "object") this.state.lastAiCallAt = {};
    if (this.state.position && !this.state.position.asset) this.state.position = null; // pre-multi-coin state
    this.rollDay();
  }

  rollDay() {
    if (this.state.day !== today()) {
      this.state.day = today();
      this.state.realizedPnlTodayUsd = 0;
      this.state.tradesToday = 0;
      // A daily-loss halt clears at midnight UTC. Other halts need you.
      if (this.state.haltedReason?.startsWith("daily loss")) this.state.haltedReason = null;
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

  get journalPath() {
    return this.journalFile;
  }

  // Every snapshot that triggered, every AI answer, every risk check and every trade gets a line here.
  journal(entry: Record<string, unknown>) {
    const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
    fs.appendFileSync(this.journalFile, line + "\n");
    console.log(line);
  }
}
