/* Tickline Pro server — run with `npm start` (live Binance data) or `npm run sim` (offline simulation). */
const fs = require("fs");
const path = require("path");
const C = require("../public/smc.js");
const {Desk} = require("./desk");
const web = require("./web");

const args = process.argv.slice(2);
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "config.json"), "utf8"));
cfg.notify = {preAlerts:true, tradeUpdates:true, minProbability:null, ...(cfg.notify || {})};
// Trades are only taken on the 15m and 30m charts (by design). Anything else in config.json is rejected.
const TRADE_TFS = ["15m", "30m"];
for (const tf of cfg.timeframes) if (!TRADE_TFS.includes(tf)) throw new Error(`config.json timeframes may only be 15m and/or 30m (found "${tf}")`);

let feed;
if (args.includes("--sim")){
  const {SimFeed} = require("./sim");
  const speed = +(args.find(a => a.startsWith("--speed="))?.split("=")[1] || 30);
  feed = new SimFeed(cfg.symbols, cfg.timeframes, speed);
  console.log(`[sim] SIMULATED market at ${speed}x speed. Prices are not real. Use "npm start" for live Binance data.`);
} else {
  const B = require("./binance");
  feed = new B.Feed(cfg.symbols, cfg.timeframes);
  feed.klines = B.klines; feed.prevDailyClose = B.prevDailyClose;
}

const desk = new Desk(cfg, feed);
feed.on("trade", t => desk.onTrade(t));
feed.on("kline", k => desk.onKline(k).catch(e => console.error("[desk] kline error:", e)));
feed.on("reconnected", ({symbols}) => symbols.forEach(s => desk.catchUp(s).catch(e => console.error("[desk] catch-up error:", e.message))));
feed.on("book", b => { desk.book[b.sym] = b; });

const host = args.includes("--lan") ? "0.0.0.0" : "127.0.0.1";
web.start(desk, cfg, host);
feed.start();
desk.init().catch(e => { console.error("[desk] could not load history from Binance:", e.message); console.error("Check your internet connection. Binance is blocked in some countries (for example the USA)."); process.exitCode = 1; });

setInterval(() => { const s = desk.stats().all; console.log(`[status] ${new Date().toISOString()} · trades ${s.signals} · open ${s.open} · pending ${s.pending} · closed ${s.closed} · win rate ${s.winRate == null ? "—" : (s.winRate * 100).toFixed(1) + "%"} · net ${s.netR.toFixed(2)}R`); }, 10 * 60000);
process.on("uncaughtException", e => console.error("[fatal]", e));
process.on("unhandledRejection", e => console.error("[unhandled]", e));
