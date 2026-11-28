// Squeeze each screenshot into the smallest PNG this program finds, losslessly. For each image in /input/<id>/:
//   1. read it to RGBA (png.mjs) and list the forms it can take: a palette when it has at most 256 colours, grey or
//      grey and alpha when every pixel is grey, RGB or RGBA otherwise, a tRNS colour key in place of an alpha channel
//      when one fully transparent value allows it (forms.mjs);
//   2. weigh each form under each per-row filter choice by zlib at level 7 (fast, in C, and ranking the choices as
//      level 9 does on nearly every screenshot), the PLTE and tRNS chunks included;
//   3. write the winner's filtered rows with this program's own DEFLATE (deflate.mjs: block splitting and a
//      shortest-path parse over the real bit costs), checked by inflating it back; zlib's stream stands in if that
//      check ever fails or zlib's is smaller.
// Everything is decided by the data alone (no clock), so two runs write the same bytes.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { deflateSync, inflateSync } from 'node:zlib';
import { zlibOf } from './deflate.mjs';
import { applyFilters, chooseFilters, formsOf } from './forms.mjs';
import { ihdr, readPng, writePng } from './png.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// The garbage collector, called between stages: the per-row zlib trials of brute force leave native memory that
// V8 frees only lazily, and the sandbox allows 512 MB.
setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function squeeze(rgba, width, height) {
  let best = null;
  let spare = null;
  let unfilteredAll = 0;
  for (const form of formsOf(rgba)) {
    // A palette image (flat colours) is smallest unfiltered on every screenshot tried; the others are screened under
    // the fixed filters that ever won or came close, then brute force unless no filter came near unfiltered rows.
    const choices = form.colourType === 3 ? [0] : [0, 1, 2, 4, 'pairs', 'brute'];
    let unfiltered = 0;
    let filteredBest = Infinity;
    for (const how of choices) {
      if (how === 'brute' && filteredBest > unfiltered * 1.1) continue;
      const types = chooseFilters(form, width, height, how);
      // Two buffers serve every trial: the best so far and the one being tried.
      const size = height * (width * form.bpp + 1);
      let data = spare !== null && spare.length === size ? spare : new Uint8Array(size);
      spare = null;
      data = applyFilters(form, width, height, types, data);
      const z = deflateSync(data, { level: 4, memLevel: 8 });
      const bytes = z.length + chunkBytes(form);
      if (how === 0) { unfiltered = bytes; unfilteredAll = bytes; }
      else filteredBest = Math.min(filteredBest, bytes);
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, how, data, zlib: z, bytes };
      } else spare = data;
    }
  }
  gc();
  // Screenshots mix regions: a toolbar and a photo do not want the same filters. Where the two plans are close,
  // band the winner both ways round a cut (brute above, or unfiltered above) and keep the cheaper band. The plan
  // is decided by cheap zlib first so only one expensive parse runs, whatever it picks.
  let plan = best.data;
  let planZlib = best.zlib.length;
  const unfilteredBytes = unfilteredAll;
  // Banded rows only pay where the two plans are close, or where brute owns most of the image and a small head of
  // unfiltered rows helps (i003 shape). Neither: a plain unfiltered screenshot.
  const gap = Math.abs(best.bytes / unfilteredBytes - 1);
  if (best.form.plte === null && (gap < 0.15 || (gap > 0.4 && gap < 0.5))) {
    const brute = chooseFilters(best.form, width, height, 'brute');
    for (const [frac, flip] of [[0.5, false], [0.32, true], [0.42, true]]) {
      const cut = Math.floor(height * frac);
      const types = new Uint8Array(height);
      for (let y = 0; y < height; y++) types[y] = (y < cut) !== flip ? brute[y] : 0;
      const data = applyFilters(best.form, width, height, types);
      const z = deflateSync(data, { level: 4, memLevel: 8 }).length;
      // zlib 4 under-ranks what our own parse does on banded rows; 3% is its margin of error here.
      if (z < planZlib * 1.03) { plan = data; planZlib = z; }
    }
  }
  // Our stream is kept only when zlib inflates it back to exactly the filtered rows (and it is the smaller).
  // Points per byte rise as the image's own scale falls, so the little instances get the deeper parse.
  // Every instance's bytes cost the same wall second, but a byte is worth 13x more on the smallest ones: spend there.
  const K =
    plan.length < 1200000
      ? { iterations: 16, patience: 10, depth: 1536 }
      : best.form.bpp === 4
        ? { iterations: 14, patience: 8, depth: 2048 }
        : { iterations: 14, patience: 8, depth: 2048 };
  const mine = zlibOf(plan, K);
  const exact = Buffer.from(inflateSync(mine)).equals(Buffer.from(plan.buffer, plan.byteOffset, plan.length));
  return pngOf(width, height, best.form, exact && mine.length < best.zlib.length ? mine : best.zlib);
}

function pngOf(width, height, form, idat) {
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat], ['IEND', new Uint8Array(0)]);
  return writePng(chunks);
}

for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = readPng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  let png;
  try {
    png = squeeze(rgba, width, height);
  } catch (e) {
    if (process.env.DBG) console.error(id, e && e.message);
    // Never leave an instance unanswered: the RGBA rows unfiltered, by zlib.
    const form = { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
    png = pngOf(width, height, form, deflateSync(applyFilters(form, width, height, new Uint8Array(height)), { level: 9 }));
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
  gc();
}
