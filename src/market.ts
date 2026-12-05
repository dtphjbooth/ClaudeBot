// SCOUT: pulls candles and turns them into a compact snapshot of numbers.
// All maths happens here in code. The AI only ever sees the finished numbers.

export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

// Binance's public market-data mirror: free, no key, no account needed. Used only as a price/volume feed.
const FEED = "https://data-api.binance.vision/api/v3/klines";

export async function fetchCandles(symbol: string, interval: string, limit = 300): Promise<Candle[]> {
  const url = `${FEED}?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&limit=${limit}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Candle feed returned ${res.status}`);
  const raw = (await res.json()) as unknown[][];
  const candles = raw.map((k) => ({
    openTime: Number(k[0]),
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: Number(k[6]),
  }));
  // Drop the still-forming candle so every number uses only completed data.
  const now = Date.now();
  return candles.filter((c) => c.closeTime < now);
}

export function ema(values: number[], period: number): number[] {
  const k = 2 / (period + 1);
  const out: number[] = [];
  let prev = values[0];
  for (const v of values) {
    prev = v * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

export function rsi(closes: number[], period = 14): number {
  if (closes.length <= period) return NaN;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

export function atr(candles: Candle[], period = 14): number {
  if (candles.length <= period) return NaN;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1].close;
    trs.push(Math.max(c.high - c.low, Math.abs(c.high - p), Math.abs(c.low - p)));
  }
  const recent = trs.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

export const pct = (a: number, b: number) => ((a - b) / b) * 100;
export const round = (n: number, dp = 3) => Math.round(n * 10 ** dp) / 10 ** dp;

export interface Snapshot {
  symbol: string;
  time: string;
  price: number;
  return_1bar_pct: number; // the latest candle's change: > 0 means it closed up
  return_5bars_pct: number;
  return_15bars_pct: number;
  return_60bars_pct: number;
  ema_9: number;
  ema_21: number;
  ema_55: number;
  ema_stack: "bullish" | "bearish" | "mixed";
  bars_below_ema21: number; // consecutive closed candles (up to 5) closing below the 21-period average
  touched_ema21_3bars: boolean; // any of the last 3 candles' lows reached the 21-period average (a pullback)
  rsi_14: number;
  atr_14_pct: number; // volatility as % of price
  atr_percentile_100: number; // 0-100, how hot volatility is now vs the last 100 bars
  atr_percentile_before_bar: number; // same, measured up to the bar before the latest (was it already chaotic?)
  volume_vs_20bar_avg: number; // 1.0 = normal
  high_20bar: number;
  low_20bar: number;
  dist_to_20bar_high_pct: number;
  dist_to_20bar_low_pct: number;
  data_age_sec: number;
  live_price?: number; // current price (the indicators above use the last COMPLETED candle; stops and safety checks use this)
  // Bigger-picture direction (set when the market filter is used): close above the 50-period EMA on 1-hour candles
  coin_1h_uptrend?: boolean;
  btc_1h_uptrend?: boolean;
  btc_daily_uptrend?: boolean; // bitcoin's last completed daily close above its 50-day average (bull/bear switch)
  // Market sentiment (set when available): Crypto Fear & Greed Index (alternative.me, 0-100, daily)
  // and breadth = % of the bot's coins above their 1-hour 50-period average
  fear_greed?: number;
  market_breadth_pct?: number;
}

export function buildSnapshot(symbol: string, candles: Candle[]): Snapshot {
  if (candles.length < 120) throw new Error(`Need at least 120 candles, got ${candles.length}`);
  const closes = candles.map((c) => c.close);
  const last = candles[candles.length - 1];
  const price = last.close;
  const e9 = ema(closes, 9).at(-1)!;
  const e21Series = ema(closes, 21);
  const e21 = e21Series.at(-1)!;
  let below = 0;
  for (let k = closes.length - 1; k >= 0 && below < 5 && closes[k] < e21Series[k]; k--) below++;
  let touched = false;
  for (let k = candles.length - 3; k < candles.length; k++) if (candles[k].low <= e21Series[k]) touched = true;
  const e55 = ema(closes, 55).at(-1)!;
  const prev20 = candles.slice(-21, -1); // the 20 bars before the latest
  const high20 = Math.max(...prev20.map((c) => c.high));
  const low20 = Math.min(...prev20.map((c) => c.low));
  const avgVol20 = prev20.reduce((a, c) => a + c.volume, 0) / prev20.length;

  // ATR percentile: where current volatility sits within the last 100 bars
  const atrSeries: number[] = [];
  for (let i = candles.length - 100; i < candles.length; i++) atrSeries.push(atr(candles.slice(0, i + 1)));
  const curAtr = atrSeries.at(-1)!;
  const atrPctile = (atrSeries.filter((a) => a <= curAtr).length / atrSeries.length) * 100;
  const prevSeries = atrSeries.slice(0, -1);
  const prevAtr = prevSeries.at(-1)!;
  const prevPctile = (prevSeries.filter((a) => a <= prevAtr).length / prevSeries.length) * 100;

  return {
    symbol,
    time: new Date(last.closeTime).toISOString(),
    price: round(price, 4),
    return_1bar_pct: round(pct(price, closes.at(-2)!)),
    return_5bars_pct: round(pct(price, closes.at(-6)!)),
    return_15bars_pct: round(pct(price, closes.at(-16)!)),
    return_60bars_pct: round(pct(price, closes.at(-61)!)),
    ema_9: round(e9, 4),
    ema_21: round(e21, 4),
    ema_55: round(e55, 4),
    ema_stack: e9 > e21 && e21 > e55 ? "bullish" : e9 < e21 && e21 < e55 ? "bearish" : "mixed",
    bars_below_ema21: below,
    touched_ema21_3bars: touched,
    rsi_14: round(rsi(closes), 1),
    atr_14_pct: round((curAtr / price) * 100),
    atr_percentile_100: round(atrPctile, 0),
    atr_percentile_before_bar: round(prevPctile, 0),
    volume_vs_20bar_avg: round(avgVol20 > 0 ? last.volume / avgVol20 : 0, 2),
    high_20bar: round(high20, 4),
    low_20bar: round(low20, 4),
    dist_to_20bar_high_pct: round(pct(price, high20)),
    dist_to_20bar_low_pct: round(pct(price, low20)),
    data_age_sec: Math.round((Date.now() - last.closeTime) / 1000),
  };
}

// For the market filter: is the latest completed 1-hour close above its 50-period EMA?
export function uptrend1h(hourly: Candle[]): boolean | undefined {
  if (hourly.length < 60) return undefined;
  const closes = hourly.map((c) => c.close);
  return closes[closes.length - 1] > ema(closes, 50)[closes.length - 1];
}

// Crypto Fear & Greed Index by alternative.me (daily). Returns [{t: ms, v: 0-100}], oldest first.
export async function fetchFearGreed(limit = 0): Promise<{ t: number; v: number }[]> {
  const res = await fetch(`https://api.alternative.me/fng/?limit=${limit}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Fear & Greed ${res.status}`);
  const j = (await res.json()) as { data?: { value: string; timestamp: string }[] };
  return (j.data ?? []).map((d) => ({ t: Number(d.timestamp) * 1000, v: Number(d.value) })).filter((d) => Number.isFinite(d.v)).sort((a, b) => a.t - b.t);
}

// Bear-market switch: is bitcoin's latest COMPLETED daily close above its 50-day EMA?
export function uptrendDaily(daily: Candle[]): boolean | undefined {
  const done = daily.filter((c) => c.closeTime < Date.now());
  if (done.length < 60) return undefined;
  const closes = done.map((c) => c.close);
  return closes[closes.length - 1] > ema(closes, 50)[closes.length - 1];
}

// Current prices for several symbols in one call (the latest trade, not the last completed candle)
export async function fetchLivePrices(symbols: string[]): Promise<Record<string, number>> {
  if (!symbols.length) return {};
  const url = `https://data-api.binance.vision/api/v3/ticker/price?symbols=${encodeURIComponent(JSON.stringify(symbols))}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`live prices ${res.status}`);
  const rows = (await res.json()) as { symbol: string; price: string }[];
  return Object.fromEntries(rows.map((r) => [r.symbol, Number(r.price)]));
}
