// The Overpass query for the covered bridges along a route (app/osmextra.js), and its answer as map markers.

// The route's path, thinned to at most maxPts points that stay within tol metres of it (Douglas–Peucker), so the
// query stays small: a 100 km route comes down to a few hundred points.
export function thinPath(path, { tol = 40, maxPts = 250 } = {}) {
  const ll = path?.ll || [];
  if (ll.length <= 2) return ll.slice();
  const k = 111320 * Math.cos((ll[0][0] * Math.PI) / 180), xy = ll.map(([la, lo]) => [lo * k, la * 110540]);
  let t = tol, keep;
  do { keep = simplify(xy, t); t *= 1.5; } while (keep.length > maxPts);
  return keep.map((i) => ll[i]);
}
function simplify(xy, tol) {
  const keep = new Uint8Array(xy.length);
  keep[0] = keep[xy.length - 1] = 1;
  const stack = [[0, xy.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], dx = xy[b][0] - ax, dy = xy[b][1] - ay, L2 = dx * dx + dy * dy || 1e-9;
    let far = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = Math.max(0, Math.min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / L2));
      const d = Math.hypot(xy[i][0] - (ax + t * dx), xy[i][1] - (ay + t * dy));
      if (d > far) { far = d; at = i; }
    }
    if (far > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return [...keep.keys()].filter((i) => keep[i]);
}

// Covered bridges within radius metres of the line through the points (Overpass "around" a line).
export function bridgeQuery(points, radius = 300) {
  const line = points.map(([a, o]) => `${a.toFixed(5)},${o.toFixed(5)}`).join(',');
  const near = `(around:${radius},${line})`;
  return `[out:json][timeout:25];(way["bridge"]["bridge"!="no"]["covered"="yes"]${near};way["bridge"]["bridge"!="no"]["bridge:structure"="covered"]${near};);out center tags qt;`;
}

// The answer as [lat, lon, name], one per bridge: ways within 150 m are one bridge (often drawn as several ways,
// some named after the road), and a name with "bridge" in it wins.
export function bridgesFrom(json) {
  const out = [];
  const bridgeName = (n) => /bridge/i.test(n);
  for (const el of json?.elements || []) {
    const c = el.center || (el.lat != null ? { lat: el.lat, lon: el.lon } : null);
    if (!c) continue;
    const t = el.tags || {}, name = t['bridge:name'] || t.name || 'Covered bridge';
    const same = out.find(([a, o]) => Math.hypot((a - c.lat) * 110540, (o - c.lon) * 111320 * Math.cos((a * Math.PI) / 180)) < 150);
    if (same) { if (!bridgeName(same[2]) && bridgeName(name)) same[2] = name; continue; }
    out.push([+c.lat.toFixed(6), +c.lon.toFixed(6), name]);
  }
  return out;
}

// A map doc (roads.json format) with these bridges added to its own.
export function withBridges(doc, bridges) {
  if (!bridges?.length) return doc;
  const names = doc.names.slice(), idx = new Map(names.map((n, i) => [n, i]));
  const nameOf = (n) => { if (!idx.has(n)) { idx.set(n, names.length); names.push(n); } return idx.get(n); };
  return { ...doc, names, bridges: [...(doc.bridges || []), ...bridges.map(([a, o, n]) => [Math.round(a * doc.q), Math.round(o * doc.q), nameOf(n)])] };
}
