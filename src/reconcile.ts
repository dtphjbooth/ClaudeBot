// RECONCILE (live mode): compare what's really in the wallet with what the bot remembers.
// Catches storage loss after a redeploy, manual trades in MetaMask, and low gas.
export interface Holding {
  coin: string;
  amount: number;
  usd: number;
}

export interface ReconcileResult {
  untracked: Holding[]; // coins in the wallet the bot isn't managing
  gone: string[]; // coins the bot thinks it holds, but the wallet has (almost) none of
  short: { coin: string; amount: number }[]; // the wallet holds noticeably less than the bot thinks
  lowGas: boolean;
}

export function reconcile(
  holdings: Holding[],
  positions: { asset: string; baseAmount: number }[],
  gasUsd: number,
  opts: { minUsd: number; minGasUsd: number },
): ReconcileResult {
  const amountOf = (coin: string) => holdings.find((h) => h.coin === coin)?.amount ?? 0;
  return {
    untracked: holdings.filter((h) => !positions.some((p) => p.asset === h.coin) && h.usd >= opts.minUsd).sort((a, b) => b.usd - a.usd),
    gone: positions.filter((p) => amountOf(p.asset) < p.baseAmount * 0.05).map((p) => p.asset),
    short: positions
      .filter((p) => amountOf(p.asset) >= p.baseAmount * 0.05 && amountOf(p.asset) < p.baseAmount * 0.9)
      .map((p) => ({ coin: p.asset, amount: amountOf(p.asset) })),
    lowGas: gasUsd < opts.minGasUsd,
  };
}

// Deposits and withdrawals (live): trades are accounted for, so any other change in the wallet's USDT of $1+ is you.
// The first look at a wallet isn't a "change": what's there is recorded as the starting deposit instead.
export function cashMove(lastQuote: number | null, quote: number, minUsd = 1): { first: boolean; move: number } {
  if (lastQuote == null) return { first: true, move: 0 };
  const diff = quote - lastQuote;
  return { first: false, move: Math.abs(diff) >= minUsd ? diff : 0 };
}

// After a trade: the USDT gap between what the trade should have left and what's really there
export function cashGapAfterTrade(before: number, quoteDelta: number, after: number, minUsd = 1): number {
  const gap = after - (before + quoteDelta);
  return Math.abs(gap) >= minUsd ? gap : 0;
}
