// COIN DISCOVERY (TOKEN_MODE=discover): finds new coins on BNB Chain and filters out the dangerous ones
// before any AI call. Kiyoro's funnel: cheapest checks first, facts in code before judgments,
// every rejection logged with the check that fired, and rejected coins benched for a time set by the reason.
//
//   1. Discover   GeckoTerminal new, trending and top pools on BNB Chain    (every DISCOVERY_INTERVAL_MIN)
//   2. Free cut   two lanes, using data already in hand:
//                 NEW coins (3h to 30 days old): liquidity, volume, buyers/sellers
//                 MOVERS (older coins): bigger liquidity, and must be spiking now (price up or volume surge)
//   3. Facts      GoPlus contract flags + holders, honeypot.is buy/sell sim (one call each)
//   4. Pool math  PancakeSwap v3 route exists, price matches, round trip    (on-chain quotes)
//                 TREND (DISCOVERY_TREND): big, long-established coins outside your list (deep liquidity, 130+ days)
//                 that are checked on DAILY candles with the main strategy's own rules
//                 Coins the Scout agent suggests from the news are looked up on BNB Chain and join the same lanes
//   5. Watch      survivors get candles (1-minute for new/mover, daily for trend) and go through the normal
//                 triggers -> AI (+ rug question) -> risk. Discovered coins use their own slot(s) (DISCOVERY_MAX_POSITIONS)
import type { Asset, Config, TokenInfo } from "./config.js";
import type { Candle } from "./market.js";
import type { Executor } from "./executor.js";
import type { Store } from "./state.js";

const GT = "https://api.geckoterminal.com/api/v2";
const FOREVER = -1;

export interface TokenFacts {
  lane: "new" | "mover" | "trend"; // a young coin, an established coin that's spiking, or a big coin checked for a daily trend
  scoutTip?: string; // why the Scout agent suggested it (from the news)
  liquidityUsd: number;
  poolAgeHours: number;
  volume1hUsd: number;
  volume24hUsd: number;
  volumeSpike: number; // last hour's volume vs its 24h hourly average (1 = normal)
  buyers1h: number;
  sellers1h: number;
  priceChange1hPct: number;
  priceChange24hPct: number;
  holderCount: number | null;
  topHolderPct: number | null; // largest wallet (not a contract or locked), % of supply
  top10HolderPct: number | null;
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  honeypotRisk: string | null; // honeypot.is summary
  roundTripLossPct: number | null; // buy then sell straight back, on-chain quotes
}

export interface Watched {
  asset: Asset;
  pool: string;
  facts: TokenFacts;
  addedAt: number;
  candles?: Candle[];
  candlesAt?: number;
}

interface PoolInfo {
  pool: string;
  token: TokenInfo & { name: string };
  priceUsd: number;
  facts: TokenFacts;
}

export class Discovery {
  watch = new Map<string, Watched>(); // by token address (lowercase)
  rejections: { time: string; token: string; reason: string }[] = [];
  lastRefreshAt = 0;
  lastRefreshNote = "not run yet";
  private lastGtCall = 0;
  private lastWideScanAt = 0;
  private scoutLookups = new Map<string, number>(); // symbol -> when it was last looked up

  constructor(
    private cfg: Config,
    private exec: Executor,
    private store: Store,
    private scoutTips: () => { symbol: string; why: string }[] = () => [],
  ) {}

  private known(addr: string) {
    const a = addr.toLowerCase();
    const c = this.cfg.chain;
    return (
      a === c.quote.address.toLowerCase() ||
      a === c.wrappedNative.address.toLowerCase() ||
      KNOWN_STABLES.has(a) ||
      Object.values(c.assets).some((x) => x.address.toLowerCase() === a)
    );
  }

  // GeckoTerminal allows about 30 calls a minute for free: keep at least 2.5s between calls
  private async gt(path: string): Promise<any> {
    const wait = this.lastGtCall + 2500 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    this.lastGtCall = Date.now();
    const res = await fetch(GT + path, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`GeckoTerminal ${res.status} on ${path.split("?")[0]}`);
    return res.json();
  }

  private bench(addr: string, label: string, reason: string, hours: number) {
    const b = this.store.state.bench;
    b[addr.toLowerCase()] = { until: hours === FOREVER ? FOREVER : Date.now() + hours * 3_600_000, reason };
    this.rejections.unshift({ time: new Date().toISOString(), token: label, reason });
    this.rejections = this.rejections.slice(0, 40);
    this.store.journal({ event: "discovery_reject", token: label, address: addr, reason, benchHours: hours });
    this.watch.delete(addr.toLowerCase());
  }

  // Expired entries are dropped, and the permanent ones capped at the newest 3,000 (thousands of junk tokens a week)
  pruneBench() {
    const b = this.store.state.bench;
    for (const [k, v] of Object.entries(b)) if (v.until !== FOREVER && v.until < Date.now()) delete b[k];
    const forever = Object.keys(b).filter((k) => b[k].until === FOREVER);
    for (const k of forever.slice(0, Math.max(0, forever.length - 3000))) delete b[k];
  }

  private benched(addr: string) {
    const e = this.store.state.bench[addr.toLowerCase()];
    if (!e) return false;
    if (e.until !== FOREVER && e.until < Date.now()) {
      delete this.store.state.bench[addr.toLowerCase()];
      return false;
    }
    return true;
  }

  // ---------- 1 + 2: discover and free cut ----------
  async refresh(nativeUsd: number) {
    if (Date.now() - this.lastRefreshAt < this.cfg.discoveryIntervalMin * 60_000) return;
    this.lastRefreshAt = Date.now();
    this.pruneBench();
    const pools: PoolInfo[] = [];
    const paths = [
      "/networks/bsc/new_pools?include=base_token,quote_token,dex",
      "/networks/bsc/trending_pools?include=base_token,quote_token,dex",
      "/networks/bsc/pools?include=base_token,quote_token,dex", // top pools: where established coins show up
    ];
    // The top-pools page is mostly coins already on your list, so the trend lane saw almost nothing.
    // Once an hour, also read the busiest pools by 24h volume, several pages deep, to find established coins outside the list.
    if (this.cfg.discoveryTrend && Date.now() - this.lastWideScanAt > 60 * 60_000) {
      this.lastWideScanAt = Date.now();
      for (let page = 1; page <= 4; page++) paths.push(`/networks/bsc/pools?include=base_token,quote_token,dex&sort=h24_volume_usd_desc&page=${page}`);
    }
    for (const path of paths) {
      try {
        const j = await this.gt(path);
        pools.push(...parsePools(j, (a) => this.known(a)));
      } catch (e) {
        this.store.journal({ event: "data_error", feed: "geckoterminal", error: (e as Error).message });
      }
    }
    // Coins the Scout suggested from the news: look each up on BNB Chain (at most 3 per refresh, each at most every 6h)
    const tips = this.scoutTips().filter((t) => Date.now() - (this.scoutLookups.get(t.symbol) ?? 0) > 6 * 3_600_000).slice(0, 3);
    for (const t of tips) {
      this.scoutLookups.set(t.symbol, Date.now());
      try {
        const j = await this.gt(`/search/pools?query=${encodeURIComponent(t.symbol)}&network=bsc&include=base_token,quote_token,dex`);
        const found = parsePools(j, (a) => this.known(a)).filter((p) => p.token.symbol.toUpperCase() === t.symbol);
        for (const p of found) p.facts.scoutTip = t.why;
        pools.push(...found);
        this.store.journal({ event: "scout_lookup", symbol: t.symbol, pools: found.length });
      } catch (e) {
        this.store.journal({ event: "data_error", feed: "geckoterminal search", error: (e as Error).message });
      }
    }
    // De-duplicate by token, keep the most liquid pool
    const byToken = new Map<string, PoolInfo>();
    for (const p of pools) {
      const k = p.token.address.toLowerCase();
      const tip = byToken.get(k)?.facts.scoutTip ?? p.facts.scoutTip;
      if (!byToken.has(k) || byToken.get(k)!.facts.liquidityUsd < p.facts.liquidityUsd) byToken.set(k, p);
      if (tip) byToken.get(k)!.facts.scoutTip = tip;
    }

    const c = this.cfg;
    let checked = 0;
    const survivors: PoolInfo[] = [];
    for (const p of byToken.values()) {
      const addr = p.token.address.toLowerCase();
      if (this.watch.has(addr) || this.benched(addr)) continue;
      const label = `${p.token.symbol} (${addr.slice(0, 8)}…)`;
      const f = p.facts;
      checked++;
      // Free cut: facts already in hand. Short benches, because these can change.
      const spiking = f.priceChange1hPct >= c.discoveryMoverMinChange1hPct || f.volumeSpike >= c.discoveryMoverVolumeSpike;
      const trendCandidate =
        c.discoveryTrend &&
        f.poolAgeHours >= c.discoveryTrendMinPoolAgeDays * 24 &&
        f.liquidityUsd >= c.discoveryTrendMinLiquidityUsd &&
        f.volume24hUsd >= c.discoveryTrendMinVolume24hUsd;
      f.lane = f.poolAgeHours <= c.discoveryMaxPoolAgeDays * 24 ? "new" : spiking || !trendCandidate ? "mover" : "trend";
      if (f.lane === "trend") {
        // Big established coin: the daily-trend rules decide later; here just the basics
        if (f.buyers1h >= c.discoveryMinTraders1h && f.buyers1h / Math.max(f.sellers1h, 1) > 8)
          this.bench(addr, label, `almost nobody selling (${f.buyers1h} buyers / ${f.sellers1h} sellers): honeypot pattern`, 24);
        else if (f.priceChange24hPct < -15) this.bench(addr, label, `falling hard (${f.priceChange24hPct}% in 24h)`, 12);
        else survivors.push(p);
        continue;
      }
      const minLiq = f.lane === "mover" ? c.discoveryMoverMinLiquidityUsd : c.discoveryMinLiquidityUsd;
      if (f.lane === "new" && f.poolAgeHours < c.discoveryMinPoolAgeHours) this.bench(addr, label, `too new (${f.poolAgeHours.toFixed(1)}h old)`, 1);
      else if (f.liquidityUsd < minLiq) this.bench(addr, label, `liquidity $${Math.round(f.liquidityUsd)} < $${minLiq}`, 2);
      else if (f.volume1hUsd < c.discoveryMinVolume1hUsd) this.bench(addr, label, `1h volume $${Math.round(f.volume1hUsd)} < $${c.discoveryMinVolume1hUsd}`, 1);
      else if (f.lane === "mover" && !spiking)
        this.bench(addr, label, `established coin, not moving (1h ${f.priceChange1hPct}%, volume ${f.volumeSpike}x normal)`, 0.5);
      else if (f.buyers1h >= c.discoveryMinTraders1h && f.buyers1h / Math.max(f.sellers1h, 1) > 8)
        this.bench(addr, label, `almost nobody selling (${f.buyers1h} buyers / ${f.sellers1h} sellers): honeypot pattern`, 24);
      else if (f.buyers1h < c.discoveryMinTraders1h || f.sellers1h < c.discoveryMinTraders1h)
        this.bench(addr, label, `too few traders (1h: ${f.buyers1h} buyers / ${f.sellers1h} sellers)`, 1);
      else if (f.priceChange1hPct < -30) this.bench(addr, label, `crashing (${f.priceChange1hPct}% in 1h)`, 6);
      else if (f.priceChange1hPct > c.discoveryMaxPump1hPct) this.bench(addr, label, `already pumped ${f.priceChange1hPct}% in 1h: too late to chase`, 3);
      else survivors.push(p);
    }

    // ---------- 3 + 4: safety checks for the best few ----------
    // Rank: fresh volume surges and real buying first
    const rank = (p: PoolInfo) => p.facts.volume1hUsd * Math.max(1, p.facts.volumeSpike) * (1 + Math.max(0, p.facts.priceChange1hPct) / 20);
    survivors.sort((a, b) => rank(b) - rank(a));
    let added = 0;
    const fast = survivors.filter((p) => p.facts.lane !== "trend");
    const fastWatched = () => [...this.watch.values()].filter((w) => w.facts.lane !== "trend").length;
    for (const p of fast.slice(0, c.discoveryMaxChecksPerRefresh)) {
      if (fastWatched() >= c.discoveryMaxWatch) break;
      if (await this.safetyCheck(p, nativeUsd)) added++;
    }
    // Trend lane: Scout tips first, then the deepest, busiest pools
    const trend = survivors
      .filter((p) => p.facts.lane === "trend")
      .sort((a, b) => Number(!!b.facts.scoutTip) - Number(!!a.facts.scoutTip) || b.facts.volume24hUsd - a.facts.volume24hUsd);
    const trendWatched = () => [...this.watch.values()].filter((w) => w.facts.lane === "trend").length;
    for (const p of trend.slice(0, c.discoveryMaxChecksPerRefresh)) {
      if (trendWatched() >= c.discoveryTrendMaxWatch) break;
      if (await this.safetyCheck(p, nativeUsd)) added++;
    }
    // Drop watched coins that have been around too long without a trade
    for (const [k, w] of this.watch) {
      // A spike that hasn't triggered within 2h has probably passed; a daily trend gets a day, then a day's rest
      const maxAgeH = w.facts.lane === "mover" ? 2 : w.facts.lane === "trend" ? 24 : 6;
      if (Date.now() - w.addedAt > maxAgeH * 3_600_000) {
        if (w.facts.lane === "trend") this.bench(w.asset.address, w.asset.name, "watched for a day, no daily trend signal", 24);
        else this.watch.delete(k);
      }
    }
    this.store.save();
    const movers = survivors.filter((p) => p.facts.lane === "mover").length, trends = survivors.filter((p) => p.facts.lane === "trend").length;
    this.lastRefreshNote = `${byToken.size} coins seen${tips.length ? ` (incl. Scout tips: ${tips.map((t) => t.symbol).join(", ")})` : ""}, ${checked} checked, ${survivors.length} passed the free cut (${survivors.length - movers - trends} new, ${movers} movers, ${trends} trend), ${added} added to watch`;
    this.store.journal({ event: "discovery_refresh", note: this.lastRefreshNote, watching: [...this.watch.values()].map((w) => w.asset.name) });
  }

  private async safetyCheck(p: PoolInfo, nativeUsd: number): Promise<boolean> {
    const c = this.cfg;
    const addr = p.token.address.toLowerCase();
    const label = `${p.token.symbol} (${addr.slice(0, 8)}…)`;
    const f = p.facts;

    // GoPlus: contract flags and holders. No answer = no trade.
    let g: any;
    try {
      const res = await fetch(`https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=${addr}`, { signal: AbortSignal.timeout(15_000) });
      const j: any = await res.json();
      g = j?.result?.[addr];
      if (!g) throw new Error(j?.message || "no result");
    } catch (e) {
      this.bench(addr, label, `security check unavailable (${(e as Error).message.slice(0, 60)})`, 1);
      return false;
    }
    const flag = (k: string) => g[k] === "1";
    // Facts that never change: banned for good
    if (flag("is_honeypot")) return this.bench(addr, label, "honeypot (GoPlus)", FOREVER), false;
    if (flag("cannot_sell_all")) return this.bench(addr, label, "can't sell all tokens", FOREVER), false;
    if (g.is_open_source !== "1") return this.bench(addr, label, "contract source not verified", FOREVER), false;
    // Established, widely held coins (bridged and big-project tokens) are often upgradeable or mintable by their issuer.
    // For those, only the features that let an owner trap or rob holders are deal-breakers.
    const holdersNow = g.holder_count ? Number(g.holder_count) : 0;
    const established = f.lane !== "new" && f.liquidityUsd >= c.discoveryEstablishedLiquidityUsd && holdersNow >= c.discoveryEstablishedHolders;
    const alwaysBad = [
      ["owner_change_balance", "owner can change balances"],
      ["hidden_owner", "hidden owner"],
      ["selfdestruct", "can self-destruct"],
      ["slippage_modifiable", "owner can change the tax"],
      ["can_take_back_ownership", "ownership can be taken back"],
      ["trading_cooldown", "trading cooldown"],
    ] as const;
    const badIfSmall = [
      ["is_proxy", "upgradeable contract (rules can change)"],
      ["is_mintable", "owner can mint more tokens"],
      ["transfer_pausable", "owner can pause transfers"],
      ["is_blacklisted", "has a blacklist"],
    ] as const;
    for (const [k, why] of [...alwaysBad, ...(established ? [] : badIfSmall)]) {
      if (flag(k)) return this.bench(addr, label, why, f.lane !== "new" ? 24 : FOREVER), false;
    }
    const buyTax = g.buy_tax === "" || g.buy_tax == null ? null : Number(g.buy_tax) * 100;
    const sellTax = g.sell_tax === "" || g.sell_tax == null ? null : Number(g.sell_tax) * 100;
    if (buyTax == null || sellTax == null) return this.bench(addr, label, "tax unknown", 24), false;
    if (buyTax > c.discoveryMaxTaxPct || sellTax > c.discoveryMaxTaxPct)
      return this.bench(addr, label, `tax too high (buy ${buyTax.toFixed(1)}% / sell ${sellTax.toFixed(1)}%)`, FOREVER), false;
    const holderCount = g.holder_count ? Number(g.holder_count) : null;
    if (holderCount == null || holderCount < c.discoveryMinHolders) return this.bench(addr, label, `only ${holderCount ?? "?"} holders`, 3), false;
    const wallets = (g.holders ?? []).filter((h: any) => h.is_contract !== "1" && h.is_locked !== "1");
    const pcts = wallets.map((h: any) => Number(h.percent) * 100);
    const topHolderPct = pcts.length ? Math.max(...pcts) : 0;
    const top10HolderPct = pcts.reduce((a: number, b: number) => a + b, 0);
    if (topHolderPct > c.discoveryMaxTopHolderPct) return this.bench(addr, label, `one wallet holds ${topHolderPct.toFixed(1)}%`, 24), false;
    if (top10HolderPct > c.discoveryMaxTop10Pct) return this.bench(addr, label, `top wallets hold ${top10HolderPct.toFixed(1)}%`, 24), false;

    // honeypot.is: simulates a real buy and sell. A failure to reach it is not a pass on its own (GoPlus already passed).
    let honeypotRisk: string | null = null;
    try {
      const res = await fetch(`https://api.honeypot.is/v2/IsHoneypot?address=${addr}&chainID=56`, { signal: AbortSignal.timeout(15_000) });
      const h: any = await res.json();
      if (h?.honeypotResult?.isHoneypot === true) return this.bench(addr, label, `honeypot (simulation: ${h.honeypotResult.honeypotReason ?? "sell fails"})`, FOREVER), false;
      honeypotRisk = h?.summary?.risk ?? null;
      if (honeypotRisk && ["high", "very_high", "honeypot"].includes(honeypotRisk)) return this.bench(addr, label, `honeypot.is risk: ${honeypotRisk}`, FOREVER), false;
    } catch {
      honeypotRisk = "unavailable";
    }

    // Pool math: a PancakeSwap v3 route must exist, agree with the market price, and not eat too much on a round trip
    // Trend-lane coins are read on daily candles ("gtd:"), the others on 1-minute candles ("gt:")
    const asset: Asset = { ...p.token, name: `${p.token.symbol.slice(0, 10)}·${addr.slice(2, 6)}`, feedSymbol: `${f.lane === "trend" ? "gtd" : "gt"}:${p.pool}`, discovered: true };
    const testUsd = f.lane === "trend" ? Math.max(c.discoveryMaxTradeUsd, 100) : c.discoveryMaxTradeUsd;
    let roundTripLossPct: number;
    try {
      const buy = await this.exec.quote(asset, "buy", testUsd, nativeUsd);
      const off = Math.abs(buy.price - p.priceUsd) / p.priceUsd;
      if (off > 0.05) return this.bench(addr, label, `on-chain price ${(off * 100).toFixed(1)}% away from market`, 2), false;
      const coins = Number(buy.amountOut) / 10 ** asset.decimals;
      const sell = await this.exec.quote(asset, "sell", coins * 0.999, nativeUsd);
      roundTripLossPct = (1 - sell.usdValue / testUsd) * 100;
      if (roundTripLossPct > c.discoveryMaxRoundTripPct) return this.bench(addr, label, `round trip loses ${roundTripLossPct.toFixed(1)}%`, 6), false;
    } catch (e) {
      return this.bench(addr, label, `no usable PancakeSwap v3 route (${(e as Error).message.slice(0, 50)})`, 12), false;
    }

    const facts: TokenFacts = { ...f, holderCount, topHolderPct: +topHolderPct.toFixed(1), top10HolderPct: +top10HolderPct.toFixed(1), buyTaxPct: buyTax, sellTaxPct: sellTax, honeypotRisk, roundTripLossPct: +roundTripLossPct.toFixed(2) };
    this.watch.set(addr, { asset, pool: p.pool, facts, addedAt: Date.now() });
    this.store.journal({ event: "discovery_watch", token: asset.name, address: addr, facts });
    return true;
  }

  // ---------- 5: candles for a watched or held coin ----------
  private heldCandles = new Map<string, { at: number; candles: Candle[] }>(); // for held coins no longer on the watchlist
  async candles(pool: string, cacheSec: number, timeframe: "minute" | "day" = "minute"): Promise<Candle[]> {
    const w = [...this.watch.values()].find((x) => x.pool === pool);
    if (w?.candles && w.candlesAt && Date.now() - w.candlesAt < cacheSec * 1000) return w.candles;
    const held = this.heldCandles.get(pool);
    if (!w && held && Date.now() - held.at < cacheSec * 1000) return held.candles;
    const j = await this.gt(`/networks/bsc/pools/${pool}/ohlcv/${timeframe}?aggregate=1&limit=${timeframe === "day" ? 400 : 300}&currency=usd`);
    const list: number[][] = j?.data?.attributes?.ohlcv_list ?? [];
    const candles = fillMinutes(list, timeframe === "day" ? 86_400_000 : 60_000);
    if (!w) this.heldCandles.set(pool, { at: Date.now(), candles });
    if (w) {
      w.candles = candles;
      w.candlesAt = Date.now();
    }
    return candles;
  }

  // Current market price of a pool's coin (for the price-sanity check on daily-candle coins, whose last candle can be a day old)
  async poolPrice(pool: string, tokenAddress: string): Promise<number | null> {
    try {
      const j = await this.gt(`/networks/bsc/pools/${pool}`);
      const a = j?.data?.attributes ?? {};
      const baseIsToken = String(j?.data?.relationships?.base_token?.data?.id ?? "").toLowerCase().endsWith(tokenAddress.toLowerCase());
      const px = Number(baseIsToken ? a.base_token_price_usd : a.quote_token_price_usd);
      return Number.isFinite(px) && px > 0 ? px : null;
    } catch {
      return null;
    }
  }

  find(name: string): Asset | undefined {
    return [...this.watch.values()].find((w) => w.asset.name === name)?.asset;
  }
  factsFor(name: string): TokenFacts | undefined {
    return [...this.watch.values()].find((w) => w.asset.name === name)?.facts;
  }

  // What Claude needs to read a discovered coin's data correctly: how the candles were built and how old the facts are
  dataNotesFor(name: string): Record<string, unknown> | undefined {
    const w = [...this.watch.values()].find((x) => x.asset.name === name);
    if (!w) return undefined;
    const daily = w.asset.feedSymbol.startsWith("gtd:");
    const last = (w.candles ?? []).slice(daily ? -20 : -60);
    const empty = last.filter((c) => c.volume === 0).length;
    return {
      candles: daily ? "daily candles from GeckoTerminal (on-chain DEX trades)" : "1-minute candles from GeckoTerminal (on-chain DEX trades)",
      empty_candles: `${empty} of the last ${last.length} ${daily ? "days" : "minutes"} had no trades; those are filled flat at the previous close with zero volume. Gaps like this are normal for a thinly traded coin and are not a feed error.`,
      token_facts_measured: `${Math.round((Date.now() - w.addedAt) / 60000)} minutes ago, when the coin joined the watchlist (the candles are newer; differences between them are expected)`,
      not_available: "no 1-hour trend feed for this coin (coin_1h_uptrend is left out); price comes from the pool, not an exchange ticker",
    };
  }

  // Share of the last hour's 1-minute candles with no trades (fast lanes only)
  emptyMinutesPct(name: string): number | null {
    const w = [...this.watch.values()].find((x) => x.asset.name === name);
    if (!w?.candles?.length || w.asset.feedSymbol.startsWith("gtd:")) return null;
    const last = w.candles.slice(-60);
    return Math.round((last.filter((c) => c.volume === 0).length / last.length) * 100);
  }
  remove(name: string, reason: string, hours: number) {
    const w = [...this.watch.values()].find((x) => x.asset.name === name);
    if (w) this.bench(w.asset.address, w.asset.name, reason, hours);
  }
}

const KNOWN_STABLES = new Set(
  [
    "0x55d398326f99059fF775485246999027B3197955", // USDT
    "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", // USDC
    "0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", // BUSD
    "0xc5f0f7b66764F6ec8C8Dff7BA683102295E16409", // FDUSD
  ].map((a) => a.toLowerCase()),
);

// Turn GeckoTerminal's pool list into the facts the free cut needs
export function parsePools(j: any, isKnown: (addr: string) => boolean): PoolInfo[] {
  const included = new Map<string, any>((j?.included ?? []).map((x: any) => [x.id, x]));
  const out: PoolInfo[] = [];
  for (const d of j?.data ?? []) {
    const a = d.attributes ?? {};
    const baseId: string = d.relationships?.base_token?.data?.id ?? "";
    const quoteId: string = d.relationships?.quote_token?.data?.id ?? "";
    const baseAddr = baseId.split("_")[1] ?? "";
    const quoteAddr = quoteId.split("_")[1] ?? "";
    // The new coin is the side that isn't BNB, a stablecoin or one of the main coins
    let tokenId: string, priceUsd: number;
    if (!isKnown(baseAddr) && isKnown(quoteAddr)) {
      tokenId = baseId;
      priceUsd = Number(a.base_token_price_usd);
    } else if (isKnown(baseAddr) && !isKnown(quoteAddr)) {
      tokenId = quoteId;
      priceUsd = Number(a.quote_token_price_usd);
    } else continue;
    const t = included.get(tokenId)?.attributes ?? {};
    const addr = tokenId.split("_")[1];
    const decimals = Number(t.decimals);
    if (!addr || !Number.isFinite(decimals) || !Number.isFinite(priceUsd) || priceUsd <= 0) continue;
    const created = Date.parse(a.pool_created_at);
    out.push({
      pool: a.address,
      token: { symbol: String(t.symbol ?? "?").replace(/[^\w.-]/g, "").slice(0, 16) || "?", name: String(t.name ?? ""), address: addr as `0x${string}`, decimals },
      priceUsd,
      facts: {
        liquidityUsd: Number(a.reserve_in_usd) || 0,
        poolAgeHours: Number.isFinite(created) ? (Date.now() - created) / 3_600_000 : 0,
        lane: "new",
        volume1hUsd: Number(a.volume_usd?.h1) || 0,
        volume24hUsd: Number(a.volume_usd?.h24) || 0,
        volumeSpike: +((Number(a.volume_usd?.h1) || 0) / Math.max((Number(a.volume_usd?.h24) || 0) / 24, 1)).toFixed(2),
        buyers1h: Number(a.transactions?.h1?.buyers) || 0,
        sellers1h: Number(a.transactions?.h1?.sellers) || 0,
        priceChange1hPct: Number(a.price_change_percentage?.h1) || 0,
        priceChange24hPct: Number(a.price_change_percentage?.h24) || 0,
        holderCount: null,
        topHolderPct: null,
        top10HolderPct: null,
        buyTaxPct: null,
        sellTaxPct: null,
        honeypotRisk: null,
        roundTripLossPct: null,
      },
    });
  }
  return out;
}

// GeckoTerminal skips minutes with no trades: fill the gaps so indicators see a regular 1-minute series
export function fillMinutes(list: number[][], stepMs = 60_000): Candle[] {
  const rows = list
    .map((r) => ({ t: Number(r[0]) * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
    .filter((r) => Number.isFinite(r.t) && r.c > 0)
    .sort((a, b) => a.t - b.t);
  const out: Candle[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev) {
      for (let t = prev.openTime + stepMs; t < r.t; t += stepMs) {
        out.push({ openTime: t, open: prev.close, high: prev.close, low: prev.close, close: prev.close, volume: 0, closeTime: t + stepMs - 1 });
      }
    }
    out.push({ openTime: r.t, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, closeTime: r.t + stepMs - 1 });
  }
  // Only completed candles
  return out.filter((c) => c.closeTime < Date.now());
}
