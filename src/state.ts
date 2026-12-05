// Persistent state (open position, daily P&L, counters) and the trade journal.
// On Railway, point DATA_DIR at a mounted volume so this survives restarts and redeploys.
import fs from "node:fs";
import path from "node:path";

export interface Position {
  entryPrice: number;
  peakPrice: number;
  baseAmount: number; // how much of the base token we hold from this position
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
  lastAiCallAt: number;
  haltedReason: string | null; // set by the risk engine; needs a human to clear
  paused: boolean; // set from Telegram /stop and /resume
  paper: { quoteBalance: number; baseBalance: number } | null;
}

const today = () => new Date().toISOString().slice(0, 10);

export class Store {
  private file: string;
  private journalFile: string;
  state: BotState;

  constructor(dataDir: string, paperStartUsd: number, isPaper: boolean) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, "state.json");
    this.journalFile = path.join(dataDir, "journal.jsonl");
    const fresh: BotState = {
      position: null,
      day: today(),
      realizedPnlTodayUsd: 0,
      tradesToday: 0,
      consecutiveLosses: 0,
      lastTradeAt: 0,
      lastAiCallAt: 0,
      haltedReason: null,
      paused: false,
      paper: isPaper ? { quoteBalance: paperStartUsd, baseBalance: 0 } : null,
    };
    this.state = fs.existsSync(this.file) ? { ...fresh, ...JSON.parse(fs.readFileSync(this.file, "utf8")) } : fresh;
    if (isPaper && !this.state.paper) this.state.paper = fresh.paper;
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

  // Every snapshot that triggered, every AI answer, every risk check and every trade gets a line here.
  journal(entry: Record<string, unknown>) {
    const line = JSON.stringify({ time: new Date().toISOString(), ...entry });
    fs.appendFileSync(this.journalFile, line + "\n");
    console.log(line);
  }
}
