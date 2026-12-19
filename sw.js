// UUFFUNDS app helper: always loads the latest site, and shows the last saved copy if the phone is offline.
const CACHE = 'uuffunds-v1';
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.add('/')).catch(() => {}));
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.mode !== 'navigate') return;
  e.respondWith(
    fetch(req).then((res) => {
      if (res.ok && new URL(req.url).pathname === '/') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('/', copy));
      }
      return res;
    }).catch(() => caches.match(req).then((m) => m || caches.match('/')))
  );
});
