// Offline cache (A7: full function in airplane mode after the study period). Cache-first for the app's
// own files; anything cross-origin (the Claude API during the study period) goes to the network.
const VERSION = '6d1b71890c71';   // tools/build_precache.mjs writes a content hash here
const CACHE = `rally-${VERSION}`;
const OLD_APP = /^rally-[0-9a-f]{12}$/;   // an earlier version's app files (not the map area, kept pages or shared files)

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const list = await (await fetch('precache.json', { cache: 'no-store' })).json();
    const cache = await caches.open(CACHE);
    await cache.addAll(list);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE && OLD_APP.test(key)) await caches.delete(key);
    await self.clients.claim();
  })());
});

// Pages shared in from Gallery, My Files or Drive (manifest share_target): kept until the Read screen takes
// them (app/pagestore.js takeShared), then the app opens there.
async function shared(request) {
  const form = await request.formData(), c = await caches.open('rally-shared'), t = Date.now();
  let i = 0;
  for (const f of form.getAll('pages')) {
    if (!f || typeof f === 'string' || !f.size) continue;
    await c.put(`shared/${t}-${i++}`, new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream',
      'X-Name': encodeURIComponent(f.name || `shared-${i}`), 'X-Modified': String(f.lastModified || t) } }));
  }
  return Response.redirect(new URL('index.html#scan', self.registration.scope).href, 303);
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) { event.respondWith(shared(event.request)); return; }
  if (event.request.method !== 'GET') return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(event.request, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(event.request);
      if (res.ok) cache.put(event.request, res.clone());
      return res;
    } catch {
      return (await cache.match('index.html')) || Response.error();
    }
  })());
});
