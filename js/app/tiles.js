// Map tiles for the route's corridor (core/corridor.js asks for them): OpenFreeMap first, VersaTiles when it
// fails, kept on the tablet in Cache Storage 'rally-tiles-v1' (an app update deletes only 'rally-<12 hex>' caches,
// so the map stays for the drive). Only the tiles the route lock asks for are fetched, and only after the crew
// starts an import or GET ME BACK needs more map: OpenFreeMap's terms allow downloads kept for offline use when
// the user starts them, at most 4 requests at a time and 3,000 tiles; VersaTiles asks for no prefetching of large
// areas and for 429 / Retry-After to be respected. Overpass is never used here.
export const TILE_CACHE = 'rally-tiles-v1';
export const USE_VERSATILES = true;   // one line to drop the fallback (VersaTiles asks apps to tell them first)
const AT_ONCE = 4, TIMEOUT_MS = 12000, MAX_TILES = 3000, MAX_BYTES = 50e6, GIVE_UP_AFTER = 6;   // OpenFreeMap's limits per download

export const SOURCES = [
  { name: 'openfreemap', schema: 'openmaptiles', template: async (fetchFn) => {
    const r = await fetchFn('https://tiles.openfreemap.org/planet', { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new Error(`OpenFreeMap ${r.status}`);
    const t = (await r.json())?.tiles?.[0];
    if (!t) throw new Error('OpenFreeMap: no tile address');
    return t;
  } },
  // The tileset's own description gives its address (VersaTiles changes paths without notice); the documented one
  // as of 2026-12-09 if that fails.
  { name: 'versatiles', schema: 'shortbread', template: async (fetchFn) => {
    const u = 'https://tiles.versatiles.org/tiles/osm-vector/tiles.json';
    // A relative address is joined by hand: new URL() would escape the {z}/{x}/{y}.
    try { const r = await fetchFn(u, { signal: AbortSignal.timeout(TIMEOUT_MS) }); const t = r.ok ? (await r.json())?.tiles?.[0] : null; if (t) return /^https?:/.test(t) ? t : `https://tiles.versatiles.org${t.startsWith('/') ? '' : '/'}${t}`; } catch { /* the fixed address below */ }
    return 'https://tiles.versatiles.org/tiles/osm-vector/{z}/{x}/{y}';
  } },
];

export { creditFor } from '../core/tiledoc.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// getTiles([[x, y], …]) -> [{ x, y, buf, schema, source }] for the tiles it could get: from the tablet's cache, then
// OpenFreeMap, then VersaTiles. Injectable for tests: fetchFn, cache ({ get(key), put(key, buf, meta) }), online().
export function createTileGetter({ fetchFn = (...a) => fetch(...a), cache = browserCache(), online = () => typeof navigator === 'undefined' || navigator.onLine !== false,
  sources = SOURCES.filter((s) => USE_VERSATILES || s.name !== 'versatiles'), z = 14 } = {}) {
  const stats = { requests: 0, bytes: 0, cached: 0, failed: 0, bySource: {}, down: [] };
  const templates = new Map(), dead = new Set();
  let served = 0;
  async function one(src, tpl, x, y) {
    for (let tries = 0; tries < 2; tries++) {
      try {
        stats.requests++;
        const r = await fetchFn(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y), { signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (r.status === 429 && !tries) { await sleep(Math.min(10, Number(r.headers?.get?.('Retry-After')) || 2) * 1000); continue; }
        if (r.status === 204 || r.status === 404) return new Uint8Array(0);   // no roads there (open water)
        if (!r.ok) return null;
        return new Uint8Array(await r.arrayBuffer());
      } catch { if (tries) return null; }
    }
    return null;
  }
  async function getTiles(list) {
    const out = [];
    let todo = [];
    for (const [x, y] of list) {
      const hit = await cache.get(x, y).catch(() => null);
      if (hit) { out.push({ x, y, buf: hit.buf, schema: hit.schema, source: hit.source }); stats.cached++; } else todo.push([x, y]);
    }
    if (!todo.length) return out;
    if (!online()) { stats.failed += todo.length; return out; }
    if (served + todo.length > MAX_TILES) todo = todo.slice(0, Math.max(0, MAX_TILES - served));
    for (const src of sources) {
      if (!todo.length || dead.has(src.name)) continue;
      let tpl = templates.get(src.name);
      if (!tpl) {
        try { tpl = await src.template(fetchFn); templates.set(src.name, tpl); } catch { dead.add(src.name); stats.down.push(src.name); continue; }
      }
      const queue = todo.slice(), failed = [];
      let tried = 0, got = 0;
      await Promise.all(Array.from({ length: AT_ONCE }, async () => {
        while (queue.length) {
          if (tried >= GIVE_UP_AFTER && !got) { failed.push(...queue.splice(0)); break; }   // this source is down: stop asking it
          if (stats.bytes >= MAX_BYTES) { failed.push(...queue.splice(0)); break; }   // the download's size limit
          const [x, y] = queue.shift();
          tried++;
          const buf = await one(src, tpl, x, y);
          if (!buf) { failed.push([x, y]); continue; }
          got++; served++; stats.bytes += buf.length; stats.bySource[src.name] = (stats.bySource[src.name] || 0) + 1;
          const t = { x, y, buf, schema: src.schema, source: src.name };
          out.push(t);
          cache.put(x, y, buf, { schema: src.schema, source: src.name }).catch(() => {});
        }
      }));
      if (tried >= GIVE_UP_AFTER && !got) { dead.add(src.name); stats.down.push(src.name); }
      todo = failed;
    }
    stats.failed += todo.length;
    return out;
  }
  return { getTiles, stats, sourcesDown: () => [...dead] };
}

// The tablet's tile cache: one entry per tile, whichever source it came from.
export function browserCache() {
  const key = (x, y) => `tiles/14/${x}/${y}`;
  const open = () => caches.open(TILE_CACHE);
  return {
    async get(x, y) {
      const r = await (await open()).match(key(x, y));
      if (!r) return null;
      return { buf: new Uint8Array(await r.arrayBuffer()), schema: r.headers.get('X-Schema') || 'openmaptiles', source: r.headers.get('X-Source') || null };
    },
    async put(x, y, buf, { schema, source }) {
      await (await open()).put(key(x, y), new Response(buf, { headers: { 'Content-Type': 'application/x-protobuf', 'X-Schema': schema, 'X-Source': source } }));
    },
  };
}

// The route's map as built (core/tiledoc.js), kept with the tiles so the Drive map and GET ME BACK load it at once.
export async function saveRouteDoc(doc, routeId) {
  const c = await caches.open(TILE_CACHE);
  await c.put('doc/route', new Response(JSON.stringify({ routeId, doc }), { headers: { 'Content-Type': 'application/json' } }));
}
export async function loadRouteDoc(routeId = null) {
  try {
    const r = await (await caches.open(TILE_CACHE)).match('doc/route');
    if (!r) return null;
    const j = await r.json();
    return routeId == null || j.routeId === routeId ? j.doc : null;
  } catch { return null; }
}
