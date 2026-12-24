// Offline support: network-first for everything same-origin, falling back to the cache.
// Online you always get the latest deploy; offline (garage, no signal) the last copy still works.
const CACHE = 'car-scan-v10';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/style.css',
  'js/app.js',
  'js/backleak.js',
  'js/chart.js',
  'js/connerr.js',
  'js/csvview.js',
  'js/diagnose.js',
  'js/diagnose-ui.js',
  'js/elm327.js',
  'js/faultscan.js',
  'js/measuring.js',
  'js/modules.js',
  'js/obd.js',
  'js/rail.js',
  'js/replay.js',
  'js/selftest.js',
  'js/simulator.js',
  'js/transport.js',
  'js/uds.js',
  'js/version.js',
  'js/vwdtc.js',
  'profiles/golf-mk7-tdi.json',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))),
  );
});
