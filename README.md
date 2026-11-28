# PNG Squeeze — Squeeze screenshots into the smallest PNG

make.fun bounty `png-squeeze-01-run-20261127` ($100) — entry by @jnesarimas-create.

## What it does

`main.ts` (Node 22, pure built-ins, no dependencies) rewrites each 1280×720 RGBA screenshot as the smallest possible lossless PNG:

- Lossless colour-type reduction (palette / grey / RGB / RGBA + trimmed tRNS), never altering RGB under fully transparent pixels.
- Per-row filter search (None / Sub / Up / Average / Paeth) with min-sum and entropy screening.
- Optimal-parsing DEFLATE engine: hash-chain matcher with stride probes, anchored DP with crossed-anchor re-basing, Package-Merge length-limited Huffman, 2 cost-model iterations, block splitting, dynamic/fixed per block. Each image is encoded with both zlib-9 and the optimal parser; the smaller IDAT wins.
- Deterministic: two runs produce byte-identical output. No clock, env, or network use. Runs in ~34–51 s for a set of 8 on 1 CPU.

## Verified

- grade-local (process driver), practice set: **719,382** — 8/8 answered, all valid and pixel-exact, deterministic regrade byte-for-byte.
- Multi-seed (40 fresh images, 5 sets): mean **718,761**.

## Files

- `main.ts` — the whole entry (single file, 43,292 bytes).
