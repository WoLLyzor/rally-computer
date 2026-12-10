// The tablet's second reading of the numbers Claude located (mileage, CAST, pause or gain amount): where to cut a
// box out of the photo, how to find the digits inside it, and what the recognizer's text says. Used by app/ocr.js
// readNumbers. Independent of Claude: only the box comes from Claude, never its value.

// The pixel rectangle to cut for a box [x, y, w, h] (fractions of a W×H photo): the box with a margin, since a
// box placed by eye can be a little off.
export function cutRect(W, H, [x, y, w, h], { mx = 0.6, my = 0.5 } = {}) {
  const bw = w * W, bh = h * H, padX = bh * mx + bw * 0.15, padY = bh * my;
  const x0 = Math.max(0, Math.floor(x * W - padX)), y0 = Math.max(0, Math.floor(y * H - padY));
  const x1 = Math.min(W, Math.ceil((x + w) * W + padX)), y1 = Math.min(H, Math.ceil((y + h) * H + padY));
  return x1 - x0 >= 4 && y1 - y0 >= 4 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0, digitH: bh } : null;
}

// In a black-and-white crop (RGBA, ink black): the line of text nearest the crop's middle, and within it the
// group of ink nearest the middle (digits close together; a word further off is left out). Returns { x, y, w, h }
// or null when there's no ink.
export function findDigits({ data, width: w, height: h }, { gap = 0.6 } = {}) {
  const ink = (x, y) => data[(y * w + x) * 4] < 128;
  const rows = new Int32Array(h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (ink(x, y)) rows[y]++;
  // Text lines: runs of rows with ink.
  const bands = [];
  for (let y = 0, s = -1; y <= h; y++) {
    const on = y < h && rows[y] > 0;
    if (on && s < 0) s = y;
    if (!on && s >= 0) { bands.push([s, y - 1]); s = -1; }
  }
  if (!bands.length) return null;
  const mid = h / 2, tall = Math.max(...bands.map(([a, b]) => b - a + 1));
  // The band nearest the middle among those at least a third as tall as the tallest (specks don't count).
  const band = bands.filter(([a, b]) => b - a + 1 >= tall / 3).sort((p, q) => Math.abs((p[0] + p[1]) / 2 - mid) - Math.abs((q[0] + q[1]) / 2 - mid))[0];
  const [y0, y1] = band, bh = y1 - y0 + 1;
  const cols = new Int32Array(w);
  for (let x = 0; x < w; x++) for (let y = y0; y <= y1; y++) if (ink(x, y)) cols[x]++;
  // Groups of columns with ink, split where the gap is wider than `gap` × the line's height.
  const groups = [];
  let gs = -1, last = -1;
  for (let x = 0; x < w; x++) {
    if (!cols[x]) continue;
    if (gs < 0) gs = x;
    else if (x - last - 1 > gap * bh) { groups.push([gs, last]); gs = x; }
    last = x;
  }
  if (gs >= 0) groups.push([gs, last]);
  if (!groups.length) return null;
  const cx = w / 2;
  const g = groups.sort((p, q) => (Math.max(0, p[0] - cx, cx - p[1])) - (Math.max(0, q[0] - cx, cx - q[1])))[0];
  const pad = Math.max(2, Math.round(bh * 0.25));
  const x0 = Math.max(0, g[0] - pad), x1 = Math.min(w - 1, g[1] + pad), ya = Math.max(0, y0 - pad), yb = Math.min(h - 1, y1 + pad);
  return { x: x0, y: ya, w: x1 - x0 + 1, h: yb - ya + 1 };
}

// The recognizer's text (digits and decimal points only) as a number of this kind, or not ok. A mileage always
// has two decimals, so "1247" is 12.47 (a missed point); a CAST is a whole speed.
export function parseNumber(text, kind) {
  const t = String(text ?? '').replace(/[^0-9.]/g, '').replace(/\.{2,}/g, '.').replace(/^\.+|\.+$/g, '');
  if (!t) return { ok: false, text: '' };
  if (kind === 'om') {
    let m = t.match(/^(\d{1,3})\.(\d{2})$/);
    if (!m && /^\d{3,5}$/.test(t)) m = [t, t.slice(0, -2), t.slice(-2)];
    return m ? { ok: true, text: t, value: Number(`${m[1]}.${m[2]}`) } : { ok: false, text: t };
  }
  if (kind === 'cast') {
    const m = t.match(/^(\d{2})$/);
    const v = m ? Number(m[1]) : null;
    return v !== null && v >= 5 && v <= 75 ? { ok: true, text: t, value: v } : { ok: false, text: t };
  }
  const m = t.match(/^\d{1,3}(?:\.\d{1,2})?$/);   // a pause or gain amount as printed ("0.30", "15")
  return m ? { ok: true, text: t, value: Number(t) } : { ok: false, text: t };
}
