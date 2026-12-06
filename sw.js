// CIBS Time service worker: keeps the page files so the app opens with no signal. Network first, cache as the fallback.
// CACHE is bumped by publish.ps1 on every publish so phones pick up new files.
const CACHE = 'cibs-time-20261205-1527';
const FILES = ['./', './index.html', './rules.js', './store.js', './daywork.js', './daywork_store.js', './daywork_ui.js', './manifest.webmanifest', './icons/icon-192.png', './icons/icon-512.png', './icons/wordmark.png'];

self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.hostname === 'cdn.jsdelivr.net') {                                          // supabase-js module: cache first, it is pinned to a version
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => { if (res.ok) caches.open(CACHE).then(c => c.put(e.request, res.clone())); return res; })));
    return;
  }
  if (url.origin !== location.origin) return;                                         // Supabase, fonts: straight through
  if (url.pathname.endsWith('/approve.html')) return;                                 // the client approval link: never kept (its address holds the token) and useless without signal
  e.respondWith(fetch(e.request).then(r => { if (r.ok) caches.open(CACHE).then(c => c.put(e.request, r.clone())); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || (e.request.mode === 'navigate' ? caches.match('./index.html') : Response.error()))));
});

