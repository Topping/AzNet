'use strict';
// Robustness: domain shift (leave one source family out), other locales, per-locale / multi-locale tables,
// worst-case expansion and fallback. Writes robust.json.
const fs = require('fs');
const K = require('./codecs.js'), D = require('./data.js');
const lenOf = (u) => u.fields.reduce((a, f) => a + f.b.length, 0);
const packLen = (u) => u.packLen;
const O2M = { order: 2, minCtx: [0, 50, 200], minSym: 5, escMul: 0.6 };
const O3M = { order: 3, minCtx: [0, 20, 100, 400], minSym: 5, escMul: 0.6 };
const O1 = { order: 1, minCtx: [0, 20], minSym: 3, escMul: 0.6 };
const O0 = { order: 0, minCtx: [0] };
const fam = (x) => x.src.split('-')[0];         // forum | reddit | chat
const allU = (u) => [...u.post, ...u.reply, ...u.chat];
function withPack(sel) {                         // attach PackText length to each unit
  const u = D.units(sel), p = D.units(sel, { pack: true });
  for (const k of ['post', 'reply', 'title', 'chat']) u[k].forEach((x, i) => { x.packLen = lenOf(p[k][i]); });
  return u;
}
function evalModel(m, units) {
  let i = 0, o = 0, of = 0, pk = 0, worst = 0, nWorse = 0;
  for (const u of units) {
    const L = lenOf(u); if (!L) continue;
    const e = K.ppmEncodeAC(m, u.fields).length;
    i += L; o += e; pk += packLen(u);
    const fb = Math.min(e, packLen(u)) + 0;     // coder with fallback to PackText (flag carried in the codec byte)
    of += fb; if (e > packLen(u)) nWorse++;
    worst = Math.max(worst, e / L);
  }
  return { n: units.length, bytes: i, pct: +(100 * o / i).toFixed(1), withFallback: +(100 * of / i).toFixed(1), pack: +(100 * pk / i).toFixed(1), worsePct: +(100 * nWorse / units.length).toFixed(1), worstRatio: +worst.toFixed(2) };
}
const out = { domain: {}, locales: {}, perLocale: {}, multi: {}, adversarial: {} };

// 1. leave-one-family-out (train on the other families' TRAIN split; test on ALL of the held-out family)
for (const held of ['forum', 'reddit', 'chat']) {
  const tr = D.units((x) => x.split === 'train' && fam(x) !== held);
  const te = withPack((x) => x.lang === 'en' && fam(x) === held);
  const T = D.trainStreams(tr);
  out.domain[held] = {};
  for (const [nm, o] of [['AC-o0', O0], ['AC-o1', O1], ['PPM-o2M', O2M], ['PPM-o3M', O3M]]) out.domain[held][nm] = evalModel(K.trainPPM(T, o), allU(te));
  // in-domain reference: full training split, same family's test split
  const teIn = withPack((x) => x.split === 'test' && fam(x) === held);
  out.domain[held]['PPM-o2M in-domain (test split)'] = evalModel(K.trainPPM(D.trainStreams(D.units('train')), O2M), allU(teIn));
  console.log('domain', held, JSON.stringify(out.domain[held]));
}

// 2. other locales under the English table
const T_en = D.trainStreams(D.units('train'));
const M2 = K.trainPPM(T_en, O2M), M0 = K.trainPPM(T_en, O0);
for (const lang of ['de', 'fr', 'es', 'ru', 'zh']) {
  const u = withPack((x) => x.lang === lang);
  out.locales[lang] = { 'AC-o0 (en table)': evalModel(M0, allU(u)), 'PPM-o2M (en table)': evalModel(M2, allU(u)) };
  console.log('locale', lang, JSON.stringify(out.locales[lang]));
}

// 3. per-locale tables (50/50 thread split inside the locale) and one multi-locale table
const locTrain = (lang) => (x) => x.lang === lang && D.h32('L' + x.thread) % 2 === 0;
const locTest = (lang) => (x) => x.lang === lang && D.h32('L' + x.thread) % 2 === 1;
const SMALL = { order: 2, minCtx: [0, 20, 60], minSym: 3, escMul: 0.6 };
const multiTrain = [...T_en];
for (const lang of ['de', 'fr', 'es', 'ru']) {
  const trL = D.trainStreams(D.units(locTrain(lang))); multiTrain.push(...trL);
  const teL = allU(withPack(locTest(lang)));
  const m = K.trainPPM(trL, SMALL);
  out.perLocale[lang] = { trainBytes: trL.reduce((a, s) => a + s.reduce((b, f) => b + f.b.length, 0), 0), table: K.ppmTableBytes(m).bytes, own: evalModel(m, teL), enTable: evalModel(M2, teL) };
  console.log('perLocale', lang, JSON.stringify(out.perLocale[lang]));
}
const MM = K.trainPPM(multiTrain, O2M);
out.multi.table = K.ppmTableBytes(MM).bytes; out.multi.enTable = K.ppmTableBytes(M2).bytes;
out.multi.en = { multi: evalModel(MM, allU(withPack('test'))), enOnly: evalModel(M2, allU(withPack('test'))) };
for (const lang of ['de', 'fr', 'es', 'ru']) out.multi[lang] = evalModel(MM, allU(withPack(locTest(lang))));
console.log('multi', JSON.stringify(out.multi));

// 4. adversarial / worst case: random bytes 2..255, a run of the rarest byte, Cyrillic under the en table
const rnd = (() => { let s = 7; return () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648; })();
const mk = (b) => ({ fields: [{ m: 3, b }] });
const rare = M2.tabs[0].get(0).syms[M2.tabs[0].get(0).syms.length - 1];
const cases = {
  'random bytes 2..255 (500 B)': Buffer.from(Array.from({ length: 500 }, () => 2 + Math.floor(rnd() * 254))),
  'rarest order-0 byte x 500': Buffer.alloc(500, rare),
  'Cyrillic UTF-8 sentence (en table)': Buffer.from('Привет всем, ищу гильдию для рейдов по вечерам, играю за паладина.'),
  'repeated "aaaa" x 500': Buffer.alloc(500, 97),
};
for (const [k, b] of Object.entries(cases)) { const e = K.ppmEncodeAC(M2, mk(b).fields).length; out.adversarial[k] = { in: b.length, out: e, ratio: +(e / b.length).toFixed(3) }; }
// theoretical worst: max bits for one byte = escapes o2 + o1 + the smallest o0 probability
const t0 = M2.tabs[0].get(0); const minP0 = Math.min(...t0.freq) / t0.tot;
let maxEsc2 = 0, maxEsc1 = 0;
for (const t of M2.tabs[2].values()) maxEsc2 = Math.max(maxEsc2, -Math.log2(t.freq[t.idx.get(K.ESC)] / t.tot));
for (const t of M2.tabs[1].values()) maxEsc1 = Math.max(maxEsc1, -Math.log2(t.freq[t.idx.get(K.ESC)] / t.tot));
out.adversarial.boundBitsPerByte = +(maxEsc2 + maxEsc1 - Math.log2(minP0)).toFixed(1);
console.log('adversarial', JSON.stringify(out.adversarial));
fs.writeFileSync('robust.json', JSON.stringify(out, null, 1));
