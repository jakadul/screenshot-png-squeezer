// A DEFLATE encoder that spends its time on size: matches from matches.mjs, the data split into blocks where the
// statistics change, and each block's parse found by shortest path over the bit costs of its own Huffman codes,
// iterated until the costs settle (the method of zopfli's squeeze, written here from its description).

import { readFileSync } from 'node:fs';
import { BitWriter, canonicalCodes, codeLengths, planHeader, rleFriendly } from './huffman.mjs';
import { findMatches } from './matches.mjs';

// Length and distance symbol tables (RFC 1951 3.2.5).
const LEN_SYM = new Uint16Array(259);
const LEN_EXTRA = new Uint8Array(259);
const LEN_BASE = new Uint16Array(29);
const LEN_XBITS = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_XBITS = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const DIST_BASE = new Uint16Array(30);
const DIST_SYM = new Uint8Array(32769);
{
  let l = 3;
  for (let s = 0; s < 28; s++) {
    LEN_BASE[s] = l;
    for (let k = 0; k < 1 << LEN_XBITS[s]; k++, l++) {
      LEN_SYM[l] = 257 + s;
      LEN_EXTRA[l] = LEN_XBITS[s];
    }
  }
  LEN_BASE[28] = 258;
  LEN_SYM[258] = 285;
  LEN_EXTRA[258] = 0;
  let d = 1;
  for (let s = 0; s < 30; s++) {
    DIST_BASE[s] = d;
    for (let k = 0; k < 1 << DIST_XBITS[s]; k++, d++) DIST_SYM[d] = s;
  }
}

/** A parse: symbols as len (0 for a literal) and val (the literal byte or the distance), with their count. */
class Parse {
  constructor(cap) {
    this.len = new Uint16Array(cap);
    this.val = new Uint16Array(cap);
    this.n = 0;
  }

  push(len, val) {
    if (this.n === this.len.length) {
      const l = new Uint16Array(this.n * 2);
      l.set(this.len);
      this.len = l;
      const v = new Uint16Array(this.n * 2);
      v.set(this.val);
      this.val = v;
    }
    this.len[this.n] = len;
    this.val[this.n++] = val;
  }
}

/** Symbol counts of parse symbols [a, b), EOB included. */
function countsOf(p, a, b, ll, dd) {
  ll.fill(0);
  dd.fill(0);
  for (let i = a; i < b; i++) {
    const l = p.len[i];
    if (l === 0) ll[p.val[i]]++;
    else {
      ll[LEN_SYM[l]]++;
      dd[DIST_SYM[p.val[i]]]++;
    }
  }
  ll[256] = 1;
}

/** Extra bits of parse symbols [a, b). */
function extraOf(p, a, b) {
  let x = 0;
  for (let i = a; i < b; i++) {
    const l = p.len[i];
    if (l !== 0) x += LEN_EXTRA[l] + DIST_XBITS[DIST_SYM[p.val[i]]];
  }
  return x;
}

const llLensTmp = new Uint8Array(286);
const dLensTmp = new Uint8Array(30);

/** Exact bits of a dynamic block of these counts (header, symbols and EOB, extra bits not included). */
function blockBits(ll, dd) {
  codeLengths(ll, 15, llLensTmp);
  codeLengths(dd, 15, dLensTmp);
  let bits = 3 + planHeader(llLensTmp, dLensTmp).bits;
  for (let s = 0; s < 286; s++) bits += ll[s] * llLensTmp[s];
  for (let s = 0; s < 30; s++) bits += dd[s] * dLensTmp[s];
  return bits;
}

const llTmp = new Uint32Array(286);
const ddTmp = new Uint32Array(30);
/** Exact bits of parse symbols [a, b) written as one dynamic block. */
function rangeBits(p, a, b) {
  countsOf(p, a, b, llTmp, ddTmp);
  return blockBits(llTmp, ddTmp) + extraOf(p, a, b);
}

/** The greedy parse of bytes [s, e): the longest match at each position, when it is `minLen` long or more. */
function greedy(data, m, s, e, out, minLen = 3) {
  for (let i = s; i < e; ) {
    const a = m.start[i];
    const b = m.start[i + 1];
    if (b > a) {
      const l = Math.min(m.len[b - 1], e - i);
      if (l >= minLen) {
        out.push(l, m.dist[b - 1]);
        i += l;
        continue;
      }
    }
    out.push(0, data[i]);
    i++;
  }
}

/** Running symbol counts of a parse at every `chunk` symbols, so any range of whole chunks is weighed quickly. */
function chunkPrefix(p, chunk) {
  const nc = Math.ceil(p.n / chunk);
  const ll = new Uint32Array((nc + 1) * 286);
  const dd = new Uint32Array((nc + 1) * 30);
  const x = new Float64Array(nc + 1);
  const curL = new Uint32Array(286);
  const curD = new Uint32Array(30);
  let cx = 0;
  for (let c = 0; c < nc; c++) {
    const end = Math.min(p.n, (c + 1) * chunk);
    for (let i = c * chunk; i < end; i++) {
      const l = p.len[i];
      if (l === 0) curL[p.val[i]]++;
      else {
        curL[LEN_SYM[l]]++;
        const ds = DIST_SYM[p.val[i]];
        curD[ds]++;
        cx += LEN_EXTRA[l] + DIST_XBITS[ds];
      }
    }
    ll.set(curL, (c + 1) * 286);
    dd.set(curD, (c + 1) * 30);
    x[c + 1] = cx;
  }
  return { nc, chunk, ll, dd, x };
}

/** Exact bits of chunks [a, b) of a parse written as one dynamic block. */
function chunkBits(pre, a, b) {
  const { ll, dd } = pre;
  for (let s = 0; s < 286; s++) llTmp[s] = ll[b * 286 + s] - ll[a * 286 + s];
  for (let s = 0; s < 30; s++) ddTmp[s] = dd[b * 30 + s] - dd[a * 30 + s];
  llTmp[256] = 1;
  return blockBits(llTmp, ddTmp) + pre.x[b] - pre.x[a];
}

/**
 * The cheapest split of parse symbols [0, p.n) into blocks: the best partition over `cands` evenly spaced candidate
 * points by dynamic programming on each block's exact size, then each point moved to the best place within a step
 * either side, on a grid `fine` times finer. Returns the symbol indices that start each block after the first.
 */
function splitOptimal(p, cands, fine) {
  if (p.n < 2 * cands) return [];
  const step = Math.ceil(p.n / cands);
  const pre = chunkPrefix(p, step);
  const nc = pre.nc;
  const best = new Float64Array(nc + 1).fill(Infinity);
  const from = new Int32Array(nc + 1);
  best[0] = 0;
  for (let j = 1; j <= nc; j++) {
    for (let i = 0; i < j; i++) {
      const c = best[i] + chunkBits(pre, i, j);
      if (c < best[j]) {
        best[j] = c;
        from[j] = i;
      }
    }
  }
  const cuts = [];
  for (let j = from[nc]; j > 0; j = from[j]) cuts.push(j);
  cuts.reverse();
  // Refine each cut on the finer grid, holding its neighbours.
  const sub = Math.max(1, Math.floor(step / fine));
  const fpre = chunkPrefix(p, sub);
  const pts = cuts.map((c) => Math.min(fpre.nc, Math.round((c * step) / sub)));
  for (let k = 0; k < pts.length; k++) {
    const lo = k === 0 ? 0 : pts[k - 1];
    const hi = k + 1 === pts.length ? fpre.nc : pts[k + 1];
    let at = pts[k];
    let atCost = chunkBits(fpre, lo, at) + chunkBits(fpre, at, hi);
    for (let x = Math.max(lo + 1, pts[k] - fine); x <= Math.min(hi - 1, pts[k] + fine); x++) {
      const c = chunkBits(fpre, lo, x) + chunkBits(fpre, x, hi);
      if (c < atCost) {
        atCost = c;
        at = x;
      }
    }
    pts[k] = at;
  }
  return pts.map((x) => Math.min(p.n, x * sub)).filter((x, k, a) => x > 0 && x < p.n && (k === 0 || x > a[k - 1]));
}

/** Bit costs of each litlen and dist symbol from counts (their entropy; an unused symbol a bit dearer than one seen once). */
function costsFromCounts(ll, dd, llCost, dCost) {
  let t = 0;
  for (let s = 0; s < 286; s++) t += ll[s];
  let lt = Math.log2(t);
  for (let s = 0; s < 286; s++) llCost[s] = ll[s] === 0 ? lt + 1 : lt - Math.log2(ll[s]);
  t = 0;
  for (let s = 0; s < 30; s++) t += dd[s];
  lt = Math.log2(Math.max(t, 1));
  for (let s = 0; s < 30; s++) dCost[s] = dd[s] === 0 ? lt + 1 : lt - Math.log2(dd[s]);
}

/** A deterministic 0..1 stream, so a jittered round repeats byte for byte on the next run. */
function lcg(seed) {
  let x = (seed * 2654435761) >>> 0;
  return () => {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    return x / 4294967296;
  };
}

/** Whether the parse skips the lengths a continued position offers as cheaply (exact; off only to test it). */
let PRUNE = true;
const lstep = new Float64Array(259);
const drops = new Uint16Array(259);
const maxGain = new Float64Array(259);

let dpCost = null;
let dpLen = null;
let dpDist = null;

/** The cheapest parse of bytes [s, e) under the symbol costs, appended to `out`. */
let rndNow = null;
function optimalParse(data, m, s, e, llCost, dCost, out, jitter = 0) {
  if (W !== null && !process.env.NO_WASM) return optimalParseWasm(data, s, e, llCost, dCost, out, jitter);
  const n = e - s;
  if (dpCost === null || dpCost.length < n + 1) {
    // Allocated once at the largest size expected (a 1280 x 720 RGBA image), so memory is not churned.
    const size = Math.max(n + 1, 720 * (1280 * 4 + 1) + 1);
    dpCost = new Float64Array(size);
    dpLen = new Uint16Array(size);
    dpDist = new Uint16Array(size);
  }
  const cost = dpCost;
  const plen = dpLen;
  const pdist = dpDist;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  const lcost = new Float64Array(259);
  for (let l = 3; l < 259; l++) lcost[l] = llCost[LEN_SYM[l]] + LEN_EXTRA[l];
  const dsymCost = new Float64Array(30);
  for (let d = 0; d < 30; d++) dsymCost[d] = dCost[d] + DIST_XBITS[d];
  const { start, len, dist, cont } = m;
  // What each length costs over the one a byte shorter, and the lengths where that is negative (a longer length's
  // code can be the cheaper one), which a dominated position must still weigh.
  for (let l = 4; l < 259; l++) lstep[l] = lcost[l] - lcost[l - 1];
  let nDrops = 0;
  for (let l = 4; l < 259; l++) if (lstep[l] < 0) drops[nDrops++] = l;
  // The most a length can cost over the length k bytes shorter, for each k: a position k bytes past an anchor (the last
  // position whose lengths were all weighed, its matches continued since) that costs at least that much more than the
  // anchor has nothing to offer within the anchor's reach that the anchor did not offer as cheaply.
  for (let k = 1; k < 259; k++) {
    let g = -Infinity;
    for (let l = 3; l + k < 259; l++) g = Math.max(g, lcost[l + k] - lcost[l]);
    maxGain[k] = g;
  }
  let anchor = -1;
  let anchorCost = 0;
  let anchorReach = 0;
  for (let i = s; i < e; i++) {
    const j = i - s;
    const c = cost[j];
    if (cont[i] === 0) anchor = -1;
    const lc = c + llCost[data[i]];
    if (lc < cost[j + 1]) {
      cost[j + 1] = lc;
      plen[j + 1] = 1;
    }
    const a = start[i];
    const b = start[i + 1];
    const room = e - i;
    // Dominated: the next position continues this one's matches (each length l > 3 offered here is offered there as
    // l - 1, at the same distance, to the same byte) and costs `delta` more, at most 0. Then only length 3 and the
    // few lengths that cost less than delta over the length a byte shorter can still win from here.
    const delta = cost[j + 1] - c;
    const dominated = PRUNE && cont[i + 1] === 1 && i + 1 < e && delta <= 0;
    // Covered: the targets up to `covered` were offered as cheaply by the anchor; else this position is the anchor.
    let covered = 0;
    if (!dominated && PRUNE) {
      if (anchor >= 0 && i - anchor < 259 && c - anchorCost >= maxGain[i - anchor]) covered = anchorReach;
      else if (b > a) {
        anchor = i;
        anchorCost = c;
        anchorReach = i + Math.min(len[b - 1], room);
      }
    }
    let prevL = 2;
    for (let k = a; k < b; k++) {
      let L = len[k];
      if (L > room) L = room;
      if (L <= prevL) break;
      const d = dist[k];
      const dc = jitter > 0 ? c + dsymCost[DIST_SYM[d]] + rndNow() * jitter : c + dsymCost[DIST_SYM[d]];
      if (i + L <= covered) {
        prevL = L;
        continue;
      }
      if (i + prevL < covered) prevL = covered - i;
      if (dominated) {
        if (prevL === 2) {
          const nc = dc + lcost[3];
          if (nc < cost[j + 3]) {
            cost[j + 3] = nc;
            plen[j + 3] = 3;
            pdist[j + 3] = d;
          }
        }
        for (let q = 0; q < nDrops; q++) {
          const l = drops[q];
          if (l <= prevL || l > L || lstep[l] >= delta) continue;
          const nc = dc + lcost[l];
          if (nc < cost[j + l]) {
            cost[j + l] = nc;
            plen[j + l] = l;
            pdist[j + l] = d;
          }
        }
        prevL = L;
        continue;
      }
      for (let l = prevL + 1; l <= L; l++) {
        const nc = dc + lcost[l];
        if (nc < cost[j + l]) {
          cost[j + l] = nc;
          plen[j + l] = l;
          pdist[j + l] = d;
        }
      }
      prevL = L;
    }
  }
  // Walk back from the end, then append in order.
  const first = out.n;
  for (let j = n; j > 0; ) {
    const l = plen[j];
    if (l === 1) out.push(0, data[s + j - 1]);
    else out.push(l, pdist[j]);
    j -= l;
  }
  // Reverse the symbols appended.
  for (let x = first, y = out.n - 1; x < y; x++, y--) {
    let t = out.len[x];
    out.len[x] = out.len[y];
    out.len[y] = t;
    t = out.val[x];
    out.val[x] = out.val[y];
    out.val[y] = t;
  }
  return cost[n];
}

/** Write parse symbols [a, b) as one dynamic block. */
function writeBlock(w, p, a, b, last) {
  const ll = new Uint32Array(286);
  const dd = new Uint32Array(30);
  countsOf(p, a, b, ll, dd);
  // The code lengths of the counts, or of the counts evened out for a cheaper header: whichever block is smaller.
  const llChoices = [codeLengths(ll, 15), codeLengths(rleFriendly(ll), 15)];
  const dChoices = [codeLengths(dd, 15), codeLengths(rleFriendly(dd), 15)];
  let best = null;
  for (const llL of llChoices) {
    for (const dL of dChoices) {
      const hh = planHeader(llL, dL);
      let bits = hh.bits;
      for (let x = 0; x < 286; x++) bits += ll[x] * llL[x];
      for (let x = 0; x < 30; x++) bits += dd[x] * dL[x];
      if (best === null || bits < best.bits) best = { bits, llLens: llL, dLens: dL, h: hh };
    }
  }
  const { llLens, dLens, h } = best;
  const llCodes = canonicalCodes(llLens);
  const dCodes = canonicalCodes(dLens);
  w.bits(last ? 1 : 0, 1);
  w.bits(2, 2);
  w.header(h);
  for (let i = a; i < b; i++) {
    const l = p.len[i];
    if (l === 0) {
      const v = p.val[i];
      w.bits(llCodes[v], llLens[v]);
    } else {
      const ls = LEN_SYM[l];
      w.bits(llCodes[ls], llLens[ls]);
      if (LEN_EXTRA[l] > 0) w.bits(l - LEN_BASE[ls - 257], LEN_EXTRA[l]);
      const d = p.val[i];
      const ds = DIST_SYM[d];
      w.bits(dCodes[ds], dLens[ds]);
      if (DIST_XBITS[ds] > 0) w.bits(d - DIST_BASE[ds], DIST_XBITS[ds]);
    }
  }
  w.bits(llCodes[256], llLens[256]);
}

/** A copy of parse symbols [a, b). */
function sliceParse(p, a, b) {
  const q = new Parse(Math.max(16, b - a));
  q.len.set(p.len.subarray(a, b));
  q.val.set(p.val.subarray(a, b));
  q.n = b - a;
  return q;
}

/** The byte offset each parse symbol index in `points` (ascending) starts at. */
function byteOffsets(p, points) {
  const out = [];
  let pos = 0;
  let k = 0;
  for (let i = 0; i <= p.n && k < points.length; i++) {
    while (k < points.length && points[k] === i) {
      out.push(pos);
      k++;
    }
    if (i < p.n) pos += p.len[i] === 0 ? 1 : p.len[i];
  }
  return out;
}

const llIt = new Uint32Array(286);
const ddIt = new Uint32Array(30);
const llCostIt = new Float64Array(286);
const dCostIt = new Float64Array(30);

// Parses no longer needed, kept for the next round to write into rather than allocating anew.
const spare = [];

function takeParse(cap) {
  for (let k = spare.length - 1; k >= 0; k--) {
    if (spare[k].len.length >= cap) {
      const p = spare.splice(k, 1)[0];
      p.n = 0;
      return p;
    }
  }
  return new Parse(cap);
}

function giveParse(p) {
  if (spare.length < 8) spare.push(p);
}

/** One round of a trajectory {trial, best, bits} over bytes [s, e): costs from its last parse, a new parse. */
function step(data, m, s, e, tr, jitter = 0) {
  const old = tr.trial;
  countsOf(old, 0, old.n, llIt, ddIt);
  costsFromCounts(llIt, ddIt, llCostIt, dCostIt);
  // A converged parse repeats itself; a randomised round prices every match a nudge dearer at random so it explores
  // near ties instead (zopfli's randomised rounds). Deterministic: the seed is the trajectory's round number.
  if (jitter > 0) rndNow = lcg(tr.seed++);
  const next = takeParse(Math.max(1024, Math.min(e - s, 2 * old.n)));
  optimalParse(data, m, s, e, llCostIt, dCostIt, next, jitter);
  const bits = rangeBits(next, 0, next.n);
  tr.trial = next;
  let gain = false;
  if (bits < tr.bits) {
    if (tr.best !== old) giveParse(tr.best);
    tr.bits = bits;
    tr.best = next;
    gain = true;
  }
  if (old !== tr.best) giveParse(old);
  return gain;
}

/**
 * The cheapest parse found of bytes [s, e). Each seed (a parse of them) starts a trajectory whose rounds take their
 * costs from its last parse; with several seeds each runs `probe` rounds and the cheapest goes on alone, until
 * `iterations` rounds in all or `patience` rounds without a gain. Returns {parse, bits}.
 */
function optimizeRange(data, m, s, e, seeds, iterations, patience, probe, jitter = 0) {
  const trs = seeds.map((seed, k) => ({ trial: seed, best: seed, bits: rangeBits(seed, 0, seed.n), seed: k + 1 }));
  let it = 0;
  let k0 = 0;
  if (trs.length > 1) {
    for (const tr of trs) for (let k = k0 = 0; k < probe; k++) step(data, m, s, e, tr);
    it = probe;
  }
  const tr = trs.reduce((x, y) => (y.bits < x.bits ? y : x));
  for (let stale = 0; it < iterations && stale < patience; it++) stale = step(data, m, s, e, tr, jitter) ? 0 : stale + 1;
  return { parse: tr.best, bits: tr.bits };
}

/** Optimise each block between byte bounds from its seeds (seedsOf(k, s, e) for block k); returns {parse, starts, bits}. */
function optimizeBlocks(data, m, bounds, seedsOf, iterations, patience, probe, jitter) {
  const out = new Parse(1 << 16);
  const starts = [];
  let bits = 0;
  for (let k = 0; k + 1 < bounds.length; k++) {
    const s = bounds[k];
    const e = bounds[k + 1];
    const r = optimizeRange(data, m, s, e, seedsOf(k, s, e), iterations, patience, probe, jitter);
    starts.push(out.n);
    for (let i = 0; i < r.parse.n; i++) out.push(r.parse.len[i], r.parse.val[i]);
    bits += r.bits;
  }
  starts.push(out.n);
  return { parse: out, starts, bits };
}

/**
 * Raw DEFLATE of `data`. Options: depth (the match finder's), warmup (rounds over the whole data as one block),
 * splits (rounds of splitting the parse so far into blocks and optimising each), cands (the split points weighed),
 * iterations, patience, literalSeed, literalBits and probe (each block's rounds: optimizeRange), prune (optimalParse), log (a
 * function told what each stage reached).
 */
export function deflateRaw(data, { depth = 512, warmup = 1, splits = 1, cands = 64, iterations = 3, patience = 2, literalSeed = 32, literalBits = 0.4, probe = 2, prune = true, jitter = 0, log = null } = {}) {
  const lap = (what) => {
    if (log !== null) log(what);
  };
  PRUNE = prune;
  const useWasm = W !== null && !process.env.NO_WASM;
  const m = useWasm ? wasmSetup(data, depth) : findMatches(data, { depth });
  lap('matches');
  const g = new Parse(1 << 16);
  greedy(data, m, 0, data.length, g);
  // The whole data as one block first: its statistics price the symbols every block then starts from.
  const whole = optimizeRange(data, m, 0, data.length, [g], warmup, warmup, 0);
  let res = { parse: whole.parse, starts: [0, whole.parse.n], bits: whole.bits };
  lap(`warm-up ${whole.bits >> 3}`);
  for (let round = 0; round < splits; round++) {
    const prev = res;
    const points = [0, ...splitOptimal(prev.parse, cands, 8), prev.parse.n];
    const bounds = byteOffsets(prev.parse, points);
    // Seed each block with the symbols of the parse so far that fall in it and, from `literalSeed` on, with a greedy
    // parse of its long matches only, whose plentiful literals price literals as cheaply as a block of photo-like
    // pixels may need (the costs from the whole image make them dear, and rounds from there drift down slowly).
    const seedsOf = (k, s, e) => {
      const seeds = [sliceParse(prev.parse, points[k], points[k + 1])];
      // Only a block dear enough to hold photo-like pixels (`literalBits` bits a byte or more) is worth the second.
      if (literalSeed > 0 && rangeBits(seeds[0], 0, seeds[0].n) >= literalBits * (e - s)) {
        const q = new Parse(1024);
        greedy(data, m, s, e, q, literalSeed);
        seeds.push(q);
      }
      return seeds;
    };
    const next = optimizeBlocks(data, m, bounds, seedsOf, iterations, patience, probe, jitter);
    lap(`split ${bounds.length - 1} blocks ${next.bits >> 3}`);
    if (next.bits >= prev.bits) break;
    res = next;
  }
  const w = new BitWriter(data.length >>> 3);
  const { parse, starts } = res;
  for (let k = 0; k + 1 < starts.length; k++) writeBlock(w, parse, starts[k], starts[k + 1], k + 2 === starts.length);
  return w.finish();
}

/** Adler-32 of the bytes. */
export function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** A zlib stream (RFC 1950) around the raw DEFLATE of `data`. */
export function zlibOf(data, opts) {
  const raw = deflateRaw(data, opts);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[raw.length + 2] = ad >>> 24;
  out[raw.length + 3] = (ad >>> 16) & 255;
  out[raw.length + 4] = (ad >>> 8) & 255;
  out[raw.length + 5] = ad & 255;
  return out;
}

// ---- wasm: the match finder and the parse DP (dp.c, fm.c), same algorithms, one call per deflate ----
let W = null;
try {
  const mod = new WebAssembly.Module(readFileSync(new URL('./dp.wasm', import.meta.url)));
  W = new WebAssembly.Instance(mod, {}).exports;
  W.tables();
} catch {
  W = null;
}
let wasmPairs = 0;
const heap8 = () => new Uint8Array(W.memory.buffer);
const heap16 = () => new Uint16Array(W.memory.buffer);
const heap32 = () => new Int32Array(W.memory.buffer);
const heapF = () => new Float64Array(W.memory.buffer);

/** Place the data in wasm, find its matches there and hand the lists to the parse; one pass per call. */
function wasmSetup(data, depth) {
  const BASE = 1 << 21;
  const n = data.length;
  // Two grows: the finder's own size first, then the parse's, which depends on the pair count it returns.
  let pages = Math.ceil((BASE + (1 << 20) * 4 + n * 46 + 131072) / 65536);
  let have = W.memory.buffer.byteLength / 65536;
  if (pages > have) W.memory.grow(pages - have);
  W.fm_base(BASE);
  const fmEnd = W.fm_place(n);
  const dp0 = W.fm_data();
  heap8().set(data, dp0);
  heap8().fill(0, dp0 + n, dp0 + n + 8); // the JS finder reads past the end into zero padding
  wasmPairs = W.fm_run(n, depth);
  W.setbase((fmEnd + 15) & ~15);
  pages = Math.ceil(((fmEnd + 15) + (n + 1) * 26 + wasmPairs * 6 + 400000) / 65536);
  have = W.memory.buffer.byteLength / 65536;
  if (pages > have) W.memory.grow(pages - have);
  const dps = W.place(n, wasmPairs, n);
  if (dps > W.memory.buffer.byteLength) throw new Error('wasm out of memory');
  heap8().set(data, W.p_data()); // the parse prices literals off its own copy of the bytes
  heap32().set(heap32().subarray(W.fm_start() / 4, W.fm_start() / 4 + n + 1), W.p_start() / 4);
  heap16().set(heap16().subarray(W.fm_len() / 2, W.fm_len() / 2 + wasmPairs), W.p_len() / 2);
  heap16().set(heap16().subarray(W.fm_dist() / 2, W.fm_dist() / 2 + wasmPairs), W.p_dist() / 2);
  heap8().set(heap8().subarray(W.fm_cont(), W.fm_cont() + n + 1), W.p_cont());
  // Zero-copy views for the stages that still run in JS (the greedy seed).
  const h32 = heap32();
  const h16 = heap16();
  const h8 = heap8();
  return {
    start: h32.subarray(W.p_start() / 4, W.p_start() / 4 + n + 1),
    len: h16.subarray(W.p_len() / 2, W.p_len() / 2 + wasmPairs),
    dist: h16.subarray(W.p_dist() / 2, W.p_dist() / 2 + wasmPairs),
    cont: h8.subarray(W.p_cont(), W.p_cont() + n + 1),
  };
}

let wasmSeed = 1;
/** The wasm DP: costs in, the parse out, in the order the JS path would have pushed it. */
function optimalParseWasm(data, s, e, llCost, dCost, out, jitter) {
  heapF().set(llCost, W.p_ll() / 8);
  heapF().set(dCost, W.p_dc() / 8);
  const bits = W.dp(s, e, jitter, wasmSeed++);
  const n = e - s;
  const plen = heap16().subarray(W.p_plen() / 2, W.p_plen() / 2 + n + 1);
  const pdist = heap16().subarray(W.p_pdist() / 2, W.p_pdist() / 2 + n + 1);
  const first = out.n;
  for (let j = n; j > 0; ) {
    const l = plen[j];
    if (l === 1) out.push(0, data[s + j - 1]);
    else out.push(l, pdist[j]);
    j -= l;
  }
  for (let x = first, y = out.n - 1; x < y; x++, y--) {
    let t = out.len[x];
    out.len[x] = out.len[y];
    out.len[y] = t;
    t = out.val[x];
    out.val[x] = out.val[y];
    out.val[y] = t;
  }
  return bits;
}
