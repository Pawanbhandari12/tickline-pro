/* Simulated market (offline testing only: `npm run sim`). Same interface as the Binance feed.
   Time runs `speed` times faster than real time so candle closes, signals and trade exits can be tested quickly. */
const {EventEmitter} = require("events");
const {TF_SEC} = require("../public/smc.js");
const SEED = {BTCUSDT:91000, XAUUSDT:4100};

class SimFeed extends EventEmitter {
  constructor(symbols, timeframes, speed = 30){
    super(); this.symbols = symbols; this.timeframes = timeframes; this.speed = speed;
    this.t0 = Date.now(); this.s0 = Math.floor(Date.now() / 60000) * 60000; this.base = {}; this.px = {}; this.rnd = mulberry(42);
    const need = Math.max(...timeframes.map(tf => TF_SEC[tf])) / 60 * 1100;
    for (const s of symbols){ this.base[s] = this.genHistory(SEED[s], need); this.px[s] = this.base[s].at(-1).close; }
  }
  now(){ return this.s0 + (Date.now() - this.t0) * this.speed; }
  genHistory(p0, n){
    const out = []; let p = p0, drift = 0; const r = this.rnd;
    for (let i = n; i > 0; i--){ if (i % 90 === 0) drift = (r() - .5) * 0.0006;
      const o = p, c = o * (1 + drift + (r() - .5) * 0.0018);
      out.push({time:(this.s0 / 1000) - i * 60, open:o, high:Math.max(o, c) * (1 + r() * 0.0008), low:Math.min(o, c) * (1 - r() * 0.0008), close:c, volume:5 + r() * 20}); p = c; }
    return out;
  }
  agg(sym, tf, from, to){
    const sec = TF_SEC[tf], out = [];
    for (const b of this.base[sym]){ if (b.time < from || b.time >= to) continue; const t = Math.floor(b.time / sec) * sec, l = out.at(-1);
      if (l && l.time === t){ l.high = Math.max(l.high, b.high); l.low = Math.min(l.low, b.low); l.close = b.close; l.volume += b.volume; }
      else out.push({time:t, open:b.open, high:b.high, low:b.low, close:b.close, volume:b.volume}); }
    return out;
  }
  async klines(sym, tf, {limit = 1000, startTime} = {}){
    const sec = TF_SEC[tf], nowS = this.now() / 1000, cur = Math.floor(nowS / sec) * sec;
    const from = startTime ? startTime / 1000 : cur - (limit - 1) * sec;
    return this.agg(sym, tf, from, cur + sec).slice(-limit).map(b => ({...b, closed: b.time + sec <= nowS}));
  }
  async prevDailyClose(sym){ const B = this.base[sym]; return B[Math.max(0, B.length - 1440)].close; }
  start(){
    this.status = {spot:{ok:true}, fut:{ok:true}}; setTimeout(() => this.emit("status", this.status), 100);
    let last = this.now();
    setInterval(() => {
      const now = this.now();
      for (const s of this.symbols){
        const B = this.base[s], n = 3;
        for (let i = 1; i <= n; i++){
          const t = last + (now - last) * i / n, minute = Math.floor(t / 60000) * 60 ;
          let bar = B.at(-1);
          if (minute > bar.time){ if (this.rnd() < 1/90) this.drift = (this.rnd() - .5) * 0.0006;
            bar = {time:minute, open:this.px[s], high:this.px[s], low:this.px[s], close:this.px[s], volume:0}; B.push(bar); if (B.length > 40000) B.shift(); }
          const p = +(this.px[s] * (1 + (this.drift || 0) / 60 + (this.rnd() - .5) * 0.0006)).toFixed(2), q = this.rnd() * 0.5;
          this.px[s] = p; bar.high = Math.max(bar.high, p); bar.low = Math.min(bar.low, p); bar.close = p; bar.volume += q;
          this.emit("trade", {sym:s, price:p, qty:q, time:Math.round(t), event:Math.round(t), buyerMaker:this.rnd() > .5});
          this.emit("book", {sym:s, bid:+(p - 0.01).toFixed(2), ask:+(p + 0.01).toFixed(2)});
        }
        for (const tf of this.timeframes){ const sec = TF_SEC[tf] * 1000;
          if (Math.floor(now / sec) > Math.floor(last / sec)){ const start = Math.floor(last / sec) * sec / 1000;
            const bar = this.agg(s, tf, start, start + sec / 1000)[0]; if (bar) this.emit("kline", {sym:s, tf, closed:true, bar:{...bar, closed:true}}); } }
      }
      last = now;
    }, 250);
  }
}
function mulberry(a){ return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
module.exports = {SimFeed};
