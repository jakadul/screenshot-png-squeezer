// The lossless forms an RGBA image can take in a PNG (palette, grey, grey and alpha, RGB, RGBA, a tRNS colour key)
// and the PNG row filters, with the per-row filter choices weighed for each form.

import { deflateSync } from 'node:zlib';

/** What the image holds: {opaque, grey, colours (word -> count) or null past 256, key (tRNS-able value) or null}. */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true;
  let grey = true;
  let colours = new Map();
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (colours !== null) {
      const w = words[i];
      const c = colours.get(w);
      if (c !== undefined) colours.set(w, c + 1);
      else if (colours.size === 256) colours = null;
      else colours.set(w, 1);
    }
  }
  // A colour key: every non-opaque pixel the same fully transparent value, which no opaque pixel has.
  let key = null;
  if (!opaque) {
    let k = -1;
    for (let d = 0; d < rgba.length && k !== -2; d += 4) {
      const a = rgba[d + 3];
      if (a === 255) continue;
      const v = (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
      if (a !== 0 || (k !== -1 && k !== v)) k = -2;
      else k = v;
    }
    if (k >= 0) {
      key = k;
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d + 3] === 255 && ((rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2]) === k) {
          key = null;
          break;
        }
      }
    }
  }
  return { opaque, grey, colours, key };
}

/** A palette form: the non-opaque entries first (so tRNS stays short), then the most used first. */
function paletteForm(rgba, colours) {
  const entries = [...colours.entries()].map(([w, count]) => ({ w, count, a: w >>> 24 }));
  entries.sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    return tx - ty || y.count - x.count || x.w - y.w;
  });
  const index = new Map(entries.map((e, i) => [e.w, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((e, i) => {
    plte[3 * i] = e.w & 255;
    plte[3 * i + 1] = (e.w >>> 8) & 255;
    plte[3 * i + 2] = (e.w >>> 16) & 255;
    if (e.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (e) => e.a);
  const n = rgba.length >>> 2;
  const words = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const samples = new Uint8Array(n);
  for (let i = 0; i < n; i++) samples[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples, plte, trns, name: 'palette' };
}

/** The image's samples in colour type 0, 2, 4 or 6. */
function channelForm(rgba, ct, key) {
  const n = rgba.length >>> 2;
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const samples = ct === 6 ? rgba : new Uint8Array(n * ch);
  if (ct !== 6) {
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
      samples[s] = rgba[d];
      if (ct === 2) {
        samples[s + 1] = rgba[d + 1];
        samples[s + 2] = rgba[d + 2];
      } else if (ct === 4) samples[s + 1] = rgba[d + 3];
    }
  }
  let trns = null;
  if (key !== null) {
    trns = ct === 0 ? Uint8Array.of(0, key >>> 16) : Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 255, 0, key & 255);
  }
  return { colourType: ct, bpp: ch, samples, plte: null, trns, name: `type${ct}${key !== null ? '+key' : ''}` };
}

/** Every form worth trying for the image. */
export function formsOf(rgba) {
  const { opaque, grey, colours, key } = analyse(rgba);
  const forms = [];
  // A grey image is written as grey: a palette of its levels holds the same bytes unfiltered, plus a PLTE chunk.
  if (colours !== null && !grey) return [paletteForm(rgba, colours)];
  if (grey) forms.push(channelForm(rgba, opaque || key !== null ? 0 : 4, opaque ? null : key));
  else forms.push(channelForm(rgba, opaque || key !== null ? 2 : 6, opaque ? null : key));
  return forms;
}

/** Filter one row of `stride` bytes at `cur` (the row above at `cur - stride`, none for the first) into out[o..]. */
export function filterRow(type, s, cur, stride, bpp, first, out, o) {
  const up = cur - stride;
  if (type === 0) {
    for (let x = 0; x < stride; x++) out[o + x] = s[cur + x];
  } else if (type === 1) {
    for (let x = 0; x < stride; x++) out[o + x] = s[cur + x] - (x >= bpp ? s[cur + x - bpp] : 0);
  } else if (type === 2) {
    for (let x = 0; x < stride; x++) out[o + x] = s[cur + x] - (first ? 0 : s[up + x]);
  } else if (type === 3) {
    for (let x = 0; x < stride; x++) out[o + x] = s[cur + x] - (((x >= bpp ? s[cur + x - bpp] : 0) + (first ? 0 : s[up + x])) >> 1);
  } else {
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? s[cur + x - bpp] : 0;
      const b = first ? 0 : s[up + x];
      const c = x >= bpp && !first ? s[up + x - bpp] : 0;
      const p = a + b - c;
      const pa = p > a ? p - a : a - p;
      const pb = p > b ? p - b : b - p;
      const pc = p > c ? p - c : c - p;
      out[o + x] = s[cur + x] - (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
    }
  }
}

/** The filtered data (each row behind its filter byte) of a form with the filter types of each row, into `out`. */
export function applyFilters(form, width, height, types, out = new Uint8Array(height * (width * form.bpp + 1))) {
  const stride = width * form.bpp;
  for (let y = 0; y < height; y++) {
    out[y * (stride + 1)] = types[y];
    filterRow(types[y], form.samples, y * stride, stride, form.bpp, y === 0, out, y * (stride + 1) + 1);
  }
  return out;
}

/**
 * Per-row filter types by a heuristic: a fixed type (0 to 4), 'pairs' (the fewest distinct neighbouring byte pairs),
 * or 'brute' (each type's row deflated by zlib after the 32 KiB written before it, the smallest kept).
 */
export function chooseFilters(form, width, height, how) {
  const types = new Uint8Array(height);
  if (typeof how === 'number') return types.fill(how);
  const stride = width * form.bpp;
  const trial = new Uint8Array(5 * (stride + 1));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  const raw = how === 'brute' ? new Uint8Array(height * (stride + 1)) : null;
  for (let y = 0; y < height; y++) {
    let best = Infinity;
    let pick = 0;
    for (let t = 0; t < 5; t++) {
      const o = t * (stride + 1);
      trial[o] = t;
      filterRow(t, form.samples, y * stride, stride, form.bpp, y === 0, trial, o + 1);
      let cost = 0;
      if (how === 'pairs') {
        stamp++;
        for (let x = 2; x <= stride; x++) {
          const p = (trial[o + x - 1] << 8) | trial[o + x];
          if (seen[p] !== stamp) {
            seen[p] = stamp;
            cost++;
          }
        }
      } else {
        const at = y * (stride + 1);
        const before = raw.subarray(Math.max(0, at - 32768), at);
        const row = trial.subarray(o, o + stride + 1);
        cost = deflateSync(row, before.length === 0 ? { level: 6, memLevel: 9 } : { level: 6, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        pick = t;
      }
    }
    types[y] = pick;
    if (raw !== null) raw.set(trial.subarray(pick * (stride + 1), (pick + 1) * (stride + 1)), y * (stride + 1));
  }
  return types;
}

/**
 * One centred refinement pass over an existing plan: each row's type is re-chosen against the 32 KiB actually
 * written before it in this plan (rows right to left, so that window is already settled), keeping only the
 * changes that shrink the row. Greedy left-to-right picks rows before its neighbours are known; this repairs them.
 */
export function refineFilters(form, width, height, types) {
  const stride = width * form.bpp;
  const raw = applyFilters(form, width, height, types);
  const trial = new Uint8Array(stride + 1);
  for (let y = height - 1; y >= 0; y--) {
    const at = y * (stride + 1);
    let best = deflateSync(raw.subarray(at, at + stride + 1), { level: 6, memLevel: 9, dictionary: raw.subarray(Math.max(0, at - 32768), at) }).length;
    let pick = types[y];
    for (let t = 0; t < 5; t++) {
      if (t === pick) continue;
      trial[0] = t;
      filterRow(t, form.samples, y * stride, stride, form.bpp, y === 0, trial, 1);
      const c = deflateSync(trial, { level: 6, memLevel: 9, dictionary: raw.subarray(Math.max(0, at - 32768), at) }).length;
      if (c < best) {
        best = c;
        pick = t;
      }
    }
    if (pick !== types[y]) {
      types[y] = pick;
      raw[at] = pick;
      filterRow(pick, form.samples, y * stride, stride, form.bpp, y === 0, raw, at + 1);
    }
  }
  return types;
}
