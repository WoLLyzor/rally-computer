// PDF access for importing route instructions: a PDF with real text is read exactly on the tablet (positioned
// text runs, top-left origin, PDF points); a scanned PDF (no text) is rendered page by page to JPEGs for the
// photo reader. pdf.js is big and downloaded over Wi-Fi, so it is imported only when a PDF is opened and is
// deliberately not part of the offline precache.

const PDFJS_URL = new URL('../../vendor/pdfjs@6.5.438/pdf.min.mjs', import.meta.url).href;
const WORKER_URL = new URL('../../vendor/pdfjs@6.5.438/pdf.worker.min.mjs', import.meta.url).href;

export function isPdf(file) {
  return !!file && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name || ''));
}

// True when the runs hold enough characters to be a text page rather than a scan.
export function pageHasText(items) {
  let n = 0;
  for (const it of items || []) { n += String(it.str || '').replace(/\s/g, '').length; if (n >= 20) return true; }
  return false;
}

let loaded = null;
async function browserPdfjs() {
  if (!loaded) loaded = import(PDFJS_URL).then((m) => { m.GlobalWorkerOptions.workerSrc = WORKER_URL; return m; });
  return loaded;
}

async function bytesOf(source) {
  if (source instanceof Uint8Array) return new Uint8Array(source); // pdf.js takes (and detaches) its copy
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
  return new Uint8Array(await source.arrayBuffer());
}

// A text run's box in top-left page coordinates; the viewport transform handles /Rotate.
function toRun(it, vp) {
  const [a, b, c, d, e, f] = it.transform;
  const hu = Math.hypot(a, b) || 1, hv = Math.hypot(c, d) || 1;
  const ux = (a / hu) * it.width, uy = (b / hu) * it.width;
  const vx = (c / hv) * it.height, vy = (d / hv) * it.height;
  const pts = [[e, f], [e + ux, f + uy], [e + vx, f + vy], [e + ux + vx, f + uy + vy]].map(([x, y]) => vp.convertToViewportPoint(x, y));
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { str: it.str, x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

export async function loadPdf(source, { pdfjs = null } = {}) {
  const lib = pdfjs || await browserPdfjs();
  const task = lib.getDocument({ data: await bytesOf(source), useSystemFonts: true });
  const doc = await task.promise;

  async function getPage(i) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = tc.items.filter((it) => typeof it.str === 'string' && it.str.trim()).map((it) => toRun(it, vp));
    page.cleanup();
    return { width: vp.width, height: vp.height, items };
  }

  // Browser only: white-background JPEG whose longer side is maxEdge px.
  async function renderPage(i, { maxEdge = 2576, quality = 0.9 } = {}) {
    const page = await doc.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: maxEdge / Math.max(base.width, base.height) });
    const w = Math.round(viewport.width), h = Math.round(viewport.height);
    const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
    await page.render({ canvasContext: ctx, canvas, viewport }).promise;
    page.cleanup();
    return canvas.convertToBlob ? canvas.convertToBlob({ type: 'image/jpeg', quality })
      : new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('jpeg failed'))), 'image/jpeg', quality));
  }

  return { numPages: doc.numPages, getPage, renderPage, destroy: () => task.destroy() };
}
