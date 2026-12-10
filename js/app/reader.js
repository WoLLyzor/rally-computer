// Reads the instruction pages as they're added, so the reading is done about when the last page is in.
//  - Claude (core/extract.js) is the main reader when it's allowed (app/policy.js), there's a key and signal. After
//    each route page, the tablet reads the number boxes Claude located again on its own (app/ocr.js readNumbers),
//    for the import's check (core/selfcheck.js).
//  - The tablet (app/ocr.js, or a PDF's own text) reads when Claude can't: no key, no signal, an API error on a page
//    (that page only), or GIs that ban phones or outside help (every page after them).
// Each page's result is saved by its photo, so a reload, a retake or a second "Done" reads only what's missing.
import { extractPages, buildDigest } from '../core/extract.js';
import { assemblePages, pageRows, packLines, unpackLines } from '../core/pagetext.js';
import { aidsBan } from '../core/selfcheck.js';
import { prepareImage } from './image.js';
import { store } from './store.js';
import { cloudAllowed } from './policy.js';

export const fingerprint = (f) => `${f?.name}|${f?.size}|${f?.lastModified}`;
const CLOUD_AT_ONCE = 4;   // pages read by Claude at the same time (measured: 22 pages in 159 s)

// Both passes done for the page's kind (a general page needs G, a route page B; anything else only A).
const cloudDone = (c) => !!(c?.A?.data && (c.A.data.page_kind === 'other' || (c.A.data.page_kind === 'general' ? c.G?.data : c.B?.data)));
const cloudKind = (c) => c?.A?.data?.page_kind ?? null;
const cloudRows = (c) => (c?.A?.data?.rows || []).length;
// An error worth reading the page on the tablet for: no signal or the API refusing (not a page Claude declined).
const apiTrouble = (e) => e && (e.kind === undefined || e.kind === null) && (e.status === undefined || e.status === null || e.status === 401 || e.status === 403 || e.status === 429 || e.status >= 500);

// settings(): the current settings. ctx(): { rallymasterOk, homeTest } from the scan screen.
// onPage({ id, state: 'reading' | 'done' | 'failed', message, kind, rows }). onNote(text): a plain message for the crew.
export function createReader({ settings, ctx = () => ({}), onPage = () => {}, onNote = () => {} }) {
  const running = new Map();   // page id → its reading
  const onTablet = new Map();  // page id → why it's read on the tablet although Claude reads the rest
  let ban = null;              // the GIs' rule against phones or outside help, once read
  let refused = null;          // the API refused the key (401/403): no use asking again for the other pages
  let client = null, clientKey = null, inFlight = 0;
  const waiting = [];
  const cloudCache = () => store.get('scan', {}) || {};
  const tabletCache = () => store.get('ocr', {}) || {};
  const numCache = () => store.get('nums', {}) || {};
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  const mode = () => (!ban && !refused && online() && cloudAllowed(settings(), ctx()) ? 'cloud' : 'tablet');
  const why = () => (refused ? `Claude refused the key (error ${refused}): check it in Settings` : ban ? `the GIs ban phones or outside help ("${ban.text.slice(0, 80)}")` : !settings().apiKey ? 'no Claude key is set' : settings().reading === 'tablet' ? 'Settings say tablet only'
    : !online() ? 'there’s no signal' : !cloudAllowed(settings(), ctx()) ? 'cloud reading isn’t allowed for this event' : null);
  const pageMode = (p) => (onTablet.has(p.id) ? 'tablet' : mode());
  const saveCloud = (fp, pass, r) => { const c = cloudCache(); (c[fp] ||= {})[pass] = { data: r.data, usage: r.usage }; store.set('scan', c); };

  async function claude() {
    const key = settings().apiKey;
    if (!client || clientKey !== key) {
      const { default: Anthropic } = await import('../../vendor/anthropic-sdk.mjs');
      client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 4 });
      clientKey = key;
    }
    return client;
  }
  const slot = () => (inFlight < CLOUD_AT_ONCE ? (inFlight++, Promise.resolve()) : new Promise((res) => waiting.push(res)));
  const free = () => { const next = waiting.shift(); if (next) next(); else inFlight--; };

  function doneEvent(p) {
    const c = cloudCache()[fingerprint(p.file)];
    if (pageMode(p) === 'cloud' || cloudDone(c)) {
      if (cloudDone(c)) return { id: p.id, state: 'done', kind: cloudKind(c), rows: cloudKind(c) === 'route' ? cloudRows(c) : null };
      if (pageMode(p) === 'cloud') return null;
    }
    const e = tabletCache()[fingerprint(p.file)];
    if (!e) return null;
    const { kind, rows } = pageRows(unpackLines(e.lines));
    return { id: p.id, state: 'done', kind, rows: kind === 'route' ? rows.length : null, tablet: true };
  }

  // The GIs just read: a ban on phones or outside help moves every later page to the tablet.
  function checkBan(fp) {
    const g = cloudCache()[fp]?.G?.data;
    if (!g || ban) return;
    const b = aidsBan(buildDigest([{ page: 0, data: g }]));
    if (b.banned) { ban = b; onNote(`The GIs ban phones or outside help: the rest of the pages are read on the tablet. (“${b.text.slice(0, 120)}”)`); }
  }

  // The tablet's own reading of the number boxes Claude located on a route page (kept with the page).
  async function readNumbersOf(p) {
    const fp = fingerprint(p.file), rows = cloudCache()[fp]?.A?.data?.rows || [];
    if (numCache()[fp] || !rows.length || p.pdfText) return;   // a PDF's own text is exact: nothing to read again
    const { boxOf } = await import('../core/extract.js');
    const items = [];
    for (const r of rows) for (const kind of ['om', 'cast', 'amount']) { const box = boxOf(r[`${kind}_box`]); if (box) items.push({ key: `${r.n}|${kind}`, box, kind }); }
    if (!items.length) return;
    onPage({ id: p.id, state: 'reading', message: 'checking the numbers on the tablet' });
    const { readNumbers } = await import('./ocr.js');
    const got = await readNumbers(p.file, items);
    const c = numCache(); c[fp] = Object.fromEntries(got); store.set('nums', c);
  }

  async function readCloud(p) {
    const fp = fingerprint(p.file);
    onPage({ id: p.id, state: 'reading', message: 'waiting its turn' });
    await slot();
    let err = null;
    try {
      const passName = { A: 'reading', B: 'proofreading', G: 'reading the rules' };
      const res = await extractPages(await claude(), [{ page: p.id, image: () => prepareImage(p.file) }], { modelA: settings().modelA, modelB: settings().modelB,
        cached: { [p.id]: cloudCache()[fp] || {} },
        onProgress: (e) => { if (e.state === 'running' || e.state === 'retry') onPage({ id: p.id, state: 'reading', message: e.state === 'retry' ? 'trying again' : passName[e.pass] || 'reading' }); },
        onResult: (_, pass, r) => saveCloud(fp, pass, r) });
      err = Object.values(res.results[p.id] || {}).find((r) => r?.error)?.error ?? null;
    } catch (e) { err = e; } finally { free(); }
    const c = cloudCache()[fp];
    if (!cloudDone(c) && apiTrouble(err)) {   // no signal or the API refusing: this page on the tablet instead
      onTablet.set(p.id, err?.message || 'cloud error');
      if ((err?.status === 401 || err?.status === 403) && !refused) { refused = err.status; onNote(`Claude refused the key (error ${err.status}): the tablet reads the pages instead. Check the key in Settings.`); }
      else if (!refused) onNote(`Claude couldn’t read page ${p.page ?? ''} (${err?.status ? `error ${err.status}` : 'no connection'}): reading it on the tablet instead.`);
      return readTablet(p);
    }
    if (cloudKind(c) === 'general') checkBan(fp);
    if (cloudKind(c) === 'route') await readNumbersOf(p).catch((e) => console.warn('numbers', e));
    onPage(doneEvent(p) ?? { id: p.id, state: 'failed', message: err?.message || 'not read' });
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
    for (const p of pages) {
      if (p.bad || running.has(p.id)) continue;
      const done = doneEvent(p);
      if (done) { onPage(done); continue; }
      const job = (pageMode(p) === 'cloud' ? readCloud(p) : readTablet(p))
        .catch((e) => onPage({ id: p.id, state: 'failed', message: e?.message || String(e) }))
        .finally(() => { if (running.get(p.id) === job) running.delete(p.id); });
      running.set(p.id, job);
    }
  }

  // Wait for the pages being read, then put every page's rows together: Claude's pages and the tablet's (when some
  // or all were read there), with each Claude row's tablet-read numbers attached. Returns what main.js setRoute
  // needs, plus source, failedPages and how each page was read.
  async function finish(pages) {
    const ok = pages.filter((p) => !p.bad);
    sync(ok);
    await Promise.all([...running.values()]);
    const cache = cloudCache(), byPage = new Map(ok.map((p) => [p.page, p]));
    const cloudPages = ok.filter((p) => !onTablet.has(p.id) && (cloudDone(cache[fingerprint(p.file)]) || pageMode(p) === 'cloud'));
    const tabletPages = ok.filter((p) => !cloudPages.includes(p));
    let res = null;
    if (cloudPages.length) {
      const cached = {};
      for (const p of cloudPages) cached[p.page] = cache[fingerprint(p.file)] || {};
      const needsClaude = cloudPages.some((p) => !cloudDone(cached[p.page]));
      res = await extractPages(needsClaude ? await claude() : null, cloudPages.map((p) => ({ page: p.page, image: cloudDone(cached[p.page]) ? null : () => prepareImage(p.file) })),
        { modelA: settings().modelA, modelB: settings().modelB, cached,
          onProgress: (e) => { if (e.state === 'running') onPage({ id: byPage.get(e.page).id, state: 'reading', message: 'reading again' }); },
          onResult: (page, pass, r) => saveCloud(fingerprint(byPage.get(page).file), pass, r) });
      // Pages Claude still couldn't read go to the tablet too.
      for (const pg of res.failedPages) { const p = byPage.get(pg); if (p && !cloudDone(cloudCache()[fingerprint(p.file)]) && !p.pdfText) { tabletPages.push(p); onTablet.set(p.id, 'cloud failed'); } }
      for (const p of cloudPages) if (cloudKind(cloudCache()[fingerprint(p.file)]) === 'route') await readNumbersOf(p).catch(() => {});
      for (const ins of res.instructions) {
        const p = byPage.get(ins.src?.page), got = p && numCache()[fingerprint(p.file)];
        if (!got) continue;
        const k = (kind) => got[`${ins.n}|${kind}`] ?? null;
        ins.numbers = { om: k('om'), cast: k('cast'), amount: k('amount') };
      }
    }
    for (const p of tabletPages) if (!tabletCache()[fingerprint(p.file)]) await readTablet(p).catch((e) => onPage({ id: p.id, state: 'failed', message: e?.message || String(e) }));
    let tab = null;
    if (tabletPages.length) {
      const tc = tabletCache(), data = [];
      for (const p of tabletPages) { const e = tc[fingerprint(p.file)]; if (e) data.push({ page: p.page, width: e.w, height: e.h, turn: e.turn, ocr: e.ocr, lines: unpackLines(e.lines) }); }
      tab = assemblePages(data);
    }
    // Keep only these pages' readings, so the saved readings don't grow from one rally to the next.
    const keepOf = (all) => Object.fromEntries(ok.map((p) => [fingerprint(p.file), all[fingerprint(p.file)]]).filter(([, v]) => v));
    store.set('scan', keepOf(cloudCache())); store.set('ocr', keepOf(tabletCache())); store.set('nums', keepOf(numCache()));
    const failedPages = [...(res?.failedPages || []).filter((pg) => !tabletPages.some((p) => p.page === pg)), ...tabletPages.filter((p) => !tabletCache()[fingerprint(p.file)]).map((p) => p.page)];
    if (!res) {
      return { source: 'tablet', instructions: tab?.instructions || [], digest: { ...buildDigest([]), special_instructions: tab?.standing || [] },
        pageKinds: tab?.pageKinds || {}, pageRowCounts: tab?.pageRowCounts || {}, pageFlags: tab?.pageFlags || [], failedPages, usage: null, tabletReason: why() };
    }
    const have = new Set(res.instructions.map((r) => r.n));
    const instructions = [...res.instructions, ...(tab?.instructions || []).filter((r) => !have.has(r.n))].sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
    const pageFlags = [...res.pageFlags, ...(tab?.pageFlags || []), ...[...onTablet.entries()].map(([id, reason]) => ({ n: null, severity: 'info', kind: 'TRANSCRIPTION', message: `Page ${ok.find((p) => p.id === id)?.page ?? '?'} was read on the tablet (${reason})` }))];
    if (ban) pageFlags.push({ n: null, severity: 'watch', kind: 'TRANSCRIPTION', message: `The GIs ban phones or outside help: pages after them were read on the tablet. (“${ban.text}”)` });
    return { ...res, source: tabletPages.length ? 'mixed' : 'cloud', instructions, pageFlags, failedPages, pageKinds: { ...(tab?.pageKinds || {}), ...res.pageKinds },
      pageRowCounts: { ...(tab?.pageRowCounts || {}), ...res.pageRowCounts }, aidsBan: ban };
  }

  return { mode, why, sync, finish, banned: () => ban };
}
