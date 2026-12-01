/* Runs a Python script with whichever command exists on this computer (python3 on macOS/Linux, python or py on Windows). */
const {spawnSync} = require("child_process");
const args = process.argv.slice(2);
for (const cmd of process.platform === "win32" ? ["python", "py", "python3"] : ["python3", "python"]){
  const r = spawnSync(cmd, args, {stdio:"inherit"});
  if (r.error && r.error.code === "ENOENT") continue;
  process.exit(r.status ?? 1);
}
console.error("Python 3 was not found. Install it from https://python.org (Windows: tick \"Add Python to PATH\").");
process.exit(1);
