'use strict';
// Tables for 5-integrated-v2.md from data/<run>.int.json, data/<run>.wf.int.json, data/fuzz_s*.json, sim/summary.json.
const fs = require('fs'), path = require('path');
const D = path.join(__dirname, 'data');
const RUNS = ['guild', 'bnet', 'gate'];
const J = (f) => JSON.parse(fs.readFileSync(path.join(D, f), 'utf8'));
const res = Object.fromEntries(RUNS.map(r => [r, J(r + '.int.json')]));
const pct = (a, b) => ((a / b - 1) * 100).toFixed(1) + '%';
const f1 = (x) => (Math.round(x * 10) / 10).toFixed(1);
const out = [];
const P = (s) => out.push(s);

// 1. round trip
P('### Round trip (measured: corpus2.lua)\n');
P('| run | payloads | E / B / S / W | transcode fails | frames decoded | entries compared | mismatches | decode errors | NUL in frame | > 250 B | first byte < 0x80 | 2-byte mask form | GCS members (false neg.) | GCS probes: fp / expected |');
P('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const r of RUNS) {
  const x = res[r], c = x.check, g = x.gcs;
  P(`| ${r} | ${x.payloads.toLocaleString()} | ${x.counts.E} / ${x.counts.B} / ${x.counts.S} / ${x.counts.W} | ${x.failN} | ${c.frames.toLocaleString()} | ${c.items.toLocaleString()} | ${c.mismatch} | ${c.decErr} | ${c.nulInFrame} | ${c.oversize} | ${c.firstByteBad} | ${c.maskEsc} | ${g.members.toLocaleString()} (${g.fn}) | ${g.fp} / ${Math.round(g.fpExpect)} of ${g.probes.toLocaleString()} |`);
}
// 2. stand-alone sizes (pooled, weighted by n)
P('\n### Bytes per item alone in a frame (mask byte included), pooled over the three runs (measured)\n');
const pool = {};
for (const r of RUNS) for (const [k, z] of Object.entries(res[r].sizes)) {
  const p = pool[k] = pool[k] || { n: 0 };
  for (const [f, v] of Object.entries(z)) if (f !== 'n') p[f] = (p[f] || 0) + (f.includes('Items') ? v : v * z.n);
  p.n += z.n;
}
for (const p of Object.values(pool)) for (const f of Object.keys(p)) if (f !== 'n' && !f.includes('Items')) p[f] /= p.n;
P('| kind | n | v1 today | v2T, no text coding | v2T | v3 | v3 after its author in the frame | real text: v1 | real text: v2T | real text: v3 |');
P('|---|---|---|---|---|---|---|---|---|---|');
for (const k of ['V', 'R', 'P']) { const p = pool[k]; P(`| ${k} | ${p.n.toLocaleString()} | ${f1(p.v1)} | ${f1(p.v2T_notext)} | ${f1(p.v2T)} | ${f1(p.v3)} | ${f1(p.v3_backref)} | ${p.v1_real ? f1(p.v1_real) : '='} | ${p.v2T_real ? f1(p.v2T_real) : '='} | ${p.v3_real ? f1(p.v3_real) : '='} |`); }
for (const k of ['B', 'B_f', 'B_n', 'B_s', 'S', 'W']) { const p = pool[k]; P(`| ${k} | ${p.n.toLocaleString()} | ${f1(p.v1)} | ${f1(p.v2)} | = | = | | | | |`); }
const tr = pool.P, rr = pool.R;
P(`\nText: real-text P items ${f1(tr.realRaw)} raw chars -> PackText ${f1(tr.realPacked)} B; R ${f1(rr.realRaw)} -> ${f1(rr.realPacked)} B. Coded share: P ${(100 * tr.realCodedItems / tr.n).toFixed(1)}%, R ${(100 * rr.realCodedItems / rr.n).toFixed(1)}% (real); synthetic P ${(100 * tr.synthCodedItems / tr.n).toFixed(1)}%, R ${(100 * rr.synthCodedItems / rr.n).toFixed(1)}%.`);

// 3. packing totals
P('\n### Messages and bytes, whole corpus (measured)\n');
P('| run | window | text | v1 msgs | v1 charged MB | v2T msgs | v2T payload | v2T charged | v3 msgs | v3 payload | v3 charged |');
P('|---|---|---|---|---|---|---|---|---|---|---|');
const tot = {};
for (const r of RUNS) for (const row of res[r].pack) {
  const k = row.W + '|' + row.text;
  const t = tot[k] = tot[k] || { v1: { msgs: 0, bytes: 0, charged: 0 }, v2T: { msgs: 0, bytes: 0, charged: 0 }, v3: { msgs: 0, bytes: 0, charged: 0 } };
  for (const f of ['v1', 'v2T', 'v3']) for (const m of ['msgs', 'bytes', 'charged']) t[f][m] += row[f][m];
  P(`| ${r} | ${row.W} | ${row.text} | ${row.v1.msgs.toLocaleString()} | ${(row.v1.charged / 1e6).toFixed(2)} | ${pct(row.v2T.msgs, row.v1.msgs)} | ${pct(row.v2T.bytes, row.v1.bytes)} | ${pct(row.v2T.charged, row.v1.charged)} | ${pct(row.v3.msgs, row.v1.msgs)} | ${pct(row.v3.bytes, row.v1.bytes)} | ${pct(row.v3.charged, row.v1.charged)} |`);
}
for (const [k, t] of Object.entries(tot)) { const [W, txt] = k.split('|'); P(`| **all** | ${W} | ${txt} | ${t.v1.msgs.toLocaleString()} | ${(t.v1.charged / 1e6).toFixed(2)} | **${pct(t.v2T.msgs, t.v1.msgs)}** | **${pct(t.v2T.bytes, t.v1.bytes)}** | **${pct(t.v2T.charged, t.v1.charged)}** | **${pct(t.v3.msgs, t.v1.msgs)}** | **${pct(t.v3.bytes, t.v1.bytes)}** | **${pct(t.v3.charged, t.v1.charged)}** |`); }

// 4. per kind (gate, real text) + per-client projection on report 5's mix
const MIX = { B: 4.11, S: 5.52, W: 0.01, P: 7.62, R: 5.06, V: 11.87, framing: 0.84 };   // report 5 §2.1 (P without its C headers; framing = M 0.62 + C 0.22)
const MSG0 = 0.229;
P('\n### Per kind on the gate run, real text (measured), and per client on report 5\'s mix (inference)\n');
const proj = {};
for (const W of [0, 5.3]) {
  const row = res.gate.pack.find(x => x.W === W && x.text === 'real');
  P(`\n**Window ${W} s**\n`);
  P('| kind | v1 bytes | v2T bytes | v3 bytes | v1 msgs (byte share) | v2T msgs | v3 msgs | mix B/s today | v2T B/s | v3 B/s |');
  P('|---|---|---|---|---|---|---|---|---|---|');
  const pc = { v2T: 0, v3: 0 };
  for (const k of ['B', 'S', 'W', 'P', 'R', 'V', 'framing']) {
    const a = row.v1.kb[k] || 0, b = row.v2T.kb[k] || 0, c = row.v3.kb[k] || 0;
    const r2 = a ? b / a : 0, r3 = a ? c / a : 0;
    pc.v2T += MIX[k] * r2; pc.v3 += MIX[k] * r3;
    P(`| ${k} | ${a.toLocaleString()} | ${b.toLocaleString()} (${pct(b, a)}) | ${c.toLocaleString()} (${pct(c, a)}) | ${Math.round(row.v1.km[k] || 0).toLocaleString()} | ${Math.round(row.v2T.km[k] || 0).toLocaleString()} | ${Math.round(row.v3.km[k] || 0).toLocaleString()} | ${MIX[k]} | ${(MIX[k] * r2).toFixed(2)} | ${(MIX[k] * r3).toFixed(2)} |`);
  }
  const m2 = MSG0 * row.v2T.msgs / row.v1.msgs, m3 = MSG0 * row.v3.msgs / row.v1.msgs;
  proj[W] = { pay2: pc.v2T, pay3: pc.v3, m2, m3, chg2: pc.v2T + 40 * m2, chg3: pc.v3 + 40 * m3 };
  P(`| **total** | | | | | | | **35.0** | **${pc.v2T.toFixed(1)}** | **${pc.v3.toFixed(1)}** |`);
  P(`\nPer client (inference: measured ratios x report 5 mix): payload 35.0 -> **${pc.v2T.toFixed(1)}** (v2T) / **${pc.v3.toFixed(1)}** (v3) B/s; msg/s 0.229 -> ${m2.toFixed(3)} / ${m3.toFixed(3)}; charged 44.2 -> **${(pc.v2T + 40 * m2).toFixed(1)}** / **${(pc.v3 + 40 * m3).toFixed(1)}** B/s.`);
}

// 5. waterfall
const wfs = RUNS.filter(r => fs.existsSync(path.join(D, r + '.wf.int.json'))).map(r => J(r + '.wf.int.json'));
if (wfs.length) {
  P('\n### Waterfall, cumulative, all runs pooled (measured: corpus2.lua waterfall mode)\n');
  for (const txt of ['real', 'synth']) for (const W of [0, 5.3]) {
    const steps = {};
    for (const w of wfs) for (const a of w.waterfall) if (a.W === W && a.text === txt) {
      const s = steps[a.step] = steps[a.step] || { msgs: 0, bytes: 0, charged: 0 };
      s.msgs += a.msgs; s.bytes += a.bytes; s.charged += a.charged;
    }
    const names = Object.keys(steps).sort();
    const base = steps[names[0]];
    P(`\n**${txt} text, window ${W} s** (${wfs.length} runs)\n`);
    P('| step | payload | step saves (payload) | charged | step saves (charged) | messages | step saves (msgs) |');
    P('|---|---|---|---|---|---|---|');
    let prev = null;
    for (const n of names) {
      const s = steps[n];
      const d = (a, b) => prev ? ((a - b) / base[Object.keys(s).find(k => s[k] === a)] * 100) : 0;
      P(`| ${n} | ${pct(s.bytes, base.bytes)} | ${prev ? ((s.bytes - prev.bytes) / base.bytes * 100).toFixed(1) + ' pts' : ''} | ${pct(s.charged, base.charged)} | ${prev ? ((s.charged - prev.charged) / base.charged * 100).toFixed(1) + ' pts' : ''} | ${pct(s.msgs, base.msgs)} | ${prev ? ((s.msgs - prev.msgs) / base.msgs * 100).toFixed(1) + ' pts' : ''} |`);
      prev = s;
    }
  }
}
// 6. fuzz
const fz = fs.readdirSync(D).filter(f => /^fuzz_s\d+\.json$/.test(f)).map(J);
if (fz.length) {
  P('\n### Fuzz (measured: fuzz.lua)\n');
  const cats = {};
  let total = 0, esc = 0, maxMs = 0, maxCat = '', over = 0, maxOut = 0, sig = { checked: 0, acc: 0, rej: 0, unch: 0, mal: 0 }, items = 0;
  for (const z of fz) {
    total += z.fuzz.total; esc += z.fuzz.escapes; over += z.fuzz.overBudget; items += z.fuzz.items;
    if (z.fuzz.maxMs > maxMs) { maxMs = z.fuzz.maxMs; maxCat = z.fuzz.maxMsCat; }
    maxOut = Math.max(maxOut, z.fuzz.maxOut);
    sig.checked += z.sig.checked; sig.acc += z.sig.mutatedAccepted; sig.rej += z.sig.mutatedRejected; sig.unch += z.sig.unchanged; sig.mal += z.sig.malformedAccepted || 0;
    for (const [c, v] of Object.entries(z.fuzz.byCat)) { const q = cats[c] = cats[c] || { n: 0, esc: 0, maxMs: 0, items: 0, maxOut: 0 }; q.n += v.n; q.esc += v.esc; q.items += v.items; q.maxMs = Math.max(q.maxMs, v.maxMs); q.maxOut = Math.max(q.maxOut, v.maxOut); }
  }
  P('| category | frames | Lua errors escaping | items decoded | max ms per frame | max decoded bytes per frame |');
  P('|---|---|---|---|---|---|');
  for (const [c, q] of Object.entries(cats)) P(`| ${c} | ${q.n.toLocaleString()} | ${q.esc} | ${q.items.toLocaleString()} | ${q.maxMs.toFixed(2)} | ${q.maxOut} |`);
  P(`| **all** | **${total.toLocaleString()}** | **${esc}** | ${items.toLocaleString()} | **${maxMs.toFixed(2)}** (${maxCat}) | ${maxOut} |`);
  P(`\nFrames over 2 ms: ${over}. Signed items: ${sig.checked.toLocaleString()} mutated items verified with real crypto: **${sig.acc} accepted**, ${sig.rej} rejected; ${sig.unch.toLocaleString()} decoded unchanged (same signed content as an original); malformed items reaching the verifier: ${sig.mal}. Seeds: ${fz.map(z => z.seed).join(', ')}; originals verify ${fz[0].originalsVerify}; unmutated frames decode and verify ${fz[0].baseDecodeVerify}; mean decode ${ (fz.reduce((a, z) => a + z.fuzz.meanMs, 0) / fz.length).toFixed(3)} ms; real verify ${(fz.reduce((a, z) => a + z.sig.verifyMsMean, 0) / fz.length).toFixed(2)} ms; sign ${fz[0].signMsPerItem.toFixed(2)} ms per item.`);
}
P('\nCPU (wasmoon): ' + RUNS.map(r => `${r}: encode ${res[r].cpu.encMsPerPart.toFixed(3)} ms/part, decode ${res[r].cpu.decMsPerFrame.toFixed(3)} ms/frame`).join('; '));
fs.writeFileSync(path.join(D, 'tables.md'), out.join('\n') + '\n');
fs.writeFileSync(path.join(D, 'proj.json'), JSON.stringify({ proj, pool }, null, 1));
console.log(out.join('\n'));
