// Weighted waste (std and state) by category, B/s per client (report 5 mix)
const o = require('./audit.json'); const k = o.kinds;
const cH = (k.C.n * k.C.totalBytes) / (k.EP.n * k.EP.totalBytes + k.C.n * k.C.totalBytes);
const mix = { B: 4.11, S: 5.52, W: 0.01, EP: 7.84 * (1 - cH), C: 7.84 * cH, ER: 5.06, EV: 11.87, M: 0.62 };
const cat = (K, f) => {
  if (K === 'C' || K === 'M') return 'framing';
  if (['author', 'kid'].includes(f) || f === 'pub') return 'identity';
  if (['sig'].includes(f)) return 'sig';
  if (['ts', 'maxTs'].includes(f)) return 'time';
  if (['title', 'body'].includes(f)) return 'text';
  if (f === 'bloom') return 'bloom';
  if (['target', 'root', 'ids'].includes(f)) return 'ids';
  if (['digest', 'buckets', 'shardDig'].includes(f)) return 'digests';
  return 'constants/derivable/tags';
};
const out = {}; let tabs = 0;
for (const [K, w] of Object.entries(mix)) {
  const occ = w / k[K].totalBytes;
  for (const [f, r] of Object.entries(k[K].fields)) {
    const c = cat(K, f); out[c] = out[c] || { spent: 0, std: 0, state: 0, real: 0 };
    out[c].spent += occ * r.bytes; out[c].std += occ * (r.bytes - r.bitsStd / 8); out[c].state += occ * (r.bytes - r.bitsState / 8);
    out[c].real += occ * (r.bytes - (r.realistic != null ? r.realistic : r.bitsStd) / 8);
  }
  if (k[K].tabs) tabs += occ * k[K].tabs;
}
for (const v of Object.values(out)) for (const x in v) v[x] = +v[x].toFixed(2);
console.table(out); console.log('tabs B/s (included above)', tabs.toFixed(2), 'cH', cH, 'C.tot H', require('./audit.json').extra.cTot);
