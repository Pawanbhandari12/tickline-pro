/* OFFLINE TEST DATA ONLY. Writes synthetic candles to research/data so the label -> train pipeline can be tested
   without internet. Results on this data mean nothing about real markets. Delete research/data before real training. */
const fs = require("fs"), path = require("path");
const DATA = path.join(__dirname, "..", "research", "data"); fs.mkdirSync(DATA, {recursive:true});
function rng(a){ return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
for (const [sym, p0, seed] of [["BTCUSDT", 40000, 3], ["XAUUSDT", 2600, 9]]){
  const r = rng(seed), n = 365 * 96 * 1.5, t0 = 1704067200, base = []; let p = p0, drift = 0;
  for (let i = 0; i < n; i++){ if (i % 200 === 0) drift = (r() - .5) * 0.0016; const o = p, c = o * (1 + drift + (r() - .5) * 0.006);
    base.push({time:t0 + i * 900, open:o, high:Math.max(o, c) * (1 + r() * 0.003), low:Math.min(o, c) * (1 - r() * 0.003), close:c, volume:10 + r() * 90}); p = c; }
  for (const [tf, sec] of [["15m", 900], ["30m", 1800], ["4h", 14400]]){
    const out = []; for (const b of base){ const t = Math.floor(b.time / sec) * sec, l = out.at(-1);
      if (l && l.time === t){ l.high = Math.max(l.high, b.high); l.low = Math.min(l.low, b.low); l.close = b.close; l.volume += b.volume; } else out.push({...b, time:t}); }
    fs.writeFileSync(path.join(DATA, `${sym}_${tf}.csv`), "time,open,high,low,close,volume\n" + out.map(b => [b.time, b.open.toFixed(2), b.high.toFixed(2), b.low.toFixed(2), b.close.toFixed(2), b.volume.toFixed(3)].join(",")).join("\n"));
    console.log(`synthetic ${sym} ${tf}: ${out.length} candles`);
  }
}
