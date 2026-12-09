// Quick quality checks for a page photo, plus the rotation rule for ImageCapture photos. Pure: no DOM.
// checkPhoto expects a copy downscaled to a long edge of about 640 px (the thresholds were calibrated there).
// Calibration: tools/photocheck/ (22 good phone photos of printed pages vs blurred, darkened and cropped copies).

export const MIN_SHARPNESS = 0.38;   // good photos 0.49–0.61; Gaussian blur sigma 2 (full size) ≤ 0.35; sigma 3 ≤ 0.23
export const MIN_BRIGHTNESS = 125;   // paper brightness 0–255; good photos ~234, darkened to 35% ~82
const BLOCK = 8;                     // px; blocks of this size are scored for focus
const BAND = 0.03;                   // outer share of the frame (short edge) that counts as "touching the edge"
const MIN_TEXT_BLOCKS = 30;          // fewer than this: nothing to judge focus on
const DARK = 0.8, BRIGHT = 0.9;      // stroke pixels vs the paper level nearby
const MIN_CUT_RUNS = 1;              // text-like strokes needed in an edge band to call that side cut

export function rotationFor(photoW, photoH, previewW, previewH) {
  const photoPortrait = photoH > photoW, previewPortrait = previewH > previewW;
  return photoPortrait === previewPortrait ? 0 : 90;   // 90 = clockwise
}

function luminance({ data, width, height }) {
  const n = width * height, l = new Float32Array(n);
  for (let i = 0; i < n; i++) l[i] = 0.299 * data[4 * i] + 0.587 * data[4 * i + 1] + 0.114 * data[4 * i + 2];
  return l;
}

function percentile(l, p) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < l.length; i++) hist[Math.min(255, Math.round(l[i]))]++;
  let need = l.length * p, acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= need) return v; }
  return 255;
}

// Focus: in blocks that hold text (strong contrast on paper), the Laplacian's strength relative to
// the block's own contrast. Dividing by contrast means dim or glary lighting doesn't change it.
function sharpnessOf(l, w, h, paper) {
  const bx = Math.floor(w / BLOCK), by = Math.floor(h / BLOCK);
  let sum = 0, count = 0;
  for (let j = 0; j < by; j++) for (let i = 0; i < bx; i++) {
    let mn = 1e9, mx = -1e9;
    for (let y = j * BLOCK; y < (j + 1) * BLOCK; y++) for (let x = i * BLOCK; x < (i + 1) * BLOCK; x++) {
      const v = l[y * w + x]; if (v < mn) mn = v; if (v > mx) mx = v;
    }
    const contrast = mx - mn;
    if (contrast < 0.2 * paper || mx < 0.6 * paper) continue;
    let s2 = 0, c = 0;
    for (let y = j * BLOCK + 1; y < (j + 1) * BLOCK - 1; y++) for (let x = i * BLOCK + 1; x < (i + 1) * BLOCK - 1; x++) {
      const p = y * w + x, lap = l[p - 1] + l[p + 1] + l[p - w] + l[p + w] - 4 * l[p];
      s2 += lap * lap; c++;
    }
    sum += Math.sqrt(s2 / c) / contrast; count++;
  }
  return count < MIN_TEXT_BLOCKS ? null : sum / count;
}

// Count short dark strokes (text) with paper on both sides along one profile line. Each sample is judged
// against the brightest sample nearby, so uneven lighting across the page doesn't matter.
function strokeRuns(profile, paper) {
  const n = profile.length, win = Math.round(n * 0.06), maxLen = Math.max(3, n * 0.04);
  let runs = 0, seenBright = false, start = -1;
  for (let i = 0; i < n; i++) {
    let local = 0;
    for (let k = Math.max(0, i - win); k <= Math.min(n - 1, i + win); k++) if (profile[k] > local) local = profile[k];
    if (local < 0.5 * paper) { start = -1; continue; }   // table, not paper
    const r = profile[i] / local;
    if (r < DARK) { if (start < 0) start = i; }
    else if (r > BRIGHT) {
      if (start >= 0 && seenBright && i - start <= maxLen) runs++;
      start = -1; seenBright = true;
    } else start = -1;   // grey in the middle of a run: not a clean stroke
  }
  return runs;
}

// A dark table at the frame edge has no strokes on paper, so only text cut by the frame counts.
function cutSidesOf(l, w, h, paper) {
  const b = Math.max(4, Math.round(BAND * Math.min(w, h)));
  const sides = [];
  const rows = (x0) => { const p = new Float32Array(h); for (let y = 0; y < h; y++) { let m = 255; for (let x = x0; x < x0 + b; x++) m = Math.min(m, l[y * w + x]); p[y] = m; } return p; };
  const cols = (y0) => { const p = new Float32Array(w); for (let x = 0; x < w; x++) { let m = 255; for (let y = y0; y < y0 + b; y++) m = Math.min(m, l[y * w + x]); p[x] = m; } return p; };
  const tests = { left: rows(0), right: rows(w - b), top: cols(0), bottom: cols(h - b) };
  for (const [side, profile] of Object.entries(tests)) if (strokeRuns(profile, paper) >= MIN_CUT_RUNS) sides.push(side);
  return sides;
}

const MESSAGES = {
  blurry: 'Blurry: hold the tablet still and take it again.',
  dark: 'Too dark: turn on more light or the torch.',
  cut: 'Part of the page looks cut off: move back so the whole page fits.',
};

export function checkPhoto({ data, width, height }) {
  const l = luminance({ data, width, height });
  const brightness = percentile(l, 0.9);
  const sharpness = sharpnessOf(l, width, height, Math.max(brightness, 1));
  const cutSides = cutSidesOf(l, width, height, Math.max(brightness, 1));
  const problems = [];
  if (brightness < MIN_BRIGHTNESS) problems.push('dark');
  if (sharpness != null && sharpness < MIN_SHARPNESS) problems.push('blurry');
  if (cutSides.length) problems.push('cut');
  // In the dark, sharpness is unreliable, so say "dark" first; then cut (hard to fix later), then blur.
  const order = ['dark', 'cut', 'blurry'];
  const first = order.find((p) => problems.includes(p));
  return { ok: !problems.length, problems, message: first ? MESSAGES[first] : '', sharpness, brightness, cutSides };
}
