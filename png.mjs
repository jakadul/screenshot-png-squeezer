// PNG reading and writing: the chunk layout, CRC-32, and the decoder for the input screenshots (any 8-bit,
// non-interlaced PNG of the types the contest uses, unfiltered to RGBA).

import { inflateSync } from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

export function crc32(bytes, crc = 0xffffffff) {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return crc;
}

const be32 = (v) => Uint8Array.of(v >>> 24, (v >>> 16) & 255, (v >>> 8) & 255, v & 255);

/** A PNG file of [type, data] chunks. */
export function writePng(chunks) {
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)];
  for (const [type, data] of chunks) {
    const t = new TextEncoder().encode(type);
    parts.push(be32(data.length), t, data, be32((crc32(data, crc32(t)) ^ 0xffffffff) >>> 0));
  }
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The IHDR data of an 8-bit, non-interlaced image. */
export function ihdr(width, height, colourType) {
  const h = new Uint8Array(13);
  h.set(be32(width), 0);
  h.set(be32(height), 4);
  h[8] = 8;
  h[9] = colourType;
  return h;
}

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** The image of a PNG as {width, height, rgba}. */
export function readPng(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let at = 8;
  let width = 0;
  let height = 0;
  let ct = 6;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = dv.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = dv.getUint32(at + 8);
      height = dv.getUint32(at + 12);
      ct = data[9];
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const bpp = CHANNELS[ct];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idat));
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    if (f === 0) {
      px.set(raw.subarray(src, src + stride), o);
      continue;
    }
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[o + x - bpp] : 0;
      const b = y > 0 ? px[o + x - stride] : 0;
      const c = x >= bpp && y > 0 ? px[o + x - stride - bpp] : 0;
      let p = 0;
      if (f === 1) p = a;
      else if (f === 2) p = b;
      else if (f === 3) p = (a + b) >> 1;
      else if (f === 4) {
        const q = a + b - c;
        const pa = Math.abs(q - a);
        const pb = Math.abs(q - b);
        const pc = Math.abs(q - c);
        p = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[o + x] = (raw[src + x] + p) & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, s = 0; i < width * height; i++, s += bpp) {
    const d = i * 4;
    if (ct === 6) rgba.set(px.subarray(s, s + 4), d);
    else if (ct === 2) {
      rgba[d] = px[s];
      rgba[d + 1] = px[s + 1];
      rgba[d + 2] = px[s + 2];
      rgba[d + 3] = 255;
    } else if (ct === 0 || ct === 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[s];
      rgba[d + 3] = ct === 4 ? px[s + 1] : 255;
    } else {
      const k = px[s];
      rgba[d] = plte[3 * k];
      rgba[d + 1] = plte[3 * k + 1];
      rgba[d + 2] = plte[3 * k + 2];
      rgba[d + 3] = trns !== null && k < trns.length ? trns[k] : 255;
    }
  }
  return { width, height, rgba };
}
