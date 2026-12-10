// App shell and integration: screens, route state, sensors, live loop, persistence, offline cache.
import { h, clear, fmtOm, actionIcon, actionSummary } from './ui/dom.js';
import { mountScan } from './ui/scan.js';
import { mountVerify } from './ui/verify.js';
import { mountCheck } from './ui/check.js';
import { briefing } from './core/briefing.js';
import { mountSettings } from './ui/settings.js';
import { mountDriver } from './ui/driver.js';
import { mountNavigator } from './ui/navigator.js';
import { mountMap, mapGraph, loadMap, resetMap, builtinMap, addBridges } from './ui/map.js';
import { parseText, reparse } from './core/parser.js';
import { runChecks, computeLegs, assignSections, normalizeInstruction, fmtTod, zoneEdge } from './core/instruction.js';
import { buildDigest } from './core/extract.js';
import { createReader } from './app/reader.js';
import { savePages, loadPages, takeShared, loadStep, saveStep } from './app/pagestore.js';
import { lineValues, kitReport, kitName } from './core/kitreport.js';
import { store, loadSettings, saveSettings } from './app/store.js';
import { RallyClock } from './app/clock.js';
import { Voice } from './app/voice.js';
import { LiveLoop } from './app/live.js';
import { segmentTable, buildSchedule } from './core/timing.js';
import { LOCK_V } from './core/routelock.js';
import { doubtfulStart } from './core/relock.js';
import { renderTimes } from './ui/times.js';
import { RaceBox } from './sensors/racebox.js';
import { TabletGps, listenButtons } from './sensors/gps.js';
import { RichtaListener } from './app/listen.js';
import { GLOSSARY, HINTS } from './app/glossary.js';
import { distWords } from './app/coach.js';
import * as POLICY from './app/policy.js';

const app = document.getElementById('app');
const S = {
  settings: loadSettings(),
  route: store.get('route', null),          // { instructions, pageRowCounts, extraFlags, source, savedAt }
  pages: [],                                 // the instruction pages, for the verify screen's photo crops
  status: { racebox: 'off', obd: 'off', gps: 'off', lastKey: '' },
  view: null, timer: null,
};
const clock = new RallyClock(store.get('clock', null));
const voice = new Voice({ enabled: S.settings.voice, rate: S.settings.voiceRate, name: S.settings.voiceName });

// Hear Richta: the tablet's microphone taps RICHTA BEEPED when it hears the beep it learned at check-in.
const listener = new RichtaListener({
  isSpeaking: () => typeof speechSynthesis !== 'undefined' && speechSynthesis.speaking,
  onBeep: () => {
    ensureLive();
    live.jot('mic', listener.det?.lastHit ?? {});   // what it heard: pitch, loudness over the background, length
    const n0 = live.log.length;
    live.userAction('richta', { via: 'mic' }, 'mic');
    const fresh = live.log.slice(n0), last = fresh[fresh.length - 1]?.text ?? '';
    if (/ignored|not counted twice/.test(last)) return;   // not where Richta beeps, or the same beep again: stay quiet
    voice.speak('Heard Richta.', { alert: false });
    if (fresh.length) S.navApi?.toast(`🎤 Heard Richta. ${last}`);
  },
});
// Off: on the road (2026-11-01) it kept hearing beeps that weren't Richta's, even after making it strict. The
// code stays for a rebuild from a real recording of Richta's beep in the running car.
const HEAR_RICHTA = false;
function syncListener() {
  const want = HEAR_RICHTA && S.settings.listenRichta && S.settings.richtaSound && RichtaListener.supported();
  if (want && !listener.listening) listener.start(S.settings.richtaSound).catch((e) => { console.warn('microphone', e); S.status.mic = `off: ${e.message}`; });
  else if (!want && listener.listening) listener.stop();
}
document.addEventListener('pointerdown', () => listener.resume(), { passive: true });
function learnRichtaSheet() {
  const msg = h('p', {}, 'Put the phone with Richta right next to the tablet, volume up. Tap Start, then run Richta’s Sound Check (or make Richta beep a few times) within 15 seconds.');
  const bar = h('div', { class: 'bar' }, h('i', {}));
  const back = h('div', { class: 'sheet-back' });
  const close = () => { back.remove(); route(); };
  const startBtn = h('button', { class: 'btn-primary', onclick: async () => {
    startBtn.disabled = true; msg.textContent = 'Listening… run Richta’s Sound Check now.';
    try {
      const sound = await listener.learn(15, (f) => { bar.firstChild.style.width = `${Math.round(f * 100)}%`; });
      if (sound) {
        S.settings = { ...S.settings, richtaSound: sound, listenRichta: true }; saveSettings(S.settings); syncListener();
        msg.textContent = `Learned Richta’s beep (${sound.tones.map((t) => `${(t / 1000).toFixed(1)} kHz`).join(', ')}). Hear Richta is on: the tablet taps RICHTA BEEPED when it hears it, and says "Heard Richta".`;
      } else msg.textContent = 'No clear beep heard. Turn the phone’s volume up, put it closer, and try again.';
    } catch (e) { msg.textContent = `The microphone didn’t start (${e.message}). Allow the microphone for this app, then try again.`; }
    startBtn.disabled = false; startBtn.textContent = 'Try again';
  } }, 'Start');
  back.append(h('div', { class: 'sheet' }, h('h2', {}, 'Learn Richta’s beep'), msg, bar, h('div', { class: 'row', style: { marginTop: '12px' } }, startBtn, h('button', { onclick: close }, 'Close'))));
  document.body.append(back);
}
// Hints and Glossary on the Drive screen: a list over the screen, closed by Close or a tap outside it.
function infoSheet(title, items) {
  const back = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) back.remove(); } });
  back.append(h('div', { class: 'sheet' }, h('h2', {}, title),
    h('ul', { class: 'help-list' }, items.map(([t, d]) => h('li', {}, h('b', {}, t), ` ${d}`))),
    h('div', { class: 'row', style: { marginTop: '12px' } }, h('button', { class: 'btn-primary', onclick: () => back.remove() }, 'Close'))));
  document.body.append(back);
}
let live = null;
let racebox = null, gps = null;
let wakeLock = null;

// ---------- route helpers ----------
function checksFor(ins) {
  const flags = runChecks(ins, { pageRowCounts: S.route?.pageRowCounts ?? null });
  return [...(S.route?.extraFlags || []), ...flags];
}
function setRoute(instructions, extra = {}, { lock = true } = {}) {
  const ins = instructions.map(normalizeInstruction);
  if (!ins.some((r) => r.section > 1)) assignSections(ins);
  S.route = { ...(S.route || {}), ...extra, instructions: ins, savedAt: Date.now(), lock: null };
  store.set('route', S.route);
  if (lock) scheduleLock();
  if (live) {
    live.setRoute(ins, { keepPlace: !extra.source });   // a fix to one line mid-rally keeps the place
    if (live.started) saveLive();
  }
}

// The route locked on the road map (core/routelock.js), worked out again whenever the instructions change: every
// step's place (GPS), and the turns the map doesn't settle, for the crew to check. The map is the route's own: the
// corridor of map tiles the lock needs, fetched for it (app/mapfetch.js: OpenFreeMap, else VersaTiles) and kept on
// the tablet; the built-in Ashtabula–Erie map only when no tiles can be had and the route starts inside it; no map
// at all (odometer only) otherwise. at: a GPS fix to start from (Lock route here).
let lockTimer = null;
function scheduleLock(at = null) { clearTimeout(lockTimer); lockTimer = setTimeout(() => lockRouteNow(at).catch((e) => console.warn('route lock', e)), 400); }
const GOOD_LOCK = 0.5;   // share of the turns placed with a good fit for a start to count as found
function lockShare(lock) { const st = lock?.steps || []; return st.length ? st.filter((x) => !x.miss && !x.flag).length / st.length : 0; }
async function lockRouteNow(at = null) {
  const ins = S.route?.instructions, savedAt = S.route?.savedAt;
  if (!ins?.length) return null;
  if (at) { S.route.start = { lat: at.lat, lon: at.lon, heading: at.heading ?? null, src: 'gps' }; store.set('route', S.route); }
  const start = S.route.start ?? null, t0 = Date.now();
  const say = (t) => { S.status.map = t; S.view?.mapStatus?.(t); };
  const { lock: lk } = await workOutLock(start, ins, { say, routeId: savedAt });
  if (S.route?.savedAt !== savedAt) return null;   // changed meanwhile: a newer lock is coming
  S.route.lock = lk;
  store.set('route', S.route);
  reloadMap();
  say(lk.error ? S.status.map : '');
  const info = lk.mapInfo || {};
  live?.jot('lock', { ok: !lk.error, map: lk.map ?? null, flagged: lk.flagged?.length ?? null, error: lk.error ?? null, tiles: info.tiles ?? null, kb: info.kb ?? null, down: info.down ?? null, ms: Date.now() - t0 });
  live?.setLock(S.route.lock);
  S.view?.lockInfo?.(S.route.lock);
  return S.route.lock;
}
// The lock from a start: { lock, keep }. lock: the stored form, or { error, mapInfo } when there's none. It changes
// nothing of the route's but its map from the tiles (app/mapfetch.js), saved for the Drive map and GET ME BACK; with
// trial (the START check's try), not even that: keep() saves it, once the try's lock is adopted.
async function workOutLock(start, ins, { say = () => {}, routeId = S.route?.savedAt, trial = false } = {}) {
  const { findStart, startsFor, lockRoute, serializeLock } = await import('./core/routelock.js');
  const rows = buildSchedule(ins, { startTod: 0 }).rows, pins = S.route?.lockPins || null;
  let lock = null, map = null, how = null, info = {}, keep = async () => {};
  if (start) {
    try {
      const { lockOnTiles } = await import('./app/mapfetch.js');
      say('Getting the map for the route…');
      const r = await lockOnTiles({ rows, start, pins, routeId, trial,
        onProgress: (p) => say(p.stage === 'fetch' ? `Getting the map: ${p.have} pieces so far, ${p.fetching} more…` : `Placing the route on the map: ${p.placed} of ${p.turns} turns…`) });
      if (r.keep) keep = r.keep;
      info = { tiles: r.tiles, rounds: r.rounds, ms: r.ms, down: r.down, failed: r.failed?.length ?? 0, sources: r.doc?.sources ?? [], kb: Math.round((r.stats?.bytes ?? 0) / 1000), cached: r.stats?.cached ?? 0 };
      if (r.lock && r.map && lockShare(r.lock) >= GOOD_LOCK) { lock = r.lock; map = r.map; how = 'tiles'; }
      else if (r.lock) info.weak = Math.round(lockShare(r.lock) * 100);
    } catch (e) { console.warn('route map', e); info.error = String(e?.message || e); }
  }
  if (!lock) {   // no tiles (no signal, both map sources down): the built-in map, when the route starts inside it
    const b = await builtinMap().catch(() => null);
    if (b?.graph) {
      // Around the start (and the GIs' address) when it's on the built-in map; with no start, the junction the
      // first line names, wherever it is on the map (the practice route).
      const anchors = start ? [start, ...(start.also || [])].filter((a) => b.map.inside(a.lat, a.lon)).map((a) => { const [x, y] = b.map.toLocal(a.lat, a.lon); return { x, y }; }) : [];
      const st = anchors.length ? null : findStart(b.graph, rows[0]?.text) ?? findStart(b.graph, rows[1]?.text);
      const starts = anchors.length ? startsFor(b.graph, rows, anchors, { headingDeg: start.heading ?? null, pins }) : st ? [st] : [];
      const L = starts.length ? lockRoute(b.graph, rows, starts, { pins }) : null;
      if (L && lockShare(L) >= GOOD_LOCK) { lock = L; map = b.map; how = 'builtin'; }
    }
  }
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  return { keep, lock: lock ? { ...serializeLock(lock, rows, map), map: how, mapInfo: info }
    : { v: 1, at: Date.now(), error: !start ? 'start' : info.weak != null ? 'weak' : offline ? 'offline' : info.down?.length ? 'source' : 'none', mapInfo: info } };
}
// The route's map changed (a new lock, more tiles): loaded again now, so a Drive map in use keeps drawing.
function reloadMap() { resetMap(); loadMap().catch((e) => console.warn('map', e)); }
// START: the car stands at the start line, better evidence of where the route starts than the import had. More
// than 300 m from where the locked route starts, the route is locked again from there alone, and the new lock is
// kept only when it isn't weak, fits at least as well and starts there (core/relock.js). No voice; one log line
// when it moves. The try's map from the tiles is saved for the route only with its lock: one that isn't kept leaves
// the route's own map (the Drive map, GET ME BACK) as it was.
// The odometer's zero and the timing don't change.
async function startCheck(pt) {
  const lk = S.route?.lock, savedAt = S.route?.savedAt, ins = S.route?.instructions;
  if (!lk || lk.error || !ins?.length) return;
  const { relockAtStart } = await import('./core/relock.js');
  const start = { lat: pt.lat, lon: pt.lon, src: 'start' };
  let keepMap = async () => {};
  const r = await relockAtStart({ point: pt, lock: lk, lockFrom: async () => {
    const { lock: L, keep } = await workOutLock(start, ins, { routeId: savedAt, trial: true });
    keepMap = keep;
    return L.error ? { lock: null, why: L.error } : { lock: L };
  } });
  const still = S.route?.savedAt === savedAt && S.route.lock === lk;   // a line fixed meanwhile: its own lock wins
  live?.jot('relock', { d_m: r.d_m ?? null, fitOld: r.fitOld ?? null, fitNew: r.fitNew ?? null, away_m: r.away_m ?? null, ms: r.ms ?? null, adopted: !!(r.adopted && still), why: r.adopted && !still ? 'changed' : r.why, from: pt.src });
  if (!r.adopted || !still) return;   // the try's map goes with it
  await keepMap();
  S.route.lock = r.lock; S.route.start = start; store.set('route', S.route);
  reloadMap();
  live?.setLock(S.route.lock);
  live?.addLog('Route start moved to where you left; the map follows from there');
  S.view?.lockInfo?.(S.route.lock);
}
// Why the route has no map, in plain words, and what the app does instead.
function mapProblem(lk) {
  const i = lk?.mapInfo || {};
  return ({
    start: 'the app doesn’t know where the rally starts yet.',
    weak: `it doesn’t fit the roads around the start (only ${i.weak ?? 0}% of the turns fit): is the start right?`,
    offline: 'there’s no signal to get the map, and the route isn’t on the built-in map. The app follows the route by the odometer alone until it can get the map.',
    source: 'the map servers (OpenFreeMap, then VersaTiles) didn’t answer. The app follows the route by the odometer alone; try again later.',
    none: 'it couldn’t be followed from the start: check the first lines.',
  })[lk?.error] ?? 'it couldn’t be worked out.';
}
// One GPS position (the live loop's last fix when it's running).
function hereFix(timeout = 20000) {
  if (live?.lastFix && Date.now() - (live.lastFix.t ?? Date.now()) < 60000) return Promise.resolve(live.lastFix);
  return new Promise((res, rej) => {
    if (!navigator.geolocation) { rej(new Error('This tablet gives no position.')); return; }
    setTimeout(() => rej(new Error('No position yet: try again in the open, or type where the rally starts.')), timeout + 2000);   // a permission prompt left open
    navigator.geolocation.getCurrentPosition((p) => res({ lat: p.coords.latitude, lon: p.coords.longitude, heading: Number.isFinite(p.coords.heading) ? p.coords.heading : null, acc: p.coords.accuracy }),
      () => rej(new Error('No position: allow location for this app, then try again.')), { enableHighAccuracy: true, timeout, maximumAge: 30000 });
  });
}
// A turn set by hand (a candidate tapped on the Verify screen) or by Claude: the lock makes it at that junction.
function pinTurn(n, c, by, reason = null) {
  S.route.lockPins = { ...(S.route.lockPins || {}), [n]: { lat: c.lat, lon: c.lon, onto: c.road, by, reason } };
  store.set('route', S.route);
  live?.jot('pin', { n, by, choice: c.id, onto: c.road });
  lockRouteNow().catch((e) => console.warn('route lock', e));
}
// The fix a misread flagged line needs, as the map has it: the other direction, or the map's mileage. Or null.
function fixLine(f) {
  const r = S.route?.instructions?.find((x) => x.n === f.n);
  if (!r) return null;
  const edit = (patch) => { live?.jot('fix-line', { n: f.n, ...patch }); setRoute(S.route.instructions.map((x) => (x.n === f.n ? { ...x, ...patch, verified: false } : x))); S.view?.update?.({ instructions: S.route.instructions, flags: checksFor(S.route.instructions) }); };
  if (f.relaxed === 'direction' && f.dir) return { label: `Make #${f.n} a ${/R/.test(f.dir) ? 'right' : 'left'} turn (as the map has it)`, apply: () => edit({ dir: f.dir }) };
  if (f.relaxed === 'mileage' && Number.isFinite(f.err_m) && Number.isFinite(r.om)) {
    const om = Math.round((r.om + f.err_m / 1609.344) * 100) / 100;
    return { label: `Set #${f.n}'s mileage to ${om.toFixed(2)} (as the map has it)`, apply: () => edit({ om }) };
  }
  return null;
}
function clearPins() { S.route.lockPins = {}; S.route.claudeCheck = null; store.set('route', S.route); lockRouteNow().catch((e) => console.warn('route lock', e)); }
// Claude checks each flagged turn with the map tools (core/routecheck.js) and its picks are pinned. Sends the
// instructions to the cloud: only with the rallymaster's written OK, as for cloud reading.
async function askClaude(onStatus = () => {}) {
  const lk = S.route?.lock, flagged = lk?.flagged || [];
  if (!flagged.length || !S.settings.apiKey) return;
  const { graph } = await mapGraph();
  const { mapTools, checkTurn } = await import('./core/routecheck.js');
  const { default: Anthropic } = await import('../vendor/anthropic-sdk.mjs');
  const client = new Anthropic({ apiKey: S.settings.apiKey, dangerouslyAllowBrowser: true, maxRetries: 4 });
  const rows = buildSchedule(S.route.instructions, { startTod: 0 }).rows, turns = lk.rows.filter((r) => r.turn), results = [];
  for (const f of flagged) {
    onStatus(`Asking Claude about #${f.n}…`);
    const prev = turns.filter((t) => t.n < f.n).at(-1) ?? lk.rows[0];
    try {
      const r = await checkTurn(client, { flag: f, rows, digest: S.route.digest, tools: mapTools(graph, f.choices || [], prev), model: S.settings.modelA || 'claude-opus-5-5' });
      const c = (f.choices || []).find((x) => x.id === r.choice);
      results.push(`#${f.n}: ${c ? `onto ${c.road ?? 'a road with no name'}` : 'not sure'}. ${r.reason}`);
      if (c) S.route.lockPins = { ...(S.route.lockPins || {}), [f.n]: { lat: c.lat, lon: c.lon, onto: c.road, by: 'claude', reason: r.reason } };
      live?.jot('claude-check', { n: f.n, choice: r.choice, reason: r.reason });
    } catch (e) { results.push(`#${f.n}: couldn't ask (${e.message || e})`); }
  }
  S.route.claudeCheck = results;
  store.set('route', S.route);
  await lockRouteNow();
}
// GET ME BACK ON COURSE: the shortest roads from the car back to where it left the locked route (core/recover.js);
// the live loop turns it into the speed that gets there on time. Planned again every 15 s while off the route.
async function planBack() {
  const off = live?.offRoute, fix = live?.lastFix, lk = S.route?.lock;
  if (!off || !fix || !lk?.path) return;
  let { map, graph } = await mapGraph();
  // Off the route's map (it covers the route's corridor): with signal, the tiles around the car first.
  const offMap = !graph || !map.inside(fix.lat, fix.lon) || (map.doc?.tiles && !(await import('./core/tiledoc.js')).tilesNear(fix.lat, fix.lon, 300).every((k) => map.doc.tiles.includes(k)));
  if (offMap && lk.map === 'tiles' && navigator.onLine !== false) {
    try { const { growRouteMap } = await import('./app/mapfetch.js'); if (await growRouteMap({ lat: fix.lat, lon: fix.lon, routeId: S.route.savedAt })) { resetMap(); ({ map, graph } = await mapGraph()); live.jot('map-grow', { lat: +fix.lat.toFixed(3), lon: +fix.lon.toFixed(3) }); } } catch (e) { console.warn('grow map', e); }
  }
  if (!graph || !map.inside(fix.lat, fix.lon)) { live.recovery = { error: 'map', at: Date.now() }; return; }
  const { routeBack } = await import('./core/recover.js');
  const { ll, cum } = lk.path;
  let k = 0;
  while (k + 2 < cum.length && cum[k + 1] < off.s) k++;
  const f = Math.max(0, Math.min(1, (off.s - cum[k]) / (cum[k + 1] - cum[k] || 1)));
  const [tx, ty] = map.toLocal(ll[k][0] + (ll[k + 1][0] - ll[k][0]) * f, ll[k][1] + (ll[k + 1][1] - ll[k][1]) * f), [fx, fy] = map.toLocal(fix.lat, fix.lon);
  const r = routeBack(graph, { x: fx, y: fy }, { x: tx, y: ty });
  if (live.offRoute !== off) return;   // back on (or off again) meanwhile
  live.recovery = r ? { len_m: r.len, ll: r.pts.map(([x, y]) => map.toLatLon(x, y)), rejoinD: off.D, rejoinN: off.n, sAt: live.engine.s, at: Date.now() } : { error: 'none', at: Date.now() };
  live.jot('back', { len_m: r ? Math.round(r.len) : null, to: off.n });
}
const verifiedCount = () => (S.route?.instructions || []).filter((r) => r.verified).length;

// ---------- live loop ----------
function ensureLive() {
  if (live) return live;
  live = new LiveLoop({ settings: S.settings, clock, voice });
  live.setRoute(S.route?.instructions || []);
  const snap = store.get('live', null);
  const restored = !!(snap && snap.routeSavedAt === S.route?.savedAt && Date.now() - snap.wallMs < 6 * 3600e3);
  if (restored) {
    live.restore(snap);
    // The journal, events and checkpoint scores survive a reload of the same rally.
    const j = store.get('journal', null);
    if (j && j.routeSavedAt === S.route?.savedAt) { live.journal = [...(j.journal || []), ...live.journal]; live.log = [...(j.log || []), ...live.log]; live.cpErrors = j.cpErrors || []; }
  }
  voice.onSay = (text) => live?.jot('say', { text });
  live.setLock(S.route?.lock ?? null);
  live.onStartPoint = (pt) => startCheck(pt);
  appVersion().then((v) => live.jot('open', { v, restored, gap_s: restored ? Math.round((Date.now() - snap.wallMs) / 1000) : null, screen: location.hash || '#home' }));
  return live;
}
// The version running (the service worker's cache is named after it), for the journal.
async function appVersion() { try { return (await caches.keys()).filter((k) => k.startsWith('rally-')).map((k) => k.slice(6)).join(',') || 'dev'; } catch { return 'unknown'; } }
function saveJournal() {
  if (!live) return;
  try { store.set('journal', { routeSavedAt: S.route?.savedAt, journal: live.journal, log: live.log, cpErrors: live.cpErrors || [] }); } catch (e) { console.warn('journal', e); }
}
setInterval(saveJournal, 15000);
document.addEventListener('visibilitychange', () => { live?.jot('vis', { state: document.visibilityState }); if (document.visibilityState === 'hidden') saveJournal(); });
window.addEventListener('pagehide', saveJournal);
function startSensors() {
  ensureLive();
  if (!gps && TabletGps.supported()) {
    gps = new TabletGps({ onSample: (sm) => live.ingest(sm), onStatus: (s) => { if ((s === 'lost') !== (S.status.gps === 'lost')) live?.jot('sensor', { gps: s }); S.status.gps = s; } });
    gps.start();
  }
  if (!racebox && RaceBox.supported()) {
    racebox = new RaceBox({ onSample: (sm) => live.ingest(sm), onStatus: (s, m) => { const v = `${s} ${m || ''}`; if (v !== S.status.racebox) live?.jot('sensor', { racebox: v.trim() }); S.status.racebox = v; } });
    racebox.restore().catch(() => {});
  }
}
async function connectRaceBox() {
  startSensors();
  if (!racebox) { alert('This browser has no Bluetooth (use Chrome on Android).'); return; }
  try { await racebox.pick(); } catch (e) { S.status.racebox = `lost ${e.message}`; }
}
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch { /* not allowed */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (location.hash === '#drive' || live?.started)) keepAwake(); });
listenButtons((b) => { S.status.lastKey = b; if (live && (location.hash === '#drive' || live.started)) live.action(b === 'mark' ? 'mark' : 'ack'); }, (k) => { S.status.lastKey = k; });

// ---------- screens ----------
function teardown() {
  clearInterval(S.timer); S.timer = null; S.driving = false;
  if (S.view?.destroy) S.view.destroy();
  S.view = null;
  clear(app);
}

function topbar(title, extra = []) {
  return h('div', { class: 'topbar' }, h('button', { onclick: () => { location.hash = '#home'; } }, '‹ Home'), h('b', {}, title), h('span', { class: 'sp' }), ...extra);
}

function showHome() {
  const n = S.route?.instructions?.length || 0;
  const v = verifiedCount();
  const c = clock.synced ? `synced (${(clock.masterMinusRef / 1000).toFixed(2)} s vs ${clock.ref})` : 'not synced';
  const legs = n ? computeLegs(S.route.instructions).length : 0;
  app.append(h('div', { class: 'home' },
    h('h1', {}, 'Rally computer'),
    h('div', { class: 'muted' }, `Car ${S.settings.carNumber} · start ${fmtTod(clockStart())} · ${S.settings.reading !== 'tablet' && S.settings.apiKey ? 'Claude reads, the tablet checks' : 'reading on the tablet'} · timing in ${S.settings.timingUnit === 'cent' ? 'cents' : 'seconds'}`),
    step('1 · Read the instructions', n ? `${n} instructions in ${legs} legs` : 'Photograph or type them', 'Read', '#scan'),
    step('2 · Driver verifies', n ? `${v} of ${n} verified` : '—', 'Verify', '#verify', !n),
    step('3 · Clock', `Tap exactly as the master clock rolls over a minute · ${c}`, 'Sync now', null, false, () => { clock.syncToMinute(); store.set('clock', clock.save()); route(); }),
    step('4 · Drive', live?.started ? 'Rally in progress' : 'Connect the RaceBox, then go', 'Drive', '#drive', !n, null, true),
    h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
      h('button', { onclick: () => { location.hash = '#help'; } }, 'How it works'),
      h('button', { onclick: () => { location.hash = '#diag'; } }, 'Device check'),
      h('button', { onclick: () => { location.hash = '#settings'; } }, 'Settings'),
      h('button', { onclick: () => { location.hash = '#log'; } }, 'Log'),
      h('button', { onclick: () => { location.hash = '#paper'; } }, 'Time table'),
      h('button', { onclick: () => { if (confirm('Clear the live rally state (distance, marks, checkpoint times)? The route stays.')) { store.del('live'); location.reload(); } } }, 'Reset rally state')),
  ));
}
function step(title, sub, label, hash, disabled = false, fn = null, primary = false) {
  return h('div', { class: 'step' }, h('div', {}, h('b', {}, title), h('div', { class: 'muted' }, sub)),
    h('button', { class: primary ? 'primary' : '', disabled, onclick: () => { if (fn) fn(); else location.hash = hash; } }, label));
}
function clockStart() { const [hh, mm, ss] = S.settings.baseStart.split(':').map(Number); return hh * 3600 + mm * 60 + (ss || 0) + 60 * (S.settings.carIntervalMin || 1) * S.settings.carNumber; }

function showScan() {
  app.append(topbar('Read instructions'));
  const box = h('div', {}); app.append(box);
  keepAwake();   // a sleeping screen pauses the reading
  S.importNotes = [];
  const readState = new Map();   // page id → 'reading' | 'done' | 'failed', for the check screen's progress line
  const reader = createReader({ settings: () => S.settings, ctx: () => S.scanCtx || {},
    onPage: (e) => {
      S.view?.page?.(e);
      if (!e) return;
      readState.set(e.id, e.state);
      if (S.check?.stages[0]?.state === 'run') { const done = [...readState.values()].filter((x) => x === 'done').length; checkStage('read', 'run', `${done} of ${S.check.pageCount} pages read${e.message ? ` · ${e.message}` : ''}`); }
    },
    onNote: (t) => { S.importNotes.push(t); if (S.check) { S.check.notes.push(t); S.view?.update?.(); } else S.view?.note?.(t); } });
  if (loadStep() === 'route') reader.closeRules();   // the crew had moved on to the route pages before a reload
  const status = () => (reader.mode() === 'cloud'
    ? { tone: 'info', text: 'Claude reads the rules pages as they come in, then the route pages once the rules are read, and the tablet reads every number again to check it. After Done, the app gets the map for the route and checks every line.' }
    : { tone: 'info', text: `The tablet reads each page as it comes in${reader.why() ? ` (${reader.why()})` : ''}; the first time, it fetches its reader (about 7 MB). After the last page, the app gets the map for the route and checks every line.` });
  S.view = mountScan(box, {
    status, restore: loadPages, takeShared,
    step: loadStep, onStep: (st) => { saveStep(st); if (st === 'route') reader.closeRules(); else reader.reset(); },
    // With the 'rallymaster-ok' policy, Claude reads at an event only with that tick; a home test always may.
    ticks: POLICY.CLOUD_POLICY === 'rallymaster-ok' ? [['rallymasterOk', 'The rallymaster allows cloud reading'], ['homeTest', 'Home test (practice, an old packet)']] : [],
    tickState: () => S.scanCtx || {},
    onTick: (k, v) => { S.scanCtx = { ...(S.scanCtx || {}), [k]: v }; S.view?.refresh?.(); },
    onPagesChanged: (pages) => { S.pages = pages; savePages(pages); reader.sync(pages); },
    onPasteText: (text) => {
      const list = parseText(text);
      const digest = list.standing.length ? { ...buildDigest([]), special_instructions: list.standing } : null;
      setRoute(list, { source: 'typed', pageRowCounts: null, extraFlags: [], digest, pageKinds: null });
      location.hash = '#verify';
    },
    onFinish: (pages) => runImport(pages, reader).catch((e) => { console.warn('import', e); checkStage('read', 'fail', `The check stopped: ${e.message}`); }),
  });
}

// ---------- the import's check ("show up and go") ----------
// After Done: the reading (Claude, and the tablet's second reading of the numbers), where the rally starts, the
// route's own map and lock, and every line's check (core/selfcheck.js); then only the lines in dispute for the
// crew, the car number, the briefing, Ready. Each stage's time goes to the journal and to S.route.importLog, so a
// run on the tablet measures itself.
const msText = (ms) => { const t = Math.round(ms / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
function checkStage(key, state, text = '') { const st = S.check?.stages.find((x) => x.key === key); if (st) { st.state = state; st.text = text; } S.view?.update?.(); }
function logImport(stage, extra = {}) {
  const L = (S.route.importLog ||= {});
  L[stage] = Date.now();
  live?.jot('import', { stage, after_s: L.done ? Math.round((Date.now() - L.done) / 1000) : null, ...extra });
  store.set('route', S.route);
}

async function runImport(pages, reader) {
  ensureLive();
  const tDone = Date.now(), ok = pages.filter((p) => !p.bad);
  // The photos stay viewable after the scan screen closes (it lets its own links go).
  S.pages = pages.map((p) => ({ ...p, url: URL.createObjectURL(p.file) }));
  S.check = { stages: [{ key: 'read', title: 'Reading the pages', state: 'run', text: '' }, { key: 'map', title: 'The route on the map', state: 'wait', text: '' }, { key: 'check', title: 'Checking every line', state: 'wait', text: '' }],
    notes: [...(S.importNotes || [])], disputes: [], summary: null, done: false, pageCount: ok.length };
  live.jot('import', { stage: 'done', pages: ok.length, mode: reader.mode() });
  location.hash = '#check';
  const res = await reader.finish(pages);
  if (!res.instructions.length) { checkStage('read', 'fail', 'No route instructions could be read. Go back to Read, check the pages and try again.'); return; }
  // For the test kit (core/kitreport.js): when the pages came in, the lines as first read, and who read each page.
  const at = ok.map((p) => p.addedAt).filter((t) => t > 0);
  setRoute(res.instructions, { source: res.source, pageRowCounts: res.pageRowCounts, extraFlags: res.pageFlags, usage: res.usage, digest: res.digest, pageKinds: res.pageKinds,
    aidsBan: res.aidsBan ?? null, importLog: { done: tDone, firstPage: at.length ? Math.min(...at) : null, lastPage: at.length ? Math.max(...at) : null }, settled: {}, start: null, carConfirmed: false, lockPins: null,
    tabletReason: res.tabletReason ?? null, importStatus: null, importReasons: null, importShown: [], importFinal: null,
    importPages: (res.pagesRead || []).map((p) => ({ ...p, kind: res.pageKinds?.[p.page] ?? null, rows: res.pageRowCounts?.[p.page] ?? null })) }, { lock: false });
  S.route.importRead = lineValues(S.route.instructions); store.set('route', S.route);
  if (res.source !== 'cloud' && res.tabletReason) S.check.notes.push(`Read on the tablet: ${res.tabletReason}.`);
  if (res.failedPages?.length) S.check.notes.push(`Page${res.failedPages.length > 1 ? 's' : ''} ${res.failedPages.join(', ')} couldn’t be fully read: go back to Read to retake ${res.failedPages.length > 1 ? 'them' : 'it'}, or check the lines around ${res.failedPages.length > 1 ? 'them' : 'it'} on the Verify screen.`);
  const cost = res.usage ? POLICY.costOf(res.usage, S.settings.modelA) : null;
  logImport('read', { lines: res.instructions.length, source: res.source, pages: ok.length, tokens_in: res.usage?.input_tokens ?? null, tokens_out: res.usage?.output_tokens ?? null, usd: cost == null ? null : +cost.toFixed(3) });
  checkStage('read', 'done', `${res.instructions.length} lines (${res.source === 'cloud' ? 'Claude, every number read again on the tablet' : res.source === 'mixed' ? 'Claude, some pages on the tablet' : 'on the tablet'}) in ${msText(Date.now() - tDone)}${cost != null ? ` · about $${cost.toFixed(2)}` : ''}.`);
  applyDigest(res.digest);
  checkStage('map', 'run', 'Finding where the rally starts…');
  S.route.start = await findRouteStart(res.digest);
  store.set('route', S.route);
  if (!S.route.start) {
    S.check.start = { need: true, text: res.digest?.start_place ? `The GIs say “${res.digest.start_place}”, but it couldn’t be looked up (no signal, or the search is down).` : 'The GIs don’t say where the rally starts.' };
    checkStage('map', 'wait', 'Waiting for the start.');
    return;
  }
  await mapAndCheck();
}

// The GIs' units and times, applied without asking: hundredths, the first car's out time and the car interval.
function applyDigest(d) {
  if (!d) return;
  const patch = {};
  if (d.timing_unit === 'hundredths' && S.settings.timingUnit !== 'cent') { patch.timingUnit = 'cent'; S.check?.notes.push('The GIs score in hundredths of a minute: times are shown in hundredths.'); }
  const m = String(d.first_car_out || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp]\.?[Mm]\.?)?/);
  if (m) {
    let hh = Number(m[1]);
    if (m[4] && /p/i.test(m[4]) && hh < 12) hh += 12;
    if (m[4] && /a/i.test(m[4]) && hh === 12) hh = 0;
    const iv = d.car_interval_min > 0 ? d.car_interval_min : 1, t = hh * 3600 + Number(m[2]) * 60 + Number(m[3] || 0) - iv * 60;   // car 0's time: car 1 leaves first
    patch.baseStart = fmtTod(((t % 86400) + 86400) % 86400); patch.carIntervalMin = iv;
  }
  if (Object.keys(patch).length) { S.settings = { ...S.settings, ...patch }; saveSettings(S.settings); if (live) { live.settings = S.settings; live.rebuild?.(); } }
}

// Where the rally starts: the tablet's position when it's near the GIs' start (or the GIs don't say where), else
// the GIs' start address looked up (a home test), else null (then the crew is asked).
async function findRouteStart(digest) {
  const fix = await hereFix(10000).catch(() => null);
  let place = null;
  if (digest?.start_place) { const { findPlace } = await import('./app/geocode.js'); place = await findPlace(digest.start_place).catch(() => null); }
  const far = (a, b) => Math.hypot((a.lat - b.lat) * 110540, (a.lon - b.lon) * 111320 * Math.cos((a.lat * Math.PI) / 180));
  // The lock searches around both when both are known (the car parked away from the start line, an address that's off).
  if (fix && (!place || far(fix, place) < 5000)) return { lat: fix.lat, lon: fix.lon, heading: fix.heading ?? null, src: 'gps', ...(place ? { also: [{ lat: place.lat, lon: place.lon, src: 'gis' }] } : {}) };
  if (place) return { lat: place.lat, lon: place.lon, src: 'gis', name: place.name };
  return null;
}
async function setStart(kind, text) {
  try {
    if (kind === 'keep') {   // "It starts here": the lock stays, and this start isn't asked about again
      const s0 = S.route.lock?.path?.ll?.[0];
      if (s0) S.route.startKept = { lat: s0[0], lon: s0[1] };
      S.check.start = { need: false }; store.set('route', S.route);
      live?.jot('start', { src: 'kept' });
      S.view?.update?.();
      return;
    }
    if (kind === 'here') { const f = await hereFix(); S.route.start = { lat: f.lat, lon: f.lon, heading: f.heading ?? null, src: 'gps' }; }
    else if (kind === 'tap') S.route.start = { lat: text.lat, lon: text.lon, src: 'tap' };
    else {
      const { findPlace } = await import('./app/geocode.js'), p = await findPlace(text);
      if (!p) { S.check.start = { need: true, text: `Couldn’t find “${text}”. Try the town and state, or type the start as lat, lon.` }; S.view?.update?.(); return; }
      S.route.start = { lat: p.lat, lon: p.lon, src: 'typed', name: p.name };
    }
    S.check.start = { need: false }; store.set('route', S.route);
    live?.jot('start', { src: S.route.start.src });
    await mapAndCheck();
  } catch (e) { S.check.start = { need: true, text: e.message }; S.view?.update?.(); }
}

async function mapAndCheck() {
  checkStage('map', 'run', 'Getting the map for the route…');
  const t0 = Date.now(), lk = await lockRouteNow();
  if (!lk) return;   // the route changed meanwhile: the newer lock reports itself (S.view.lockInfo)
  logImport('map', { ok: !lk.error, map: lk.map ?? null, error: lk.error ?? null, tiles: lk.mapInfo?.tiles ?? null, kb: lk.mapInfo?.kb ?? null, sources: lk.mapInfo?.sources ?? null, s: Math.round((Date.now() - t0) / 1000) });
  mapStage(lk);
  await recheck();
}
// The map stage's line for a lock (the import's first, or a new one after a line was settled).
function mapStage(lk) {
  if (!S.check || !lk) return;
  if (lk.error) {
    checkStage('map', 'fail', `No map: ${mapProblem(lk)}`);
    if (lk.error === 'weak' || lk.error === 'start') S.check.start = { need: true, text: `The route doesn’t fit the roads where the app looked: ${mapProblem(lk)}${lk.error === 'weak' && S.route?.start ? ' Tap where the route starts on the map, or say where it starts.' : ''}`,
      pick: lk.error === 'weak' && S.route?.start ? { lat: S.route.start.lat, lon: S.route.start.lon } : null };
  } else {
    const i = lk.mapInfo || {};
    // The first turns don't fit the roads here: the start may be wrong (core/relock.js). Not asked after a tap (the
    // crew said where), nor again once the crew kept this start.
    const doubt = doubtfulStart(lk), s0 = lk.path?.ll?.[0], kept = S.route?.startKept;
    const keptHere = kept && s0 && Math.hypot((kept.lat - s0[0]) * 110540, (kept.lon - s0[1]) * 111320 * Math.cos((s0[0] * Math.PI) / 180)) < 100;
    if (doubt.length && s0 && S.route?.start?.src !== 'tap' && !keptHere) {
      if (!S.check.start?.doubt) live?.jot('start-doubt', { turns: doubt });
      S.check.start = { need: true, doubt, text: 'The first turns don’t fit the roads here. If the route starts somewhere else, tap there.', pick: { lat: s0[0], lon: s0[1], mark: true } };
    } else if (S.check.start?.doubt) S.check.start = { need: false };
    checkStage('map', 'done', `${lk.rows.filter((r) => r.turn).length} turns placed${lk.flagged?.length ? `, ${lk.flagged.length} to settle` : ''} (${lk.map === 'tiles' ? `${(i.sources || []).join(' + ') || 'map'}, ${i.tiles} map pieces, ${msText(i.ms ?? 0)}` : 'the built-in map'}).`);
  }
}

// Every line's check, less what the crew has settled; the car number; the briefing.
let checking = null;
function recheck() { checking = (checking || Promise.resolve()).then(recheckNow, recheckNow); return checking; }
async function recheckNow() {
  if (!S.check || !S.route?.instructions) return;
  checkStage('check', 'run', '');
  const { selfCheck } = await import('./core/selfcheck.js');
  const lk = S.route.lock;
  let roadClassAt = null;
  if (lk && !lk.error) {
    const { map } = await mapGraph().catch(() => ({}));
    if (map?.roads) {
      const { nearestRoad } = await import('./core/mapview.js');
      roadClassAt = (lat, lon) => { if (!map.inside(lat, lon)) return null; const [x, y] = map.toLocal(lat, lon), sn = nearestRoad(map, x, y, null, 40); return sn ? map.roads[sn.i].c : null; };
    }
  }
  const res = selfCheck({ instructions: S.route.instructions, lock: lk, flags: checksFor(S.route.instructions), roadClassAt });
  const settled = S.route.settled || {}, byN = new Map(S.route.instructions.map((r) => [r.n, r]));
  S.check.disputes = res.disputed.map((d) => ({ ...d, reasons: d.reasons.filter((r) => !settled[`${d.n}:${r.field}`]) })).filter((d) => d.reasons.length)
    .map((d) => ({ ...d, text: byN.get(d.n)?.text, om: byN.get(d.n)?.om, src: byN.get(d.n)?.src }));
  S.check.summary = { ...res.summary, disputed: S.check.disputes.length };
  S.route.checkSummary = S.check.summary; store.set('route', S.route);
  S.check.lock = lk; S.check.done = true;
  const out = clockStart(), iv = S.settings.carIntervalMin || 1;
  S.check.car = { need: !S.route.carConfirmed, number: S.settings.carNumber,
    text: `${S.route.digest?.first_car_out ? `The GIs: first car out at ${S.route.digest.first_car_out}, ${iv} minute${iv > 1 ? 's' : ''} apart. ` : 'The GIs don’t give the first car’s time: check the start time in Settings. '}Car ${S.settings.carNumber} leaves at ${fmtTod(out)}.` };
  S.check.briefing = briefing({ instructions: S.route.instructions, digest: S.route.digest, lock: lk, checks: { summary: S.check.summary }, car: S.route.carConfirmed ? { number: S.settings.carNumber, outTod: out } : null, banned: S.route.aidsBan });
  checkStage('check', 'done', `${res.summary.confirmed} confirmed, ${S.check.disputes.length} to check${res.summary.unchecked ? `, ${res.summary.unchecked} with nothing to check them by` : ''}.`);
  // For the test kit: every line the crew is shown, and each line's result as of the latest check (Ready keeps the
  // last). The review screen counts from the first check with the route on a map (a start that didn't fit, then a
  // tap, is part of the wait); with no map at all, from the first check (set at Ready).
  S.route.importShown = [...new Set([...(S.route.importShown || []), ...S.check.disputes.map((d) => d.n)])];
  S.route.importStatus = Object.fromEntries(res.rows.map((r) => [r.n, r.status]));
  S.route.importReasons = Object.fromEntries(res.disputed.map((d) => [d.n, d.reasons.map((x) => x.text)]));
  if (S.route.importLog && !S.route.importLog.checked) S.route.importLog.checked = Date.now();
  store.set('route', S.route);
  if (!S.route.importLog?.review && lk && !lk.error) logImport('review', { disputed: S.check.disputes.length, confirmed: res.summary.confirmed, unchecked: res.summary.unchecked, lines: res.summary.lines });
}

// After Ready, in the background: the covered bridges along a route whose map came from tiles (app/osmextra.js).
// Nothing waits on it; the journal notes how it went.
function routeExtrasLater() {
  const lk = S.route?.lock, routeId = S.route?.savedAt;
  if (lk?.map !== 'tiles' || !lk.path?.ll?.length || navigator.onLine === false) return;
  import('./app/osmextra.js').then(({ addRouteExtras }) => addRouteExtras({ path: lk.path, routeId }))
    .then((r) => { live?.jot('osm-extra', { bridges: r.bridges.length, server: r.server, s: Math.round(r.ms / 1000) }); if (r.bridges.length && S.route?.savedAt === routeId) addBridges(r.bridges); })
    .catch((e) => live?.jot('osm-extra', { error: String(e?.message || e).slice(0, 120) }));
}

// The crew's answer to a line in dispute: the reading they chose (or the junction), and the line counts as checked.
function settle(n, field, c) {
  S.route.settled = { ...(S.route.settled || {}), [`${n}:${field}`]: { choice: c.label, at: Date.now() } };
  live?.jot('settle', { n, field, choice: c.label });
  if (c.pin) { store.set('route', S.route); pinTurn(n, c.pin, 'crew'); return; }   // the new lock rechecks
  const patch = c.patch || {};
  const list = S.route.instructions.map((r) => (r.n === n ? { ...r, ...patch, verified: true } : r));
  if (Object.keys(patch).length) { setRoute(list); return; }   // the new lock rechecks
  S.route.instructions = list; store.set('route', S.route); recheck();
}

function showCheck() {
  app.append(topbar('Check'));
  const box = h('div', {}); app.append(box);
  if (!S.check) {   // opened by itself (a reload): the last import's checks again
    if (!S.route?.instructions?.length) { box.append(h('p', { class: 'muted' }, 'Read the instructions first (Home → Read).')); return; }
    const lk = S.route.lock;
    S.check = { stages: [{ key: 'read', title: 'Reading the pages', state: 'done', text: `${S.route.instructions.length} lines.` },
      { key: 'map', title: 'The route on the map', state: lk && !lk.error ? 'done' : lk ? 'fail' : 'wait', text: lk?.error ? mapProblem(lk) : '' },
      { key: 'check', title: 'Checking every line', state: 'run', text: '' }], notes: [], disputes: [], done: false };
    if (!S.route.start && (!lk || lk.error)) S.check.start = { need: true, text: 'The map is fetched for the route from its start.' };
    recheck();
  }
  const urls = S.pages.map((p) => ({ page: p.page, url: p.url }));
  const view = mountCheck(box, {
    state: () => S.check, pages: urls,
    routeMap: async (el) => { const { map } = await mapGraph().catch(() => ({ map: null })); const { mountRouteMap } = await import('./ui/routemap.js'); return mountRouteMap(el, { lock: S.route?.lock, instructions: S.route?.instructions || [], map }); },
    actions: {
      choose: settle, start: setStart,
      // The roads fetched around the start the route didn't fit (or the built-in map's), to tap the start on.
      pickMap: async (box, at, onPick) => {
        const [{ loadRouteDoc }, { decodeMap }, { mountRouteMap }, { growRouteMap }] = await Promise.all([import('./app/tiles.js'), import('./core/mapview.js'), import('./ui/routemap.js'), import('./app/mapfetch.js')]);
        // The roads 6 km around where the app looked, so a start a few km off is on the map to tap (with signal).
        const grown = navigator.onLine === false ? null : await growRouteMap({ lat: at.lat, lon: at.lon, routeId: S.route.savedAt, m: 6000 }).catch(() => null);
        const doc = grown ?? await loadRouteDoc(S.route.savedAt);
        let map = doc ? decodeMap(doc) : null;
        if (!map) { const b = await builtinMap().catch(() => null); if (b?.map.inside(at.lat, at.lon)) map = b.map; }
        return mountRouteMap(box, { map, pick: { center: at, onPick, mark: !!at.mark } });
      },
      car: (n) => {
        if (!(n >= 0)) return;
        S.settings = { ...S.settings, carNumber: Math.round(n) }; saveSettings(S.settings);
        if (live) { live.settings = S.settings; live.rebuild?.(); }
        S.route.carConfirmed = true; store.set('route', S.route); live?.jot('car', { n: Math.round(n) }); recheck();
      },
      brief: () => { voice.speak(S.check.briefing, { alert: false }); live?.jot('briefing', {}); },
      ready: () => { S.route.importFinal = lineValues(S.route.instructions); if (S.route.importLog && !S.route.importLog.review) S.route.importLog.review = S.route.importLog.checked ?? null; logImport('ready', { disputed: S.check.summary?.disputed ?? null, settled: Object.keys(S.route.settled || {}).length, total_s: S.route.importLog?.done ? Math.round((Date.now() - S.route.importLog.done) / 1000) : null }); S.check = null; routeExtrasLater(); location.hash = '#drive'; },
      edit: () => { location.hash = '#verify'; },
    },
  });
  S.view = { update: () => view.update(), destroy: () => view.destroy(), lockInfo: (lk) => { if (S.check) { mapStage(lk); recheck(); } }, mapStatus: (t) => { if (t) checkStage('map', 'run', t); } };
}

function showVerify() {
  app.append(topbar('Driver verifies'));
  const lockBox = h('div', { class: 'panel lockinfo' }); app.append(lockBox);
  const renderLock = (lk) => {
    clear(lockBox);
    if (!lk) { lockBox.append(h('b', {}, 'Route on the map: '), 'working it out…'); return; }
    if (lk.error) {
      lockBox.append(h('b', {}, 'Route on the map: '), mapProblem(lk), ' At the start, tap ',
        h('button', { onclick: () => { live?.jot('ui', { what: 'button', label: 'Lock here' }); hereFix().then((f) => lockRouteNow(f)).catch((e) => alert(e.message)); } }, 'Lock route here'), ' (uses this tablet’s GPS position).');
      return;
    }
    const flagged = lk.flagged || [], pins = S.route?.lockPins || {};
    lockBox.append(h('b', {}, 'Route on the map: '), `every step placed (${lk.rows.length}), turns ${lk.rows.filter((r) => r.turn).length}. `,
      flagged.length ? h('span', { class: 'flag watch' }, `${flagged.length} to settle:`) : h('span', {}, 'Every turn fits its mileage, direction and road name.'));
    // Each flagged turn's choices: tap the right one (by the paper and the map above), or let Claude look.
    const off = (m) => `${Math.round(Math.abs(m) * 3.281)} ft ${m >= 0 ? 'past' : 'before'} its mileage`;
    for (const f of flagged) {
      lockBox.append(h('div', { class: 'lock-flag' }, h('b', {}, `#${f.n}`), ` ${f.why}. Which junction? `,
        ...(f.choices || []).map((c) => h('button', { class: c.chosen ? 'btn-info' : '', onclick: () => pinTurn(f.n, c, 'crew') },
          `${c.id}: ${c.angle > 20 ? 'right' : c.angle < -20 ? 'left' : 'ahead'} onto ${c.road ?? 'no-name road'}, ${off(c.err_m)}${c.chosen ? ' (now)' : ''}`)),
        // A misread line (the map only fits the other way, or another mileage): fix the line itself, once the paper agrees.
        ...(fixLine(f) ? [h('button', { class: 'btn-info', onclick: () => fixLine(f).apply() }, fixLine(f).label)] : [])));
    }
    if (flagged.length) {
      const canAsk = POLICY.cloudAllowed(S.settings, S.scanCtx || {});
      const note = h('span', { class: 'muted' }, '');
      lockBox.append(canAsk ? h('div', { class: 'row' }, h('button', { class: 'btn-info', onclick: () => { live?.jot('ui', { what: 'button', label: 'Ask Claude' }); askClaude((t) => { note.textContent = t; }).catch((e) => { note.textContent = `Couldn't ask Claude: ${e.message || e}`; }); } },
        `Ask Claude to check ${flagged.length === 1 ? 'it' : `these ${flagged.length}`}`), note)
        : h('p', { class: 'muted' }, 'Claude can check these with the map: Settings → Cloud reading and your API key, only with the rallymaster’s written OK.'));
    }
    const pinned = Object.entries(pins);
    if (pinned.length) lockBox.append(h('div', { class: 'muted' }, `Set by hand or by Claude: ${pinned.map(([n, p]) => `#${n}${p.by === 'claude' ? ' (Claude)' : ''}`).join(', ')}. `, h('button', { onclick: clearPins }, 'Clear them')));
    if (S.route?.claudeCheck?.length) lockBox.append(h('div', { class: 'muted' }, ...S.route.claudeCheck.map((t) => h('div', {}, `Claude: ${t}`))));
  };
  // The whole route on the map as locked: every turn numbered, the ones to check in amber. Tap one to go to its line.
  const mapBox = h('div', { class: 'rm-wrap', hidden: true }); app.append(mapBox);
  let routeMap = null;
  const showRouteMap = async (lk) => {
    mapBox.hidden = !lk || !!lk.error;
    if (mapBox.hidden) return;
    const { map } = await mapGraph().catch(() => ({ map: null }));
    const { mountRouteMap } = await import('./ui/routemap.js');
    const onStep = (n) => document.querySelector(`.card[data-n="${n}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    if (!routeMap) routeMap = mountRouteMap(mapBox, { lock: lk, instructions: S.route?.instructions || [], map, onStep });
    else routeMap.update(lk);
  };
  const lockInfo = (lk) => { renderLock(lk); showRouteMap(lk).catch((e) => console.warn('route map', e)); };
  lockInfo(S.route?.lock ?? null);
  const box = h('div', {}); app.append(box);
  const ins = S.route?.instructions || [];
  S.view = mountVerify(box, {
    instructions: ins, flags: checksFor(ins), pages: S.pages.map((p) => ({ page: p.page, url: p.url, w: p.w, h: p.h })), legs: computeLegs(ins), digest: S.route?.digest ?? null,
    onEdit: (n, patch) => {
      const list = S.route.instructions.map((r) => (r.n !== n ? r : patch.text !== undefined ? reparse(r, patch.text) : { ...r, ...patch, verified: false }));
      setRoute(list);
      S.view.update({ instructions: S.route.instructions, flags: checksFor(S.route.instructions) });
    },
    onVerify: (n, ok) => {
      const list = S.route.instructions.map((r) => (r.n === n ? { ...r, verified: ok } : r));
      setRoute(list);
      S.view.update({ instructions: S.route.instructions, flags: checksFor(S.route.instructions) });
      store.set('verify_stats', S.view.stats?.());
    },
    onDone: () => { location.hash = '#home'; },
  });
  S.view.lockInfo = lockInfo;
  if ((!S.route?.lock || S.route.lock.v !== LOCK_V) && S.route?.instructions?.length) scheduleLock();   // none yet, or an older kind
}

function showSettings() {
  app.append(topbar('Settings'));
  const box = h('div', {}); app.append(box);
  S.view = mountSettings(box, {
    settings: S.settings, status: S.status,
    onChange: (patch) => {
      live?.jot('set', Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, k === 'apiKey' ? '(changed, not recorded)' : v])));
      S.settings = { ...S.settings, ...patch }; saveSettings(S.settings);
      voice.enabled = S.settings.voice; voice.rate = S.settings.voiceRate;
      if ('voiceName' in patch) voice.setName(S.settings.voiceName);
      if ('theme' in patch) applyTheme();
      if (live) { live.settings = S.settings; live.rebuild(); }
    },
    actions: {
      connectRaceBox, connectObd: () => alert('OBD is not wired in this version (RaceBox + tablet GPS are).'),
      testVoice: () => voice.speak('In 500 yards, turn right at the T onto Smith Road. Drive 44. 3 seconds late.'),
      testMark: () => alert(`Press the Bluetooth button now; last key seen: ${S.status.lastKey || 'none'}`),
    },
  });
  S.timer = setInterval(() => S.view?.update?.({ settings: S.settings, status: { ...S.status } }), 1000);
}

function showDrive() {
  ensureLive(); startSensors(); keepAwake();
  const driverOnly = new URLSearchParams(location.search).get('driver') === '1';
  const simple = (S.settings.navMode ?? 'simple') === 'simple';
  const startBtn = h('button', { onclick: () => { if (!live.started) live.userAction('start'); startBtn.remove(); } }, 'START (at the start line)');
  S.mapOn ??= store.get('mapOn', true);
  const top = (label, fn) => () => { live.jot('ui', { what: 'button', label }); fn(); };   // top-bar taps go in the journal
  const mapBtn = h('button', { onclick: top('Map', () => setMap(!S.mapOn)) }, 'Map');
  const extras = [...(HEAR_RICHTA && S.settings.listenRichta && S.settings.richtaSound ? [h('span', { class: 'badge good' }, '🎤 Hearing Richta')] : []),
    ...(driverOnly ? [] : [h('button', { onclick: top('Hints', () => infoSheet('Hints', HINTS)) }, 'Hints'), h('button', { onclick: top('Glossary', () => infoSheet('Glossary: rally words', GLOSSARY)) }, 'Glossary'), mapBtn]),
    h('button', { onclick: top('Connect RaceBox', connectRaceBox) }, 'Connect RaceBox'), h('button', { onclick: top('Full screen', () => document.documentElement.requestFullscreen?.()) }, 'Full screen')];
  if (!live.started && !simple) extras.unshift(startBtn);   // simple mode has its own big START
  app.append(topbar('Drive', extras));
  const grid = h('div', { class: `drive${driverOnly ? ' driver-only' : ''}` });
  const dEl = h('div', { class: 'dvpane' }), nEl = h('div', { class: 'navpane' });
  // The step bar, always across the top: the step being driven to, the odometer, the CAST (or no timing), and what
  // to do there with how far it is.
  const sb = { n: h('b', { class: 'sb-n' }, '#--'), om: h('span', { class: 'sb-om' }, 'OM --'), cast: h('span', { class: 'sb-cast' }, ''),
    ico: h('span', { class: 'sb-ico' }, ''), what: h('span', { class: 'sb-what' }, ''), dist: h('b', { class: 'sb-dist' }, '') };
  const stepBar = h('div', { class: 'stepbar' }, sb.n, sb.om, sb.cast, h('span', { class: 'sb-do' }, sb.ico, ' ', sb.what), sb.dist);
  function updateStepBar(st) {
    const nx = st.next, ins = nx?.ins;
    sb.n.textContent = nx ? `#${nx.n}` : '#--';
    sb.om.textContent = `OM ${st.started && st.d_om != null ? st.d_om.toFixed(2) : '--'}`;
    const timed = st.zone !== 'transit' && st.cast_mph > 0;
    sb.cast.textContent = st.zone === 'transit' ? 'NO TIMING' : timed ? `CAST ${Math.round(st.cast_mph)}` : 'NO CAST';
    sb.cast.className = `sb-cast ${timed ? 'sb-on' : 'sb-off'}`;
    stepBar.dataset.zone = ins?.zk?.zone ?? 'untimed';
    sb.ico.textContent = ins ? actionIcon(ins) : '';
    sb.what.textContent = ins ? actionSummary(ins) : nx?.text ?? 'No more instructions';
    sb.dist.textContent = nx?.to_mi != null ? `${fmtOm(Math.max(0, nx.to_mi))} mi` : '';
    // Off the route: the step to get back to and the way there instead of the next step, in the warning colour
    // (the way back's colour on the map).
    stepBar.classList.toggle('sb-offroute', !!st.off_route);
    if (st.off_route) {
      sb.n.textContent = st.off_route.n != null ? `#${st.off_route.n}` : '#--';
      sb.ico.textContent = '⚠';
      sb.what.textContent = `OFF THE ROUTE · back to ${st.off_route.n != null ? `#${st.off_route.n}` : 'where you left it'}${st.back?.mph ? ` · drive ${Math.round(st.back.mph)} mph` : st.back?.late ? ' · late: drive the CAST, safely' : ''}`;
      sb.dist.textContent = st.back ? distWords(st.back.left_m / 1609.344) : '';
    }
  }
  grid.append(stepBar, dEl, nEl); app.append(grid);
  // Resizable layout: CSS variables on .drive (defaults = the old fixed layout), saved as store 'layout'.
  const clampN = (v, a, b) => Math.min(b, Math.max(a, v));
  const lay0 = store.get('layout', {}) || {};
  const laySt = { leftPct: 40, mapPct: null, listPct: null, listScale: 1, ...lay0 };
  function applyLayout() {
    const set = (k, v) => (v == null ? grid.style.removeProperty(k) : grid.style.setProperty(k, v));
    set('--left-col', `${clampN(+laySt.leftPct || 40, 25, 60)}%`);
    set('--map-h', laySt.mapPct == null ? null : `${clampN(+laySt.mapPct, 15, 75)}%`);
    set('--map-grow', laySt.mapPct == null ? null : '0');
    set('--list-col', laySt.listPct == null ? null : `${clampN(+laySt.listPct, 30, 70)}fr`);
    set('--btn-col', laySt.listPct == null ? null : `${100 - clampN(+laySt.listPct, 30, 70)}fr`);
    set('--list-scale', laySt.listScale == null ? null : String(clampN(+laySt.listScale || 1, 0.8, 1.6)));
  }
  const layout = { get: () => laySt, patch: (p) => { Object.assign(laySt, p); applyLayout(); store.set('layout', { leftPct: laySt.leftPct, mapPct: laySt.mapPct, listPct: laySt.listPct, listScale: laySt.listScale }); } };
  applyLayout();
  const driver = mountDriver(dEl, { unit: S.settings.timingUnit });
  const digest = S.route?.digest ?? null;
  const setSetting = (k, v) => { live.jot('set', { [k]: v }); S.settings[k] = v; saveSettings(S.settings); };
  const THEMES = [['dark', 'Dark'], ['day', 'Daylight'], ['contrast', 'High contrast'], ['bridge', 'Covered bridge']];
  const moreItems = [
    { label: 'Change colours', note: `Now: ${THEMES.find((t) => t[0] === (S.settings.theme ?? 'dark'))?.[1] ?? 'Dark'}. Next: Daylight for bright sun, High contrast, Covered bridge.`,
      run: () => { const i = THEMES.findIndex((t) => t[0] === (S.settings.theme ?? 'dark')); setSetting('theme', THEMES[(i + 1) % THEMES.length][0]); applyTheme(); } },
    { label: simple ? 'Show all controls' : 'Simple controls', note: simple ? 'Every button at once, for an experienced navigator.' : 'Back to the six big buttons.',
      run: () => { setSetting('navMode', simple ? 'full' : 'simple'); route(); } },
    ...(HEAR_RICHTA ? [{ label: 'Hear Richta: learn its beep', note: 'At check-in: the tablet learns Richta’s beep from its Sound Check (15 seconds).', run: learnRichtaSheet }] : []),
    ...(HEAR_RICHTA && S.settings.richtaSound ? [{ label: S.settings.listenRichta ? 'Hear Richta: turn off' : 'Hear Richta: turn on',
      note: S.settings.listenRichta ? 'Stop listening. Turn it off if the car speakers start acting like a phone call.' : 'The tablet listens and taps RICHTA BEEPED for you; you can still tap it.',
      run: () => { setSetting('listenRichta', !S.settings.listenRichta); syncListener(); route(); } }] : []),
  ];
  const nav = mountNavigator(nEl, { instructions: live.schedule.rows, table: live.schedule.table(), unit: S.settings.timingUnit, digest,
    mode: simple ? 'simple' : 'full', startTod: clockStart(), moreItems, layout,
    onUi: (what, d) => live.jot('ui', { what, ...d }),
    onAction: (name, p) => {
      if (name === 'back') { live.jot('act', { a: 'back', via: 'ui', s: live.brief(), r: [] }); planBack(); return; }
      const n0 = live.log.length;
      live.userAction(name, p);
      nav.setRoute(live.schedule.rows, live.schedule.table(), digest);
      const fresh = live.log.slice(n0);
      if (fresh.length) nav.toast(`✓ ${fresh[fresh.length - 1].text}`);
    } });
  // The map, under the driver's numbers (Map / Hide map in the top bar); the list and controls stay.
  const mEl = h('div', { class: 'mp-pane', hidden: true });
  const mapGrip = nav.grip('rz-h rz-map', 'Drag to resize the map', (x, y) => {
    const r = dEl.getBoundingClientRect(); if (r.height > 0) layout.patch({ mapPct: Math.round(clampN(((r.bottom - y) / r.height) * 100, 15, 75)) });
  });
  dEl.append(mapGrip, mEl);
  if (!driverOnly) grid.append(nav.grip('rz-v rz-left', 'Drag to resize the columns', (x) => {
    const r = grid.getBoundingClientRect(); if (r.width > 0) layout.patch({ leftPct: Math.round(clampN(((x - r.left) / r.width) * 100, 25, 60)) });
  }));
  let map = null;
  function setMap(on) {
    S.mapOn = on; store.set('mapOn', on);
    if (on && !map) map = mountMap(mEl);
    mEl.hidden = !on;
    grid.classList.toggle('with-map', on);
    mapBtn.textContent = on ? 'Hide map' : 'Map';
    if (on && live.state) map.update(live.state, live);
  }
  if (S.mapOn && !driverOnly) setMap(true);
  S.navApi = nav;
  syncListener();
  S.view = { destroy: () => { S.navApi = null; driver.destroy(); nav.destroy(); map?.destroy(); } };
  let k = 0;
  S.driving = true;
  S.timer = setInterval(() => {
    const st = live.tick();
    driver.update(st); nav.update(st); updateStepBar(st);
    if (st.off_route && (!live.recovery || Date.now() - live.recovery.at > 15000)) { live.recovery = { ...(live.recovery || {}), at: Date.now() }; planBack(); }
    if (map && S.mapOn) map.update(st, live);
    if (++k % 10 === 0) {
      saveLive();
      nav.setLog(live.log.slice(-200).reverse());
    }
  }, 100);
}
function saveLive() { store.set('live', { ...live.snapshot(), routeSavedAt: S.route?.savedAt }); }
// Away from the Drive screen (Home, Verify, Log) a started rally keeps running: voice cues, route
// progress and the crash-safe save don't depend on which screen is open.
let bgK = 0;
setInterval(() => {
  if (!live?.started || S.driving) return;
  live.tick();
  if (++bgK % 10 === 0) saveLive();
}, 100);

// The rally as one text file: settings, every logged event, checkpoint scores and a 1 s GPS track. For
// the crew's own review, or as evidence if a control's score is questioned.
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
function logText() {
  const st = S.settings, e = live?.engine;
  return [
    `Rally Computer log, saved ${new Date().toString()}`,
    `Car ${st.carNumber} · car 0 starts ${st.baseStart} · timing in ${st.timingUnit === 'cent' ? 'hundredths' : 'seconds'} · TA up to ${mmss(st.taMax_s ?? 1170)} · Richta controls: ${st.legStyle === 'control' ? 'each starts a new leg' : 'timing carries on from the restart'}`,
    `Route: ${S.route?.instructions?.length ?? 0} instructions (${S.route?.source ?? 'unknown source'}), last changed ${S.route?.savedAt ? new Date(S.route.savedAt).toLocaleString() : '—'}`,
    `Odometer factor: ${e?.calibrated ? e.K.toFixed(5) : 'not calibrated'} · clock ${clock.synced ? `synced to the master clock (${clock.ref})` : 'not synced to the master clock'}`,
    '', '--- Journal: what the crew tapped, what the app said and showed, and its state every 10 s (rally time)',
    'TAP = a crew action, with the state just before it and → what the app made of it; · = state; UI = sheets, lines tapped, coach lines; SAY = voice; APP = event',
    ...journalLines(),
    '', '--- Timing records now', `zone edges set by Richta: ${(live?.ev.zoneBeeps || []).map((n) => `#${n}`).join(' ') || '—'}`,
    `restarts: ${(live?.ev.restarts || []).map((x) => `${x.n != null ? `#${x.n}` : 'manual'} ${Number(x.D).toFixed(3)} mi ${typeof x.tod === 'number' ? fmtTod(x.tod) : x.tod}${x.auto ? ' (as passed)' : ''}`).join('; ') || '—'}`,
    `CAST corrections: ${Object.entries(live?.ev.castFix || {}).map(([n, v]) => `#${n} → ${v}`).join('; ') || '—'} · delays: ${(live?.ev.tas || []).map((x) => `${Number(x.D).toFixed(2)} mi +${x.s} s`).join('; ') || '—'}`,
    '', '--- Route as read (n · mileage · what · CAST · zone · pause · printed time · control | text)', ...routeLines(),
    '', '--- Events (rally time)', ...(live?.log || []).map((x) => `${fmtTod(x.t_s)}  ${x.text}`),
    '', '--- Checkpoints scored by this app', ...(live?.cpErrors || []).map((c) => `#${c.n}  ${c.D.toFixed(2)} mi  ${c.err >= 0 ? '+' : ''}${c.err.toFixed(1)} s`),
    '', '--- Distance engine (seconds since the app started)', ...(e?.log || []).map((x) => `${x.t.toFixed(1)}  ${x.text}`),
    '', '--- GPS track, one point a second: UTC time, latitude, longitude, mph, route miles',
    ...(live?.track || []).map(([u, la, lo, v, D]) => `${u ? new Date(u).toISOString() : ''},${la},${lo},${v ?? ''},${D}`),
  ].join('\n');
}
// The journal as lines, for finding friction and slips: each tap with the state before it and its result.
function journalLines() {
  const zw = { T: 'transit', Z: 'timed zone', W: 'waiting', '-': '—' };
  const state = (s = {}) => [`D ${s.D ?? '--'}`, `OM ${s.om ?? '--'}`, `next #${s.nx ?? '--'}`, `${s.v ?? '--'} mph`, `CAST ${s.c ?? '--'}`, `target ${s.tg ?? '--'}`,
    `avg ${s.av ?? '--'} (should ${s.sh ?? '--'})`, s.d == null ? 'no timing' : s.d >= 0 ? `${s.d} s LATE` : `${-s.d} s EARLY`, zw[s.z] ?? '—',
    ...(s.rz ? [`a beep here ${s.rz[0] === '+' ? 'starts' : 'ends'} #${s.rz.slice(1)}`] : []), ...(s.rec ? ['RECOVERING'] : [])].join(' · ');
  const rest = (e) => { const { t, k, ...o } = e; return JSON.stringify(o); };
  return (live?.journal || []).map((e) => {
    const t = `${fmtTod(e.t)}  `;
    switch (e.k) {
      case 'act': return `${t}TAP ${e.a}${Object.keys(e.p || {}).length ? ` ${JSON.stringify(e.p)}` : ''}${e.via === 'mic' ? ' (heard by the tablet)' : ''} @ ${state(e.s)} → ${e.r?.length ? e.r.join(' / ') : '(nothing changed)'}`;
      case 's': return `${t}· ${state(e)}${e.lat != null ? ` @ ${e.lat},${e.lon}` : ''}`;
      case 'ui': return `${t}UI ${e.what}${e.title ? ` "${e.title}"` : ''}${e.n != null ? ` #${e.n}` : ''}${e.label ? ` ${e.label}` : ''}${e.s != null ? ` after ${e.s} s` : ''}${e.how ? ` (${e.how})` : ''}${e.text ? `: ${e.text}` : ''}`;
      case 'say': return `${t}SAY "${e.text}"`;
      case 'log': return `${t}APP ${e.text}`;
      case 'mic': return `${t}MIC heard ${e.hz ?? '?'} Hz, ${e.db ?? '?'} dB over the background, ${e.frames ?? '?'} frames`;
      case 'alert': return `${t}ALERT ${e.kind}: ${e.text}`;
      case 'screen': return `${t}SCREEN ${e.hash}`;
      case 'vis': return `${t}${e.state === 'hidden' ? 'APP HIDDEN (switched away or screen off)' : 'APP VISIBLE again'}`;
      case 'open': return `${t}APP OPENED version ${e.v}${e.restored ? `, rally restored after ${e.gap_s} s away` : ', no rally to restore'}`;
      default: return `${t}${e.k.toUpperCase()} ${rest(e)}`;
    }
  });
}
// The route as the app read it: what each line does for timing (misreads show here).
function routeLines() {
  return (S.route?.instructions || []).map((r) => [`#${r.n}`, r.om != null ? Number(r.om).toFixed(2) : '?', [r.action, r.dir, r.cue].filter(Boolean).join(' '),
    r.cast_mph ? `CAST ${r.cast_mph}` : '', r.zone ? `${r.zone} ${zoneEdge(r) ?? ''}` : '', r.pause_s ? `pause ${r.pause_s} s` : '', r.restart_tod ? `time ${r.restart_tod}` : r.restart_any ? `restart ${r.restart_any}` : '',
    r.control ? `control ${r.control}` : '', `| ${r.text ?? ''}`].filter(Boolean).join(' · '));
}
const logName = () => { const d = new Date(), p = (x) => String(x).padStart(2, '0'); return `rally-log-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.txt`; };
function saveLogFile() {
  const a = h('a', { href: URL.createObjectURL(new Blob([logText()], { type: 'text/plain' })), download: logName() });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
async function shareLogFile() {
  try { await navigator.share({ files: [new File([logText()], logName(), { type: 'text/plain' })], title: 'Rally log' }); } catch { /* cancelled */ }
}
// The tablet test kit: one ZIP with the import's report (core/kitreport.js), the route, the log and the page
// photos, for tools/kit/score_kit.mjs on the PC. Shared when the tablet can share it, else saved to Downloads.
async function testKitFile() {
  const { zipStore } = await import('./core/zip.js');
  const route = S.route || {}, pages = await loadPages(), files = [];
  for (const [i, p] of pages.entries()) files.push({ name: `pages/page${String(i + 1).padStart(2, '0')}.${/png/i.test(p.file.type) ? 'png' : 'jpg'}`, data: new Uint8Array(await p.file.arrayBuffer()) });
  const usd = route.usage ? POLICY.costOf(route.usage, S.settings.modelA) : null;
  const report = kitReport({ route, version: await appVersion(), usd: usd == null ? null : +usd.toFixed(3) });
  for (const p of report.reading.pages) p.file = files[p.page - 1]?.name ?? null;
  const zip = zipStore([{ name: 'report.json', data: JSON.stringify(report, null, 1) },
    { name: 'route.json', data: JSON.stringify({ instructions: route.instructions || [], start: route.start || null, digest: route.digest || null }) },
    { name: 'log.txt', data: logText() }, ...files]);
  return new File([zip], kitName(), { type: 'application/zip' });
}
async function saveTestKit() {
  let file;
  try { file = await testKitFile(); } catch (e) { alert(`The test file couldn’t be made: ${e.message || e}`); return; }
  try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Rally test file' }); return; } } catch (e) { if (e?.name === 'AbortError') return; }
  const a = h('a', { href: URL.createObjectURL(file), download: file.name });
  document.body.append(a); a.click(); a.remove();
  alert(`Saved to Downloads: ${file.name}. Send it to the PC (Quick Share or USB).`);
}
const canShareFiles = () => { try { return !!navigator.canShare?.({ files: [new File(['x'], 'x.txt', { type: 'text/plain' })] }); } catch { return false; } };

function showLog() {
  app.append(topbar('Log', [h('button', { onclick: saveLogFile }, 'Save file'), ...(canShareFiles() ? [h('button', { onclick: shareLogFile }, 'Share')] : []), h('button', { onclick: saveTestKit }, 'Test file')]));
  const lines = (live?.log || []).map((e) => `${fmtTod(e.t_s)}  ${e.text}`).join('\n');
  const eng = (live?.engine.log || []).map((e) => `${e.t.toFixed(1)}  ${e.text}`).join('\n');
  app.append(h('div', { class: 'log' }, lines || 'No events yet.', '\n\n— distance engine —\n', eng || '—', '\n\n— voice —\n',
    voice.log.slice(-50).map((e) => `${new Date(e.t).toLocaleTimeString()}  ${e.text}`).join('\n')));
}

// Time table: the expected times from the instructions, segment by segment (also the paper backup).
function showPaper() {
  ensureLive();
  app.append(topbar('Time table', [h('button', { onclick: () => print() }, 'Print')]));
  const st = S.settings, box = h('div', {});
  app.append(box);
  const segs = segmentTable(S.route?.instructions || [], { startTod: clockStart(), carNumber: st.carNumber, marks: live.ev.marks, live: live.ev });
  renderTimes(box, segs, { unit: st.timingUnit, carNumber: st.carNumber, tas: live.ev.tas.length });
}

// Pre-rally device check: everything the car setup depends on, in plain words.
async function diagLines() {
  const L = [];
  const ua = navigator.userAgent;
  const chrome = (ua.match(/Chrome\/(\d+)/) || [])[1];
  L.push(`Browser: ${chrome ? `Chrome ${chrome}` : 'not Chrome'} on ${/Android/.test(ua) ? 'Android' : /iPhone|iPad|Macintosh/.test(ua) ? 'Apple' : 'desktop'}`);
  L.push(`Installed as an app: ${matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches ? 'yes' : 'no (Chrome menu → Install app)'}`);
  L.push(`Offline copy: ${navigator.serviceWorker?.controller ? 'ready' : 'not active yet (open once online, then reload)'}`);
  L.push(`Web Bluetooth: ${'bluetooth' in navigator ? 'yes' : 'NO: the RaceBox cannot connect from this browser'}`);
  if (navigator.bluetooth?.getAvailability) L.push(`Bluetooth radio available: ${await navigator.bluetooth.getAvailability() ? 'yes' : 'no (turn Bluetooth on)'}`);
  L.push(`RaceBox reconnect after restart without the chooser: ${navigator.bluetooth?.getDevices ? 'yes' : 'no (tap RaceBox after a restart)'}`);
  L.push(`Web Serial (only for Bluetooth Classic OBD adapters): ${'serial' in navigator ? 'yes' : 'no'}`);
  try { L.push(`Location permission: ${(await navigator.permissions.query({ name: 'geolocation' })).state}`); } catch { L.push('Location permission: unknown'); }
  L.push(`Keep screen awake: ${'wakeLock' in navigator ? 'yes' : 'no (set the screen timeout to its maximum)'}`);
  try { const b = await navigator.getBattery?.(); if (b) L.push(`Battery: ${Math.round(b.level * 100)}%, ${b.charging ? 'charging' : 'NOT charging: plug in the 12 V charger'}`); } catch { /* not available */ }
  const off = -new Date().getTimezoneOffset() / 60;
  L.push(`Local time: ${new Date().toLocaleTimeString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone}, UTC${off >= 0 ? '+' : ''}${off}). Check it matches the official clock to the minute.`);
  L.push(`Time allowance: Richta steps up to ${mmss(S.settings.taMax_s ?? 1170)} per leg · Richta controls: ${S.settings.legStyle === 'control' ? 'each starts a new leg' : 'timing carries on from the restart'} (Settings, from the GIs)`);
  L.push('Richta (if the GIs use it): on the phone, not this tablet. Register at check-in (Unregister an old event first); keep it open, on screen and plugged in; phone Bluetooth off so its chime plays. A backup device uses car number + 100.');
  const voices = await new Promise((res) => {
    const v = speechSynthesis?.getVoices?.() || [];
    if (v.length) return res(v);
    speechSynthesis?.addEventListener?.('voiceschanged', () => res(speechSynthesis.getVoices()), { once: true });
    setTimeout(() => res(speechSynthesis?.getVoices?.() || []), 1500);
  });
  const en = voices.filter((v) => /^en/i.test(v.lang));
  const local = en.filter((v) => v.localService);
  L.push(`Voices: ${en.length} English, ${local.length} on-device${local.length ? ` (${local.slice(0, 2).map((v) => v.name).join(', ')})` : ' — check in airplane mode that cues still speak'}`);
  if (navigator.storage?.persisted) {
    const p = await navigator.storage.persisted();
    const est = await navigator.storage.estimate?.();
    L.push(`Storage kept when space is low: ${p ? 'yes' : 'not yet (installing the app usually grants it)'}${est ? ` · using ${(est.usage / 1e6).toFixed(1)} MB` : ''}`);
  }
  const n = S.route?.instructions?.length || 0;
  L.push(`Route: ${n ? `${n} instructions, ${verifiedCount()} verified` : 'none loaded'}`);
  L.push(`Sensors: RaceBox ${S.status.racebox}, tablet GPS ${S.status.gps}; last button key: ${S.status.lastKey || 'none yet'}`);
  L.push(`Clock: ${clock.synced ? `synced to master (${(clock.masterMinusRef / 1000).toFixed(2)} s vs ${clock.ref})` : 'not synced to the master clock yet'}`);
  return L;
}
// How it works: the full instructions, most important first. Also printable (Print in the top bar).
function showHelp() {
  app.append(topbar('How it works', [h('button', { onclick: () => print() }, 'Print')]));
  const sec = (title, items, { ol = false, note = null } = {}) => h('div', { class: 'panel' }, h('h2', {}, title), ...(note ? [h('p', { class: 'muted' }, note)] : []),
    h(ol ? 'ol' : 'ul', { class: 'help-list' }, items.map((x) => h('li', {}, ...(Array.isArray(x) ? x : [x])))));
  const b = (t) => h('b', {}, t);
  app.append(h('div', { class: 'screen help' },
    h('p', { class: 'muted' }, 'Read part 1 together before the start. The rest is in order of importance: the further down, the less you’ll need it.'),
    sec('1 · The six things that matter most', [
      [b('The paper instructions are the boss.'), ' The app is a helper. If it disagrees with the paper, follow the paper.'],
      [b('Keep both screens on and plugged in:'), ' this app on the tablet, on the Drive screen, and Richta on the phone. Don’t switch apps or press the power button: the tablet pauses an app that’s off screen.'],
      [b('Read the line at the top of the middle.'), ' It always says what to do now: what to tell the driver, how far ahead, and what speed. The voice says the same.'],
      [b('Every time Richta beeps, tap RICHTA BEEPED.'), ' No rush: a few seconds late is fine. At each restart gate, tap it as you cross, even if Richta stays quiet.'],
      [b('At the end of the odometer check, tap its line in the list, then “At … now”.'), ' This is the one tap that has to be on the spot. If it ends at a STOP sign, tap while you’re stopped there.'],
      [b('Pressed something by mistake? UNDO.'), ' It takes back the last tap.']], { ol: true }),
    sec('2 · Before you leave home (needs internet)', [
      [b('Update the app:'), ' open it, close it, open it again. This page should then start with “The six things that matter most”.'],
      [b('Clear last night’s test:'), ' Home → Reset rally state → OK. Your settings stay.'],
      [b('Settings → Rally:'), ' your car number, and “Car 0 starts at” 11:00:00 (car 1 starts at 11:01).'],
      [b('Settings → Voice:'), ' Test voice. Pick the clearest one under Voice.'],
      [b('Charge'), ' the tablet, the phone and the RaceBox, and bring the car chargers.']]),
    sec('3 · Practice run near the start (optional, about 30 minutes)', [
      [b('Load it:'), ' Home → Read → Load the practice route. Then Home → Drive.'],
      [b('Get to the start:'), ' from the Burger King, drive east on Gateway Avenue (away from Route 7) to its end at Dorman Road, and stop.'],
      [b('START'), ' as you turn right onto Dorman Road. The odometer check runs 3.14 miles to the T at Furnace Road: stop there, tap line 5, then “At #5 now”.'],
      [b('Restart at Furnace Road:'), ' wait for the clock to show :00, turn right, and tap RICHTA BEEPED.'],
      [b('No Richta in practice:'), ' tap RICHTA BEEPED as you reach each CHECKPOINT line; the top line counts down to it.'],
      [b('Three segments,'), ' about 11 miles in all, then right (north) on Route 7, about 3 miles back to the Burger King.'],
      [b('Afterwards:'), ' Home → Reset rally state. Your real instructions replace the practice route when you load them.'],
      [b('Not driven yet:'), ' it’s built from map data. If a road or sign doesn’t match, skip that part.']]),
    sec('4 · At check-in', [
      [b('The clocks went back an hour at 2 a.m. today.'), ' Check the tablet and the phone show the right time.'],
      [b('Sync the clock:'), ' Home → Sync now, tapped exactly as the master clock rolls over to a new minute.'],
      [b('Richta, on the phone:'), ' unregister any old event, register this one with your car number, run its Sound Check. Volume up, phone Bluetooth off so the beep plays out loud.'],
      [b('RaceBox:'), ' switch it on. Settings → Sensors → Connect RaceBox, or later the Connect RaceBox button at the top of the Drive screen.']]),
    sec('5 · Getting the instructions into the app (as soon as you get them)', [
      [b('Scan them:'), ' Home → Read → 📷 Scan pages. The camera stays open: hold the tablet over each page and tap the big button once per page, then Done. A blurry, dark or cut-off shot asks to be taken again. Each page is read while you shoot the next. Use Wi-Fi (the hotspot): the first time, the reader downloads (about 7 MB).'],
      [b('Or bring them in:'), ' Read → Pick photos or PDF and select every page at once; or, in Gallery, My Files or Drive, select the pages and Share → Rally Computer. A PDF with real text (one the rallymaster emails) is read exactly.'],
      [b('Who reads them:'), ' Claude reads each page as it comes in (it needs your API key, set once in Settings, and signal), and the tablet reads every mileage, CAST and pause again on its own to check it. With no signal, or GIs that ban phones or outside help, the tablet reads the pages by itself. About $0.10 to $0.20 a page.'],
      [b('After Done, the app checks every line by itself:'), ' it fetches the map for the route (the roads along it, kept on the tablet), places every turn on it, and compares the two readings. You only see the lines where something disagrees, each with its photo and the map at that spot: tap the right reading. Then your car number, the spoken briefing, and Ready.'],
      [b('Or type them:'), ' Read → “Type or paste instructions”. One instruction per line, as printed: number, mileage, then the words, e.g. “12 4.35 R at T onto Smith Rd”. No mileage printed? Leave it out: “13 R onto Oak St”. Then Use this text.'],
      [b('The driver checks every line'), ' (Home → Verify) against the paper. Under each line is what it means in plain English. Fix anything that doesn’t match, then Done. Watch the CAST speeds (CAST = the average speed to drive), the mileages, and that each restart line reads “Restart…”.'],
      [b('Time table'), ' (Home): each segment’s times. A total that looks wrong (say 20 minutes for 3 miles) means a misread line: fix it. Print it if you can; it’s the paper backup.'],
      [b('From the general instructions (GIs), in Settings → Rally:'), ' timing unit (seconds or hundredths), the largest time allowance (9:30 or 19:30). Keep “Timing carries on from the restart”.']]),
    sec('6 · The start', [
      [b('Home → Drive.'), ' Tap Full screen at the top.'],
      [b('The voice counts down:'), ' “One minute to your start”, “Thirty seconds”, “Ten seconds”, “Five”, “Go”.'],
      [b('Tap START as you leave the start line'), ' (or RICHTA BEEPED if Richta beeps). Forgot? It starts by itself when you drive off near your start time. A late tap is fine: it counts from where you pulled away.'],
      [b('Odometer check:'), ' usually first. At its end, tap its line, then “At … now” (part 1).'],
      [b('Time alignment:'), ' if the timing starts at a restart away from the meeting point, drive there by the instructions, leave it at your time, and tap RICHTA BEEPED as you cross it.']]),
    sec('7 · Driving a segment', [
      [b('Navigator:'), ' read the top line to the driver, for example “In 700 yards: Turn RIGHT onto Smith Rd. Speed up to 44 (now 42). 4 s late.” The voice calls the turns and speeds too.'],
      [b('Driver:'), ' the big number on the left is how many seconds LATE or EARLY you are (green near zero). Under it is the speed to drive. Never go over the speed limit.'],
      [b('“Watch for: …”'), ' is an instruction with no mileage, like a sign. As you pass it, tap its line, then “At … now”.'],
      [b('Pause (“GO IN 0:20”):'), ' stop and wait. The app counts down and says GO.'],
      [b('Held up'), ' by something you couldn’t help (train, tractor, school bus, a slow car, waiting at a one-lane bridge)? Tap DELAY right away, tap the green total, then press TA+ in Richta the number of times shown. Later is too late: the checkpoints are hidden.']]),
    sec('8 · End of a segment, and the restart', [
      [b('“Segment done: no timing now”:'), ' you can stop and enjoy the bridge. The app stays quiet until the restart. It says this after the segment’s last checkpoint. A beep with more of the segment still ahead is just logged and the timing goes on; if you then stand still for a minute near it, the app takes it as the segment’s end.'],
      [b('The top line shows the restart:'), ' a countdown to its time, or “leave on any whole minute, crossing just after :00”.'],
      [b('Leave on time and tap RICHTA BEEPED as you cross the restart gate.'), ' It says “Segment started. Timing from 11 42” (or “Restart counted at 11 42” when it went by the mileage). Check that matches Richta’s out time.'],
      [b('Each segment starts fresh:'), ' being late in one doesn’t carry into the next.']]),
    sec('9 · If something goes wrong', [
      [b('Wrong tap:'), ' UNDO.'],
      [b('“Missed turn?”:'), ' the top line says how to get back: turn around when safe, drive back, then make the turn. Tap BACK ON ROUTE as you make it.'],
      [b('“Off the route?” (from the map):'), ' check the last instruction. If you did turn wrong, go back to the pink line and tap BACK ON ROUTE there. If not, ignore it.'],
      [b('Took a wrong road and nothing says so:'), ' MORE → Off course. When you’re back where you left the route: MORE → Back on course. The extra miles come off.'],
      [b('“The app was paused”'), ' (the tablet slept or another app came up): keep going; it fixes itself at the next turn. Faster: tap the line you’re heading to, then “Heading to”.'],
      [b('The app closed:'), ' open it again. It carries on where it was.'],
      [b('“No GPS signal”:'), ' check the RaceBox is on, then Connect RaceBox at the top.'],
      [b('“Odometer check looks wrong”:'), ' if its end was set at the wrong place, UNDO.'],
      [b('The app seems lost:'), ' drive by the paper and the Time table. It catches up at the next turn, or tap the line you’re heading to, then “Heading to”.']]),
    sec('10 · The Drive screen, piece by piece', [
      [b('Across the top, always:'), ' the step you’re driving to, the odometer (OM), the CAST (or NO TIMING in a transit), what to do there and how far it is.'],
      [b('Left, top:'), ' the big number and LATE / EARLY / ON TIME for this timed zone. Under it: the speed to drive, your average since the zone started, and what it should be.'],
      [b('Left, bottom: the map.'), ' It turns with the car. Green line: where you’ve been. Blue road: where the next turn goes. Pink line: the app’s guess at the route, with how sure it is (%), dashed when unsure. Trust the instructions over the map.'],
      [b('Middle:'), ' at the top, what to do now. Under it, the instructions; the highlighted one is next, with the time you should get there.'],
      [b('Right:'), ' RICHTA BEEPED, DELAY, START (later BACK ON ROUTE), UNDO, MORE. Above them: CAST (tap to correct it), MY AVG against SHOULD, TARGET, SPEED.'],
      [b('Where you are:'), ' tap a line in the list. “Heading to” it (on your way: the usual), or “At … now” only right at its point.'],
      [b('Top bar:'), ' ‹ Home, Hints, Glossary, Hide map, Connect RaceBox, Full screen.']]),
    sec('11 · The MORE menu (now and then)', [
      [b('End odo check:'), ' only if the end of the odometer check wasn’t set, tapped right at its end.'],
      [b('Off course / Back on course:'), ' see part 9.'],
      [b('CAST:'), ' correct the average speed if it doesn’t match the paper (or tap CAST).'],
      [b('Change colours:'), ' Dark, Daylight (bright sun), High contrast, Covered bridge.'],
      [b('Show all controls / Simple controls:'), ' every button at once, or back to the big ones.']]),
    sec('12 · After the finish', [
      [b('Home → Log → Save file.'), ' It keeps everything that happened and a GPS track, in case a score is questioned.']]),
    sec('13 · Settings (set once)', [
      [b('Rally:'), ' car number, “Car 0 starts at”, the default speed limit, timing unit, largest time allowance, and what a Richta control does (keep “carries on”).'],
      [b('Voice:'), ' speed, which voice, Test voice.'],
      [b('Screen:'), ' colours, and Simple or All controls.'],
      [b('Reading the instructions:'), ' Claude when allowed (Claude reads, the tablet checks every number) or On the tablet only (no cloud). The Claude API key is set here once and stays on the tablet.'],
      [b('Sensors:'), ' RaceBox and the tablet’s GPS. Home → Device check tests Bluetooth, location, battery and the voice.']]),
    sec('14 · Glossary: rally words', GLOSSARY.map(([t, d]) => [b(t), ` ${d}`])),
    sec('15 · Hints', HINTS.map(([t, d]) => [b(t), ` ${d}`]))));
}

function showDiag() {
  const out = h('div', { class: 'log' }, 'Checking…');
  const run = async () => { out.textContent = (await diagLines()).join('\n'); };
  app.append(topbar('Device check', [
    h('button', { onclick: run }, 'Re-check'),
    h('button', { onclick: () => voice.speak('3 seconds late. In 500 yards, turn right at the T onto Smith Road.') }, 'Test voice'),
    h('button', { onclick: async () => { await navigator.storage?.persist?.(); run(); } }, 'Keep storage'),
  ]));
  app.append(out);
  run();
  S.timer = setInterval(run, 3000);
}

// Colours: Dark, Daylight (bright sun), High contrast, Covered bridge (autumn).
function applyTheme() { document.documentElement.dataset.theme = S.settings.theme || 'dark'; }

function route() {
  teardown();
  applyTheme();
  const hash = location.hash || '#home';
  live?.jot('screen', { hash });
  ({ '#scan': showScan, '#check': showCheck, '#verify': showVerify, '#settings': showSettings, '#drive': showDrive, '#log': showLog, '#paper': showPaper, '#diag': showDiag, '#help': showHelp }[hash] || showHome)();
}
navigator.storage?.persist?.().catch(() => {});
window.addEventListener('hashchange', route);
route();
// The kept instruction pages, so the Verify screen still shows each row's photo after a reload.
loadPages().then((ps) => { if (!S.pages.length && ps.length) S.pages = ps.map((p, i) => ({ ...p, page: i + 1, url: URL.createObjectURL(p.file) })); });

// Resume straight into driving after a crash or restart mid-rally (A9).
if (store.get('live', null)?.started && location.hash !== '#drive') { location.hash = '#drive'; }

// Offline cache. On a localhost dev server it is off unless ?sw=1 (so edits show up immediately).
const devHost = ['localhost', '127.0.0.1'].includes(location.hostname);
if ('serviceWorker' in navigator) {
  if (!devHost || new URLSearchParams(location.search).has('sw')) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('service worker', e));
  else navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
}

// For the dev replay harness.
window.__rally = { get live() { return ensureLive(); }, store, clock, S };
if (new URLSearchParams(location.search).has('replay')) import('../dev/replay.js');
