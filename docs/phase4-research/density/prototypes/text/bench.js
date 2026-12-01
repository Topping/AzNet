'use strict';
// Compare coders on the TEST split (trained on TRAIN only). Writes results.json and prints tables.
// Sizes are wire-legal: binary outputs pay +1 B per 0x00 (NUL-only rule); 'v1' column also escapes 0x01/0x09 (W.Esc set).
const fs = require('fs'), zlib = require('zlib');
const K = require('./codecs.js'), D = require('./data.js');
const tr = D.units('train'), te = D.units('test');
const trP = D.units('train', { pack: true }), teP = D.units('test', { pack: true });
const T = D.trainStreams(tr), TP = D.trainStreams(trP);
const CATS = ['post', 'reply', 'title', 'chat'];
const lenOf = (u) => u.fields.reduce((a, f) => a + f.b.length, 0);
const cat = (bufs) => Buffer.concat(bufs);
const v1esc = (b) => { let e = 0; for (const x of b) if (x === 0x80 || x === 0x81 || x === 0x89) e++; return b.length + e; };
const nul = (b) => { let e = 0; for (const x of b) if (x === 0) e++; return b.length + e; };

const coders = [];
const add = (name, fn, table, note = '', opts = {}) => coders.push({ name, fn, table, note, ...opts });

add('raw (sanitised UTF-8)', (u) => ({ n: lenOf(u), v1: lenOf(u) }), 0);
add('PackText (today)', (u, i, c) => { const p = teP[c][i]; const n = lenOf(p); return { n, v1: n }; }, 0, '49-token ~code dictionary, text-safe');

// --- Huffman
const H0 = K.huffify(K.trainPPM(T, { order: 0, minCtx: [0] }), 12);
add('Huffman order-0 (canonical, <=12 bit)', (u) => { const e = K.ppmEncodeHuff(H0, u.fields); return { n: nul(e), v1: v1esc(e), e, m: H0, dec: 'huff' }; }, K.ppmTableBytes(H0).bytes, '257 code lengths');
const H0P = K.huffify(K.trainPPM(TP, { order: 0, minCtx: [0] }), 12);
add('Huffman order-0 over PackText output', (u, i, c) => { const e = K.ppmEncodeHuff(H0P, teP[c][i].fields); return { n: nul(e), v1: v1esc(e) }; }, K.ppmTableBytes(H0P).bytes, 'previous researcher B1');
const H1 = K.huffify(K.trainPPM(T, { order: 1, minCtx: [0, 20], minSym: 3, escMul: 0.6 }), 12);
add('Huffman order-1 (prev byte, escape to o0, <=12 bit)', (u) => { const e = K.ppmEncodeHuff(H1, u.fields); return { n: nul(e), v1: v1esc(e), e, m: H1, dec: 'huff' }; }, K.ppmTableBytes(H1).bytes);
const H2 = K.huffify(K.trainPPM(T, { order: 2, minCtx: [0, 20, 200], minSym: 5, escMul: 0.6 }), 12);
add('Huffman order-2 PPM-escape (<=12 bit)', (u) => { const e = K.ppmEncodeHuff(H2, u.fields); return { n: nul(e), v1: v1esc(e) }; }, K.ppmTableBytes(H2).bytes);

// --- rANS / tANS (same o0 / o1 models)
const M0 = K.trainPPM(T, { order: 0, minCtx: [0] });
const M1 = K.trainPPM(T, { order: 1, minCtx: [0, 20], minSym: 3, escMul: 0.6 });
add('rANS order-0 (12-bit, 4 B state flush)', (u) => { const e = K.ppmEncodeRANS(M0, u.fields); return { n: nul(e), v1: v1esc(e) }; }, K.ppmTableBytes(M0).bytes * 0.8, 'size only');
add('rANS order-1 (12-bit, 4 B state flush)', (u) => { const e = K.ppmEncodeRANS(M1, u.fields); return { n: nul(e), v1: v1esc(e) }; }, K.ppmTableBytes(M1).bytes, 'size only');
function idealBits(m, fields) { let b = 0; K.setBase(m); for (const [h, s] of K.fieldSymbols(fields)) for (const [t, i] of ppmStepsPub(m, h, s)) b += -Math.log2(t.freq[i] / t.tot); return b; }
function ppmStepsPub(model, h, s) { const steps = []; for (let k = Math.min(model.K, h.length); k >= 1; k--) { const t = model.tabs[k].get(K.histKey(h, k)); if (!t) continue; const i = t.idx.get(s); if (i !== undefined) { steps.push([t, i]); return steps; } steps.push([t, t.idx.get(K.ESC)]); } const t0 = model.tabs[0].get(0); steps.push([t0, t0.idx.get(s)]); return steps; }
add('tANS order-1 (est.: model bits + 11-bit state, NUL esc 1/256)', (u) => { const n = Math.ceil((idealBits(M1, u.fields) + 11) / 8); return { n: n + n / 256, v1: n + 3 * n / 256 }; }, K.ppmTableBytes(M1).bytes, 'inference');

// --- arithmetic (range, radix 255: NUL-free by construction) static models
const acm = [
  ['AC order-1 static', { order: 1, minCtx: [0, 20], minSym: 3, escMul: 0.6 }],
  ['AC order-2 fixed context (escape straight to o0)', { order: 2, minCtx: [0, Infinity, 200], minSym: 5, escMul: 0.6 }],
  ['PPM-lite o2 S (frozen, escapes o2>o1>o0)', { order: 2, minCtx: [0, 30, 1000], minSym: 10, escMul: 0.6 }],
  ['PPM-lite o2 M', { order: 2, minCtx: [0, 50, 200], minSym: 5, escMul: 0.6 }],
  ['PPM-lite o2 L', { order: 2, minCtx: [0, 20, 40], minSym: 2, escMul: 0.6 }],
  ['PPM-lite o3 M', { order: 3, minCtx: [0, 20, 100, 400], minSym: 5, escMul: 0.6 }],
  ['PPM-lite o3 L', { order: 3, minCtx: [0, 20, 40, 100], minSym: 3, escMul: 0.6 }],
  ['PPM-lite o4 XL', { order: 4, minCtx: [0, 20, 40, 60, 100], minSym: 3, escMul: 0.6 }],
];
const MODELS = {};
for (const [name, o] of acm) { const m = K.trainPPM(T, o); MODELS[name] = m; add(name, (u) => { const e = K.ppmEncodeAC(m, u.fields); return { n: e.length, v1: e.length * 1.0014, e, m, dec: 'ac' }; }, K.ppmTableBytes(m).bytes, JSON.stringify(o)); }
const MP = K.trainPPM(TP, { order: 2, minCtx: [0, 50, 200], minSym: 5, escMul: 0.6 });
add('PPM-lite o2 M over PackText output', (u, i, c) => { const e = K.ppmEncodeAC(MP, teP[c][i].fields); return { n: e.length, v1: e.length * 1.0014 }; }, K.ppmTableBytes(MP).bytes);

// --- smaz-style trained codebook
const trainBufs = T.flatMap((s) => s.map((f) => f.b));
const book = K.learnSmaz(trainBufs);
add('smaz-style trained codebook (253 entries)', (u) => { const n = u.fields.reduce((a, f) => a + K.smazEncode(book, f.b).length + 1, -1); return { n, v1: n }; }, book.reduce((a, w) => a + w.length + 1, 0), '1 B separator between fields; shoco/Unishox2-class');

// --- token dictionary + entropy coder
for (const N of [1024, 4096]) {
  const toks = K.learnTokens(trainBufs, N); const tz = K.tokenizer(toks);
  const tf = (fields) => fields.map((f) => ({ m: f.m, s: tz(f.b) }));
  const TT = T.map(tf);
  const alpha = 258 + toks.length;
  const m0 = K.trainPPM(TT, { order: 0, minCtx: [0], alpha });
  const m1 = K.trainPPM(TT, { order: 1, minCtx: [0, 30], minSym: 3, escMul: 0.6, alpha });
  const tb = toks.reduce((a, w) => a + w.length + 1, 0);
  add(`top-${N} word tokens + AC order-0`, (u) => { const e = K.ppmEncodeAC(m0, tf(u.fields)); return { n: e.length, v1: e.length }; }, tb + K.ppmTableBytes(m0).bytes);
  add(`top-${N} word tokens + AC order-1 (prev token)`, (u) => { const e = K.ppmEncodeAC(m1, tf(u.fields)); return { n: e.length, v1: e.length }; }, tb + K.ppmTableBytes(m1).bytes * 1.3);
}

// --- LZ77 with preset dictionaries (raw deflate ~ LibDeflate *WithDict), zstd + dict, brotli (built-in dict)
const trainText = cat(trainBufs.slice().sort((a, b) => D.h32(a.toString('latin1')) - D.h32(b.toString('latin1'))).map((b) => Buffer.concat([b, Buffer.from('\n')])));
const words = K.learnTokens(trainBufs, 6000, 24);
function phraseDict(size) { const parts = []; let n = 0; for (const w of words) { if (n + w.length > size) break; parts.push(w); n += w.length; } return Buffer.from(parts.reverse().join(''), 'latin1'); }
const sampleDict = (size) => trainText.subarray(trainText.length - size);
for (const [nm, dict] of [['deflate raw + 4.5 KB phrase dict', phraseDict(4608)], ['deflate raw + 32 KB phrase dict', phraseDict(32768)], ['deflate raw + 32 KB sample dict', sampleDict(32768)]]) {
  add(nm, (u) => { const n = u.fields.reduce((a, f) => { const e = f.b.length ? zlib.deflateRawSync(f.b, { level: 9, dictionary: dict }) : Buffer.alloc(0); return a + nul(e) + 1; }, -1); return { n, v1: n * 1.01 }; }, dict.length, 'per field, +1 B length/separator');
}
const zd = sampleDict(32768);
add('zstd -19 + 32 KB dict (frame magic stripped)', (u) => { const n = u.fields.reduce((a, f) => { const e = f.b.length ? zlib.zstdCompressSync(f.b, { dictionary: zd, params: { [zlib.constants.ZSTD_c_compressionLevel]: 19, [zlib.constants.ZSTD_c_checksumFlag]: 0, [zlib.constants.ZSTD_c_contentSizeFlag]: 0, [zlib.constants.ZSTD_c_dictIDFlag]: 0 } }) : Buffer.alloc(4); return a + nul(e) - 4 + 1; }, -1); return { n, v1: n }; }, zd.length, 'reference only (no Lua port)');
add('Brotli q11 (built-in 120 KB dict)', (u) => { const n = u.fields.reduce((a, f) => { const e = zlib.brotliCompressSync(f.b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: f.b.length } }); return a + nul(e) + 1; }, -1); return { n, v1: n }; }, 122784, 'reference only');

// ------------------------------------------------------------------ run
const BUCKETS = [[0, 40], [41, 120], [121, 300], [301, 600], [601, 99999]];
const res = [];
let rtFail = 0, rtN = 0;
for (const c of coders) {
  const r = { name: c.name, table: Math.round(c.table), note: c.note, cats: {}, buckets: BUCKETS.map(() => ({ i: 0, o: 0 })), all: { i: 0, o: 0, v1: 0 } };
  for (const k of CATS) {
    let i = 0, o = 0, v = 0;
    te[k].forEach((u, j) => {
      const L = lenOf(u), x = c.fn(u, j, k);
      i += L; o += x.n; v += x.v1;
      if (k !== 'title') { const bi = BUCKETS.findIndex(([a, b]) => L >= a && L <= b); r.buckets[bi].i += L; r.buckets[bi].o += x.n; }
      if (x.e && (j % 7 === 0)) {          // round-trip a sample (every 7th unit) for the decodable coders
        rtN++; const dec = x.dec === 'ac' ? K.ppmDecodeAC(x.m, x.e, u.fields.map((f) => f.m)) : K.ppmDecodeHuff(x.m, x.e, u.fields.map((f) => f.m));
        if (!dec.every((b, q) => b.equals(u.fields[q].b))) rtFail++;
      }
    });
    r.cats[k] = { n: te[k].length, i, o: Math.round(o), pct: +(100 * o / i).toFixed(1), bpc: +(8 * o / i).toFixed(2), v1pct: +(100 * v / i).toFixed(1) };
    if (k !== 'title') { r.all.i += i; r.all.o += o; r.all.v1 += v; }
  }
  r.all.pct = +(100 * r.all.o / r.all.i).toFixed(1); r.all.bpc = +(8 * r.all.o / r.all.i).toFixed(2); r.all.v1pct = +(100 * r.all.v1 / r.all.i).toFixed(1);
  r.buckets = r.buckets.map((b, q) => ({ range: BUCKETS[q].join('-'), i: b.i, pct: +(100 * b.o / b.i).toFixed(1) }));
  res.push(r);
  console.log(`${c.name.padEnd(62)} all ${String(r.all.pct).padStart(5)}% ${r.all.bpc} bpc | post ${r.cats.post.pct} reply ${r.cats.reply.pct} title ${r.cats.title.pct} chat ${r.cats.chat.pct} | v1 ${r.all.v1pct} | table ${r.table} B | ${r.buckets.map((b) => b.pct).join(' ')}`);
}
console.log('round trips sampled', rtN, 'failures', rtFail);
fs.writeFileSync('results.json', JSON.stringify({ test: Object.fromEntries(CATS.map((k) => [k, { n: te[k].length, bytes: te[k].reduce((a, u) => a + lenOf(u), 0) }])), res }, null, 1));
