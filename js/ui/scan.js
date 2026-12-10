// Bring in the instruction pages (scan them in the app, pick photos or a PDF, or share them in), watch them
// being read as they come in, then go on to check the instructions. The reading itself is app/reader.js.
// Two steps: the rules pages (the GIs) first, then the route pages. Claude reads no route page before the rules
// pages are all in and read, in case they ban phones or outside help (app/reader.js).
import { h, clear } from './dom.js';
import { PRACTICE_TEXT } from '../app/practice.js';

const HEIC = /\.(heic|heif)$/i;
const KIND = { route: 'Route', general: 'Rules (GIs)', other: 'Not instructions' };
let nextId = Date.now();

// opts: status() → { text, tone }; onPagesChanged(pages); onFinish(pages) → Promise; onPasteText(text);
// step() → 'rules' | 'route' (the step to open at); onStep(step) when the crew moves on (or starts over);
// restore() → Promise<saved pages>; takeShared() → Promise<File[]>; ticks: [[key, label]] shown under the status,
// tickState() → { key: bool }, onTick(key, on) (who may read in the cloud: app/policy.js).
export function mountScan(container, opts) {
  const { onPagesChanged = () => {}, onFinish = async () => {}, onPasteText = () => {}, status = () => ({ text: '', tone: 'info' }) } = opts;
  let pages = [];
  let pasteText = '', note = '', finishing = false, destroyed = false;
  let step = opts.step?.() === 'route' ? 'route' : 'rules';   // which pages are coming in now

  const root = h('div', { class: 'screen scan' });
  container.appendChild(root);
  const pickInput = h('input', { type: 'file', accept: 'image/*,application/pdf,.pdf,.heic,.heif', multiple: true, style: { display: 'none' },
    onchange: (e) => { const fs = [...e.target.files]; e.target.value = ''; addFiles(fs, 'photo'); } });
  function toRoute() { step = 'route'; opts.onStep?.('route'); render(); }

  // A small picture for the list (the whole photo stays for reading and the Verify crops).
  async function look(file) {
    const bmp = await createImageBitmap(file);
    const w = bmp.width, hh = bmp.height, s = 220 / Math.max(w, hh);
    const c = document.createElement('canvas');
    c.width = Math.round(w * s); c.height = Math.round(hh * s);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close?.();
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.7));
    return { w, h: hh, thumb: URL.createObjectURL(blob) };
  }
  async function entry(file, from, extra = {}) {
    const p = { id: nextId++, page: 0, file, from, url: URL.createObjectURL(file), thumb: null, state: 'waiting', message: '', kind: null, rows: null, bad: null, pdfText: null, role: step, addedAt: Date.now(), ...extra };
    try { Object.assign(p, await look(file)); } catch {
      p.bad = HEIC.test(file.name || '') || /hei[cf]/i.test(file.type || '')
        ? 'This photo is in HEIC format, which the app can’t open. In the Camera app: Settings → turn off “High efficiency pictures”. Or use the app’s own 📷 Scan button.'
        : 'This file can’t be opened as a photo.';
      p.state = 'failed'; p.message = p.bad;
    }
    return p;
  }
  // A PDF becomes one page per sheet: a picture of it, plus its own text when it has some (read exactly).
  async function pdfPages(file, role) {
    const { loadPdf, pageHasText } = await import('../app/pdfimport.js');
    const { pdfLines, packLines } = await import('../core/pagetext.js');
    const doc = await loadPdf(file), out = [], base = (file.name || 'document').replace(/\.pdf$/i, '');
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        note = `Opening ${file.name || 'the PDF'}: page ${i} of ${doc.numPages}…`; render();
        const pg = await doc.getPage(i), blob = await doc.renderPage(i);
        const img = new File([blob], `${base} p${i}.jpg`, { type: 'image/jpeg', lastModified: (file.lastModified || Date.now()) + i });
        const pdfText = pageHasText(pg.items) ? { width: pg.width, height: pg.height, packed: packLines(pdfLines(pg.items)) } : null;
        out.push(await entry(img, 'pdf', { pdfText, role }));
      }
    } finally { doc.destroy(); }
    return out;
  }
  async function addFiles(files, from, role = step) {
    if (!files.length) return;
    if (from !== 'camera') files = files.slice().sort((a, b) => (a.lastModified || 0) - (b.lastModified || 0));   // shooting order
    for (const f of files) {
      let add;
      try { add = /pdf/i.test(f.type) || /\.pdf$/i.test(f.name || '') ? await pdfPages(f, role) : [await entry(f, from, { role })]; }
      catch (e) { note = `Couldn’t open ${f.name || 'that file'}: ${e.message || e}`; render(); continue; }
      if (destroyed) { add.forEach(drop); return; }
      pages.push(...add);
      changed();
    }
    note = ''; render();
  }
  function drop(p) { URL.revokeObjectURL(p.url); if (p.thumb) URL.revokeObjectURL(p.thumb); }
  function changed() { pages.forEach((p, i) => { p.page = i + 1; }); render(); onPagesChanged(pages.slice()); }
  function move(i, d) { const j = i + d; if (j < 0 || j >= pages.length) return; [pages[i], pages[j]] = [pages[j], pages[i]]; changed(); }
  function remove(i) { drop(pages[i]); pages.splice(i, 1); changed(); }
  async function replace(p, file) {
    const fresh = await entry(file, 'camera', { role: p.role });
    const i = pages.indexOf(p);
    if (i < 0 || destroyed) { drop(fresh); return; }
    drop(p); pages[i] = fresh; changed();
  }
  async function scanner(retake = null) {
    const role = step;   // a page scanned now belongs to this step, even if the crew moves on meanwhile
    const { openScanner } = await import('./camera.js');
    openScanner({ firstPage: pages.length + 1, retake: retake?.page ?? null,
      onPage: (file) => (retake ? replace(retake, file) : addFiles([file], 'camera', role)) });
  }
  async function finish() {
    if (finishing || !pages.some((p) => !p.bad)) return;
    finishing = true; render();
    try { await onFinish(pages.slice()); } finally { finishing = false; if (!destroyed) render(); }
  }

  // ---- screen ----
  function card(p, i) {
    const st = p.bad ? 'failed' : p.state;
    const line = st === 'done' ? `✓ ${KIND[p.kind] || 'Read'}${p.rows != null ? ` · ${p.rows} rows` : ''}`
      : st === 'reading' ? `Reading${p.message ? `: ${p.message}` : '…'}` : st === 'failed' ? `⚠ ${p.bad || `Not read: ${p.message}`}` : `Waiting${p.message ? ` ${p.message}` : ''}`;
    return h('div', { class: `pc pc-${st}` },
      p.thumb ? h('img', { src: p.thumb, alt: `Page ${p.page}` }) : h('div', { class: 'pc-noimg' }, '?'),
      h('div', { class: 'pc-body' },
        h('b', { class: 'pc-n' }, `Page ${p.page}`), h('span', { class: 'muted' }, `${p.role === 'rules' ? ' · Rules' : ' · Route'}${p.from === 'pdf' ? ' · PDF' : ''}`),
        h('div', { class: 'pc-st' }, line),
        h('div', { class: 'pc-btns' },
          h('button', { 'aria-label': 'Move up', disabled: i === 0, onclick: () => move(i, -1) }, '▲'),
          h('button', { 'aria-label': 'Move down', disabled: i === pages.length - 1, onclick: () => move(i, 1) }, '▼'),
          p.from !== 'pdf' ? h('button', { onclick: () => scanner(p) }, 'Retake') : null,
          h('button', { class: 'btn-watch', 'aria-label': `Remove page ${p.page}`, onclick: () => remove(i) }, '✕'))));
  }
  // Only the status and the pages are redrawn as pages come and get read; the typed text stays put.
  const statusEl = h('div', { class: 'badge' }), ticksEl = h('div'), stepEl = h('div'), noteEl = h('div', { class: 'muted', style: { marginTop: '8px' } }), pagesBox = h('div');
  // The step's heading and buttons: 1 · the rules pages (or none), then 2 · the route pages.
  function renderStep() {
    const rules = pages.filter((p) => !p.bad && p.role === 'rules').length;
    const add = (what) => h('div', { class: 'row', style: { marginTop: '10px' } },
      h('button', { class: 'btn-primary grow', onclick: () => scanner() }, `📷 Scan ${what}`),
      h('button', { class: 'grow', onclick: () => pickInput.click() }, 'Pick photos or PDF'));
    if (step === 'rules') {
      clear(stepEl).append(h('h2', { style: { marginTop: '12px' } }, '1 · The rules pages (GIs)'),
        h('div', { class: 'muted' }, 'The general instructions first. Claude reads the route pages only after these, in case they ban phones or outside help.'),
        add('rules pages'),
        h('div', { class: 'row', style: { marginTop: '10px' } }, rules
          ? h('button', { class: 'btn-info grow', onclick: toRoute }, `Next: the route pages (${rules} rules page${rules > 1 ? 's' : ''} in) →`)
          : h('button', { class: 'grow', onclick: toRoute }, 'No rules pages: go to the route pages')));
    } else {
      clear(stepEl).append(h('h2', { style: { marginTop: '12px' } }, '2 · The route pages'),
        h('div', { class: 'muted' }, rules ? `${rules} rules page${rules > 1 ? 's' : ''} in.` : 'No rules pages.'),
        add('route pages'));
    }
  }
  const ta = h('textarea', { class: 'mono', placeholder: 'Paste or type the route instructions, one per line', 'aria-label': 'Instructions text' });
  ta.addEventListener('input', () => { pasteText = ta.value; });
  root.append(
    h('div', { class: 'panel' },
      h('h1', null, 'Add the instruction pages'),
      statusEl, ticksEl, stepEl,
      h('div', { class: 'tip' }, 'Scan keeps the camera open: one tap per page. Or, in Gallery, My Files or Drive, select the pages and Share → Rally Computer. Order within a step doesn’t matter much: the instruction numbers put the rows in order.'),
      noteEl),
    pagesBox,
    h('details', { class: 'panel' },
      h('summary', { style: { minHeight: '44px', cursor: 'pointer', display: 'flex', alignItems: 'center' } }, 'Type or paste instructions'),
      ta,
      h('div', { style: { marginTop: '10px' } }, h('button', { class: 'btn-info', onclick: () => { if (pasteText.trim()) onPasteText(pasteText); } }, 'Use this text'))),
    h('div', { class: 'panel' },
      h('b', null, 'Practice route near the start'),
      h('div', { class: 'muted', style: { margin: '4px 0 10px' } }, 'About 11 miles from the end of Gateway Avenue (Burger King, I-90 and Route 7): an odometer check and three segments. Your real instructions replace it.'),
      h('button', { class: 'btn-info', onclick: () => onPasteText(PRACTICE_TEXT) }, 'Load the practice route')),
    pickInput);

  function render() {
    if (destroyed) return;
    const s = status();
    statusEl.className = `badge ${s.tone}`; statusEl.textContent = s.text;
    const ticked = opts.tickState?.() || {};
    clear(ticksEl).append(...(opts.ticks || []).map(([k, label]) => h('label', { class: 'row', style: { gap: '8px', marginTop: '6px' } },
      h('input', { type: 'checkbox', checked: !!ticked[k], onchange: (e) => opts.onTick?.(k, e.target.checked) }), label)));
    renderStep();
    noteEl.textContent = note; noteEl.hidden = !note;
    clear(pagesBox);
    if (!pages.length) return;
    const ok = pages.filter((p) => !p.bad), n = (st) => ok.filter((p) => p.state === st).length;
    const done = n('done'), reading = n('reading') + n('waiting'), failed = pages.length - done - reading;
    pagesBox.append(h('div', { class: 'panel' },
      h('h2', null, `${pages.length} page${pages.length > 1 ? 's' : ''}`),
      h('div', { class: 'pg-line' }, [`${done} read`, reading ? `${reading} reading` : null, failed ? `${failed} need attention` : null].filter(Boolean).join(' · ')),
      h('div', { class: 'bar', style: { margin: '8px 0 12px' } }, h('i', { style: { width: `${ok.length ? (done / ok.length) * 100 : 0}%` } })),
      h('button', { class: 'btn-primary', style: { width: '100%' }, disabled: finishing || !ok.length, onclick: finish },
        finishing ? (reading ? `Waiting for ${reading} page${reading > 1 ? 's' : ''}…` : 'Putting the instructions together…') : 'Done: check the instructions'),
      h('div', { class: 'pc-grid' }, pages.map(card)),
      h('div', { style: { marginTop: '10px' } }, h('button', { class: 'btn-watch', onclick: () => { if (confirm('Remove every page and start over?')) { pages.forEach(drop); pages = []; step = 'rules'; opts.onStep?.('rules'); changed(); } } }, 'Start over'))));
  }

  render();
  // Pages kept from before (a reload), then anything shared in from another app.
  (async () => {
    const saved = await (opts.restore?.() ?? []);
    for (const s of saved) {
      if (destroyed) return;
      const p = await entry(s.file, s.from, { pdfText: s.pdfText ?? null, id: s.id, role: s.role === 'rules' ? 'rules' : 'route', addedAt: s.at ?? null });
      pages.push(p);
    }
    if (saved.length) changed();
    const shared = await (opts.takeShared?.() ?? []);
    if (shared.length) addFiles(shared, 'share');
  })();

  return {
    // From the reader: { id, state, message, kind, rows } for one page.
    page(e) {
      const p = e && pages.find((x) => x.id === e.id);
      if (!p) return;
      const moved = e.role && e.role !== p.role;   // the tablet found route instructions among the rules pages
      if (!moved && p.state === e.state && p.message === (e.message ?? '') && e.state !== 'done') return;
      Object.assign(p, { state: e.state, message: e.message ?? '', kind: e.kind ?? p.kind, rows: e.rows ?? p.rows, role: e.role ?? p.role });
      if (moved) changed(); else render();
    },
    refresh: render,
    // A message for the crew from the reader (a page read on the tablet instead, the GIs' ban).
    note(text) { note = text; render(); },
    destroy() { destroyed = true; pages.forEach(drop); root.remove(); },
  };
}
