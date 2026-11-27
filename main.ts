// png-squeeze-01-run-20261127: a lossless PNG squeezer for 1280x720 screenshots.
//
// Reads each instance from <input>/<id>/image.png and writes a lossless PNG to
// <output>/<id>/image.png. For every image it tries several exact forms (palette,
// grey, grey+alpha, RGB, RGBA, plus a single-value tRNS key where that holds the
// image exactly) and several per-row filter strategies, screens each candidate
// with zlib, and writes the smallest winner, deflated at level 9. Everything is
// deterministic: the work is fixed per image, never cut off by the clock, and no
// clock, environment value or random source is read.
//
// Node 22, standard library only.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (ISO 3309, the one PNG uses).
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------------------
// PNG writing: signature, IHDR, PLTE, tRNS, one IDAT, IEND. Nothing else.
// ---------------------------------------------------------------------------

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

interface Chunk {
  type: string;
  data: Uint8Array;
}

function pngOf(chunks: Chunk[]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks.map((c) => [c.type, c.data] as const)) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const { type, data } of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------------------
// PNG decoding to RGBA (general: any accepted colour type, any filter).
// ---------------------------------------------------------------------------

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

interface Decoded {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails its CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth is not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error(`colour type ${colourType}`);
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('IDAT inflates to the wrong size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter type ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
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
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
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
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error(`palette index ${e} out of range`);
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Image analysis: opaque? grey? at most 256 distinct colours?
// ---------------------------------------------------------------------------

interface Colour {
  r: number;
  g: number;
  b: number;
  a: number;
  count: number;
}

interface Analysis {
  opaque: boolean;
  grey: boolean;
  colours: Colour[] | null; // null when more than 256 distinct colours
}

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const map = new Map<number, Colour>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = (((r << 24) >>> 0) | (g << 16) | (b << 8) | a) >>> 0;
      const c = map.get(key);
      if (c === undefined) {
        if (map.size === 256) many = true;
        else map.set(key, { r, g, b, a, count: 1 });
      } else c.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...map.values()] };
}

// The one fully transparent value the image may key by tRNS instead of an
// alpha channel: every non-opaque pixel is alpha 0 of that exact value, and no
// opaque pixel holds the same value. -1 when there is none.
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

// ---------------------------------------------------------------------------
// Forms: one exact way of writing the image (colour type + samples + PLTE/tRNS).
// ---------------------------------------------------------------------------

interface Form {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  // Which filter strategies to screen for this form: 'fixed' (one of each type
  // 0..4 for the whole image), 'minsum', 'pairs', 'brute'.
  strategies: string[];
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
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

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string): Form {
  const lum = (c: Colour) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || (x.r - y.r) || (x.g - y.g) || (x.b - y.b) || (x.a - y.a);
    return y.count - x.count || (x.r - y.r) || (x.g - y.g) || (x.b - y.b) || (x.a - y.a);
  });
  const index = new Map<number, number>();
  entries.forEach((c, i) => {
    index.set((((c.r << 24) >>> 0) | (c.g << 16) | (c.b << 8) | c.a) >>> 0, i);
  });
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get(
      (((rgba[d] << 24) >>> 0) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0,
    )!;
  }
  return {
    colourType: 3,
    bpp: 1,
    samples: indices,
    plte,
    trns,
    strategies: order === 'count' ? ['fixed0', 'minsum'] : ['fixed', 'minsum', 'pairs', 'brute'],
  };
}

function formsOf(rgba: Uint8Array, a: Analysis): Form[] {
  const forms: Form[] = [];
  if (a.colours !== null) {
    forms.push(paletteForm(rgba, a.colours, 'count'));
    forms.push(paletteForm(rgba, a.colours, 'luminance'));
    if (!a.grey) return forms;
  }
  const key = a.opaque ? -1 : transparentKey(rgba, a.grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (a.grey) {
    ct = a.opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = a.opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct]!;
  forms.push({
    colourType: ct,
    bpp,
    samples: samplesOf(rgba, ct),
    plte: null,
    trns,
    strategies: ['fixed', 'minsum', 'pairs', 'brute'],
  });
  return forms;
}

// ---------------------------------------------------------------------------
// Filtering: one pass per row computes all five filtered variants, their
// minimum-sum and fewest-pairs costs, and the brute-force cost (each trial row
// deflated at level 4 against the 32 KiB written before it). The candidate raw
// streams are built as the rows go.
// ---------------------------------------------------------------------------

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

interface Candidate {
  data: Uint8Array;
  bytes: number; // zlib bytes at screen level + PLTE/tRNS chunk overhead
}

function screenForm(form: Form, width: number, height: number): Candidate {
  const { samples, bpp } = form;
  const stride = width * bpp;
  const rowLen = stride + 1;
  const size = height * rowLen;
  const chunks = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

  const wantFixed = form.strategies.includes('fixed');
  const wantFixed0 = form.strategies.includes('fixed0');
  const wantMinsum = form.strategies.includes('minsum');
  const wantPairs = form.strategies.includes('pairs');
  const wantBrute = form.strategies.includes('brute');

  // Candidate raw streams, one per strategy. Fixed filters share one pass:
  // fixed[t] holds the whole image under filter t.
  const fixed: (Uint8Array | null)[] = [null, null, null, null, null];
  const fixedTypes = wantFixed ? [0, 1, 2, 3, 4] : wantFixed0 ? [0] : [];
  for (const t of fixedTypes) fixed[t] = new Uint8Array(size);
  const minsum = wantMinsum ? new Uint8Array(size) : null;
  const pairs = wantPairs ? new Uint8Array(size) : null;
  const brute = wantBrute ? new Uint8Array(size) : null;

  // Trial rows: filter byte first, then the filtered row; reused every row.
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(rowLen);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;

  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowLen;
    const f0 = trial[0].subarray(1);
    const f1 = trial[1].subarray(1);
    const f2 = trial[2].subarray(1);
    const f3 = trial[3].subarray(1);
    const f4 = trial[4].subarray(1);
    // Signed-sum costs and previous bytes for the pairs cost, per filter.
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let p3 = 0;
    let p4 = 0;
    let n0 = 0;
    let n1 = 0;
    let n2 = 0;
    let n3 = 0;
    let n4 = 0;
    for (let i = 0; i < stride; i++) {
      const x = cur[i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v0 = (x - 0) & 0xff;
      const v1 = (x - a) & 0xff;
      const v2 = (x - b) & 0xff;
      const v3 = (x - ((a + b) >> 1)) & 0xff;
      const pp = a + b - c;
      const pa = pp > a ? pp - a : a - pp;
      const pb = pp > b ? pp - b : b - pp;
      const pc = pp > c ? pp - c : c - pp;
      const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      const v4 = (x - pred) & 0xff;
      f0[i] = v0;
      f1[i] = v1;
      f2[i] = v2;
      f3[i] = v3;
      f4[i] = v4;
      s0 += v0 < 128 ? v0 : 256 - v0;
      s1 += v1 < 128 ? v1 : 256 - v1;
      s2 += v2 < 128 ? v2 : 256 - v2;
      s3 += v3 < 128 ? v3 : 256 - v3;
      s4 += v4 < 128 ? v4 : 256 - v4;
      if (wantPairs && i > 0) {
        const q0 = (p0 << 8) | v0;
        if (seen[q0] !== stamp + 1) {
          seen[q0] = stamp + 1;
          n0++;
        }
        const q1 = (p1 << 8) | v1;
        if (seen[q1] !== stamp + 2) {
          seen[q1] = stamp + 2;
          n1++;
        }
        const q2 = (p2 << 8) | v2;
        if (seen[q2] !== stamp + 3) {
          seen[q2] = stamp + 3;
          n2++;
        }
        const q3 = (p3 << 8) | v3;
        if (seen[q3] !== stamp + 4) {
          seen[q3] = stamp + 4;
          n3++;
        }
        const q4 = (p4 << 8) | v4;
        if (seen[q4] !== stamp + 5) {
          seen[q4] = stamp + 5;
          n4++;
        }
      }
      p0 = v0;
      p1 = v1;
      p2 = v2;
      p3 = v3;
      p4 = v4;
    }
    stamp += 5;
    for (const t of fixedTypes) {
      const buf = fixed[t]!;
      buf[at] = t;
      buf.set(trial[t].subarray(1), at + 1);
    }
    if (minsum !== null) {
      // Lowest signed sum wins, the lower filter type on a tie.
      let best = 0;
      let bestCost = s0;
      if (s1 < bestCost) {
        best = 1;
        bestCost = s1;
      }
      if (s2 < bestCost) {
        best = 2;
        bestCost = s2;
      }
      if (s3 < bestCost) {
        best = 3;
        bestCost = s3;
      }
      if (s4 < bestCost) best = 4;
      minsum[at] = best;
      minsum.set(trial[best].subarray(1), at + 1);
    }
    if (pairs !== null) {
      let best = 0;
      let bestCost = n0;
      if (n1 < bestCost) {
        best = 1;
        bestCost = n1;
      }
      if (n2 < bestCost) {
        best = 2;
        bestCost = n2;
      }
      if (n3 < bestCost) {
        best = 3;
        bestCost = n3;
      }
      if (n4 < bestCost) best = 4;
      pairs[at] = best;
      pairs.set(trial[best].subarray(1), at + 1);
    }
    if (brute !== null) {
      const before = brute.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
      let best = 0;
      let bestLen = Infinity;
      for (let t = 0; t < 5; t++) {
        const len = deflateSync(trial[t], { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
        if (len < bestLen) {
          bestLen = len;
          best = t;
        }
      }
      brute[at] = best;
      brute.set(trial[best].subarray(1), at + 1);
    }
  }

  const candidates: Uint8Array[] = [];
  for (const t of fixedTypes) candidates.push(fixed[t]!);
  if (minsum !== null) candidates.push(minsum);
  if (pairs !== null) candidates.push(pairs);
  if (brute !== null) candidates.push(brute);

  let best: Candidate | null = null;
  for (const data of candidates) {
    const bytes = deflateSync(data, SCREEN).length + chunks;
    if (best === null || bytes < best.bytes) best = { data, bytes };
  }
  return best!;
}

// ---------------------------------------------------------------------------
// Final deflate: the optimal-parse deflate when it wins, else zlib level 9.
// The optimal stream is verified by inflating it again before it is used.
// ---------------------------------------------------------------------------

function finalDeflate(data: Uint8Array): Uint8Array {
  const zlib = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  const opt = deflateOptimal(data);
  if (opt !== null && opt.length < zlib.length) {
    try {
      const back = inflateSync(opt);
      if (back.length === data.length && back.every((v, i) => v === data[i])) return opt;
    } catch {
      // Fall through to zlib.
    }
  }
  return zlib;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const a = analyse(rgba);
  let best: { form: Form; data: Uint8Array; bytes: number } | null = null;
  for (const form of formsOf(rgba, a)) {
    const cand = screenForm(form, width, height);
    if (best === null || cand.bytes < best.bytes) {
      best = { form, data: cand.data, bytes: cand.bytes };
    }
  }
  if (best === null) throw new Error('no form');
  const idat = finalDeflate(best.data);
  const chunks: Chunk[] = [{ type: 'IHDR', data: ihdrOf(width, height, best.form.colourType) }];
  if (best.form.plte !== null) chunks.push({ type: 'PLTE', data: best.form.plte });
  if (best.form.trns !== null) chunks.push({ type: 'tRNS', data: best.form.trns });
  chunks.push({ type: 'IDAT', data: idat });
  chunks.push({ type: 'IEND', data: new Uint8Array(0) });
  return pngOf(chunks);
}


// ---------------------------------------------------------------------------
// A small optimal-parsing deflate (in the manner of zopfli, but fast and
// work-bounded): hash-chain longest matches, a shortest-path parse under a
// cost model from symbol frequencies, length-limited dynamic Huffman codes,
// fixed-size blocks. It writes a single zlib stream. Falls back to zlib
// level 9 when it is not smaller, and its stream is always verified by
// inflating it again before it is used.
// ---------------------------------------------------------------------------

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// Work bounds: fixed, never from the clock.
const DEFLATE_BLOCK = 262144; // input bytes per deflate block
const DEFLATE_CHAIN = 96; // hash-chain candidates visited per position
const DEFLATE_GOOD = 64; // stop the chain walk at a match this long
const DEFLATE_HASH_BITS = 17;

function lenSymbol(len: number): number {
  let lo = 0;
  let hi = 28;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function distSymbol(dist: number): number {
  let lo = 0;
  let hi = 29;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Lookup tables: length/dist value -> symbol (avoids a binary search per use).
const LEN_SYM = (() => {
  const t = new Uint8Array(259);
  for (let l = 0; l <= 258; l++) t[l] = lenSymbol(l);
  return t;
})();
const DIST_SYM = (() => {
  const t = new Uint8Array(32769);
  for (let d = 0; d <= 32768; d++) t[d] = distSymbol(d);
  return t;
})();

// For each match length, the (length, length-symbol) edges the parse relaxes:
// the longest length of every length symbol the match reaches.
const LEN_EDGES: [number, number][][] = (() => {
  const edges: [number, number][][] = [];
  for (let L = 0; L <= 258; L++) {
    const list: [number, number][] = [];
    for (let s = 0; s < 29; s++) {
      if (LEN_BASE[s] > L) break;
      const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
      list.push([L < hi ? L : hi, s]);
    }
    edges.push(list);
  }
  return edges;
})();

function adler32(bytes: Uint8Array): number {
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

class BitWriter {
  bytes: number[] = [];
  bitbuf = 0;
  bitcnt = 0;
  write(code: number, len: number): void {
    this.bitbuf |= code << this.bitcnt;
    this.bitcnt += len;
    while (this.bitcnt >= 8) {
      this.bytes.push(this.bitbuf & 0xff);
      this.bitbuf >>>= 8;
      this.bitcnt -= 8;
    }
  }
  finish(): Uint8Array {
    if (this.bitcnt > 0) this.bytes.push(this.bitbuf & 0xff);
    this.bitbuf = 0;
    this.bitcnt = 0;
    return Uint8Array.from(this.bytes);
  }
}

// Length-limited Huffman code lengths from frequencies, by the package-merge
// algorithm (Larmore & Hirschberg): one coin of denominations 2^-1 .. 2^-L
// per symbol, packaged smallest-first from the smallest denomination up, the
// n-1 cheapest one-dollar packages selected; a symbol's code length is how
// many of its coins were selected. Deterministic throughout.
function huffmanLengths(freq: ArrayLike<number>, maxBits: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const syms: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  const m = syms.length;
  if (m === 0) return lengths;
  if (m === 1) {
    lengths[syms[0]] = 1;
    lengths[(syms[0] + 1) % n] = 1;
    return lengths;
  }
  // Items: a coin (sym >= 0) or a package (left/right children).
  const val: number[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const itemSym: number[] = [];
  const newItem = (v: number, l: number, r: number, s: number): number => {
    val.push(v);
    left.push(l);
    right.push(r);
    itemSym.push(s);
    return val.length - 1;
  };
  let carried: number[] = [];
  let finalItems: number[] = [];
  for (let k = maxBits; k >= 1; k--) {
    const list: number[] = [];
    for (const s of syms) list.push(newItem(freq[s], -1, -1, s));
    for (const c of carried) list.push(c);
    list.sort((a, b) => val[a] - val[b] || a - b);
    const packages: number[] = [];
    for (let j = 0; j + 1 < list.length; j += 2) {
      packages.push(newItem(val[list[j]] + val[list[j + 1]], list[j], list[j + 1], -1));
    }
    // A leftover item (odd count, the most valuable) is set aside.
    if (k === 1) finalItems = packages;
    carried = packages;
  }
  finalItems.sort((a, b) => val[a] - val[b] || a - b);
  const take = Math.min(m - 1, finalItems.length);
  const counts = new Uint32Array(n);
  const stack: number[] = [];
  for (let t = 0; t < take; t++) {
    stack.push(finalItems[t]);
    while (stack.length > 0) {
      const it = stack.pop()!;
      if (itemSym[it] >= 0) counts[itemSym[it]]++;
      else {
        stack.push(left[it], right[it]);
      }
    }
  }
  for (const s of syms) lengths[s] = counts[s];
  return lengths;
}

// Canonical codes from lengths; each code bit-reversed so it can be written
// low bit first straight from the value.
function codesFromLengths(lengths: Uint8Array): Uint32Array {
  const maxBits = Math.max(1, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 2);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (len === 0) continue;
    const c = nextCode[len]++;
    // Reverse the len bits of c.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((c >>> i) & 1);
    codes[s] = rev;
  }
  return codes;
}

// One deflate block's parse, as (literal | match) ops, from the DP's choices.
interface Op {
  len: number; // 0 = literal, else match length
  dist: number; // match distance (when len > 0)
  lit: number; // literal byte (when len === 0)
}

function parseBlock(
  data: Uint8Array,
  start: number,
  end: number,
  lenArr: Uint16Array,
  distArr: Int32Array,
  lenArr2: Uint16Array,
  distArr2: Int32Array,
  litCost: Float64Array,
  lenCost: Float64Array,
  distCost: Float64Array,
): { ops: Op[]; litFreq: Uint32Array; distFreq: Uint32Array } {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    const lc = ci + litCost[data[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevLen[i + 1] = 0;
    }
    for (let m = 0; m < 2; m++) {
      const L = m === 0 ? lenArr[pos] : lenArr2[pos];
      const D = m === 0 ? distArr[pos] : distArr2[pos];
      if (L < 3 || (m === 1 && D === distArr[pos])) continue;
      const dc = distCost[DIST_SYM[D]];
      const edges = LEN_EDGES[L];
      for (let e = 0; e < edges.length; e++) {
        const l = edges[e][0];
        const c = ci + lenCost[edges[e][1]] + dc;
        if (c < cost[i + l]) {
          cost[i + l] = c;
          prevLen[i + l] = l;
          prevDist[i + l] = D;
        }
      }
    }
  }
  // Walk back from the end to collect the ops.
  const ops: Op[] = [];
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(30);
  let i = n;
  while (i > 0) {
    const l = prevLen[i];
    if (l === 0) {
      const b = data[start + i - 1];
      ops.push({ len: 0, dist: 0, lit: b });
      litFreq[b]++;
      i--;
    } else {
      const d = prevDist[i];
      ops.push({ len: l, dist: d, lit: 0 });
      litFreq[257 + LEN_SYM[l]]++;
      distFreq[DIST_SYM[d]]++;
      i -= l;
    }
  }
  ops.reverse();
  litFreq[256] = 1; // the end-of-block symbol
  return { ops, litFreq, distFreq };
}

// Emit one dynamic-Huffman block (BFINAL set by the caller) for a parse.
function emitBlock(
  w: BitWriter,
  ops: Op[],
  litFreq: Uint32Array,
  distFreq: Uint32Array,
  last: boolean,
): void {
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  const litCode = codesFromLengths(litLen);
  const distCode = codesFromLengths(distLen);
  // Trim the code counts.
  let hlit = 0;
  for (let i = 287; i >= 257; i--) {
    if (litLen[i] > 0) {
      hlit = i - 257 + 1;
      break;
    }
  }
  let hdist = 1;
  for (let i = 29; i >= 1; i--) {
    if (distLen[i] > 0) {
      hdist = i + 1;
      break;
    }
  }
  const total = 257 + hlit + hdist;
  const allLen = new Uint8Array(total);
  for (let i = 0; i < 257 + hlit; i++) allLen[i] = litLen[i];
  for (let i = 0; i < hdist; i++) allLen[257 + hlit + i] = distLen[i];
  // RLE the combined length sequence with symbols 16/17/18.
  const seqSym: number[] = [];
  const seqExtra: number[] = [];
  const seqExtraBits: number[] = [];
  let i = 0;
  while (i < total) {
    const v = allLen[i];
    if (v === 0) {
      let run = 0;
      while (i + run < total && allLen[i + run] === 0) run++;
      i += run;
      while (run >= 11) {
        const take = run > 138 ? 138 : run;
        seqSym.push(18);
        seqExtra.push(take - 11);
        seqExtraBits.push(7);
        run -= take;
      }
      if (run >= 3) {
        seqSym.push(17);
        seqExtra.push(run - 3);
        seqExtraBits.push(3);
        run = 0;
      }
      while (run-- > 0) seqSym.push(0), seqExtra.push(0), seqExtraBits.push(0);
    } else {
      seqSym.push(v);
      seqExtra.push(0);
      seqExtraBits.push(0);
      i++;
      let run = 0;
      while (i + run < total && allLen[i + run] === v) run++;
      i += run;
      while (run >= 3) {
        const take = run > 6 ? 6 : run;
        seqSym.push(16);
        seqExtra.push(take - 3);
        seqExtraBits.push(2);
        run -= take;
      }
      while (run-- > 0) seqSym.push(v), seqExtra.push(0), seqExtraBits.push(0);
    }
  }
  const clFreq = new Uint32Array(19);
  for (const s of seqSym) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCode = codesFromLengths(clLen);
  let hclen = 4;
  for (let k = 18; k >= 4; k--) {
    if (clLen[CL_ORDER[k]] > 0) {
      hclen = k + 1;
      break;
    }
  }
  w.write(last ? 1 : 0, 1);
  w.write(2, 2); // dynamic Huffman
  w.write(hlit, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (let k = 0; k < seqSym.length; k++) {
    const s = seqSym[k];
    w.write(clCode[s], clLen[s]);
    if (seqExtraBits[k] > 0) w.write(seqExtra[k], seqExtraBits[k]);
  }
  for (const op of ops) {
    if (op.len === 0) {
      w.write(litCode[op.lit], litLen[op.lit]);
    } else {
      const ls = lenSymbol(op.len);
      w.write(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls] > 0) w.write(op.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSymbol(op.dist);
      w.write(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) w.write(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.write(litCode[256], litLen[256]);
}

// Longest matches for the whole input, in one hash-chain pass. Two candidates
// per position: the longest overall, and the longest at a short distance.
// The walk stops at a long match, and stops early once a decent match has
// been found and enough candidates have been tried: later candidates in a
// busy chain rarely beat it.
function findMatches(data: Uint8Array): {
  len: Uint16Array;
  dist: Int32Array;
  len2: Uint16Array;
  dist2: Int32Array;
} {
  const n = data.length;
  const len = new Uint16Array(n);
  const dist = new Int32Array(n);
  const len2 = new Uint16Array(n);
  const dist2 = new Int32Array(n);
  const tableSize = 1 << DEFLATE_HASH_BITS;
  const mask = tableSize - 1;
  const head = new Int32Array(tableSize).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const wordAt = (p: number): number =>
    data[p] | (data[p + 1] << 8) | (data[p + 2] << 16) | (data[p + 3] << 24);
  const matchLen = (a: number, b: number, max: number): number => {
    let l = 0;
    while (l + 4 <= max && wordAt(a + l) === wordAt(b + l)) l += 4;
    while (l < max && data[a + l] === data[b + l]) l++;
    return l;
  };
  for (let i = 0; i < n; i++) {
    const maxLen = Math.min(258, n - i);
    let best = 2;
    let bestD = 0;
    let best2 = 2;
    let bestD2 = 0;
    if (i + 4 <= n) {
      const h = (Math.imul(data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24), 2654435761) >>> (32 - DEFLATE_HASH_BITS)) & mask;
      let cand = head[h];
      let steps = 0;
      const w0 = wordAt(i);
      while (cand >= 0 && steps < DEFLATE_CHAIN) {
        steps++;
        const d = i - cand;
        if (d > 32768) break;
        if (wordAt(cand) === w0) {
          const l = matchLen(i, cand, maxLen);
          if (l > best) {
            best = l;
            bestD = d;
          }
          if (l >= DEFLATE_GOOD) break;
          if (d <= 512 && l > best2) {
            best2 = l;
            bestD2 = d;
          }
        } else if (best < 3 && data[i] === data[cand] && data[i + 1] === data[cand + 1] && data[i + 2] === data[cand + 2]) {
          best = 3;
          bestD = d;
          if (d <= 512) {
            best2 = 3;
            bestD2 = d;
          }
        }
        cand = prev[cand];
      }
    }
    len[i] = best;
    dist[i] = bestD;
    len2[i] = best2;
    dist2[i] = bestD2;
    if (i + 4 <= n) {
      const h = (Math.imul(data[i] | (data[i + 1] << 8) | (data[i + 2] << 16) | (data[i + 3] << 24), 2654435761) >>> (32 - DEFLATE_HASH_BITS)) & mask;
      prev[i] = head[h];
      head[h] = i;
    }
  }
  return { len, dist, len2, dist2 };
}

// Costs from frequencies, in bits (with a small floor so no symbol costs 0).
function costsFromFreq(freq: ArrayLike<number>, extra: number[]): Float64Array {
  let total = 0;
  for (let i = 0; i < freq.length; i++) total += freq[i];
  const out = new Float64Array(freq.length);
  for (let i = 0; i < freq.length; i++) {
    out[i] = -Math.log2((freq[i] + 1) / (total + freq.length)) + (extra[i] ?? 0);
  }
  return out;
}

// The optimal-parse deflate of `data` as a zlib stream, or null on failure.
function deflateOptimal(data: Uint8Array): Uint8Array | null {
  try {
    const n = data.length;
    if (n === 0) return null;
    const { len, dist, len2, dist2 } = findMatches(data);
    // Greedy walk for first-iteration frequencies, per block.
    const blocks: number[] = [];
    for (let s = 0; s < n; s += DEFLATE_BLOCK) blocks.push(s);
    const litFreqs: Uint32Array[] = [];
    const distFreqs: Uint32Array[] = [];
    for (let b = 0; b < blocks.length; b++) {
      const start = blocks[b];
      const end = Math.min(n, start + DEFLATE_BLOCK);
      const lf = new Uint32Array(288);
      const df = new Uint32Array(30);
      let i = start;
      while (i < end) {
        const L = len[i];
        if (L >= 3) {
          lf[257 + lenSymbol(L)]++;
          df[DIST_SYM[dist[i]]]++;
          i += L;
        } else {
          lf[data[i]]++;
          i++;
        }
      }
      lf[256] = 1;
      litFreqs.push(lf);
      distFreqs.push(df);
    }
    const w = new BitWriter();
    for (let b = 0; b < blocks.length; b++) {
      const start = blocks[b];
      const end = Math.min(n, start + DEFLATE_BLOCK);
      const last = b === blocks.length - 1;
      // Two parses: costs from the greedy stats, then from the first parse.
      let best: { ops: Op[]; litFreq: Uint32Array; distFreq: Uint32Array; bits: number } | null = null;
      let lf = litFreqs[b];
      let df = distFreqs[b];
      for (let iter = 0; iter < 2; iter++) {
        const litCost = costsFromFreq(lf, new Array(288).fill(0));
        const lenCostFull = costsFromFreq(lf.subarray(257, 286), LEN_EXTRA);
        const lenCost = new Float64Array(29);
        for (let s = 0; s < 29; s++) lenCost[s] = lenCostFull[s];
        const distCost = costsFromFreq(df, DIST_EXTRA);
        const parsed = parseBlock(data, start, end, len, dist, len2, dist2, litCost, lenCost, distCost);
        const trial = new BitWriter();
        emitBlock(trial, parsed.ops, parsed.litFreq, parsed.distFreq, last);
        const bits = trial.bytes.length * 8 + trial.bitcnt;
        if (best === null || bits < best.bits) {
          best = { ops: parsed.ops, litFreq: parsed.litFreq, distFreq: parsed.distFreq, bits };
        }
        lf = parsed.litFreq;
        df = parsed.distFreq;
      }
      emitBlock(w, best!.ops, best!.litFreq, best!.distFreq, last);
    }
    const body = w.finish();
    const out = new Uint8Array(2 + body.length + 4);
    out[0] = 0x78;
    out[1] = 0x9c;
    out.set(body, 2);
    new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
    return out;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main: every instance in /input, in sorted order.
// ---------------------------------------------------------------------------

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
