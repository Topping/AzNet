'use strict';
// Corpus: could a lone control frame (B or S) have ridden in another message to the same destination sent within
// +-W seconds, at proposed v2 sizes (B 39 B conditional / S GCS ~106 B, m-frame part overhead 1 B)?
// Each host message takes at most one rider; greedy in time order. Usage: node ride.js [run ...]
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const RUNS = path.resolve(process.env.AZNET_CORPUS_RUNS || path.join(__dirname, '..', 'corpus', 'runs'));
const nHat = (ones) => ones >= 1024 ? 400 : Math.log(1 - ones / 1024) / (3 * Math.log(1 - 1 / 1024));
const sV2 = (d, chan) => 17 + (chan === 'GUILD' ? 3 : 0) + Math.ceil(Math.ceil(Math.round(nHat(d.bloomOnes)) * 7.6 / 8) * 1.0117);
const B_V2 = 39;   // corpus mean of the conditional v2 beacon (corpus_ctl.js)

async function run(name, windows) {
  const fieldsFile = path.join(RUNS, name + '.fields.jsonl');
  if (!fs.existsSync(fieldsFile)) {
    throw new Error(`Missing unarchived corpus input for "${name}": expected ${fieldsFile} (set AZNET_CORPUS_RUNS if stored externally; ride.json remains archived).`);
  }
  const rl = readline.createInterface({ input: fs.createReadStream(fieldsFile), crlfDelay: Infinity });
  const byDest = new Map();   // dest key -> [{t, ctl: size|null, v2len}]
  let msgs = 0;
  for await (const l of rl) {
    const f = JSON.parse(l);
    msgs++;
    const k = f.from + '|' + f.chan + '|' + f.to;
    let a = byDest.get(k); if (!a) byDest.set(k, a = []);
    let ctl = null, v2len;
    // v2 length of this message as a host (envelope bytes as today; M header 1 + 1 per part)
    if (f.tag === 'B') { ctl = 'B'; v2len = B_V2; }
    else if (f.tag === 'S') { ctl = 'S'; v2len = sV2(f.dec, f.chan); }
    else if (f.tag === 'M') v2len = 1 + f.parts.reduce((s, p) => s + 1 + (p.tag === 'B' ? B_V2 : p.tag === 'S' ? sV2(p.dec, f.chan) : p.len), 0);
    else if (f.tag === 'C') v2len = f.i === f.tot ? 1 + 1 + (f.len - 6) : 250;   // tail as an m part (4 B c header)
    else v2len = 1 + 1 + f.len;                                                        // lone item becomes an m part
    a.push({ t: f.t, ctl, v2len, host: false, rode: false });
  }
  const res = { run: name, msgs };
  for (const W of windows) {
    let rodeB = 0, rodeS = 0, loneB = 0, loneS = 0;
    for (const a of byDest.values()) {
      for (const m of a) { m.host = false; m.rode = false; }
      for (let i = 0; i < a.length; i++) {
        const m = a[i];
        if (!m.ctl) continue;
        if (m.ctl === 'B') loneB++; else loneS++;
        const need = m.v2len + 1;
        let best = -1;
        for (let j = i - 1; j >= 0 && m.t - a[j].t <= W; j--) if (!a[j].ctl && !a[j].host && !a[j].rode && a[j].v2len + need <= 250) { best = j; break; }
        if (best < 0) for (let j = i + 1; j < a.length && a[j].t - m.t <= W; j++) if (!a[j].ctl && !a[j].host && !a[j].rode && a[j].v2len + need <= 250) { best = j; break; }
        if (best >= 0) { a[best].host = true; m.rode = true; a[best].v2len += need; if (m.ctl === 'B') rodeB++; else rodeS++; }
      }
    }
    res['W' + W] = { loneB, rodeB, loneS, rodeS, savedMsgShare: (rodeB + rodeS) / msgs };
  }
  return res;
}
(async () => {
  const runs = process.argv.slice(2).length ? process.argv.slice(2) : ['gate', 'guild', 'bnet'];
  const out = [];
  for (const r of runs) { const x = await run(r, [0.5, 2, 5, 15]); out.push(x); console.log(JSON.stringify(x)); }
  fs.writeFileSync(path.join(__dirname, 'ride.json'), JSON.stringify(out, null, 1));
})();
