// Service worker: the app shell works offline; API calls always go to the network.
const CACHE = "helpus-v8";
const SHELL = ["./", "index.html", "style.css", "app.js", "chatbot.js", "config.js", "i18n.js", "manifest.webmanifest",
  "img/logo.png", "img/icon-192.png", "img/icon-512.png", "img/favicon-64.png", "img/apple-touch-icon.png",
  "vendor/leaflet/leaflet.js", "vendor/leaflet/leaflet.css", "vendor/qrcode/qrcode.js", "ibo_kb.js", "data/tlemcen_layers.geojson", "offline_base.js",
  "dashboard.html", "dashboard.js", "twin3d.js", "vendor/three/three.module.min.js", "vendor/three/OrbitControls.js",
  "vendor/leaflet/images/marker-icon.png", "vendor/leaflet/images/marker-icon-2x.png", "vendor/leaflet/images/marker-shadow.png",
  "vendor/leaflet/images/layers.png", "vendor/leaflet/images/layers-2x.png"];

self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(
  caches.keys().then((ks) => Promise.all(ks.filter((k) => !k.startsWith(CACHE)).map((k) => caches.delete(k)))).then(() => self.clients.claim())));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET") return;
  // v8: public read-only map data (GIS layers, towers, risk grid) → network first, last copy when offline
  if (/^\/api\/(layers|towers$|risk\/grid)/.test(url.pathname)) {
    e.respondWith(fetch(e.request).then((r) => { if (r.ok) { const cp = r.clone(); caches.open(CACHE + "-data").then((c) => c.put(e.request, cp)); } return r; })
      .catch(() => caches.open(CACHE + "-data").then((c) => c.match(e.request)).then((r) => r || Response.error())));
    return;
  }
  if (url.pathname.startsWith("/api/")) return;
  // tiles + CDN: cache-first so already-seen map areas stay visible offline
  if (url.origin !== location.origin) {
    e.respondWith(caches.open(CACHE + "-ext").then(async (c) => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      try { const r = await fetch(e.request); if (r.ok || r.type === "opaque") c.put(e.request, r.clone()); return r; }
      catch { return hit || Response.error(); }
    }));
    return;
  }
  // app shell: network first, cache fallback
  e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(CACHE).then((c) => c.put(e.request, cp)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
});
