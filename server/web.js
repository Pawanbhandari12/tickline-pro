/* Dashboard web server: static files, JSON API and a live WebSocket channel (only reachable from this computer by default). */
const http = require("http");
const fs = require("fs");
const path = require("path");
const {WebSocketServer} = require("ws");
const push = require("./push");
const store = require("./store");

const PUB = path.join(__dirname, "..", "public");
const REPORT = path.join(__dirname, "..", "research", "reports", "report.html");
const TYPES = {".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".json":"application/json", ".css":"text/css", ".png":"image/png", ".svg":"image/svg+xml", ".ico":"image/x-icon", ".webmanifest":"application/manifest+json"};

function start(desk, cfg, host){
  const send = (res, code, body, type = "application/json") => { res.writeHead(code, {"Content-Type":type, "Cache-Control":"no-store"}); res.end(typeof body === "string" ? body : JSON.stringify(body)); };
  const readBody = req => new Promise((ok, bad) => { let d = ""; req.on("data", c => { d += c; if (d.length > 1e5) req.destroy(); }); req.on("end", () => { try { ok(d ? JSON.parse(d) : {}); } catch (e) { bad(e); } }); });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      // Write endpoints only accept JSON from this page (blocks other websites from posting to your local server).
      if (req.method === "POST" && !String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, {error:"JSON only"});
      if (url.pathname === "/api/state") return send(res, 200, {...desk.snapshot(), vapidPublicKey:push.publicKey});
      if (url.pathname === "/api/health") return send(res, 200, {ok:true, ready:desk.ready, feed:desk.feed.status, uptime:process.uptime()});
      if (url.pathname === "/api/push/subscribe" && req.method === "POST"){ const n = push.subscribe(await readBody(req)); return send(res, 200, {ok:true, subscribers:n}); }
      if (url.pathname === "/api/push/test" && req.method === "POST"){ const n = await push.send({title:"Tickline test alert", body:"Notifications are working. Trade alerts will look like this.", tag:"test-" + Date.now(), kind:"test"}); return send(res, 200, {ok:true, delivered:n}); }
      if (url.pathname === "/api/config" && req.method === "POST"){
        const b = await readBody(req);
        for (const k of ["balance", "risk"]) if (isFinite(b[k]) && b[k] > 0) cfg[k] = +b[k];
        if (b.minProbability === null || (isFinite(b.minProbability) && b.minProbability >= 0 && b.minProbability <= 1)) cfg.notify.minProbability = b.minProbability;
        const file = path.join(__dirname, "..", "config.json"); const disk = JSON.parse(fs.readFileSync(file, "utf8"));
        disk.balance = cfg.balance; disk.risk = cfg.risk; disk.notify.minProbability = cfg.notify.minProbability; fs.writeFileSync(file, JSON.stringify(disk, null, 2));
        broadcast({type:"state", state:{...desk.snapshot(), vapidPublicKey:push.publicKey}});
        return send(res, 200, {ok:true});
      }
      if (url.pathname === "/api/reset" && req.method === "POST"){ desk.trades = desk.trades.filter(t => t.status === "pending" || t.status === "open"); store.write("trades.json", desk.trades); broadcast({type:"state", state:{...desk.snapshot(), vapidPublicKey:push.publicKey}}); return send(res, 200, {ok:true}); }
      if (url.pathname === "/api/candles"){   // used by the dashboard when the server runs the simulated market
        const sym = url.searchParams.get("sym"), tf = url.searchParams.get("tf"), limit = Math.min(1500, +url.searchParams.get("limit") || 1000);
        if (!cfg.symbols.includes(sym) || !require("../public/smc.js").TF_SEC[tf]) return send(res, 400, {error:"bad symbol or timeframe"});
        return send(res, 200, await desk.feed.klines(sym, tf, {limit}));
      }
      if (url.pathname === "/report") return fs.existsSync(REPORT) ? send(res, 200, fs.readFileSync(REPORT, "utf8"), TYPES[".html"]) : send(res, 404, "<p style='font-family:sans-serif'>No model report yet. Run <code>npm run pipeline</code>.</p>", TYPES[".html"]);
      // static
      let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, ""); if (!p) p = "index.html";
      const file = path.join(PUB, p);
      if (!file.startsWith(PUB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, "Not found", "text/plain");
      res.writeHead(200, {"Content-Type":TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control":"no-cache"});
      fs.createReadStream(file).pipe(res);
    } catch (e) { send(res, 500, {error:e.message}); }
  });

  // Only pages served by this server may open the live channel.
  const wss = new WebSocketServer({server, path:"/live", verifyClient: ({origin, req}) => !origin || origin === "http://" + req.headers.host});
  const broadcast = msg => { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };
  wss.on("connection", ws => ws.send(JSON.stringify({type:"state", state:{...desk.snapshot(), vapidPublicKey:push.publicKey}})));
  desk.on("alert", a => broadcast({type:"alert", alert:a}));
  desk.on("trade", t => { const {features, ...rest} = t; broadcast({type:"trade", trade:rest}); });
  let statsT = null; desk.on("trade", () => { if (!statsT) statsT = setTimeout(() => { statsT = null; broadcast({type:"stats", stats:desk.stats()}); }, 1000); });
  if (desk.feed.speed){   // simulated market: stream its ticks so the dashboard chart shows the same simulated prices
    const book = {}; desk.feed.on("book", b => { book[b.sym] = b; });
    desk.feed.on("trade", t => broadcast({type:"tick", sym:t.sym, price:t.price, qty:t.qty, time:t.time, bid:book[t.sym]?.bid, ask:book[t.sym]?.ask, buy:!t.buyerMaker}));
  }
  setInterval(() => broadcast({type:"prices", prices:desk.prices, prevClose:desk.prevClose, feed:desk.feed.status}), 1000);

  server.listen(cfg.port, host, () => console.log(`[web] dashboard: http://localhost:${cfg.port}`));
  return server;
}
module.exports = {start};
