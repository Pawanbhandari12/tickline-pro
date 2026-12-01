/* Binance market data: REST backfill + WebSocket streams with automatic reconnect.
   BTCUSDT  -> Binance spot            (TradingView: BINANCE:BTCUSDT)
   XAUUSDT  -> Binance USD-M gold perp (TradingView: BINANCE:XAUUSDT.P) */
const WebSocket = require("ws");
const {EventEmitter} = require("events");

const MARKETS = {
  spot: {rest:["https://api.binance.com/api/v3", "https://data-api.binance.vision/api/v3"], ws:["wss://stream.binance.com:9443/stream", "wss://data-stream.binance.vision/stream"]},
  fut:  {rest:["https://fapi.binance.com/fapi/v1"], ws:["wss://fstream.binance.com/stream", "wss://fstream.binance.com:443/stream"]},
};
const MARKET_OF = {BTCUSDT:"spot", XAUUSDT:"fut"};

async function rest(mk, p){
  let err;
  for (const h of MARKETS[mk].rest){
    try { const r = await fetch(h + p, {signal:AbortSignal.timeout(15000)}); if (r.ok) return await r.json(); err = new Error(`HTTP ${r.status} ${await r.text()}`); }
    catch (e) { err = e; }
  }
  throw err;
}
const toBar = (r, now) => ({time:r[0] / 1000, open:+r[1], high:+r[2], low:+r[3], close:+r[4], volume:+r[5], closed: r[6] < now});
async function klines(sym, tf, {limit = 1000, startTime, endTime} = {}){
  const mk = MARKET_OF[sym];
  let q = `/klines?symbol=${sym}&interval=${tf}&limit=${limit}`;
  if (startTime) q += `&startTime=${startTime}`; if (endTime) q += `&endTime=${endTime}`;
  const rows = await rest(mk, q), now = Date.now();
  return rows.map(r => toBar(r, now));
}
async function prevDailyClose(sym){
  const rows = await rest(MARKET_OF[sym], `/klines?symbol=${sym}&interval=1d&limit=2`);
  return rows.length >= 2 ? +rows[0][4] : null;
}

class Feed extends EventEmitter {
  constructor(symbols, timeframes){ super(); this.symbols = symbols; this.timeframes = timeframes; this.socks = {}; this.lastMsg = {}; this.status = {}; }
  start(){
    for (const mk of new Set(this.symbols.map(s => MARKET_OF[s]))) this.connect(mk, 0, 0);
    // watchdog: a silent socket for 60 s is treated as dead
    setInterval(() => { for (const mk in this.socks){ if (Date.now() - (this.lastMsg[mk] || 0) > 60000 && this.socks[mk]) { console.warn(`[feed] ${mk} silent for 60s, reconnecting`); try { this.socks[mk].terminate(); } catch (e) {} } } }, 15000);
  }
  connect(mk, hostIdx, fails){
    const syms = this.symbols.filter(s => MARKET_OF[s] === mk), lc = s => s.toLowerCase();
    const streams = syms.flatMap(s => [`${lc(s)}@aggTrade`, `${lc(s)}@bookTicker`, ...this.timeframes.map(tf => `${lc(s)}@kline_${tf}`)]);
    const url = MARKETS[mk].ws[hostIdx % MARKETS[mk].ws.length] + "?streams=" + streams.join("/");
    const ws = new WebSocket(url, {handshakeTimeout:10000});
    this.socks[mk] = ws;
    let opened = false; const downSince = this.status[mk]?.downSince || null;
    ws.on("open", () => {
      opened = true; this.lastMsg[mk] = Date.now();
      this.status[mk] = {ok:true, since:Date.now(), downSince:null};
      console.log(`[feed] ${mk} connected (${syms.join(", ")})`);
      this.emit("status", this.status);
      if (downSince) this.emit("reconnected", {mk, symbols:syms, downSince});
    });
    ws.on("message", buf => {
      this.lastMsg[mk] = Date.now();
      let m; try { m = JSON.parse(buf); } catch (e) { return; }
      const d = m.data, st = m.stream; if (!d || !st) return;
      if (st.endsWith("@aggTrade")) this.emit("trade", {sym:d.s, price:+d.p, qty:+d.q, time:d.T, event:d.E, buyerMaker:d.m});
      else if (st.endsWith("@bookTicker")) this.emit("book", {sym:d.s, bid:+d.b, ask:+d.a});
      else if (st.includes("@kline_")){ const k = d.k;
        this.emit("kline", {sym:k.s, tf:k.i, closed:k.x, bar:{time:k.t / 1000, open:+k.o, high:+k.h, low:+k.l, close:+k.c, volume:+k.v, closed:k.x}}); }
    });
    const retry = () => {
      if (this.socks[mk] !== ws) return; this.socks[mk] = null;
      this.status[mk] = {ok:false, downSince: this.status[mk]?.downSince || Date.now()}; this.emit("status", this.status);
      const n = opened ? 0 : fails + 1, wait = Math.min(30000, 1000 * 2 ** Math.min(n, 5));
      console.warn(`[feed] ${mk} disconnected, retrying in ${wait / 1000}s`);
      setTimeout(() => this.connect(mk, opened ? hostIdx : hostIdx + 1, n), wait);
    };
    ws.on("close", retry);
    ws.on("error", e => { console.warn(`[feed] ${mk} error: ${e.message}`); });
  }
}
module.exports = {Feed, klines, prevDailyClose, MARKET_OF};
