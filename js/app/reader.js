// Reads the instruction pages as they're added, so the reading is done about when the last page is in.
//  - Claude (core/extract.js) is the main reader when it's allowed (app/policy.js), there's a key and signal. After
//    each route page, the tablet reads the number boxes Claude located again on its own (app/ocr.js readNumbers),
//    for the import's check (core/selfcheck.js).
//  - The rules pages (the GIs) come first. The tablet reads each one before Claude sees it, so route instructions
//    put with the rules are caught there. No route page goes to Claude until the crew has said the rules pages are
//    all in (Next, No rules pages, or Done) and each one is read: GIs that ban phones or outside help send every
//    route page to the tablet instead.
//  - The tablet (app/ocr.js, or a PDF's own text) reads when Claude can't: no key, no signal, an API error on a page
//    (that page only), a ban in the GIs, or a rules page nobody could read (its rules unknown).
// Each page's result is saved by its photo, so a reload, a retake or a second "Done" reads only what's missing.
import { extractPages, buildDigest } from '../core/extract.js';
import { assemblePages, pageRows, packLines, unpackLines } from '../core/pagetext.js';
import { aidsBan, banInText } from '../core/selfcheck.js';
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
// A page's part in the packet: the scan screen's step it was added in. A page with none (saved before the two
// steps) waits like a route page.
const roleOf = (p) => (p.role === 'rules' ? 'rules' : 'route');

// settings(): the current settings. ctx(): { rallymasterOk, homeTest } from the scan screen.
// Pages: [{ id, page, file, pdfText, bad, role: 'rules' | 'route' }].
// onPage({ id, state: 'waiting' | 'reading' | 'done' | 'failed', message, kind, rows, role }): role when the tablet
// found route instructions among the rules pages. onNote(text): a plain message for the crew.
// deps (for tests): { extract, client, readPhoto, readNumbers, prepare }.
export function createReader({ settings, ctx = () => ({}), onPage = () => {}, onNote = () => {}, deps = {} }) {
  const extract = deps.extract || extractPages, prepare = deps.prepare || prepareImage;
  const running = new Map();   // page id → its reading
  const onTablet = new Map();  // page id → why it's read on the tablet although Claude reads the rest
  const tried = new Set();     // rules pages whose reading has finished (read or not)
  const failed = new Set();    // pages Claude couldn't read: not tried again until Done
  const heldOut = new Set();   // route pages sent to the tablet while a rules page was unread (a retake that reads brings them back)
  let closedFor = '';          // the unread rules pages the crew was last told about
  let ban = null;              // the GIs' rule against phones or outside help, once read
  let refused = null;          // the API refused the key (401/403): no use asking again for the other pages
  let rulesIn = false;         // the crew has said the rules pages are all in
  let pagesNow = [];           // the pages as last synced (a rules page read, or the rules closing, starts the rest)
  let client = null, clientKey = null, inFlight = 0;
  const waiting = [];
  const cloudCache = () => store.get('scan', {}) || {};
  const tabletCache = () => store.get('ocr', {}) || {};
  const numCache = () => store.get('nums', {}) || {};
  const online = () => typeof navigator === 'undefined' || navigator.onLine !== false;
  const mode = () => (!ban && !refused && online() && cloudAllowed(settings(), ctx()) ? 'cloud' : 'tablet');
  const why = () => (refused ? `Claude refused the key (error ${refused}): check it in Settings` : ban ? `the GIs ban phones or outside help ("${ban.text.slice(0, 80)}")` : !settings().apiKey ? 'no Claude key is set' : settings().reading === 'tablet' ? 'Settings say tablet only'
    : !online() ? 'there’s no signal' : !cloudAllowed(settings(), ctx()) ? 'cloud reading isn’t allowed for this event'
    : rulesIn && gate() === 'closed' ? `rules page ${unreadRules().join(', ')} couldn’t be read, so whether the GIs allow Claude is unknown` : null);
  const pageMode = (p) => (onTablet.has(p.id) ? 'tablet' : mode());
  const saveCloud = (fp, pass, r) => { const c = cloudCache(); (c[fp] ||= {})[pass] = { data: r.data, usage: r.usage }; store.set('scan', c); };

  async function claude() {
    if (deps.client) return deps.client;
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

  // The rules pages tried and read by nobody: their page numbers.
  function unreadRules() {
    return pagesNow.filter((p) => !p.bad && roleOf(p) === 'rules' && tried.has(p.id) && !running.has(p.id)
      && !cloudDone(cloudCache()[fingerprint(p.file)]) && !tabletCache()[fingerprint(p.file)]).map((p) => p.page);
  }
  // May Claude read the route pages yet? 'open' once the rules pages are all in and each is read; 'wait' until
  // then; 'closed' when a rules page couldn't be read at all (its rules unknown: the route pages go to the tablet
  // until it's retaken).
  function gate() {
    if (!rulesIn) return 'wait';
    let closed = false;
    for (const p of pagesNow) {
      if (p.bad || roleOf(p) !== 'rules') continue;
      if (running.has(p.id)) return 'wait';
      const fp = fingerprint(p.file);
      if (cloudDone(cloudCache()[fp]) || tabletCache()[fp]) continue;
      if (!tried.has(p.id)) return 'wait';
      closed = true;
    }
    return closed ? 'closed' : 'open';
  }

  // The GIs just read by Claude: a ban on phones or outside help sends the route pages to the tablet.
  function checkBan(fp) {
    const g = cloudCache()[fp]?.G?.data;
    if (!g || ban) return;
    const b = aidsBan(buildDigest([{ page: 0, data: g }]));
    if (b.banned) { ban = b; onNote(`The GIs ban phones or outside help: the route pages are read on the tablet. (“${b.text.slice(0, 120)}”)`); }
  }
  // A rules page only the tablet read: its own text decides about a ban.
  function checkBanText(p) {
    const e = tabletCache()[fingerprint(p.file)];
    if (!e || ban) return;
    const b = banInText(pageRows(unpackLines(e.lines)).other.join('\n'));
    if (b.banned) { ban = { ...b, by: 'tablet' }; onNote(`The GIs ban phones or outside help: the route pages are read on the tablet. (“${b.text.slice(0, 120)}”)`); }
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
    const readNumbers = deps.readNumbers || (await import('./ocr.js')).readNumbers;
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
      const res = await extract(await claude(), [{ page: p.id, image: () => prepare(p.file) }], { modelA: settings().modelA, modelB: settings().modelB,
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
    if (!cloudDone(c)) failed.add(p.id);
    onPage(doneEvent(p) ?? { id: p.id, state: 'failed', message: err?.message || 'not read' });
  }

  // quiet: a rules page's first reading (its card isn't done until Claude has read it too).
  async function readTablet(p, { quiet = false } = {}) {
    const fp = fingerprint(p.file);
    if (!tabletCache()[fp]) {
      let entry;
      if (p.pdfText) entry = { w: p.pdfText.width, h: p.pdfText.height, turn: 0, ocr: false, lines: p.pdfText.packed };
      else {
        onPage({ id: p.id, state: 'reading', message: quiet ? 'on the tablet first' : 'getting the reader ready' });
        const readPhoto = deps.readPhoto || (await import('./ocr.js')).readPhoto;
        const r = await readPhoto(p.file, { onProgress: (f) => onPage({ id: p.id, state: 'reading', message: `${quiet ? 'on the tablet first: ' : ''}${Math.round(f * 100)}%` }) });
        entry = { w: r.width, h: r.height, turn: r.turn, ocr: true, lines: packLines(r.lines) };
      }
      const c = tabletCache(); c[fp] = entry; store.set('ocr', c);
    }
    if (!quiet) onPage(doneEvent(p));
  }

  // A rules page: the tablet reads it first (a PDF's own text at once), so route instructions put with the rules
  // never reach Claude early. Then Claude reads it, when it may, for the rules' details and its own check for a ban.
  async function readRules(p) {
    const fp = fingerprint(p.file);
    await readTablet(p, { quiet: true });
    const e = tabletCache()[fp];
    if (e && pageRows(unpackLines(e.lines)).kind === 'route') {
      p.role = 'route';
      const waits = mode() === 'cloud';
      onNote(waits ? `Page ${p.page} is route instructions: it waits with the route pages until the rules pages are read.` : `Page ${p.page} is route instructions: it’s read with the route pages.`);
      onPage({ id: p.id, state: 'waiting', role: 'route', message: waits ? 'until the rules pages are read' : '' });
      return;
    }
    if (pageMode(p) === 'cloud') {
      await readCloud(p);
      if (cloudDone(cloudCache()[fp])) return;
      onTablet.set(p.id, 'Claude couldn’t read it');   // its tablet reading stands, with its own check for a ban
    }
    checkBanText(p);
    onPage(doneEvent(p) ?? { id: p.id, state: 'failed', message: 'not read' });
  }

  // Start reading every page that isn't read or being read (call whenever the pages change). Rules pages first; a
  // route page goes to Claude only when gate() is open.
  function sync(pages) {
    pagesNow = pages;
    // A retaken rules page is read now: the route pages held back go to Claude after all.
    if (heldOut.size && !ban && gate() === 'open') {
      for (const id of heldOut) onTablet.delete(id);
      heldOut.clear(); closedFor = '';
      onNote('The rules pages are read now: Claude reads the route pages too.');
    }
    const order = [...pages.filter((p) => roleOf(p) === 'rules'), ...pages.filter((p) => roleOf(p) !== 'rules')];
    for (const p of order) {
      if (p.bad || running.has(p.id) || failed.has(p.id)) continue;
      const done = doneEvent(p);
      if (done) { onPage(done); continue; }
      const rules = roleOf(p) === 'rules';
      let job;
      if (rules) job = readRules(p);
      else if (pageMode(p) === 'tablet') job = readTablet(p);
      else {
        const g = gate();
        if (g === 'wait') { onPage({ id: p.id, state: 'waiting', message: 'until the rules pages are read' }); continue; }
        if (g === 'closed') { holdOut(p); job = readTablet(p); }
        else job = readCloud(p);
      }
      const run = job.catch((e) => { failed.add(p.id); onPage({ id: p.id, state: 'failed', message: rules ? 'couldn’t be read: retake it' : e?.message || String(e) }); })
        .finally(() => { if (running.get(p.id) === run) running.delete(p.id); if (rules) { tried.add(p.id); sync(pagesNow); } });
      running.set(p.id, run);
    }
  }

  // A route page read on the tablet because a rules page couldn't be read; the crew is told which page to retake.
  function holdOut(p) {
    onTablet.set(p.id, 'a rules page couldn’t be read'); heldOut.add(p.id);
    const pages = unreadRules(), key = pages.join(',');
    if (key && key !== closedFor) {
      closedFor = key;
      const which = pages.length > 1 ? `pages ${pages.join(', ')}` : `page ${pages[0]}`;
      onNote(`Rules ${which} couldn’t be read, so it’s unknown whether the GIs allow Claude: the route pages are read on the tablet. Retake ${which} to let Claude read them.`);
    }
  }

  // The crew says the rules pages are all in (Next, No rules pages): the route pages may follow once they're read.
  function closeRules() { if (rulesIn) return; rulesIn = true; sync(pagesNow); }
  // A new packet (Start over).
  function reset() { rulesIn = false; ban = null; refused = null; onTablet.clear(); tried.clear(); failed.clear(); heldOut.clear(); closedFor = ''; }

  // Wait for the pages being read, then put every page's rows together: Claude's pages and the tablet's (when some
  // or all were read there), with each Claude row's tablet-read numbers attached. Returns what main.js setRoute
  // needs, plus source, failedPages and how each page was read.
  async function finish(pages) {
    const ok = pages.filter((p) => !p.bad);
    rulesIn = true;   // Done: the rules pages are all in
    sync(ok);
    while (running.size) await Promise.all([...running.values()]);
    // What Claude may not read now: a rules page it couldn't read (its tablet reading stands), and the route pages
    // when a rules page couldn't be read at all.
    for (const p of ok) {
      if (cloudDone(cloudCache()[fingerprint(p.file)]) || onTablet.has(p.id)) continue;
      if (roleOf(p) === 'rules') onTablet.set(p.id, 'Claude couldn’t read it');
      else if (gate() === 'closed') holdOut(p);
    }
    const cache = cloudCache(), byPage = new Map(ok.map((p) => [p.page, p]));
    const cloudPages = ok.filter((p) => !onTablet.has(p.id) && (cloudDone(cache[fingerprint(p.file)]) || pageMode(p) === 'cloud'));
    const tabletPages = ok.filter((p) => !cloudPages.includes(p));
    let res = null;
    if (cloudPages.length) {
      const cached = {};
      for (const p of cloudPages) cached[p.page] = cache[fingerprint(p.file)] || {};
      const needsClaude = cloudPages.some((p) => !cloudDone(cached[p.page]));
      res = await extract(needsClaude ? await claude() : null, cloudPages.map((p) => ({ page: p.page, image: cloudDone(cached[p.page]) ? null : () => prepare(p.file) })),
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
    const tabletFlags = [...onTablet.entries()].map(([id, reason]) => ({ n: null, severity: 'info', kind: 'TRANSCRIPTION', message: `Page ${ok.find((p) => p.id === id)?.page ?? '?'} was read on the tablet (${reason})` }));
    const pagesRead = ok.map((p) => ({ page: p.page, role: roleOf(p), by: cloudPages.includes(p) && cloudDone(cloudCache()[fingerprint(p.file)]) ? 'claude' : p.pdfText ? 'pdf' : 'tablet' }));
    if (!res) {
      return { source: 'tablet', instructions: tab?.instructions || [], digest: { ...buildDigest([]), special_instructions: tab?.standing || [] },
        pageKinds: tab?.pageKinds || {}, pageRowCounts: tab?.pageRowCounts || {}, pageFlags: [...(tab?.pageFlags || []), ...tabletFlags], failedPages, usage: null, tabletReason: why(), aidsBan: ban, pagesRead };
    }
    const have = new Set(res.instructions.map((r) => r.n));
    const instructions = [...res.instructions, ...(tab?.instructions || []).filter((r) => !have.has(r.n))].sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
    const pageFlags = [...res.pageFlags, ...(tab?.pageFlags || []), ...tabletFlags];
    if (ban) pageFlags.push({ n: null, severity: 'watch', kind: 'TRANSCRIPTION', message: `The GIs ban phones or outside help: the route pages were read on the tablet. (“${ban.text}”)` });
    return { ...res, source: tabletPages.length ? 'mixed' : 'cloud', instructions, pageFlags, failedPages, pageKinds: { ...(tab?.pageKinds || {}), ...res.pageKinds },
      pageRowCounts: { ...(tab?.pageRowCounts || {}), ...res.pageRowCounts }, aidsBan: ban, tabletReason: tabletPages.length ? why() : null, pagesRead };
  }

  return { mode, why, sync, finish, closeRules, reset, gate, banned: () => ban };
}
