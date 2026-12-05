const BUILD_VERSION = 'v4';
const CACHE_NAME = `orbita-shell-${BUILD_VERSION}`;
const APP_ASSETS = [
  './',
  './index.html',
  './styles.css?v=v4',
  './manifest.json',
  './assets/icon.svg',
  './js/app.js?v=v4',
  './js/map.js',
  './js/metadata.js',
  './js/orbit.js',
  './js/passes.js',
  './js/sky.js',
  './js/storage.js',
  './js/topo.js',
  './js/vendor/satellite.mjs',
  './data/world-110m.json',
  './data/fallback-omm.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          APP_ASSETS.map((assetUrl) =>
            cache.add(new Request(assetUrl, { cache: 'reload' }))
          )
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;

  // Never intercept or cache live CelesTrak orbital feeds
  if (url.hostname === 'celestrak.org') {
    return;
  }

  if (url.origin === self.location.origin) {
    const isImmutableVendor =
      url.pathname.includes('/js/vendor/') ||
      url.pathname.endsWith('/world-110m.json') ||
      url.pathname.endsWith('/icon.svg');

    if (isImmutableVendor) {
      event.respondWith(
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          return fetch(event.request).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
            }
            return res;
          });
        })
      );
      return;
    }

    // Network-first with HTTP revalidation (bypasses stale GitHub Pages 10m cache)
    const netRequest = new Request(event.request.url, {
      cache: 'no-cache',
      credentials: 'same-origin',
    });

    event.respondWith(
      fetch(netRequest)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return res;
        })
        .catch(() => caches.match(event.request))
    );
  }
});
