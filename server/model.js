/* Loads the model trained by research/train.py and checks that the JavaScript scorer reproduces
   Python's probabilities on the exported test vectors before trusting it. Reloads when the file changes. */
const fs = require("fs");
const path = require("path");
const C = require("../public/smc.js");
const FILE = path.join(__dirname, "models", "model.json");
let model = null, info = {loaded:false, reason:"No model trained yet. Run: npm run pipeline"};

function load(){
  try {
    const m = JSON.parse(fs.readFileSync(FILE, "utf8"));
    const missing = C.FEATURES.filter(f => !m.features.includes(f));
    if (missing.length) console.warn("[model] engine features not used by model:", missing.join(", "));
    let maxErr = 0;
    for (const tv of m.test_vectors || []){ const p = C.scoreModel(m, Object.fromEntries(m.features.map((k, i) => [k, tv.x[i]]))); maxErr = Math.max(maxErr, Math.abs(p - tv.p)); }
    if (maxErr > 1e-6) throw new Error(`JS scorer differs from Python by ${maxErr.toExponential(2)}`);
    model = m;
    info = {loaded:true, trainedAt:m.trained_at, threshold:m.threshold, samples:m.samples, holdout:m.holdout, parityError:maxErr};
    console.log(`[model] loaded (trained ${m.trained_at}, ${m.samples} samples, threshold ${m.threshold}, parity error ${maxErr.toExponential(1)})`);
  } catch (e) {
    model = null; info = {loaded:false, reason: fs.existsSync(FILE) ? "Model file rejected: " + e.message : "No model trained yet. Run: npm run pipeline"};
    if (fs.existsSync(FILE)) console.error("[model]", info.reason);
  }
}
load();
fs.watchFile(FILE, {interval:5000}, load);
module.exports = {get: () => model, info: () => info,
  score: f => C.scoreModel(model, f), calib: p => C.calibrated(model, p)};
