/* Automated checks for the trading engine. Run: npm test
   Covers detection rules, trade mechanics (fills, stops, targets, fees), the no-look-ahead guarantee,
   the 15m/30m restriction and model parity. Exits with code 1 if anything fails. */
const fs = require("fs");
const path = require("path");
const C = require("../public/smc.js");
const ROOT = path.join(__dirname, "..");
let pass = 0, fail = 0;
const ok = (cond, name, extra) => { if (cond){ pass++; } else { fail++; console.log("  FAIL", name, extra ?? ""); } };
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));
const bar = (i, o, h, l, c) => ({time: 1_700_000_000 + i * 900, open:o, high:h, low:l, close:c, volume:1});

/* ---------- 1. swings ---------- */
{
  const B = []; const hs = [10, 11, 12, 13, 14, 20, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 6, 7, 8, 9, 10, 11];
  hs.forEach((h, i) => B.push(bar(i, h - .5, h, h - 1, h - .2)));
  const sw = C.swings(B, 5, 5);
  const H = sw.find(s => s.type === "H"), L = sw.find(s => s.type === "L");
  ok(H && H.idx === 5 && H.price === 20 && H.conf === 10, "swing high found at the peak and confirmed 5 bars later", JSON.stringify(H));
  ok(L && L.idx === 15 && L.price === 4, "swing low found at the trough", JSON.stringify(L));
  ok(!sw.some(s => s.conf >= B.length), "no swing is confirmed before its right-side candles exist");
}
/* ---------- 2. FVG ---------- */
{
  const B = [bar(0, 100, 101, 99, 100.5), bar(1, 100.5, 106, 100.4, 105.8), bar(2, 105.8, 107, 102, 106.5)];
  const f = C.fvgs(B);
  ok(f.length === 1 && f[0].dir === 1 && f[0].bottom === 101 && f[0].top === 102, "bullish FVG = gap between candle 1 high and candle 3 low", JSON.stringify(f));
  const D = [bar(0, 100, 101, 99, 99.5), bar(1, 99.5, 99.6, 94, 94.2), bar(2, 94.2, 98, 93, 93.5)];
  const g = C.fvgs(D);
  ok(g.length === 1 && g[0].dir === -1 && g[0].top === 99 && g[0].bottom === 98, "bearish FVG detected", JSON.stringify(g));
}
/* ---------- 3. structure: BOS/CHoCH confirmed on candle CLOSE only ---------- */
{
  // up-swing high at 20, then a candle wicks above 20 but closes below (no break), then a candle closes above (break)
  const B = []; const seq = [10, 11, 12, 13, 14, 20, 14, 13, 12, 11, 10, 11, 12];
  seq.forEach((h, i) => B.push(bar(i, h - .5, h, h - 1, h - .2)));
  B.push(bar(B.length, 15, 21, 14.5, 19.5));        // wick through, close below
  B.push(bar(B.length, 19.5, 22, 19, 21));          // close above -> break
  const sw = C.swings(B, 5, 5), st = C.structure(B, sw);
  const up = st.ev.filter(e => e.dir === 1);
  ok(up.length === 1 && up[0].idx === B.length - 1, "break only on the candle that CLOSES beyond the swing (wick ignored)", JSON.stringify(up));
}
/* ---------- 4. equal highs + liquidity sweep ---------- */
{
  const B = []; const seq = [10, 11, 12, 13, 14, 20, 14, 13, 12, 11, 10, 11, 12, 13, 14, 19.995, 14, 13, 12, 11, 10, 11, 12, 13, 14, 15, 16, 17];
  seq.forEach((h, i) => B.push(bar(i, h - .5, h, h - 1, h - .2)));
  B.push(bar(B.length, 17, 21, 16.8, 18));          // takes the equal highs, closes back below
  const sw = C.swings(B, 5, 5), sp = C.sweeps(B, sw, 0.05);
  const s = sp.find(x => x.idx === B.length - 1);
  ok(s && s.dir === -1 && s.eq === true, "sweep of equal highs (within 0.05%) detected as bearish", JSON.stringify(sp));
}
/* ---------- 5. trade mechanics ---------- */
const sigL = {sym:"BTCUSDT", tf:"15m", dir:1, entry:100, sl:95, tp1:110, tp2:130, order:"market", time:1_700_000_000, closeTime:1_700_000_900, combo:"x", detail:[], score:50};
{
  const cfg = {balance:10000, risk:1, feePct:0, limitBars:3};
  const t = C.makeTrade(sigL, cfg, "test");
  ok(t.status === "pending", "new trade starts pending (no fill at the signal close)");
  C.stepPending(t, 101, 101, 101, 1_700_000_900_000 - 1, true);
  ok(t.status === "pending", "no fill before the signal candle has closed");
  C.stepPending(t, 101, 101, 101, 1_700_000_900_000, true);
  ok(t.status === "open" && t.entry === 101 && t.risk === 6 && t.tp1 === 113 && t.tp2 === 130, "market order fills at the next price; TP1 = 2R from the real fill; TP2 kept if >= 3R", JSON.stringify({e:t.entry, r:t.risk, tp1:t.tp1, tp2:t.tp2}));
  ok(near(t.size, 100 / 6), "position size = 1% of balance / risk per unit");
  C.step(t, 113, 113, 2e12);
  ok(t.tp1Hit && t.stop === 101 && t.status === "open", "TP1 hit -> half closed, stop moved to entry");
  C.step(t, 101, 101, 2e12 + 1);
  ok(t.status === "closed" && t.outcome === "WIN" && near(t.r, 1), "back to entry after TP1 = WIN +1R (no fees)", t.r);
}
{
  const t = C.makeTrade(sigL, {feePct:0}, "test"); C.stepPending(t, 100, 100, 100, 1_700_000_900_000, true);
  C.advance(t, {time:1_700_001_800, open:100, high:111, low:94, close:100}, 900);
  ok(t.status === "closed" && t.outcome === "LOSS" && near(t.r, -1), "candle touching both stop and target counts as a LOSS (stop checked first)", t.r);
}
{
  const t = C.makeTrade(sigL, {feePct:0.05}, "test"); C.stepPending(t, 100, 100, 100, 1_700_000_900_000, true); C.step(t, 94, 94, 2e12);
  const fees = 0.0005 * (100 + 95) / 5;
  ok(near(t.r, -1 - fees) && near(t.pnl, t.r * 100), "fees deducted from the result in R and dollars", t.r);
}
{
  const s = {...sigL, order:"limit", entry:98}; const t = C.makeTrade(s, {limitBars:3}, "test");
  for (let k = 1; k <= 3; k++) C.advance(t, {time:1_700_000_000 + k * 900, open:101, high:102, low:99, close:101}, 900);
  ok(t.status === "pending", "limit order stays valid for 3 candles", t.status);
  C.advance(t, {time:1_700_000_000 + 4 * 900, open:101, high:102, low:99, close:101}, 900);
  ok(t.status === "expired", "limit order not reached within 3 candles expires (counted as no trade)", t.status);
  const u = C.makeTrade(s, {limitBars:3}, "test");
  C.advance(u, {time:1_700_000_900, open:99, high:99.5, low:97.5, close:98.5}, 900);
  ok(u.status === "open" && u.entry === 98, "limit order fills at its price when touched", u.entry);
  const v = C.makeTrade(s, {limitBars:3}, "test");
  C.advance(v, {time:1_700_000_900, open:96, high:96.5, low:95.5, close:96}, 900);
  ok(v.status === "open" && v.entry === 96, "gap through the limit fills at the (better) open price", v.entry);
  const w = C.makeTrade(s, {limitBars:3}, "test");
  C.advance(w, {time:1_700_000_900, open:94, high:94, low:93, close:93.5}, 900);
  ok(w.status === "cancelled", "order whose fill would already be past the stop is cancelled", w.status);
}
/* ---------- 6. no look-ahead + detection on realistic data ---------- */
function randomWalk(n, seed, start){
  let s = seed; const rnd = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  const B = []; let p = start, drift = 0;
  for (let i = 0; i < n; i++){ if (i % 60 === 0) drift = (rnd() - .5) * .004; const o = p, c = o * (1 + drift + (rnd() - .5) * .01);
    B.push({time:1_700_000_000 + i * 900, open:o, high:Math.max(o, c) * (1 + rnd() * .004), low:Math.min(o, c) * (1 - rnd() * .004), close:c, volume:1 + rnd()}); p = c; }
  return B;
}
function toHTF(B, sec){ const H = []; for (const b of B){ const t = Math.floor(b.time / sec) * sec, l = H.at(-1);
  if (l && l.time === t){ l.high = Math.max(l.high, b.high); l.low = Math.min(l.low, b.low); l.close = b.close; } else H.push({...b, time:t}); } return H; }
{
  const B = randomWalk(1400, 7, 50000), H = toHTF(B, 14400), cfg = {};
  const full = C.analyze(B, H, "15m", cfg);
  let sigs = 0, mism = 0;
  for (let j = 300; j < B.length; j += 1){
    const a = C.evaluate(full, j, cfg, "BTCUSDT"); if (!a.sig) continue; sigs++;
    // re-run with ONLY the candles that existed at that moment
    const tEnd = B[j].time + 900, part = B.slice(0, j + 1), r = C.analyze(part, H.filter(h => h.time + 14400 <= tEnd), "15m", cfg);
    const b = C.evaluate(r, j, cfg, "BTCUSDT");
    if (!b.sig || b.sig.entry !== a.sig.entry || b.sig.sl !== a.sig.sl || b.sig.dir !== a.sig.dir || b.sig.tp2 !== a.sig.tp2) mism++;
    if (sigs >= 25) break;
  }
  ok(sigs > 0, "engine produces signals on realistic data", sigs);
  ok(mism === 0, "NO LOOK-AHEAD: every signal is identical when future candles are removed", `${mism}/${sigs} differ`);
  // signals must satisfy the spec
  let bad = 0;
  for (let j = 0; j < B.length; j++){ const s = C.evaluate(full, j, cfg, "BTCUSDT").sig; if (!s) continue;
    if (s.hits.length < 3 || !near((s.tp1 - s.entry) * s.dir, 2 * s.risk) || (s.tp2 - s.entry) * s.dir < 3 * s.risk - 1e-9 || (s.entry - s.sl) * s.dir <= 0 || s.risk > 5 * s.ctx.atr) bad++; }
  ok(bad === 0, "every signal has >= 3 confluences, TP1 = 1:2, TP2 >= 1:3, stop on the correct side and within 5 ATR", bad);
  // dedupe key uniqueness
  const keys = new Set(); let dup = 0;
  for (let j = 0; j < B.length; j++){ const s = C.evaluate(full, j, cfg, "BTCUSDT").sig; if (!s) continue; const k = `BTCUSDT|15m|${s.time}|SIGNAL${s.dir}`; if (keys.has(k)) dup++; keys.add(k); }
  ok(dup === 0, "at most one signal per symbol + timeframe + candle + type");
}
/* ---------- 7. explanation text ---------- */
{
  const B = randomWalk(1400, 11, 4000), r = C.analyze(B, toHTF(B, 14400), "30m", {});
  let s = null; for (let j = B.length - 1; j > 300 && !s; j--) s = C.evaluate(r, j, {}, "XAUUSDT").sig;
  if (s){ const t = C.makeTrade(s, {}, "test"), ex = C.explain(s, t, {riskPct:1});
    ok(ex.why.length >= 2 && ex.plan.length >= 4 && /Entry/.test(ex.plan[0]) && /Stop loss/.test(ex.plan[1]) && /Take profit 1/.test(ex.plan[2]), "alert explains why, entry, stop loss and take profits"); }
  else ok(false, "found an XAU signal to explain");
}
/* ---------- 8. timeframes restricted to 15m/30m ---------- */
{
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
  ok(cfg.timeframes.length && cfg.timeframes.every(t => t === "15m" || t === "30m"), "config.json trades only 15m and/or 30m", cfg.timeframes);
  const src = fs.readFileSync(path.join(ROOT, "server", "index.js"), "utf8");
  ok(/TRADE_TFS = \["15m", "30m"\]/.test(src), "server refuses any other timeframe");
}
/* ---------- 9. model parity (only if a model has been trained) ---------- */
{
  const file = path.join(ROOT, "server", "models", "model.json");
  if (fs.existsSync(file)){
    const m = JSON.parse(fs.readFileSync(file, "utf8")); let worst = 0;
    for (const v of m.test_vectors || []) worst = Math.max(worst, Math.abs(C.scoreModel(m, Object.fromEntries(m.features.map((k, i) => [k, v.x[i]]))) - v.p));
    ok((m.test_vectors || []).length > 0 && worst < 1e-6, "JavaScript model gives the same probabilities as Python", worst);
  } else console.log("  (no trained model yet; parity check skipped. Run npm run pipeline)");
}

console.log(`\n${fail ? "FAILED" : "ALL PASSED"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
