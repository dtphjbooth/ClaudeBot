// COIN DISCOVERY (TOKEN_MODE=discover): finds new coins on BNB Chain and filters out the dangerous ones
// before any AI call. Kiyoro's funnel: cheapest checks first, facts in code before judgments,
// every rejection logged with the check that fired, and rejected coins benched for a time set by the reason.
//
//   1. Discover   GeckoTerminal new + trending pools on BNB Chain           (every DISCOVERY_INTERVAL_MIN)
//   2. Free cut   liquidity, pool age, volume, number of buyers/sellers     (data already in hand)
//   3. Facts      GoPlus contract flags + holders, honeypot.is buy/sell sim (one call each)
//   4. Pool math  PancakeSwap v3 route exists, price matches, round trip    (on-chain quotes)
//   5. Watch      survivors get 1-minute candles and go through the normal triggers -> AI (+ rug question) -> risk
import type { Asset, Config, TokenInfo } from "./config.js";
import type { Candle } from "./market.js";
import type { Executor } from "./executor.js";
import type { Store } from "./state.js";

const GT = "https://api.geckoterminal.com/api/v2";
const FOREVER = -1;

export interface TokenFacts {
  liquidityUsd: number;
  poolAgeHours: number;
  volume1hUsd: number;
  buyers1h: number;
  sellers1h: number;
  priceChange1hPct: number;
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

  constructor(
    private cfg: Config,
    private exec: Executor,
    private store: Store,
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
    const pools: PoolInfo[] = [];
    for (const path of ["/networks/bsc/new_pools?include=base_token,quote_token,dex", "/networks/bsc/trending_pools?include=base_token,quote_token,dex"]) {
      try {
        const j = await this.gt(path);
        pools.push(...parsePools(j, (a) => this.known(a)));
      } catch (e) {
        this.store.journal({ event: "data_error", feed: "geckoterminal", error: (e as Error).message });
      }
    }
    // De-duplicate by token, keep the most liquid pool
    const byToken = new Map<string, PoolInfo>();
    for (const p of pools) {
      const k = p.token.address.toLowerCase();
      if (!byToken.has(k) || byToken.get(k)!.facts.liquidityUsd < p.facts.liquidityUsd) byToken.set(k, p);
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
      if (f.poolAgeHours < c.discoveryMinPoolAgeHours) this.bench(addr, label, `too new (${f.poolAgeHours.toFixed(1)}h old)`, 1);
      else if (f.poolAgeHours > c.discoveryMaxPoolAgeDays * 24) this.bench(addr, label, `not new (${Math.round(f.poolAgeHours / 24)} days old)`, 24);
      else if (f.liquidityUsd < c.discoveryMinLiquidityUsd) this.bench(addr, label, `liquidity $${Math.round(f.liquidityUsd)} < $${c.discoveryMinLiquidityUsd}`, 2);
      else if (f.volume1hUsd < c.discoveryMinVolume1hUsd) this.bench(addr, label, `1h volume $${Math.round(f.volume1hUsd)} < $${c.discoveryMinVolume1hUsd}`, 1);
      else if (f.buyers1h >= c.discoveryMinTraders1h && f.buyers1h / Math.max(f.sellers1h, 1) > 8)
        this.bench(addr, label, `almost nobody selling (${f.buyers1h} buyers / ${f.sellers1h} sellers): honeypot pattern`, 24);
      else if (f.buyers1h < c.discoveryMinTraders1h || f.sellers1h < c.discoveryMinTraders1h)
        this.bench(addr, label, `too few traders (1h: ${f.buyers1h} buyers / ${f.sellers1h} sellers)`, 1);
      else if (f.priceChange1hPct < -30) this.bench(addr, label, `crashing (${f.priceChange1hPct}% in 1h)`, 6);
      else survivors.push(p);
    }

    // ---------- 3 + 4: safety checks for the best few ----------
    survivors.sort((a, b) => b.facts.volume1hUsd - a.facts.volume1hUsd);
    let added = 0;
    for (const p of survivors.slice(0, c.discoveryMaxChecksPerRefresh)) {
      if (this.watch.size >= c.discoveryMaxWatch) break;
      if (await this.safetyCheck(p, nativeUsd)) added++;
    }
    // Drop watched coins that have been around too long without a trade
    for (const [k, w] of this.watch) if (Date.now() - w.addedAt > 6 * 3_600_000) this.watch.delete(k);
    this.store.save();
    this.lastRefreshNote = `${byToken.size} pools seen, ${checked} new checked, ${survivors.length} passed the free cut, ${added} added to watch`;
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
    for (const [k, why] of [
      ["is_proxy", "upgradeable contract (rules can change)"],
      ["is_mintable", "owner can mint more tokens"],
      ["owner_change_balance", "owner can change balances"],
      ["hidden_owner", "hidden owner"],
      ["selfdestruct", "can self-destruct"],
      ["transfer_pausable", "owner can pause transfers"],
      ["is_blacklisted", "has a blacklist"],
      ["slippage_modifiable", "owner can change the tax"],
      ["can_take_back_ownership", "ownership can be taken back"],
      ["trading_cooldown", "trading cooldown"],
    ] as const) {
      if (flag(k)) return this.bench(addr, label, why, FOREVER), false;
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
    const asset: Asset = { ...p.token, name: `${p.token.symbol.slice(0, 10)}·${addr.slice(2, 6)}`, feedSymbol: `gt:${p.pool}`, discovered: true };
    let roundTripLossPct: number;
    try {
      const buy = await this.exec.quote(asset, "buy", c.discoveryMaxTradeUsd, nativeUsd);
      const off = Math.abs(buy.price - p.priceUsd) / p.priceUsd;
      if (off > 0.05) return this.bench(addr, label, `on-chain price ${(off * 100).toFixed(1)}% away from market`, 2), false;
      const coins = Number(buy.amountOut) / 10 ** asset.decimals;
      const sell = await this.exec.quote(asset, "sell", coins * 0.999, nativeUsd);
      roundTripLossPct = (1 - sell.usdValue / c.discoveryMaxTradeUsd) * 100;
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
  async candles(pool: string, cacheSec: number): Promise<Candle[]> {
    const w = [...this.watch.values()].find((x) => x.pool === pool);
    if (w?.candles && w.candlesAt && Date.now() - w.candlesAt < cacheSec * 1000) return w.candles;
    const j = await this.gt(`/networks/bsc/pools/${pool}/ohlcv/minute?aggregate=1&limit=300&currency=usd`);
    const list: number[][] = j?.data?.attributes?.ohlcv_list ?? [];
    const candles = fillMinutes(list);
    if (w) {
      w.candles = candles;
      w.candlesAt = Date.now();
    }
    return candles;
  }

  find(name: string): Asset | undefined {
    return [...this.watch.values()].find((w) => w.asset.name === name)?.asset;
  }
  factsFor(name: string): TokenFacts | undefined {
    return [...this.watch.values()].find((w) => w.asset.name === name)?.facts;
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
        volume1hUsd: Number(a.volume_usd?.h1) || 0,
        buyers1h: Number(a.transactions?.h1?.buyers) || 0,
        sellers1h: Number(a.transactions?.h1?.sellers) || 0,
        priceChange1hPct: Number(a.price_change_percentage?.h1) || 0,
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
export function fillMinutes(list: number[][]): Candle[] {
  const rows = list
    .map((r) => ({ t: Number(r[0]) * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
    .filter((r) => Number.isFinite(r.t) && r.c > 0)
    .sort((a, b) => a.t - b.t);
  const out: Candle[] = [];
  for (const r of rows) {
    const prev = out[out.length - 1];
    if (prev) {
      for (let t = prev.openTime + 60_000; t < r.t; t += 60_000) {
        out.push({ openTime: t, open: prev.close, high: prev.close, low: prev.close, close: prev.close, volume: 0, closeTime: t + 59_999 });
      }
    }
    out.push({ openTime: r.t, open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v, closeTime: r.t + 59_999 });
  }
  // Only completed minutes
  return out.filter((c) => c.closeTime < Date.now());
}
