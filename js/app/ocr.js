// On-tablet reading: text recognition (Tesseract) on the tablet, for when cloud reading isn't allowed. Each
// photo is brought to a standard size and made black and white against its own surroundings (so a shadow or
// grey paper doesn't swallow the ink), then read line by line; core/pagetext.js turns the lines into rows.
// Its files (about 7 MB) come from the app's own site the first time it's used, at import (Wi-Fi), so the
// app's offline copy stays small. Settings measured on the 22-page test packet (tools/ocr/eval_packet.mjs,
// "b15o30"): every instruction found, every mileage right, every wrong row sent to "review first".

const BASE = new URL('../../vendor/tesseract@7.0.0/', import.meta.url).href;
const LONG = 3550, WIN = 61, OFF = 30;   // long edge (px), local-average box (px), ink darker than it by

let workerP = null, tell = null, chain = Promise.resolve();

function worker() {
  workerP ??= (async () => {
    const { default: T } = await import(BASE + 'tesseract.esm.min.js');
    const w = await T.createWorker('eng', 1 /* LSTM only */, { workerPath: BASE + 'worker.min.js', corePath: BASE + 'core',
      langPath: BASE + 'lang', gzip: true, workerBlobURL: false, logger: (m) => tell?.(m) });
    await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1' });
    return w;
  })();
  workerP.catch(() => { workerP = null; });   // a failed download is tried again next time
  return workerP;
}

// Black where a pixel is darker than the average of the win×win box around it by `off`, else white (edges
// repeat). In place on RGBA data; two passes of running sums, so it's quick at 10 million pixels.
export function binarize(img, win = WIN, off = OFF) {
  const { data, width: w, height: h } = img, r = win >> 1, n = win * win;
  const g = new Float32Array(w * h), hs = new Float32Array(w * h), col = new Float64Array(w);
  for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = data[j] * 0.299 + data[j + 1] * 0.587 + data[j + 2] * 0.114;
  const cx = (x) => (x < 0 ? 0 : x >= w ? w - 1 : x), cy = (y) => (y < 0 ? 0 : y >= h ? h - 1 : y);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let s = 0;
    for (let x = -r; x <= r; x++) s += g[row + cx(x)];
    for (let x = 0; x < w; x++) { hs[row + x] = s; s += g[row + cx(x + r + 1)] - g[row + cx(x - r)]; }
  }
  for (let y = -r; y <= r; y++) { const row = cy(y) * w; for (let x = 0; x < w; x++) col[x] += hs[row + x]; }
  for (let y = 0; y < h; y++) {
    for (let x = 0, i = y * w; x < w; x++, i++) {
      const v = g[i] < col[x] / n - off ? 0 : 255, j = i * 4;
      data[j] = data[j + 1] = data[j + 2] = v; data[j + 3] = 255;
    }
    const add = cy(y + r + 1) * w, sub = cy(y - r) * w;
    for (let x = 0; x < w; x++) col[x] += hs[add + x] - hs[sub + x];
  }
  return img;
}

// The photo at the reading size, turned `turn` quarter turns clockwise, in black and white (a PNG blob).
async function prepare(file, turn) {
  const bmp = await createImageBitmap(file);
  const s = LONG / Math.max(bmp.width, bmp.height), w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const c = document.createElement('canvas');
  [c.width, c.height] = turn % 2 ? [h, w] : [w, h];
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.translate(c.width / 2, c.height / 2); g.rotate((turn * Math.PI) / 2); g.drawImage(bmp, -w / 2, -h / 2, w, h);
  bmp.close?.();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.putImageData(binarize(g.getImageData(0, 0, c.width, c.height)), 0, 0);
  const blob = await new Promise((res) => c.toBlob(res, 'image/png')), size = { width: c.width, height: c.height };
  c.width = c.height = 0;   // let the memory go now, not at the next garbage collection
  return { blob, ...size };
}

const linesOf = (data) => (data.blocks || []).flatMap((b) => b.paragraphs.flatMap((p) => p.lines.map((l) => ({
  words: l.words.map((x) => ({ str: x.text, x0: x.bbox.x0, y0: x.bbox.y0, x1: x.bbox.x1, y1: x.bbox.y1, conf: x.confidence })) }))));

// Read one page photo → { width, height, lines, turn } (lines in the read image's pixels; turn: quarter turns
// clockwise it needed). A page photographed sideways or upside down reads as nonsense: then the other ways
// round are tried and the one with the most sure words kept. One page at a time (one reader, ~100 MB).
export function readPhoto(file, { onProgress = () => {} } = {}) {
  const job = chain.then(async () => {
    const w = await worker();
    let best = null;
    for (const turn of [0, 1, 3, 2]) {
      const pic = await prepare(file, turn);
      tell = (m) => { if (m.status === 'recognizing text') onProgress(m.progress); };
      const { data } = await w.recognize(pic.blob, {}, { blocks: true }).finally(() => { tell = null; });
      const lines = linesOf(data), words = lines.flatMap((l) => l.words);
      const sure = words.filter((x) => x.conf >= 60).length;
      if (!best || sure > best.sure) best = { width: pic.width, height: pic.height, lines, turn, sure };
      if (sure >= words.length * 0.6 || words.length < 15) break;   // upright, or not a page of text at all
    }
    return best;
  });
  chain = job.catch(() => {});
  return job;
}

// The tablet's own reading of the number boxes Claude located: a second reader for mileages, CASTs and pause or
// gain amounts (core/selfcheck.js compares). Each box is cut from the photo with a margin, enlarged so the digits
// are about 64 px tall, made black and white, narrowed to the digits nearest its middle (core/numread.js), and read
// as one line of digits and decimal points only. Claude's value is never given to it.
// items: [{ key, box: [x, y, w, h] fractions, kind: 'om' | 'cast' | 'amount' }] -> Map key -> { ok, text, value }.
export function readNumbers(file, items) {
  const job = chain.then(async () => {
    const [{ cutRect, findDigits, parseNumber }, w] = await Promise.all([import('../core/numread.js'), worker()]);
    const bmp = await createImageBitmap(file), out = new Map();
    const c = document.createElement('canvas'), g = c.getContext('2d', { willReadFrequently: true });
    try {
      await w.setParameters({ tessedit_pageseg_mode: '7', tessedit_char_whitelist: '0123456789.' });
      for (const it of items) {
        const r = cutRect(bmp.width, bmp.height, it.box);
        if (!r) { out.set(it.key, { ok: false, text: '' }); continue; }
        const s = Math.max(1, Math.min(5, 64 / Math.max(8, r.digitH)));
        c.width = Math.round(r.w * s); c.height = Math.round(r.h * s);
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.imageSmoothingQuality = 'high';
        g.drawImage(bmp, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
        const img = binarize(g.getImageData(0, 0, c.width, c.height), 97, 25), d = findDigits(img);
        if (!d) { out.set(it.key, { ok: false, text: '' }); continue; }
        const t = document.createElement('canvas'); t.width = d.w + 24; t.height = d.h + 24;
        const tg = t.getContext('2d'); tg.fillStyle = '#fff'; tg.fillRect(0, 0, t.width, t.height);
        g.putImageData(img, 0, 0); tg.drawImage(c, d.x, d.y, d.w, d.h, 12, 12, d.w, d.h);
        const { data } = await w.recognize(t);
        const p = parseNumber(data.text, it.kind);
        out.set(it.key, data.confidence < 40 ? { ...p, ok: false } : p);
      }
    } finally {
      await w.setParameters({ tessedit_pageseg_mode: '6', tessedit_char_whitelist: '' }).catch(() => {});
      bmp.close?.(); c.width = c.height = 0;
    }
    return out;
  });
  chain = job.catch(() => {});
  return job;
}

// Whether the reader's files can be fetched (they load on first use; no connection, no on-tablet reading yet).
export async function ensureReader() { await worker(); return true; }
