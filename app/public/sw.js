// Offline shell: cache the app, its model tables and the match index. Live data
// is never cached here; the app already fails soft to replay.
const CACHE = "wp-shell-v1";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./data/manifest.json"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  // model tables, match data and the shell: cache first, then network
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit) return hit;
      return fetch(e.request).then((res) => {
        if (res.ok && (url.pathname.includes("/data/") || url.pathname.includes("/assets/") || url.pathname.endsWith("/"))) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      });
    }).catch(() => caches.match("./index.html"))
  );
});
