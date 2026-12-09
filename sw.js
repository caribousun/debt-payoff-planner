/* Debt Payoff Planner service worker: cache the app shell so the
   app works fully offline after the first load.

   SCOPING (important): this origin hosts sibling apps. Every cache
   operation is scoped to THIS app only — activation cleanup deletes
   only caches carrying this app's prefix, and fetch handling only
   ever consults this app's own cache, never the origin-wide cache
   storage. */
const CACHE_PREFIX = 'debt-payoff-planner-';
const CACHE = 'debt-payoff-planner-v4.1';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './payoff.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(
    caches.open(CACHE).then((cache) =>
      cache.match(event.request).then((hit) => {
        if (hit) return hit;
        return fetch(event.request).then((res) => {
          if (res && res.ok && new URL(event.request.url).origin === self.location.origin) {
            cache.put(event.request, res.clone());
          }
          return res;
        });
      })
    )
  );
});
