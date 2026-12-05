// TRADER: finds the best pool route, quotes and executes swaps. Paper mode simulates fills from real on-chain quotes.
// Safety:
//  - the swap recipient is ALWAYS the bot's own address; there is no function here that sends tokens anywhere else
//  - token approvals are capped at the exact trade amount
//  - every live swap is simulated first; if the simulation fails, nothing is sent
//  - at startup, each token's decimals are read on-chain and must match the config, or that coin is disabled
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatUnits,
  parseUnits,
  encodePacked,
  type Address,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { base, bsc } from "viem/chains";
import type { Asset, Config, TokenInfo } from "./config.js";
import type { BotState } from "./state.js";

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const QUOTER = parseAbi([
  "function quoteExactInput(bytes path, uint256 amountIn) returns (uint256 amountOut, uint160[] sqrtPriceX96AfterList, uint32[] initializedTicksCrossedList, uint256 gasEstimate)",
]);
const ROUTER = parseAbi([
  "function exactInput((bytes path, address recipient, uint256 amountIn, uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
]);

export interface Route {
  tokens: TokenInfo[]; // in swap order
  fees: number[];
  path: `0x${string}`;
  feePct: number; // total pool fees along the route, in %
  label: string;
}

export interface Quote {
  asset: Asset;
  side: "buy" | "sell";
  route: Route;
  amountIn: bigint;
  amountOut: bigint;
  price: number; // USD per 1 coin, effective (includes pool fees and price impact)
  gasUsd: number;
  usdValue: number;
  feePct: number;
  nativeUsd: number; // gas coin price at quote time
}

export interface Fill {
  baseDelta: number; // + bought, - sold (in coins)
  quoteDelta: number; // USD in/out
  price: number;
  gasUsd: number;
  txHash?: string;
}

export function buildRoute(tokens: TokenInfo[], fees: number[]): Route {
  const types: ("address" | "uint24")[] = [];
  const values: (Address | number)[] = [];
  tokens.forEach((t, i) => {
    types.push("address");
    values.push(t.address);
    if (i < fees.length) {
      types.push("uint24");
      values.push(fees[i]);
    }
  });
  return {
    tokens,
    fees,
    path: encodePacked(types, values),
    feePct: fees.reduce((a, f) => a + f / 10_000, 0),
    label: tokens.map((t) => t.symbol).join(" → ") + ` (fees ${fees.map((f) => f / 10_000 + "%").join(", ")})`,
  };
}

function reverseRoute(r: Route): Route {
  return buildRoute([...r.tokens].reverse(), [...r.fees].reverse());
}

export class Executor {
  pub: PublicClient;
  wallet?: WalletClient;
  account?: PrivateKeyAccount;
  readonly address: Address;
  private routeCache = new Map<string, { route: Route; at: number }>();

  constructor(private cfg: Config) {
    const chain = cfg.chain.name === "base" ? base : bsc;
    this.pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) }) as PublicClient;
    if (cfg.mode === "live") {
      this.account = privateKeyToAccount(cfg.privateKey!);
      this.wallet = createWalletClient({ account: this.account, chain, transport: http(cfg.rpcUrl) });
      this.address = this.account.address;
    } else {
      this.address = "0x000000000000000000000000000000000000dEaD"; // any address works for quoting
    }
  }

  // Reads each coin's decimals from the chain. A mismatch means a wrong address: that coin is disabled.
  async verifyAssets(assets: Asset[]): Promise<{ ok: Asset[]; problems: string[] }> {
    const ok: Asset[] = [];
    const problems: string[] = [];
    const tokens = [this.cfg.chain.quote, ...assets];
    const results = await Promise.allSettled(tokens.map((t) => this.pub.readContract({ address: t.address, abi: ERC20, functionName: "decimals" })));
    results.forEach((r, i) => {
      const t = tokens[i];
      if (r.status === "rejected") problems.push(`${t.symbol}: couldn't read token (${(r.reason as Error).message.slice(0, 80)})`);
      else if (Number(r.value) !== t.decimals) problems.push(`${t.symbol}: on-chain decimals ${r.value} ≠ config ${t.decimals}`);
      else if (i > 0) ok.push(t as Asset);
    });
    if (problems.some((p) => p.startsWith(this.cfg.chain.quote.symbol))) throw new Error(`Stablecoin check failed: ${problems.join("; ")}`);
    return { ok, problems };
  }

  private async quotePath(path: `0x${string}`, amountIn: bigint) {
    const { result } = await this.pub.simulateContract({ address: this.cfg.chain.quoterV2, abi: QUOTER, functionName: "quoteExactInput", args: [path, amountIn] });
    return { amountOut: result[0], gasEstimate: result[3] };
  }

  // Search direct pools and two-hop routes via the wrapped native coin; keep the one that returns the most.
  private async bestBuyRoute(asset: Asset, amountIn: bigint): Promise<Route> {
    const key = asset.name;
    const cached = this.routeCache.get(key);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.route;

    const { quote, wrappedNative: wn, feeTiers } = this.cfg.chain;
    const candidates: Route[] = feeTiers.map((f) => buildRoute([quote, asset], [f]));
    if (asset.address.toLowerCase() !== wn.address.toLowerCase()) {
      for (const f1 of feeTiers) for (const f2 of feeTiers) candidates.push(buildRoute([quote, wn, asset], [f1, f2]));
    }
    const results = await Promise.allSettled(candidates.map((r) => this.quotePath(r.path, amountIn)));
    let best: { route: Route; out: bigint } | null = null;
    results.forEach((r, i) => {
      if (r.status === "fulfilled" && r.value.amountOut > 0n && (!best || r.value.amountOut > best.out)) best = { route: candidates[i], out: r.value.amountOut };
    });
    if (!best) throw new Error(`no pool route found for ${asset.name}`);
    this.routeCache.set(key, { route: (best as { route: Route }).route, at: Date.now() });
    return (best as { route: Route }).route;
  }

  async quote(asset: Asset, side: "buy" | "sell", amountIn: number, nativeUsd: number): Promise<Quote> {
    const tokenIn = side === "buy" ? this.cfg.chain.quote : asset;
    const amtIn = parseUnits(amountIn.toFixed(Math.min(tokenIn.decimals, 8)), tokenIn.decimals);
    // The buy route is searched with a buy-sized amount; sells use the same pools in reverse.
    const buyProbe = side === "buy" ? amtIn : parseUnits(this.cfg.maxTradeUsd.toFixed(2), this.cfg.chain.quote.decimals);
    let buyRoute = await this.bestBuyRoute(asset, buyProbe);
    let route = side === "buy" ? buyRoute : reverseRoute(buyRoute);
    let q;
    try {
      q = await this.quotePath(route.path, amtIn);
    } catch {
      // Cached route stopped working: search again once
      this.routeCache.delete(asset.name);
      buyRoute = await this.bestBuyRoute(asset, buyProbe);
      route = side === "buy" ? buyRoute : reverseRoute(buyRoute);
      q = await this.quotePath(route.path, amtIn);
    }
    const tokenOut = route.tokens[route.tokens.length - 1];
    const inF = Number(formatUnits(amtIn, tokenIn.decimals));
    const outF = Number(formatUnits(q.amountOut, tokenOut.decimals));
    const price = side === "buy" ? inF / outF : outF / inF;
    const gasPrice = await this.pub.getGasPrice();
    const gasUnits = q.gasEstimate + 100_000n; // router overhead + possible approval
    const gasUsd = Number(formatUnits(gasUnits * gasPrice, 18)) * nativeUsd;
    return { asset, side, route, amountIn: amtIn, amountOut: q.amountOut, price, gasUsd, usdValue: side === "buy" ? inF : outF, feePct: route.feePct, nativeUsd };
  }

  async balances(state: BotState, asset: Asset): Promise<{ quote: number; base: number }> {
    if (this.cfg.mode === "paper") return { quote: state.paper!.quoteBalance, base: state.paper!.holdings[asset.name] ?? 0 };
    const [qb, bb] = await Promise.all([
      this.pub.readContract({ address: this.cfg.chain.quote.address, abi: ERC20, functionName: "balanceOf", args: [this.address] }),
      this.pub.readContract({ address: asset.address, abi: ERC20, functionName: "balanceOf", args: [this.address] }),
    ]);
    return { quote: Number(formatUnits(qb, this.cfg.chain.quote.decimals)), base: Number(formatUnits(bb, asset.decimals)) };
  }

  async execute(q: Quote, state: BotState): Promise<Fill> {
    const isBuy = q.side === "buy";
    const tokenIn = q.route.tokens[0];
    const tokenOut = q.route.tokens[q.route.tokens.length - 1];
    const inF = Number(formatUnits(q.amountIn, tokenIn.decimals));
    const outF = Number(formatUnits(q.amountOut, tokenOut.decimals));

    if (this.cfg.mode === "paper") {
      const p = state.paper!;
      const held = p.holdings[q.asset.name] ?? 0;
      if (isBuy) {
        p.quoteBalance -= inF + q.gasUsd;
        p.holdings[q.asset.name] = held + outF;
      } else {
        p.holdings[q.asset.name] = Math.max(0, held - inF);
        p.quoteBalance += outF - q.gasUsd;
      }
      return { baseDelta: isBuy ? outF : -inF, quoteDelta: isBuy ? -inF : outF, price: q.price, gasUsd: q.gasUsd };
    }

    // LIVE
    const wallet = this.wallet!;
    const account = this.account!;
    const router = this.cfg.chain.router;
    const before = await this.balances(state, q.asset);

    // Approve exactly this trade's amount if needed (never unlimited)
    const allowance = await this.pub.readContract({ address: tokenIn.address, abi: ERC20, functionName: "allowance", args: [this.address, router] });
    if (allowance < q.amountIn) {
      const approveHash = await wallet.writeContract({ account, chain: wallet.chain, address: tokenIn.address, abi: ERC20, functionName: "approve", args: [router, q.amountIn] });
      await this.pub.waitForTransactionReceipt({ hash: approveHash, timeout: 90_000 });
    }

    const minOut = (q.amountOut * BigInt(Math.round((100 - this.cfg.maxSlippagePct) * 100))) / 10_000n;
    const params = { path: q.route.path, recipient: this.address /* always the bot's own wallet */, amountIn: q.amountIn, amountOutMinimum: minOut };

    // Dry-run the exact transaction first. If it would fail, nothing is sent.
    const { request } = await this.pub.simulateContract({ account, address: router, abi: ROUTER, functionName: "exactInput", args: [params] });
    const hash = await wallet.writeContract(request);
    const receipt = await this.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`swap reverted: ${hash}`);

    // Confidence is not proof: check the balances actually moved
    const after = await this.balances(state, q.asset);
    const baseDelta = after.base - before.base;
    const quoteDelta = after.quote - before.quote;
    if (isBuy ? baseDelta <= 0 : quoteDelta <= 0) throw new Error(`swap mined but balances did not move as expected: ${hash}`);
    const price = Math.abs(quoteDelta / baseDelta);
    const gasUsd = Number(formatUnits(receipt.gasUsed * receipt.effectiveGasPrice, 18)) * q.nativeUsd;
    return { baseDelta, quoteDelta, price, gasUsd, txHash: hash };
  }
}
