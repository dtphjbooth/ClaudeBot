# AI Trader: Phase 1

A crypto trend-following bot for **Base** (or BNB Chain). Code watches the market every few seconds. Claude is only asked when code spots a possible trend, and a hard-coded risk engine has the final say on every trade. Its wallet is a normal account you can view in MetaMask.

```
Scout (code)   -> candles + indicators every POLL_SEC         src/market.ts
Funnel (code)  -> breakout / momentum / exit triggers         src/triggers.ts
Analyst (AI)   -> 6 separate questions, sent in parallel      src/judge.ts
Strategist     -> fixed thresholds turn answers into actions  src/policy.ts
Risk Officer   -> hard limits, no model gets a vote           src/risk.ts
Approval       -> Telegram YES/NO on buys (switchable)        src/telegram.ts
Trader         -> Uniswap v3 swap, paper or live              src/executor.ts
Journal        -> every decision + reason to journal.jsonl    src/state.ts
```

## What the bot can and can't do

**It can:** buy and sell the whitelisted pair (WETH/USDC on Base, WBNB/USDT on BNB) on Uniswap v3 from its own wallet, and approve the router for the exact trade amount only.

**It can't:** send funds to any other address (every swap pays back to itself, and there is no transfer function in the code), change its own limits, or touch your main wallet.

**Exits never wait:** stop loss, take profit and trailing stop are executed by code with no AI vote and no approval. If the AI is unreachable while holding on an exit signal, the bot sells to safety.

## The switches

| Variable | Values | What it does |
|---|---|---|
| `TRADING_MODE` | `paper` / `live` | Paper simulates fills from real on-chain quotes. Live also needs `I_UNDERSTAND_REAL_MONEY=yes`. |
| `APPROVAL_MODE` | `telegram` / `off` | `telegram`: every buy waits for your YES. `off`: fully automatic. |
| `TOKEN_MODE` | `whitelist` / `open` | `open` (any token, behind a safety funnel) is Phase 2. |
| `KILL_SWITCH` | `true` / `false` | Stops all trading at once. |

Telegram commands: `/status`, `/stop` (pause new buys), `/resume`, `/clearhalt` (after a halt), `/calibration` (is the AI's confidence honest?), `/repin` (accept a new Claude version).

## Safeguards from Kiyoro's article

- **One judgment per question.** Regime, buying pressure, setup score (0–3), exhaustion, action + confidence, and data quality are six separate calls sent at once. If any one fails or comes back malformed, there is no verdict: buys are blocked and exit signals flatten to safety.
- **Model version pin.** The thresholds are tuned to one exact Claude version. If a different version answers, buying halts and you get a message. Check `/calibration`, then `/repin` to accept it.
- **Data loss.** If the price feed fails, it retries twice. Then it halts buying and, if holding, sells using the on-chain price. Buying re-enables automatically when data returns.
- **Error ladder.** The AI client retries overload and rate-limit errors with increasing waits, and never retries malformed requests. After 3 AI failures or 5 loop errors in a row, buying halts and you're messaged.
- **Calibration.** A price is logged every minute. `/calibration` (or `npm run calibration`) groups the AI's answers by stated confidence and shows how often each came true 15 minutes later, with a Brier score. Aim for at least ~50 answers per question before trusting the numbers or raising size.

## Setup

### 1. Bot wallet (MetaMask)
1. In MetaMask, **create a new account** just for the bot. Never use your main account.
2. Add the Base network.
3. Fund it with a small amount of USDC, plus about $5 of ETH on Base for gas.
4. Live mode only: Account details → Show private key. This goes into Railway as `BOT_PRIVATE_KEY`. Never paste it anywhere else.

### 2. Telegram
1. Message **@BotFather** → `/newbot` → copy the token into `TELEGRAM_BOT_TOKEN`.
2. Send your new bot any message, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id` into `TELEGRAM_CHAT_ID`.

### 3. Anthropic API key
Create one at console.anthropic.com → `ANTHROPIC_API_KEY`. Set a monthly spend limit there too.

### 4. Railway
1. New Project → Deploy from GitHub repo → pick this **private** repo.
2. Variables: add everything from `.env.example`. Start with `TRADING_MODE=paper` and `APPROVAL_MODE=telegram`.
3. Add a **Volume** mounted at `/data` (keeps the journal and P&L across restarts).
4. Railway runs `npm run build` and then `npm start`. Watch the logs; you should get a "Bot started" message in Telegram.

## The trust ladder (don't skip rungs)

1. **Paper, 2 weeks.** Read the journal and `/calibration`. Are the AI's 0.8s right about 80% of the time? Are the trades it takes sensible?
2. **Live, approval on, tiny size.** `MAX_TRADE_USD=10`. You tap YES on each buy.
3. **Live, approval off, tiny size.** Let it run alone for a week or two.
4. **Raise limits slowly.** Never raise size and change the strategy in the same week.

## Local run
```bash
npm install
cp .env.example .env   # fill in, set DATA_DIR=./data
npm run dev
npm test               # offline tests of triggers, policy, risk, calibration and the AI judge
npm run calibration    # calibration report from DATA_DIR
```

## Not financial advice
This is software that can lose money quickly. Only fund the bot wallet with what you can afford to lose.
