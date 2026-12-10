// A tiny ZIP writer and reader for the test kit. Every entry is STORED (not compressed): the page photos are
// already JPEG. Pure JS with no Node APIs, so it runs in the browser (writing) and in Node (reading).

const MAX = 0xFFFFFFFF;

// CRC-32 (the ZIP/PNG one). The lookup table is built once, on first use.
let TABLE = null;
export function crc32(bytes) {
  if (!TABLE) {
    TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) crc = TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// DOS date and time: 2-second steps, years counted from 1980.
function dosStamp(d) {
  const y = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// entries: [{ name, data: Uint8Array | string, date? }]. Returns the whole ZIP as one Uint8Array.
export function zipStore(entries) {
  if (entries.length > 65535) throw new Error('Too many files for a ZIP (more than 65535).');
  const enc = new TextEncoder();
  const items = entries.map((e) => {
    const data = typeof e.data === 'string' ? enc.encode(e.data) : e.data;
    return { name: enc.encode(e.name), data, crc: crc32(data), stamp: dosStamp(e.date ?? new Date()) };
  });
  let total = 22;
  for (const it of items) total += 30 + 46 + 2 * it.name.length + it.data.length;
  if (total > MAX) throw new Error('The test kit is over 4 GB, which this ZIP writer cannot hold.');
  const out = new Uint8Array(total), v = new DataView(out.buffer);
  let p = 0;
  const offsets = [];
  for (const it of items) {            // local file headers, each followed by its data
    offsets.push(p);
    v.setUint32(p, 0x04034B50, true); v.setUint16(p + 4, 20, true); v.setUint16(p + 6, 0x0800, true);
    v.setUint16(p + 8, 0, true); v.setUint16(p + 10, it.stamp.time, true); v.setUint16(p + 12, it.stamp.date, true);
    v.setUint32(p + 14, it.crc, true); v.setUint32(p + 18, it.data.length, true); v.setUint32(p + 22, it.data.length, true);
    v.setUint16(p + 26, it.name.length, true); v.setUint16(p + 28, 0, true);
    out.set(it.name, p + 30); p += 30 + it.name.length;
    out.set(it.data, p); p += it.data.length;
  }
  const cdStart = p;
  items.forEach((it, i) => {           // central directory
    v.setUint32(p, 0x02014B50, true); v.setUint16(p + 4, 20, true); v.setUint16(p + 6, 20, true);
    v.setUint16(p + 8, 0x0800, true); v.setUint16(p + 10, 0, true);
    v.setUint16(p + 12, it.stamp.time, true); v.setUint16(p + 14, it.stamp.date, true);
    v.setUint32(p + 16, it.crc, true); v.setUint32(p + 20, it.data.length, true); v.setUint32(p + 24, it.data.length, true);
    v.setUint16(p + 28, it.name.length, true); v.setUint32(p + 42, offsets[i], true);
    out.set(it.name, p + 46); p += 46 + it.name.length;
  });
  v.setUint32(p, 0x06054B50, true);    // end of central directory
  v.setUint16(p + 8, items.length, true); v.setUint16(p + 10, items.length, true);
  v.setUint32(p + 12, p - cdStart, true); v.setUint32(p + 16, cdStart, true);
  return out;
}

// bytes: a ZIP made by zipStore (or any ZIP of stored entries). Returns [{ name, data }].
export function unzipStore(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--) {
    if (v.getUint32(i, true) === 0x06054B50) { end = i; break; }
  }
  if (end < 0) throw new Error('This is not a ZIP file (no end record found).');
  const count = v.getUint16(end + 10, true);
  let p = v.getUint32(end + 16, true);
  const dec = new TextDecoder();
  const out = [];
  for (let i = 0; i < count; i++) {
    if (v.getUint32(p, true) !== 0x02014B50) throw new Error('The ZIP is damaged (bad central directory).');
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 24, true);
    const nameLen = v.getUint16(p + 28, true), extraLen = v.getUint16(p + 30, true), commentLen = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (method !== 0) throw new Error(`"${name}" is compressed (method ${method}). Send the file exactly as the app saved it, not re-zipped.`);
    if (v.getUint32(local, true) !== 0x04034B50) throw new Error('The ZIP is damaged (bad file header).');
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);   // local lengths may differ
    out.push({ name, data: bytes.slice(start, start + size) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
