// Stock desk settings (Roan's desk). Separate from the crypto bot's settings on purpose.
const str = (k: string, d: string) => (process.env[k] ?? "").trim() || d;
const num = (k: string, d: number) => {
  const v = (process.env[k] ?? "").trim();
  const n = v === "" ? d : Number(v);
  if (!Number.isFinite(n)) throw new Error(`${k} must be a number`);
  return n;
};
const bool = (k: string, d: boolean) => {
  const v = (process.env[k] ?? "").trim().toLowerCase();
  return v === "" ? d : ["1", "true", "yes", "on"].includes(v);
};

// Liquid US large caps and broad ETFs. The Scout adds the day's movers and newsmakers on top.
const DEFAULT_WATCHLIST =
  "SPY,QQQ,IWM,DIA,XLK,XLF,XLE,XLV,XLI,XLY,AAPL,MSFT,NVDA,AMZN,GOOGL,META,TSLA,AVGO,AMD,NFLX,CRM,ADBE,ORCL,JPM,BAC,GS,V,MA,UNH,LLY,JNJ,XOM,CVX,HD,COST,WMT,PG,KO,PEP,MCD,DIS,CAT,BA,GE";

export function loadStockConfig() {
  const keyId = str("ALPACA_KEY_ID", "");
  const secret = str("ALPACA_SECRET", "");
  return {
    on: bool("STOCKS", true) && !!keyId && !!secret, // the desk runs only when the Alpaca keys are set
    keyId,
    secret,
    anthropicApiKey: str("ANTHROPIC_API_KEY", ""),
    // Agents: Chart Analyst and Strategist on the stronger model; Scout and Chief of Staff (briefs) on the fast one
    model: str("STOCK_MODEL", "claude-sonnet-5-5"),
    fastModel: str("STOCK_FAST_MODEL", "claude-haiku-5-5"),
    watchlist: str("STOCK_WATCHLIST", DEFAULT_WATCHLIST).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean),

    // DESK RULES (Roan)
    riskPerTradePct: num("STOCK_RISK_PER_TRADE_PCT", 1),
    dailyLossPct: num("STOCK_DAILY_LOSS_PCT", 2),
    maxPositions: num("STOCK_MAX_POSITIONS", 5),
    maxHoldDays: num("STOCK_MAX_HOLD_DAYS", 10), // swing trades, 2 to 10 day holds
    minPrice: num("STOCK_MIN_PRICE", 5), // no penny stocks
    minAvgDollarVolume: num("STOCK_MIN_DOLLAR_VOLUME", 20_000_000), // Chart Analyst rejects thinner names (scaled to IEX's ~2.5% share of volume on a paper data feed)
    // Chart Analyst
    minScore: num("STOCK_MIN_SCORE", 7),
    // Strategist backtest gates
    backtestYears: num("STOCK_BACKTEST_YEARS", 3),
    minBacktestTrades: num("STOCK_MIN_BACKTEST_TRADES", 30),
    // Costs: Trading 212 charges 0.15% FX each way on US shares (the planned live broker); plus slippage
    feePct: num("STOCK_FEE_PCT", 0.15),
    slippagePct: num("STOCK_SLIPPAGE_PCT", 0.05),
    // Risk Officer
    maxCorrelation: num("STOCK_MAX_CORRELATION", 0.7), // two bets more correlated than this count as one
    // Trader
    maxChasePct: num("STOCK_MAX_CHASE_PCT", 0.5), // don't chase more than 0.5% past the planned entry
    maxFillSlipPct: num("STOCK_MAX_FILL_SLIP_PCT", 0.5), // kill switch if a fill lands further than this from plan
    // Kill switch
    maxLosingStreak: num("STOCK_MAX_LOSING_STREAK", 3),
    // Optional: free Alpha Vantage key, a second source for earnings dates
    alphaVantageKey: str("ALPHAVANTAGE_KEY", ""),
  };
}

export type StockConfig = ReturnType<typeof loadStockConfig>;
