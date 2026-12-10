// The route's own map ("show up and go"): at an import, the corridor of tiles the route lock needs
// (core/corridor.js over app/tiles.js), kept on the tablet with the map built from it; on the road, more tiles
// when the car leaves that map while there's signal (for GET ME BACK).
import { lockCorridor, growAround } from '../core/corridor.js';
import { prepTile, tileKey } from '../core/tiledoc.js';
import { createTileGetter, saveRouteDoc, loadRouteDoc } from './tiles.js';

const prepared = new Map();   // tiles prepared this session (Cache Storage keeps the raw tiles across reloads)
let getter = null;
const tiles = () => (getter ??= createTileGetter());

// rows: schedule rows; start: { lat, lon, heading? }; routeId: the route's savedAt (the map is kept for it).
export async function lockOnTiles({ rows, start, pins = null, routeId = null, onProgress = () => {} }) {
  const t0 = Date.now();
  const r = await lockCorridor({ rows, start, pins, getTiles: tiles().getTiles, prepared, onProgress });
  if (r.doc) await saveRouteDoc(r.doc, routeId).catch((e) => console.warn('route map', e));
  return { ...r, ms: Date.now() - t0, stats: { ...tiles().stats }, down: tiles().sourcesDown() };
}

// The car is where the route's map doesn't reach: the tiles around it, added to the map (online only).
export async function growRouteMap({ lat, lon, routeId }) {
  const doc0 = await loadRouteDoc(routeId);
  if (!doc0) return null;
  if (!prepared.size && doc0.tiles?.length) {   // after a reload: the corridor's tiles again, from the tablet's cache
    for (const t of await tiles().getTiles(doc0.tiles.map((k) => k.split('/').map(Number)))) prepared.set(tileKey(t.x, t.y), prepTile(t));
  }
  const doc = await growAround({ lat, lon, getTiles: tiles().getTiles, prepared, origin: doc0.origin ?? null });
  if (doc) await saveRouteDoc(doc, routeId).catch(() => {});
  return doc;
}

// Whether the route's map covers a place (its tile is one of the map's).
export function covers(doc, lat, lon, tileOf) {
  if (!doc?.tiles) return false;
  const [x, y] = tileOf(lat, lon);
  return doc.tiles.includes(tileKey(x, y));
}

export { loadRouteDoc };
