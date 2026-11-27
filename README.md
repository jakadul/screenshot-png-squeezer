# screenshot-png-squeezer

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/jakadul/screenshot-png-squeezer/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/jakadul/screenshot-png-squeezer/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Rewrites 1280 x 720 RGBA screenshots as the smallest lossless PNG it can find, in plain Node (no dependencies),
deterministically, inside one 60-second budget for a set of eight.

| file | job |
| --- | --- |
| `main.ts` | reads each `/input/<id>/image.png`, picks the form and filters, writes `/output/<id>/image.png` |
| `png.mjs` | PNG chunks, CRC-32, and the input decoder |
| `forms.mjs` | colour forms (palette, grey, RGB, RGBA, tRNS key) and the per-row filter heuristics |
| `matches.mjs` | LZ77 match finder: binary trees per 3-byte hash, Pareto list of matches per position |
| `deflate.mjs` | the DEFLATE encoder: block splitting and an iterated shortest-path parse |
| `huffman.mjs` | length-limited Huffman codes, the cheapest code-length header, the bit writer |

## How it squeezes

1. **Form.** At most 256 colours and not grey: a palette (non-opaque entries first, so tRNS stays short). All grey:
   grey, or grey plus alpha. Otherwise RGB or RGBA, with a tRNS colour key instead of alpha when one fully transparent
   value allows it.
2. **Filters.** Each form is weighed by zlib (level 7) under unfiltered rows, Sub, Up, Paeth, a distinct-pairs
   heuristic and per-row brute force; the smallest goes on. zlib only ranks the choices; it does not write the file.
3. **DEFLATE.** Every position's matches come from the binary-tree match finder (depth 512). The parse is a shortest
   path over bit costs taken from the previous parse's own statistics (zopfli's idea). It weighs every length of
   every match, but skips a position when the next one only continues its matches at no greater cost, which is exact
   and skips most positions of a screenshot. One round over the whole image
   sets the prices. Then the parse is split into blocks by dynamic programming over 64 candidate points, using each
   block's exact Huffman size, and each point is refined on a grid eight times finer. Each block is then re-parsed
   from the symbols it already had and, when it costs 0.4 bits a byte or more, also from a greedy parse that keeps
   only matches of 32 bytes or more. That second seed makes literals cheap, which photo-like regions need; starting
   from whole-image prices they would only drift there slowly. Huffman codes are length-limited by package-merge. The code-length header uses the cheapest of
   its eight run-length variants.
4. **Safety.** The stream is inflated back and compared before it is kept, and any failure falls back to zlib, so
   every instance is answered.

On the kit's practice set this scores 789,291, against 420,399 for the house baseline (fixed-paeth). It takes about
24 s on one core under Node 22.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
