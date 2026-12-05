// All settings come from environment variables (Railway "Variables" tab, or a local .env file).
// Hard limits live here and in risk.ts. The AI can never change them.
import "dotenv/config";
import type { Address } from "viem";

function str(name: string, fallback?: string): string {
  const v = process.env[name];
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

export interface ChainConfig {
  name: ChainName;
  chainId: number;
  defaultRpc: string;
  // Uniswap v3 contracts (addresses from Uniswap's official deployment docs)
  swapRouter02: Address;
  quoterV2: Address;
  nativeSymbol: string;
  // The trading pair: base = the asset we buy/sell, quote = the stablecoin we hold when flat
  base: TokenInfo;
  quote: TokenInfo;
  poolFee: number; // Uniswap fee tier in hundredths of a bip: 500 = 0.05%
  priceFeedSymbol: string; // market data symbol for candles
}

export const CHAINS: Record<ChainName, ChainConfig> = {
  base: {
    name: "base",
    chainId: 8453,
    defaultRpc: "https://mainnet.base.org",
    swapRouter02: "0x2626664c2603336E57B271c5C0b26F421741e481",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
    nativeSymbol: "ETH",
    base: { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", decimals: 18 },
    quote: { symbol: "USDC", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6 },
    poolFee: 500,
    priceFeedSymbol: "ETHUSDT",
  },
  bnb: {
    name: "bnb",
    chainId: 56,
    defaultRpc: "https://bsc-dataseed.bnbchain.org",
    swapRouter02: "0xB971eF87ede563556b2ED4b1C0b0019111Dd85d2",
    quoterV2: "0x78D78E420Da98ad378D7799bE8f4AF69033EB077",
    nativeSymbol: "BNB",
    base: { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18 },
    quote: { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18 },
    poolFee: 500,
    priceFeedSymbol: "BNBUSDT",
  },
};

export type TradingMode = "paper" | "live";
export type ApprovalMode = "telegram" | "off";
export type TokenMode = "whitelist" | "open";

export function loadConfig() {
  const chainName = str("CHAIN", "base") as ChainName;
  if (!CHAINS[chainName]) throw new Error(`CHAIN must be "base" or "bnb"`);
  const chain = CHAINS[chainName];

  const mode = str("TRADING_MODE", "paper") as TradingMode;
  if (mode !== "paper" && mode !== "live") throw new Error(`TRADING_MODE must be "paper" or "live"`);
  // Live trading needs a second, deliberate confirmation so it can't be switched on by accident.
  if (mode === "live" && str("I_UNDERSTAND_REAL_MONEY", "no") !== "yes") {
    throw new Error(`TRADING_MODE=live also requires I_UNDERSTAND_REAL_MONEY=yes`);
  }

  const approvalMode = str("APPROVAL_MODE", "telegram") as ApprovalMode;
  if (approvalMode !== "telegram" && approvalMode !== "off") throw new Error(`APPROVAL_MODE must be "telegram" or "off"`);

  const tokenMode = str("TOKEN_MODE", "whitelist") as TokenMode;
  if (tokenMode === "open") {
    throw new Error(
      `TOKEN_MODE=open is planned for Phase 2 (needs the token safety funnel: liquidity, honeypot and tax checks). Use "whitelist" for now.`,
    );
  }

  const cfg = {
    chain,
    rpcUrl: str("RPC_URL", chain.defaultRpc),
    mode,
    approvalMode,
    tokenMode,
    killSwitch: bool("KILL_SWITCH", false),

    privateKey: mode === "live" ? (str("BOT_PRIVATE_KEY") as `0x${string}`) : undefined,
    anthropicApiKey: str("ANTHROPIC_API_KEY"),
    model: str("CLAUDE_MODEL", "claude-sonnet-5-5"),
    // Exact model version your thresholds were tuned on. Empty = pin to the first version that answers.
    modelPin: process.env.CLAUDE_MODEL_PIN || null,
    maxAiFailures: num("AI_MAX_CONSECUTIVE_FAILURES", 3),
    maxTickErrors: num("MAX_CONSECUTIVE_ERRORS", 5),
    calibrationHorizonMin: num("CALIBRATION_HORIZON_MIN", 15),

    telegramToken: process.env.TELEGRAM_BOT_TOKEN || undefined,
    telegramChatId: process.env.TELEGRAM_CHAT_ID || undefined,
    approvalTimeoutSec: num("APPROVAL_TIMEOUT_SEC", 120),

    dataDir: str("DATA_DIR", "./data"),

    // Loop timing
    pollSec: num("POLL_SEC", 20), // how often code re-checks the market
    candleInterval: str("CANDLE_INTERVAL", "1m"),
    aiCooldownSec: num("AI_COOLDOWN_SEC", 300), // min gap between AI calls on non-urgent triggers

    // Hard risk limits (USD)
    maxTradeUsd: num("MAX_TRADE_USD", 50),
    maxPositionUsd: num("MAX_POSITION_USD", 100),
    dailyLossLimitUsd: num("DAILY_LOSS_LIMIT_USD", 20),
    maxTradesPerDay: num("MAX_TRADES_PER_DAY", 10),
    maxConsecutiveLosses: num("MAX_CONSECUTIVE_LOSSES", 3),
    maxSlippagePct: num("MAX_SLIPPAGE_PCT", 0.5),
    maxPriceImpactPct: num("MAX_PRICE_IMPACT_PCT", 0.5),
    tradeCooldownSec: num("TRADE_COOLDOWN_SEC", 600),
    maxGasUsd: num("MAX_GAS_USD", 1),

    // Exits handled by code alone (no AI needed)
    stopLossPct: num("STOP_LOSS_PCT", 2),
    takeProfitPct: num("TAKE_PROFIT_PCT", 4),
    trailingStopPct: num("TRAILING_STOP_PCT", 1.5),

    // Policy thresholds on the AI's answers
    minBuyConfidence: num("MIN_BUY_CONFIDENCE", 0.65),
    minSetupScore: num("MIN_SETUP_SCORE", 2),
    minSellConfidence: num("MIN_SELL_CONFIDENCE", 0.6),

    // Paper trading starting balance (in quote stablecoin)
    paperStartUsd: num("PAPER_START_USD", 500),
  };

  if (cfg.approvalMode === "telegram" && (!cfg.telegramToken || !cfg.telegramChatId)) {
    throw new Error(`APPROVAL_MODE=telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID`);
  }
  if (cfg.maxTradeUsd > cfg.maxPositionUsd) throw new Error(`MAX_TRADE_USD cannot exceed MAX_POSITION_USD`);
  return cfg;
}

export type Config = ReturnType<typeof loadConfig>;
