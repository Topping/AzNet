const o = require('./audit.json');
const DER = { kid: 'pub (KeyId)', count: 'Σ bucket cnt8', pow: 'recompute (first valid n from 0)', parent: 'root (sim: always)', app: 'static app table', board: 'static board table', tags: 'empty', shardDig: 'digest + beacon count (bits=0) / beacon buckets', 'tag+ver+scope': 'scope/ver constant', salt: 'send time (time part)', ts: '', author: 'channel sender (first hop) / pub', pub: 'author via key cache', digest: '', buckets: 'digest (1 of 8 sums)' };
for (const K of ['EV', 'ER', 'EP', 'B', 'S', 'W', 'C', 'M']) {
  const k = o.kinds[K];
  console.log(`\n#### ${K}  (n = ${k.n} samples)\n`);
  console.log('| field | bytes now (incl. tab) | of which escapes | bits std | bits state | waste std (B) | waste state (B) | derivable from / note |');
  console.log('|---|---|---|---|---|---|---|---|');
  let b = 0, e = 0, s = 0, t = 0;
  for (const [f, r] of Object.entries(k.fields)) {
    b += r.bytes; e += r.esc; s += r.bitsStd; t += r.bitsState;
    const note = (DER[f] ? DER[f] + '. ' : '') + (r.note || '') + (r.realistic != null ? `; real text at 0.55 x 8 bits/char: ${r.realistic} bits` : '');
    console.log(`| ${f} | ${r.bytes.toFixed(2)} | ${r.esc.toFixed(2)} | ${r.bitsStd.toFixed(1)} | ${r.bitsState.toFixed(1)} | ${(r.bytes - r.bitsStd / 8).toFixed(1)} | ${(r.bytes - r.bitsState / 8).toFixed(1)} | ${note.replace(/\|/g, '/')} |`);
  }
  console.log(`| **total** | **${b.toFixed(1)}** | ${e.toFixed(2)} | **${s.toFixed(0)}** (${(s / 8).toFixed(1)} B) | **${t.toFixed(0)}** (${(t / 8).toFixed(1)} B) | ${(b - s / 8).toFixed(1)} (${(100 * (1 - s / 8 / b)).toFixed(0)}%) | ${(b - t / 8).toFixed(1)} (${(100 * (1 - t / 8 / b)).toFixed(0)}%) | tabs ${k.tabs ?? '-'} |`);
}
