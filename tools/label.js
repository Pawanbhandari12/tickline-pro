/* Turns downloaded candles into training rows for the Python model, using EXACTLY the live engine (public/smc.js).
   For every candle it runs the same analysis the server runs (a rolling window of recent candles, like live),
   evaluates the signal rules, then simulates the trade forward on the full history with the same fill/stop/target rules.
   Output: research/data/signals.csv */
const fs = require("fs");
const path = require("path");
const C = require("../public/smc.js");
const ROOT = path.join(__dirname, ".."), DATA = path.join(ROOT, "research", "data");
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, "config.json"), "utf8"));
const ecfg = {balance:cfg.balance, risk:cfg.risk, feePct:cfg.feePct, left:cfg.left, right:cfg.right, eqTol:cfg.eqTol, minConf:cfg.minConf, sweepWin:cfg.sweepWin, structWin:cfg.structWin, limitBars:cfg.limitBars, maxRiskATR:cfg.maxRiskATR ?? 5, maxFeeR:cfg.maxFeeR ?? 0.5};
const WIN = 1500;   // same history depth the live server keeps

function readCSV(file){
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/); lines.shift();
  return lines.map(l => { const [t, o, h, lo, c, v] = l.split(","); return {time:+t, open:+o, high:+h, low:+lo, close:+c, volume:+v}; });
}
const cols = ["time","sym","tf","dir","order","combo","score","status","outcome","win","r","r_gross","entry","sl","tp1","tp2","close_time", ...C.FEATURES];
const out = [cols.join(",")];
let total = 0;
for (const sym of cfg.symbols){
  for (const tf of cfg.timeframes){
    const B = readCSV(path.join(DATA, `${sym}_${tf}.csv`)), H = readCSV(path.join(DATA, `${sym}_${C.HTF_OF[tf]}.csv`)) || [];
    if (!B || B.length < WIN){ console.warn(`skip ${sym} ${tf}: not enough candles (run: npm run history)`); continue; }
    const htfSec = C.TF_SEC[C.HTF_OF[tf]], tfSec = C.TF_SEC[tf]; let n = 0, w = 0, closed = 0; const t0 = Date.now();
    let hStart = 0; const STEP = 750;
    // window [s, hi): candles [lo, hi) are evaluated, each with >= WIN candles of history (except at the very start)
    for (let s = 0; ; s += STEP){
      const lo = s === 0 ? 0 : s + WIN, hi = Math.min(B.length, s + WIN + STEP);
      if (lo >= B.length) break;
      const win = B.slice(s, hi);
      const tEnd = win.at(-1).time + tfSec, tStart = win[0].time - 500 * htfSec;
      while (hStart < H.length && H[hStart].time < tStart) hStart++;
      let hEnd = hStart; while (hEnd < H.length && H[hEnd].time + htfSec <= tEnd) hEnd++;
      const r = C.analyze(win, H.slice(hStart, hEnd), tf, ecfg);
      for (let g = lo; g < hi; g++){
        const j = g - s, ev = C.evaluate(r, j, ecfg, sym); if (!ev.sig) continue;
        const t = C.simulate(C.makeTrade(ev.sig, ecfg, "label"), B, g + 1), f = C.features(r, j, ev.sig), sg = ev.sig;
        out.push([sg.time, sym, tf, sg.dir, sg.order, `"${sg.combo}"`, sg.score, t.status, t.outcome || "", t.outcome === "WIN" ? 1 : 0, t.r ?? "", t.rGross ?? "",
          t.entry ?? sg.entry, sg.sl, t.tp1 ?? sg.tp1, t.tp2 ?? sg.tp2, t.closeTime ? t.closeTime / 1000 : "", ...C.FEATURES.map(k => +(+f[k]).toFixed(6))].join(","));
        n++; if (t.status === "closed"){ closed++; if (t.outcome === "WIN") w++; }
      }
      if (hi >= B.length) break;
    }
    total += n;
    console.log(`${sym} ${tf}: ${B.length} candles -> ${n} signals, ${closed} filled & closed, raw win rate ${closed ? (w / closed * 100).toFixed(1) : "—"}% (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  }
}
fs.writeFileSync(path.join(DATA, "signals.csv"), out.join("\n"));
console.log(`Wrote ${total} signals to research/data/signals.csv. Next: npm run train`);
