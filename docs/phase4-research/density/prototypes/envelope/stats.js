'use strict';
// Corpus structure stats for the envelope lane. node stats.js <run>
const fs = require('fs'), path = require('path'), readline = require('readline');
const C = path.resolve(__dirname, '..', 'corpus', 'runs');
const run = process.argv[2] || 'guild';
async function lines(f, cb) { const rl = readline.createInterface({ input: fs.createReadStream(f), crlfDelay: Infinity }); for await (const l of rl) if (l) cb(JSON.parse(l)); }
(async () => {
  const fr = new Map();
  await lines(path.join(C, run + '.frames.jsonl'), f => fr.set(f.n, { fromName: f.fromName, status: f.status, why: f.why, toName: f.toName }));
  const st = { frames: 0, msgsByTag: {}, eTx: {}, eTxChan: {}, authorIsSender: {}, mParts: {}, mPartTags: {}, mIdRepeat: 0, mE: 0, chunkItems: 0, chunkFrames: 0, items: new Map(), serveE: 0, ownE: 0, relayE: 0 };
  const inc = (o, k, v = 1) => { o[k] = (o[k] || 0) + v; };
  const seenAuthorsPerDest = new Map();
  let lastByDest = new Map(); const gaps = [];
  await lines(path.join(C, run + '.fields.jsonl'), f => {
    const meta = fr.get(f.n) || {};
    st.frames++; inc(st.msgsByTag, f.tag);
    const dest = f.from + '|' + f.chan + '|' + f.to;
    const lt = lastByDest.get(dest); if (lt !== undefined) gaps.push(f.t - lt); lastByDest.set(dest, f.t);
    const handleE = (dec, inM) => {
      if (!dec || dec.t !== 'E') return;
      inc(st.eTx, dec.kind); inc(st.eTxChan, f.chan);
      const k = f.chan + (dec.author === meta.fromName ? ':self' : ':other'); inc(st.authorIsSender, k);
      st.items.set(dec.id + ':' + dec.ts, (st.items.get(dec.id + ':' + dec.ts) || 0) + 1);
    };
    if (f.tag === 'M') {
      inc(st.mParts, f.parts.length);
      const ids = new Map();
      for (const p of f.parts) { inc(st.mPartTags, p.tag); handleE(p.dec, true); if (p.dec && p.dec.t === 'E') { st.mE++; const k = p.dec.author + p.dec.pub; if (ids.has(k)) st.mIdRepeat++; ids.set(k, 1); } }
    } else if (f.tag === 'C') { st.chunkFrames++; if (f.assembled) { st.chunkItems++; handleE(f.assembled.dec); } }
    else if (f.tag[0] === 'E') handleE(f.dec);
  });
  gaps.sort((a, b) => a - b);
  const q = p => gaps[Math.floor(p * (gaps.length - 1))];
  const uniq = st.items.size; let tx = 0; for (const v of st.items.values()) tx += v;
  delete st.items;
  console.log(JSON.stringify({ run, ...st, uniqueItems: uniq, itemTx: tx, txPerItem: tx / uniq, destGapQ: [q(0.1), q(0.25), q(0.5), q(0.75), q(0.9)] }, null, 1));
})();
