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
