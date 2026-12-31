// Alpaca: the desk's market data (prices, news, movers) and its PAPER broker.
// The trading address is fixed to paper: this desk cannot place a real-money order.
export interface Bar {
  t: number; // bar start, ms
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
export interface NewsItem {
  id: number;
  headline: string;
  summary: string;
  source: string;
  url: string;
  symbols: string[];
  time: string; // ISO
}
export interface Account {
  equity: number;
  last_equity: number; // at the previous close
  cash: number;
  status: string;
}
export interface Position {
  symbol: string;
  qty: number;
  avg_entry_price: number;
  current_price: number;
  unrealized_pl: number;
}
export interface Order {
  id: string;
  client_order_id: string;
  symbol: string;
  side: "buy" | "sell";
  type: string;
  status: string; // new, accepted, filled, partially_filled, canceled, expired, rejected...
  qty: string;
  filled_qty: string;
  filled_avg_price: string | null;
  limit_price: string | null;
  stop_price: string | null;
  order_class?: string;
  legs?: Order[] | null;
  created_at: string;
  filled_at: string | null;
}

const DATA = "https://data.alpaca.markets";
const PAPER = "https://paper-api.alpaca.markets";

export class Alpaca {
  feed: "sip" | "iex" = "iex"; // a paper-only account gets IEX data; "sip" is tried for history if allowed

  constructor(
    private keyId: string,
    private secret: string,
    private fetchFn: typeof fetch = (...a) => fetch(...a),
  ) {}

  private async call(base: string, path: string, init: RequestInit = {}): Promise<any> {
    const res = await this.fetchFn(base + path, {
      ...init,
      headers: { "APCA-API-KEY-ID": this.keyId, "APCA-API-SECRET-KEY": this.secret, "content-type": "application/json", accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`Alpaca ${res.status} on ${path.split("?")[0]}: ${text.slice(0, 200)}`), { status: res.status });
    return text ? JSON.parse(text) : null;
  }

  // ---------- market data ----------
  // Bars for many symbols (1Day or 4Hour), split- and dividend-adjusted, all pages
  async bars(symbols: string[], timeframe: "1Day" | "4Hour", start: Date): Promise<Record<string, Bar[]>> {
    const end = new Date(Date.now() - 16 * 60_000).toISOString(); // data older than 15 minutes is free
    const out: Record<string, Bar[]> = {};
    for (let k = 0; k < symbols.length; k += 50) {
      const chunk = symbols.slice(k, k + 50);
      let token: string | undefined;
      do {
        const q = new URLSearchParams({ symbols: chunk.join(","), timeframe, start: start.toISOString(), end, limit: "10000", adjustment: "all", feed: this.feed, sort: "asc" });
        if (token) q.set("page_token", token);
        const j = await this.call(DATA, `/v2/stocks/bars?${q}`);
        for (const [sym, list] of Object.entries(j?.bars ?? {}))
          for (const b of list as any[]) (out[sym] ??= []).push({ t: Date.parse(b.t), o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v });
        token = j?.next_page_token || undefined;
      } while (token);
    }
    return out;
  }

  async latestPrice(symbol: string): Promise<{ price: number; time: string }> {
    const j = await this.call(DATA, `/v2/stocks/${encodeURIComponent(symbol)}/trades/latest?feed=${this.feed}`);
    return { price: +j?.trade?.p, time: String(j?.trade?.t ?? "") };
  }

  // Today's forming daily bar, yesterday's bar and the latest trade, in one call
  async snapshot(symbol: string): Promise<{ price: number; tradeTime: string; today: Bar | null; prev: Bar | null }> {
    const j = await this.call(DATA, `/v2/stocks/${encodeURIComponent(symbol)}/snapshot?feed=${this.feed}`);
    const bar = (b: any): Bar | null => (b ? { t: Date.parse(b.t), o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v } : null);
    return { price: +j?.latestTrade?.p, tradeTime: String(j?.latestTrade?.t ?? ""), today: bar(j?.dailyBar), prev: bar(j?.prevDailyBar) };
  }

  async news(symbols: string[] | null, since: Date, limit = 50): Promise<NewsItem[]> {
    const q = new URLSearchParams({ start: since.toISOString(), limit: String(Math.min(50, limit)), sort: "desc", exclude_contentless: "false" });
    if (symbols?.length) q.set("symbols", symbols.join(","));
    const j = await this.call(DATA, `/v1beta1/news?${q}`);
    return (j?.news ?? []).map((n: any) => ({
      id: n.id,
      headline: String(n.headline ?? ""),
      summary: String(n.summary ?? "").slice(0, 400),
      source: String(n.source ?? ""),
      url: String(n.url ?? ""),
      symbols: n.symbols ?? [],
      time: String(n.updated_at ?? n.created_at ?? ""),
    }));
  }

  async movers(top = 20): Promise<{ gainers: { symbol: string; percent_change: number; price: number }[]; losers: { symbol: string; percent_change: number; price: number }[] }> {
    const j = await this.call(DATA, `/v1beta1/screener/stocks/movers?top=${top}`);
    return { gainers: j?.gainers ?? [], losers: j?.losers ?? [] };
  }

  async mostActives(top = 20): Promise<{ symbol: string; volume: number; trade_count: number }[]> {
    const j = await this.call(DATA, `/v1beta1/screener/stocks/most-actives?by=volume&top=${top}`);
    return j?.most_actives ?? [];
  }

  async asset(symbol: string): Promise<{ symbol: string; name: string; tradable: boolean; exchange: string; class: string; status: string }> {
    return this.call(PAPER, `/v2/assets/${encodeURIComponent(symbol)}`);
  }

  // ---------- paper broker ----------
  async account(): Promise<Account> {
    const a = await this.call(PAPER, "/v2/account");
    return { equity: +a.equity, last_equity: +a.last_equity, cash: +a.cash, status: String(a.status) };
  }
  async positions(): Promise<Position[]> {
    const ps = await this.call(PAPER, "/v2/positions");
    return (ps ?? []).map((p: any) => ({ symbol: p.symbol, qty: +p.qty, avg_entry_price: +p.avg_entry_price, current_price: +p.current_price, unrealized_pl: +p.unrealized_pl }));
  }
  orders(status: "open" | "all" | "closed", after?: Date): Promise<Order[]> {
    const q = new URLSearchParams({ status, limit: "500", nested: "true", direction: "desc" });
    if (after) q.set("after", after.toISOString());
    return this.call(PAPER, `/v2/orders?${q}`);
  }
  order(id: string): Promise<Order> {
    return this.call(PAPER, `/v2/orders/${id}?nested=true`);
  }
  clock(): Promise<{ is_open: boolean; next_open: string; next_close: string; timestamp: string }> {
    return this.call(PAPER, "/v2/clock");
  }
  async calendar(from: string, to: string): Promise<{ date: string; open: string; close: string }[]> {
    return this.call(PAPER, `/v2/calendar?start=${from}&end=${to}`);
  }

  // Limit buy at the planned entry. The stop and target are a bracket: Alpaca attaches them the moment it fills.
  // The stop and target inherit the entry's time in force: with "day" they'd expire at the first close and leave the position
  // unprotected. So it's good-till-cancelled, and the desk cancels an unfilled entry itself after the close.
  // clientId makes a retry safe: the broker refuses a second order with the same id.
  limitBracketBuy(p: { symbol: string; qty: number; limit: number; stop: number; target: number; clientId: string }): Promise<Order> {
    return this.call(PAPER, "/v2/orders", {
      method: "POST",
      body: JSON.stringify({
        symbol: p.symbol,
        qty: String(p.qty),
        side: "buy",
        type: "limit",
        limit_price: p.limit.toFixed(2),
        time_in_force: "gtc",
        order_class: "bracket",
        take_profit: { limit_price: p.target.toFixed(2) },
        stop_loss: { stop_price: p.stop.toFixed(2) },
        client_order_id: p.clientId,
      }),
    });
  }
  // Stop and target for shares already held (one cancels the other), good till cancelled
  protect(p: { symbol: string; qty: number; stop: number; target: number; clientId: string }): Promise<Order> {
    return this.call(PAPER, "/v2/orders", {
      method: "POST",
      body: JSON.stringify({
        symbol: p.symbol,
        qty: String(p.qty),
        side: "sell",
        type: "limit",
        time_in_force: "gtc",
        order_class: "oco",
        take_profit: { limit_price: p.target.toFixed(2) },
        stop_loss: { stop_price: p.stop.toFixed(2) },
        client_order_id: p.clientId,
      }),
    });
  }
  // Sell with a limit price (used for the time stop): cancels the position's stop/target first, which hold the shares
  async limitSellAll(symbol: string, qty: number, limit: number, clientId: string): Promise<Order> {
    const open = await this.orders("open");
    for (const o of open.filter((x) => x.symbol === symbol)) await this.cancel(o.id).catch(() => {});
    return this.call(PAPER, "/v2/orders", {
      method: "POST",
      body: JSON.stringify({ symbol, qty: String(qty), side: "sell", type: "limit", limit_price: limit.toFixed(2), time_in_force: "day", client_order_id: clientId }),
    });
  }
  cancel(id: string) {
    return this.call(PAPER, `/v2/orders/${id}`, { method: "DELETE" });
  }
  // Kill switch: cancel every order and close every position
  cancelAll() {
    return this.call(PAPER, "/v2/orders", { method: "DELETE" });
  }
  closeAll() {
    return this.call(PAPER, "/v2/positions?cancel_orders=true", { method: "DELETE" });
  }
}
