// A small Mapbox Vector Tile (protobuf) reader: layers -> features with properties and geometry in tile units.
// Enough for road lines; spec: https://github.com/mapbox/vector-tile-spec (v2).
export function decodeTile(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let p = 0;
  const varint = () => { let r = 0, s = 1, b; do { b = u8[p++]; r += (b & 0x7f) * s; s *= 128; } while (b & 0x80); return r; };
  const zz = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
  const skip = (t) => { if (t === 0) varint(); else if (t === 1) p += 8; else if (t === 2) p += varint(); else if (t === 5) p += 4; else throw new Error(`wire type ${t}`); };
  const str = (end) => new TextDecoder().decode(u8.subarray(p, end));
  const packed = () => { const end = varint() + p, out = []; while (p < end) out.push(varint()); return out; };

  const value = (end) => {
    let v = null;
    while (p < end) {
      const k = varint(), f = k >> 3, t = k & 7;
      if (f === 1) { const l = varint(); v = str(p + l); p += l; }
      else if (f === 2) { v = dv.getFloat32(p, true); p += 4; }
      else if (f === 3) { v = dv.getFloat64(p, true); p += 8; }
      else if (f === 4 || f === 5) v = varint();
      else if (f === 6) v = zz(varint());
      else if (f === 7) v = !!varint();
      else skip(t);
    }
    return v;
  };
  const feature = (end) => {
    const f = { id: null, tags: [], type: 0, geom: [] };
    while (p < end) {
      const k = varint(), n = k >> 3, t = k & 7;
      if (n === 1) f.id = varint();
      else if (n === 2) f.tags = packed();
      else if (n === 3) f.type = varint();
      else if (n === 4) f.geom = packed();
      else skip(t);
    }
    return f;
  };
  const layer = (end) => {
    const L = { name: '', extent: 4096, keys: [], values: [], raw: [] };
    while (p < end) {
      const k = varint(), n = k >> 3, t = k & 7;
      if (n === 1) { const l = varint(); L.name = str(p + l); p += l; }
      else if (n === 2) { const l = varint(); L.raw.push(feature(p + l)); }
      else if (n === 3) { const l = varint(); L.keys.push(str(p + l)); p += l; }
      else if (n === 4) { const l = varint(); L.values.push(value(p + l)); }
      else if (n === 5) L.extent = varint();
      else skip(t);
    }
    L.features = L.raw.map((f) => {
      const props = {};
      for (let i = 0; i + 1 < f.tags.length; i += 2) props[L.keys[f.tags[i]]] = L.values[f.tags[i + 1]];
      return { id: f.id, type: f.type, props, lines: lines(f.geom) };
    });
    delete L.raw;
    return L;
  };
  // Geometry commands -> lines (arrays of [x, y] in tile units; polygons' rings come out as closed lines).
  function lines(g) {
    const out = []; let x = 0, y = 0, cur = null;
    for (let i = 0; i < g.length;) {
      const cmd = g[i] & 7, count = g[i] >> 3; i++;
      if (cmd === 1 || cmd === 2) for (let c = 0; c < count; c++) {
        x += zz(g[i++]); y += zz(g[i++]);
        if (cmd === 1) { cur = [[x, y]]; out.push(cur); } else cur.push([x, y]);
      } else if (cmd === 7 && cur) cur.push(cur[0].slice());
    }
    return out;
  }

  const layers = {};
  while (p < u8.length) {
    const k = varint(), n = k >> 3, t = k & 7;
    if (n === 3) { const l = varint(), L = layer(p + l); layers[L.name] = L; }
    else skip(t);
  }
  return layers;
}
