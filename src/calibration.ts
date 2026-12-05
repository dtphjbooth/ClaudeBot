// Calibration report: does the AI's confidence mean what it says?
// For each logged AI answer, look at the price CALIBRATION_HORIZON_MIN minutes later and check
// whether the answer came true. Then group answers by stated probability.
// Example: if answers around 0.8 came true 74% of the time, the AI is slightly overconfident.
import fs from "node:fs";

interface Row {
  p: number;
  hit: boolean;
}

function readJsonl(file: string): any[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

export function calibrationReport(journalFile: string, pricesFile: string, horizonMin: number): string {
  const decisions = readJsonl(journalFile).filter((e) => e.event === "decision" && e.verdict && e.snapshot);
  // Each mark is { t, p: { ETH: 3000, BTC: 90000, ... } } (older single-coin marks have p as a number)
  const marks = readJsonl(pricesFile) as { t: number; p: number | Record<string, number> }[];
  if (!decisions.length || !marks.length) return "Not enough data yet. The report needs logged AI answers plus prices after them.";

  const priceAt = (t: number, asset?: string) => {
    const m = marks.find((x) => x.t >= t);
    if (!m || m.t - t >= 3 * 60_000) return null; // must be within 3 minutes of the target time
    if (typeof m.p === "number") return m.p;
    return asset && typeof m.p[asset] === "number" ? m.p[asset] : null;
  };

  const qs: Record<string, Row[]> = { buying_pressure_building: [], trend_exhausted: [], buy_action: [], sell_action: [] };
  for (const d of decisions) {
    const t0 = Date.parse(d.time);
    const p0: number = d.snapshot.price;
    const p1 = priceAt(t0 + horizonMin * 60_000, d.asset);
    if (p1 === null) continue;
    const ret = (p1 - p0) / p0;
    const v = d.verdict;
    qs.buying_pressure_building.push({ p: v.buying_pressure_building, hit: ret > 0 });
    qs.trend_exhausted.push({ p: v.trend_exhausted, hit: ret < 0 });
    if (v.action === "buy") qs.buy_action.push({ p: v.action_confidence, hit: ret > 0.001 }); // must beat fees
    if (v.action === "sell") qs.sell_action.push({ p: v.action_confidence, hit: ret < 0 });
  }

  const lines = [`Calibration report (outcome measured ${horizonMin} min after each answer)`, ""];
  for (const [name, rows] of Object.entries(qs)) {
    if (!rows.length) continue;
    // Brier score: 0 = perfect, 0.25 = no better than always saying 50%
    const brier = rows.reduce((s, r) => s + (r.p - (r.hit ? 1 : 0)) ** 2, 0) / rows.length;
    lines.push(`${name}  (${rows.length} answers, Brier ${brier.toFixed(3)})`);
    for (let lo = 0; lo < 1; lo += 0.2) {
      const hi = lo + 0.2;
      const b = rows.filter((r) => r.p >= lo && (r.p < hi || (hi >= 1 && r.p <= 1)));
      if (!b.length) continue;
      const rate = b.filter((r) => r.hit).length / b.length;
      lines.push(`  said ${(lo * 100).toFixed(0)}-${(hi * 100).toFixed(0)}%: came true ${(rate * 100).toFixed(0)}% (${b.length})`);
    }
    lines.push("");
  }
  lines.push("Rule of thumb: you want 'came true' close to what it 'said', and at least ~50 answers per question before trusting it.");
  return lines.join("\n");
}
