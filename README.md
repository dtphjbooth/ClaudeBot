# AI Trader: Phase 1

A crypto trend-following bot that scans **BNB, ETH, BTC, SOL, XRP, ADA, DOGE, CAKE, UNI, DOT, LINK, LTC, AVAX, ZEC, NEAR, BCH, ATOM and FIL** on BNB Chain (PancakeSwap v3), or ETH on Base (Uniswap v3). Code watches the market every few seconds. Claude is only asked when code spots a possible trend, and a hard-coded risk engine has the final say on every trade. Its wallet is a normal account you can view in MetaMask.

```
Scout (code)   -> candles + indicators for every coin         src/market.ts
Funnel (code)  -> triggers; strongest signal goes to the AI   src/triggers.ts
Analyst (AI)   -> 6 separate questions, sent in parallel      src/judge.ts
Strategist     -> fixed thresholds turn answers into actions  src/policy.ts
Risk Officer   -> hard limits, no model gets a vote           src/risk.ts
Approval       -> Telegram YES/NO on buys (switchable)        src/telegram.ts
Trader         -> best pool route, simulated, then swapped    src/executor.ts
Journal        -> every decision + reason to journal.jsonl    src/state.ts
```

## What the bot can and can't do

**It can:** buy and sell the coins in `ASSETS` against USDT from its own wallet, up to `MAX_POSITIONS` coins at once (default 2, each an equal share of the account, 5% kept in USDT, $20 minimum), and approve the router for the exact trade amount only.

**Coins:** on BNB Chain, everything except BNB is a **Binance-Peg** token: issued by Binance and backed 1:1 by coins Binance holds. They track the real price, but you're trusting Binance's reserves. **XLM and EGLD are not included**: its Binance-Peg token trades only a few thousand dollars a day, and lookalike "XLM" tokens on BNB Chain are a scam risk.

**Extra checks:** at startup each coin's token contract is read on-chain and any mismatch disables that coin. Every live swap is simulated first, and nothing is sent if the simulation fails. The bot finds the best PancakeSwap route (direct, or via WBNB) and refreshes it every 10 minutes.

**It can't:** send funds to any other address (every swap pays back to itself, and there is no transfer function in the code), change its own limits, or touch your main wallet.

**Exits never wait:** stop loss, take profit and trailing stop are executed by code with no AI vote and no approval. If the AI is unreachable while holding on an exit signal, the bot sells to safety.

## Strategy lab (`/backtest DAYS [wide]`)

Replays past prices (default **365 days**) through the bot's real signal and exit code and compares **96 combinations**: candle size (**4-hour, daily**) × entry style (**trend**, **pullback** or **both**) × **bear-market switch** (only buy when bitcoin's daily close is above its 50-day average) × **sentiment filter** (Crypto Fear & Greed 25–90 and at least half the coins in 1-hour uptrends) × exit style (fixed or volatility-scaled) × **1 or 3 positions at once**. Exits need two-candle confirmation; dip buys are off.

- **Real costs** per coin from live on-chain quotes; **buy-and-hold** comparison for context.
- **Wide:** `/backtest 365 wide` adds the 30 most traded Binance coins as research (marked * if not tradable by the bot).
- **Chosen by family:** the pick comes from the family (candle × entry × exit) where most variations made money in the tuning period, so one lucky setting can't win on its own.
- **Trade size:** the pick is replayed at the current cap and at 25%, 50% and 100% of the account per trade, with the worst drop from a peak for each.
- **Wide runs** also show the pick on the bot's own coins only, and must pass on them.
- **Dip-buy study** (third message): buying oversold bounces on daily candles: RSI ≤ 25/30/35 after a 10%/20%+ drop over 15 days, once an up-day appears, with the main exits or quicker bounce exits. Dips ignore the bear-market switch, volatility and sentiment filters on purpose (they're crash trades). Shown alone and added on top of the live setup; it suggests `DIP_*` settings only if it made money in both periods and improves the live setup.
- **Exit study** (second message): is the bot selling too early? Shows how winners exited, how far coins moved 10 and 20 candles after each sale, and replays the pick with profit targets of 4×/6×/8× ATR or none, trailing stops of 2×/3× ATR, and **re-entry** (buy back when a coin sold by its trailing stop or target closes above its old peak within 20 candles, filters still apply). Settings: `ATR_TARGET_MULT=0` = no target; `UNCAPPED_EXITS=true` lifts the 25% target / 8% trailing caps (the 8% stop cap stays). Re-entry is lab-only for now.
- **No fitting the past:** chosen on the first two-thirds, checked on the unseen last third. Passes only with 30+ trades, profit in both periods, mostly profitable neighbours and a family that holds up unseen; the report then lists the Railway variables to set. Multi-position trading is lab-only until it proves itself.

Sentiment data: Crypto Fear & Greed Index by [alternative.me](https://alternative.me/crypto/fear-and-greed-index/).

**Live defaults (since lab v3):** 4-hour candles, volatility-scaled exits, confirmed "trend ended" exits, bear-market switch on, dip buys off. Claude is asked at most once per candle per coin.

## Coin discovery (`TOKEN_MODE=discover`)

Finds new coins on BNB Chain that aren't on the fixed list. Most new coins are scams, so every candidate has to survive a funnel before Claude is even asked:

1. **Discover:** GeckoTerminal's new, trending and top BNB Chain pools, every 5 minutes. Two lanes: **new coins** (pools 3 hours to 30 days old) and **movers** (established coins that are spiking now: up 2%+ in the last hour, or trading at 2x+ their normal volume, with $250k+ liquidity). Coins already up 40%+ in an hour are skipped as too late to chase.
2. **Free cut:** new coins at least 3 hours old with $50k+ liquidity (movers $250k+), $20k+ volume in the last hour, 30+ buyers *and* sellers, not crashing, and no "everyone buys, nobody sells" honeypot pattern.
3. **Contract facts (GoPlus):** verified source; not upgradeable (big, widely held established coins may be upgradeable or mintable by their issuer, as bridged tokens often are); no minting, balance changes, hidden owner, self-destruct, pausing, blacklist, changeable tax or cooldown; buy/sell tax ≤ 5%; 300+ holders; no wallet over 10%, top wallets under 40%.
4. **Sell simulation (honeypot.is):** rejects honeypots and high-risk results.
5. **Pool math:** a PancakeSwap v3 route must exist, match the market price within 5%, and lose under 3% on an instant buy-then-sell.
6. **Watch:** survivors get 1-minute candles and the normal *trend* triggers (no dip-buying unknown coins). Claude gets an extra question: the probability that it's a scam or about to collapse. Above 30% means no buy.
7. **Smaller, wider limits:** $15 per trade, 8% target, 4% stop, 3% trailing. A coin with no trades in the last ~2.5 minutes can't be bought.

Rejected coins are **benched by reason**: honeypots, high taxes and dangerous contract features are banned for good, while "too new" or "too quiet" get re-checked later. `/discover` in Telegram, and the dashboard's Coin discovery panel, show the watchlist and recent rejections.

Discovery is **on by default in paper mode and off by default in live mode**. Set `TOKEN_MODE=discover` to use it live.

**Not held back by bitcoin:** discovered coins (all three lanes) buy on their own signals even while the bear-market switch blocks the main coins (`DISCOVERY_IGNORE_BEAR_SWITCH=true`). `/status` and the dashboard show a **scorecard per lane** (main, trending, new, movers) so you can see which parts actually make money.

**Its own slot:** discovered coins use `DISCOVERY_MAX_POSITIONS` (default 1) on top of `MAX_POSITIONS`, so a discovery trade never blocks the main strategy.

**Trend lane** (`DISCOVERY_TREND`): big, long-established BNB Chain coins that aren't on your list ($1M+ liquidity, $300k+ daily volume, pools 130+ days old). They pass the same contract and sell checks, then get **daily candles and the main strategy's own rules** (bear-market switch, trend entry, volatility exits). These coins can't be lab-tested (no Binance history), so each trade is **half a normal share**. Shown as 🔭 TRENDING COIN.

## Scout (news agent, `SCOUT=true`)

A separate agent with its own timer (every 30 min) and its own Claude call (Haiku by default, about a cent a run). It never trades. It reads Cointelegraph, Decrypt, CryptoSlate and The Block headlines and writes a brief:

- **market mood** in one line;
- for each coin the bot trades, holds or watches that's in the news: **news risk** (0–1: hack, exploit, delisting, lawsuit, regulator, insolvency), **sentiment** and a one-line summary;
- up to 5 coins **outside your list** that the news suggests are worth a look.

The brief fuels the other agents: the **Analyst** (Claude's six questions) sees it with every decision; the **policy** blocks buys when news risk is above 0.6; a **held coin** rated 0.8+ gets an exit review; and **Discovery** looks the suggested coins up on BNB Chain (they still go through every safety check). If nothing new has been published, it skips the AI call. `/news` in Telegram and the dashboard's Scout panel show the latest brief. Headlines are treated as untrusted data.

## Cash, deposits and the daily limit

- **Adding money:** in live mode just send USDT to the bot wallet. The bot spots it within the hour (or at the next buy), tells you on Telegram, and spends it: trade sizes are a share of the whole account. Deposits and withdrawals are tracked separately, so they never show up as profit or loss. In paper mode use `/deposit 100` or `/withdraw 50`.
- **Daily loss limit:** `DAILY_LOSS_LIMIT_PCT=5` stops buying for the rest of the day after losing 5% of the account value it had at the start of the day (it grows with deposits and profits).
- **Losing streak:** buying halts after `MAX_CONSECUTIVE_LOSSES=6` losses in a row and resumes the next day (trend following loses about 3 trades in 4, so this is normal; the lab works the same way).

## Wallet check (live mode)

At startup (once prices are in) and every hour, the bot compares the wallet's real balances with what it remembers:

- **Coins it isn't managing** (worth $2+): you get a Telegram alert. These have no stop loss. Send `/adopt COIN` to have the bot protect one with the normal stop, target and trailing stop from today's price, or sell it in MetaMask.
- **A position that's gone** (e.g. sold manually in MetaMask): the bot stops tracking it and tells you.
- **Less of a coin than expected:** it tracks what's really there.
- **Low gas:** under $1 of BNB triggers a top-up reminder, since stop-loss sells need gas.

## The switches

| Variable | Values | What it does |
|---|---|---|
| `TRADING_MODE` | `paper` / `live` | Paper simulates fills from real on-chain quotes. Live also needs `I_UNDERSTAND_REAL_MONEY=yes`. |
| `APPROVAL_MODE` | `telegram` / `off` | `telegram`: every buy waits for your YES. `off`: fully automatic. Default: off in paper, telegram in live. |
| `TOKEN_MODE` | `whitelist` / `discover` | `discover` adds new coins that pass the safety funnel (default in paper mode). |
| `KILL_SWITCH` | `true` / `false` | Stops all trading at once. |

Telegram commands: `/status`, `/scan` (how close each coin is to a signal), `/discover` (coin discovery watchlist and rejections), `/testbuy COIN` (paper only: runs the full buy cycle without waiting for a signal), `/adopt COIN` (live: manage a coin found in the wallet with the normal stops), `/stop` (pause new buys), `/resume`, `/clearhalt` (after a halt), `/calibration` (is the AI's confidence honest?), `/repin` (accept a new Claude version).

**Two setups:** *Trend* buys breakouts and momentum moves. *Dip* (`DIP_BUYS=true`) buys sharply oversold coins once a candle turns back up, so the bot has something to do in falling markets. Dip positions are managed by stop loss / take profit / trailing stop only. Dip buys are riskier: sometimes the dip keeps dipping.

## Safeguards from Kiyoro's article

- **One judgment per question.** Regime, buying pressure, setup score (0–3), exhaustion, action + confidence, and data quality are six separate calls sent at once. If any one fails or comes back malformed, there is no verdict: buys are blocked and exit signals flatten to safety.
- **Model version pin.** The thresholds are tuned to one exact Claude version. If a different version answers, buying halts and you get a message. Check `/calibration`, then `/repin` to accept it.
- **Data loss.** If the price feed fails, it retries twice. Then it halts buying and, if holding, sells using the on-chain price. Buying re-enables automatically when data returns.
- **Error ladder.** The AI client retries overload and rate-limit errors with increasing waits, and never retries malformed requests. After 3 AI failures or 5 loop errors in a row, buying halts and you're messaged.
- **Calibration.** A price is logged every minute. `/calibration` (or `npm run calibration`) groups the AI's answers by stated confidence and shows how often each came true 15 minutes later, with a Brier score. Aim for at least ~50 answers per question before trusting the numbers or raising size.

## Setup

### 1. Bot wallet (MetaMask)
1. In MetaMask, **create a new account** just for the bot. Never use your main account.
2. Add the BNB Smart Chain network.
3. Fund it with a small amount of **USDT (BEP20)**, plus about $5 of **BNB** for gas.
4. Live mode only: Account details → Show private key. This goes into Railway as `BOT_PRIVATE_KEY`. Never paste it anywhere else.

### 2. Telegram
1. Message **@BotFather** → `/newbot` → copy the token into `TELEGRAM_BOT_TOKEN`.
2. Send your new bot any message, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` and copy `chat.id` into `TELEGRAM_CHAT_ID`.

### 3. Anthropic API key
Create one at console.anthropic.com → `ANTHROPIC_API_KEY`. Set a monthly spend limit there too.

### 4. Railway
1. New Project → Deploy from GitHub repo → pick this **private** repo.
2. Variables: add everything from `.env.example`. Start with `CHAIN=bnb` and `TRADING_MODE=paper` (paper trades automatically; live asks before each buy).
3. Add a **Volume** mounted at `/data`. **Without it, cash, positions, P&L and the trade log reset on every deploy.** The bot warns you in Telegram at startup if no volume is attached, and says "History restored" when it is.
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

## 📈 Stock desk (Roan's build, paper trading on Alpaca)

A separate desk for US stocks and ETFs that follows Roan's article, not the crypto bot's logic. Its rules are in **STOCK_DESK_RULES.md** (Roan's Desk Rules: $10k paper, 1% risk a trade, 2% daily loss, 5 positions, 2-10 day swing trades, never penny stocks, leverage, earnings, Fed or CPI days).

**Turn it on:** create a free Alpaca paper account (Trading API, not Broker API) and add `ALPACA_KEY_ID` and `ALPACA_SECRET` in Railway. The desk can only reach Alpaca's **paper** trading address. Optional: reset the Alpaca paper balance to $10,000 to match the rules, and add a free `ALPHAVANTAGE_KEY` as a second source of earnings dates.

**Six agents, one job each.** Every idea moves Scout → Chart Analyst → Strategist → Risk Officer → Trader and can't skip a step (enforced in code).

| Agent | What it does | Who does the work |
|---|---|---|
| Scout | News (Alpaca/Benzinga), top movers and most-active stocks; top 5 findings as TICKER, WHAT HAPPENED, SOURCE, TIMESTAMP, WHY IT MATTERS; "no signal" if nothing | Claude (Haiku), every source checked by code |
| Chart Analyst | Daily and 4-hour trend, support/resistance, RSI, 50/200-day averages, volume vs 20-day average, the Desk Signal; scores 1-10, passes 7+ | Indicators in code, score by Claude (Sonnet) |
| Strategist | Entry at the breakout level, stop (ATR multiple), target (reward:risk), size from the 1% rule; backtests the same rules on 3+ years with fees and slippage; rejects < 30 trades, a losing latest year, or one-setting wonders | Claude picks the stop/target from a fixed menu; code backtests |
| Risk Officer | Final veto: 1% per trade, total exposure, cash (no leverage), 5 positions, 2% daily loss, correlation (two similar bets count as one), earnings in the hold, Fed/CPI on the entry day or the next; stamps APPROVED with the time; 4:15 PM review of every stop | Code only: a prompt is a rule, code is a wall |
| Trader | Every 15 min: when an APPROVED plan's Desk Signal prints BUY, a limit order with the stop and target attached on fill; never chases > 0.5%; never changes a plan | Code |
| Chief of Staff | Runs the schedule, morning brief 7:30 AM ET, close report 4:30 PM ET, Sunday 6 PM review (paper vs backtest; pauses a drifting strategy), kill switch | Code + Claude (Haiku) for the writing |

**Kill switch** (cancels every order, closes every position, pauses the Trader, messages you): 2% daily loss, 3 losing trades in a row, prices not updating, a fill more than 0.5% from plan, or anything trying to skip the route.

**Commands:** `/stocks` (status) · `/stockwhy [DAYS]` (where ideas stopped on the route, and what each approved plan still needs for its Desk Signal) · `/stockjournal` · `/stockscan` (run the Scout now) · `/stocklab [YEARS]` (the Desk Signal plan on the whole watchlist, every stop/target setting, Roan's gates, vs holding SPY) · `/stockpause` · `/stockresume` · `/stockclear` (after a kill switch). The full **Trade Journal** (Roan's columns) is on the dashboard at `/stocks`, with a CSV download.

**Desk Signal** (Roan's indicator) is computed in code; `pine/desk-signal.pine` is the same indicator for a TradingView chart if you want to look at it.

**Honest limits:** paper accounts get IEX data (one exchange), so volume is partial; Fed and CPI dates are built in through 2027; earnings dates come from Nasdaq's public calendar (if it can't be reached, stocks are refused rather than guessed: ETFs still trade); the backtest uses daily bars, so the breakout is assumed to fill at the level unless the stock opens more than 0.5% above it.
