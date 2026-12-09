// In-app page scanner: live rear-camera preview, one tap per page, quick quality check on every shot.
import { h } from './dom.js';
import { checkPhoto, rotationFor } from '../core/photocheck.js';

const CHECK_EDGE = 640;   // long edge of the copy handed to checkPhoto (what it was calibrated on)
const JPEG_QUALITY = 0.92;
const STRIP_MAX = 6;

let cssAdded = false;
function ensureCss() {
  if (cssAdded) return;
  cssAdded = true;
  document.head.appendChild(h('link', { rel: 'stylesheet', href: new URL('../../css/camera.css', import.meta.url).href }));
}

const toBlob = (canvas) => new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('no image'))), 'image/jpeg', JPEG_QUALITY));

function errorText(err) {
  switch (err && err.name) {
    case 'NotAllowedError': return 'Camera blocked. In Chrome: ⋮ → Settings → Site settings → Camera, and allow it for this app. Or use Pick photos or PDF.';
    case 'NotFoundError': return 'No camera found.';
    case 'NotReadableError': return 'The camera is busy in another app: close it and try again.';
    default: return 'The camera could not start. Close this and try again, or use Pick photos or PDF.';
  }
}

// Halve repeatedly (smooth result, like the calibration photos) down to about CHECK_EDGE, then read the pixels.
function smallImageData(source, w, hh) {
  const scale = Math.min(1, CHECK_EDGE / Math.max(w, hh));
  const tw = Math.max(1, Math.round(w * scale)), th = Math.max(1, Math.round(hh * scale));
  let cur = source, cw = w, ch = hh;
  while (cw / 2 >= tw) {
    const c = document.createElement('canvas');
    c.width = Math.round(cw / 2); c.height = Math.round(ch / 2);
    c.getContext('2d').drawImage(cur, 0, 0, c.width, c.height);
    cur = c; cw = c.width; ch = c.height;
  }
  const c = document.createElement('canvas');
  c.width = tw; c.height = th;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cur, 0, 0, tw, th);
  return ctx.getImageData(0, 0, tw, th);
}

export function openScanner({ firstPage = 1, retake = null, onPage = (file, check) => {}, onClose = (accepted) => {} } = {}) {
  ensureCss();
  let closed = false, busy = false, pending = null, accepted = 0;
  let stream = null, track = null, wakeLock = null, torchOn = false;
  const shots = [];   // { url, ok } for the strip

  const title = h('div', { class: 'cam-title' });
  const doneBtn = h('button', { class: 'cam-btn primary', type: 'button', onclick: () => close() });
  const closeBtn = h('button', { class: 'cam-btn', type: 'button', 'aria-label': 'Close', onclick: () => close() }, '✕');
  const video = h('video', { class: 'cam-video', autoplay: true, playsinline: true });
  video.muted = true;
  const flashEl = h('div', { class: 'cam-flash' });
  const strip = h('div', { class: 'cam-strip' });
  const stage = h('div', { class: 'cam-stage' }, video, flashEl, strip);
  const shutter = h('button', { class: 'cam-shutter', type: 'button', 'aria-label': 'Take photo', onclick: () => shoot() });
  const torchBtn = h('button', { class: 'cam-btn cam-torch', type: 'button', style: { display: 'none' }, onclick: () => toggleTorch() }, 'Light');
  const dock = h('div', { class: 'cam-dock' }, torchBtn, shutter);
  const overlay = h('div', { class: 'cam-overlay', role: 'dialog', 'aria-label': 'Scan pages' },
    h('div', { class: 'cam-head' }, title, doneBtn, closeBtn), stage, dock);

  function refresh() {
    title.textContent = retake != null ? `Retake page ${retake}` : `Page ${firstPage + accepted}`;
    doneBtn.textContent = `Done (${accepted})`;
    shutter.disabled = busy || !!pending || !track;
    strip.replaceChildren(...shots.map((s) =>
      h('div', { class: 'cam-thumb' }, h('img', { src: s.url, alt: '' }), h('span', { class: 'cam-badge' + (s.ok ? '' : ' warn') }, s.ok ? '✓' : '⚠'))));
  }

  function showError(msg) {
    stage.appendChild(h('div', { class: 'cam-error' }, h('div', { class: 'cam-error-msg' }, msg),
      h('button', { class: 'cam-btn primary', type: 'button', onclick: () => close() }, 'Close')));
    shutter.disabled = true;
  }

  async function openStream() {
    const wanted = { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } };
    try { return await navigator.mediaDevices.getUserMedia({ audio: false, video: wanted }); }
    catch (err) {
      if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) return navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      throw err;
    }
  }

  async function start() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return showError("This browser can't use the camera here.");
    try { wakeLock = (await navigator.wakeLock?.request('screen')) || null; } catch (e) { /* not essential */ }
    try { stream = await openStream(); } catch (err) { return showError(errorText(err)); }
    if (closed) return stopStream();
    track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => { if (!closed) { track = null; showError('The camera stopped. Close this and open the scanner again.'); } });
    video.srcObject = stream;
    video.play().catch(() => {});
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (e) { /* no focus control */ }
    try { if (track && track.getCapabilities?.().torch) torchBtn.style.display = ''; } catch (e) { /* no torch */ }
    if (!closed) refresh();
  }

  async function toggleTorch() {
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
      torchOn = !torchOn;
      torchBtn.classList.toggle('on', torchOn);
      torchBtn.textContent = torchOn ? 'Light on' : 'Light';
    } catch (e) { console.warn('torch failed', e); }
  }

  function feedback() {
    flashEl.style.opacity = '1';
    setTimeout(() => { flashEl.style.opacity = '0'; }, 120);
    navigator.vibrate?.(30);
  }

  // { blob, source, w, h }: a full-size upright JPEG of what the preview shows, and a drawable copy for checking.
  async function grab() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (Math.max(vw, vh) < 2000 && window.ImageCapture) {
      try {
        const blob = await new ImageCapture(track).takePhoto();
        const bmp = await createImageBitmap(blob);
        const rot = rotationFor(bmp.width, bmp.height, vw, vh);
        if (!rot) return { blob, source: bmp, w: bmp.width, h: bmp.height };
        const c = document.createElement('canvas');
        c.width = bmp.height; c.height = bmp.width;
        const ctx = c.getContext('2d');
        ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2);   // 90 degrees clockwise
        ctx.drawImage(bmp, 0, 0);
        return { blob: await toBlob(c), source: c, w: c.width, h: c.height };
      } catch (e) { console.warn('takePhoto failed, using the preview frame', e); }
    }
    const c = document.createElement('canvas');
    c.width = vw; c.height = vh;
    c.getContext('2d').drawImage(video, 0, 0, vw, vh);
    return { blob: await toBlob(c), source: c, w: vw, h: vh };
  }

  async function shoot() {
    if (busy || pending || closed || !track || !video.videoWidth) return;
    busy = true; refresh(); feedback();
    try {
      const shot = await grab();
      const check = checkPhoto(smallImageData(shot.source, shot.w, shot.h));
      if (closed) return;
      if (check.ok) accept(shot.blob, check);
      else showBanner(shot.blob, check);
    } catch (err) {
      console.warn('capture failed', err);
      if (!closed) showBanner(null, { ok: false, message: "That photo didn't work. Please try again." });
    } finally { busy = false; if (!closed) refresh(); }
  }

  function accept(blob, check) {
    const file = new File([blob], `page-${Date.now()}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
    accepted++;
    shots.push({ url: URL.createObjectURL(blob), ok: check.ok });
    while (shots.length > STRIP_MAX) URL.revokeObjectURL(shots.shift().url);
    try {
      const r = onPage(file, check);
      if (r && typeof r.then === 'function') r.catch((e) => console.warn('onPage failed', e));
    } catch (e) { console.warn('onPage failed', e); }
    if (retake != null) close(); else refresh();
  }

  function showBanner(blob, check) {
    const dismiss = () => { el.remove(); pending = null; refresh(); };
    const again = h('button', { class: 'cam-btn', type: 'button', onclick: dismiss }, 'Take it again');
    const keep = blob && h('button', { class: 'cam-btn primary', type: 'button', onclick: () => { dismiss(); accept(blob, check); } }, 'Keep it');
    const el = h('div', { class: 'cam-banner', role: 'alert' }, h('div', { class: 'cam-banner-msg' }, check.message), h('div', { class: 'cam-banner-btns' }, again, keep));
    pending = el;
    stage.appendChild(el);
    refresh();
  }

  function onKey(e) {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === ' ' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); shoot(); }
  }

  function stopStream() {
    if (stream) stream.getTracks().forEach((t) => t.stop());
    stream = null; track = null;
  }

  function close() {
    if (closed) return;
    closed = true;
    stopStream();
    try { wakeLock?.release(); } catch (e) { /* already released */ }
    window.removeEventListener('keydown', onKey);
    video.srcObject = null;
    overlay.remove();
    shots.forEach((s) => URL.revokeObjectURL(s.url));
    try { onClose(accepted); } catch (e) { console.warn('onClose failed', e); }
  }

  window.addEventListener('keydown', onKey);
  document.body.appendChild(overlay);
  refresh();
  start();
  return { close };
}
