// TRADER: quotes and executes swaps on Uniswap v3. Paper mode simulates fills from real on-chain quotes.
// Safety: the swap recipient is ALWAYS the bot's own address. There is no function in this codebase
// that sends tokens anywhere else, and token approvals are capped at the exact trade amount.
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatUnits,
  parseUnits,
  type Address,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { base, bsc } from "viem/chains";
import type { Config, TokenInfo } from "./config.js";
import type { BotState } from "./state.js";

const ERC20 = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
]);
const QUOTER = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);
const ROUTER = parseAbi([
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)",
]);

export interface Quote {
  side: "buy" | "sell";
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: bigint;
  amountOut: bigint;
  price: number; // quote tokens per 1 base token, effective
  gasUsd: number;
  usdValue: number;
}

export interface Fill {
  baseDelta: number; // + bought, - sold
  quoteDelta: number; // USD in/out
  price: number;
  gasUsd: number;
  txHash?: string;
}

export class Executor {
  pub: PublicClient;
  wallet?: WalletClient;
  account?: PrivateKeyAccount;
  readonly address: Address;

  constructor(private cfg: Config) {
    const chain = cfg.chain.name === "base" ? base : bsc;
    this.pub = createPublicClient({ chain, transport: http(cfg.rpcUrl) }) as PublicClient;
    if (cfg.mode === "live") {
      this.account = privateKeyToAccount(cfg.privateKey!);
      this.wallet = createWalletClient({ account: this.account, chain, transport: http(cfg.rpcUrl) });
      this.address = this.account.address;
    } else {
      // Paper mode: any address works for quoting
      this.address = "0x000000000000000000000000000000000000dEaD";
    }
  }

  async quote(side: "buy" | "sell", amountIn: number, nativeUsd: number): Promise<Quote> {
    const { base: b, quote: q, poolFee, quoterV2 } = this.cfg.chain;
    const tokenIn = side === "buy" ? q : b;
    const tokenOut = side === "buy" ? b : q;
    const amtIn = parseUnits(amountIn.toFixed(tokenIn.decimals > 8 ? 8 : tokenIn.decimals), tokenIn.decimals);
    const { result } = await this.pub.simulateContract({
      address: quoterV2,
      abi: QUOTER,
      functionName: "quoteExactInputSingle",
      args: [{ tokenIn: tokenIn.address, tokenOut: tokenOut.address, amountIn: amtIn, fee: poolFee, sqrtPriceLimitX96: 0n }],
    });
    const [amountOut, , , gasEstimate] = result;
    const inF = Number(formatUnits(amtIn, tokenIn.decimals));
    const outF = Number(formatUnits(amountOut, tokenOut.decimals));
    const price = side === "buy" ? inF / outF : outF / inF;
    const gasPrice = await this.pub.getGasPrice();
    const gasUnits = gasEstimate + 80_000n; // router overhead + possible approval
    const gasUsd = Number(formatUnits(gasUnits * gasPrice, 18)) * nativeUsd;
    return { side, tokenIn, tokenOut, amountIn: amtIn, amountOut, price, gasUsd, usdValue: side === "buy" ? inF : outF };
  }

  async balances(state: BotState): Promise<{ quote: number; base: number }> {
    if (this.cfg.mode === "paper") return { quote: state.paper!.quoteBalance, base: state.paper!.baseBalance };
    const [qb, bb] = await Promise.all([
      this.pub.readContract({ address: this.cfg.chain.quote.address, abi: ERC20, functionName: "balanceOf", args: [this.address] }),
      this.pub.readContract({ address: this.cfg.chain.base.address, abi: ERC20, functionName: "balanceOf", args: [this.address] }),
    ]);
    return { quote: Number(formatUnits(qb, this.cfg.chain.quote.decimals)), base: Number(formatUnits(bb, this.cfg.chain.base.decimals)) };
  }

  async execute(q: Quote, state: BotState): Promise<Fill> {
    const isBuy = q.side === "buy";
    const inF = Number(formatUnits(q.amountIn, q.tokenIn.decimals));
    const outF = Number(formatUnits(q.amountOut, q.tokenOut.decimals));

    if (this.cfg.mode === "paper") {
      const p = state.paper!;
      if (isBuy) {
        p.quoteBalance -= inF + q.gasUsd;
        p.baseBalance += outF;
      } else {
        p.baseBalance -= inF;
        p.quoteBalance += outF - q.gasUsd;
      }
      return { baseDelta: isBuy ? outF : -inF, quoteDelta: isBuy ? -inF : outF, price: q.price, gasUsd: q.gasUsd };
    }

    // LIVE
    const wallet = this.wallet!;
    const account = this.account!;
    const router = this.cfg.chain.swapRouter02;
    const before = await this.balances(state);

    // Approve exactly this trade's amount if needed (never unlimited)
    const allowance = await this.pub.readContract({ address: q.tokenIn.address, abi: ERC20, functionName: "allowance", args: [this.address, router] });
    if (allowance < q.amountIn) {
      const approveHash = await wallet.writeContract({
        account,
        chain: wallet.chain,
        address: q.tokenIn.address,
        abi: ERC20,
        functionName: "approve",
        args: [router, q.amountIn],
      });
      await this.pub.waitForTransactionReceipt({ hash: approveHash, timeout: 90_000 });
    }

    const minOut = (q.amountOut * BigInt(Math.round((100 - this.cfg.maxSlippagePct) * 100))) / 10_000n;
    const hash = await wallet.writeContract({
      account,
      chain: wallet.chain,
      address: router,
      abi: ROUTER,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: q.tokenIn.address,
          tokenOut: q.tokenOut.address,
          fee: this.cfg.chain.poolFee,
          recipient: this.address, // always the bot's own wallet
          amountIn: q.amountIn,
          amountOutMinimum: minOut,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    const receipt = await this.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (receipt.status !== "success") throw new Error(`swap reverted: ${hash}`);

    // Confidence is not proof: check the balances actually changed
    const after = await this.balances(state);
    const baseDelta = after.base - before.base;
    const quoteDelta = after.quote - before.quote;
    if (isBuy ? baseDelta <= 0 : quoteDelta <= 0) throw new Error(`swap mined but balances did not move as expected: ${hash}`);
    const price = Math.abs(quoteDelta / baseDelta);
    const gasUsd = Number(formatUnits(receipt.gasUsed * receipt.effectiveGasPrice, 18)) * price;
    return { baseDelta, quoteDelta, price, gasUsd, txHash: hash };
  }
}
