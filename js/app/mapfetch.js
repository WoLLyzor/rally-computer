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
// trial: the START check's try (main.js startCheck). Its tiles and its map are kept apart from the route's, and
// keep() (returned) makes them the route's: called only when its lock is adopted. A try that isn't adopted leaves
// the route's own map as it was for the Drive map and GET ME BACK, even after an app restart, when this session has
// prepared no tiles yet and the try's map would hold the try's tiles alone.
export async function lockOnTiles({ rows, start, pins = null, routeId = null, trial = false, onProgress = () => {} }) {
  const t0 = Date.now(), mine = trial ? new Map(prepared) : prepared;
  const r = await lockCorridor({ rows, start, pins, getTiles: tiles().getTiles, prepared: mine, onProgress });
  const keep = async () => {
    if (mine !== prepared) for (const [k, t] of mine) prepared.set(k, t);
    if (r.doc) await saveRouteDoc(r.doc, routeId).catch((e) => console.warn('route map', e));
  };
  if (!trial) await keep();
  return { ...r, ...(trial ? { keep } : {}), ms: Date.now() - t0, stats: { ...tiles().stats }, down: tiles().sourcesDown() };
}

// The car is where the route's map doesn't reach: the tiles around it, added to the map (online only).
// m: how far around the place (GET ME BACK: 2 km; the map to tap the start on: 6 km).
export async function growRouteMap({ lat, lon, routeId, m = 2000 }) {
  const doc0 = await loadRouteDoc(routeId);
  if (!doc0) return null;
  if (!prepared.size && doc0.tiles?.length) {   // after a reload: the corridor's tiles again, from the tablet's cache
    for (const t of await tiles().getTiles(doc0.tiles.map((k) => k.split('/').map(Number)))) prepared.set(tileKey(t.x, t.y), prepTile(t));
  }
  const doc = await growAround({ lat, lon, m, getTiles: tiles().getTiles, prepared, origin: doc0.origin ?? null });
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
