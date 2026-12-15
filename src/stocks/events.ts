// Market events the Risk Officer checks: Fed decisions, CPI releases and company earnings.
// DESK RULES: never trade into earnings, into Fed or CPI days.
//
// Fed: FOMC policy decision days (the second day of each meeting). 2027 dates per the Federal Reserve's revised
// schedule of 12 Nov 2026 (the 26-27 Oct meeting is a strategy discussion without a decision, kept as a Fed day anyway).
// CPI: release days per the BLS 2027 schedule (8:30 AM ET).
export const FOMC_DAYS = ["2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17", "2028-01-26"];
export const CPI_DAYS = ["2027-01-13", "2027-02-11", "2027-03-10", "2027-04-13", "2027-05-12", "2027-06-10", "2027-07-14", "2027-08-11", "2027-09-14", "2027-10-14", "2027-11-10", "2027-12-10"];
export const CALENDAR_GOOD_UNTIL = "2027-12-31"; // after this the lists need updating: the Risk Officer refuses trades instead of guessing

// Fed or CPI on these trading days?
export function macroEventsOn(days: string[]): { day: string; what: string }[] {
  const out: { day: string; what: string }[] = [];
  for (const d of days) {
    if (FOMC_DAYS.includes(d)) out.push({ day: d, what: "Fed decision (FOMC)" });
    if (CPI_DAYS.includes(d)) out.push({ day: d, what: "CPI release" });
  }
  return out;
}

// Earnings dates for the next ~3 weeks. Nasdaq's public calendar first (no key), then Alpha Vantage if a key is set.
export class Earnings {
  private dates = new Map<string, string>(); // symbol -> next report date (YYYY-MM-DD)
  private fetchedAt = 0;
  private covered = new Set<string>(); // days we have a complete list for
  lastError = "";

  constructor(
    private avKey: string,
    private fetchFn: typeof fetch = (...a) => fetch(...a),
  ) {}

  async refresh(today: Date) {
    if (Date.now() - this.fetchedAt < 12 * 3_600_000 && this.covered.size) return;
    const dates = new Map<string, string>(), covered = new Set<string>();
    let errors = 0;
    for (let k = 0; k < 21; k++) {
      const d = new Date(today.getTime() + k * 86_400_000).toISOString().slice(0, 10);
      const dow = new Date(d + "T12:00:00Z").getUTCDay();
      if (dow === 0 || dow === 6) {
        covered.add(d);
        continue;
      }
      try {
        const res = await this.fetchFn(`https://api.nasdaq.com/api/calendar/earnings?date=${d}`, {
          // Nasdaq's API refuses or stalls on requests that don't look like a browser
          headers: {
            "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
            accept: "application/json, text/plain, */*",
            "accept-language": "en-US,en;q=0.9",
            origin: "https://www.nasdaq.com",
            referer: "https://www.nasdaq.com/",
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j: any = await res.json();
        for (const r of j?.data?.rows ?? []) if (r?.symbol && !dates.has(String(r.symbol).toUpperCase())) dates.set(String(r.symbol).toUpperCase(), d);
        covered.add(d);
      } catch (e) {
        errors++;
        this.lastError = `Nasdaq earnings calendar: ${(e as Error).message}`;
      }
    }
    if (errors && this.avKey) {
      // Alpha Vantage: one call returns every company reporting in the next 3 months (CSV)
      try {
        const res = await this.fetchFn(`https://www.alphavantage.co/query?function=EARNINGS_CALENDAR&horizon=3month&apikey=${this.avKey}`, { signal: AbortSignal.timeout(30_000) });
        const text = await res.text();
        const lines = text.trim().split("\n").slice(1);
        if (!lines.length || !text.startsWith("symbol")) throw new Error(text.slice(0, 120));
        for (const l of lines) {
          const [sym, , reportDate] = l.split(",");
          if (sym && reportDate && (!dates.has(sym) || reportDate < dates.get(sym)!)) dates.set(sym.toUpperCase(), reportDate);
        }
        for (let k = 0; k < 21; k++) covered.add(new Date(today.getTime() + k * 86_400_000).toISOString().slice(0, 10));
        this.lastError = "";
      } catch (e) {
        this.lastError += ` · Alpha Vantage: ${(e as Error).message}`;
      }
    }
    this.dates = dates;
    this.covered = covered;
    this.fetchedAt = Date.now();
  }

  // Does this company report on any of these days? "unknown" if the calendar for a day couldn't be loaded.
  reportsWithin(symbol: string, days: string[]): { status: "clear" | "reports" | "unknown"; day?: string } {
    const d = this.dates.get(symbol.toUpperCase());
    if (d && days.includes(d)) return { status: "reports", day: d };
    if (days.some((x) => !this.covered.has(x))) return { status: "unknown" };
    return { status: "clear" };
  }
}

// ETFs don't report earnings. Leveraged and inverse ETFs are banned (no leverage).
export const isEtfName = (name: string) => /\b(ETF|ETN|Fund|Trust|SPDR|iShares|Invesco QQQ|Vanguard|Select Sector)\b/i.test(name);
export const isLeveragedName = (name: string) => /\b(2x|3x|-2x|-3x|ultra|ultrapro|leveraged|inverse|daily (bull|bear)|short)\b/i.test(name);
