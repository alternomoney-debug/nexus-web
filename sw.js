// Nexus Chat service worker. It lets the site install as an app and opens the right chat
// from a notification. Pages always come from the network first, so updates show at once;
// the saved copy is only used when the network is down.

const CACHE = "nexus-shell-1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Supabase, Backblaze, fonts and GIFs are left alone.
  if (req.method !== "GET" || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok && res.type === "basic") {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    } catch (err) {
      const hit = await caches.match(req, { ignoreSearch: req.mode === "navigate" });
      if (hit) return hit;
      throw err;
    }
  })());
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const channel = e.notification.data && e.notification.data.channel;
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const win = all[0];
    if (win) {
      await win.focus();
      if (channel) win.postMessage({ nexusOpen: channel });
      return;
    }
    await self.clients.openWindow("/");
  })());
});
