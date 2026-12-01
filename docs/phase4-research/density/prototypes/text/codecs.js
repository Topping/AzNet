'use strict';
// Static text coders for AzNet prose fields (prototype). All coders are lossless over the sanitised byte string.
// Streams are lists of fields: [{ m: marker, b: Buffer }]; a post is [title, body], a reply [body].
// Output of every coder is NUL-free (either by construction or by counting a 1-byte escape per 0x00).
const EOS = 256, ESC = 257;

// ------------------------------------------------------------------ range coder, radix 255, digits -> bytes 1..255
const RB = 255, RB3 = RB ** 3, RMAX = RB ** 4;
class REnc {
  constructor() { this.low = 0; this.range = RMAX; this.out = []; }
  carry() { let i = this.out.length - 1; while (this.out[i] === RB - 1) { this.out[i] = 0; i--; } if (i < 0) throw new Error('carry'); this.out[i]++; }
  enc(cum, f, tot) {
    const r = Math.floor(this.range / tot);
    this.low += r * cum; this.range = r * f;
    if (this.low >= RMAX) { this.low -= RMAX; this.carry(); }
    while (this.range < RB3) { const d = Math.floor(this.low / RB3); this.out.push(d); this.low = (this.low - d * RB3) * RB; this.range *= RB; }
  }
  finish() {
    for (let k = 0; k <= 4; k++) {
      const unit = RB ** (4 - k); let x = Math.ceil(this.low / unit) * unit;
      if (x < this.low + this.range) {
        if (x >= RMAX) { x -= RMAX; this.carry(); }
        for (let j = 0; j < k; j++) { const u = RB ** (3 - j); const d = Math.floor(x / u); this.out.push(d); x -= d * u; }
        break;
      }
    }
    while (this.out.length && this.out[this.out.length - 1] === 0) this.out.pop();
    return Buffer.from(this.out.map((d) => d + 1));
  }
}
class RDec {
  constructor(buf) { this.buf = buf; this.p = 0; this.range = RMAX; this.c = 0; for (let i = 0; i < 4; i++) this.c = this.c * RB + this.next(); }
  next() { const p = this.p++; return p < this.buf.length ? this.buf[p] - 1 : 0; }
  target(tot) { this.r = Math.floor(this.range / tot); const v = Math.floor(this.c / this.r); return v >= tot ? tot - 1 : v; }
  consume(cum, f) { this.c -= this.r * cum; this.range = this.r * f; while (this.range < RB3) { this.c = this.c * RB + this.next(); this.range *= RB; } }
}

// ------------------------------------------------------------------ static PPM-style context model (frozen counts)
// ctx key at order k = last k symbols (bytes; start-of-field markers are bytes 0 and m), table: sorted syms with freq.
function quantize(entries, TOT) {           // entries [[sym,count]] -> [[sym,freq]] summing to TOT, freq>=1
  const sum = entries.reduce((a, e) => a + e[1], 0);
  const q = entries.map(([s, c]) => [s, Math.max(1, Math.round((c * TOT) / sum))]);
  let d = TOT - q.reduce((a, e) => a + e[1], 0);
  q.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  let i = 0; while (d !== 0) { if (d > 0) { q[i % q.length][1]++; d--; } else if (q[i % q.length][1] > 1) { q[i % q.length][1]--; d++; } i++; }
  q.sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  return q;
}
function mkTable(q) {
  const syms = [], freq = [], cum = [], idx = new Map(); let c = 0;
  q.forEach(([s, f], i) => { syms.push(s); freq.push(f); cum.push(c); idx.set(s, i); c += f; });
  return { syms, freq, cum, idx, tot: c };
}
let KB = 256; // key base: 256 for byte models (orders <= 5 stay < 2^53), 65536 for token models (orders <= 2)
const histKey = (h, k) => { let key = k; for (let i = h.length - k; i < h.length; i++) key = key * KB + h[i]; return key; };
const setBase = (m) => { KB = m.base; }; // unique per (k, bytes)
function* fieldSymbols(fields) {             // yields {hist(array), sym}
  for (const f of fields) {
    const h = [0, 0, f.m];
    for (const b of (f.s || f.b)) { yield [h, b]; h.push(b); }
    yield [h, EOS];
  }
}
function trainPPM(trainStreams, opt) {
  const K = opt.order, TOT = opt.tot || 4096; KB = (opt.alpha || 257) > 257 ? 65536 : 256;
  const counts = []; for (let k = 0; k <= K; k++) counts.push(new Map());
  for (const st of trainStreams) for (const [h, s] of fieldSymbols(st)) {
    for (let k = 1; k <= K; k++) { const key = histKey(h, k); let m = counts[k].get(key); if (!m) counts[k].set(key, (m = new Map())); m.set(s, (m.get(s) || 0) + 1); }
    const m0 = counts[0]; m0.set(s, (m0.get(s) || 0) + 1);
  }
  const model = { K, TOT, tabs: [], base: KB };
  // order 0: all 257 symbols (bytes + EOS), add-0.5 floor, no escape
  const e0 = []; for (let s = 0; s < (opt.alpha || 257); s++) if (s !== ESC) e0.push([s, (counts[0].get(s) || 0) + (opt.floor0 ?? 0.02)]);
  model.tabs[0] = new Map([[0, mkTable(quantize(e0, opt.tot0 || 65536))]]);
  for (let k = 1; k <= K; k++) {
    const T = new Map();
    for (const [key, m] of counts[k]) {
      let n = 0; for (const c of m.values()) n += c;
      if (n < opt.minCtx[k]) continue;
      const kept = []; let pruned = 0;
      for (const [s, c] of m) (c >= opt.minSym ? kept.push([s, c]) : (pruned += c));
      if (!kept.length) continue;
      const esc = Math.max(0.5, kept.length * opt.escMul + pruned * (opt.prunedMul ?? 1));
      kept.push([ESC, esc]);
      T.set(key, mkTable(quantize(kept, TOT)));
    }
    model.tabs[k] = T;
  }
  return model;
}
function ppmSteps(model, h, s) {             // list of [table, index] to code symbol s after history h
  const steps = [];
  for (let k = Math.min(model.K, h.length); k >= 1; k--) {
    const t = model.tabs[k].get(histKey(h, k)); if (!t) continue;
    const i = t.idx.get(s);
    if (i !== undefined) { steps.push([t, i]); return steps; }
    steps.push([t, t.idx.get(ESC)]);
  }
  const t0 = model.tabs[0].get(0); steps.push([t0, t0.idx.get(s)]); return steps;
}
function ppmEncodeAC(model, fields) { setBase(model);
  const e = new REnc();
  for (const [h, s] of fieldSymbols(fields)) for (const [t, i] of ppmSteps(model, h, s)) e.enc(t.cum[i], t.freq[i], t.tot);
  return e.finish();
}
function decodeSym(d, t) { const v = d.target(t.tot); let i = 0; while (i + 1 < t.cum.length && t.cum[i + 1] <= v) i++; d.consume(t.cum[i], t.freq[i]); return t.syms[i]; }
function ppmDecodeAC(model, buf, markers, maxLen = 2000) { setBase(model);
  const d = new RDec(buf); const out = [];
  for (const m of markers) {
    const h = [0, 0, m]; const bytes = [];
    for (;;) {
      let s = ESC;
      for (let k = Math.min(model.K, h.length); k >= 1 && s === ESC; k--) { const t = model.tabs[k].get(histKey(h, k)); if (t) s = decodeSym(d, t); }
      if (s === ESC) s = decodeSym(d, model.tabs[0].get(0));
      if (s === EOS) break;
      bytes.push(s); h.push(s);
      if (bytes.length > maxLen) throw new Error('decode bomb cap');
    }
    out.push(model.raw ? bytes : Buffer.from(bytes));
  }
  return out;
}
// table size estimate: per context 3 B key+count header, per entry 1 B sym + varint freq (1 B if <128 else 2 B)
function ppmTableBytes(model) {
  let b = 0, ctx = 0, ent = 0;
  for (let k = 0; k <= model.K; k++) for (const t of model.tabs[k].values()) { ctx++; b += k + 1; for (const f of t.freq) { ent++; b += 1 + (f < 128 ? 1 : 2); } }
  return { bytes: b, ctx, ent };
}

// ------------------------------------------------------------------ Huffman over the same context structure
function huffLens(freqs, maxLen) {          // freqs array -> code lengths (length-limited by flattening)
  let f = freqs.map((x) => Math.max(x, 1e-9));
  for (let iter = 0; iter < 60; iter++) {
    const n = f.length; if (n === 1) return [1];
    // two-queue Huffman
    const idx = f.map((x, i) => i).sort((a, b) => f[a] - f[b]);
    const leafW = idx.map((i) => f[i]); const parent = new Int32Array(2 * n); const w = [];
    let li = 0, ni = 0; const nodesW = [];
    const pick = () => { if (li < n && (ni >= nodesW.length || leafW[li] <= nodesW[ni])) return { leaf: true, id: li++ }; return { leaf: false, id: ni++ }; };
    const leafParent = new Int32Array(n), nodeParent = [];
    for (let k = 0; k < n - 1; k++) {
      const a = pick(), b = pick(); const wa = a.leaf ? leafW[a.id] : nodesW[a.id], wb = b.leaf ? leafW[b.id] : nodesW[b.id];
      const id = nodesW.length; nodesW.push(wa + wb); nodeParent.push(-1);
      for (const x of [a, b]) (x.leaf ? (leafParent[x.id] = id) : (nodeParent[x.id] = id));
    }
    const depthN = new Array(nodesW.length).fill(0);
    for (let k = nodesW.length - 2; k >= 0; k--) depthN[k] = depthN[nodeParent[k]] + 1;
    const lens = new Array(n);
    for (let j = 0; j < n; j++) lens[idx[j]] = depthN[leafParent[j]] + 1;
    void parent; void w;
    if (Math.max(...lens) <= maxLen) return lens;
    const mx = Math.max(...f); f = f.map((x) => x + mx / 512 * (iter + 1));   // flatten and retry
  }
  throw new Error('huff limit');
}
function canon(lens) {                       // canonical codes: sort by (len, order)
  const order = lens.map((l, i) => i).sort((a, b) => lens[a] - lens[b] || a - b);
  const code = new Array(lens.length); let c = 0, l = lens[order[0]];
  for (const i of order) { while (lens[i] > l) { c *= 2; l++; } code[i] = c; c++; }
  return code;
}
function huffify(model, maxLen) {            // attach code lengths/codes to every table (order-0 needs no EOS in padding mode)
  for (let k = 0; k <= model.K; k++) for (const t of model.tabs[k].values()) { t.len = huffLens(t.freq, maxLen); t.code = canon(t.len); }
  model.maxLen = maxLen; return model;
}
function ppmEncodeHuff(model, fields) { setBase(model);      // bit packing; last EOS omitted, end padded with 1-bits (prefix of longest code)
  const bits = [];
  const total = fields.reduce((acc, f) => acc + (f.s || f.b).length + 1, 0); let n = -1;
  for (const [h, s] of fieldSymbols(fields)) {   // lazily: h is mutated by the generator
    if (++n === total - 1) break;           // final EOS implied by padding
    for (const [t, i] of ppmSteps(model, h, s)) { const L = t.len[i], c = t.code[i]; for (let j = L - 1; j >= 0; j--) bits.push(Math.floor(c / 2 ** j) % 2); }
  }
  while (bits.length % 8) bits.push(1);
  const out = []; for (let i = 0; i < bits.length; i += 8) { let v = 0; for (let j = 0; j < 8; j++) v = v * 2 + bits[i + j]; out.push(v); }
  return Buffer.from(out);
}
function huffDecodeSym(t, rd) {              // rd: {bits(), peek} ; returns sym or null when padding hit
  let c = 0;
  for (let l = 1; l <= 32; l++) {
    const b = rd.bit(); if (b === null) return null; c = c * 2 + b;
    if (!t.dec) { t.dec = new Map(); for (let i = 0; i < t.len.length; i++) t.dec.set(t.len[i] * 2 ** 32 + t.code[i], t.syms[i]); }
    const v = t.dec.get(l * 2 ** 32 + c); if (v !== undefined) return v;
  }
  return null;
}
function ppmDecodeHuff(model, buf, markers) { setBase(model);
  let p = 0; const rd = { bit: () => (p >= buf.length * 8 ? null : (buf[p >> 3] >> (7 - (p++ & 7))) & 1) };
  const out = [];
  for (const m of markers) {
    const h = [0, 0, m], bytes = [];
    for (;;) {
      let s = ESC, end = false;
      for (let k = Math.min(model.K, h.length); k >= 1 && s === ESC; k--) { const t = model.tabs[k].get(histKey(h, k)); if (t) { s = huffDecodeSym(t, rd); if (s === null) { end = true; break; } } }
      if (!end && s === ESC) { s = huffDecodeSym(model.tabs[0].get(0), rd); if (s === null) end = true; }
      if (end || s === EOS) break;
      bytes.push(s); h.push(s);
    }
    out.push(Buffer.from(bytes));
  }
  return out;
}

// ------------------------------------------------------------------ rANS (byte-wise, 32-bit state, L = 2^23), same model
function ppmEncodeRANS(model, fields, PROB = 12) { setBase(model);
  // requantise each used table to 2^PROB on the fly (cached)
  const steps = []; for (const [h, s] of fieldSymbols(fields)) for (const st of ppmSteps(model, h, s)) steps.push(st);
  const L = 2 ** 23; let x = L; const out = [];
  for (let n = steps.length - 1; n >= 0; n--) {
    const [t, i] = steps[n];
    if (!t.rq) { const q = quantize(t.syms.map((s, j) => [j, t.freq[j]]), 2 ** PROB); t.rq = new Array(t.syms.length); let c = 0; const qs = q.slice().sort((a, b) => a[0] - b[0]); t.rc = []; for (const [j, f] of qs) { t.rq[j] = f; t.rc[j] = c; c += f; } }
    const f = t.rq[i], c = t.rc[i];
    const xmax = ((L >> PROB) << 8) * f;
    while (x >= xmax) { out.push(x & 255); x = Math.floor(x / 256); }
    x = Math.floor(x / f) * 2 ** PROB + (x % f) + c;
  }
  for (let j = 0; j < 4; j++) { out.push(x & 255); x = Math.floor(x / 256); }
  return Buffer.from(out.reverse());
}

// ------------------------------------------------------------------ token dictionary (greedy longest match) + context model over tokens
function learnTokens(trainBufs, N, maxTokLen = 12) {
  // candidates: words with a leading space / punctuation-attached words, scored by count*(len-1)
  const cnt = new Map();
  for (const b of trainBufs) {
    const s = b.toString('latin1');
    const re = / ?[A-Za-z']+ ?|[0-9]+|[.,!?]+ ?/g; let m;
    while ((m = re.exec(s))) { const w = m[0]; if (w.length >= 2 && w.length <= maxTokLen) cnt.set(w, (cnt.get(w) || 0) + 1); }
  }
  return [...cnt].filter(([w, c]) => c >= 4).sort((a, b) => b[1] * (b[0].length - 1) - a[1] * (a[0].length - 1)).slice(0, N).map((x) => x[0]);
}
function tokenizer(tokens) {
  const trie = new Map(); tokens.forEach((t, id) => trie.set(t, 258 + id));
  const maxL = Math.max(...tokens.map((t) => t.length));
  return (buf) => { // greedy longest match over latin1 view (tokens are ASCII)
    const s = buf.toString('latin1'); const out = [];
    for (let i = 0; i < s.length;) {
      let id = -1, L = 1;
      for (let l = Math.min(maxL, s.length - i); l >= 2; l--) { const t = trie.get(s.substr(i, l)); if (t !== undefined) { id = t; L = l; break; } }
      out.push(id >= 0 ? id : buf[i]); i += L;
    }
    return out;
  };
}

// ------------------------------------------------------------------ smaz-style trained codebook (253 entries, DP parse, NUL-free)
function learnSmaz(trainBufs) {
  const cnt = new Map(); const chars = new Map();
  for (const b of trainBufs) {
    const s = b.toString('latin1');
    for (let i = 0; i < s.length; i++) { chars.set(s[i], (chars.get(s[i]) || 0) + 1); for (let l = 2; l <= 7 && i + l <= s.length; l++) { const w = s.substr(i, l); cnt.set(w, (cnt.get(w) || 0) + 1); } }
  }
  const singles = [...chars].sort((a, b) => b[1] - a[1]).slice(0, 72).map((x) => x[0]);
  const multi = [...cnt].filter(([w, c]) => c >= 30).sort((a, b) => b[1] * (b[0].length - 1) - a[1] * (a[0].length - 1));
  const book = singles.slice(); const set = new Set(book);
  for (const [w] of multi) { if (book.length >= 253) break; if (!set.has(w)) { set.add(w); book.push(w); } }
  return book;
}
function smazEncode(book, buf) {              // codes 1..253 = book, 254 = 1 literal byte, 255 = run (len 1..255) of literals
  const s = buf.toString('latin1'); const n = s.length; const map = new Map(book.map((w, i) => [w, i + 1]));
  const cost = new Array(n + 1).fill(Infinity), back = new Array(n + 1); cost[0] = 0;
  for (let i = 0; i < n; i++) {
    if (cost[i] === Infinity) continue;
    for (let l = 1; l <= 7 && i + l <= n; l++) { const c = map.get(s.substr(i, l)); if (c && cost[i] + 1 < cost[i + l]) { cost[i + l] = cost[i] + 1; back[i + l] = [i, c]; } }
    if (cost[i] + 2 < cost[i + 1]) { cost[i + 1] = cost[i] + 2; back[i + 1] = [i, -1]; }
    for (let l = 2; l <= 255 && i + l <= n; l++) if (cost[i] + 2 + l < cost[i + l]) { cost[i + l] = cost[i] + 2 + l; back[i + l] = [i, -l]; }
  }
  const parts = []; for (let j = n; j > 0;) { const [i, c] = back[j]; parts.push([i, j, c]); j = i; }
  const out = [];
  for (const [i, j, c] of parts.reverse()) { if (c > 0) out.push(c); else if (c === -1) out.push(254, buf[i]); else { out.push(255, j - i); for (let k = i; k < j; k++) out.push(buf[k]); } }
  return Buffer.from(out);                    // literal bytes may be 0x00 only if input had NUL (sanitised text never does)
}
function smazDecode(book, buf) {
  const out = []; for (let i = 0; i < buf.length;) { const c = buf[i++]; if (c <= 253) for (const ch of book[c - 1]) out.push(ch.charCodeAt(0)); else if (c === 254) out.push(buf[i++]); else { const l = buf[i++]; for (let k = 0; k < l; k++) out.push(buf[i++]); } }
  return Buffer.from(out);
}

const nulEsc = (buf, extra = []) => { let e = 0; for (const b of buf) if (b === 0 || extra.includes(b)) e++; return buf.length + e; };

module.exports = { EOS, ESC, REnc, RDec, trainPPM, ppmEncodeAC, ppmDecodeAC, ppmTableBytes, huffify, ppmEncodeHuff, ppmDecodeHuff, ppmEncodeRANS,
  learnTokens, tokenizer, learnSmaz, smazEncode, smazDecode, nulEsc, fieldSymbols, histKey, setBase, quantize, mkTable };
