// The route's start, checked again where the car left. At the import the app knew the start only roughly: the
// tablet's position at registration, or the GIs' address looked up. A start 3-5 km off can lock "well enough"
// while the first turns sit on the wrong junctions. Two checks catch that:
// - at the check screen, a lock whose first turns don't fit asks where the route starts (doubtfulStart);
// - at START the car stands at the start line. When that's more than 300 m from where the locked route starts,
//   the route is locked again from there alone. The new lock replaces the old one only when it isn't weak, fits at
//   least as well, and starts where the car left (relockAtStart; main.js startCheck does the locking). The last
//   matters when two roads lead into the first turn with the same mileage: the fit can't tell them apart, but a
//   START tapped away from the start line must not move a right lock onto the other road.
import { haversine } from './fusion.js';

export const RELOCK_M = 300;     // START this far from where the locked route starts: lock again from there
export const START_ACC_M = 50;   // a GPS fix at least this good says where the car is
export const GOOD_LOCK = 0.5;    // a lock fitting fewer of its turns than this is weak (as main.js)

// The share of the turns placed with a good fit: a lock as worked out (steps) or as stored (rows).
export function lockFit(lock) {
  const st = lock?.steps ?? (lock?.rows || []).filter((r) => r.turn);
  return st.length ? st.filter((x) => !x.miss && !x.flag).length / st.length : 0;
}

// The first k turns of a stored lock that don't fit (flagged or missed): the start may be wrong. [] when they fit.
export function doubtfulStart(lock, k = 3) {
  if (!lock || lock.error) return [];
  return (lock.rows || []).filter((r) => r.turn).slice(0, k).filter((r) => r.flag || r.miss).map((r) => r.n);
}

// Where the car left from at START. fixes: [{ t, lat, lon, acc }], oldest first, on the sensors' clock (acc null:
// a RaceBox fix without one, taken as good). pa: { t } where the car pulled away (live.js pulledAway), or null.
// The fix just before it pulled away, else the latest good fix. Returns { lat, lon, acc, src } or null (no fix).
export function startPoint(fixes, pa = null, { maxAcc = START_ACC_M } = {}) {
  const good = (fixes || []).filter((f) => Number.isFinite(f.lat) && Number.isFinite(f.lon) && !(f.acc > maxAcc));
  if (pa && Number.isFinite(pa.t)) {
    const f = good.filter((x) => x.t <= pa.t && x.t >= pa.t - 10).at(-1);   // still stopped there
    if (f) return { lat: f.lat, lon: f.lon, acc: f.acc ?? null, src: 'pulled-away' };
  }
  const f = good.at(-1);
  return f ? { lat: f.lat, lon: f.lon, acc: f.acc ?? null, src: 'fix' } : null;
}

const metres = (a, b) => haversine(a[0], a[1], b[0], b[1]);
const r2 = (x) => Math.round(x * 100) / 100;
// Two stored locks the same: starting within 50 m of each other, every turn within 25 m.
function sameLock(a, b) {
  const ta = (a.rows || []).filter((r) => r.turn), tb = (b.rows || []).filter((r) => r.turn);
  if (ta.length !== tb.length || metres(a.path.ll[0], b.path.ll[0]) > 50) return false;
  return ta.every((r, i) => metres([r.lat, r.lon], [tb[i].lat, tb[i].lon]) <= 25);
}

// The check at START. point: { lat, lon } or null; lock: the stored lock; lockFrom(point) -> Promise<{ lock, why }>,
// the lock from that point alone in stored form (lock null, and why, when there's none: no signal, no map).
// Returns, for the journal: { adopted, why, d_m, fitOld, fitNew, away_m, ms }, plus lock (the new one) when adopted.
// d_m: START to the old lock's start; away_m: START to the new lock's start.
// why: 'no fix' | 'no lock' | 'near' (nothing to do) | 'weak' | 'worse' | 'not here' | 'same' | the lock's own reason.
export async function relockAtStart({ point, lock, lockFrom, minM = RELOCK_M, now = () => Date.now() }) {
  if (!point) return { adopted: false, why: 'no fix' };
  const s0 = lock && !lock.error ? lock.path?.ll?.[0] : null;
  if (!s0) return { adopted: false, why: 'no lock' };
  const d_m = Math.round(metres([point.lat, point.lon], s0));
  if (d_m <= minM) return { adopted: false, why: 'near', d_m };
  const fitOld = lockFit(lock), t0 = now();
  let r;
  try { r = await lockFrom(point); } catch (e) { r = { lock: null, why: String(e?.message || e) }; }
  const out = { d_m, fitOld: r2(fitOld), ms: now() - t0 };
  if (!r?.lock || r.lock.error) return { ...out, adopted: false, why: r?.why || r?.lock?.error || 'no map', fitNew: null };
  const fitNew = lockFit(r.lock);
  out.fitNew = r2(fitNew);
  if (fitNew < GOOD_LOCK) return { ...out, adopted: false, why: 'weak' };
  if (fitNew < fitOld) return { ...out, adopted: false, why: 'worse' };
  const s1 = r.lock.path?.ll?.[0];
  out.away_m = s1 ? Math.round(metres([point.lat, point.lon], s1)) : null;
  if (!(out.away_m <= minM)) return { ...out, adopted: false, why: 'not here' };   // the car wasn't at the start line
  if (sameLock(lock, r.lock)) return { ...out, adopted: false, why: 'same' };
  return { ...out, adopted: true, why: null, lock: r.lock };
}
