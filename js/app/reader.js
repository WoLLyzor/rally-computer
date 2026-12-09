// Reads the instruction pages as they're added, so the reading is done about when the last page is in: cloud
// reading (Claude, core/extract.js; only with the rallymaster's written OK) or on-tablet reading (app/ocr.js,
// or a PDF's own text). Each page's result is saved by its photo, so a reload, a retake or a second "Done"
// reads only what is still missing.
import { extractPages, buildDigest } from '../core/extract.js';
import { assemblePages, pageRows, packLines, unpackLines } from '../core/pagetext.js';
import { prepareImage } from './image.js';
import { store } from './store.js';

export const fingerprint = (f) => `${f?.name}|${f?.size}|${f?.lastModified}`;
const CLOUD_AT_ONCE = 4;   // pages read by Claude at the same time (measured: 22 pages in 159 s)

// Both passes done for the page's kind (a general page needs G, a route page B; anything else only A).
const cloudDone = (c) => !!(c?.A?.data && (c.A.data.page_kind === 'other' || (c.A.data.page_kind === 'general' ? c.G?.data : c.B?.data)));
const cloudKind = (c) => c?.A?.data?.page_kind ?? null;
const cloudRows = (c) => (c?.A?.data?.rows || []).length;

// settings(): the current settings. onPage({ id, state: 'reading' | 'done' | 'failed', message, kind, rows }).
export function createReader({ settings, onPage = () => {} }) {
  const running = new Map();   // page id → its reading
  let client = null, clientKey = null, inFlight = 0;
  const waiting = [];
  const cloudCache = () => store.get('scan', {}) || {};
  const tabletCache = () => store.get('ocr', {}) || {};
  const mode = () => { const s = settings(); return s.profile === 'cloud' ? (s.apiKey ? 'cloud' : 'nokey') : 'tablet'; };
  const saveCloud = (fp, pass, r) => { const c = cloudCache(); (c[fp] ||= {})[pass] = { data: r.data, usage: r.usage }; store.set('scan', c); };

  async function claude() {
    const key = settings().apiKey;
    if (!client || clientKey !== key) {
      const { default: Anthropic } = await import('../../vendor/anthropic-sdk.mjs');
      client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 6 });
      clientKey = key;
    }
    return client;
  }
  const slot = () => (inFlight < CLOUD_AT_ONCE ? (inFlight++, Promise.resolve()) : new Promise((res) => waiting.push(res)));
  const free = () => { const next = waiting.shift(); if (next) next(); else inFlight--; };

  function doneEvent(p) {
    if (mode() === 'cloud') {
      const c = cloudCache()[fingerprint(p.file)];
      return cloudDone(c) ? { id: p.id, state: 'done', kind: cloudKind(c), rows: cloudKind(c) === 'route' ? cloudRows(c) : null } : null;
    }
    const e = tabletCache()[fingerprint(p.file)];
    if (!e) return null;
    const { kind, rows } = pageRows(unpackLines(e.lines));
    return { id: p.id, state: 'done', kind, rows: kind === 'route' ? rows.length : null };
  }

  async function readCloud(p) {
    const fp = fingerprint(p.file);
    onPage({ id: p.id, state: 'reading', message: 'waiting its turn' });
    await slot();
    try {
      const passName = { A: 'reading', B: 'proofreading', G: 'reading the rules' };
      const res = await extractPages(await claude(), [{ page: p.id, image: () => prepareImage(p.file) }], { modelA: settings().modelA, modelB: settings().modelB,
        cached: { [p.id]: cloudCache()[fp] || {} },
        onProgress: (e) => { if (e.state === 'running' || e.state === 'retry') onPage({ id: p.id, state: 'reading', message: e.state === 'retry' ? 'trying again' : passName[e.pass] || 'reading' }); },
        onResult: (_, pass, r) => saveCloud(fp, pass, r) });
      const err = Object.values(res.results[p.id] || {}).find((r) => r?.error)?.error;
      onPage(doneEvent(p) ?? { id: p.id, state: 'failed', message: err?.message || 'not read' });
    } finally { free(); }
  }

  async function readTablet(p) {
    let entry;
    if (p.pdfText) entry = { w: p.pdfText.width, h: p.pdfText.height, turn: 0, ocr: false, lines: p.pdfText.packed };
    else {
      onPage({ id: p.id, state: 'reading', message: 'getting the reader ready' });
      const { readPhoto } = await import('./ocr.js');
      const r = await readPhoto(p.file, { onProgress: (f) => onPage({ id: p.id, state: 'reading', message: `${Math.round(f * 100)}%` }) });
      entry = { w: r.width, h: r.height, turn: r.turn, ocr: true, lines: packLines(r.lines) };
    }
    const c = tabletCache(); c[fingerprint(p.file)] = entry; store.set('ocr', c);
    onPage(doneEvent(p));
  }

  // Start reading every page that isn't read or being read (call whenever the pages change).
  function sync(pages) {
    const m = mode();
    if (m === 'nokey') return;
    for (const p of pages) {
      if (p.bad || running.has(p.id)) continue;
      const done = doneEvent(p);
      if (done) { onPage(done); continue; }
      const job = (m === 'cloud' ? readCloud(p) : readTablet(p))
        .catch((e) => onPage({ id: p.id, state: 'failed', message: e?.message || String(e) }))
        .finally(() => { if (running.get(p.id) === job) running.delete(p.id); });
      running.set(p.id, job);
    }
  }

  // Wait for the pages being read, then put every page's rows together (reading anything still missing).
  // Returns what main.js setRoute needs, plus source and failedPages.
  async function finish(pages) {
    const ok = pages.filter((p) => !p.bad);
    sync(ok);
    await Promise.all([...running.values()]);
    if (mode() === 'cloud') {
      const cache = cloudCache(), cached = {};
      for (const p of ok) cached[p.page] = cache[fingerprint(p.file)] || {};
      const byPage = new Map(ok.map((p) => [p.page, p]));
      const res = await extractPages(await claude(), ok.map((p) => ({ page: p.page, image: cloudDone(cached[p.page]) ? null : () => prepareImage(p.file) })),
        { modelA: settings().modelA, modelB: settings().modelB, cached,
          onProgress: (e) => { if (e.state === 'running') onPage({ id: byPage.get(e.page).id, state: 'reading', message: 'reading again' }); },
          onResult: (page, pass, r) => saveCloud(fingerprint(byPage.get(page).file), pass, r) });
      for (const p of ok) onPage(doneEvent(p) ?? { id: p.id, state: 'failed', message: 'not read' });
      // Keep only these pages' readings, so the saved readings don't grow from one rally to the next.
      const keep = {}, now = cloudCache();
      for (const p of ok) { const fp = fingerprint(p.file); if (now[fp]) keep[fp] = now[fp]; }
      store.set('scan', keep);
      return { source: 'cloud', ...res };
    }
    const cache = tabletCache(), data = [], failedPages = [], keep = {};
    for (const p of ok) {
      const e = cache[fingerprint(p.file)];
      if (!e) { failedPages.push(p.page); continue; }
      keep[fingerprint(p.file)] = e;
      data.push({ page: p.page, width: e.w, height: e.h, turn: e.turn, ocr: e.ocr, lines: unpackLines(e.lines) });
    }
    store.set('ocr', keep);
    const res = assemblePages(data);
    return { source: 'tablet', instructions: res.instructions, digest: { ...buildDigest([]), special_instructions: res.standing },
      pageKinds: res.pageKinds, pageRowCounts: res.pageRowCounts, pageFlags: res.pageFlags, failedPages, usage: null };
  }

  return { mode, sync, finish };
}
