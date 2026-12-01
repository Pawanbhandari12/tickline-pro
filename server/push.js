/* Browser push notifications (Web Push / VAPID). Works while the browser is running, even with the dashboard tab closed. */
const webpush = require("web-push");
const store = require("./store");

let vapid = store.read("vapid.json", null);
if (!vapid){ vapid = webpush.generateVAPIDKeys(); store.write("vapid.json", vapid); console.log("[push] generated new VAPID keys"); }
webpush.setVapidDetails("mailto:alerts@tickline.local", vapid.publicKey, vapid.privateKey);
let subs = store.read("subs.json", []);

function subscribe(sub){
  if (!sub || !sub.endpoint) throw new Error("Invalid subscription");
  subs = subs.filter(s => s.endpoint !== sub.endpoint); subs.push(sub); store.write("subs.json", subs);
  return subs.length;
}
async function send(payload){
  if (!subs.length) return 0;
  const body = JSON.stringify(payload); let ok = 0;
  await Promise.all(subs.map(async s => {
    try { await webpush.sendNotification(s, body, {TTL:3600, urgency:"high"}); ok++; }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410){ subs = subs.filter(x => x.endpoint !== s.endpoint); store.write("subs.json", subs); }
                else console.warn("[push] send failed:", e.statusCode || e.message); }
  }));
  return ok;
}
module.exports = {publicKey: vapid.publicKey, subscribe, send, count: () => subs.length};
