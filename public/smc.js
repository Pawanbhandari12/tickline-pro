/* Tickline SMC core — ONE source of truth for detection, signals, trade simulation, model features and explanations.
   Used unchanged by: the Node.js server (live), the dashboard (chart overlays), and tools/label.js (training data for Python).
   All functions are pure and deterministic. Candles: {time (UTC seconds, candle open), open, high, low, close, volume}.
   Availability rule: an object may be used at bar j only when its availability index <= j (no look-ahead). */
(function (root, factory) {
  const m = factory();
  if (typeof module === "object" && module.exports) module.exports = m; else root.TLCore = m;
})(typeof self !== "undefined" ? self : this, function () {
"use strict";

const TF_SEC = {"1s":1,"1m":60,"3m":180,"5m":300,"15m":900,"30m":1800,"1h":3600,"2h":7200,"4h":14400,"1d":86400,"1w":604800};
const HTF_OF = {"1s":"1m","1m":"15m","3m":"30m","5m":"1h","15m":"4h","30m":"4h","1h":"4h","2h":"1d","4h":"1d","1d":"1w"};
const NAMES = {BTCUSDT:"BTC/USD", XAUUSDT:"XAU/USD"};
const DEFAULTS = {balance:10000, risk:1, left:5, right:5, eqTol:0.05, minConf:3, sweepWin:15, structWin:10, limitBars:3, feePct:0.05, maxRiskATR:5, maxFeeR:0.5};

/* ---------------- math (TradingView ta.* semantics) ---------------- */
const NA = NaN, isN = v => typeof v === "number" && isFinite(v);
function sma(s, n){ const o = new Array(s.length).fill(NA); let sum = 0, cnt = 0;
  for (let i = 0; i < s.length; i++){ if (isN(s[i])){ sum += s[i]; cnt++; } else { sum = 0; cnt = 0; continue; }
    if (cnt > n){ sum -= s[i-n]; cnt = n; } if (cnt === n) o[i] = sum / n; } return o; }
function emaAlpha(s, n, a){ const o = new Array(s.length).fill(NA); let prev = NA, acc = 0, k = 0;
  for (let i = 0; i < s.length; i++){ const v = s[i]; if (!isN(v)) continue;
    if (!isN(prev)){ acc += v; k++; if (k === n){ prev = acc / n; o[i] = prev; } }
    else { prev = a * v + (1 - a) * prev; o[i] = prev; } } return o; }
const ema = (s, n) => emaAlpha(s, n, 2 / (n + 1));
const rma = (s, n) => emaAlpha(s, n, 1 / n);
const change = (s, n = 1) => s.map((v, i) => i >= n && isN(v) && isN(s[i-n]) ? v - s[i-n] : NA);
function trueRange(B){ return B.map((b, i) => i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - B[i-1].close), Math.abs(b.low - B[i-1].close))); }
const atr = (B, n) => rma(trueRange(B), n);
function rsi(s, n){ const ch = change(s); const up = rma(ch.map(v => isN(v) ? Math.max(v, 0) : NA), n), dn = rma(ch.map(v => isN(v) ? Math.max(-v, 0) : NA), n);
  return up.map((u, i) => !isN(u) || !isN(dn[i]) ? NA : dn[i] === 0 ? 100 : u === 0 ? 0 : 100 - 100 / (1 + u / dn[i])); }

/* ---------------- formatting ---------------- */
const fmtP = v => { if (!isN(v)) return "—"; const neg = v < 0, s = Math.abs(v).toFixed(2), [a, b] = s.split(".");
  return (neg ? "-" : "") + a.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + b; };
const pad = n => String(n).padStart(2, "0");
const fmtUTC = sec => { const d = new Date(sec * 1000); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`; };
const fmtDay = sec => { const d = new Date(sec * 1000); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth()+1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`; };

/* =================== DETECTORS =================== */
/* Fractal swings. high[i] strictly above the `left` bars before it and not exceeded by the `right` bars after. Confirmed at i+right. */
function swings(B, L, R){
  const out = []; let pH = null, pL = null;
  for (let i = L; i < B.length - R; i++){
    let isH = true, isL = true;
    for (let k = 1; k <= L; k++){ if (B[i-k].high >= B[i].high) isH = false; if (B[i-k].low <= B[i].low) isL = false; if (!isH && !isL) break; }
    for (let k = 1; k <= R && (isH || isL); k++){ if (B[i+k].high > B[i].high) isH = false; if (B[i+k].low < B[i].low) isL = false; }
    if (isH){ out.push({type:"H", idx:i, conf:i+R, price:B[i].high, time:B[i].time, label: pH == null ? "H" : B[i].high > pH ? "HH" : "LH"}); pH = B[i].high; }
    if (isL){ out.push({type:"L", idx:i, conf:i+R, price:B[i].low, time:B[i].time, label: pL == null ? "L" : B[i].low > pL ? "HL" : "LL"}); pL = B[i].low; }
  }
  return out;
}
/* Structure. Bullish break = candle CLOSE above latest confirmed swing high: CHoCH if trend was down, else BOS. Mirror for bearish. */
function structure(B, sw){
  const ev = [], trendAt = new Int8Array(B.length); let trend = 0, sh = null, sl = null, p = 0;
  for (let j = 0; j < B.length; j++){
    while (p < sw.length && sw[p].conf <= j){
      const s = sw[p++]; let stale = false;
      for (let k = s.idx + 1; k <= s.conf && k < B.length; k++){ if (s.type === "H" ? B[k].close > s.price : B[k].close < s.price){ stale = true; break; } }
      if (stale) continue;
      if (s.type === "H") sh = s; else sl = s;
    }
    const c = B[j].close;
    if (sh && j >= sh.conf && c > sh.price){ ev.push({kind: trend === -1 ? "CHoCH" : "BOS", dir:1, level:sh.price, swingIdx:sh.idx, swingLabel:sh.label, idx:j, time:B[j].time}); trend = 1; sh = null; }
    else if (sl && j >= sl.conf && c < sl.price){ ev.push({kind: trend === 1 ? "CHoCH" : "BOS", dir:-1, level:sl.price, swingIdx:sl.idx, swingLabel:sl.label, idx:j, time:B[j].time}); trend = -1; sl = null; }
    trendAt[j] = trend;
  }
  return {ev, trendAt};
}
/* Fair value gaps on every C1,C2,C3. Available at C3. touchIdx = first retest, fillIdx = fully mitigated. */
function fvgs(B){
  const out = [];
  for (let i = 2; i < B.length; i++){
    const c1 = B[i-2], c2 = B[i-1], c3 = B[i];
    if (c2.close > c2.open && c3.low > c1.high) out.push({dir:1, top:c3.low, bottom:c1.high, i1:i-2, idx:i, time:c1.time});
    else if (c2.close < c2.open && c3.high < c1.low) out.push({dir:-1, top:c1.low, bottom:c3.high, i1:i-2, idx:i, time:c1.time});
  }
  for (const z of out){ z.mid = (z.top + z.bottom) / 2; z.touchIdx = null; z.fillIdx = null;
    for (let k = z.idx + 1; k < B.length; k++){ const b = B[k];
      if (z.dir === 1){ if (z.touchIdx == null && b.low <= z.top) z.touchIdx = k; if (b.low <= z.bottom){ z.fillIdx = k; break; } }
      else { if (z.touchIdx == null && b.high >= z.bottom) z.touchIdx = k; if (b.high >= z.top){ z.fillIdx = k; break; } } } }
  return out;
}
/* Order blocks: last opposite-colour candle before the impulse that produced a BOS/CHoCH. Available at the break candle. */
function orderBlocks(B, ev){
  const out = [], seen = new Set();
  for (const e of ev){
    let k = e.swingIdx;
    for (let i = e.swingIdx; i <= e.idx; i++){ if (e.dir === 1 ? B[i].low < B[k].low : B[i].high > B[k].high) k = i; }
    let ob = -1;
    for (let i = k; i >= Math.max(0, k - 10); i--){ const b = B[i]; if (e.dir === 1 ? b.close < b.open : b.close > b.open){ ob = i; break; } }
    if (ob < 0 || seen.has(ob)) continue; seen.add(ob);
    const z = {dir:e.dir, top:B[ob].high, bottom:B[ob].low, obIdx:ob, idx:e.idx, time:B[ob].time, cause:e.kind, touchIdx:null, breakIdx:null};
    for (let i = e.idx + 1; i < B.length; i++){ const b = B[i];
      if (z.dir === 1){ if (z.touchIdx == null && b.low <= z.top) z.touchIdx = i; if (b.close < z.bottom){ z.breakIdx = i; break; } }
      else { if (z.touchIdx == null && b.high >= z.bottom) z.touchIdx = i; if (b.close > z.top){ z.breakIdx = i; break; } } }
    out.push(z);
  }
  return out;
}
/* Liquidity sweeps: wick beyond a confirmed swing / equal highs-lows (tolerance %) with the CLOSE back inside. dir = resulting bias. */
function sweeps(B, sw, tolPct){
  const out = [], pool = []; let p = 0; const tol = tolPct / 100;
  for (let j = 0; j < B.length; j++){
    while (p < sw.length && sw[p].conf <= j){
      const s = sw[p++], lvl = {type:s.type, price:s.price, idx:s.idx, eq:false};
      for (const o of pool) if (o.type === s.type && Math.abs(o.price - s.price) / s.price <= tol){ o.eq = true; lvl.eq = true; }
      pool.push(lvl);
    }
    const b = B[j];
    for (let i = pool.length - 1; i >= 0; i--){
      const l = pool[i];
      if (j - l.idx > 300){ pool.splice(i, 1); continue; }
      if (j <= l.idx) continue;
      if (l.type === "H" && b.high > l.price){ if (b.close < l.price) out.push({dir:-1, level:l.price, eq:l.eq, idx:j, time:b.time, ext:b.high, swingIdx:l.idx}); pool.splice(i, 1); }
      else if (l.type === "L" && b.low < l.price){ if (b.close > l.price) out.push({dir:1, level:l.price, eq:l.eq, idx:j, time:b.time, ext:b.low, swingIdx:l.idx}); pool.splice(i, 1); }
    }
  }
  return out;
}
/* Regular RSI divergence between consecutive swings. Available at the second swing's confirmation. */
function divergences(sw, rs){
  const out = []; let pH = null, pL = null;
  for (const s of sw){
    if (s.type === "H"){ if (pH && s.idx - pH.idx <= 60 && s.price > pH.price && rs[s.idx] < rs[pH.idx]) out.push({dir:-1, a:pH.idx, b:s.idx, idx:s.conf, rsiA:rs[pH.idx], rsiB:rs[s.idx]}); pH = s; }
    else { if (pL && s.idx - pL.idx <= 60 && s.price < pL.price && rs[s.idx] > rs[pL.idx]) out.push({dir:1, a:pL.idx, b:s.idx, idx:s.conf, rsiA:rs[pL.idx], rsiB:rs[s.idx]}); pL = s; }
  }
  return out;
}
/* Higher-timeframe FVG/OB zones. Available after the HTF candle that formed them has closed. */
function htfZones(H, htfSec){
  if (!H || H.length < 20) return [];
  const sw = swings(H, 3, 3), st = structure(H, sw), zs = [];
  for (const z of fvgs(H)) zs.push({kind:"FVG", dir:z.dir, top:z.top, bottom:z.bottom, avail:H[z.idx].time + htfSec, start:z.time, end: z.fillIdx != null ? H[z.fillIdx].time : null});
  for (const z of orderBlocks(H, st.ev)) zs.push({kind:"OB", dir:z.dir, top:z.top, bottom:z.bottom, avail:H[z.idx].time + htfSec, start:z.time, end: z.breakIdx != null ? H[z.breakIdx].time : null});
  return zs.sort((a, b) => a.avail - b.avail);
}
function indexBy(arr, key){ const m = new Map(); for (const o of arr){ const k = o[key]; if (k == null) continue; if (!m.has(k)) m.set(k, []); m.get(k).push(o); } return m; }

function analyze(B, H, tf, c){
  c = {...DEFAULTS, ...c};
  const close = B.map(b => b.close), vol = B.map(b => b.volume);
  const ind = {rsi:rsi(close, 14), ema20:ema(close, 20), ema50:ema(close, 50), ema200:ema(close, 200), atr:atr(B, 14), volSma:sma(vol, 20)};
  const sw = swings(B, c.left, c.right), st = structure(B, sw);
  const r = {B, tf, sw, ev:st.ev, trendAt:st.trendAt, fvg:fvgs(B), ob:orderBlocks(B, st.ev), sweeps:sweeps(B, sw, c.eqTol), ind,
             htf:htfZones(H, TF_SEC[HTF_OF[tf]]), htfName:HTF_OF[tf]};
  r.div = divergences(sw, ind.rsi);
  r.evAt = indexBy(r.ev, "idx"); r.swAt = indexBy(r.sweeps, "idx"); r.divAt = indexBy(r.div, "idx");
  r.fvgTouchAt = indexBy(r.fvg, "touchIdx"); r.obTouchAt = indexBy(r.ob, "touchIdx");
  return r;
}

/* =================== SIGNALS =================== */
const W = {"Sweep":20, "CHoCH":20, "BOS":10, "FVG retest":15, "OB retest":15, "HTF zone":15, "EMA trend":10, "RSI":10};
const ORDER = Object.keys(W);
function latest(map, j, win, pred){ for (let k = j; k >= Math.max(0, j - win); k--){ const a = map.get(k); if (a){ const f = a.find(pred); if (f) return f; } } return null; }
function htfActive(r, dir, t, lo, hi){ for (const z of r.htf){ if (z.avail > t) break; if (z.dir === dir && (z.end == null || z.end >= t) && z.bottom <= hi && z.top >= lo) return z; } return null; }

function evaluate(r, j, c, sym){
  c = {...DEFAULTS, ...c};
  const B = r.B, b = B[j], res = {pre:[], sig:null}, nm = NAMES[sym] || sym;
  const sweepNow = r.swAt.get(j) || [], divNow = r.divAt.get(j) || [], evNow = r.evAt.get(j) || [], fT = r.fvgTouchAt.get(j) || [], oT = r.obTouchAt.get(j) || [];
  if (!sweepNow.length && !divNow.length && !evNow.length && !fT.length && !oT.length) return res;   // fast path: nothing can trigger
  const atrJ = r.ind.atr[j]; if (!isN(atrJ)) return res;
  const tEnd = b.time + TF_SEC[r.tf];
  for (const dir of [1, -1]){
    const bull = dir === 1, word = bull ? "Bullish" : "Bearish";
    /* ---- Stage 1: pre-alert ---- */
    const sN = sweepNow.find(s => s.dir === dir);
    if (sN){
      let ltf = null;
      for (let i = r.fvg.length - 1; i >= 0 && !ltf; i--){ const z = r.fvg[i]; if (z.idx >= j) continue; if (z.idx < j - 500) break; if (z.dir === dir && (z.fillIdx == null || z.fillIdx >= j) && z.bottom <= b.high && z.top >= b.low) ltf = {kind:"FVG", z}; }
      for (let i = r.ob.length - 1; i >= 0 && !ltf; i--){ const z = r.ob[i]; if (z.idx >= j) continue; if (z.idx < j - 500) break; if (z.dir === dir && (z.breakIdx == null || z.breakIdx >= j) && z.bottom <= b.high && z.top >= b.low) ltf = {kind:"OB", z}; }
      const hz = htfActive(r, dir, tEnd, b.low, b.high);
      if (ltf || hz){
        const zn = hz ? `${r.htfName} ${hz.kind}` : `${r.tf} ${ltf.kind}`;
        res.pre.push({type:"PRE_SWEEP", dir, price:sN.ext,
          text:`PRE-ALERT [${nm} | ${r.tf}]: Liquidity Sweep${sN.eq ? (bull ? " of equal lows" : " of equal highs") : ""} & ${word} ${zn} detected at ${fmtP(sN.ext)}. Watching for CHoCH confirmation.`});
      }
    }
    const dN = divNow.find(d => d.dir === dir);
    if (dN){
      const ref = bull ? B[dN.b].low : B[dN.b].high;
      let near = !!htfActive(r, dir, tEnd, ref - 0.5 * atrJ, ref + 0.5 * atrJ) || (r.swAt.get(dN.b) || []).length > 0;
      for (let i = r.fvg.length - 1; i >= 0 && !near; i--){ const z = r.fvg[i]; if (z.idx < j - 300) break; if (z.dir === dir && z.idx < j && Math.min(Math.abs(ref - z.top), Math.abs(ref - z.bottom)) <= 0.5 * atrJ) near = true; }
      if (near) res.pre.push({type:"PRE_DIV", dir, price:ref, text:`PRE-ALERT [${nm} | ${r.tf}]: ${word} RSI divergence near a key level at ${fmtP(ref)}. Watching for CHoCH confirmation.`});
    }
    /* ---- Stage 2: confirmed signal ---- */
    if (res.sig) continue;
    const choch = latest(r.evAt, j, c.structWin, e => e.dir === dir && e.kind === "CHoCH");
    const bos = latest(r.evAt, j, c.structWin, e => e.dir === dir && e.kind === "BOS");
    if (!choch && !bos) continue;
    const fvgR = fT.filter(z => z.dir === dir && z.idx < j && (z.fillIdx == null || z.fillIdx >= j) && (bull ? b.close > z.bottom : b.close < z.top)).pop() || null;
    const obR = oT.filter(z => z.dir === dir && z.idx < j && (z.breakIdx == null || z.breakIdx > j) && (bull ? b.close > z.bottom : b.close < z.top)).pop() || null;
    const trigger = (choch && choch.idx === j) ? "CHoCH" : (bos && bos.idx === j) ? "BOS" : fvgR ? "FVG" : obR ? "OB" : null;
    if (!trigger) continue;
    const sweep = latest(r.swAt, j, c.sweepWin, s => s.dir === dir);
    const sb = sweep ? B[sweep.idx] : null;
    const htf = (sb && htfActive(r, dir, tEnd, sb.low, sb.high)) || htfActive(r, dir, tEnd, b.low, b.high);
    const e20 = r.ind.ema20[j], e50 = r.ind.ema50[j], e200 = r.ind.ema200[j], rsiJ = r.ind.rsi[j];
    const emaOk = isN(e20) && isN(e50) && (bull ? b.close > e50 && e20 > e50 : b.close < e50 && e20 < e50);
    const div = latest(r.divAt, j, c.sweepWin, d => d.dir === dir);
    let rsiExt = null; for (let k = j; k >= Math.max(0, j - 10); k--){ const v = r.ind.rsi[k]; if (bull ? v < 30 : v > 70){ rsiExt = {idx:k, v}; break; } }
    const rsiOk = !!(div || rsiExt) && isN(rsiJ) && (bull ? rsiJ < 70 : rsiJ > 30);
    const hits = [];
    if (sweep) hits.push("Sweep"); if (choch) hits.push("CHoCH"); if (bos) hits.push("BOS");
    if (fvgR) hits.push("FVG retest"); if (obR) hits.push("OB retest"); if (htf) hits.push("HTF zone");
    if (emaOk) hits.push("EMA trend"); if (rsiOk) hits.push("RSI");
    if (hits.length < c.minConf) continue;

    const entry = trigger === "FVG" ? (bull ? fvgR.top : fvgR.bottom) : trigger === "OB" ? (bull ? obR.top : obR.bottom) : b.close;
    let base = null, baseKind = null;
    if (sweep){ base = sweep.ext; baseKind = "sweep"; }
    if (obR){ const ox = bull ? obR.bottom : obR.top; if (base == null || (bull ? ox < base : ox > base)){ base = ox; baseKind = "ob"; } }
    if (base == null){ for (let i = r.sw.length - 1; i >= 0; i--){ const s = r.sw[i]; if (s.conf <= j && s.type === (bull ? "L" : "H")){ base = s.price; baseKind = "swing"; break; } } }
    if (base == null) continue;
    const sl = bull ? base - 0.5 * atrJ : base + 0.5 * atrJ, risk = (entry - sl) * dir;
    if (!(risk > 0.1 * atrJ) || risk > c.maxRiskATR * atrJ) continue;   // skip stops that are too tight or unrealistically wide
    if (2 * (c.feePct / 100) * entry / risk > c.maxFeeR) continue;       // skip trades where fees would eat too much of the risk
    const tp1 = entry + dir * 2 * risk;
    let tp2 = entry + dir * 3 * risk, tp2Kind = "3R";
    let best = null;
    for (let i = r.sw.length - 1; i >= 0; i--){ const s = r.sw[i]; if (j - s.idx >= 400) break; if (s.conf > j || s.type !== (bull ? "H" : "L")) continue;
      if ((s.price - entry) * dir < 3 * risk) continue;
      let taken = false; for (let k = s.idx + 1; k <= j; k++){ if (bull ? B[k].high >= s.price : B[k].low <= s.price){ taken = true; break; } }
      if (!taken && (best == null || (s.price - best.price) * dir < 0)) best = s; }
    if (best){ tp2 = best.price; tp2Kind = "liquidity"; }
    const hitsO = ORDER.filter(k => hits.includes(k));
    const detail = hitsO.map(k => k === "HTF zone" ? `${r.htfName} ${htf.kind}` : k === "RSI" ? (div ? `RSI ${word.toLowerCase()} divergence` : bull ? "RSI oversold" : "RSI overbought") : k === "FVG retest" ? `${r.tf} FVG retest` : k === "OB retest" ? `${r.tf} OB retest` : k === "CHoCH" ? `${word} CHoCH` : k === "BOS" ? `${word} BOS` : k === "Sweep" ? (sweep.eq ? "Equal-level sweep" : "Liquidity sweep") : k);
    res.sig = {type:"SIGNAL", sym, tf:r.tf, dir, entry, sl, tp1, tp2, tp2Kind, risk, trigger, order: (trigger === "FVG" || trigger === "OB") ? "limit" : "market",
      hits:hitsO, detail, combo: hitsO.filter(k => k !== "EMA trend" && k !== "RSI").join(" + "),
      score: Math.min(100, hitsO.reduce((a, k) => a + W[k], 0)), idx:j, time:b.time, closeTime:tEnd,
      ctx:{close:b.close, atr:atrJ, rsi:rsiJ, ema20:e20, ema50:e50, ema200:e200, base, baseKind,
        sweep: sweep && {time:sweep.time, level:sweep.level, ext:sweep.ext, eq:sweep.eq, close:B[sweep.idx].close, swingTime:B[sweep.swingIdx]?.time},
        choch: choch && {time:choch.time, level:choch.level, close:B[choch.idx].close, label:choch.swingLabel},
        bos: bos && {time:bos.time, level:bos.level, close:B[bos.idx].close, label:bos.swingLabel},
        fvg: fvgR && {top:fvgR.top, bottom:fvgR.bottom, mid:fvgR.mid, time:fvgR.time},
        ob: obR && {top:obR.top, bottom:obR.bottom, time:obR.time, cause:obR.cause},
        htf: htf && {kind:htf.kind, top:htf.top, bottom:htf.bottom, tf:r.htfName},
        div: div && {a:B[div.a].time, b:B[div.b].time, rsiA:div.rsiA, rsiB:div.rsiB}, rsiExt: rsiExt && rsiExt.v}};
  }
  return res;
}

/* =================== TRADES ===================
   What a person can actually do after an alert at candle close:
   - market signals (CHoCH/BOS): filled at the next price (next candle open in tests, first trade tick live)
   - limit signals (FVG/OB retest): a limit order at the zone edge, valid for `limitBars` candles, else expires
   Levels: SL fixed at the structural level; TP1 = 2R from the actual fill; TP2 = signal liquidity target if >= 3R from fill, else 3R.
   Management: 50% closed at TP1 and stop moved to entry; remainder to TP2 or back at entry. WIN = TP1 before stop.
   Fees: feePct per side, deducted in R. Candle mode: stop is checked first when one candle touches both. */
function makeTrade(s, c, mode){
  c = {...DEFAULTS, ...c};
  return {id:`${s.sym}|${s.tf}|${s.time}|${s.dir > 0 ? "L" : "S"}`, mode, sym:s.sym, tf:s.tf, dir:s.dir, order:s.order, plan:{entry:s.entry, sl:s.sl, tp1:s.tp1, tp2:s.tp2},
    sl:s.sl, stop:s.sl, sigTp2:s.tp2, signalTime:s.time, readyAt:s.closeTime * 1000, expireAt:(s.closeTime + c.limitBars * TF_SEC[s.tf]) * 1000,
    riskAmt: c.balance * c.risk / 100, feePct: c.feePct, combo:s.combo, detail:s.detail, score:s.score, status:"pending", tp1Hit:false};
}
function fill(t, price, timeMs){
  const risk = (price - t.sl) * t.dir;
  if (!(risk > 0)){ t.status = "cancelled"; t.note = "Price was already past the stop when the order could be filled"; t.closeTime = timeMs; return false; }
  t.entry = price; t.risk = risk; t.tp1 = price + t.dir * 2 * risk;
  t.tp2 = (t.sigTp2 - price) * t.dir >= 3 * risk ? t.sigTp2 : price + t.dir * 3 * risk;
  t.size = t.riskAmt / risk; t.openTime = timeMs; t.status = "open"; return true;
}
function closeTrade(t, price, timeMs){
  t.exit = price; t.closeTime = timeMs; t.status = "closed";
  const rRest = (price - t.entry) * t.dir / t.risk;
  t.rGross = t.tp1Hit ? 1 + 0.5 * rRest : rRest;
  const fees = (t.feePct / 100) * (t.entry + (t.tp1Hit ? (t.tp1 + price) / 2 : price)) / t.risk;
  t.r = t.rGross - fees; t.outcome = t.tp1Hit ? "WIN" : "LOSS"; t.pnl = t.r * t.riskAmt;
}
/* advance an OPEN trade with a price range (tick: hi = lo = price) */
function step(t, hi, lo, timeMs){
  if (t.status !== "open") return false;
  const d = t.dir;
  if (d === 1 ? lo <= t.stop : hi >= t.stop){ closeTrade(t, t.stop, timeMs); return true; }
  if (!t.tp1Hit && (d === 1 ? hi >= t.tp1 : lo <= t.tp1)){ t.tp1Hit = true; t.tp1Time = timeMs; t.stop = t.entry; }
  if (t.tp1Hit && (d === 1 ? hi >= t.tp2 : lo <= t.tp2)){ closeTrade(t, t.tp2, timeMs); return true; }
  return false;
}
/* advance a PENDING trade with one candle (or a tick: open = hi = lo = price). Returns true if state changed. */
function stepPending(t, o, hi, lo, timeMs, isTick){
  if (t.status !== "pending" || timeMs < t.readyAt) return false;
  if (t.order === "market"){ if (!fill(t, o, timeMs)) return true; if (!isTick) step(t, hi, lo, timeMs); return true; }
  if (timeMs >= t.expireAt){ t.status = "expired"; t.note = `Limit order at ${fmtP(t.plan.entry)} was not filled within the time limit`; t.closeTime = timeMs; return true; }
  const e = t.plan.entry;
  if (t.dir === 1 ? lo <= e : hi >= e){
    const px = t.dir === 1 ? Math.min(o, e) : Math.max(o, e);       // a gap through the level fills at the open
    if (!fill(t, px, timeMs)) return true;
    if (!isTick && (t.dir === 1 ? lo <= t.stop : hi >= t.stop)) closeTrade(t, t.stop, timeMs);   // same candle: stop only (conservative)
    return true;
  }
  return false;
}
function floatR(t, p){ if (t.status !== "open") return 0; const r = (p - t.entry) * t.dir / t.risk; return t.tp1Hit ? 1 + 0.5 * r : r; }
/* simulate one trade forward over candles starting after its signal bar */
function simulate(t, B, startIdx){
  const tfSec = TF_SEC[t.tf];
  for (let k = startIdx; k < B.length; k++){
    advance(t, B[k], tfSec);
    if (t.status !== "pending" && t.status !== "open") return t;
  }
  return t;
}
/* one candle of progress for a pending or open trade (shared by simulate, backtest and the live server's catch-up) */
function advance(t, b, tfSec){
  const tm = b.time * 1000;
  if (t.status === "pending") return stepPending(t, b.open, b.high, b.low, tm, false);
  if (t.status === "open" && t.openTime < tm) return step(t, b.high, b.low, (b.time + tfSec) * 1000);
  return false;
}
/* backtest: one position at a time per symbol+timeframe (no overlapping trades). The live server paper-trades every signal. */
function backtest(r, c, sym){
  const B = r.B, trades = [], signals = [], pre = []; let open = null;
  for (let j = 0; j < B.length; j++){
    if (open){ advance(open, B[j], TF_SEC[r.tf]); if (open.status !== "pending" && open.status !== "open"){ trades.push(open); open = null; } }
    const e = evaluate(r, j, c, sym); pre.push(...e.pre);
    if (e.sig){ signals.push(e.sig); if (!open) open = makeTrade(e.sig, c, "test"); }
  }
  if (open) trades.push(open);
  return {trades, signals, pre};
}

/* =================== MODEL FEATURES (identical live and in training) =================== */
const FEATURES = ["dir","is_xau","tf_min","score","n_conf","has_sweep","has_choch","has_bos","has_fvg","has_ob","has_htf","has_ema","has_rsi","trig_market",
  "rsi_dir","atr_pct","risk_atr","tp2_r","ema50_dist","ema200_dist","ema200_ok","ema50_slope","vol_ratio","body_ratio","range_atr","trend_ltf",
  "sweep_age","struct_age","ret20_dir","ret100_dir","hour_sin","hour_cos","dow","eq_sweep"];
function features(r, j, s){
  const B = r.B, b = B[j], I = r.ind, a = I.atr[j], d = s.dir, has = k => s.hits.includes(k) ? 1 : 0;
  const v = k => isN(k) ? k : 0, hr = new Date(b.time * 1000).getUTCHours() + new Date(b.time * 1000).getUTCMinutes() / 60;
  const lastStruct = s.ctx.choch || s.ctx.bos, structAge = lastStruct ? Math.round((b.time - lastStruct.time) / TF_SEC[r.tf]) : 30;
  return {
    dir:d, is_xau: s.sym === "XAUUSDT" ? 1 : 0, tf_min: TF_SEC[r.tf] / 60, score:s.score, n_conf:s.hits.length,
    has_sweep:has("Sweep"), has_choch:has("CHoCH"), has_bos:has("BOS"), has_fvg:has("FVG retest"), has_ob:has("OB retest"), has_htf:has("HTF zone"), has_ema:has("EMA trend"), has_rsi:has("RSI"),
    trig_market: s.order === "market" ? 1 : 0, rsi_dir: v((I.rsi[j] - 50) * d), atr_pct: v(a / b.close * 100), risk_atr: v(s.risk / a),
    tp2_r: v((s.tp2 - s.entry) * d / s.risk), ema50_dist: v((b.close - I.ema50[j]) / a * d), ema200_dist: v((b.close - I.ema200[j]) / a * d), ema200_ok: isN(I.ema200[j]) ? 1 : 0,
    ema50_slope: j >= 10 ? v((I.ema50[j] - I.ema50[j-10]) / a * d) : 0, vol_ratio: v(b.volume / I.volSma[j]), body_ratio: b.high > b.low ? Math.abs(b.close - b.open) / (b.high - b.low) : 0,
    range_atr: v((b.high - b.low) / a), trend_ltf: r.trendAt[j] * d,
    sweep_age: s.ctx.sweep ? Math.round((b.time - s.ctx.sweep.time) / TF_SEC[r.tf]) : 30, struct_age: structAge,
    ret20_dir: j >= 20 ? (b.close / B[j-20].close - 1) * 100 * d : 0, ret100_dir: j >= 100 ? (b.close / B[j-100].close - 1) * 100 * d : 0,
    hour_sin: Math.sin(2 * Math.PI * hr / 24), hour_cos: Math.cos(2 * Math.PI * hr / 24), dow: new Date(b.time * 1000).getUTCDay(), eq_sweep: s.ctx.sweep && s.ctx.sweep.eq ? 1 : 0,
  };
}
/* every signal simulated independently (no position limit) — training rows for the model */
function label(r, c, sym){
  const rows = [];
  for (let j = 0; j < r.B.length; j++){
    const e = evaluate(r, j, c, sym); if (!e.sig) continue;
    const t = simulate(makeTrade(e.sig, c, "label"), r.B, j + 1);
    rows.push({sig:e.sig, trade:t, f:features(r, j, e.sig)});
  }
  return rows;
}

/* =================== GRADIENT-BOOSTED MODEL SCORER (trained in Python, exported as JSON) =================== */
function scoreModel(model, f){
  if (!model) return null;
  const x = model.features.map(k => f[k] ?? 0);
  let raw = model.init;
  // scikit-learn compares float32 feature values against its split thresholds, so do the same for exact parity
  for (const t of model.trees){ let n = 0; while (t.l[n] !== -1) n = Math.fround(x[t.f[n]]) <= t.t[n] ? t.l[n] : t.r[n]; raw += model.lr * t.v[n]; }
  return 1 / (1 + Math.exp(-raw));
}
function calibrated(model, p){ if (!model || p == null || !model.calibration) return null; const b = model.calibration.find(c => p >= c.lo && p < c.hi); return b || null; }

/* =================== PLAIN-ENGLISH EXPLANATION =================== */
function explain(s, t, extra = {}){
  const x = s.ctx, nm = NAMES[s.sym] || s.sym, bull = s.dir === 1, side = bull ? "BUY (long)" : "SELL (short)";
  const why = [];
  if (x.sweep) why.push(`Liquidity sweep (stop hunt): the ${fmtUTC(x.sweep.time)} candle pushed ${bull ? "down to" : "up to"} ${fmtP(x.sweep.ext)}, ${bull ? "below" : "above"} the ${x.sweep.eq ? "equal " + (bull ? "lows" : "highs") : "swing " + (bull ? "low" : "high")} at ${fmtP(x.sweep.level)}, where stop orders were resting. It then closed back ${bull ? "above" : "below"} at ${fmtP(x.sweep.close)}. Big players took that liquidity and price rejected the move.`);
  if (x.choch) why.push(`Change of character: the ${fmtUTC(x.choch.time)} candle closed at ${fmtP(x.choch.close)}, ${bull ? "above the last lower high" : "below the last higher low"} at ${fmtP(x.choch.level)}. This is the first ${bull ? "bullish" : "bearish"} break against the previous trend.`);
  if (x.bos) why.push(`Break of structure: the ${fmtUTC(x.bos.time)} candle closed ${bull ? "above" : "below"} the swing at ${fmtP(x.bos.level)}, confirming ${bull ? "buyers" : "sellers"} are in control.`);
  if (x.fvg) why.push(`Fair value gap retest: price came back into the ${bull ? "bullish" : "bearish"} gap ${fmtP(x.fvg.bottom)} – ${fmtP(x.fvg.top)} (left by a fast ${bull ? "up" : "down"} move) and held. This is where the entry sits.`);
  if (x.ob) why.push(`Order block retest: price returned to the last ${bull ? "down" : "up"} candle before the impulse (${fmtP(x.ob.bottom)} – ${fmtP(x.ob.top)}) and held.`);
  if (x.htf) why.push(`Higher timeframe: this all happened inside an unfilled ${x.htf.tf} ${bull ? "bullish" : "bearish"} ${x.htf.kind} (${fmtP(x.htf.bottom)} – ${fmtP(x.htf.top)}).`);
  if (s.hits.includes("EMA trend")) why.push(`Trend filter: price ${bull ? "above" : "below"} EMA 50 (${fmtP(x.ema50)}) and EMA 20 ${bull ? "above" : "below"} EMA 50.`);
  if (s.hits.includes("RSI")) why.push(x.div ? `RSI divergence: price made a ${bull ? "lower low" : "higher high"} but RSI did not (${x.div.rsiA.toFixed(1)} → ${x.div.rsiB.toFixed(1)}), so momentum is fading.` : `RSI was ${bull ? "oversold (below 30)" : "overbought (above 70)"} recently and is now ${isN(x.rsi) ? x.rsi.toFixed(1) : "—"}.`);
  const R = s.risk, slWhy = x.baseKind === "sweep" ? `beyond the sweep extreme ${fmtP(x.base)}` : x.baseKind === "ob" ? `beyond the order block edge ${fmtP(x.base)}` : `beyond the last swing ${fmtP(x.base)}`;
  const plan = [
    `Entry: ${s.order === "market" ? `${fmtP(s.entry)} (market order now, at the confirmation close)` : `${fmtP(s.entry)} (limit order at the ${s.trigger === "FVG" ? "gap" : "order block"} edge, valid for the next few candles)`}`,
    `Stop loss: ${fmtP(s.sl)}, ${slWhy} plus a 0.5 × ATR buffer of ${fmtP(0.5 * x.atr)}. Risk per unit: ${fmtP(R)}.`,
    `Take profit 1: ${fmtP(s.tp1)} (1:2). Close half here and move the stop to entry.`,
    `Take profit 2: ${fmtP(s.tp2)} (1:${((s.tp2 - s.entry) * s.dir / R).toFixed(1)}), ${s.tp2Kind === "liquidity" ? "the next untouched swing where opposite liquidity rests" : "3R target (no closer liquidity pool at 3R or more)"}.`,
  ];
  if (t && t.riskAmt) plan.push(`Position size for ${extra.riskPct ?? DEFAULTS.risk}% risk: ${(t.riskAmt / R).toFixed(R > 50 ? 4 : 3)} ${s.sym === "XAUUSDT" ? "oz" : "BTC"} (risking $${t.riskAmt.toFixed(0)}).`);
  if (extra.prob != null) plan.push(`Model check: ${Math.round(extra.prob * 100)}% estimated chance that TP1 is hit before the stop${extra.calib ? ` (on unseen past data, signals scored like this won ${Math.round(extra.calib.win * 100)}% of ${extra.calib.n})` : ""}.`);
  return {title:`${side} ${nm} · ${s.tf} · confidence ${s.score}%`, why, plan,
    short:`${bull ? "BUY" : "SELL"} ${nm} ${s.tf} · Entry ${fmtP(s.entry)} · SL ${fmtP(s.sl)} · TP1 ${fmtP(s.tp1)} · TP2 ${fmtP(s.tp2)} · ${s.detail.join(" + ")}`};
}

return {TF_SEC, HTF_OF, NAMES, DEFAULTS, FEATURES, math:{sma, ema, rma, atr, rsi, isN}, fmtP, fmtUTC, fmtDay,
  swings, structure, fvgs, orderBlocks, sweeps, divergences, htfZones, analyze, evaluate,
  makeTrade, fill, step, stepPending, advance, floatR, simulate, backtest, features, label, scoreModel, calibrated, explain};
});
