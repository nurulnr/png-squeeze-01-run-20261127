# png-squeeze-01 — smallest lossless PNG for screenshots

Entry for the make.fun bounty
[Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127)
($100, entries close 29 Nov 2026).

`main.ts` (Node 22, standard library only) reads each 1280×720 screenshot from
`/input/<id>/image.png` and writes a lossless, pixel-exact PNG to
`/output/<id>/image.png`.

What it does, per instance:

- Decodes the stored PNG itself (zlib inflate + a general unfilter).
- Picks the smallest colour form that is still exact: palette (≤ 256 colours,
  with `tRNS` when any alpha < 255), grey, grey+alpha, RGB, or RGBA.
  Fully transparent pixels keep their exact RGB.
- Chooses filters per scanline from a small set of strategies (all-none,
  all-Paeth, per-row best by a cheap cost heuristic, adaptive), screening each
  candidate with zlib and keeping the smallest.
- Compresses the winner with a from-scratch optimal-parsing deflate
  (hash-chain longest matches, shortest-path parse under a frequency cost
  model, length-limited dynamic Huffman via package-merge), falling back to
  zlib level 9 whenever that is smaller; the emitted stream is inflated and
  compared before it is used.
- Writes only `IHDR`, `PLTE` (palette only), `tRNS` (when needed), one `IDAT`
  zlib stream, and `IEND`, with correct CRCs, bit depth 8, non-interlaced.

Deterministic: the work is budgeted by input size, never by the clock, so two
runs on the same set write byte-identical output. On the practice set it runs
in ~33 s (limit 60 s) and scores ≈ 723,500, well above the house baseline
(fixed-paeth ≈ 420,400).

## How to run

```sh
MAKEFUN_INPUT_DIR=<input dir> MAKEFUN_OUTPUT_DIR=<output dir> node main.ts
```

`main.ts` is the whole program — no install step, no network.
