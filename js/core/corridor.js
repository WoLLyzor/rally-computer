// The route lock on map tiles fetched as the route needs them ("show up and go": no map prepared at home). The
// tiles around the start come first; after each lock, the tiles wherever the route runs past those on hand (a
// turn that found no road, a turn found only by taking its line as misread, the end of the path) and a buffer
// either side of the whole path (roads for GET ME BACK), until a round needs nothing new. Each tile is prepared
// once (tiledoc.prepTile); every round joins them into one map with the same local origin.
import { decodeMap } from './mapview.js';
import { buildGraph } from './routeproj.js';
import { startsFor, lockRoute } from './routelock.js';
import { prepTile, buildDoc, tilesNear, tileKey } from './tiledoc.js';

// rows: schedule rows (timing.buildSchedule). start: { lat, lon, heading?, also? } where the route begins, roughly:
// the tablet's position at the start, the GIs' start address, a tap on the map; also: more places to look around
// (the GIs' address when the tablet's position is the start). The start is searched for within startR of each. getTiles([[x, y], …]) -> [{ x, y, buf, schema, source }] for
// the tiles it could get (the caller fetches, caches and falls back). prepared: Map "x/y" -> prepared tile (kept
// between calls). Returns { doc, map, graph, lock, rounds, tiles, failed, error? }.
export async function lockCorridor({ rows, start, getTiles, pins = null, attribution = null, prepared = new Map(),
  startM = 2500, bufferM = 1000, aheadM = 3000, startR = 1500, maxRounds = 40, maxTiles = 2500, onProgress = () => {} }) {
  const anchors = [start, ...(start.also || [])].filter((a) => Number.isFinite(a?.lat) && Number.isFinite(a?.lon));
  const origin = [start.lat, start.lon], want = new Set(anchors.flatMap((a) => tilesNear(a.lat, a.lon, startM))), failed = new Set();
  let out = null, round = 0;
  while (round < maxRounds) {
    let missing = [...want].filter((k) => !prepared.has(k) && !failed.has(k));
    if (round > 0 && !missing.length) break;
    if (prepared.size + missing.length > maxTiles) missing = missing.slice(0, Math.max(0, maxTiles - prepared.size));
    if (missing.length) {
      onProgress({ stage: 'fetch', round, have: prepared.size, fetching: missing.length });
      const got = await getTiles(missing.map((k) => k.split('/').map(Number)));
      for (const t of got || []) if (t?.buf) prepared.set(tileKey(t.x, t.y), prepTile(t));
      for (const k of missing) if (!prepared.has(k)) failed.add(k);
    }
    round++;
    if (!prepared.size) return { error: 'tiles', rounds: round, tiles: 0, failed: [...failed] };
    const doc = buildDoc([...prepared.values()], { origin, attribution });
    const map = decodeMap(doc), graph = buildGraph(map);
    // The map is known around a point when every tile within 150 m of it is on hand (or has nothing to give).
    const known = (x, y) => { const [a, o] = map.toLatLon(x, y); return tilesNear(a, o, 150).every((k) => prepared.has(k) || failed.has(k)); };
    const near = anchors.map((a) => { const [x, y] = map.toLocal(a.lat, a.lon); return { x, y }; });
    const starts = startsFor(graph, rows, near, { r: startR, headingDeg: start.heading ?? null, known: round < maxRounds ? known : null, pins });
    const lock = starts.length ? lockRoute(graph, rows, starts, { pins, known: round < maxRounds ? known : null }) : null;
    out = { doc, map, graph, lock, starts: starts.length };
    const turns = rows.filter((r) => r.action === 'turn' && r.dir && r.dir !== 'U').length;
    onProgress({ stage: 'lock', round, have: prepared.size, placed: lock ? lock.steps.filter((s) => !s.miss).length : 0, turns });
    if (round >= maxRounds || prepared.size >= maxTiles) break;
    if (!lock) {   // no road near the start yet: look wider
      for (const a of anchors) for (const k of tilesNear(a.lat, a.lon, startM * (round + 1))) want.add(k);
      continue;
    }
    const ll = (x, y) => map.toLatLon(x, y), { pts, cum } = lock.path;
    for (let i = 0, last = -Infinity; i < pts.length; i++) {
      if (cum[i] - last < 400 && i < pts.length - 1) continue;
      last = cum[i];
      const [a, o] = ll(pts[i][0], pts[i][1]);
      for (const k of tilesNear(a, o, bufferM)) want.add(k);
    }
    // Where any line still in the running ran off the map, and the turns found only weakly or not at all.
    for (const [x, y] of lock.frontier || []) { const [a, o] = ll(x, y); for (const k of tilesNear(a, o, aheadM)) want.add(k); }
    const short = lock.steps.filter((s) => (s.miss && !s.edge) || s.relaxed);
    for (const s of short.slice(0, 6)) { const [a, o] = ll(s.x, s.y); for (const k of tilesNear(a, o, aheadM)) want.add(k); }
    if (short.length || lock.steps.length < turns) { const [a, o] = ll(pts[pts.length - 1][0], pts[pts.length - 1][1]); for (const k of tilesNear(a, o, aheadM)) want.add(k); }
  }
  return { ...out, rounds: round, tiles: prepared.size, failed: [...failed] };
}

// More map around a place (a car off the corridor while online): the prepared tiles plus those within m metres.
export async function growAround({ lat, lon, m = 2000, getTiles, prepared, origin, attribution }) {
  const missing = tilesNear(lat, lon, m).filter((k) => !prepared.has(k));
  if (!missing.length) return null;
  const got = await getTiles(missing.map((k) => k.split('/').map(Number)));
  let added = 0;
  for (const t of got || []) if (t?.buf) { prepared.set(tileKey(t.x, t.y), prepTile(t)); added++; }
  return added ? buildDoc([...prepared.values()], { origin, attribution }) : null;
}
