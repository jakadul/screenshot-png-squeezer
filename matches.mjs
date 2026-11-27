// The LZ77 match finder: for every position of the data, the matches worth weighing within DEFLATE's 32 KiB window,
// as a Pareto list (each longer than the one before it, at the nearest distance met that reaches that length). The
// positions sit in binary search trees of their following bytes (one tree per hash of three bytes, the newest
// position at the root, the way LZMA's bt match finder keeps them), so the longest matches are found without walking
// every earlier position that shares a prefix, which on screenshots (long runs of one colour) would be most of them.

export const WINDOW = 32768;
export const MAX_LEN = 258;
const MAX_PAIRS = 24;
const HASH_BITS = 20;

/** The largest data this program meets: a 1280 x 720 RGBA image's filtered rows. Buffers start at that size. */
const TYPICAL_MAX = 720 * (1280 * 4 + 1);

// Buffers kept from one call to the next (one image after another), so memory is not churned.
let rootTable = null;
let pool = { n: -1 };

function buffers(n) {
  if (pool.n < n) {
    n = Math.max(n, TYPICAL_MAX);
    const words = ((n + 8) >>> 2) + 1;
    pool = {
      n,
      son: new Int32Array(2 * n),
      start: new Int32Array(n + 1),
      lens: new Uint16Array(2 * n + 1024),
      dists: new Uint16Array(2 * n + 1024),
      views: [0, 1, 2, 3].map(() => new Uint32Array(words)),
      cont: new Uint8Array(n + 1),
    };
  }
  return pool;
}

/** The data as 32-bit words four ways, view s holding bytes s, s + 1, ... so any position reads a word at x >> 2. */
function wordViews(data, views) {
  views.forEach((v, s) => {
    const b = new Uint8Array(v.buffer);
    b.fill(0);
    b.set(data.subarray(s), 0);
  });
  return views;
}

/** How far data at a and b agree from `len` on, to at most `limit` (a < b, limit within the data from b). */
function extend(data, w, a, b, len, limit) {
  while (len + 4 <= limit) {
    const x = a + len;
    const y = b + len;
    const d = w[x & 3][x >> 2] ^ w[y & 3][y >> 2];
    if (d !== 0) return len + ((31 - Math.clz32(d & -d)) >> 3);
    len += 4;
  }
  while (len < limit && data[a + len] === data[b + len]) len++;
  return len;
}

/**
 * {start, len, dist, cont}: the matches of position i are len/dist[start[i] .. start[i + 1]), lengths ascending;
 * cont marks the positions that only continue the matches before them. `depth` bounds the tree nodes visited a
 * position.
 */
export function findMatches(data, { depth = 512 } = {}) {
  const n = data.length;
  if (rootTable === null) rootTable = new Int32Array(1 << HASH_BITS);
  const root = rootTable;
  root.fill(-1);
  const buf = buffers(n);
  const { son, start } = buf;
  const w = wordViews(data, buf.views);
  let lens = buf.lens;
  let dists = buf.dists;
  let top = 0;
  for (let i = 0; i < n; i++) {
    start[i] = top;
    if (i + 3 > n) continue;
    if (top + MAX_PAIRS > lens.length) {
      const cap = Math.floor(lens.length * 1.5);
      const l2 = new Uint16Array(cap);
      l2.set(lens);
      const d2 = new Uint16Array(cap);
      d2.set(dists);
      buf.lens = lens = l2;
      buf.dists = dists = d2;
    }
    const limit = Math.min(MAX_LEN, n - i);
    if (limit < MAX_LEN) {
      // The last bytes: a plain backward search, outside the trees.
      let best = 2;
      for (let c = i - 1; c >= 0 && i - c <= 4096; c--) {
        let l = 0;
        while (l < limit && data[c + l] === data[i + l]) l++;
        if (l > best) {
          if (top - start[i] === MAX_PAIRS) break;
          lens[top] = l;
          dists[top++] = i - c;
          best = l;
          if (l === limit) break;
        }
      }
      continue;
    }
    // Walk down the tree from its newest position, inserting position i at the root as we go: each node splits the
    // rest into the positions whose bytes sort below it (ptr1's side) and above it (ptr0's side).
    const h = Math.imul((data[i] << 16) | (data[i + 1] << 8) | data[i + 2], 0x9e3779b1) >>> (32 - HASH_BITS);
    let cur = root[h];
    root[h] = i;
    let ptr0 = 2 * i + 1;
    let ptr1 = 2 * i;
    let len0 = 0;
    let len1 = 0;
    let best = 2;
    let cut = depth;
    const base = top;
    for (;;) {
      if (cur < 0 || i - cur > WINDOW || cut-- === 0) {
        son[ptr0] = -1;
        son[ptr1] = -1;
        break;
      }
      const pair = 2 * cur;
      let len = len0 < len1 ? len0 : len1;
      if (data[cur + len] === data[i + len]) {
        len = extend(data, w, cur, i, len + 1, limit);
        if (len > best) {
          best = len;
          if (top - base === MAX_PAIRS) {
            lens.copyWithin(base, base + 1, top);
            dists.copyWithin(base, base + 1, top);
            top--;
          }
          lens[top] = len;
          dists[top++] = i - cur;
          if (len === limit) {
            // As long as can be: position i takes this node's place in the tree.
            son[ptr1] = son[pair];
            son[ptr0] = son[pair + 1];
            break;
          }
        }
      }
      if (data[cur + len] < data[i + len]) {
        son[ptr1] = cur;
        ptr1 = pair + 1;
        cur = son[ptr1];
        len1 = len;
      } else {
        son[ptr0] = cur;
        ptr0 = pair;
        cur = son[ptr0];
        len0 = len;
      }
    }
  }
  start[n] = top;
  return { start, len: lens, dist: dists, cont: continued(start, lens, dists, n, buf.cont) };
}

/**
 * cont[x] = 1 when the matches of position x are just those of the position before it, each one byte shorter at the
 * same distance (a match of the longest length may also stay that long). The parse uses it to skip lengths the next
 * position offers as cheaply (deflate.mjs optimalParse).
 */
function continued(start, lens, dists, n, cont) {
  cont[0] = 0;
  cont[n] = 0;
  for (let x = 1; x < n; x++) {
    const a = start[x - 1];
    const b = start[x];
    const c = start[x + 1];
    let k = a;
    while (k < b && lens[k] - 1 < 3) k++;
    let same = c - b === b - k;
    for (let q = b; same && q < c; q++, k++) {
      same = dists[q] === dists[k] && (lens[q] === lens[k] - 1 || (lens[k] === MAX_LEN && lens[q] === MAX_LEN));
    }
    cont[x] = same ? 1 : 0;
  }
  return cont;
}
