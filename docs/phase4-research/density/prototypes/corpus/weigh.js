// Traffic-weighted spent vs needed, using report 5's per-client payload B/s mix (gate point, K=1, 100% adoption)
const o = require('./' + (process.argv[2] || 'audit.json'));
const k = o.kinds;
const cHdrPerP = (k.C.n * k.C.totalBytes) / (k.EP.n * k.EP.totalBytes + k.C.n * k.C.totalBytes);
const mix = { B: 4.11, S: 5.52, W: 0.01, EP: 7.84 * (1 - cHdrPerP), C: 7.84 * cHdrPerP, ER: 5.06, EV: 11.87, M: 0.62 };
const rows = []; let tot = 0, std = 0, st = 0, real = 0;
for (const [K, bps] of Object.entries(mix)) {
  const spentBits = k[K].totalBytes * 8;
  const rs = k[K].totalBitsStd / spentBits, rt = k[K].totalBitsState / spentBits, rr = k[K].totalBitsRealText / spentBits;
  rows.push({ K, bps: +bps.toFixed(2), bytes: k[K].totalBytes, needStdB: +(k[K].totalBitsStd / 8).toFixed(1), needStateB: +(k[K].totalBitsState / 8).toFixed(1), needRealB: +(k[K].totalBitsRealText / 8).toFixed(1), rs: +rs.toFixed(3), rt: +rt.toFixed(3), rr: +rr.toFixed(3) });
  tot += bps; std += bps * rs; st += bps * rt; real += bps * rr;
}
console.table(rows);
console.log({ cHdrPerP: +cHdrPerP.toFixed(4), spentBps: +tot.toFixed(2), needStdBps: +std.toFixed(2), needStateBps: +st.toFixed(2), needRealTextStdBps: +real.toFixed(2),
  fracStd: +(std / tot).toFixed(3), fracState: +(st / tot).toFixed(3), fracReal: +(real / tot).toFixed(3),
  withCharge: { spent: 44.2, fracStd: +(std / 44.2).toFixed(3), fracState: +(st / 44.2).toFixed(3) } });
// corpus-own mix (bytes as sent in the corpus)
let cs = 0, cn = 0, cst = 0;
for (const K of ['B', 'S', 'W', 'EP', 'ER', 'EV', 'C', 'M']) { const b = k[K].n * k[K].totalBytes; cs += b; cn += k[K].n * k[K].totalBitsStd / 8; cst += k[K].n * k[K].totalBitsState / 8; }
console.log('corpus mix: spent', (cs / 1e6).toFixed(2), 'MB; need std', (cn / 1e6).toFixed(2), 'state', (cst / 1e6).toFixed(2), 'frac', (cn / cs).toFixed(3), (cst / cs).toFixed(3));
