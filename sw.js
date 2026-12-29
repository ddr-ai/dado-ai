// Dado service worker: offline app shell; CDN modules cached; every API call network-only.
const VERSION = 'dado-v6';
const SHELL = [
  './', './index.html', './oauth-callback.html', './manifest.webmanifest', './css/app.css',
  './icons/icon-192.png', './icons/icon-512.png', './icons/maskable-512.png', './icons/apple-touch-icon.png', './icons/menu-logo.png',
  './js/app.js', './js/util.js', './js/db.js', './js/vault.js', './js/markdown.js', './js/providers.js',
  './js/routing.js', './js/tools.js', './js/mcp.js', './js/oauth.js', './js/skills.js', './js/templates.js',
  './js/github.js', './js/supabase.js', './js/schema.js', './js/zip.js',
  './js/views/chat.js', './js/views/builder.js', './js/views/connectors.js', './js/views/skills.js', './js/views/settings.js',
];
// Library CDNs whose immutable, versioned files are safe to cache for offline use.
const CDN_HOSTS = ['esm.sh', 'cdn.jsdelivr.net', 'unpkg.com'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // POST/PUT etc. (all LLM/API traffic) -> network only
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (sameOrigin) {
    // Stale-while-revalidate for the shell; navigations fall back to cached index.html.
    e.respondWith((async () => {
      const cache = await caches.open(VERSION);
      const cached = await cache.match(req, { ignoreSearch: req.mode === 'navigate' });
      const network = fetch(req).then((res) => {
        if (res && res.ok && res.type === 'basic') cache.put(req, res.clone());
        return res;
      }).catch(() => null);
      if (cached) { e.waitUntil(network); return cached; }
      const res = await network;
      if (res) return res;
      if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
      return Response.error();
    })());
    return;
  }
  if (CDN_HOSTS.includes(url.hostname)) {
    e.respondWith((async () => {
      const cache = await caches.open(VERSION + '-cdn');
      const cached = await cache.match(req);
      if (cached) return cached;
      const res = await fetch(req);
      if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
      return res;
    })());
    return;
  }
  // Any other cross-origin GET (model lists, MCP SSE streams, REST APIs, GitHub, Supabase): network only.
});
