// Parameter sweep on a validation split of the TRAIN threads only (test split untouched).
const K = require('./codecs.js'), D = require('./data.js');
const tr = D.units((x) => x.split === 'train' && !D.isVal(x)), va = D.units((x) => D.isVal(x));
const T = D.trainStreams(tr); const V = [...va.post, ...va.reply, ...va.chat, ...va.title];
const inb = V.reduce((a, u) => a + u.fields.reduce((b, f) => b + f.b.length, 0), 0);
const cfgs = JSON.parse(process.argv[2]);
for (const c of cfgs) {
  const m = K.trainPPM(T, c); let o = 0; for (const u of V) o += K.ppmEncodeAC(m, u.fields).length;
  console.log(JSON.stringify(c), (100 * o / inb).toFixed(2) + '%', JSON.stringify(K.ppmTableBytes(m)));
}
