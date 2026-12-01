'use strict';
// Wire effect: frames/messages/charged bytes per post and reply under each text coder.
// Frame model (from 2-wire-encoding.md model2.js, code-derived): P = 90.7 + NL + text, R = 107.7 + NL + text, NL = 14;
// single frame if <= 250 B, else ceil(L / 215) C chunks of slice + 10 B; charge 40 B per message.
// Coded variants: + 1 B codec marker; per item the sender keeps min(coded + 1, PackText) (fallback).
// Two length distributions: (a) the real test split as is; (b) the simulator's text model
//   (title U[20,70], body lognormal(140, 0.9) clipped [8, 880]; reply lognormal(60, 0.8) clipped [4, 480])
//   filled with real test text cut to those lengths.
const fs = require('fs');
const K = require('./codecs.js'), D = require('./data.js'), G = require('./gen_lua.js');
const NL = 14, OVH = 40, PFIX = 90.7, RFIX = 107.7;
const frames = (L) => (L <= 250 ? [L] : Array.from({ length: Math.ceil(L / 215) }, (_, i) => Math.min(215, L - i * 215) + 10));
const te = D.units('test');
const pk = D.units('test', { pack: true });
const T = D.trainStreams(D.units('train'));
const lua = (Buffer) => Buffer;
void lua;
const models = {
  'Huffman o0': (() => { const m = K.huffify(K.trainPPM(T, { order: 0, minCtx: [0] }), 12); return (f) => { const e = K.ppmEncodeHuff(m, f); let z = 0; for (const b of e) if (b === 0) z++; return e.length + z; }; })(),
  'AC o1 (11 KB)': (() => { const m = K.trainPPM(T, { order: 1, minCtx: [0, 20], minSym: 3, escMul: 0.6 }); return (f) => K.ppmEncodeAC(m, f).length; })(),
  'PPM o2 S (24 KB)': (() => { const m = K.trainPPM(T, { order: 2, minCtx: [0, 30, 1000], minSym: 10, escMul: 0.6 }); return (f) => K.ppmEncodeAC(m, f).length; })(),
  'PPM o2 M (39 KB)': (() => { const m = K.trainPPM(T, { order: 2, minCtx: [0, 50, 200], minSym: 5, escMul: 0.6 }); return (f) => K.ppmEncodeAC(m, f).length; })(),
  'PPM o3 M (88 KB)': (() => { const m = K.trainPPM(T, { order: 3, minCtx: [0, 20, 100, 400], minSym: 5, escMul: 0.6 }); return (f) => K.ppmEncodeAC(m, f).length; })(),
};
const packed = (fields) => fields.reduce((a, f) => a + Buffer.byteLength(D.packJS(f.b)), 0);
// JS port check of PackText is avoided: we use the Lua PackText outputs stored in the corpus; for cut texts use a JS port.
function run(items, label) {
  const names = ['PackText (today)', ...Object.keys(models)];
  const acc = Object.fromEntries(names.map((n) => [n, { P: { f: 0, b: 0, ch: 0, n: 0, txt: 0 }, R: { f: 0, b: 0, ch: 0, n: 0, txt: 0 } }]));
  const changed = Object.fromEntries(names.map((n) => [n, { P: 0, R: 0 }]));
  for (const it of items) {
    const base = it.kind === 'P' ? PFIX : RFIX;
    let msgsToday = 0;
    for (const n of names) {
      const t = n === 'PackText (today)' ? it.pack : Math.min(models[n](it.fields) + 1, it.pack);
      const L = Math.ceil(base + NL + t);
      const fr = frames(L); const a = acc[n][it.kind];
      a.f += fr.length; a.b += fr.reduce((x, y) => x + y, 0); a.ch += fr.length > 1 ? 1 : 0; a.n++; a.txt += t;
      if (n === 'PackText (today)') msgsToday = fr.length; else if (fr.length !== msgsToday) changed[n][it.kind]++;
    }
  }
  const out = {};
  for (const n of names) {
    out[n] = {};
    for (const k of ['P', 'R']) {
      const a = acc[n][k]; const b0 = acc['PackText (today)'][k];
      const charged = (a.b + OVH * a.f) / a.n, charged0 = (b0.b + OVH * b0.f) / b0.n;
      out[n][k] = { items: a.n, msgsPerItem: +(a.f / a.n).toFixed(3), chunkedPct: +(100 * a.ch / a.n).toFixed(1), wireB: +(a.b / a.n).toFixed(1), chargedB: +charged.toFixed(1),
        dCharged: +(100 * (charged / charged0 - 1)).toFixed(1), dMsgs: +(100 * (a.f / b0.f - 1)).toFixed(1), itemsChangingMsgCount: +(100 * changed[n][k] / a.n).toFixed(1), textB: +(a.txt / a.n).toFixed(1) };
    }
  }
  console.log(`\n== ${label}`);
  for (const n of names) for (const k of ['P', 'R']) { const r = out[n][k]; console.log(`${n.padEnd(20)} ${k} msgs/item ${r.msgsPerItem} chunked ${r.chunkedPct}% wire ${r.wireB} charged ${r.chargedB} (${r.dCharged}%) msgs ${r.dMsgs}% changed ${r.itemsChangingMsgCount}% text ${r.textB}`); }
  return out;
}
// (a) real test distribution
const itemsA = [];
te.post.forEach((u, i) => itemsA.push({ kind: 'P', fields: u.fields, pack: pk.post[i].fields.reduce((a, f) => a + f.b.length, 0) }));
te.reply.forEach((u, i) => itemsA.push({ kind: 'R', fields: u.fields, pack: pk.reply[i].fields.reduce((a, f) => a + f.b.length, 0) }));
te.chat.forEach((u, i) => itemsA.push({ kind: 'P', fields: [{ m: 1, b: u.fields[0].b }, { m: 2, b: Buffer.alloc(0) }], pack: pk.chat[i].fields[0].b.length, chat: true }));
const resA = run(itemsA.filter((x) => !x.chat), 'real test split: posts (forum+reddit) and replies');
const resAc = run(itemsA.filter((x) => x.chat || x.kind === 'R'), 'real test split: chat lines sent as title-only posts (R rows = replies again)');
// (b) sim length model with real text cut to length
let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
const lognormal = (m, s) => m * Math.exp(s * gauss() - 0.5 * s * s);
const cutUtf8 = (b, n) => { let e = Math.min(n, b.length); while (e > 0 && e < b.length && (b[e] & 0xc0) === 0x80) e--; return b.subarray(0, e); };
const titles = te.title.map((u) => u.fields[0].b).filter((b) => b.length >= 20);
const bodies = [...te.post.map((u) => u.fields[1].b), ...te.reply.map((u) => u.fields[0].b)].filter((b) => b.length >= 8);
const pick = (pool, n) => { for (let t = 0; t < 50; t++) { const b = pool[Math.floor(rnd() * pool.length)]; if (b.length >= n) return cutUtf8(b, n); } const big = pool.filter((b) => b.length >= n); return cutUtf8(big[Math.floor(rnd() * big.length)] || pool[0], n); };
const itemsB = [];
for (let i = 0; i < 6000; i++) {
  const t = pick(titles, 20 + Math.round(rnd() * 50)), b = pick(bodies, Math.max(8, Math.min(880, Math.round(lognormal(140, 0.9)))));
  const fields = [{ m: 1, b: t }, { m: 2, b }];
  itemsB.push({ kind: 'P', fields, pack: packed(fields) });
  const r = pick(bodies, Math.max(4, Math.min(480, Math.round(lognormal(60, 0.8)))));
  itemsB.push({ kind: 'R', fields: [{ m: 3, b: r }], pack: packed([{ m: 3, b: r }]) });
}
const resB = run(itemsB, 'sim length model (title U[20,70], body LN(140,0.9), reply LN(60,0.8)) with real text');
// per-client B/s using 5-traffic-model.md (P 9.59, R 6.22 charged B/s; P 0.0443, R 0.0257 msg/s per client)
const bps = {};
for (const n of Object.keys(resB)) bps[n] = { P_Bps: +(9.59 * (1 + resB[n].P.dCharged / 100)).toFixed(2), R_Bps: +(6.22 * (1 + resB[n].R.dCharged / 100)).toFixed(2), P_msgps: +(0.0443 * (1 + resB[n].P.dMsgs / 100)).toFixed(4), R_msgps: +(0.0257 * (1 + resB[n].R.dMsgs / 100)).toFixed(4) };
console.log('\nper-client (scaled from 5-traffic-model.md):', JSON.stringify(bps, null, 1));
fs.writeFileSync('wire.json', JSON.stringify({ real: resA, realChat: resAc, sim: resB, perClient: bps }, null, 1));
void G;
