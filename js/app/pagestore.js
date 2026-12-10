// The instruction pages kept on the tablet (Cache Storage) until the crew starts over: photos taken in the app
// exist nowhere else, and Android may reload the app when another one is opened. The Verify screen's photo
// crops come from here after a reload too.
const CACHE = 'rally-pages-v1';
const KEY = 'rally-pages-meta';   // the page list (order, source, a PDF page's text, rules or route) in localStorage
const STEP = 'rally-pages-step';   // the scan screen's step: 'rules' until the crew moves on to the route pages

const meta = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
const setMeta = (m) => { try { localStorage.setItem(KEY, JSON.stringify(m)); } catch { /* full: the photos are still cached */ } };
const open = () => caches.open(CACHE);

// pages: [{ id, file, from, pdfText, bad, role }] in order. Saves new files, drops the ones no longer listed.
export async function savePages(pages) {
  try {
    const c = await open(), have = new Set((await c.keys()).map((r) => new URL(r.url).pathname.split('/').pop()));
    for (const p of pages) {
      if (!have.has(String(p.id))) {
        await c.put(`pages/${p.id}`, new Response(p.file, { headers: { 'Content-Type': p.file.type || 'application/octet-stream',
          'X-Name': encodeURIComponent(p.file.name || `page-${p.id}`), 'X-Modified': String(p.file.lastModified || Date.now()) } }));
      }
    }
    const keep = new Set(pages.map((p) => String(p.id)));
    for (const id of have) if (!keep.has(id)) await c.delete(`pages/${id}`);
    setMeta(pages.map((p) => ({ id: p.id, from: p.from, pdfText: p.pdfText ?? null, bad: p.bad ?? null, role: p.role ?? null, at: p.addedAt ?? null })));
  } catch (e) { console.warn('pages not saved', e); }
}

// The saved pages, in order: [{ id, file, from, pdfText, bad, role }].
export async function loadPages() {
  try {
    const c = await open(), out = [];
    for (const m of meta()) {
      const res = await c.match(`pages/${m.id}`);
      if (!res) continue;
      const blob = await res.blob();
      out.push({ ...m, file: new File([blob], decodeURIComponent(res.headers.get('X-Name') || `page-${m.id}`), { type: blob.type, lastModified: Number(res.headers.get('X-Modified')) || Date.now() }) });
    }
    return out;
  } catch { return []; }
}

export async function clearPages() { setMeta([]); saveStep('rules'); try { await caches.delete(CACHE); } catch { /* nothing kept */ } }

export function loadStep() { try { return localStorage.getItem(STEP) === 'route' ? 'route' : 'rules'; } catch { return 'rules'; } }
export function saveStep(step) { try { localStorage.setItem(STEP, step); } catch { /* the step is asked again */ } }

// Files shared to the app from Gallery, My Files or Drive (sw.js keeps them until the Read screen takes them).
export async function takeShared() {
  try {
    const c = await caches.open('rally-shared'), out = [];
    for (const req of await c.keys()) {
      const res = await c.match(req), blob = await res.blob();
      out.push(new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'shared'), { type: blob.type, lastModified: Number(res.headers.get('X-Modified')) || Date.now() }));
      await c.delete(req);
    }
    return out.sort((a, b) => a.lastModified - b.lastModified);
  } catch { return []; }
}
