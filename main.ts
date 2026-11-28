// Smallest lossless PNG re-encoder for screenshot sets.
// Reads each stored RGBA screenshot under the input dir, writes the same pixels
// as the smallest PNG it can find: it tries every colour-type reduction the
// pixels allow (palette, grey, RGB with a transparency key, RGBA), several
// row-filter choices per form, screens them with a fast deflate pass, then
// re-deflates the best few at level 9 and keeps the smallest file. The trial
// list is fixed, so two runs write identical bytes.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const SIG = [137, 80, 78, 71, 13, 10, 26, 10];

// ---------- CRC-32 (PNG polynomial) ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunkBytes(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function assemblePng(width, height, colorType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const parts = [Uint8Array.from(SIG), chunkBytes('IHDR', ihdr)];
  if (plte) parts.push(chunkBytes('PLTE', plte));
  if (trns) parts.push(chunkBytes('tRNS', trns));
  parts.push(chunkBytes('IDAT', idat));
  parts.push(chunkBytes('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function overheadOf(plte, trns) {
  let n = 8 + 25 + 12 + 12; // signature, IHDR chunk, IDAT chunk frame, IEND chunk
  if (plte) n += 12 + plte.length;
  if (trns) n += 12 + trns.length;
  return n;
}

// ---------- decode the stored input PNG (RGBA, bit depth 8) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodeStoredPng(bytes) {
  let width = 0;
  let height = 0;
  const idatParts = [];
  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const len = ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]) >>> 0;
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const dataStart = pos + 8;
    if (type === 'IHDR') {
      width = ((bytes[dataStart] << 24) | (bytes[dataStart + 1] << 16) | (bytes[dataStart + 2] << 8) | bytes[dataStart + 3]) >>> 0;
      height = ((bytes[dataStart + 4] << 24) | (bytes[dataStart + 5] << 16) | (bytes[dataStart + 6] << 8) | bytes[dataStart + 7]) >>> 0;
    } else if (type === 'IDAT') {
      idatParts.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataStart + len + 4;
  }
  let idatLen = 0;
  for (const p of idatParts) idatLen += p.length;
  const idat = new Uint8Array(idatLen);
  let at = 0;
  for (const p of idatParts) {
    idat.set(p, at);
    at += p.length;
  }
  const raw = inflateSync(idat);
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const dst = y * stride;
    const src = rowStart + 1;
    if (filter === 0) {
      rgba.set(raw.subarray(src, src + stride), dst);
      continue;
    }
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[dst + x - 4] : 0;
      const up = y > 0 ? rgba[dst + x - stride] : 0;
      const upLeft = y > 0 && x >= 4 ? rgba[dst + x - stride - 4] : 0;
      let pred = 0;
      if (filter === 1) pred = left;
      else if (filter === 2) pred = up;
      else if (filter === 3) pred = (left + up) >> 1;
      else if (filter === 4) pred = paeth(left, up, upLeft);
      rgba[dst + x] = (raw[src + x] + pred) & 0xff;
    }
  }
  return { width, height, rgba };
}

// ---------- image analysis ----------
function analyse(rgba) {
  const counts = new Map();
  let grey = true;
  let opaque = true;
  let partialAlpha = false;
  const transparentRgb = new Set();
  const opaqueRgb = new Set();
  const transparentGrey = new Set();
  const opaqueGrey = new Set();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (a > 0 && a < 255) partialAlpha = true;
    const rgb = ((r << 16) | (g << 8) | b) >>> 0;
    if (a === 0) {
      transparentRgb.add(rgb);
      transparentGrey.add(r);
    } else if (a === 255) {
      opaqueRgb.add(rgb);
      opaqueGrey.add(r);
    }
  }
  let rgbKey = null;
  if (!partialAlpha && transparentRgb.size === 1) {
    const only = [...transparentRgb][0];
    if (!opaqueRgb.has(only)) rgbKey = only;
  }
  let greyKey = null;
  if (grey && !partialAlpha && transparentGrey.size === 1) {
    const only = [...transparentGrey][0];
    if (!opaqueGrey.has(only)) greyKey = only;
  }
  return { counts, grey, opaque, partialAlpha, rgbKey, greyKey };
}

// ---------- candidate forms ----------
function paletteForm(rgba, counts, byLuma) {
  const entries = [...counts.entries()].map(([key, count]) => ({
    key,
    count,
    r: (key >>> 24) & 0xff,
    g: (key >>> 16) & 0xff,
    b: (key >>> 8) & 0xff,
    a: key & 0xff,
    luma: 299 * ((key >>> 24) & 0xff) + 587 * ((key >>> 16) & 0xff) + 114 * ((key >>> 8) & 0xff),
  }));
  entries.sort((x, y) => {
    const xt = x.a < 255 ? 0 : 1;
    const yt = y.a < 255 ? 0 : 1;
    if (xt !== yt) return xt - yt;
    if (byLuma) {
      if (x.luma !== y.luma) return x.luma - y.luma;
      if (x.a !== y.a) return x.a - y.a;
    } else {
      if (x.count !== y.count) return y.count - x.count;
    }
    return x.key - y.key;
  });
  const indexOf = new Map();
  const plte = new Uint8Array(entries.length * 3);
  let lastAlpha = -1;
  entries.forEach((e, i) => {
    indexOf.set(e.key, i);
    plte[i * 3] = e.r;
    plte[i * 3 + 1] = e.g;
    plte[i * 3 + 2] = e.b;
    if (e.a < 255) lastAlpha = i;
  });
  let trns = null;
  if (lastAlpha >= 0) {
    trns = new Uint8Array(lastAlpha + 1);
    for (let i = 0; i <= lastAlpha; i++) trns[i] = entries[i].a;
  }
  const samples = new Uint8Array(rgba.length / 4);
  for (let p = 0, i = 0; i < rgba.length; i += 4, p++) {
    const key = ((rgba[i] << 24) | (rgba[i + 1] << 16) | (rgba[i + 2] << 8) | rgba[i + 3]) >>> 0;
    samples[p] = indexOf.get(key);
  }
  return { colorType: 3, bpp: 1, samples, plte, trns };
}

function channelForm(rgba, colorType) {
  const pixels = rgba.length / 4;
  if (colorType === 6) return { colorType, bpp: 4, samples: rgba, plte: null, trns: null };
  if (colorType === 2) {
    const samples = new Uint8Array(pixels * 3);
    for (let p = 0, i = 0; i < rgba.length; i += 4, p += 3) {
      samples[p] = rgba[i];
      samples[p + 1] = rgba[i + 1];
      samples[p + 2] = rgba[i + 2];
    }
    return { colorType, bpp: 3, samples, plte: null, trns: null };
  }
  if (colorType === 0) {
    const samples = new Uint8Array(pixels);
    for (let p = 0, i = 0; i < rgba.length; i += 4, p++) samples[p] = rgba[i];
    return { colorType, bpp: 1, samples, plte: null, trns: null };
  }
  // colour type 4: grey + alpha
  const samples = new Uint8Array(pixels * 2);
  for (let p = 0, i = 0; i < rgba.length; i += 4, p += 2) {
    samples[p] = rgba[i];
    samples[p + 1] = rgba[i + 3];
  }
  return { colorType, bpp: 2, samples, plte: null, trns: null };
}

function twoByteSample(value) {
  return Uint8Array.of((value >> 8) & 0xff, value & 0xff);
}

function formsOf(rgba, info) {
  const forms = [];
  const paletteOk = info.counts.size <= 256;
  if (paletteOk) {
    forms.push(paletteForm(rgba, info.counts, false));
    forms.push(paletteForm(rgba, info.counts, true));
    if (!info.grey) return forms; // palette holds non-grey in <= a third of RGB bytes
  }
  if (info.grey) {
    if (info.opaque) forms.push(channelForm(rgba, 0));
    else if (info.greyKey !== null) {
      const f = channelForm(rgba, 0);
      f.trns = twoByteSample(info.greyKey);
      forms.push(f);
    } else forms.push(channelForm(rgba, 4));
  }
  if (info.opaque) {
    if (!info.grey) forms.push(channelForm(rgba, 2));
  } else if (info.rgbKey !== null && !info.grey) {
    const f = channelForm(rgba, 2);
    const r = (info.rgbKey >>> 16) & 0xff;
    const g = (info.rgbKey >>> 8) & 0xff;
    const b = info.rgbKey & 0xff;
    f.trns = Uint8Array.of(0, r, 0, g, 0, b);
    forms.push(f);
  }
  if (!info.grey && !info.opaque && info.rgbKey === null) forms.push(channelForm(rgba, 6));
  if (info.grey && !info.opaque && info.greyKey === null && !paletteOk) {
    // grey+alpha already pushed above
  }
  if (forms.length === 0) forms.push(channelForm(rgba, 6));
  return forms;
}

// ---------- row filtering ----------
function filterRowInto(filter, cur, prev, bpp, out, outAt) {
  const n = cur.length;
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = left;
    else if (filter === 2) pred = up;
    else if (filter === 3) pred = (left + up) >> 1;
    else if (filter === 4) pred = paeth(left, up, upLeft);
    out[outAt + x] = (cur[x] - pred) & 0xff;
  }
}

function msadScore(row) {
  let score = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    score += v < 128 ? v : 256 - v;
  }
  return score;
}

const pairSeen = new Int32Array(65536);
let pairGeneration = 0;
function pairScore(row) {
  pairGeneration++;
  let distinct = 0;
  let prevByte = 0;
  for (let i = 0; i < row.length; i++) {
    const code = (prevByte << 8) | row[i];
    if (pairSeen[code] !== pairGeneration) {
      pairSeen[code] = pairGeneration;
      distinct++;
    }
    prevByte = row[i];
  }
  return distinct;
}

const FIXED_FILTERS = [0, 1, 2, 3, 4];
const CHOICES = ['fixed0', 'fixed1', 'fixed2', 'fixed3', 'fixed4', 'msad', 'pairs'];

function filteredRaw(samples, width, height, bpp, choice) {
  const rowBytes = width * bpp;
  const raw = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * rowBytes, (y + 1) * rowBytes);
    const prev = y > 0 ? samples.subarray((y - 1) * rowBytes, y * rowBytes) : null;
    const outAt = y * (rowBytes + 1);
    if (choice.startsWith('fixed')) {
      const f = Number(choice.slice(5));
      raw[outAt] = f;
      filterRowInto(f, cur, prev, bpp, raw, outAt + 1);
    } else {
      let bestFilter = 0;
      let bestScore = Infinity;
      let bestRow = null;
      for (const f of FIXED_FILTERS) {
        filterRowInto(f, cur, prev, bpp, scratch, 0);
        const score = choice === 'msad' ? msadScore(scratch) : pairScore(scratch);
        if (score < bestScore) {
          bestScore = score;
          bestFilter = f;
          bestRow = Uint8Array.from(scratch);
        }
      }
      raw[outAt] = bestFilter;
      raw.set(bestRow, outAt + 1);
    }
  }
  return raw;
}

// ---------- squeeze one image ----------
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const forms = formsOf(rgba, info);
  const candidates = [];
  for (const form of forms) {
    const overhead = overheadOf(form.plte, form.trns);
    for (const choice of CHOICES) {
      const raw = filteredRaw(form.samples, width, height, form.bpp, choice);
      const screened = deflateSync(raw, SCREEN_OPTS);
      candidates.push({ form, raw, size: overhead + screened.length });
    }
  }
  candidates.sort((a, b) => a.size - b.size);
  const finalists = candidates.slice(0, 3);
  let best = null;
  for (const cand of finalists) {
    for (const opts of FINAL_OPTS) {
      const idat = deflateSync(cand.raw, opts);
      const file = assemblePng(width, height, cand.form.colorType, cand.form.plte, cand.form.trns, new Uint8Array(idat));
      if (best === null || file.length < best.length) best = file;
    }
  }
  return best;
}

// ---------- driver ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const image = decodeStoredPng(bytes);
  const squeezed = squeeze(image.rgba, image.width, image.height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), squeezed);
}
