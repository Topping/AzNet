'use strict';
// Length distribution of the sanitised corpus (English, train+test) vs SDK limits, by kind and source family.
const fs = require('fs'); const D = require('./data.js');
const LIM = { title: 120, body: 900, reply: 500, chat: 255 };
const pct = (a, p) => a[Math.min(a.length - 1, Math.floor(p * a.length))];
const out = {};
for (const kind of ['title', 'body', 'reply', 'chat']) for (const fam of ['all', 'forum', 'reddit', 'chat']) {
  const xs = D.C.filter((x) => x.lang === 'en' && x.kind === kind && (fam === 'all' || x.src.startsWith(fam)));
  if (!xs.length) continue;
  const L = xs.map((x) => Buffer.byteLength(x.text)).sort((a, b) => a - b);
  const cut = xs.filter((x) => x.rawLen > LIM[kind]).length;
  const mean = L.reduce((a, b) => a + b, 0) / L.length;
  out[`${kind}/${fam}`] = { n: L.length, mean: +mean.toFixed(0), p10: pct(L, 0.1), p50: pct(L, 0.5), p90: pct(L, 0.9), p99: pct(L, 0.99), rawOverLimitPct: +(100 * cut / xs.length).toFixed(1), atLimitPct: +(100 * L.filter((l) => l >= LIM[kind] - 2).length / L.length).toFixed(1),
    le40: +(100 * L.filter((l) => l <= 40).length / L.length).toFixed(1), le156: +(100 * L.filter((l) => l <= 156).length / L.length).toFixed(1) };
}
// post = title + body (forum / reddit) total text
const posts = D.units((x) => x.lang === 'en').post.map((u) => u.fields[0].b.length + u.fields[1].b.length).sort((a, b) => a - b);
out['post(title+body)/all'] = { n: posts.length, mean: Math.round(posts.reduce((a, b) => a + b, 0) / posts.length), p10: pct(posts, 0.1), p50: pct(posts, 0.5), p90: pct(posts, 0.9), p99: pct(posts, 0.99), titleOnlyPct: +(100 * D.units((x) => x.lang === 'en').post.filter((u) => !u.fields[1].b.length).length / posts.length).toFixed(1) };
console.table(out);
fs.writeFileSync('lengths.json', JSON.stringify(out, null, 1));
