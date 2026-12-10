// Where the rally starts, from the GIs' start address: one OpenStreetMap search (Nominatim) per address, kept on
// the tablet. Nominatim's usage policy (operations.osmfoundation.org/policies/nominatim, read 2026-12-09): at most
// one request a second, no searching as the user types, results kept (and the same query not sent again), the
// endpoint changeable (GEOCODER, with the site), the app identified (the browser sends the app's address as the
// Referer), and OpenStreetMap credited (the check screen's map). At an event the tablet's GPS is used instead; this
// is for a home test, and it's fine for it to fail (the app then asks).
import { store } from './store.js';

export const GEOCODER = 'https://nominatim.openstreetmap.org/search';   // one line to switch geocoders
const GAP_MS = 1100;   // at most one request a second
let lastAt = 0;
const notFound = new Set();   // searches that found nothing this session: not sent again

// "41.9210, -80.5552" typed in: used as is.
export function parseLatLon(s) {
  const m = String(s ?? '').trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]), lon = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon, name: `${lat}, ${lon}` } : null;
}

// A place for an address or town. Returns { lat, lon, name } or null (not found, no signal, the service down).
export async function findPlace(q, { timeoutMs = 10000 } = {}) {
  const typed = parseLatLon(q);
  if (typed) return typed;
  const key = String(q ?? '').trim().toLowerCase();
  if (!key) return null;
  const cache = store.get('geocode', {}) || {};
  if (cache[key]) return cache[key];
  if (notFound.has(key)) return null;
  const wait = lastAt + GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastAt = Date.now();
  try {
    const r = await fetch(`${GEOCODER}?format=jsonv2&limit=1&q=${encodeURIComponent(q)}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const [hit] = await r.json();
    if (!hit) { notFound.add(key); return null; }
    const out = { lat: Number(hit.lat), lon: Number(hit.lon), name: hit.display_name };
    store.set('geocode', { ...cache, [key]: out });
    return out;
  } catch { return null; }
}
