/* Offline support for TetBreak 3D Enhanced PWA. */
function scopeHash(scope) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < scope.length; i++) hash = Math.imul(hash ^ scope.charCodeAt(i), 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, '0');
}
const SCOPE_PREFIX = 'tetbreak-3d-' + scopeHash(self.registration.scope) + '-';
const ASSET_HASH = '07c35b825b5a';
const CACHE = SCOPE_PREFIX + ASSET_HASH;
const FILES = [
  './',
  'index.html',
  'styles.css',
  'game-core.js',
  'audio.js',
  'renderer3d.js',
  'app.js',
  'manifest.webmanifest',
  'icons/apple-touch-icon.png',
  'icons/icon-192.png',
  'icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  const scope = self.registration.scope;
  const ownUrls = new Set(FILES.map(f => new URL(f, scope).href));
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.map(async k => {
      if (k === CACHE) return;
      if (k.startsWith(SCOPE_PREFIX)) {
        await caches.delete(k);
      } else if (/^tetbreak-[0-9a-f]{10}$/.test(k)) {
        const c = await caches.open(k);
        const reqs = await c.keys();
        await Promise.all(reqs.map(req => {
          const u = new URL(req.url);
          const clean = u.origin + u.pathname;
          if (ownUrls.has(clean)) return c.delete(req);
          if (clean.startsWith(scope)) {
            const rel = clean.slice(scope.length);
            if (/^(?:|[^/]+|icons\/[^/]+)$/.test(rel)) return c.delete(req);
          }
          return null;
        }));
        if ((await c.keys()).length === 0) await caches.delete(k);
      }
    }))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).then(hit => hit || fetch(e.request)));
});
