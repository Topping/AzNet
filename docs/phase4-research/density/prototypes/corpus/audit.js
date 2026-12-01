'use strict';
// Entropy audit + frame-fill analysis over runs/<run>.{frames,fields}.jsonl.
//   node audit.js [run ...]   (default: guild bnet gate)  -> JSON on stdout
// Every payload occurrence (single frame, M part, or reassembled C payload) is one sample. Bytes are the sender's
// wire bytes (one per send, not per receiver). "Bits" columns:
//   std   = needed with only static knowledge (protocol tables, the receiver's clock, the channel sender)
//   state = needed when the receiver may also use what it has demonstrably received earlier in this corpus
const fs = require('fs'), path = require('path'), readline = require('readline');
const RUNS = process.argv.slice(2).length ? process.argv.slice(2) : ['guild', 'bnet', 'gate'];
const LOG2Q = Math.log2(parseInt('8ce366521408f094b2b0e6191411ee61', 16));   // subgroup order (Crypto.lua Q_HEX)
const NWORDS = 60;                                                             // sim filler vocabulary
const log2 = Math.log2;
const h2 = p => (p <= 0 || p >= 1) ? 0 : -(p * log2(p) + (1 - p) * log2(1 - p));
class Ctr { constructor() { this.m = new Map(); this.n = 0; } add(k, w = 1) { this.m.set(k, (this.m.get(k) || 0) + w); this.n += w; }
  H() { let h = 0; for (const c of this.m.values()) { const p = c / this.n; h -= p * log2(p); } return h; } get size() { return this.m.size; } p(k) { return (this.m.get(k) || 0) / this.n; } }
class Acc { constructor() { this.s = 0; this.n = 0; } add(v, w = 1) { this.s += v * w; this.n += w; } get mean() { return this.n ? this.s / this.n : 0; } }
const lgC = (n, k) => { let s = 0; for (let i = 0; i < k; i++) s += log2(n - i) - log2(i + 1); return s; };
const escCount = s => { let c = 0; for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 1) c++; return c; };

function splitM(text) {
  const parts = []; let pos = 1;
  while (pos < text.length && text[pos] === '\t') {
    const colon = text.indexOf(':', pos + 1); if (colon < 0) break;
    const len = Number(text.slice(pos + 1, colon)); if (!(len > 0)) break;
    parts.push({ hdr: colon + 1 - pos, text: text.slice(colon + 1, colon + 1 + len) }); pos = colon + 1 + len;
  }
  return parts;
}

// ---------------------------------------------------------------- global accumulators (pooled over runs)
const G = {
  ptype: new Ctr(), ftype: new Ctr(), frames: 0, bytes: 0,
  field: {},          // kind -> field -> {bytes: Acc, esc: Acc, delim: Acc}
  samples: {},        // kind -> count, bytes
  ctr: {},            // named Ctr for entropies
  acc: {},            // named Acc
  perRun: {},
  fill: { lenHist: {}, tagLen: {}, mParts: new Ctr(), mFree: new Acc(), single: {}, look: {}, cTail: new Acc(), cTailHist: {}, cFull: 0, cFrames: 0, chanFill: {} },
};
const F = (kind, field) => { const k = G.field[kind] = G.field[kind] || {}; return k[field] = k[field] || { bytes: new Acc(), esc: new Acc() }; };
const C = name => G.ctr[name] = G.ctr[name] || new Ctr();
const A = name => G.acc[name] = G.acc[name] || new Acc();
const addField = (kind, field, bytes, esc = 0) => { const f = F(kind, field); f.bytes.add(bytes); f.esc.add(esc); };

async function runOne(run) {
  const fr = readline.createInterface({ input: fs.createReadStream(path.join(__dirname, 'runs', run + '.frames.jsonl')), crlfDelay: Infinity });
  const fi = readline.createInterface({ input: fs.createReadStream(path.join(__dirname, 'runs', run + '.fields.jsonl')), crlfDelay: Infinity });
  const itF = fi[Symbol.asyncIterator]();
  const guildOf = new Map();
  const seenPub = new Map();     // receiverKey -> Set(pub)
  const seenItem = new Map();    // receiverKey -> Set(itemKey)
  const lastB = new Map();       // from|chan|to -> B dec
  const lastBDig = new Map();    // from|chan|to -> digest of last B
  const lastAnyDig = new Map();  // from -> last advertised digest (B or S)
  const reasm = new Map();
  const recent = new Map();      // from|chan|to -> list of {t, len, single, kind} for look-ahead (filled after)
  const frameLog = [];           // compact per-frame records for look-ahead
  const R = G.perRun[run] = { frames: 0, bytes: 0, byTag: {}, byChan: {}, uniDup: new Acc(), payloads: 0 };
  const set = (m, k) => { let s = m.get(k); if (!s) { s = new Set(); m.set(k, s); } return s; };
  const rkeys = (f) => {   // receiver keys whose prior knowledge we track
    if (f.chan === 'WHISPER' || f.chan === 'BNET') { const g = guildOf.get(f.to); return ['P' + f.to].concat(g >= 0 ? ['G' + g] : []); }
    if (f.chan === 'GUILD') return ['G' + f.guild];
    return [f.chan + f.from];   // PARTY/RAID: proxy = this sender's earlier group broadcasts
  };
  const knowsStrict = (m, f, v) => { const k = rkeys(f)[0]; if (f.chan !== 'WHISPER' && f.chan !== 'BNET') return knows(m, f, v); const s = m.get(k); return !!(s && s.has(v)); };
  const knows = (m, f, v) => { for (const k of rkeys(f)) { const s = m.get(k); if (s && s.has(v)) return true; } return false; };
  const learn = (m, f, v) => { for (const k of rkeys(f).slice(0, 1)) set(m, k, v).add(v); };

  function payload(text, dec, f, ctx) {
    // ctx: {via: 'single'|'M'|'C'}
    const ptag = text[0] === 'E' ? 'E' + text[2] : text[0];
    G.ptype.add(ptag); R.payloads++;
    const s = G.samples[ptag] = G.samples[ptag] || { n: 0, bytes: 0, via: {} };
    s.n++; s.bytes += text.length; s.via[ctx.via] = (s.via[ctx.via] || 0) + 1;
    const p = text.split('\t');
    if (ptag[0] === 'E') return env(ptag, p, dec, f, ctx, text);
    if (ptag === 'B') return beacon(p, dec, f);
    if (ptag === 'S') return summary(p, dec, f);
    if (ptag === 'W') { addField('W', 'tag', 2); addField('W', 'ids', p[1].length + (p.length > 2 ? 1 : 0)); addField('W', 'addressee', p[2] ? p[2].length : 0);
      A('W.nids').add(dec.ids.length); A('W.addrBits').add(p[2] ? log2(Math.max(2, f.aud || 2)) : 0); return; }
  }

  function env(ptag, p, d, f, ctx, text) {
    const K = ptag;
    const own = d.author === f.fromName;
    const cause = (ctx.why && ctx.why.cause) || '';
    addField(K, 'tag+kind', 4);
    addField(K, 'author', p[2].length + 1);
    addField(K, 'pub', p[3].length + 1, escCount(p[3]));
    addField(K, 'ts', p[4].length + 1);
    addField(K, 'pow', p[5].length + 1);
    addField(K, 'sig', p[6].length + 1, escCount(p[6]));
    C(K + '.authorSame').add(own ? 1 : 0);
    C('E.authorSame.' + f.chan).add(own ? 1 : 0);
    if (!own) C(K + '.authorIfDiff').add(d.author);
    C('E.authorIfDiff').add(d.author);
    C('E.pubPerAuthor:' + d.author).add(d.pub);
    // receiver key knowledge
    const pubKnown = own ? false : knowsStrict(seenPub, f, d.pub);
    C(K + '.pubKnown').add(pubKnown ? 1 : 0); C(K + '.pubKnownLoose').add(!own && knows(seenPub, f, d.pub) ? 1 : 0);
    C(K + '.pubKnownOrOwn').add((pubKnown || own) ? 1 : 0);
    if (f.chan === 'WHISPER' || f.chan === 'BNET') {
      const dup = knowsStrict(seenItem, f, d.itemKey) || (d.author === f.toName);
      C(K + '.uniDup').add(dup ? 1 : 0); R.uniDup.add(dup ? 1 : 0);
      C(K + '.uniDupLoose').add(dup || knows(seenItem, f, d.itemKey) ? 1 : 0); A(K + '.uniDupBytes').add(dup ? text.length : 0); A(K + '.uniBytes').add(text.length);
    }
    learn(seenPub, f, d.pub); learn(seenItem, f, d.itemKey);
    set(seenItem, 'P' + f.from).add(d.itemKey); set(seenPub, 'P' + f.from).add(d.pub);
    // ts
    const dts = f.now - d.ts;
    const tcls = own && /BroadcastEnvelope/.test(cause) ? 'first' : 'other';
    C(K + '.dts.' + tcls).add(dts); C(K + '.tcls').add(tcls); C('E.dts.' + tcls).add(dts); A('E.dts.' + tcls).add(dts);
    C(K + '.powN').add(d.powN);
    // body
    const b = d.body || {};
    if (K === 'EV') {
      addField(K, 'target', p[7].length + 1); addField(K, 'val', p[8].length);
      C('EV.target').add(b.target); C('EV.val').add(b.val);
    } else if (K === 'ED') {
      addField(K, 'target', p[7].length); C('ED.target').add(b.target);
    } else if (K === 'ER') {
      addField(K, 'app', p[7].length + 1); addField(K, 'root', p[8].length + 1); addField(K, 'parent', p[9].length + 1); addField(K, 'body', p.slice(10).join('\t').length);
      C('ER.app').add(b.app); C('ER.root').add(b.root); C('ER.parentEqRoot').add(b.parent === b.root ? 1 : 0);
      textInfo('ER.body', b.body, p.slice(10).join('\t'));
    } else if (K === 'EP') {
      addField(K, 'app', p[7].length + 1); addField(K, 'board', p[8].length + 1); addField(K, 'title', p[9].length + 1); addField(K, 'body', p[10].length + 1); addField(K, 'tags', p[11].length);
      C('EP.app').add(b.app); C('EP.board').add(b.board); C('EP.tags').add(b.tags);
      textInfo('EP.title', b.title, p[9]); textInfo('EP.body', b.body, p[10]);
    }
    A(K + '.tabs').add(p.length - 1);
    A(K + '.len').add(text.length);
  }

  function textInfo(name, plain, packed) {
    const words = plain ? plain.split(' ').filter(Boolean).length : 0;
    A(name + '.synthBits').add(words * log2(NWORDS));
    A(name + '.raw').add(plain.length); A(name + '.packed').add(packed.length);
    C(name + '.len').add(plain.length);
  }

  function beacon(p, d, f) {
    addField('B', 'tag+ver+scope', 2 + p[1].length + 1);
    addField('B', 'kid', p[2].length + 1, escCount(p[2]));
    addField('B', 'digest', p[3].length + 1, escCount(p[3]));
    addField('B', 'count', p[4].length + 1);
    addField('B', 'maxTs', p[5].length + 1);
    addField('B', 'pub', p[6].length + 1, escCount(p[6]));
    addField('B', 'buckets', p[7].length, escCount(p[7]));
    C('B.scope').add(p[1]); C('B.kidMatch').add(d.kidMatchesPub ? 1 : 0);
    const sumCnt = d.bCnts.reduce((a, b) => a + b, 0);
    C('B.countEqSumCnt').add(sumCnt === d.count ? 1 : 0);
    C('B.empty').add(d.count === 0 ? 1 : 0);
    const key = f.from + '|' + f.chan + '|' + f.to;
    const prev = lastB.get(key);
    C('B.hasPrev').add(prev ? 1 : 0);
    if (prev) {
      C('B.digUnch').add(prev.digest === d.digest ? 1 : 0);
      C('B.maxTsUnch').add(prev.maxTs === d.maxTs ? 1 : 0);
      C('B.countUnch').add(prev.count === d.count ? 1 : 0);
      let k = 0; for (let i = 0; i < 8; i++) if (prev.bSums[i] !== d.bSums[i] || prev.bCnts[i] !== d.bCnts[i]) k++;
      C('B.bucketsChanged').add(k);
    }
    lastB.set(key, d); lastBDig.set(key, d.digest); lastAnyDig.set(f.from, d.digest); set(seenPub, 'P' + f.from).add(d.pub);
    const pubKnown = knowsStrict(seenPub, f, d.pub);
    C('B.pubKnown').add(pubKnown ? 1 : 0); C('B.pubKnownLoose').add(knows(seenPub, f, d.pub) ? 1 : 0);
    if (f.to >= 0) C('B.digEqRecv').add(lastAnyDig.get(f.to) === d.digest ? 1 : 0);
    learn(seenPub, f, d.pub);
    C('B.dMaxTs').add(d.count ? f.now - d.maxTs : 'empty');
    A('B.tabs').add(p.length - 1);
  }

  function summary(p, d, f) {
    addField('S', 'tag+Q/A', 4);
    addField('S', 'digest', p[2].length + 1, escCount(p[2]));
    addField('S', 'idx.bits', p[3].length + 1);
    const colon = p[4].indexOf(':');
    addField('S', 'salt', colon + 1);
    addField('S', 'bloom', p[4].length - colon - 1 + 1, escCount(p[4].slice(colon + 1)));
    addField('S', 'addressee', (p[5] || '').length + 1);
    addField('S', 'shardDig', (p[6] || '').length, escCount(p[6] || ''));
    C('S.kind').add(d.kind); C('S.idxbits').add(p[3]); C('S.bits').add(d.shardBits);
    const key = f.from + '|' + f.chan + '|' + f.to;
    C('S.digEqLastBSameLink').add(lastBDig.get(key) === d.digest ? 1 : 0);
    C('S.digEqLastAny').add(lastAnyDig.get(f.from) === d.digest ? 1 : 0);
    if (f.to >= 0) C('S.digEqRecv').add(lastAnyDig.get(f.to) === d.digest ? 1 : 0);
    lastAnyDig.set(f.from, d.digest);
    C('S.saltTimeOk').add(Math.floor(d.saltN / 64) === (f.now % 4096) ? 1 : 0);
    C('S.saltSeq').add(d.saltN % 64);
    const X = d.bloomOnes, m = 1024, k = 3;
    const nHat = X >= m ? 9999 : -(m / k) * Math.log(1 - X / m);
    const fp = Math.pow(X / m, k);
    A('S.bloomOnes').add(X); A('S.nHat').add(nHat); A('S.fp').add(fp);
    A('S.bloomArrayBits').add(lgC(m, X));               // entropy of a 1024-bit array with X ones (compressed Bloom)
    A('S.amqMinBits').add(nHat > 0 && fp > 0 ? nHat * log2(1 / fp) : 0);   // n log2(1/eps) lower bound at the same FP
    A('S.gcsBits').add(nHat > 0 && fp > 0 ? nHat * (log2(1 / fp) + 1.5) : 0);
    C('S.nHatBin').add(Math.round(nHat / 10) * 10);
    A('S.addrBits').add(p[5] ? log2(Math.max(2, f.aud || 2)) : 0);
    C('S.addrPresent.' + f.chan).add(p[5] ? 1 : 0);
    A('S.tabs').add(p.length - 1);
  }

  let nFrames = 0;
  for await (const line of fr) {
    if (!line) continue;
    const f = JSON.parse(line);
    const fdL = (await itF.next()).value; const fd = JSON.parse(fdL);
    if (fd.n !== f.n) throw new Error('misaligned ' + run + ' ' + f.n);
    nFrames++;
    if (!guildOf.has(f.from)) guildOf.set(f.from, f.guild);
    const text = Buffer.from(f.b64, 'base64').toString('latin1');
    f.now = Math.floor(f.t) + 1700000000;
    R.frames++; R.bytes += f.len;
    R.byTag[f.tag] = R.byTag[f.tag] || [0, 0]; R.byTag[f.tag][0]++; R.byTag[f.tag][1] += f.len;
    const cc = (f.chan === 'BNET' ? 'BNET' : f.chan === 'WHISPER' ? 'WHISPER' : 'bcast');
    R.byChan[cc] = R.byChan[cc] || [0, 0]; R.byChan[cc][0]++; R.byChan[cc][1] += f.len;
    G.frames++; G.bytes += f.len; G.ftype.add(f.tag);
    // ---- fill
    const bin = Math.min(250, Math.floor(f.len / 25) * 25);
    G.fill.lenHist[bin] = (G.fill.lenHist[bin] || 0) + 1;
    const tl = G.fill.tagLen[f.tag] = G.fill.tagLen[f.tag] || new Acc(); tl.add(f.len);
    const ch = G.fill.chanFill[cc] = G.fill.chanFill[cc] || { n: 0, bytes: 0 }; ch.n++; ch.bytes += f.len;
    let singleKind = null; C('fill.full225').add(f.len >= 225 ? 1 : 0);
    if (f.tag === 'M') {
      const parts = splitM(text);
      G.fill.mParts.add(parts.length); G.fill.mFree.add(250 - f.len); C('M.free').add(Math.floor((250 - f.len) / 10) * 10);
      addField('M', 'tag', 1);
      parts.forEach((pt, k) => {
        addField('M', 'partHdr', pt.hdr); C('M.partLen').add(pt.text.length);
        payload(pt.text, fd.parts[k].dec, f, { via: 'M', why: f.why[k] });
      });
      // back-reference opportunities inside one M
      const seenA = new Set(), seenP = new Set();
      fd.parts.forEach((pt, k) => { const d = pt.dec; if (d && d.t === 'E') { C('M.repeatPub').add(seenP.has(d.pub) ? 1 : 0); C('M.repeatAuthor').add(seenA.has(d.author) ? 1 : 0); seenP.add(d.pub); seenA.add(d.author);
        C('M.authorEqSender').add(d.author === f.fromName ? 1 : 0); } });
      C('M.combo').add(parts.map(p => p.text[0] === 'E' ? 'E' + p.text[2] : p.text[0]).join('+'));
    } else if (f.tag === 'C') {
      const m = /^C\t([\w-]+)\t(\d+)\t(\d+)\t/.exec(text);
      const slice = text.slice(m[0].length);
      addField('C', 'header', m[0].length); C('C.tot').add(+m[3]); C('C.hdrLen').add(m[0].length);
      G.fill.cFrames++;
      const i = +m[2], tot = +m[3];
      if (i === tot) { G.fill.cTail.add(slice.length); const b = Math.floor(slice.length / 25) * 25; G.fill.cTailHist[b] = (G.fill.cTailHist[b] || 0) + 1; singleKind = 'Ctail'; }
      else if (f.len === 225) G.fill.cFull++;
      const key = f.from + ':' + m[1] + ':' + f.chan + ':' + f.to;
      let r = reasm.get(key); if (!r) { r = { tot, parts: [], got: 0 }; reasm.set(key, r); }
      if (!r.parts[i]) { r.parts[i] = slice; r.got++; }
      if (r.got === r.tot) { reasm.delete(key); const a = r.parts.slice(1).join(''); if (fd.assembled && fd.assembled.dec) payload(a, fd.assembled.dec, f, { via: 'C', why: f.why[0] }); }
    } else {
      singleKind = f.tag;
      payload(text, fd.dec, f, { via: 'single', why: f.why[0] });
    }
    frameLog.push({ t: f.t, key: f.from + '|' + f.chan + '|' + f.to, len: f.len, kind: f.tag === 'M' ? 'M' : singleKind, ctail: singleKind === 'Ctail', chunked: f.tag === 'C' && !singleKind, chan: cc });
  }
  // ---- look-ahead packing opportunity: for frames with free room, does a later frame to the same destination
  // (same sender, channel, target) that is a single payload <= free - 5 follow within dt?
  const byKey = new Map();
  for (let k = 0; k < frameLog.length; k++) { const r = frameLog[k]; let l = byKey.get(r.key); if (!l) byKey.set(r.key, l = []); l.push(k); }
  const DTS = [0.5, 2, 5, 15];
  for (const l of byKey.values()) {
    for (let j = 0; j < l.length; j++) {
      const r = frameLog[l[j]];
      if (r.chunked) continue;
      const cls = r.kind === 'M' ? 'M' : r.ctail ? 'Ctail' : 'single';
      const o = G.fill.look[cls] = G.fill.look[cls] || { n: 0, free: new Acc(), hit: Object.fromEntries(DTS.map(x => [x, 0])) };
      o.n++; o.free.add(250 - r.len);
      for (const dt of DTS) {
        for (let q = j + 1; q < l.length; q++) {
          const s = frameLog[l[q]];
          if (s.t - r.t > dt) break;
          if (!s.chunked && !s.ctail && s.kind !== 'M' && r.len + s.len + 5 <= 250) { o.hit[dt]++; break; }
        }
      }
    }
  }
  R.openReassemblies = reasm.size;
}

(async () => {
  for (const r of RUNS) await runOne(r);
  // ---------------------------------------------------------------- derive per-field bits
  const H = n => G.ctr[n] ? G.ctr[n].H() : 0, P1 = n => G.ctr[n] ? G.ctr[n].p(1) : 0;
  const ptypeBits = t => -log2(G.ptype.p(t));
  const ftypeBits = t => -log2(G.ftype.p(t));
  const out = { runs: G.perRun, frames: G.frames, bytes: G.bytes, ptype: Object.fromEntries(G.ptype.m), ptypeH: G.ptype.H(), ftypeH: G.ftype.H(), samples: G.samples, kinds: {} };
  const tsBits = K => { const c = G.ctr[K + '.tcls']; if (!c) return 0; return c.H() + c.p('first') * H(K + '.dts.first') + c.p('other') * H(K + '.dts.other'); };
  const authorStd = K => { const p = P1(K + '.authorSame'); return h2(p) + (1 - p) * H(K + '.authorIfDiff'); };
  const pubStd = K => (1 - P1(K + '.authorSame')) * LOG2Q;   // own items: pub of the sender is still unknown standalone -> charge below
  const kinds = {};
  for (const K of ['EP', 'ER', 'EV', 'ED']) {
    if (!G.field[K]) continue;
    const pk = P1(K + '.pubKnownOrOwn');
    const rows = {
      'tag+kind': { std: ptypeBits(K), state: ptypeBits(K), note: 'payload-type code; merge with frame tag' },
      author: { std: authorStd(K), state: authorStd(K), note: 'flag author=channel sender (P=' + P1(K + '.authorSame').toFixed(3) + ') + H(author|not sender) (' + (G.ctr[K + '.authorIfDiff'] ? G.ctr[K + '.authorIfDiff'].size : 0) + ' distinct)' },
      pub: { std: LOG2Q, state: (1 - P1(K + '.pubKnown')) * LOG2Q + h2(P1(K + '.pubKnown')), note: 'H(pub|author)=0 measured; std = log2 q; state: receiver already saw this pub P=' + P1(K + '.pubKnown').toFixed(3) + ' strict / ' + P1(K + '.pubKnownLoose').toFixed(3) + ' incl. guild broadcasts' },
      ts: { std: tsBits(K), state: tsBits(K), note: 'H(now - ts) per class (first hop / relay+serve); 900 s run' },
      pow: { std: 0, state: 0, note: K === 'EP' || K === 'ER' ? 'derivable: mint is deterministic first hit from n=0 (≈64 SHA-256 at the verifier); if sent: geometric(1/64) entropy 7.43 bits, plug-in over transmissions ' + H(K + '.powN').toFixed(2) : 'constant "A"' },
      sig: { std: 2 * LOG2Q, state: 2 * LOG2Q, note: '(e, s) mod q; incompressible' },
    };
    if (K === 'EV') {
      rows.target = { std: 72, state: H('EV.target'), note: 'std = 72-bit id; state = H(target) over corpus votes (' + G.ctr['EV.target'].size + ' distinct)' };
      rows.val = { std: H('EV.val'), state: H('EV.val'), note: 'P(+1)=' + G.ctr['EV.val'].p(1).toFixed(3) };
    }
    if (K === 'ED') rows.target = { std: 72, state: 72, note: '' };
    if (K === 'ER') {
      const pe = P1('ER.parentEqRoot');
      rows.app = { std: H('ER.app'), state: H('ER.app'), note: 'one app in the sim' };
      rows.root = { std: 72, state: H('ER.root'), note: 'state = H(root) over corpus (' + G.ctr['ER.root'].size + ' distinct)' };
      rows.parent = { std: h2(pe) + (1 - pe) * 72, state: h2(pe) + (1 - pe) * 72, note: 'P(parent=root)=' + pe.toFixed(3) };
      rows.body = { std: A('ER.body.synthBits').mean + H('ER.body.len'), state: A('ER.body.synthBits').mean + H('ER.body.len'), note: 'synthetic: words*log2(60) + H(len); raw ' + A('ER.body.raw').mean.toFixed(1) + ' chars, packed ' + A('ER.body.packed').mean.toFixed(1), realistic: A('ER.body.raw').mean * 8 * 0.55 };
    }
    if (K === 'EP') {
      rows.app = { std: H('EP.app'), state: H('EP.app'), note: 'one app in the sim' };
      rows.board = { std: H('EP.board'), state: H('EP.board'), note: 'one board in the sim' };
      rows.title = { std: A('EP.title.synthBits').mean + H('EP.title.len'), state: A('EP.title.synthBits').mean + H('EP.title.len'), note: 'raw ' + A('EP.title.raw').mean.toFixed(1) + ', packed ' + A('EP.title.packed').mean.toFixed(1), realistic: A('EP.title.raw').mean * 8 * 0.55 };
      rows.body = { std: A('EP.body.synthBits').mean + H('EP.body.len'), state: A('EP.body.synthBits').mean + H('EP.body.len'), note: 'raw ' + A('EP.body.raw').mean.toFixed(1) + ', packed ' + A('EP.body.packed').mean.toFixed(1), realistic: A('EP.body.raw').mean * 8 * 0.55 };
      rows.tags = { std: H('EP.tags'), state: H('EP.tags'), note: 'always empty in the sim' };
    }
    kinds[K] = rows;
  }
  // B
  {
    const pu = P1('B.digUnch'), hp = P1('B.hasPrev');
    const chg = G.ctr['B.bucketsChanged'];
    let bucketState = 0; if (chg) for (const [k, c] of chg.m) bucketState += (c / chg.n) * (k === 0 ? 0 : lgC(8, k) + k * 24);
    bucketState = hp * (chg ? chg.H() + bucketState : 0) + (1 - hp) * (8 * (log2(65521) + 8) - 16);
    const digState = hp * (h2(pu) + (1 - pu) * 64) + (1 - hp) * 64;
    const mt = P1('B.maxTsUnch');
    kinds.B = {
      'tag+ver+scope': { std: ptypeBits('B'), state: ptypeBits('B'), note: 'scope/ver constant per realm (distinct values ' + G.ctr['B.scope'].size + ')' },
      kid: { std: 0, state: 0, note: 'KeyId(pub) in ' + (100 * P1('B.kidMatch')).toFixed(1) + '% of beacons' },
      digest: { std: 64, state: digState, note: 'unchanged since the previous B on the same link P=' + pu.toFixed(3) + ' (prev exists ' + hp.toFixed(3) + '); = receiver own last advertised digest (unicast) P=' + P1('B.digEqRecv').toFixed(3), sw: h2(P1('B.digEqRecv')) + (1 - P1('B.digEqRecv')) * 64 },
      count: { std: (1 - P1('B.countEqSumCnt')) * 11, state: 0, note: 'count = sum(bucket cnt8) in ' + (100 * P1('B.countEqSumCnt')).toFixed(1) + '%' },
      maxTs: { std: H('B.dMaxTs'), state: hp * (h2(mt) + (1 - mt) * H('B.dMaxTs')) + (1 - hp) * H('B.dMaxTs'), note: 'H(now - maxTs); unchanged P=' + mt.toFixed(3) },
      pub: { std: LOG2Q, state: (1 - P1('B.pubKnown')) * LOG2Q + h2(P1('B.pubKnown')), note: 'receiver already holds this sender pub P=' + P1('B.pubKnown').toFixed(3) + ' strict / ' + P1('B.pubKnownLoose').toFixed(3) + ' loose' },
      buckets: { std: 8 * (log2(65521) + 8) - 16, state: bucketState, note: 'one bucket sum derivable from digest; state: delta vs previous B on the link' },
    };
  }
  // S
  {
    const pe = P1('S.digEqLastAny');
    kinds.S = {
      'tag+Q/A': { std: ptypeBits('S') + H('S.kind'), state: ptypeBits('S') + H('S.kind'), note: '' },
      digest: { std: 64, state: h2(pe) + (1 - pe) * 64, note: 'equals the sender\'s previous advertised digest P=' + pe.toFixed(3) + ' (same link B: ' + P1('S.digEqLastBSameLink').toFixed(3) + '); = receiver own digest P=' + P1('S.digEqRecv').toFixed(3) },
      'idx.bits': { std: H('S.idxbits'), state: H('S.idxbits'), note: '' },
      salt: { std: H('S.saltSeq'), state: H('S.saltSeq'), note: 'time part = now%4096 in ' + (100 * P1('S.saltTimeOk')).toFixed(1) + '%: derivable; seq part H' },
      bloom: { std: A('S.amqMinBits').mean, state: A('S.amqMinBits').mean, note: 'ones ' + A('S.bloomOnes').mean.toFixed(0) + '/1024, n^=' + A('S.nHat').mean.toFixed(0) + ', fp=' + A('S.fp').mean.toFixed(4) + '; array entropy log2 C(1024,X)=' + A('S.bloomArrayBits').mean.toFixed(0) + ' bits; GCS ~' + A('S.gcsBits').mean.toFixed(0), arrayBits: A('S.bloomArrayBits').mean },
      addressee: { std: A('S.addrBits').mean, state: A('S.addrBits').mean, note: 'log2(online guild adopters) on GUILD; empty on unicast' },
      shardDig: { std: (G.ctr['S.bits'].p(0)) * 8 + (1 - G.ctr['S.bits'].p(0)) * 24, state: 0, note: 'bits=0 in ' + (100 * G.ctr['S.bits'].p(0)).toFixed(1) + '%: sum derivable from digest, cnt from beacon count' },
    };
  }
  kinds.W = { tag: { std: ptypeBits('W'), state: ptypeBits('W') }, ids: { std: 72 * A('W.nids').mean, state: 72 * A('W.nids').mean, note: 'mean ' + A('W.nids').mean.toFixed(2) + ' ids' }, addressee: { std: A('W.addrBits').mean, state: A('W.addrBits').mean } };
  kinds.C = { header: { std: ftypeBits('C') + 2 + G.ctr['C.tot'].H() / 2 + 1, state: ftypeBits('C') + 2 + 1, note: 'tag + msgId (≤3 open per sender: 2 bits) + i (~1 bit) + tot once per item' } };
  kinds.M = { tag: { std: ftypeBits('M'), state: ftypeBits('M') }, partHdr: { std: G.ctr['M.partLen'].H() * (G.field.M.partHdr.bytes.n / G.field.M.tag.bytes.n), state: G.ctr['M.partLen'].H() * (G.field.M.partHdr.bytes.n / G.field.M.tag.bytes.n), note: 'H(part len) per part, x parts per M' } };
  // per-field table with bytes
  for (const [K, rows] of Object.entries(kinds)) {
    const fk = G.field[K] || {}; const t = {};
    let sb = 0, ss = 0, sst = 0, sreal = 0;
    for (const [name, r] of Object.entries(rows)) {
      const f = fk[name]; const bytes = f ? f.bytes.mean * (K === 'M' && name === 'partHdr' ? G.field.M.partHdr.bytes.n / G.field.M.tag.bytes.n : 1) : 0;
      t[name] = { bytes: +bytes.toFixed(2), esc: f ? +f.esc.mean.toFixed(3) : 0, bitsStd: +r.std.toFixed(2), bitsState: +r.state.toFixed(2), realistic: r.realistic != null ? +r.realistic.toFixed(1) : undefined, note: r.note };
      sb += bytes; ss += r.std; sst += r.state; sreal += (r.realistic != null ? r.realistic : r.std);
    }
    out.kinds[K] = { n: (G.field[K] && Object.values(G.field[K])[0].bytes.n) || 0, fields: t, totalBytes: +sb.toFixed(2), totalBitsStd: +ss.toFixed(1), totalBitsState: +sst.toFixed(1), totalBitsRealText: +sreal.toFixed(1),
      tabs: G.acc[K + '.tabs'] ? +G.acc[K + '.tabs'].mean.toFixed(2) : undefined };
  }
  out.extra = {
    authorSameByChan: Object.fromEntries(Object.keys(G.ctr).filter(k => k.startsWith('E.authorSame.')).map(k => [k.slice(13), +G.ctr[k].p(1).toFixed(3)])),
    pubsPerAuthorMax: Math.max(...Object.keys(G.ctr).filter(k => k.startsWith('E.pubPerAuthor:')).map(k => G.ctr[k].size)),
    uniDup: Object.fromEntries(['EP', 'ER', 'EV'].map(K => [K, G.ctr[K + '.uniDup'] ? [+G.ctr[K + '.uniDup'].p(1).toFixed(3), +G.ctr[K + '.uniDupLoose'].p(1).toFixed(3), +(A(K + '.uniDupBytes').s / A(K + '.uniBytes').s).toFixed(3), A(K + '.uniBytes').s] : null])),
    mFreeHist: Object.fromEntries([...G.ctr['M.free'].m].sort((a, b) => a[0] - b[0])), full225: P1('fill.full225'),
    bDigEqRecv: P1('B.digEqRecv'), sDigEqRecv: P1('S.digEqRecv'),
    dtsMean: { first: A('E.dts.first').mean, other: A('E.dts.other').mean }, dtsH: { first: H('E.dts.first'), other: H('E.dts.other') },
    bucketsChanged: G.ctr['B.bucketsChanged'] ? Object.fromEntries(G.ctr['B.bucketsChanged'].m) : null,
    bEmpty: P1('B.empty'),
    sBits: Object.fromEntries(G.ctr['S.bits'].m), sKind: Object.fromEntries(G.ctr['S.kind'].m),
    sAddrByChan: Object.fromEntries(Object.keys(G.ctr).filter(k => k.startsWith('S.addrPresent.')).map(k => [k.slice(14), +G.ctr[k].p(1).toFixed(3)])),
    sNhatHist: Object.fromEntries([...G.ctr['S.nHatBin'].m].sort((a, b) => a[0] - b[0])),
    mRepeatPub: P1('M.repeatPub'), mRepeatAuthor: P1('M.repeatAuthor'), mAuthorEqSender: P1('M.authorEqSender'),
    mCombos: Object.fromEntries([...G.ctr['M.combo'].m].sort((a, b) => b[1] - a[1]).slice(0, 12)),
    cTot: Object.fromEntries(G.ctr['C.tot'].m),
    powNH: { EP: H('EP.powN'), ER: H('ER.powN') },
  };
  out.fill = {
    lenHist: G.fill.lenHist, tagMeanLen: Object.fromEntries(Object.entries(G.fill.tagLen).map(([k, v]) => [k, +v.mean.toFixed(1)])),
    mParts: Object.fromEntries(G.fill.mParts.m), mFreeMean: G.fill.mFree.mean,
    cTailMean: G.fill.cTail.mean, cTailN: G.fill.cTail.n, cTailHist: G.fill.cTailHist, cFullFrames: G.fill.cFull, cFrames: G.fill.cFrames,
    chanFill: Object.fromEntries(Object.entries(G.fill.chanFill).map(([k, v]) => [k, { n: v.n, meanLen: +(v.bytes / v.n).toFixed(1), fill250: +(v.bytes / v.n / 250).toFixed(3), fillCharged: +((v.bytes + 40 * v.n) / v.n / 290).toFixed(3) }])),
    look: Object.fromEntries(Object.entries(G.fill.look).map(([k, v]) => [k, { n: v.n, freeMean: +v.free.mean.toFixed(1), packableWithin: Object.fromEntries(Object.entries(v.hit).map(([d, h]) => [d, +(h / v.n).toFixed(3)])) }])),
  };
  for (const r of Object.values(out.runs)) r.uniDup = +r.uniDup.mean.toFixed(3);
  console.log(JSON.stringify(out, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
