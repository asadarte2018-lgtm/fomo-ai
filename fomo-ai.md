# FOMO AI

A cloud crypto signal bot with a phone dashboard and Telegram alerts. It runs free on GitHub, so it keeps scanning while your phone is off.

It reads public market data, scores each coin, screens for rug-pull and pump-and-dump warning signs, and tells you BUY, SELL, HOLD or AVOID with an entry, stop and targets. It paper trades every viable BUY so you can judge the signals before using real money. **It never touches your wallet and cannot place trades.** You trade manually in Fomo if you agree with a signal.

## Read this first: the $25 problem

Fomo's published spot fee is 0.5% per trade with a minimum of about $0.95 per trade. On a $20 position that is about $1.90 to get in and out, so the price has to rise roughly 10% before you break even. Most setups can't clear that while keeping a sensible stop, so at $25 the bot will usually say a BUY is "not worth it at your balance" and tell you the balance where it would be. That is the bot doing its job, not a bug. Use the paper portfolio and backtest to learn whether the signals are any good before you decide anything. If Fomo shows you different fees, update `fees` in `config.json`.

## Fomo integration

Fomo does not publish an official developer API. Third-party "Fomo API" sites exist but are not Fomo products, so this app does not use them and never connects to your Fomo account. Signals come from Coinbase Exchange, GeckoTerminal and DexScreener (prices), and RugCheck and GoPlus (contract safety). Each signal card has a "Copy token address" button so you can paste it into Fomo's search.

**Never give anyone or any app your recovery phrase or private keys. This project never asks for them.**

## What's in the project

| File | Purpose |
|---|---|
| `fomo.mjs` | Scanner, indicators, signal engine, safety checks, paper trader, backtester, Telegram alerts |
| `config.json` | Your settings: watchlist, fees, risk limits, filters |
| `index.html` | The dashboard |
| `.github/workflows/scan.yml` | Runs the scanner every 10 minutes in the cloud |
| `data/` | Created automatically: `state.json` and `backtest.json` |

## Setup from your iPhone (about 20 minutes)

You need a free GitHub account and Telegram. Use Safari for GitHub.

### 1. Get the files onto your phone
Save the `fomo-ai.zip` file to the Files app and tap it once to unzip. You'll get a `fomo-ai` folder.

### 2. Create the repository
1. In Safari go to github.com, sign in, tap **+** then **New repository**.
2. Name it `fomo-ai`, choose **Public**, and tick **Add a README file**. Tap **Create repository**.
   Public is needed for free unlimited Actions minutes and free GitHub Pages. Your Telegram details stay private in Secrets; only signals and paper trades are visible.

### 3. Upload the code
1. In the repository tap **Add file** then **Upload files**, then **choose your files**.
2. From the unzipped folder pick `fomo.mjs`, `config.json`, `index.html` and `README.md`. Tap **Commit changes**.

### 4. Create the workflow file
1. Tap **Add file** then **Create new file**.
2. In the name box type exactly `.github/workflows/scan.yml` (the slashes create the folders).
3. Open `scan.yml` from the unzipped folder, select all, copy, and paste it into the editor. Tap **Commit changes**.

### 5. Make a Telegram bot
1. In Telegram, open **@BotFather**, send `/newbot`, and follow the prompts. Copy the token it gives you (looks like `123456:ABC-...`).
2. Open your new bot and send it any message, such as `hi`.
3. In Safari open `https://api.telegram.org/botYOUR_TOKEN/getUpdates` (replace YOUR_TOKEN). Find `"chat":{"id":` and copy the number after it. That is your chat ID.

### 6. Add the secrets
If GitHub settings look cramped, tap **aA** in Safari's address bar and choose **Request Desktop Website**.
1. Repository **Settings** then **Secrets and variables** then **Actions** then **New repository secret**.
2. Name `TELEGRAM_BOT_TOKEN`, value your bot token. Save.
3. Add another: name `TELEGRAM_CHAT_ID`, value your chat ID. Save.

### 7. Allow the workflow to save results
**Settings** then **Actions** then **General**. Under **Workflow permissions** choose **Read and write permissions** and save.

### 8. Test and run
1. Open the **Actions** tab. If asked, tap the button to enable workflows.
2. Tap **FOMO AI** then **Run workflow**, choose `test-telegram`, and run it. You should get a Telegram message within a minute.
3. Run it again with `scan`. When it finishes (green tick), a `data` folder appears in the repository.
4. Run it once more with `backtest`.

### 9. Turn on the dashboard
1. **Settings** then **Pages**. Under **Build and deployment** choose **Deploy from a branch**, branch `main`, folder `/ (root)`. Save.
2. After a minute or two the page shows your address, like `https://YOURNAME.github.io/fomo-ai/`.
3. Open it in Safari, tap **Share** then **Add to Home Screen**. It now opens like an app.

From here it runs on its own every 10 minutes.

## Using it

- **Signals:** BUY cards show entry, stop, two targets, a bar showing how much of the move costs eat, and whether the trade fits your balance. Tap "Why" for every check, indicator value and warning.
- **Markets:** live prices. A green dot means the price came straight from the exchange in the last 15 seconds; grey means it's from the last cloud scan.
- **Portfolio and History:** the paper portfolio. Anything with a striped, dashed background is simulated.
- **Backtest:** two views per coin. "Your account" applies your balance, minimum fees and rules. "Signal quality" ignores account size to show whether the signals themselves had an edge.

To change settings, open `config.json` on GitHub, tap the pencil, edit, and commit. Add a Solana or Base meme coin to `watchlist` with its token address.

To start the paper portfolio over, run the workflow with `reset-paper`.

## How signals work

Everything uses 1-hour candles.

- **AVOID** if any safety check fails: contract flags from RugCheck or GoPlus (honeypot, owner can mint or change balances, high tax, unverified source), pools younger than 72 hours or under $100k liquidity, pumps (over 25% in an hour or 80% in a day), dumps, volume many times liquidity, few wallets making most buys, or no sells. Meme coins whose contract can't be checked are also AVOID.
- **BUY** needs all of: price above the 200 EMA, 21 EMA above 40 EMA, an entry trigger (9 EMA crossing the 21, or a pullback to the 21 that holds), a rising positive MACD histogram, RSI 45–68, price not overextended, a technical score of 70+, risk score within your limit, and Bitcoin not in a downtrend. The stop goes under the recent swing low (1–3 ATR); target 1 is 3x that risk, target 2 is 5x.
- **Cost check:** the BUY is only "viable" if reward:risk is still 1.5 or better after fees, slippage, token tax and network fees, and a stop-out loses no more than 10% of your balance.
- **SELL** means exit if you hold: price lost the 40 EMA with bearish momentum, a confirmed downtrend, or RSI over 80 with fading momentum.
- **HOLD** means wait. Not trading is the default.

## Honest limits

- Signals are rules, not predictions. No accuracy is claimed. Judge them by the paper results over weeks, not days.
- GitHub's schedule is best effort: runs can be 5–20 minutes late, so alerts are near real time, not instant. Each scan takes about 1–2 minutes.
- Free APIs can rate-limit or fail. Failures appear as "data issues" on the dashboard and the affected coins are skipped or marked AVOID.
- Safety scanners can miss new scam techniques. A clean check is not a guarantee.
- The backtest uses coins that still exist, today's liquidity, and short history. It can make a strategy look better than it is.
- This is an educational tool, not financial advice. Only risk money you can afford to lose.

## Troubleshooting

- **No Telegram message:** re-check both secrets, and make sure you messaged your bot before calling getUpdates.
- **Workflow fails at "Save results":** step 7 (read and write permissions) is missing.
- **Dashboard says no scan data:** run the `scan` workflow, wait for the green tick, then reload.
- **Scans stopped:** GitHub pauses schedules in repositories with no activity for 60 days. The bot's own commits normally prevent this; if it happens, open Actions and re-enable the workflow.
