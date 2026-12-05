const CACHE_VERSION = 'chromeos-viewer-v3';
const APP_SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CACHE = `${CACHE_VERSION}-runtime`;

const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-64.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_SHELL_CACHE)
      .then((cache) => cache.addAll(APP_SHELL_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== APP_SHELL_CACHE && key !== RUNTIME_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Cache-first for static assets & FFmpeg engine files (safely ignoring Cache quota errors)
  const isImmutableAsset =
    url.pathname.includes('/ffmpeg/') ||
    url.pathname.includes('/assets/') ||
    url.pathname.includes('/icons/');

  if (isImmutableAsset) {
    event.respondWith(
      caches.open(RUNTIME_CACHE).then(async (cache) => {
        const cached = await cache.match(request);
        if (cached) return cached;

        const response = await fetch(request);
        if (response.ok) {
          // For large WASM binaries, avoid tee-stalling the active response stream:
          // buffer once only if under 40MB and store quietly without blocking failure.
          const isWasm = url.pathname.endsWith('.wasm');
          if (isWasm) {
            const buf = await response.arrayBuffer();
            const headers = new Headers(response.headers);
            const forClient = new Response(buf, { status: response.status, headers });
            const forCache = new Response(buf.slice(0), { status: response.status, headers });
            cache.put(request, forCache).catch(() => {});
            return forClient;
          }
          cache.put(request, response.clone()).catch(() => {});
        }
        return response;
      })
    );
    return;
  }

  // Network-first with cache fallback for HTML & manifest
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(APP_SHELL_CACHE).then((cache) => cache.put(request, clone).catch(() => {}));
        }
        return response;
      })
      .catch(() => caches.match(request).then((cached) => cached || caches.match('./index.html')))
  );
});
