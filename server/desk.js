/* The trading desk: runs the shared SMC engine on every closed candle, raises alerts, paper-trades EVERY signal,
   manages trades on every tick, catches up after downtime, and keeps statistics. */
const {EventEmitter} = require("events");
const C = require("../public/smc.js");
const store = require("./store");
const model = require("./model");
const push = require("./push");

const MAX_BARS = 1500;
const ACTIVE = new Set(["pending", "open"]);

class Desk extends EventEmitter {
  constructor(cfg, feed){
    super(); this.cfg = cfg; this.feed = feed;
    this.bars = {}; this.htf = {}; this.prices = {}; this.book = {}; this.prevClose = {};
    this.trades = store.read("trades.json", []);
    this.alerts = store.read("alerts.json", []);
    this.seen = new Set(store.read("seen.json", []));
    this.state = store.read("state.json", {lastTick:{}});
    this.ready = false;
  }
  key(sym, tf){ return sym + "|" + tf; }
  engineCfg(){ const c = this.cfg; return {balance:c.balance, risk:c.risk, feePct:c.feePct, left:c.left, right:c.right, eqTol:c.eqTol, minConf:c.minConf, sweepWin:c.sweepWin, structWin:c.structWin, limitBars:c.limitBars, maxRiskATR:c.maxRiskATR ?? 5, maxFeeR:c.maxFeeR ?? 0.5}; }

  async init(){
    for (const sym of this.cfg.symbols){
      for (const tf of this.cfg.timeframes){
        this.bars[this.key(sym, tf)] = await this.retry(() => this.feed.klines(sym, tf, {limit:1000}), `${sym} ${tf} history`);
        this.htf[this.key(sym, tf)] = await this.retry(() => this.feed.klines(sym, C.HTF_OF[tf], {limit:500}), `${sym} ${C.HTF_OF[tf]} history`).catch(() => []);
      }
      this.prevClose[sym] = await this.feed.prevDailyClose(sym).catch(() => null);
      await this.catchUp(sym, this.state.lastTick[sym]);
    }
    this.ready = true;
    console.log(`[desk] ready: ${this.cfg.symbols.join(", ")} on ${this.cfg.timeframes.join(", ")} · ${this.trades.filter(t => ACTIVE.has(t.status)).length} active paper trades`);
    setInterval(() => this.cfg.symbols.forEach(async s => { this.prevClose[s] = await this.feed.prevDailyClose(s).catch(() => this.prevClose[s]); }), 5 * 60000);
  }
  async retry(fn, what){
    for (let i = 0; ; i++){ try { return await fn(); } catch (e) { if (i >= 4) throw e; console.warn(`[desk] ${what} failed (${e.message}), retrying`); await new Promise(r => setTimeout(r, 2000 * (i + 1))); } }
  }

  /* replay 1-minute candles for the time the server (or the connection) was down, so no stop or target is missed */
  async catchUp(sym, fromMs){
    const act = this.trades.filter(t => t.sym === sym && ACTIVE.has(t.status)); if (!act.length) return;
    let from = Math.min(...act.map(t => t.lastSeen || (t.status === "pending" ? t.readyAt : t.openTime)));
    let changed = 0;
    for (let guard = 0; guard < 50; guard++){
      const bars = await this.feed.klines(sym, "1m", {limit:1000, startTime:from}).catch(() => []);
      const done = bars.filter(b => b.closed); if (!done.length) break;
      for (const b of done) for (const t of act) if (ACTIVE.has(t.status) && b.time * 1000 >= (t.lastSeen || 0)){ const before = t.status + t.tp1Hit; C.advance(t, b, 60); t.lastSeen = (b.time + 60) * 1000; if (before !== t.status + t.tp1Hit){ changed++; this.tradeEvent(t, before); } }
      from = (done.at(-1).time + 60) * 1000; if (done.length < 1000) break;
    }
    if (changed){ console.log(`[desk] caught up ${changed} trade updates for ${sym}`); this.saveTrades(); }
  }

  /* ---------------- candles ---------------- */
  async onKline({sym, tf, closed, bar}){
    if (!this.ready || !closed) return;
    const k = this.key(sym, tf), B = this.bars[k]; if (!B) return;
    const i = B.findIndex(b => b.time === bar.time);
    if (i >= 0) B[i] = bar; else if (!B.length || bar.time > B.at(-1).time) B.push(bar); else return;
    while (B.length > MAX_BARS) B.shift();
    try { this.htf[k] = await this.feed.klines(sym, C.HTF_OF[tf], {limit:500}); } catch (e) { /* keep previous HTF candles */ }
    const closedBars = B.filter(b => b.closed); if (closedBars.length < 60) return;
    const t0 = Date.now();
    const r = C.analyze(closedBars, this.htf[k].filter(h => h.closed), tf, this.engineCfg());
    const j = closedBars.length - 1, e = C.evaluate(r, j, this.engineCfg(), sym);
    for (const p of e.pre) this.preAlert(p, sym, tf, closedBars[j].time);
    if (e.sig) this.signal(e.sig, r, j);
    const ms = Date.now() - t0; if (ms > 500) console.warn(`[desk] slow analysis ${sym} ${tf}: ${ms}ms`);
  }

  dedupe(key){ if (this.seen.has(key)) return false; this.seen.add(key); store.writeSoon("seen.json", () => [...this.seen].slice(-5000)); return true; }

  preAlert(p, sym, tf, time){
    const key = `${sym}|${tf}|${time}|${p.type}${p.dir > 0 ? "+" : "-"}`;     // symbol + timeframe + candle timestamp + signal type
    if (!this.dedupe(key)) return;
    const a = {key, kind:"pre", sym, tf, dir:p.dir, time, at:Date.now(), price:p.price, text:p.text};
    this.addAlert(a);
    if (this.cfg.notify.preAlerts) push.send({title:`PRE-ALERT ${C.NAMES[sym]} ${tf}`, body:p.text.replace(/^PRE-ALERT \[[^\]]+\]: /, ""), tag:key, kind:"pre"});
  }

  signal(sig, r, j){
    const key = `${sig.sym}|${sig.tf}|${sig.time}|SIGNAL${sig.dir > 0 ? "+" : "-"}`;
    if (!this.dedupe(key)) return;
    const f = C.features(r, j, sig), prob = model.score(f), calib = prob == null ? null : model.calib(prob);
    const thr = this.cfg.notify.minProbability ?? model.info().threshold ?? null;
    const pass = prob == null || thr == null || prob >= thr;
    const t = C.makeTrade(sig, this.engineCfg(), "live");
    Object.assign(t, {prob, notified:pass, features:f, explain:null});
    const ex = C.explain(sig, t, {prob, calib, riskPct:this.cfg.risk});
    t.explain = ex;
    this.trades.push(t); if (this.trades.length > 5000) this.trades = this.trades.filter(x => ACTIVE.has(x.status)).concat(this.trades.filter(x => !ACTIVE.has(x.status)).slice(-4000));
    this.saveTrades();
    const a = {key, kind:"signal", sym:sig.sym, tf:sig.tf, dir:sig.dir, time:sig.time, at:Date.now(), entry:sig.entry, sl:sig.sl, tp1:sig.tp1, tp2:sig.tp2, risk:sig.risk,
      order:sig.order, score:sig.score, detail:sig.detail, combo:sig.combo, prob, threshold:thr, notified:pass, explain:ex, tradeId:t.id};
    this.addAlert(a);
    console.log(`[signal] ${ex.title}${prob != null ? ` · model ${(prob * 100).toFixed(0)}%` : ""}${pass ? "" : " · filtered (below threshold)"}`);
    if (pass) push.send({title:ex.title, body:ex.short + (prob != null ? ` · model ${(prob * 100).toFixed(0)}%` : ""), tag:key, kind:"signal", dir:sig.dir});
    this.emit("trade", t);
  }
  addAlert(a){ this.alerts.unshift(a); if (this.alerts.length > 1000) this.alerts.length = 1000; store.writeSoon("alerts.json", () => this.alerts); this.emit("alert", a); }

  /* ---------------- ticks: manage every pending/open paper trade ---------------- */
  onTrade({sym, price, time}){
    this.prices[sym] = price; this.state.lastTick[sym] = time; store.writeSoon("state.json", () => this.state);
    if (!this.ready) return;
    for (const t of this.trades){
      if (t.sym !== sym || !ACTIVE.has(t.status)) continue;
      const before = t.status + t.tp1Hit;
      if (t.status === "pending") C.stepPending(t, price, price, price, time, true);
      else if (time >= t.openTime) C.step(t, price, price, time);
      t.lastSeen = time;
      if (before !== t.status + t.tp1Hit) this.tradeEvent(t, before);
    }
  }
  tradeEvent(t, before){
    this.saveTrades(); this.emit("trade", t);
    const nm = `${t.dir > 0 ? "BUY" : "SELL"} ${C.NAMES[t.sym]} ${t.tf}`; let msg = null;
    if (before.startsWith("pending") && t.status === "open") msg = `Order filled at ${C.fmtP(t.entry)}. Stop ${C.fmtP(t.stop)}, TP1 ${C.fmtP(t.tp1)}, TP2 ${C.fmtP(t.tp2)}.`;
    else if (t.status === "open" && t.tp1Hit && before.endsWith("false")) msg = `TP1 hit at ${C.fmtP(t.tp1)}. Half closed (+1R) and stop moved to entry ${C.fmtP(t.entry)}.`;
    else if (t.status === "closed") msg = `${t.outcome}. If you had taken this trade: ${t.pnl >= 0 ? "+" : "-"}$${Math.abs(t.pnl).toFixed(2)} (${t.r >= 0 ? "+" : ""}${t.r.toFixed(2)}R after fees).`;
    else if (t.status === "expired" || t.status === "cancelled") msg = t.note;
    if (msg){ t.events = (t.events || []).concat({at:Date.now(), msg}); console.log(`[trade] ${nm}: ${msg}`);
      if (t.notified && this.cfg.notify.tradeUpdates) push.send({title:`${nm} · ${t.status === "closed" ? t.outcome : t.status === "open" ? (t.tp1Hit ? "TP1 hit" : "filled") : t.status}`, body:msg, tag:t.id + t.status + t.tp1Hit, kind:"trade"}); }
  }
  saveTrades(){ store.writeSoon("trades.json", () => this.trades); }

  /* ---------------- statistics ---------------- */
  stats(){
    const group = list => {
      const closed = list.filter(t => t.status === "closed"), wins = closed.filter(t => t.outcome === "WIN");
      const gp = closed.filter(t => t.r > 0).reduce((a, t) => a + t.r, 0), gl = -closed.filter(t => t.r < 0).reduce((a, t) => a + t.r, 0);
      return {signals:list.length, closed:closed.length, wins:wins.length, losses:closed.length - wins.length,
        open:list.filter(t => t.status === "open").length, pending:list.filter(t => t.status === "pending").length, expired:list.filter(t => t.status === "expired" || t.status === "cancelled").length,
        winRate: closed.length ? wins.length / closed.length : null, avgWinR: wins.length ? wins.reduce((a, t) => a + t.r, 0) / wins.length : null,
        expectancy: closed.length ? closed.reduce((a, t) => a + t.r, 0) / closed.length : null, profitFactor: gl > 0 ? gp / gl : (gp > 0 ? "inf" : null),
        netR: closed.reduce((a, t) => a + t.r, 0), netUsd: closed.reduce((a, t) => a + t.pnl, 0)};
    };
    const live = this.trades.filter(t => t.mode === "live"), notified = live.filter(t => t.notified);
    const combos = {};
    for (const t of live.filter(t => t.status === "closed")){ const c = t.combo || "—"; combos[c] = combos[c] || {}; const s = combos[c][t.sym] = combos[c][t.sym] || {n:0, w:0}; s.n++; if (t.outcome === "WIN") s.w++; }
    const bySym = Object.fromEntries(this.cfg.symbols.map(s => [s, group(live.filter(t => t.sym === s))]));
    return {all:group(live), notified:group(notified), bySym, combos, model:model.info(), pushSubscribers:push.count()};
  }
  snapshot(){
    return {cfg:{...this.engineCfg(), symbols:this.cfg.symbols, timeframes:this.cfg.timeframes, minProbability:this.cfg.notify.minProbability},
      alerts:this.alerts.slice(0, 300), trades:this.trades.slice(-600).map(({features, ...t}) => t), stats:this.stats(),
      prices:this.prices, prevClose:this.prevClose, feed:this.feed.status || {}, sim:!!this.feed.speed, ready:this.ready};
  }
}
module.exports = {Desk};
