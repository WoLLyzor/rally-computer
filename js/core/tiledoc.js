// Roads from z14 vector tiles (OpenMapTiles, as OpenFreeMap serves it; Shortbread, as VersaTiles serves it) as the
// app's road map (the roads.json format mapview.decodeMap reads), so the route lock, the Drive map and GET ME BACK
// work anywhere OpenStreetMap covers. Tiles carry no node ids, and the tile maker drops the points a straight road
// doesn't need, even where another road meets or crosses it there. So roads are joined where they share a point,
// where one ends on another's side, and where two cross (not at a bridge or tunnel), and tile seams are joined.
// Each tile is prepared once (prepTile: decoded, cut to its own square, named); buildDoc joins any set of them.
import { decodeTile } from './mvt.js';

export const Z = 14;
// The credit line for a map built from these sources (shown wherever the map is: OSM's licence and the tiles').
export function creditFor(sources = []) {
  // OSM's credit (linked to its copyright page where shown); OpenFreeMap's in the words its terms ask for.
  return ['© OpenStreetMap contributors', ...(sources.includes('openfreemap') ? ['OpenFreeMap © OpenMapTiles Data from OpenStreetMap'] : []), ...(sources.includes('versatiles') ? ['VersaTiles'] : [])].join(' · ');
}
export const CLASSES = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'service', 'track'];
const SKIP_SERVICE = /^(driveway|parking_aisle|drive-through|drive_through|emergency_access)$/;
const REF_PREFIX = { 'us-interstate': 'I', 'us-highway': 'US', 'us-state': 'SR' };

export const SCHEMAS = {
  openmaptiles: {
    roads: 'transportation', labels: 'transportation_name',
    cls(p) {
      if (p.access === 'no' || (p.class === 'service' && SKIP_SERVICE.test(p.service ?? ''))) return -1;
      return { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, minor: 6, service: 7, track: 8 }[p.class] ?? -1;
    },
    under: (p) => p.brunnel === 'bridge' || p.brunnel === 'tunnel',
    label(p) {
      const ref = p.ref ? (REF_PREFIX[p.network] ? `${REF_PREFIX[p.network]} ${p.ref}` : String(p.ref)) : '';
      return { name: p.name || p.name_en || '', refs: ref ? [ref] : [] };
    },
  },
  shortbread: {
    roads: 'streets', labels: 'street_labels',
    cls(p) {
      if (p.motorcar === 'no' || (p.kind === 'service' && SKIP_SERVICE.test(p.service ?? ''))) return -1;
      return { motorway: 0, trunk: 1, primary: 2, secondary: 3, tertiary: 4, unclassified: 5, residential: 6, living_street: 6, service: 7, track: 8 }[p.kind] ?? -1;
    },
    under: (p) => p.bridge === true || p.tunnel === true,
    label(p) { return { name: p.name || p.name_en || '', refs: p.ref ? String(p.ref).split(';').map((s) => s.trim()).filter(Boolean) : [] }; },
  },
};

// ---- tile numbers (web mercator) ----
export function tileOf(lat, lon, z = Z) {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
}
export const tileKey = (x, y) => `${x}/${y}`;
// The tiles a square of half-side m metres around a point touches, as "x/y" keys.
export function tilesNear(lat, lon, m, z = Z) {
  const dLat = m / 110540, dLon = m / (111320 * Math.cos(lat * Math.PI / 180));
  const [x0, y0] = tileOf(lat + dLat, lon - dLon, z), [x1, y1] = tileOf(lat - dLat, lon + dLon, z), out = [];
  for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(tileKey(x, y));
  return out;
}

function clipSeg(x0, y0, x1, y1, E) {   // Liang–Barsky to [0, E]²
  let t0 = 0, t1 = 1; const dx = x1 - x0, dy = y1 - y0;
  for (const [p, q] of [[-dx, x0], [dx, E - x0], [-dy, y0], [dy, E - y0]]) {
    if (p === 0) { if (q < 0) return null; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r; } else { if (r < t0) return null; if (r < t1) t1 = r; }
  }
  return t1 - t0 < 1e-9 ? null : [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}
function clipLine(pts, E) {
  const out = []; let cur = null;
  for (let i = 1; i < pts.length; i++) {
    const s = clipSeg(pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1], E);
    if (!s) { cur = null; continue; }
    const last = cur?.[cur.length - 1];
    if (!last || last[0] !== s[0] || last[1] !== s[1]) { cur = [[s[0], s[1]]]; out.push(cur); }
    cur.push([s[2], s[3]]);
  }
  return out;
}
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy, t = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
  return { d: Math.hypot(px - ax - t * dx, py - ay - t * dy), t };
}

// A grid over segments (global tile units): numeric segment ids, lines[sid] / index[sid].
function segIndex(lines, cell) {
  const cells = new Map(), segLine = [], segAt = [];
  const ck = (gx, gy) => gx * 1048576 + gy;
  lines.forEach((l, li) => {
    for (let i = 1; i < l.pts.length; i++) {
      const sid = segLine.length; segLine.push(li); segAt.push(i);
      const [ax, ay] = l.pts[i - 1], [bx, by] = l.pts[i];
      for (let gx = Math.floor(Math.min(ax, bx) / cell); gx <= Math.floor(Math.max(ax, bx) / cell); gx++)
        for (let gy = Math.floor(Math.min(ay, by) / cell); gy <= Math.floor(Math.max(ay, by) / cell); gy++) {
          const k = ck(gx, gy); let c = cells.get(k); if (!c) cells.set(k, c = []); c.push(sid);
        }
    }
  });
  return {
    segLine, segAt, count: segLine.length,
    box(x0, y0, x1, y1, fn) {
      for (let gx = Math.floor(Math.min(x0, x1) / cell); gx <= Math.floor(Math.max(x0, x1) / cell); gx++)
        for (let gy = Math.floor(Math.min(y0, y1) / cell); gy <= Math.floor(Math.max(y0, y1) / cell); gy++)
          for (const sid of cells.get(ck(gx, gy)) || []) fn(sid);
    },
  };
}

// One tile: its road lines cut to the tile's own square (global units: tile x·extent + x), each named from the
// tile's label layer (the label most of its points lie on, within ~1.3 m).
export function prepTile({ x, y, buf, schema = 'openmaptiles', source = null }) {
  const S = SCHEMAS[schema], L = decodeTile(buf), R = L[S.roads], N = L[S.labels];
  const E = R?.extent ?? 4096, roads = [], labels = [];
  for (const f of R?.features ?? []) {
    if (f.type !== 2) continue;
    const c = S.cls(f.props);
    if (c < 0) continue;
    for (const line of f.lines) for (const part of clipLine(line, E))
      roads.push({ c, br: S.under(f.props), pts: part.map(([px, py]) => [x * E + px, y * E + py]), seam: part.map(([px, py]) => px === 0 || py === 0 || px === E || py === E) });
  }
  for (const f of N?.features ?? []) {
    if (f.type !== 2) continue;
    const lab = S.label(f.props);
    if (!lab.name && !lab.refs.length) continue;
    for (const line of f.lines) labels.push({ ...lab, pts: line.map(([px, py]) => [x * N.extent + px, y * N.extent + py]) });
  }
  const li = segIndex(labels, 64);
  for (const r of roads) {
    const votes = new Map(); let n = 0;
    const vote = (px, py) => {
      n++; let best = -1, bd = 3;
      li.box(px - 3, py - 3, px + 3, py + 3, (sid) => {
        const l = labels[li.segLine[sid]], i = li.segAt[sid], [ax, ay] = l.pts[i - 1], [bx, by] = l.pts[i], { d } = segDist(px, py, ax, ay, bx, by);
        if (d <= bd) { bd = d; best = li.segLine[sid]; }
      });
      if (best >= 0) votes.set(best, (votes.get(best) || 0) + 1);
    };
    for (let i = 0; i < r.pts.length; i++) {
      vote(r.pts[i][0], r.pts[i][1]);
      if (i) vote((r.pts[i - 1][0] + r.pts[i][0]) / 2, (r.pts[i - 1][1] + r.pts[i][1]) / 2);
    }
    let top = -1, tv = 0; for (const [k, v] of votes) if (v > tv) { top = k; tv = v; }
    if (top >= 0 && tv >= Math.max(1, n * 0.3)) { r.name = labels[top].name; r.refs = labels[top].refs; }
  }
  return { x, y, schema, source, extent: E, roads };
}

// Prepared tiles -> the app's map doc. origin [lat, lon]: the local projection's centre (kept fixed as the map grows).
export function buildDoc(prepped, { origin = null, attribution = null, z = Z } = {}) {
  const E = prepped[0]?.extent ?? 4096;
  const roads = [];
  for (const t of prepped) for (const r of t.roads) roads.push({ ...r, pts: r.pts.map((p) => p.slice()) });
  const key = (p) => `${Math.round(p[0])},${Math.round(p[1])}`;
  // Tile seams: a cut point on a tile edge meets the neighbour tile's cut point within ~1 m.
  const eg = new Map();
  roads.forEach((r, ri) => [0, r.pts.length - 1].forEach((i) => {
    if (!r.seam[i]) return;
    const [x, y] = r.pts[i], gx = Math.round(x / 4), gy = Math.round(y / 4);
    let hit = null;
    for (let dx = -1; dx <= 1 && !hit; dx++) for (let dy = -1; dy <= 1 && !hit; dy++)
      for (const [rj, j] of eg.get(`${gx + dx},${gy + dy}`) || []) { const q = roads[rj].pts[j]; if (rj !== ri && Math.hypot(x - q[0], y - q[1]) <= 2.5) { hit = q; break; } }
    if (hit) r.pts[i] = hit.slice();
    const k = `${gx},${gy}`; if (!eg.has(k)) eg.set(k, []); eg.get(k).push([ri, i]);
  }));
  // Junctions: new points are collected first and put in afterwards (segment numbers stay valid meanwhile).
  const idx = segIndex(roads, 128), ins = new Map();
  const add = (ri, j, t, p) => { let l = ins.get(ri); if (!l) ins.set(ri, l = []); l.push({ j, t, p }); };
  const lines = new Map();
  for (const r of roads) for (const k of new Set(r.pts.map(key))) lines.set(k, (lines.get(k) || 0) + 1);
  let tjoins = 0, crossings = 0;
  roads.forEach((r, ri) => {   // a road ending on another road's side
    for (const i of [0, r.pts.length - 1]) {
      const p = r.pts[i];
      if (lines.get(key(p)) > 1) continue;
      let best = null;
      idx.box(p[0] - 2.5, p[1] - 2.5, p[0] + 2.5, p[1] + 2.5, (sid) => {
        const rj = idx.segLine[sid]; if (rj === ri) return;
        const j = idx.segAt[sid], [ax, ay] = roads[rj].pts[j - 1], [bx, by] = roads[rj].pts[j], s = segDist(p[0], p[1], ax, ay, bx, by);
        if (s.d <= 2.5 && s.t > 0 && s.t < 1 && (!best || s.d < best.d)) best = { rj, j, t: s.t, d: s.d };
      });
      if (best) { add(best.rj, best.j, best.t, p.slice()); tjoins++; }
    }
  });
  const stamp = new Int32Array(idx.count).fill(-1);
  for (let sa = 0; sa < idx.count; sa++) {   // two roads crossing with no point there
    const ri = idx.segLine[sa], A = roads[ri];
    if (A.br) continue;
    const i = idx.segAt[sa], [x1, y1] = A.pts[i - 1], [x2, y2] = A.pts[i];
    idx.box(x1, y1, x2, y2, (sb) => {
      if (stamp[sb] === sa) return; stamp[sb] = sa;
      const bj = idx.segLine[sb];
      if (bj <= ri || roads[bj].br) return;   // each pair once
      const sj = idx.segAt[sb], [x3, y3] = roads[bj].pts[sj - 1], [x4, y4] = roads[bj].pts[sj];
      if (Math.max(x3, x4) < Math.min(x1, x2) || Math.min(x3, x4) > Math.max(x1, x2) || Math.max(y3, y4) < Math.min(y1, y2) || Math.min(y3, y4) > Math.max(y1, y2)) return;
      const d = (x2 - x1) * (y4 - y3) - (y2 - y1) * (x4 - x3);
      if (Math.abs(d) < 1e-9) return;
      const t = ((x3 - x1) * (y4 - y3) - (y3 - y1) * (x4 - x3)) / d, u = ((x3 - x1) * (y2 - y1) - (y3 - y1) * (x2 - x1)) / d;
      if (t < 0 || t > 1 || u < 0 || u > 1) return;
      const p = [x1 + t * (x2 - x1), y1 + t * (y2 - y1)], tIn = t > 1e-6 && t < 1 - 1e-6, uIn = u > 1e-6 && u < 1 - 1e-6;
      if (!tIn && !uIn) return;   // they meet at points both already have
      if (tIn) add(ri, i, t, uIn ? p : roads[bj].pts[u < 0.5 ? sj - 1 : sj].slice());
      if (uIn) add(bj, sj, u, tIn ? p : A.pts[t < 0.5 ? i - 1 : i].slice());
      crossings++;
    });
  }
  for (const [ri, list] of ins) {
    const r = roads[ri], pts = [r.pts[0]];
    list.sort((a, b) => a.j - b.j || a.t - b.t);
    let q = 0;
    for (let j = 1; j < r.pts.length; j++) {
      for (; q < list.length && list[q].j === j; q++) if (key(list[q].p) !== key(pts[pts.length - 1])) pts.push(list[q].p);
      if (key(r.pts[j]) !== key(pts[pts.length - 1]) || j === r.pts.length - 1) pts.push(r.pts[j]);
    }
    r.pts = pts;
  }
  // Junction points within ~3 m of each other are one junction: a road drawn a metre past the one it meets gets
  // both a crossing point and an end point there, and a 2 m stub between them would spoil the turn's angle.
  const use0 = new Map();
  for (const r of roads) r.pts.forEach((p, i) => use0.set(key(p), (use0.get(key(p)) || 0) + (i === 0 || i === r.pts.length - 1 ? 2 : 1)));
  const jpts = new Map();
  for (const r of roads) for (const p of r.pts) { const k = key(p); if (use0.get(k) >= 2 && !jpts.has(k)) jpts.set(k, p); }
  const SNAP = 6, parent = new Map(), find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const jg = new Map();
  for (const [k, p] of jpts) {
    parent.set(k, k);
    const gx = Math.floor(p[0] / SNAP), gy = Math.floor(p[1] / SNAP);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (const k2 of jg.get(`${gx + dx},${gy + dy}`) || []) {
      const q = jpts.get(k2);
      if (Math.hypot(p[0] - q[0], p[1] - q[1]) <= SNAP) { const a = find(k), b = find(k2); if (a !== b) parent.set(a, b); }
    }
    const c = `${gx},${gy}`; if (!jg.has(c)) jg.set(c, []); jg.get(c).push(k);
  }
  let merged = 0;
  for (const r of roads) {
    const pts = [];
    for (const p of r.pts) {
      const k = key(p), q = jpts.has(k) ? jpts.get(find(k)) : p;
      if (q !== p) merged++;
      if (!pts.length || key(pts[pts.length - 1]) !== key(q)) pts.push(q);
    }
    r.pts = pts;
  }
  for (let i = roads.length - 1; i >= 0; i--) if (roads[i].pts.length < 2) roads.splice(i, 1);
  const use = new Map(), bump = (p, n) => use.set(key(p), (use.get(key(p)) || 0) + n);
  for (const r of roads) r.pts.forEach((p, i) => bump(p, i === 0 || i === r.pts.length - 1 ? 2 : 1));
  // Out: split at junctions, coordinates in 1e-5 degrees, delta-coded.
  const W = E * 2 ** z, Q = 1e5;
  const toLL = ([X, Y]) => [Math.atan(Math.sinh(Math.PI * (1 - 2 * Y / W))) * 180 / Math.PI, X / W * 360 - 180];
  const names = [''], nameIdx = new Map([['', 0]]);
  const nid = (s) => { if (!s) return 0; if (!nameIdx.has(s)) { nameIdx.set(s, names.length); names.push(s); } return nameIdx.get(s); };
  const out = []; let s = 90, w = 180, n = -90, e = -180;
  for (const r of roads) {
    const label = r.name || r.refs?.[0] || '', alts = (r.refs || []).filter((x) => x !== label).map(nid);
    let from = 0;
    for (let i = 1; i < r.pts.length; i++) {
      if (i < r.pts.length - 1 && (use.get(key(r.pts[i])) || 0) < 2) continue;
      const flat = []; let pa = 0, po = 0;
      for (let j = from; j <= i; j++) {
        const [lat, lon] = toLL(r.pts[j]), a = Math.round(lat * Q), o = Math.round(lon * Q);
        if (j > from && a === pa && o === po) continue;
        flat.push(a - pa, o - po); pa = a; po = o;
        if (lat < s) s = lat; if (lat > n) n = lat; if (lon < w) w = lon; if (lon > e) e = lon;
      }
      if (flat.length >= 4) out.push([r.c, nid(label), alts.length ? alts : 0, flat]);
      from = i;
    }
  }
  const sources = [...new Set(prepped.map((t) => t.source).filter(Boolean))];
  return { v: 1, attribution: attribution ?? creditFor(sources), created: new Date().toISOString(), bbox: out.length ? [s, w, n, e] : [0, 0, 0, 0], ...(origin ? { origin } : {}), q: Q, classes: CLASSES, names, roads: out, bridges: [], osm: true,
    tiles: prepped.map((t) => tileKey(t.x, t.y)), sources,
    stats: { lines: roads.length, named: roads.filter((r) => r.name || r.refs?.length).length, tjoins, crossings, merged } };
}

// Convenience: raw tiles [{ x, y, buf, schema? }] straight to a doc.
export function tilesToDoc(tiles, schema = 'openmaptiles', opts = {}) {
  return buildDoc(tiles.map((t) => prepTile({ ...t, schema: t.schema ?? schema })), opts);
}
