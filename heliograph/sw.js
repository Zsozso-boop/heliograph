/* Heliograph service worker: offline app shell + cached 3D engine and map tiles. */
const VERSION = 'hg-v1.1.0';
const SHELL_CACHE = `${VERSION}-shell`;
const CESIUM_CACHE = 'hg-cesium-1.120.0';
const TILE_CACHE = 'hg-tiles-v1';
const MAX_TILES = 3000;

const SHELL = [
  './', 'index.html', 'config.js', 'manifest.webmanifest', 'css/app.css',
  'js/main.js', 'js/scene.js', 'js/solar.js', 'js/tz.js', 'js/dem.js', 'js/horizon.js', 'js/buildings.js',
  'js/analysis.js', 'js/weather.js', 'js/search.js', 'js/storage.js', 'js/fx.js', 'js/chart.js', 'js/format.js', 'js/png.js', 'js/dial.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png', 'icons/apple-touch-icon.png', 'icons/favicon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => Promise.all(SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.endsWith('-shell') && k !== SHELL_CACHE) await caches.delete(k);
      if (k.startsWith('hg-cesium-') && k !== CESIUM_CACHE) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

const isCesium = (u) => /cdn\.jsdelivr\.net\/npm\/cesium@|cesium\.com\/downloads\/cesiumjs|unpkg\.com\/cesium@/.test(u);
const isTile = (u) => /elevation-tiles-prod|server\.arcgisonline\.com|basemaps\.cartocdn\.com|tile\.openstreetmap\.org|fonts\.(googleapis|gstatic)\.com/.test(u);

let putCount = 0;
async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_TILES; i++) await cache.delete(keys[i]);
}

async function cacheFirst(req, cacheName, trimIt = false) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok || res.type === 'opaque') {
    cache.put(req, res.clone()).catch(() => {});
    if (trimIt && ++putCount % 100 === 0) trim(cache);
  }
  return res;
}

// App files: always try the network first so updates pushed to GitHub show up immediately.
async function networkFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch {
    return (await cache.match(req, { ignoreSearch: true })) || new Response('Offline', { status: 503 });
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = req.url;
  if (new URL(url).origin === self.location.origin) {
    if (req.mode === 'navigate') {
      e.respondWith(fetch(req).then((res) => { caches.open(SHELL_CACHE).then((c) => c.put('index.html', res.clone())); return res; }).catch(async () => (await caches.match('index.html')) || Response.error()));
      return;
    }
    e.respondWith(networkFirst(req));
    return;
  }
  if (isCesium(url)) { e.respondWith(cacheFirst(req, CESIUM_CACHE)); return; }
  if (isTile(url)) { e.respondWith(cacheFirst(req, TILE_CACHE, true).catch(() => Response.error())); return; }
  // APIs (weather, search, Overpass, Cesium ion) go straight to the network; the app caches what it needs.
});
