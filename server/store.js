/* Tiny crash-safe JSON persistence (write to temp file, then atomic rename). */
const fs = require("fs");
const path = require("path");
const DIR = path.join(__dirname, "..", "data");
fs.mkdirSync(DIR, {recursive:true});

function read(name, fallback){
  try { return JSON.parse(fs.readFileSync(path.join(DIR, name), "utf8")); } catch (e) { return fallback; }
}
const timers = {};
function write(name, value){
  const file = path.join(DIR, name), tmp = file + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}
/* coalesce frequent writes (e.g. on every tick) into one write per second */
function writeSoon(name, getValue){
  if (timers[name]) return;
  timers[name] = setTimeout(() => { timers[name] = null; try { write(name, getValue()); } catch (e) { console.error("[store]", name, e.message); } }, 1000);
}
module.exports = {DIR, read, write, writeSoon};
