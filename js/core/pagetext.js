// Instruction rows from the words on a page, read on the tablet: OCR words from a photo, or the text runs
// of a PDF. A route page is a table: each instruction starts with its number at the left, maybe a mileage,
// then the words; a wrapped instruction goes on under its own words. Everything else on the page (titles,
// column headings, page numbers) is set aside, so it can't run into an instruction.
// Pure logic: no DOM, importable from Node tests.

import { splitMargin, parseLine, standingStart } from './parser.js';

const median = (xs) => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };

// PDF text runs ({ str, x, y, w, h }, y = top) → words, each run's width shared out by character position.
export function wordsFromRuns(items) {
  const out = [];
  for (const it of items) {
    const str = String(it.str ?? ''), n = str.length || 1;
    for (const m of str.matchAll(/\S+/g)) {
      out.push({ str: m[0], x0: it.x + it.w * (m.index / n), x1: it.x + it.w * ((m.index + m[0].length) / n), y0: it.y, y1: it.y + it.h, conf: 100 });
    }
  }
  return out;
}

// A PDF page's text runs → printed lines. Runs on one printed row share a baseline, so they're grouped by
// height alone; a run's width (from a stand-in font, often too wide) is cut at the next run on the row.
export function pdfLines(items) {
  const runs = items.filter((it) => String(it.str ?? '').trim()).map((it) => ({ ...it, cy: it.y + it.h / 2 }));
  const H = median(runs.map((r) => r.h)) || 1;
  runs.sort((a, b) => a.cy - b.cy || a.x - b.x);
  const lines = [];
  for (const r of runs) {
    const ln = lines.find((l) => Math.abs(l.cy - r.cy) <= H * 0.5);
    if (ln) ln.runs.push(r); else lines.push({ cy: r.cy, runs: [r] });
  }
  return lines.sort((a, b) => a.cy - b.cy).map((l) => {
    l.runs.sort((a, b) => a.x - b.x);
    return { words: l.runs.flatMap((r, i) => wordsFromRuns([{ ...r, w: i + 1 < l.runs.length ? Math.max(1, Math.min(r.w, l.runs[i + 1].x - r.x)) : r.w }])) };
  });
}

// Words ({ str, x0, y0, x1, y1, conf }) → printed lines, top to bottom, words left to right. A word joins
// the line whose middle it shares (within half a text height) unless it overlaps a word already on it.
export function groupLines(words) {
  const ws = words.filter((w) => String(w.str ?? '').trim()).map((w) => ({ ...w, cy: (w.y0 + w.y1) / 2 }));
  const H = median(ws.map((w) => w.y1 - w.y0)) || 1;
  ws.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
  const lines = [];
  for (const w of ws) {
    const ln = lines.find((l) => Math.abs(l.cy - w.cy) <= H * 0.5 && !l.words.some((o) => w.x0 < o.x1 - 1 && o.x0 < w.x1 - 1));
    if (ln) { ln.words.push(w); ln.cy += (w.cy - ln.cy) / ln.words.length; } else lines.push({ cy: w.cy, words: [w] });
  }
  for (const l of lines) l.words.sort((a, b) => a.x0 - b.x0);
  return lines.sort((a, b) => a.cy - b.cy).map((l) => ({ words: l.words }));
}

const PAGE_NO = /^(?:page\s*\d+(?:\s*(?:of|\/)\s*\d+)?|-?\s*\d{1,3}\s*-?|\d{1,3}\s*(?:of|\/)\s*\d{1,3})$/i;
const RALLY_WORD = /\b(?:CAST|PAUSE|GAIN|ZONE|ODO|ODOMETER|CHECKPOINT|CONTROL|RESTART|ONTO|STOP|YIELD|SIGNAL)\b/i;
const NEEDS_NUMBER = /\b(?:CAST|PAUSE|GAIN|SL|LIMIT|ALLOW)\s*$/i;

function lineOf(ln) {
  const ws = ln.words.filter((w) => String(w.str).trim());
  const text = ws.map((w) => w.str).join(' ');
  const m = splitMargin(text);
  const used = text.split(/\s+/).length - (m.body ? m.body.split(/\s+/).length : 0);   // number and mileage tokens
  return { ws, text, m, used,
    x0: Math.min(...ws.map((w) => w.x0)), x1: Math.max(...ws.map((w) => w.x1)),
    y0: Math.min(...ws.map((w) => w.y0)), y1: Math.max(...ws.map((w) => w.y1)),
    conf: Math.min(...ws.map((w) => (Number.isFinite(w.conf) ? w.conf : 100))) };
}

// One page's lines → { kind: 'route' | 'general' | 'other', rows: [{ text, conf, box }], other: [line text] }.
// box = [x0, y0, x1, y1] around the row's words, in the words' units.
export function pageRows(lines) {
  const L = lines.map(lineOf).filter((l) => l.ws.length);
  const numberedLike = (l) => (l.m.n !== null || (l.m.om !== null && /^\(?\d/.test(l.text))) && l.m.body.trim() !== '';
  const bodyAt = (l) => l.ws[Math.min(l.used, l.ws.length - 1)].x0;
  const cand = L.filter(numberedLike), withOm = cand.filter((l) => l.m.om !== null);
  const H = median(cand.flatMap((l) => l.ws.map((w) => w.y1 - w.y0))) ?? median(L.flatMap((l) => l.ws.map((w) => w.y1 - w.y0))) ?? 1;
  // The instructions' words line up in their own column (rows with a mileage show where); a numbered note
  // whose words start right after its number ("1. Tablet: Home …") is not an instruction.
  const bodyX = median((withOm.length >= 3 ? withOm : cand).map(bodyAt));
  const starts = (l) => numberedLike(l) && (bodyX === null || bodyAt(l) >= bodyX - H * 1.5);
  const numbered = L.filter(starts);
  const gaps = [];
  for (let i = 1; i < numbered.length; i++) gaps.push(numbered[i].y0 - numbered[i - 1].y1);
  const rowGap = Math.max(H * 0.3, median(gaps) ?? H);
  const rows = [], other = [];
  let cur = null, last = null;
  for (const l of L) {
    if (starts(l)) {
      cur = { text: l.text, conf: l.conf, box: [l.x0, l.y0, l.x1, l.y1] };
      rows.push(cur); last = l; continue;
    }
    // A wrapped instruction: just under the row, starting in the instruction column. A lone number there is a
    // page number, unless the row stops on a word that needs one ("… CAST" / "26").
    const under = cur && last && l.y0 - last.y1 <= Math.max(rowGap * 1.3, H * 0.9);
    const inBody = bodyX !== null && l.x0 >= bodyX - H * 0.8;
    const pageNo = PAGE_NO.test(l.text.trim()) && !(cur && NEEDS_NUMBER.test(cur.text));
    if (under && inBody && !pageNo) {
      cur.text += ' ' + l.text; cur.conf = Math.min(cur.conf, l.conf);
      cur.box = [Math.min(cur.box[0], l.x0), cur.box[1], Math.max(cur.box[2], l.x1), Math.max(cur.box[3], l.y1)];
      last = l; continue;
    }
    other.push(l.text);
    if (cur) last = null;   // anything else in between ends the row
  }
  const looksLikeRoute = rows.filter((r) => { const m = splitMargin(r.text); return m.om !== null || RALLY_WORD.test(m.body) || parseLine(r.text).action !== 'note'; }).length;
  const chars = L.reduce((s, l) => s + l.text.length, 0);
  const kind = rows.length >= 3 && looksLikeRoute >= rows.length * 0.6 ? 'route' : chars >= 200 ? 'general' : 'other';
  return kind === 'route' ? { kind, rows, other } : { kind, rows: [], other: L.map((l) => l.text), standing: kind === 'general' ? standingOf(L, H) : [] };
}

// Lettered special instructions on a page of rules: each runs on to the end of its paragraph, so the heading and
// paragraphs after it ("CHECKPOINTS", "Open controls are…") don't join it.
function standingOf(L, H) {
  const out = [];
  let cur = null, prev = null;
  for (const l of L) {
    const t = l.text.trim(), st = standingStart(t);
    const heading = t.length <= 40 && /[A-Z]{3}/.test(t) && t === t.toUpperCase();
    if (st) out.push(cur = st);
    else if (cur && prev && l.y0 - prev.y1 < H * 1.1 && !heading) cur.text += ' ' + t;
    else cur = null;
    prev = l;
  }
  return out;
}

// A row read with less than this OCR certainty (Tesseract's 0–100 word confidence) goes to "review first".
// On the test packet no wrong row read above 79 (tools/ocr/eval_packet.mjs).
export const OCR_SURE = 90;

// Typewriter letters the reader takes for others, fixed only where the next word makes them certain: an
// instruction never starts with "1 at" or "S$ thru". The row stays in "review first" (it read unsure).
const AFTER_DIR = /^(?:at|onto|on|after|before|opposite|past|to|thru|through|into|in|then)$/i;
export function ocrFix(text) {
  const t = text.replace(/\s+/g, ' ').trim(), m = splitMargin(t), at = m.body ? t.indexOf(m.body) : -1;
  if (at < 0) return t;
  const w = m.body.split(' ');
  if (w.length > 1 && AFTER_DIR.test(w[1])) {
    if (/^(?:1|I|l|\||IL|1L|lL|\|L)[.,]?$/.test(w[0])) w[0] = 'L';
    else if (/^(?:S\$|Ss|\$|5|§)$/.test(w[0])) w[0] = 'S';
  }
  return (t.slice(0, at) + w.join(' ') + t.slice(at + m.body.length)).replace(/[»«]/g, '"');
}

// OCR lines kept small for storage: [[str, x0, y0, x1, y1, conf], …] per line.
export const packLines = (lines) => lines.map((l) => l.words.map((w) => [w.str, Math.round(w.x0), Math.round(w.y0), Math.round(w.x1), Math.round(w.y1), Math.round(w.conf ?? 100)]));
export const unpackLines = (packed) => (packed || []).map((ws) => ({ words: ws.map(([str, x0, y0, x1, y1, conf]) => ({ str, x0, y0, x1, y1, conf })) }));

// A box found on a photo read turned `turn` quarter turns clockwise, back on the photo as it is ([x, y, w, h], 0–1).
export function unturn([bx, by, bw, bh], turn = 0) {
  if (turn === 1) return [by, 1 - bx - bw, bh, bw];
  if (turn === 3) return [1 - by - bh, bx, bh, bw];
  if (turn === 2) return [1 - bx - bw, 1 - by - bh, bw, bh];
  return [bx, by, bw, bh];
}

// Pages read on the tablet → the same shape as the cloud reader's result (core/extract.js extractPages).
// pages: [{ page, width, height, lines, ocr, turn }] in page order (width/height in the lines' units, for the
// photo crop; ocr: the words came from a photo, not a PDF's own text; turn: how the photo was turned to read).
export function assemblePages(pages, { sure = OCR_SURE } = {}) {
  const instructions = [], standing = [], pageFlags = [], pageKinds = {}, pageRowCounts = {}, firstPageOf = new Map();
  let prevN = null;
  for (const p of pages) {
    const { kind, rows, standing: si = [] } = pageRows(p.lines || []);
    pageKinds[p.page] = kind;
    if (kind !== 'route') { standing.push(...si); continue; }   // lettered instructions on a rules page count all along
    pageRowCounts[p.page] = rows.length;
    const dup = [];
    for (const r of rows) {
      const ins = parseLine(p.ocr ? ocrFix(r.text) : r.text, { prevN });
      prevN = ins.n ?? prevN;
      if (ins.n !== null && firstPageOf.has(ins.n)) { dup.push(ins.n); continue; }
      if (ins.n !== null) firstPageOf.set(ins.n, p.page);
      const [x0, y0, x1, y1] = r.box, W = p.width || 1, Hh = p.height || 1;
      ins.src = { page: p.page, bbox: unturn([x0 / W, y0 / Hh, (x1 - x0) / W, (y1 - y0) / Hh], p.turn || 0), ocr: Math.round(r.conf), ...(p.ocr ? {} : { exact: true }) };   // exact: a PDF's own text
      if (r.conf < sure) ins.confidence = Math.min(ins.confidence, Math.max(0.3, r.conf / 100) * 0.95);
      instructions.push(ins);
    }
    if (dup.length) pageFlags.push({ n: null, severity: 'watch', kind: 'TRANSCRIPTION', message: `Page ${p.page} repeats instruction${dup.length > 1 ? 's' : ''} ${dup[0]}${dup.length > 1 ? `–${dup[dup.length - 1]}` : ''}: the same page twice? The first reading is kept.` });
  }
  instructions.sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
  // Numbers that skip: a row the reader missed (or a page not taken).
  for (let i = 1; i < instructions.length; i++) {
    const a = instructions[i - 1].n, b = instructions[i].n;
    if (a !== null && b !== null && b > a + 1) pageFlags.push({ n: b, severity: 'danger', kind: 'TRANSCRIPTION', message: `No instruction ${a + 1}${b > a + 2 ? `–${b - 1}` : ''} was read: a missed line or a missing page` });
  }
  const seen = new Set();
  const uniq = standing.filter((s) => { const k = `${s.label}|${s.text}`; if (seen.has(k)) return false; seen.add(k); return true; });
  instructions.standing = uniq;
  return { instructions, standing: uniq, pageKinds, pageRowCounts, pageFlags };
}
