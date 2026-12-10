// The import's check screen ("show up and go", after Done): how far the reading, the map and the line checks have
// got; the questions only the crew can answer (where the rally starts, the car number); and the lines the checks
// disagree on, each with its photo crop, the map at that spot and one-tap choices. Then the briefing and Ready.
// mountCheck(container, { state(), pages, routeMap(box) -> view, actions }) -> { update(), destroy() }
import { h, clear } from './dom.js';

const ICON = { wait: '○', run: '…', done: '✓', fail: '!' };

export function mountCheck(container, { state, pages = [], routeMap = null, actions = {} }) {
  const root = h('div', { class: 'check' });
  const top = h('div'), mapBox = h('div', { class: 'rm-wrap check-map', hidden: true }), list = h('div'), foot = h('div');
  root.append(top, mapBox, list, foot);
  container.append(root);
  let mapView = null, mapLock = null, destroyed = false;
  let pickBox = null, pickView = null, pickFor = null;   // the map to tap the start on
  const imgs = new Map();
  const loadPage = (pg) => {
    if (!imgs.has(pg.page)) imgs.set(pg.page, new Promise((res) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => res(null); im.src = pg.url; }));
    return imgs.get(pg.page);
  };
  // The row on its page photo, the row outlined and the number in question (when located) boxed.
  function crop(src, field) {
    const pg = src && pages.find((p) => p.page === src.page);
    if (!pg || !src.bbox) return h('div', { class: 'muted' }, pg ? '' : 'No photo for this line');
    const cv = h('canvas', { class: 'check-crop' });
    loadPage(pg).then((im) => {
      if (!im || destroyed) return;
      const [bx, by, bw, bh] = src.bbox, W = im.naturalWidth, H = im.naturalHeight, m = bh * 0.4;
      const y0 = Math.max(0, by - m), y1 = Math.min(1, by + bh + m), sx = Math.max(0, bx) * W, sw = Math.min(1 - Math.max(0, bx), bw) * W, sh = (y1 - y0) * H;
      const k = Math.min(1, 900 / sw);
      cv.width = Math.max(1, Math.round(sw * k)); cv.height = Math.max(1, Math.round(sh * k));
      const g = cv.getContext('2d');
      g.drawImage(im, sx, y0 * H, sw, sh, 0, 0, cv.width, cv.height);
      g.strokeStyle = '#f5b942'; g.lineWidth = 2; g.strokeRect(0, (by - y0) * H * k, cv.width, bh * H * k);
      const nb = src.boxes?.[{ om: 'om', cast: 'cast', pause_s: 'amount', gain_s: 'amount' }[field]];
      if (nb) { g.strokeStyle = '#ff6bd6'; g.lineWidth = 3; g.strokeRect((nb[0] * W - sx) * k - 3, (nb[1] - y0) * H * k - 3, nb[2] * W * k + 6, nb[3] * H * k + 6); }
    });
    return cv;
  }

  function render() {
    const st = state();
    clear(top); clear(list); clear(foot);
    top.append(h('h1', null, 'Check the instructions'),
      h('div', { class: 'panel' }, ...st.stages.map((s) => h('div', { class: `check-stage ${s.state}` }, h('b', null, `${ICON[s.state] || ''} ${s.title}`), s.text ? h('span', { class: 'muted' }, ` ${s.text}`) : null)),
        ...(st.notes || []).map((t) => h('div', { class: 'flag watch', style: { marginTop: '6px' } }, t))));
    // Where the rally starts, when neither the tablet's position nor the GIs settle it, or when the first turns
    // don't fit the roads at the start the map found (st.start.doubt).
    if (st.start?.need) {
      const inp = h('input', { type: 'text', placeholder: 'Town, address, or lat, lon', 'aria-label': 'Where the rally starts' });
      const panel = h('div', { class: 'panel' }, h('h2', null, 'Where does the rally start?'),
        h('p', { class: 'muted' }, st.start.text || 'The map is fetched for the route from its start.'));
      // The route didn't fit the roads where the app looked: the roads there, to tap the start on.
      const pk = st.start.pick, key = pk ? `${pk.lat},${pk.lon}` : null;
      if (key && actions.pickMap) {
        if (key !== pickFor) { pickView?.destroy?.(); pickView = null; pickFor = key; pickBox = h('div', { class: 'check-pick', style: { position: 'relative', height: '420px', marginBottom: '10px' } });
          actions.pickMap(pickBox, pk, (lat, lon) => actions.start?.('tap', { lat, lon })).then((v) => { pickView = v; }).catch((e) => console.warn('start map', e)); }
        panel.append(pickBox);
      }
      // The first turns didn't fit: the start the map found, kept with one tap.
      if (st.start.doubt) panel.append(h('div', { class: 'row', style: { marginBottom: '8px' } }, h('button', { class: 'primary', onclick: () => actions.start?.('keep') }, 'It starts here')));
      panel.append(h('div', { class: 'row' }, h('button', { class: 'btn-info', onclick: () => actions.start?.('here') }, 'Here (the tablet’s position)')),
        h('div', { class: 'row', style: { marginTop: '8px' } }, h('div', { class: 'grow' }, inp), h('button', { onclick: () => actions.start?.('place', inp.value) }, 'Find it')));
      top.append(panel);
    } else if (pickView || pickBox) { pickView?.destroy?.(); pickView = null; pickBox = null; pickFor = null; }
    // The car number, which sets the out time (the GIs give the first car's).
    if (st.car?.need) {
      const inp = h('input', { type: 'number', min: 0, value: st.car.number ?? '', 'aria-label': 'Car number', style: { maxWidth: '8em' } });
      top.append(h('div', { class: 'panel' }, h('h2', null, 'Your car number'), h('p', { class: 'muted' }, st.car.text || ''),
        h('div', { class: 'row' }, inp, h('button', { class: 'btn-info', onclick: () => actions.car?.(Number(inp.value)) }, 'OK'))));
    }
    const ds = st.disputes || [];
    if (st.summary) list.append(h('div', { class: 'panel' }, h('b', null, ds.length ? `${ds.length} line${ds.length > 1 ? 's' : ''} to check` : 'Nothing to check'),
      h('span', { class: 'muted' }, ` · ${st.summary.confirmed} of ${st.summary.lines} confirmed (by the map, by two readings, or a PDF’s own text)${st.summary.unchecked ? `, ${st.summary.unchecked} with nothing to check them by` : ''}.`)));
    for (const d of ds) {
      // One of the first turns that don't fit, while the start is in doubt: the map's answer would put it on a junction
      // at that start and the question above would go away, so the start comes first. Editing the line (to what the
      // page says) stays.
      const startFirst = st.start?.need && (st.start.doubt || []).some((n) => String(n) === String(d.n));
      const card = h('div', { class: 'panel check-line', 'data-n': d.n, onclick: () => mapView?.focus?.(d.n) },
        h('div', null, h('b', null, `#${d.n}`), d.om != null ? h('span', { class: 'muted' }, ` · ${Number(d.om).toFixed(2)}`) : null, h('span', null, ` ${d.text || ''}`)));
      for (const r of d.reasons) {
        card.append(h('div', { class: 'check-why' }, r.text), crop(d.src, r.field),
          h('div', { class: 'row', style: { flexWrap: 'wrap', gap: '6px', marginTop: '6px' } },
            ...(startFirst ? [h('span', { class: 'muted check-start-first' }, 'Say where the route starts first (above)')]
              : r.choices.map((c) => h('button', { class: 'btn-info', onclick: (e) => { e.stopPropagation(); actions.choose?.(d.n, r.field, c); } }, c.label))),
            h('button', { onclick: (e) => { e.stopPropagation(); actions.edit?.(d.n); } }, 'Edit the line')));
      }
      list.append(card);
    }
    if (st.done && !ds.length && !st.start?.need && !st.car?.need) {
      foot.append(h('div', { class: 'panel' }, h('p', null, st.briefing || ''),
        h('div', { class: 'row' }, h('button', { onclick: () => actions.brief?.() }, '🔊 Briefing'), h('button', { class: 'primary', onclick: () => actions.ready?.() }, 'Ready'))));
    }
    // The map at the line in dispute (the whole route until one is tapped).
    const lock = st.lock;
    mapBox.hidden = !lock || !!lock.error || !routeMap;
    if (!mapBox.hidden && lock !== mapLock) {
      mapLock = lock;
      Promise.resolve(mapView ? mapView.update(lock) : routeMap(mapBox).then((v) => { mapView = v; })).then(() => { if (ds[0]) mapView?.focus?.(ds[0].n); }).catch((e) => console.warn('check map', e));
    }
  }
  render();
  return { update: render, destroy() { destroyed = true; mapView?.destroy?.(); pickView?.destroy?.(); root.remove(); } };
}
