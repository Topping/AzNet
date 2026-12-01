'use strict';
// Integrated v2 prep (density 5). Splits the corpus into per-destination payload streams (as envelope/prep.js) and
// annotates the control payloads with what the v2 encoder needs that the v1 bytes do not carry:
//   B: beacon form by the control lane's rules (full / no-pub / short), holdsYourKey bit, and a pin check
//      (for pub-less forms: did this receiver pin exactly this pub from an earlier full beacon of the sender?)
//   S: the Bloom's yes-set over the run's universe of item keys (the semantic content of the summary), a sample of
//      no-answers (for the GCS false-positive count), and whether a Bloom rebuilt from the yes-set equals the original
//      bit array bit for bit.
//   node prep2.js <run>  ->  data/<run>.payloads.txt, data/<run>.keys.txt, data/<run>.prep.json
const fs = require('fs'), path = require('path'), readline = require('readline'), crypto = require('crypto');
const C = path.resolve(__dirname, '..', 'corpus', 'runs');
const run = process.argv[2] || 'guild';
const OUT = path.join(__dirname, 'data'); fs.mkdirSync(OUT, { recursive: true });
const sha = (s) => crypto.createHash('sha256').update(Buffer.from(s, 'latin1')).digest();

async function* zip(a, b) {
  const ia = readline.createInterface({ input: fs.createReadStream(a), crlfDelay: Infinity })[Symbol.asyncIterator]();
  const ib = readline.createInterface({ input: fs.createReadStream(b), crlfDelay: Infinity })[Symbol.asyncIterator]();
  while (true) {
    const [x, y] = await Promise.all([ia.next(), ib.next()]);
    if (x.done || y.done) return;
    yield [JSON.parse(x.value), JSON.parse(y.value)];
  }
}

(async () => {
  // pass 1: universe of item keys (whole run)
  const keys = new Map();     // itemKey -> {i, hk(8 B), sb (shard byte = byte 9)}
  const decsOf = (fd) => fd.tag === 'M' ? fd.parts.map(p => p.dec) : fd.tag === 'C' ? (fd.assembled ? [fd.assembled.dec] : []) : [fd.dec];
  {
    const rl = readline.createInterface({ input: fs.createReadStream(path.join(C, run + '.fields.jsonl')), crlfDelay: Infinity });
    for await (const l of rl) {
      const fd = JSON.parse(l);
      for (const d of decsOf(fd)) if (d && d.itemKey && !keys.has(d.itemKey)) {
        const h = sha(d.itemKey);
        keys.set(d.itemKey, { i: keys.size, hk: h.subarray(0, 8).toString('hex'), sb: h[8] });
      }
    }
  }
  const K = [...keys.entries()];
  fs.writeFileSync(path.join(OUT, run + '.keys.txt'), K.map(([k, v]) => v.i + '\t' + v.hk).join('\n') + '\n');

  // pass 2: payload streams + annotations
  const recs = [], asm = new Map(), streams = new Map(); let sid = 0;
  const link = new Map(), lastHeardDig = new Map(), bcCount = new Map(), pins = new Map();
  const P = { B: { full: 0, nopub: 0, short: 0, pinOk: 0, pinBad: 0, bcNoPub: 0 }, S: { n: 0, members: 0, nHat: 0, exactBloom: 0, nonExact: 0, nonSample: 0 } };
  const nHat = (ones) => ones >= 1024 ? 400 : Math.log(1 - ones / 1024) / (3 * Math.log(1 - 1 / 1024));
  function bloomBits(hex) { return Buffer.from(hex, 'hex'); }
  function bloomPos(salt, key) { const r = sha('AzNet-BF:' + salt + ':' + key); return [(r[0] * 256 + r[1]) % 1024, (r[2] * 256 + r[3]) % 1024, (r[4] * 256 + r[5]) % 1024]; }
  const test = (bb, p) => (bb[p >> 3] >> (p & 7)) & 1;

  function annotate(fr, d) {
    const uni = fr.chan === 'WHISPER' || fr.chan === 'BNET';
    if (d.t === 'B') {
      // control lane (4-control-framing.md §2.5) rule, ported from corpus_ctl.js
      let mode;
      if (uni) {
        const lk = link.get(fr.from + '>' + fr.to) || {};
        const pubNeeded = !(lk.pubAt !== undefined && lk.heardAt !== undefined && lk.heardAt > lk.pubAt);
        if (pubNeeded) mode = 'f';
        else mode = (lastHeardDig.get(fr.from + '<' + fr.to) === d.digest) ? 's' : 'n';
        if (fr.status === 'ok') {
          if (mode === 'f') { lk.pubAt = fr.t; pins.set(fr.from + '>' + fr.to, d.pub); }
          link.set(fr.from + '>' + fr.to, lk);
          lastHeardDig.set(fr.to + '<' + fr.from, d.digest);
          const back = link.get(fr.to + '>' + fr.from) || {}; back.heardAt = fr.t; link.set(fr.to + '>' + fr.from, back);
        }
      } else {
        const k = fr.from + '|' + fr.chan, c = (bcCount.get(k) || 0); bcCount.set(k, c + 1);
        mode = (c % 4 === 0) ? 'f' : 'n';
        if (mode === 'n') P.B.bcNoPub++;
      }
      // holdsYourKey: the sender pinned the receiver's key from a delivered full beacon of the receiver
      const hold = uni && pins.has(fr.to + '>' + fr.from) ? 1 : 0;
      let pin = 1;
      if (mode !== 'f' && uni) { pin = pins.get(fr.from + '>' + fr.to) === d.pub ? 1 : 0; if (pin) P.B.pinOk++; else P.B.pinBad++; }
      P.B[mode === 'f' ? 'full' : mode === 'n' ? 'nopub' : 'short']++;
      return 'B' + mode + hold + pin;
    }
    if (d.t === 'S') {
      if (uni && fr.status === 'ok') {
        lastHeardDig.set(fr.to + '<' + fr.from, d.digest);
        const back = link.get(fr.to + '>' + fr.from) || {}; back.heardAt = fr.t; link.set(fr.to + '>' + fr.from, back);
      }
      const bb = bloomBits(d.bloomHex), mod = 1 << d.shardBits;
      const mem = [], non = [];
      const rebuilt = Buffer.alloc(128);
      for (const [k, v] of K) {
        if (mod > 1 && (v.sb % mod) !== d.shardIdx) continue;
        const ps = bloomPos(d.salt, k);
        if (test(bb, ps[0]) && test(bb, ps[1]) && test(bb, ps[2])) { mem.push(v.i); for (const p of ps) rebuilt[p >> 3] |= 1 << (p & 7); }
        else non.push(v.i);
      }
      // deterministic sample of up to 24 no-answers for the GCS false-positive count
      const step = Math.max(1, Math.floor(non.length / 24));
      const ns = []; for (let j = 0; j < non.length && ns.length < 24; j += step) ns.push(non[j]);
      const exact = rebuilt.equals(bb) ? 1 : 0;
      P.S.n++; P.S.members += mem.length; P.S.nHat += nHat(d.bloomOnes); P.S.nonSample += ns.length;
      if (exact) P.S.exactBloom++; else P.S.nonExact++;
      return 'S' + mem.join(',') + '|' + ns.join(',') + '|' + exact;
    }
    return '';
  }

  for await (const [f, fd] of zip(path.join(C, run + '.frames.jsonl'), path.join(C, run + '.fields.jsonl'))) {
    if (f.n !== fd.n) throw new Error('desync ' + f.n);
    const buf = Buffer.from(f.b64, 'base64'); const s = buf.toString('latin1');
    const key = f.from + '|' + f.chan + '|' + (f.chan === 'WHISPER' || f.chan === 'BNET' ? f.to : 'b');
    if (!streams.has(key)) streams.set(key, { id: sid++ });
    const S = streams.get(key);
    const push = (p, kind, aux) => recs.push({ sid: S.id, t: f.t, now: Math.floor(f.t) + 1700000000, chan: f.chan, from: f.fromName, n: f.n, kind, hex: Buffer.from(p, 'latin1').toString('hex'), aux });
    if (s.startsWith('M\t')) {
      let pos = 1, pi = 0;
      while (pos < s.length && s[pos] === '\t') {
        const colon = s.indexOf(':', pos + 1); const len = Number(s.slice(pos + 1, colon));
        push(s.substr(colon + 1, len), 'M', annotate(f, fd.parts[pi].dec)); pos = colon + 1 + len; pi++;
      }
    } else if (s.startsWith('C\t')) {
      const m = /^C\t([\w-]+)\t(\d+)\t(\d+)\t/.exec(s); const hdr = m[0].length;
      const ak = key + ':' + m[1];
      let a = asm.get(ak); if (!a) { a = { tot: +m[3], parts: [], got: 0, t: f.t, n: f.n }; asm.set(ak, a); }
      if (!a.parts[+m[2]]) { a.parts[+m[2]] = s.slice(hdr); a.got++; }
      if (a.got === a.tot) {
        asm.delete(ak);
        const aux = fd.assembled && fd.assembled.dec ? annotate(f, fd.assembled.dec) : '';
        recs.push({ sid: S.id, t: a.t, now: Math.floor(a.t) + 1700000000, chan: f.chan, from: f.fromName, n: a.n, kind: 'C', hex: Buffer.from(a.parts.slice(1).join(''), 'latin1').toString('hex'), aux });
      }
    } else push(s, 'S', annotate(f, fd.dec));
  }
  recs.sort((a, b) => a.sid - b.sid || a.t - b.t || a.n - b.n);
  const out = fs.createWriteStream(path.join(OUT, run + '.payloads.txt'));
  for (const r of recs) out.write([r.sid, r.t, r.now, r.chan, r.from, r.n, r.kind, r.hex, r.aux].join('\t') + '\n');
  out.end();
  P.keys = K.length; P.streams = streams.size; P.payloads = recs.length;
  P.S.meanMembers = P.S.members / P.S.n; P.S.meanNHat = P.S.nHat / P.S.n;
  fs.writeFileSync(path.join(OUT, run + '.prep.json'), JSON.stringify(P, null, 1));
  console.log(run, JSON.stringify(P));
})().catch(e => { console.error(e); process.exit(1); });
