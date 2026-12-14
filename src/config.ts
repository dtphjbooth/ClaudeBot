// All settings come from environment variables (Railway "Variables" tab, or a local .env file).
// Hard limits live here and in risk.ts. The AI can never change them.
import "dotenv/config";
import type { Address } from "viem";

function str(name: string, fallback?: string): string {
  const v = process.env[name]?.trim();
  if (v === undefined || v === "") {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return v;
}
function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
}
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export type ChainName = "base" | "bnb";

export interface TokenInfo {
  symbol: string;
  address: Address;
  decimals: number;
}

// A tradable asset: the on-chain token plus the market-data symbol used for its candles
export interface Asset extends TokenInfo {
  name: string; // what you call it: ETH, BTC, SOL...
  feedSymbol: string; // Binance market-data symbol (e.g. SOLUSDT), or "gt:<pool>" for a discovered coin
  discovered?: boolean; // found by the discovery scan rather than on the fixed list
}

export interface ChainConfig {
  name: ChainName;
  chainId: number;
  defaultRpc: string;
  dexName: string;
  // Uniswap-v3-style contracts (router uses the SwapRouter02 / IV3SwapRouter interface)
  router: Address;
  quoterV2: Address;
  nativeSymbol: string;
  wrappedNative: TokenInfo; // used as the middle hop when there's no direct pool
  quote: TokenInfo; // the stablecoin the bot holds when flat
  nativeFeedSymbol: string; // to price gas
  feeTiers: number[]; // pool fee tiers to search, in hundredths of a bip
  assets: Record<string, Asset>; // everything this chain can trade
}

export const CHAINS: Record<ChainName, ChainConfig> = {
  // BNB Chain + PancakeSwap v3. Addresses: PancakeSwap developer docs (contracts/v3/addresses).
  // Coins other than BNB are Binance-Peg tokens: issued by Binance, backed 1:1 by coins it holds.
  bnb: {
    name: "bnb",
    chainId: 56,
    defaultRpc: "https://bsc-dataseed.bnbchain.org",
    dexName: "PancakeSwap v3",
    router: "0x13f4EA83D0bd40E75C8222255bc855a974568Dd4", // SmartRouter
    quoterV2: "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997",
    nativeSymbol: "BNB",
    wrappedNative: { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18 },
    quote: { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    nativeFeedSymbol: "BNBUSDT",
    feeTiers: [100, 500, 2500, 10000],
    assets: {
      BNB: { name: "BNB", symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18, feedSymbol: "BNBUSDT" },
      ETH: { name: "ETH", symbol: "ETH", address: "0x2170Ed0880ac9A755fd29B2688956BD959F933F8", decimals: 18, feedSymbol: "ETHUSDT" },
      BTC: { name: "BTC", symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", decimals: 18, feedSymbol: "BTCUSDT" },
      SOL: { name: "SOL", symbol: "SOL", address: "0x570A5D26f7765Ecb712C0924E4De545B89fD43dF", decimals: 18, feedSymbol: "SOLUSDT" },
      XRP: { name: "XRP", symbol: "XRP", address: "0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE", decimals: 18, feedSymbol: "XRPUSDT" },
      ADA: { name: "ADA", symbol: "ADA", address: "0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47", decimals: 18, feedSymbol: "ADAUSDT" },
      DOGE: { name: "DOGE", symbol: "DOGE", address: "0xbA2aE424d960c26247Dd6c32edC70B295c744C43", decimals: 8, feedSymbol: "DOGEUSDT" },
      CAKE: { name: "CAKE", symbol: "CAKE", address: "0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82", decimals: 18, feedSymbol: "CAKEUSDT" }, // PancakeSwap's own token
      UNI: { name: "UNI", symbol: "UNI", address: "0xBf5140A22578168FD562DCcF235E5D43A02ce9B1", decimals: 18, feedSymbol: "UNIUSDT" },
      DOT: { name: "DOT", symbol: "DOT", address: "0x7083609fCE4d1d8Dc0C979AAb8c869Ea2C873402", decimals: 18, feedSymbol: "DOTUSDT" }, // thin pools on BNB Chain: price checks will often skip it
      // Added Dec 2026 to give the daily strategies more chances to trade. All are official Binance-Peg tokens
      // (1:1 backed, CoinGecko-listed contracts). Pools are thinner than the majors (roughly $100k–$700k), so
      // the per-coin cost measurement and the price/economics checks decide whether each one is worth trading.
      LINK: { name: "LINK", symbol: "LINK", address: "0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD", decimals: 18, feedSymbol: "LINKUSDT" },
      LTC: { name: "LTC", symbol: "LTC", address: "0x4338665CBB7B2485A8855A139b75D5e34AB0DB94", decimals: 18, feedSymbol: "LTCUSDT" },
      AVAX: { name: "AVAX", symbol: "AVAX", address: "0x1CE0c2827e2eF14D5C4f29a091d735A204794041", decimals: 18, feedSymbol: "AVAXUSDT" },
      ZEC: { name: "ZEC", symbol: "ZEC", address: "0x1Ba42e5193dfA8B03D15dd1B86a3113bbBEF8Eeb", decimals: 18, feedSymbol: "ZECUSDT" },
      NEAR: { name: "NEAR", symbol: "NEAR", address: "0x1Fa4a73a3F0133f0025378af00236f3aBDEE5D63", decimals: 18, feedSymbol: "NEARUSDT" },
      BCH: { name: "BCH", symbol: "BCH", address: "0x8fF795a6F4D97E7887C79beA79aba5cc76444aDf", decimals: 18, feedSymbol: "BCHUSDT" },
      ATOM: { name: "ATOM", symbol: "ATOM", address: "0x0Eb3a705fc54725037CC9e008bDede697f62F335", decimals: 18, feedSymbol: "ATOMUSDT" },
      FIL: { name: "FIL", symbol: "FIL", address: "0x0D8Ce2A99Bb6e3B7Db580eD848240e4a0F9aE153", decimals: 18, feedSymbol: "FILUSDT" },
      // Not included:
      //  EGLD: its Binance-Peg token trades only a few thousand dollars a day on BNB Chain
      //  BORG: SwissBorg's token lives on Ethereum/Solana; no verified BNB Chain version or Binance price feed
      //  BASE: Base (the network) has no token; "Base Protocol" (BASE) is a tiny, unrelated Ethereum token
      // XLM deliberately left out: the Binance-Peg XLM token trades only a few thousand dollars a day,
      // so swaps would suffer heavy price impact. Lookalike "XLM" tokens on BNB Chain are a scam risk.
    },
  },
  // Base + Uniswap v3. Addresses: Uniswap's official Base deployment docs.
  base: {
    name: "base",
    chainId: 8453,
    defaultRpc: "https://mainnet.base.org",
    dexName: "Uniswap v3",
    router: "0x2626664c2603336E57B271c5C0b26F421741e481", // SwapRouter02
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    nativeSymbol: "ETH",
    wrappedNative: { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    quote: { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    nativeFeedSymbol: "ETHUSDT",
    feeTiers: [100, 500, 3000, 10000],
    assets: {
      ETH: { name: "ETH", symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18, feedSymbol: "ETHUSDT" },
    },
  },
};

export type TradingMode = "paper" | "live";
export type ApprovalMode = "telegram" | "off";
export type TokenMode = "whitelist" | "discover";

export function loadConfig() {
  const chainName = str("CHAIN", "bnb") as ChainName;
  if (!CHAINS[chainName]) throw new Error(`CHAIN must be "base" or "bnb"`);
  const chain = CHAINS[chainName];

  const mode = str("TRADING_MODE", "paper") as TradingMode;
  if (mode !== "paper" && mode !== "live") throw new Error(`TRADING_MODE must be "paper" or "live"`);
  // Live trading needs a second, deliberate confirmation so it can't be switched on by accident.
  if (mode === "live" && str("I_UNDERSTAND_REAL_MONEY", "no") !== "yes") {
    throw new Error(`TRADING_MODE=live also requires I_UNDERSTAND_REAL_MONEY=yes`);
  }

  // Paper trades buy and sell by themselves; live mode asks you before each buy until you set APPROVAL_MODE=off
  const approvalMode = str("APPROVAL_MODE", mode === "paper" ? "off" : "telegram") as ApprovalMode;
  if (approvalMode !== "telegram" && approvalMode !== "off") throw new Error(`APPROVAL_MODE must be "telegram" or "off"`);

  // Discovery is on by default in paper mode and off by default in live mode. Setting TOKEN_MODE overrides either.
  let tokenMode = str("TOKEN_MODE", mode === "paper" ? "discover" : "whitelist") as string;
  if (tokenMode === "open") tokenMode = "discover";
  if (tokenMode !== "whitelist" && tokenMode !== "discover") throw new Error(`TOKEN_MODE must be "whitelist" or "discover"`);
  if (tokenMode === "discover" && chain.name !== "bnb") throw new Error(`TOKEN_MODE=discover currently supports CHAIN=bnb only`);

  // Which coins to trade: comma-separated names from the chain's asset list
  const wanted = str("ASSETS", Object.keys(chain.assets).join(","))
    .split(",")
    .map((a) => a.trim().toUpperCase())
    .filter(Boolean);
  const unknown = wanted.filter((a) => !chain.assets[a]);
  if (unknown.length) {
    throw new Error(`ASSETS not available on ${chain.name}: ${unknown.join(", ")}. Available: ${Object.keys(chain.assets).join(", ")}`);
  }
  const assets = wanted.map((a) => chain.assets[a]);

  const cfg = {
    chain,
    assets,
    rpcUrl: str("RPC_URL", chain.defaultRpc),
    mode,
    approvalMode,
    tokenMode: tokenMode as TokenMode,
    killSwitch: bool("KILL_SWITCH", false),

    privateKey: mode === "live" ? (str("BOT_PRIVATE_KEY") as `0x${string}`) : undefined,
    anthropicApiKey: str("ANTHROPIC_API_KEY"),
    model: str("CLAUDE_MODEL", "claude-sonnet-5-5"),
    // Exact model version your thresholds were tuned on. Empty = pin to the first version that answers.
    modelPin: process.env.CLAUDE_MODEL_PIN || null,
    aiEffort: str("AI_EFFORT", "low") as "low" | "medium" | "high",
    aiMaxTokens: num("AI_MAX_TOKENS", 2000),
    maxAiFailures: num("AI_MAX_CONSECUTIVE_FAILURES", 3),
    maxTickErrors: num("MAX_CONSECUTIVE_ERRORS", 5),
    calibrationHorizonMin: num("CALIBRATION_HORIZON_MIN", 15),

    telegramToken: process.env.TELEGRAM_BOT_TOKEN?.trim() || undefined,
    telegramChatId: process.env.TELEGRAM_CHAT_ID?.trim() || undefined,
    approvalTimeoutSec: num("APPROVAL_TIMEOUT_SEC", 120),

    // Where state, the trade log and the journal live. On Railway this MUST be an attached volume,
    // or everything resets on each deploy. Railway sets RAILWAY_VOLUME_MOUNT_PATH when a volume is attached.
    dataDir: str("DATA_DIR", process.env.RAILWAY_VOLUME_MOUNT_PATH || "./data"),
    onRailway: Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID || process.env.RAILWAY_SERVICE_ID),
    railwayVolumePath: process.env.RAILWAY_VOLUME_MOUNT_PATH || null,

    // Loop timing
    pollSec: num("POLL_SEC", 20), // how often code re-checks the market
    candleInterval: str("CANDLE_INTERVAL", "1d"), // the lab: daily trend + volatility exits was the only family profitable on the unseen third
    aiCooldownSec: num("AI_COOLDOWN_SEC", 120), // min gap between AI buy questions about the same coin
    exitAiCooldownSec: num("EXIT_AI_COOLDOWN_SEC", 180), // min gap between AI sell questions while holding (stops still run every tick)

    // Hard risk limits (USD)
    // Sizing: each buy gets an equal share of the account (account value ÷ MAX_POSITIONS), keeping CASH_RESERVE_PCT in USDT.
    // MAX_TRADE_USD / MAX_POSITION_USD are now safety ceilings that only stop mistakes.
    maxPositions: num("MAX_POSITIONS", 2), // coins held at once (discovered coins count too)
    minTradeUsd: num("MIN_TRADE_USD", 20), // below this, fees and gas eat too much of the profit
    cashReservePct: num("CASH_RESERVE_PCT", 5), // % of the account always left in USDT
    maxTradeUsd: num("MAX_TRADE_USD", 1000),
    maxPositionUsd: num("MAX_POSITION_USD", 1000),
    dailyLossLimitPct: num("DAILY_LOSS_LIMIT_PCT", 5), // % of the account value at the start of the day (0 = use the $ limit below)
    dailyLossLimitUsd: num("DAILY_LOSS_LIMIT_USD", 10), // used only when DAILY_LOSS_LIMIT_PCT=0
    maxTradesPerDay: num("MAX_TRADES_PER_DAY", 10),
    maxConsecutiveLosses: num("MAX_CONSECUTIVE_LOSSES", 6), // trend following loses ~3 in 4: halts at this many in a row, clears the next day
    maxSlippagePct: num("MAX_SLIPPAGE_PCT", 0.5),
    maxPriceImpactPct: num("MAX_PRICE_IMPACT_PCT", 0.5),
    tradeCooldownSec: num("TRADE_COOLDOWN_SEC", 180),
    maxGasUsd: num("MAX_GAS_USD", 1),

    // Exits handled by code alone (no AI needed)
    stopLossPct: num("STOP_LOSS_PCT", 1.5),
    takeProfitPct: num("TAKE_PROFIT_PCT", 3),
    trailingStopPct: num("TRAILING_STOP_PCT", 1.2),
    trailingStartPct: num("TRAILING_START_PCT", 1.5), // trailing stop only kicks in once a trade is up this much,

    // Policy thresholds on the AI's answers
    minBuyConfidence: num("MIN_BUY_CONFIDENCE", 0.55),
    minSetupScore: num("MIN_SETUP_SCORE", 1),
    minSellConfidence: num("MIN_SELL_CONFIDENCE", 0.6),
    maxExhaustion: num("MAX_EXHAUSTION", 0.65), // block buys if the AI thinks the move is this likely to be spent
    allowRangingBreakouts: bool("ALLOW_RANGING_BREAKOUTS", true), // accept breakouts when the AI calls the regime "ranging"

    // Code triggers (the funnel before any AI call)
    breakoutVolumeMult: num("BREAKOUT_VOLUME_MULT", 1.2), // breakout needs this much more volume than normal
    momentumAtrMult: num("MOMENTUM_ATR_MULT", 1.2), // momentum needs a 15-bar move this many times the coin's volatility
    momentumMinPct: num("MOMENTUM_MIN_PCT", 0.4), // ...and at least this % move

    // Dip buys: oversold coins that start turning back up (works in falling markets; higher risk)
    dipBuys: bool("DIP_BUYS", false),
    dipRsiMax: num("DIP_RSI_MAX", 30), // RSI at or below this counts as oversold
    dipMinDropPct: num("DIP_MIN_DROP_PCT", 1.0), // and the coin must have fallen at least this % over 15 bars (daily: try 10-20)
    // Dip buys are bounce trades, so they can have their own (quicker) volatility exits. 0 = use the main ATR_* settings.
    dipAtrTargetMult: num("DIP_ATR_TARGET_MULT", 0),
    dipAtrTrailMult: num("DIP_ATR_TRAIL_MULT", 0),
    dipAtrTrailStartMult: num("DIP_ATR_TRAIL_START_MULT", 0),

    // Coin discovery (TOKEN_MODE=discover): separate, smaller limits for coins nobody has vetted
    discoveryIntervalMin: num("DISCOVERY_INTERVAL_MIN", 5),
    discoveryMaxTradeUsd: num("DISCOVERY_MAX_TRADE_USD", 15),
    discoveryTakeProfitPct: num("DISCOVERY_TAKE_PROFIT_PCT", 8),
    discoveryStopLossPct: num("DISCOVERY_STOP_LOSS_PCT", 4),
    discoveryTrailingStopPct: num("DISCOVERY_TRAILING_STOP_PCT", 3),
    discoveryTrailingStartPct: num("DISCOVERY_TRAILING_START_PCT", 4),
    discoveryMinLiquidityUsd: num("DISCOVERY_MIN_LIQUIDITY_USD", 50_000),
    discoveryMinPoolAgeHours: num("DISCOVERY_MIN_POOL_AGE_HOURS", 3),
    discoveryMaxPoolAgeDays: num("DISCOVERY_MAX_POOL_AGE_DAYS", 30),
    discoveryMinVolume1hUsd: num("DISCOVERY_MIN_VOLUME_1H_USD", 20_000),
    discoveryMinTraders1h: num("DISCOVERY_MIN_TRADERS_1H", 30),
    discoveryMinHolders: num("DISCOVERY_MIN_HOLDERS", 300),
    discoveryMaxTaxPct: num("DISCOVERY_MAX_TAX_PCT", 5),
    discoveryMaxTopHolderPct: num("DISCOVERY_MAX_TOP_HOLDER_PCT", 10),
    discoveryMaxTop10Pct: num("DISCOVERY_MAX_TOP10_PCT", 40),
    discoveryMaxRoundTripPct: num("DISCOVERY_MAX_ROUND_TRIP_PCT", 3),
    discoveryMaxRugRisk: num("DISCOVERY_MAX_RUG_RISK", 0.3),
    discoveryMaxWatch: num("DISCOVERY_MAX_WATCH", 6),
    // Movers lane: established coins (older than DISCOVERY_MAX_POOL_AGE_DAYS) that are spiking right now
    discoveryMoverMinLiquidityUsd: num("DISCOVERY_MOVER_MIN_LIQUIDITY_USD", 250_000),
    discoveryMoverMinChange1hPct: num("DISCOVERY_MOVER_MIN_CHANGE_1H_PCT", 2), // up at least this % in the last hour...
    discoveryMoverVolumeSpike: num("DISCOVERY_MOVER_VOLUME_SPIKE", 2), // ...or trading at least this many times its normal hourly volume
    discoveryMaxPump1hPct: num("DISCOVERY_MAX_PUMP_1H_PCT", 40), // up more than this in 1h = too late to chase
    discoveryEstablishedLiquidityUsd: num("DISCOVERY_ESTABLISHED_LIQUIDITY_USD", 1_000_000), // big + widely held coins get relaxed
    discoveryEstablishedHolders: num("DISCOVERY_ESTABLISHED_HOLDERS", 5_000), // contract rules (issuer upgrade/mint allowed)
    discoveryMaxChecksPerRefresh: num("DISCOVERY_MAX_CHECKS_PER_REFRESH", 4),
    // Discovered coins get their own slot(s), on top of MAX_POSITIONS, so they never block the main strategy
    discoveryMaxPositions: num("DISCOVERY_MAX_POSITIONS", 1),
    // A 1-minute coin where more than this % of the last hour's minutes had no trades is too thin to read: skip it
    discoveryMaxEmptyMinutesPct: num("DISCOVERY_MAX_EMPTY_MINUTES_PCT", 50),
    // Discovered coins (trending, new, movers) buy on their own signals even while bitcoin is below its 50-day average.
    // The main coins keep the bear-market switch (REGIME_FILTER), which the lab supports.
    discoveryIgnoreBearSwitch: bool("DISCOVERY_IGNORE_BEAR_SWITCH", true),
    // TREND lane: established BNB Chain coins outside your list that start a DAILY trend (same rules as the main coins).
    // Not lab-tested (no history for these coins), so trades are a fraction of a normal share.
    discoveryTrend: bool("DISCOVERY_TREND", true),
    discoveryTrendMinLiquidityUsd: num("DISCOVERY_TREND_MIN_LIQUIDITY_USD", 1_000_000),
    discoveryTrendMinVolume24hUsd: num("DISCOVERY_TREND_MIN_VOLUME_24H_USD", 300_000),
    discoveryTrendMinPoolAgeDays: num("DISCOVERY_TREND_MIN_POOL_AGE_DAYS", 130), // needs 120+ daily candles
    discoveryTrendMaxWatch: num("DISCOVERY_TREND_MAX_WATCH", 5),
    discoveryTrendSizeFactor: num("DISCOVERY_TREND_SIZE_FACTOR", 0.5), // × a normal share of the account

    // SCOUT: a separate agent that reads crypto news on its own timer and writes a brief the other agents use
    scout: bool("SCOUT", true),
    scoutIntervalMin: num("SCOUT_INTERVAL_MIN", 30),
    scoutModel: str("SCOUT_MODEL", "claude-haiku-5-5"), // cheap and fast: it summarises, it never trades
    scoutFeeds: str(
      "SCOUT_FEEDS",
      "https://cointelegraph.com/rss,https://decrypt.co/feed,https://cryptoslate.com/feed/,https://www.theblock.co/rss.xml", // (CoinDesk blocked Railway)
    ).split(",").map((x) => x.trim()).filter(Boolean),
    scoutMaxNewsRisk: num("SCOUT_MAX_NEWS_RISK", 0.6), // no buying a coin the Scout rates riskier than this
    scoutExitNewsRisk: num("SCOUT_EXIT_NEWS_RISK", 0.8), // a held coin rated this risky gets an exit review by the Analyst

    // Confirmation for "trend ended" sells: candles in a row closing below the 21-period average (1 = no extra wait)
    exitConfirmBars: num("EXIT_CONFIRM_BARS", 2),

    // Entry style: "trend" = breakouts & momentum (original), "pullback" = buy dips to the 21-average in an uptrend, "both"
    entryStyle: str("ENTRY_STYLE", "trend") as "trend" | "pullback" | "both" | "dip", // "dip" = dip buys only (needs DIP_BUYS=true)

    // Sentiment filter: only buy when the Fear & Greed Index is in range and enough of the coins are in uptrends
    sentimentFilter: bool("SENTIMENT_FILTER", false),
    sentimentMinFearGreed: num("SENTIMENT_MIN_FEAR_GREED", 25), // below = extreme fear: sit out
    sentimentMaxFearGreed: num("SENTIMENT_MAX_FEAR_GREED", 90), // above = extreme greed: sit out
    sentimentMinBreadthPct: num("SENTIMENT_MIN_BREADTH_PCT", 50), // % of coins above their 1h 50-average

    // Bear-market switch: only buy when bitcoin's daily close is above its 50-day average
    regimeFilter: bool("REGIME_FILTER", true),

    // Market filter: only buy when the coin AND bitcoin are above their 1-hour 50-period average
    marketFilter: bool("MARKET_FILTER", false),

    // Exits: "fixed" uses the % settings above; "atr" sizes stop/target/trailing from each coin's own volatility
    exitMode: str("EXIT_MODE", "atr") as "fixed" | "atr",
    atrStopMult: num("ATR_STOP_MULT", 2),
    atrTargetMult: num("ATR_TARGET_MULT", 8), // exit study: the old 4x (capped at 25%) sold winners that kept rising
    atrTrailMult: num("ATR_TRAIL_MULT", 3),
    atrTrailStartMult: num("ATR_TRAIL_START_MULT", 2),
    // ATR_TARGET_MULT=0 means no profit target: the trailing stop and trend exits decide.
    // Caps keep volatility-scaled exits sane: target ≤25%, trailing ≤8%, trailing start ≤15%. UNCAPPED_EXITS=true lifts them
    // (target and trailing can then follow a big trend; the stop loss stays capped at 8%).
    uncappedExits: bool("UNCAPPED_EXITS", true),

    // Economics: round-trip fees + gas must be under this fraction of the take-profit target
    maxCostVsTarget: num("MAX_COST_VS_TARGET", 0.5),

    // Live-mode wallet check (startup + hourly)
    reconcileMinUsd: num("RECONCILE_MIN_USD", 2), // ignore dust below this
    minGasUsd: num("MIN_GAS_USD", 1), // warn when the wallet's BNB for gas falls below this

    // Backtest cost assumptions, per side of each trade
    backtestFeePct: num("BACKTEST_FEE_PCT", 0.1),
    backtestSlippagePct: num("BACKTEST_SLIPPAGE_PCT", 0.05),
    backtestGasUsd: num("BACKTEST_GAS_USD", 0.03),

    // Paper trading starting balance (in quote stablecoin)
    paperStartUsd: num("PAPER_START_USD", 200),
  };

  if (cfg.approvalMode === "telegram" && (!cfg.telegramToken || !cfg.telegramChatId)) {
    throw new Error(`APPROVAL_MODE=telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID`);
  }
  if (cfg.maxTradeUsd > cfg.maxPositionUsd) throw new Error(`MAX_TRADE_USD cannot exceed MAX_POSITION_USD`);
  if (!(cfg.maxPositions >= 1 && cfg.maxPositions <= 10)) throw new Error(`MAX_POSITIONS must be 1-10`);
  if (!(cfg.cashReservePct >= 0 && cfg.cashReservePct < 50)) throw new Error(`CASH_RESERVE_PCT must be 0-49`);
  return cfg;
}

export type Config = ReturnType<typeof loadConfig>;
