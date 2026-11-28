// png-squeeze-01 entry, stage 2: exact lossless foundation + optimal-parsing DEFLATE.
// One program answers 8 screenshots (1280x720 RGBA) in one run: for each image it
// picks the smallest exact PNG form (palette / grey / grey+alpha / RGB / RGBA, with a
// tRNS key where one transparent value covers every non-opaque pixel), screens the
// filter choices the kit's scale compressor screens, and writes the winner with
// zlib level 9 or the optimal parser (whichever is smaller, per image, with
// block splitting). Pure Node built-ins, deterministic, no clock, no network.
import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const W = 1280;
const H = 720;

// ---------------------------------------------------------------- PNG basics

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------------------------------------------------------------- PNG decode

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = SIGNATURE.length;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- filters

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

function filtered(samples, width, height, bpp, choice, raw) {
  const stride = width * bpp;
  if (raw === undefined) raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const SCREEN = { level: 6, memLevel: 8 };
const FINAL = { level: 9, memLevel: 8 };

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

function encode(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, data, bytes };
      } else spare = data;
    }
  }
  const data = best.data;
  const rowLen = width * best.form.bpp + 1;
  // zlib level 9, then its own op sequence re-encoded (optimal Huffman + blocks).
  const z9 = deflateSync(data, FINAL);
  let idat = z9;
  const z9ops = inflateOps(z9.subarray(2, z9.length - 4));
  const z9best = encodeOpsBest(z9ops.ops, z9ops.dists, data);
  if (z9best.length < idat.length) idat = z9best;
  // Optimal parse (2 cost-model iterations), block-split, keep if smaller.
  const optbest = deflateOptimal(data, rowLen, best.form.bpp, 2);
  if (optbest.length < idat.length) idat = optbest;
  const chunks = [['IHDR', ihdrOf(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal-parsing DEFLATE
// Pure TS/JS, deterministic, no clock/env/network. Anchored optimal parse: a fast
// greedy/lazy pass finds long matches ("anchors"); the DP optimises only the gaps
// between anchors, where matches are short. A match that crosses an anchor start
// re-bases the anchor to start at the crossing point (same distance, shorter
// length). Package-merge Huffman (15-bit), dynamic/fixed per block, block splitting.

// ------------------------------------------------------------ Huffman lengths
// Package-merge (Larmore & Przytycka): optimal length-limited Huffman code.
// freq: array of counts; maxBits: L. Returns array of code lengths (0 = unused).
function huffLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Array(n).fill(0);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  used.sort((a, b) => freq[a] - freq[b] || a - b);
  const m = used.length;
  // Current list of items {value, members}; start with the smallest-denomination coins.
  let cur = [];
  for (let j = 0; j < m; j++) cur.push({ value: freq[used[j]], members: [j] });
  for (let round = 0; round < maxBits; round++) {
    cur.sort((a, b) => a.value - b.value);
    if (round === maxBits - 1) {
      // Final round: package the 2^-1 items into denomination-1 items, then select
      // the m-1 least-value ones; h_i counts a symbol's coins among the selected.
      const pkgs = [];
      const pairs = Math.floor(cur.length / 2);
      for (let i = 0; i < pairs; i++) {
        const a = cur[2 * i], b = cur[2 * i + 1];
        pkgs.push({ value: a.value + b.value, members: a.members.concat(b.members) });
      }
      pkgs.sort((a, b) => a.value - b.value);
      const take = pkgs.slice(0, m - 1);
      for (const item of take) for (const j of item.members) lengths[used[j]]++;
      break;
    }
    const next = [];
    const pairs = Math.floor(cur.length / 2);
    for (let i = 0; i < pairs; i++) {
      const a = cur[2 * i], b = cur[2 * i + 1];
      next.push({ value: a.value + b.value, members: a.members.concat(b.members) });
    }
    // Odd leftover (largest) is set aside and dropped.
    for (let j = 0; j < m; j++) next.push({ value: freq[used[j]], members: [j] });
    cur = next;
  }
  return lengths;
}

function huffCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Array(n).fill(0);
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = nextCode[l]++;
  }
  return { codes, lengths };
}

// ------------------------------------------------------------ bit writer
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return new Uint8Array(this.bytes);
  }
  get bitLength() { return this.bytes.length * 8 + this.nbits; }
}

// ------------------------------------------------------------ DEFLATE tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int16Array(259);
const LEN_EBITS = new Uint8Array(259);
const LEN_EVAL = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const top = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let len = base; len <= top; len++) {
    LEN_SYM[len] = 257 + s;
    LEN_EBITS[len] = LEN_EXT[s];
    LEN_EVAL[len] = len - base;
  }
}
const DIST_SYM = new Int16Array(32769);
const DIST_EBITS = new Uint8Array(32769);
const DIST_EVAL = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const top = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = base; d <= top; d++) {
    DIST_SYM[d] = s;
    DIST_EBITS[d] = DIST_EXT[s];
    DIST_EVAL[d] = d - base;
  }
}

const FIXED_LIT_LEN = new Array(288).fill(8);
for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
const FIXED_DIST_LEN = new Array(30).fill(5);

// ------------------------------------------------------------ matcher
const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const MAX_CHAIN = 64;
const FAST_LEN = 48;

function hash3(d, i) {
  return Math.imul(((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]), 2654435761) >>> (32 - HASH_BITS);
}

// Word view of the data for fast match extension (4 bytes at a time).
let WORDS = null; // Uint32Array view, set per parse
let WORDS_OFF = 0;

// Match candidates at position i (chain does NOT yet contain i). Results are written
// into the reusable `fmRes` struct: fmRes.n candidates in fmRes.len/fmRes.dist
// (Pareto-optimal, longest first), fmRes.bestLen/bestDist the single longest match.
// Zero per-position allocation: probe distances and candidate arrays are scratch.
const fmRes = { n: 0, len: new Int16Array(24), dist: new Int32Array(24), bestLen: 0, bestDist: 0 };
let PROBES = null; // Int32Array of stride probe distances, set per parse

function matchLen(d, i, j, maxLen) {
  let len = 0;
  const wi = i >>> 2;
  const wj = j >>> 2;
  if ((i & 3) === 0 && (j & 3) === 0) {
    const wmax = maxLen >>> 2;
    let w = 0;
    while (w < wmax && WORDS[wi + w] === WORDS[wj + w]) w++;
    len = w << 2;
  }
  while (len < maxLen && d[j + len] === d[i + len]) len++;
  return len;
}

function findMatches(d, i, head, prev, rowLen, bpp) {
  const n = d.length;
  const maxLen = Math.min(258, n - i);
  const r = fmRes;
  r.n = 0;
  r.bestLen = 0;
  r.bestDist = 0;
  if (maxLen < 3) return r;
  const add = (len, dist) => {
    if (len < 3) return;
    if (len > r.bestLen) { r.bestLen = len; r.bestDist = dist; }
    if (r.n < 24) {
      r.len[r.n] = len;
      r.dist[r.n] = dist;
      r.n++;
    } else {
      // Full: replace the shortest stored candidate if the new one is longer.
      let worst = 0;
      for (let k = 1; k < r.n; k++) if (r.len[k] < r.len[worst]) worst = k;
      if (len > r.len[worst]) { r.len[worst] = len; r.dist[worst] = dist; }
    }
  };
  const consider = (j) => {
    if (j < 0 || j >= i || i - j > 32768) return;
    if (d[j] !== d[i] || d[j + 1] !== d[i + 1]) return;
    add(matchLen(d, i, j, maxLen), i - j);
  };
  if (PROBES === null) {
    PROBES = new Int32Array([1, bpp, rowLen, rowLen - bpp, rowLen + bpp, 2 * rowLen, 8 * rowLen]);
  }
  for (let p = 0; p < PROBES.length; p++) {
    const dd = PROBES[p];
    if (dd > 0 && dd <= i) consider(i - dd);
  }
  // Chain walk: always run, but cap probes low when the stride probes already
  // found a long match (a few extra probes still catch a longer/nearer one).
  const cap = r.bestLen >= 32 ? 6 : MAX_CHAIN;
  let j = head[hash3(d, i)];
  let probes = 0;
  while (j >= 0 && probes < cap) {
    consider(j);
    probes++;
    if (r.bestLen >= 96) break;
    if (probes >= 8 && r.bestLen >= 32) break;
    j = prev[j];
  }
  // Pareto prune in place (no sort): drop a candidate if another is longer and nearer.
  let w = 0;
  for (let a = 0; a < r.n; a++) {
    let dom = false;
    for (let b = 0; b < r.n; b++) {
      if (a === b) continue;
      if (r.len[b] >= r.len[a] && r.dist[b] <= r.dist[a] && (r.len[b] > r.len[a] || r.dist[b] < r.dist[a])) { dom = true; break; }
    }
    if (!dom) {
      r.len[w] = r.len[a];
      r.dist[w] = r.dist[a];
      w++;
    }
  }
  r.n = w;
  return r;
}

// ------------------------------------------------------------ optimal parse
// Scratch buffers, grown as needed and reused across images.
function makeScratch(n) {
  return {
    cost: new Float64Array(n + 1),
    prevStart: new Int32Array(n + 1),
    opLen: new Int16Array(n + 1), // match length (0 = literal) of the op ENDING at i
    opDist: new Int32Array(n + 1), // match distance of the op ENDING at i
    head: new Int32Array(HASH_SIZE),
    prev: new Int32Array(n),
  };
}

// Parse data into an LZ77 sequence under a bit-cost model.
// litCost[s], lenCost[len] (3..258), distCost[d] (1..32768) are bit costs.
// Returns {ops, dists, bits}: ops[k] >= 0 literal byte, < 0 match of length -ops[k],
// dists[k] the match distance (0 for literals).
// Anchored optimal parse: a fast greedy/lazy pass finds long matches ("anchors");
// the DP then optimises only the gaps between anchors, where matches are short.
// Anchor matches are taken as given (a >=24 match is near-certainly optimal); gap
// matches may not cross an anchor boundary. Decision positions are gap positions
// plus anchor starts; all transitions land on decision positions.
const ANCHOR = 32;

function parseOptimal(d, litCost, lenCost, distCost, rowLen, bpp, sc) {
  const n = d.length;
  if (d.byteOffset % 4 === 0) { WORDS = new Uint32Array(d.buffer, d.byteOffset, d.length >>> 2); WORDS_OFF = 0; }
  else { const c = d.slice(); WORDS = new Uint32Array(c.buffer, 0, c.length >>> 2); WORDS_OFF = 0; }
  PROBES = new Int32Array([1, bpp, rowLen, rowLen - bpp, rowLen + bpp, 2 * rowLen, 8 * rowLen]);
  const { cost, prevStart, opLen, opDist, head, prev } = sc;
  cost.fill(Infinity, 0, n + 1);
  cost[0] = 0;
  prevStart[0] = -1;
  head.fill(-1);
  const isAnchor = new Uint8Array(n); // 1 at anchor starts
  const anchorLen = new Int16Array(n);
  const anchorDist = new Int32Array(n);
  // Gap candidate storage: flat arrays, offsets per decision position.
  // We store candidates only for gap positions, in visit order.
  const candPos = []; // decision position
  const candOff = []; // offset into candLen/candDist (per decision position, +1 sentinel)
  const candLen = [];
  const candDist = [];
  let i = 0;
  const insert = (p) => {
    if (p + 2 < n) {
      const h = hash3(d, p);
      prev[p] = head[h];
      head[h] = p;
    }
  };
  while (i < n) {
    if (i + 2 >= n) {
      // Tail: literals only.
      candPos.push(i); candOff.push(candLen.length);
      i++;
      continue;
    }
    const fm = findMatches(d, i, head, prev, rowLen, bpp);
    // Snapshot: findMatches reuses the shared fmRes struct, so copy what we need
    // before any further findMatches call (the lookahead below overwrites it).
    const b0 = fm.bestLen;
    const d0 = fm.bestDist;
    const cand = [];
    for (let k = 0; k < fm.n; k++) cand.push([fm.len[k], fm.dist[k]]);
    insert(i);
    if (b0 >= ANCHOR) {
      // Lazy lookahead: is the match at i+1 better (cost-wise) than the match at i?
      let take = true;
      if (i + 3 < n) {
        const fm1 = findMatches(d, i + 1, head, prev, rowLen, bpp);
        if (fm1.bestLen >= 3) {
          const c0 = lenCost[b0] + distCost[d0];
          const c1 = litCost[d[i]] + lenCost[fm1.bestLen] + distCost[fm1.bestDist];
          if (c1 < c0) take = false;
        }
      }
      if (take) {
        isAnchor[i] = 1;
        anchorLen[i] = b0;
        anchorDist[i] = d0;
        // Insert the skipped positions into the chains anyway (cheap hash writes),
        // so later match searches can find near sources inside this anchor region.
        // Only the match SEARCH is skipped there, not the chain insertion.
        for (let p = i + 1; p < i + b0 && p + 2 < n; p++) insert(p);
        i += b0;
        continue;
      }
    }
    // Gap position: store its Pareto candidates.
    candPos.push(i);
    candOff.push(candLen.length);
    for (let k = 0; k < cand.length; k++) {
      candLen.push(cand[k][0]);
      candDist.push(cand[k][1]);
    }
    i++;
  }
  candOff.push(candLen.length);
  // Shifted-anchor candidates: a match that crosses an anchor start re-bases the
  // anchor to start at the crossing point (same distance, shorter length), so the
  // DP may cross anchors. shiftDist[q] / shiftLen[q] give that match for q inside
  // an anchor [a, a+L): length a+L-q at the anchor's distance.
  const shiftDist = new Int32Array(n);
  const shiftLen = new Int16Array(n);
  for (let a = 0; a < n; a++) {
    if (!isAnchor[a]) continue;
    const L = anchorLen[a];
    const D = anchorDist[a];
    for (let q = a + 1; q < a + L && q < n; q++) {
      shiftDist[q] = D;
      shiftLen[q] = a + L - q;
    }
  }
  const gapCand = { pos: candPos, off: candOff, len: candLen, dist: candDist };
  // Index into gapCand by position: build a map from position -> candidate index.
  const candIdx = new Int32Array(n).fill(-1);
  for (let k = 0; k < candPos.length; k++) candIdx[candPos[k]] = k;
  for (let p = 0; p < n; p++) {
    const ci = cost[p];
    if (ci === Infinity) continue;
    if (isAnchor[p]) {
      const len = anchorLen[p];
      const nc = ci + lenCost[len] + distCost[anchorDist[p]];
      if (nc < cost[p + len]) {
        cost[p + len] = nc;
        prevStart[p + len] = p;
        opLen[p + len] = len;
        opDist[p + len] = anchorDist[p];
      }
      continue;
    }
    // Literal.
    const lit = ci + litCost[d[p]];
    if (lit < cost[p + 1]) { cost[p + 1] = lit; prevStart[p + 1] = p; opLen[p + 1] = 0; }
    // Shifted-anchor candidate (p inside an anchor: re-base it to start here).
    const sd = shiftDist[p];
    if (sd > 0 && shiftLen[p] >= 3) {
      const slen = shiftLen[p];
      const nc = ci + lenCost[slen] + distCost[sd];
      if (nc < cost[p + slen]) {
        cost[p + slen] = nc;
        prevStart[p + slen] = p;
        opLen[p + slen] = slen;
        opDist[p + slen] = sd;
      }
    }
    const k = candIdx[p];
    if (k < 0) continue;
    const o0 = gapCand.off[k], o1 = gapCand.off[k + 1];
    for (let o = o0; o < o1; o++) {
      const len = gapCand.len[o];
      const dist = gapCand.dist[o];
      const nc = ci + lenCost[len] + distCost[dist];
      if (nc < cost[p + len]) {
        cost[p + len] = nc;
        prevStart[p + len] = p;
        opLen[p + len] = len;
        opDist[p + len] = dist;
      }
    }
  }
  // Backtrack.
  const ops = [];
  const dists = [];
  let p = n;
  while (p > 0) {
    const s = prevStart[p];
    const len = opLen[p];
    if (len === 0) { ops.push(d[s]); dists.push(0); }
    else { ops.push(-len); dists.push(opDist[p]); }
    p = s;
  }
  ops.reverse();
  dists.reverse();
  return { ops, dists, bits: cost[n] };
}

// Frequencies of a sequence.
function seqFreq(ops, dists) {
  const litFreq = new Array(288).fill(0);
  const distFreq = new Array(30).fill(0);
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op >= 0) litFreq[op]++;
    else {
      litFreq[LEN_SYM[-op]]++;
      distFreq[DIST_SYM[dists[k]]]++;
    }
  }
  litFreq[256]++; // end of block
  return { litFreq, distFreq };
}

// Cost arrays from Huffman lengths.
function costArrays(litLen, distLen) {
  const litCost = new Float64Array(288);
  for (let s = 0; s < 288; s++) litCost[s] = litLen[s] || 0;
  const lenCost = new Float64Array(259);
  for (let len = 3; len <= 258; len++) lenCost[len] = litLen[LEN_SYM[len]] + LEN_EBITS[len];
  const distCost = new Float64Array(32769);
  for (let dist = 1; dist <= 32768; dist++) distCost[dist] = distLen[DIST_SYM[dist]] + DIST_EBITS[dist];
  return { litCost, lenCost, distCost };
}

// ------------------------------------------------------------ block encoding
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Encode one sequence as a dynamic block (last=true/false). Returns bit length written.
function writeDynamicBlock(w, ops, dists, litLen, distLen, last) {
  const litCodes = huffCodes(litLen);
  const distCodes = huffCodes(distLen);
  // Trim trailing zero lengths.
  let hlit = 29;
  while (hlit > 0 && litLen[256 + hlit] === 0) hlit--;
  const HLIT = 257 + hlit;
  let hdist = 29;
  while (hdist > 0 && distLen[hdist] === 0) hdist--;
  const HDIST = 1 + hdist;
  // Lengths to transmit: lit[0..HLIT) + dist[0..HDIST), RLE-coded.
  const all = [];
  for (let i = 0; i < HLIT; i++) all.push(litLen[i]);
  for (let i = 0; i < HDIST; i++) all.push(distLen[i]);
  // RLE into (symbol, extra, extraBits) triples.
  const rle2 = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); rle2.push([18, take - 11, 7]); r -= take; }
      if (r >= 3) { rle2.push([17, r - 3, 3]); r = 0; }
      while (r > 0) { rle2.push([0, 0, 0]); r--; }
    } else {
      rle2.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); rle2.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { rle2.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  // Code-length code frequencies (symbols 0..18).
  const clFreq = new Array(19).fill(0);
  for (const [sym] of rle2) clFreq[sym]++;
  const clLen = huffLengths(clFreq, 7);
  const clCodes = huffCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  // Header.
  w.write(last ? 1 : 0, 1);
  w.write(2, 2); // dynamic
  w.write(HLIT - 257, 5);
  w.write(HDIST - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [sym, extra, ebits] of rle2) {
    w.writeCode(clCodes.codes[sym], clLen[sym]);
    if (ebits > 0) w.write(extra, ebits);
  }
  // Data.
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op >= 0) {
      w.writeCode(litCodes.codes[op], litLen[op]);
    } else {
      const len = -op;
      const dist = dists[k];
      const ls = LEN_SYM[len];
      w.writeCode(litCodes.codes[ls], litLen[ls]);
      if (LEN_EBITS[len] > 0) w.write(LEN_EVAL[len], LEN_EBITS[len]);
      const ds = DIST_SYM[dist];
      w.writeCode(distCodes.codes[ds], distLen[ds]);
      if (DIST_EBITS[dist] > 0) w.write(DIST_EVAL[dist], DIST_EBITS[dist]);
    }
  }
  w.writeCode(litCodes.codes[256], litLen[256]);
}

function writeFixedBlock(w, ops, dists, last) {
  const litCodes = huffCodes(FIXED_LIT_LEN);
  const distCodes = huffCodes(FIXED_DIST_LEN);
  w.write(last ? 1 : 0, 1);
  w.write(1, 2); // fixed
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op >= 0) w.writeCode(litCodes.codes[op], FIXED_LIT_LEN[op]);
    else {
      const len = -op;
      const dist = dists[k];
      const ls = LEN_SYM[len];
      w.writeCode(litCodes.codes[ls], FIXED_LIT_LEN[ls]);
      if (LEN_EBITS[len] > 0) w.write(LEN_EVAL[len], LEN_EBITS[len]);
      const ds = DIST_SYM[dist];
      w.writeCode(distCodes.codes[ds], FIXED_DIST_LEN[ds]);
      if (DIST_EBITS[dist] > 0) w.write(DIST_EVAL[dist], DIST_EBITS[dist]);
    }
  }
  w.writeCode(litCodes.codes[256], FIXED_LIT_LEN[256]);
}

// Adler-32.
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}


// Decode a raw DEFLATE stream into an LZ77 op sequence (no output bytes produced).
// ops[k] >= 0: literal byte; ops[k] < 0: match of length -ops[k], dists[k] its distance.
// Decode a raw DEFLATE stream into an LZ77 op sequence (no output bytes produced).
// ops[k] >= 0: literal byte; ops[k] < 0: match of length -ops[k], dists[k] its distance.


class BitReader {
  constructor(bytes) { this.b = bytes; this.pos = 0; this.acc = 0; this.nbits = 0; }
  read(n) {
    while (this.nbits < n) {
      this.acc |= this.b[this.pos++] << this.nbits;
      this.nbits += 8;
    }
    const v = this.acc & ((1 << n) - 1);
    this.acc >>>= n;
    this.nbits -= n;
    return v;
  }
  align() { this.acc = 0; this.nbits = 0; }
}

// Build a canonical Huffman decoder from lengths: returns a function (br) => symbol.
// Uses a per-length code table for speed: decode by accumulating bits MSB-first.
function makeDecoder(lengths) {
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Array(maxLen + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxLen + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  // Map (len, code) -> symbol via a Map keyed by (code << 5) | len.
  const map = new Map();
  for (let s = 0; s < lengths.length; s++) {
    const l = lengths[s];
    if (l > 0) map.set((nextCode[l] << 5) | l, s);
    if (l > 0) nextCode[l]++;
  }
  return (br) => {
    let c = 0;
    for (let l = 1; l <= maxLen; l++) {
      c = (c << 1) | br.read(1);
      const s = map.get((c << 5) | l);
      if (s !== undefined) return s;
    }
    throw new Error('bad huffman code');
  };
}

for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;

function inflateOps(raw) {
  const br = new BitReader(raw);
  const ops = [];
  const dists = [];
  for (;;) {
    const last = br.read(1);
    const type = br.read(2);
    if (type === 0) {
      br.align();
      const len = br.read(16);
      br.read(16); // nlen
      for (let i = 0; i < len; i++) { ops.push(br.b[br.pos++]); dists.push(0); }
    } else {
      let litLen, distLen;
      if (type === 1) {
        litLen = FIXED_LIT_LEN;
        distLen = FIXED_DIST_LEN;
      } else if (type === 2) {
        const hlit = br.read(5) + 257;
        const hdist = br.read(5) + 1;
        const hclen = br.read(4) + 4;
        const clLen = new Array(19).fill(0);
        for (let k = 0; k < hclen; k++) clLen[CL_ORDER[k]] = br.read(3);
        const clDec = makeDecoder(clLen);
        const all = new Array(hlit + hdist).fill(0);
        let i = 0;
        while (i < hlit + hdist) {
          const sym = clDec(br);
          if (sym < 16) all[i++] = sym;
          else if (sym === 16) {
            const rep = 3 + br.read(2);
            const prev = all[i - 1];
            for (let k = 0; k < rep; k++) all[i++] = prev;
          } else if (sym === 17) {
            const rep = 3 + br.read(3);
            for (let k = 0; k < rep; k++) all[i++] = 0;
          } else {
            const rep = 11 + br.read(7);
            for (let k = 0; k < rep; k++) all[i++] = 0;
          }
        }
        litLen = all.slice(0, hlit);
        distLen = all.slice(hlit);
      } else throw new Error('bad block type ' + type);
      const litDec = makeDecoder(litLen);
      const distDec = makeDecoder(distLen);
      for (;;) {
        const sym = litDec(br);
        if (sym === 256) break;
        if (sym < 256) { ops.push(sym); dists.push(0); }
        else {
          const ls = sym - 257;
          let len = LEN_BASE[ls];
          if (LEN_EXT[ls] > 0) len += br.read(LEN_EXT[ls]);
          const ds = distDec(br);
          let dist = DIST_BASE[ds];
          if (DIST_EXT[ds] > 0) dist += br.read(DIST_EXT[ds]);
          ops.push(-len);
          dists.push(dist);
        }
      }
    }
    if (last) break;
  }
  return { ops, dists };
}

// Expand an op sequence back to bytes (for verification).
function expandOps(ops, dists, outLen) {
  const out = new Uint8Array(outLen);
  let at = 0;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k];
    if (op >= 0) out[at++] = op;
    else {
      const len = -op;
      const dist = dists[k];
      for (let j = 0; j < len; j++) { out[at] = out[at - dist]; at++; }
    }
  }
  return out;
}

// ------------------------------------------------------------ optimal encode
// Zlib wrap: 0x78 0x9C + payload + adler32.
function zlibWrap(payload, data) {
  const out = new Uint8Array(2 + payload.length + 4);
  out[0] = 0x78; out[1] = 0x9c;
  out.set(payload, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

// Encode one op sequence as a single dynamic-or-fixed block (last=true).
function encodeOpsSingle(ops, dists) {
  const { litFreq, distFreq } = seqFreq(ops, dists);
  const litLen = huffLengths(litFreq, 15);
  const distLen = huffLengths(distFreq, 15);
  const wDyn = new BitWriter();
  writeDynamicBlock(wDyn, ops, dists, litLen, distLen, true);
  const dyn = wDyn.finish();
  const wFix = new BitWriter();
  writeFixedBlock(wFix, ops, dists, true);
  const fix = wFix.finish();
  return dyn.length <= fix.length ? dyn : fix;
}

// Encode one op sequence split into blocks of ~blockBytes input bytes each
// (dynamic-or-fixed per block). Returns the zlib stream of the smaller of the
// single-block and split encodings.
const BLOCK_BYTES = 262144;
function encodeOpsBest(ops, dists, data) {
  const single = encodeOpsSingle(ops, dists);
  // Build the split encoding.
  const w = new BitWriter();
  let start = 0; // op index of the current block start
  let bytes = 0; // input bytes covered by the current block
  const flush = (end, last) => {
    const subOps = ops.slice(start, end);
    const subDists = dists.slice(start, end);
    const { litFreq, distFreq } = seqFreq(subOps, subDists);
    const litLen = huffLengths(litFreq, 15);
    const distLen = huffLengths(distFreq, 15);
    // Measure both encodings, then write the winning one DIRECTLY into the
    // shared writer: blocks are bit-packed back-to-back, never byte-aligned
    // (finishing a block into bytes first would insert padding between blocks).
    const wDyn = new BitWriter();
    writeDynamicBlock(wDyn, subOps, subDists, litLen, distLen, last);
    const wFix = new BitWriter();
    writeFixedBlock(wFix, subOps, subDists, last);
    if (wDyn.bitLength <= wFix.bitLength) writeDynamicBlock(w, subOps, subDists, litLen, distLen, last);
    else writeFixedBlock(w, subOps, subDists, last);
  };
  for (let k = 0; k < ops.length; k++) {
    const b = ops[k] >= 0 ? 1 : -ops[k];
    if (bytes > 0 && bytes + b > BLOCK_BYTES) {
      flush(k, false);
      start = k;
      bytes = 0;
    }
    bytes += b;
  }
  flush(ops.length, true);
  const split = w.finish();
  const payload = split.length < single.length ? split : single;
  return zlibWrap(payload, data);
}

// Run the anchored optimal parse for `iterations` cost-model rounds and return
// the op sequence of the best round (by single-block payload size).
function optimalParseBest(data, rowLen, bpp, iterations) {
  const n = data.length;
  const sc = makeScratch(n);
  let { litCost, lenCost, distCost } = costArrays(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let best = null;
  for (let it = 0; it < iterations; it++) {
    const { ops, dists } = parseOptimal(data, litCost, lenCost, distCost, rowLen, bpp, sc);
    const { litFreq, distFreq } = seqFreq(ops, dists);
    const litLen = huffLengths(litFreq, 15);
    const distLen = huffLengths(distFreq, 15);
    const payload = encodeOpsSingle(ops, dists);
    if (best === null || payload.length < best.payload.length) best = { ops, dists, payload };
    ({ litCost, lenCost, distCost } = costArrays(litLen, distLen));
  }
  return best;
}

// Full optimal deflate of `data` as a zlib stream (2 cost-model iterations).
function deflateOptimal(data, rowLen, bpp, iterations = 2) {
  const { ops, dists } = optimalParseBest(data, rowLen, bpp, iterations);
  return encodeOpsBest(ops, dists, data);
}

// ---------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
