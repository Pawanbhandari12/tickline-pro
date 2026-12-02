# Tickline Pro: 24/7 BTC/USD & XAU/USD signal server

Runs on your own computer, 24/7:

* **Node.js server**
  * Streams live Binance prices for BTCUSDT (TradingView `BINANCE:BTCUSDT`) and XAUUSDT (TradingView `BINANCE:XAUUSDT.P`).
  * Runs the Smart Money Concepts engine on **15m and 30m candles only**: sweeps, BOS/CHoCH, FVG, order blocks, RSI divergence, EMA 20/50/200, ATR.
  * Sends **browser push notifications** for each signal, with:
    * what happened on the candles,
    * why to take the trade,
    * entry, stop loss, TP1 (1:2) and TP2.
  * **Paper-trades every signal** with realistic fills and fees, then tells you the profit or loss you would have made.
* **Python research pipeline**
  * Downloads all past candles.
  * Replays them through the exact same engine.
  * Trains a model that filters out weaker signals.
  * Writes an honest out-of-sample report.
* **Dashboard**: http://localhost:8080 (TradingView-style chart, bid/ask/spread, alerts, trades, stats).

> **Please read:** no system can be 100% accurate or win 100% of trades. Markets are partly random.
>
> This tool is useful because it is **honest**:
> * every signal is tracked, including the losers;
> * results include fees;
> * the model is tested only on data it never saw.
>
> Use the paper results to judge it for yourself before risking real money. This is not financial advice.

## 1. Install (once)

1. Install **Node.js 20 or newer** (https://nodejs.org) and **Python 3.10 or newer** (https://python.org). On Windows, tick "Add Python to PATH".
2. Unzip this folder, open a terminal in it, and run:

```
npm install
pip install -r research/requirements.txt     # macOS/Linux: pip3 or python3 -m pip
```

## 2. Train on past data (recommended)

```
npm run pipeline
```

This runs three steps:

1. Downloads BTC from 2022 and gold from January 2026, when Binance listed it. Re-running only fetches new candles.
2. Labels every historical signal.
3. Trains the model and writes `research/reports/report.html`. You can also open it from the dashboard: Stats → Model report.

Re-run it every week or two to include new data. The running server picks up the new model automatically.

Without a model, the server still works and pushes every signal.

## 3. Start the server

```
npm start
```

Open **http://localhost:8080**, then click **Notify** and allow notifications.

A test notification confirms push works. After that, alerts arrive even when the tab is closed, as long as the browser is running.

To test without the internet, run `npm run sim`. It starts a fast **simulated** market, and its prices are not real.

## 4. Keep it running 24/7

```
npm install -g pm2
pm2 start server/index.js --name tickline
pm2 save
pm2 startup        # follow the printed instruction so it starts at boot
```

Logs: `pm2 logs tickline`. Also set your computer to **never sleep** (Windows: Settings → System → Power; macOS: System Settings → Energy).

## How the trading rules work

| Step | Rule |
|---|---|
| Timeframes | Signals only on closed **15m and 30m** candles (enforced in `server/index.js`). The 4h chart supplies higher-timeframe zones. |
| Pre-alert | A sweep, divergence or zone touch near a key level means "watch for confirmation". |
| Signal | Needs ≥ 3 confluences, including a CHoCH or BOS confirmed on a candle **close**. |
| Entry | CHoCH/BOS: market order at the next price. FVG/OB retest: limit order at the zone edge, valid 3 candles. |
| Stop loss | Beyond the sweep, OB or swing, plus 0.5 × ATR. Signals are skipped if the stop is wider than 5 ATR, or so tight that fees exceed 0.5R. |
| Targets | TP1 = 1:2 (close half, stop to entry). TP2 = next untouched liquidity, at least 1:3. |
| Result | WIN = TP1 reached before the stop. If one candle touches both, it counts as a loss. Fees (0.05% per side) are deducted. |
| Sizing | 1% of the paper balance at risk per trade. |

All settings are in `config.json` (restart after editing). Balance, risk and the push threshold can be changed from Settings in the dashboard.

## Checks

`npm test` runs automated checks:

* detection rules;
* fills, stops, targets and fees;
* **no look-ahead** (every signal is identical when future candles are removed);
* the 15m/30m restriction;
* that Python and JavaScript models give identical probabilities.

## Notes

* Binance is blocked in some countries (for example the USA). The server needs `api.binance.com` and `fapi.binance.com`.
* The dashboard only listens on your own computer. `npm start -- --lan` opens it to your home network.
* Your broker (e.g. Exness) quotes its own bid/ask, so its prices differ slightly from Binance. Compare on TradingView with the symbols above.

## Vercel (static dashboard only)

Vercel cannot run the 24/7 server (it needs a process that never stops; Vercel only runs short functions). `vercel.json` and `.vercelignore` deploy just the dashboard from `public/` as a static site, with no build step. The build was tested with the Vercel CLI.

1. Vercel → Add New → Project → import this repo.
2. Leave Framework Preset on **Other** and Root Directory empty. The settings come from `vercel.json`.
3. Deploy.

In that mode the page connects to Binance directly from the browser. Alerts and paper trades run only while the tab is open, and there are no push notifications. For real 24/7 alerts, run the server on your own computer or a VPS (Railway, Render, Fly.io or a small VPS all work).
