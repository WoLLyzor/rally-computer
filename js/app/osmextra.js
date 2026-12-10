// After Ready, in the background: the covered bridges along the route, from OpenStreetMap (Overpass), for the
// Drive map when the route's map came from tiles (tiles don't mark covered bridges; the built-in map has its own).
// One trimmed query along the route's path, one server at a time. Nothing waits on it, and a failure only goes
// to the journal. Posted speed limits aren't fetched: nothing in the app uses them (the CAST check goes by road
// class on every map, and the crew doesn't set limits).
import { TILE_CACHE } from './tiles.js';
import { thinPath, bridgeQuery, bridgesFrom } from '../core/osmextra.js';

const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'];

// path: the lock's { ll, cum }. Returns { bridges: [[lat, lon, name]], server } or throws when no server answers.
export async function fetchRouteBridges(path, { fetchFn = (...a) => fetch(...a), timeoutMs = 60000 } = {}) {
  const pts = thinPath(path);
  if (pts.length < 2) return { bridges: [], server: null };
  const body = 'data=' + encodeURIComponent(bridgeQuery(pts));
  let last = null;
  for (const url of SERVERS) {
    const host = new URL(url).host;
    try {
      const r = await fetchFn(url, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) { last = new Error(`${host} ${r.status}`); continue; }
      const j = await r.json();
      // A server that ran out of time or memory still answers 200, with a remark and no elements.
      if (!Array.isArray(j.elements) || /error/i.test(j.remark || '')) { last = new Error(`${host}: ${j.remark || 'no elements'}`); continue; }
      return { bridges: bridgesFrom(j), server: host };
    } catch (e) { last = e; }
  }
  throw last || new Error('no Overpass server answered');
}

// Kept with the route's tiles, so the Drive map has them after a reload too.
export async function saveExtras(extras, routeId) {
  const c = await caches.open(TILE_CACHE);
  await c.put('doc/extras', new Response(JSON.stringify({ routeId, ...extras }), { headers: { 'Content-Type': 'application/json' } }));
}
// routeId null: the last ones fetched, whatever the route (the map keeps those inside its own box).
export async function loadExtras(routeId = null) {
  try {
    const r = await (await caches.open(TILE_CACHE)).match('doc/extras');
    if (!r) return null;
    const j = await r.json();
    return routeId == null || j.routeId === routeId ? j : null;
  } catch { return null; }
}

export async function addRouteExtras({ path, routeId, fetchFn }) {
  const t0 = Date.now();
  const { bridges, server } = await fetchRouteBridges(path, { fetchFn });
  await saveExtras({ bridges, at: Date.now() }, routeId).catch(() => {});
  return { bridges, server, ms: Date.now() - t0 };
}
