// RECONCILE (live mode): compare what's really in the wallet with what the bot remembers.
// Catches storage loss after a redeploy, manual trades in MetaMask, and low gas.
export interface Holding {
  coin: string;
  amount: number;
  usd: number;
}

export interface ReconcileResult {
  untracked: Holding[]; // coins in the wallet the bot isn't managing
  positionGone: boolean; // the bot thinks it holds a coin, but the wallet has (almost) none
  positionShort: boolean; // the wallet holds noticeably less than the bot thinks
  lowGas: boolean;
}

export function reconcile(
  holdings: Holding[],
  position: { asset: string; baseAmount: number } | null,
  gasUsd: number,
  opts: { minUsd: number; minGasUsd: number },
): ReconcileResult {
  const held = position ? holdings.find((h) => h.coin === position.asset) : undefined;
  const heldAmount = held?.amount ?? 0;
  return {
    untracked: holdings.filter((h) => h.coin !== position?.asset && h.usd >= opts.minUsd).sort((a, b) => b.usd - a.usd),
    positionGone: Boolean(position) && heldAmount < position!.baseAmount * 0.05,
    positionShort: Boolean(position) && heldAmount >= position!.baseAmount * 0.05 && heldAmount < position!.baseAmount * 0.9,
    lowGas: gasUsd < opts.minGasUsd,
  };
}
