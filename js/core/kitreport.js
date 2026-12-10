// The tablet test kit's report: one import, from the first page to Ready, for tools/kit/score_kit.mjs on the PC
// (acceptance 1: lines confirmed wrongly, lines sent to the crew, lines right after review; acceptance 2: time
// from the last page to the review screen). Built from what main.js keeps in the route as the import goes.

// The values the kit compares, per line.
export const lineValues = (instructions) => (instructions || []).map((r) => ({ n: r.n ?? null, om: r.om ?? null, cast: r.cast_mph ?? null, text: r.text ?? '' }));

// route: the app's route after Ready, with importLog { firstPage, lastPage, done, review, ready } (ms),
// importRead / importFinal (lineValues before the review and at Ready), importStatus { n: status } and
// importReasons { n: [text] } from the first check, importShown [n] (every line the crew was shown), importPages.
export function kitReport({ route, version = null, usd = null, created = new Date() }) {
  const L = route?.importLog || {};
  const secs = (a, b) => (a != null && b != null ? Math.round((b - a) / 1000) : null);
  const read = new Map((route?.importRead || []).map((r) => [r.n, r]));
  const final = new Map((route?.importFinal || lineValues(route?.instructions)).map((r) => [r.n, r]));
  const status = route?.importStatus || {}, reasons = route?.importReasons || {}, shown = new Set(route?.importShown || []);
  const pick = (r) => (r ? { om: r.om ?? null, cast: r.cast ?? null, text: r.text ?? '' } : null);
  const ns = [...new Set([...read.keys(), ...final.keys()])].sort((a, b) => (a ?? 1e9) - (b ?? 1e9));
  const lk = route?.lock;
  return {
    kit: 1, app: version, created: created.toISOString(),
    timings: { firstPage: L.firstPage ?? null, lastPage: L.lastPage ?? null, done: L.done ?? null, review: L.review ?? null, ready: L.ready ?? null,
      lastPageToReview_s: secs(L.lastPage, L.review), firstPageToReady_s: secs(L.firstPage, L.ready) },
    reading: { source: route?.source ?? null, tabletReason: route?.tabletReason ?? null, usd,
      inputTokens: route?.usage?.input_tokens ?? null, outputTokens: route?.usage?.output_tokens ?? null,
      pages: (route?.importPages || []).map((p) => ({ page: p.page, role: p.role ?? null, kind: p.kind ?? null, by: p.by ?? null, rows: p.rows ?? null, file: p.file ?? null })) },
    lines: ns.map((n) => ({ n, status: status[n] ?? 'unchecked', sentToCrew: shown.has(n), reasons: reasons[n] || [],
      read: pick(read.get(n) ?? final.get(n)), final: pick(final.get(n) ?? read.get(n)) })),
    summary: route?.checkSummary ? { lines: route.checkSummary.lines ?? null, confirmed: route.checkSummary.confirmed ?? null, disputed: route.checkSummary.disputed ?? null, unchecked: route.checkSummary.unchecked ?? null } : null,
    lock: lk ? { map: lk.map ?? null, turns: (lk.rows || []).filter((r) => r.turn).length, flagged: lk.flagged?.length ?? 0 } : null,
    start: route?.start ? { lat: route.start.lat, lon: route.start.lon, how: route.start.src ?? null } : null,
  };
}

// The kit file's name: rally-test-2026-12-10-1403.zip (local time).
export function kitName(d = new Date()) {
  const p = (x) => String(x).padStart(2, '0');
  return `rally-test-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
}
