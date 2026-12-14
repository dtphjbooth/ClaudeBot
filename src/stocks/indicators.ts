// Roan's "Desk Signal" indicator, in code (his Pine Script brief, line by line):
//   TREND    EMA ribbon of 8, 21, 50 and 200: bullish when stacked 8 > 21 > 50 > 200, bearish when stacked the other way
//   SIGNALS  BUY when price closes above the 20-bar high, volume is 1.5x its 20-bar average and RSI(14) is above 50;
//            SELL on the exact opposite (close below the 20-bar low, volume 1.5x, RSI below 50)
//   ZONES    the last confirmed swing high and swing low
//   FILTER   no signals when ATR(14) is in its top 10% of the last 100 bars
// Plus what the Chart Analyst reads: daily and 4-hour trend, support/resistance, RSI, 50/200-day averages, volume vs 20-day average.
import type { Bar } from "./alpaca.js";

export interface Series {
  bars: Bar[];
  ema8: number[];
  ema21: number[];
  ema50: number[];
  ema200: number[];
  sma50: number[];
  sma200: number[];
  rsi14: number[];
  atr14: number[];
  high20: number[]; // highest high of the 20 bars before this one
  low20: number[]; // lowest low of the 20 bars before this one
  vol20: number[]; // average volume of the 20 bars before this one
  atrTop10: boolean[]; // ATR(14) in its top 10% of the last 100 bars
  buy: boolean[];
  sell: boolean[];
}

const emaS = (xs: number[], p: number) => {
  const k = 2 / (p + 1), out: number[] = [];
  xs.forEach((x, i) => out.push(i === 0 ? x : x * k + out[i - 1] * (1 - k)));
  return out;
};
const smaS = (xs: number[], p: number) => {
  const out: number[] = [];
  let sum = 0;
  xs.forEach((x, i) => {
    sum += x;
    if (i >= p) sum -= xs[i - p];
    out.push(i >= p - 1 ? sum / p : NaN);
  });
  return out;
};

export function buildSeries(bars: Bar[]): Series {
  const n = bars.length, c = bars.map((b) => b.c);
  const rsi14 = new Array<number>(n).fill(NaN), atr14 = new Array<number>(n).fill(NaN);
  let ag = 0, al = 0, tr = 0;
  for (let i = 1; i < n; i++) {
    const ch = c[i] - c[i - 1];
    const t = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - c[i - 1]), Math.abs(bars[i].l - c[i - 1]));
    if (i <= 14) {
      ag += Math.max(ch, 0) / 14;
      al += Math.max(-ch, 0) / 14;
      tr += t / 14;
    } else {
      // Wilder's smoothing, as TradingView's ta.rsi / ta.atr
      ag = (ag * 13 + Math.max(ch, 0)) / 14;
      al = (al * 13 + Math.max(-ch, 0)) / 14;
      tr = (tr * 13 + t) / 14;
    }
    if (i >= 14) {
      rsi14[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
      atr14[i] = tr;
    }
  }
  const high20: number[] = [], low20: number[] = [], vol20: number[] = [], atrTop10: boolean[] = [];
  for (let i = 0; i < n; i++) {
    if (i < 20) {
      high20.push(NaN);
      low20.push(NaN);
      vol20.push(NaN);
    } else {
      let hi = -Infinity, lo = Infinity, vs = 0;
      for (let j = i - 20; j < i; j++) {
        hi = Math.max(hi, bars[j].h);
        lo = Math.min(lo, bars[j].l);
        vs += bars[j].v;
      }
      high20.push(hi);
      low20.push(lo);
      vol20.push(vs / 20);
    }
    // FILTER: today's ATR ranks in the top 10% of the last 100 bars (needs a full 100-bar window)
    if (i < 113 || !Number.isFinite(atr14[i])) atrTop10.push(true); // not enough history: no signals
    else {
      let below = 0;
      for (let j = i - 99; j <= i; j++) if (atr14[j] < atr14[i]) below++;
      atrTop10.push(below >= 90);
    }
  }
  const s: Series = {
    bars,
    ema8: emaS(c, 8),
    ema21: emaS(c, 21),
    ema50: emaS(c, 50),
    ema200: emaS(c, 200),
    sma50: smaS(c, 50),
    sma200: smaS(c, 200),
    rsi14,
    atr14,
    high20,
    low20,
    vol20,
    atrTop10,
    buy: [],
    sell: [],
  };
  for (let i = 0; i < n; i++) {
    const volOk = bars[i].v >= 1.5 * vol20[i];
    s.buy.push(!atrTop10[i] && c[i] > high20[i] && volOk && rsi14[i] > 50);
    s.sell.push(!atrTop10[i] && c[i] < low20[i] && volOk && rsi14[i] < 50);
  }
  return s;
}

export const ribbon = (s: Series, i: number): "bullish" | "bearish" | "mixed" =>
  s.ema8[i] > s.ema21[i] && s.ema21[i] > s.ema50[i] && s.ema50[i] > s.ema200[i]
    ? "bullish"
    : s.ema8[i] < s.ema21[i] && s.ema21[i] < s.ema50[i] && s.ema50[i] < s.ema200[i]
      ? "bearish"
      : "mixed";

// ZONES: last confirmed swing high and low (a bar higher/lower than the 5 bars on each side)
export function swings(bars: Bar[], upTo: number, side = 5): { swingHigh: number | null; swingLow: number | null } {
  let swingHigh: number | null = null, swingLow: number | null = null;
  for (let i = upTo - side; i >= side && (swingHigh === null || swingLow === null); i--) {
    const win = bars.slice(i - side, i + side + 1);
    if (swingHigh === null && bars[i].h === Math.max(...win.map((b) => b.h))) swingHigh = bars[i].h;
    if (swingLow === null && bars[i].l === Math.min(...win.map((b) => b.l))) swingLow = bars[i].l;
  }
  return { swingHigh, swingLow };
}

const r2 = (x: number) => (Number.isFinite(x) ? Math.round(x * 100) / 100 : null);

// What the Chart Analyst sees for one ticker: computed by code, judged by Claude
export function chartFacts(daily: Bar[], h4: Bar[] | undefined) {
  const s = buildSeries(daily);
  const i = daily.length - 1;
  if (i < 220) return { ok: false as const, reason: `only ${daily.length} daily bars (needs about 220 for the 200-day average)` };
  const b = daily[i];
  const z = swings(daily, i);
  const lastBuy = s.buy.lastIndexOf(true), lastSell = s.sell.lastIndexOf(true);
  let h4Trend: string = "no 4-hour data";
  if (h4 && h4.length > 210) {
    const s4 = buildSeries(h4);
    const k = h4.length - 1;
    h4Trend = `${ribbon(s4, k)} ribbon, close ${h4[k].c > s4.ema50[k] ? "above" : "below"} the 4h 50-EMA, 4h RSI ${r2(s4.rsi14[k])}`;
  }
  return {
    ok: true as const,
    as_of: new Date(b.t).toISOString().slice(0, 10),
    close: r2(b.c),
    daily_trend: `${ribbon(s, i)} ribbon; close ${b.c > s.sma50[i] ? "above" : "below"} the 50-day and ${b.c > s.sma200[i] ? "above" : "below"} the 200-day average`,
    four_hour_trend: h4Trend,
    sma50: r2(s.sma50[i]),
    sma200: r2(s.sma200[i]),
    rsi14: r2(s.rsi14[i]),
    atr14: r2(s.atr14[i]),
    atr_pct_of_price: r2((s.atr14[i] / b.c) * 100),
    volume_vs_20day_avg: r2(b.v / s.vol20[i]),
    resistance_20day_high: r2(s.high20[i]),
    // The level the next session must break for a Desk Signal BUY: the highest high of the last 20 completed days
    // (including the latest). The Strategist's entry, the Trader's trigger and the backtest all use this same level.
    breakout_level: r2(Math.max(...daily.slice(-20).map((x) => x.h))),
    support_20day_low: r2(s.low20[i]),
    last_swing_high: r2(z.swingHigh ?? NaN),
    last_swing_low: r2(z.swingLow ?? NaN),
    desk_signal_today: s.buy[i] ? "BUY" : s.sell[i] ? "SELL" : "none",
    desk_signal_last_buy: lastBuy >= 0 ? `${i - lastBuy} bars ago` : "none in history",
    desk_signal_last_sell: lastSell >= 0 ? `${i - lastSell} bars ago` : "none in history",
    volatility_filter_on: s.atrTop10[i],
    change_5d_pct: r2(((b.c - daily[i - 5].c) / daily[i - 5].c) * 100),
    change_20d_pct: r2(((b.c - daily[i - 20].c) / daily[i - 20].c) * 100),
  };
}
