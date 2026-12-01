/* Tickline service worker: shows push notifications sent by your Tickline server, even when the tab is closed. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));

self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = {title:"Tickline", body:e.data ? e.data.text() : ""}; }
  const opts = {
    body: d.body || "",
    tag: d.tag || undefined,
    renotify: !!d.tag,
    requireInteraction: d.kind === "signal",      // trade signals stay on screen until you dismiss them
    icon: "icon.svg", badge: "icon.svg",
    data: {url: d.url || "./", kind: d.kind},
  };
  e.waitUntil(self.registration.showNotification(d.title || "Tickline", opts));
});

self.addEventListener("notificationclick", e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "./", self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({type:"window", includeUncontrolled:true}).then(list => {
    for (const c of list) if (c.url.startsWith(self.registration.scope) && "focus" in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
