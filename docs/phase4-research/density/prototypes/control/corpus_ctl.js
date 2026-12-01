'use strict';
// Static re-encoding of the real-Lua frame corpus (density/corpus) with the proposed control-plane and framing
// layouts. Envelope (E) bytes are left as they are (another lane). Usage: node corpus_ctl.js [gate|guild|bnet ...]
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const RUNS = path.resolve(process.env.AZNET_CORPUS_RUNS || path.join(__dirname, '..', 'corpus', 'runs'));

const escN = (buf) => { let n = 0; for (const b of buf) { const x = (b + 128) & 255; if (x === 0 || x === 1 || x === 9) n++; } return n; };
const b64u = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const w16 = (v) => [v >> 8, v & 255];

// ---- beacon v2 (mirror of proto.lua P.BeaconEncode), returns escaped length
function beaconV2Len(d, withPub, withSketch) {
  const dg = d.digest.match(/.{4}/g).map(h => parseInt(h, 16));
  const out = [0x62, 1 * 32 + (withPub ? 16 : 0) + (withSketch ? 8 : 0) + 1, 1 * 32 + 1, ...w16(dg[0]), ...w16(dg[1]), ...w16(dg[2]), ...w16(dg[3])];
  if (withSketch) {
    out.push(...w16(Math.min(65535, d.count)));
    for (let b = 0; b < 7; b++) out.push(...w16(d.bSums[b]));
    for (let b = 0; b < 8; b += 2) out.push((d.bCnts[b] % 16) * 16 + d.bCnts[b + 1] % 16);
  }
  const raw = Buffer.concat([Buffer.from(out.slice(1)), withPub ? b64u(d.pub) : Buffer.alloc(0)]);   // tag byte is ASCII
  return 1 + raw.length + escN(raw);
}
// ---- S v2 with a GCS body: 17 B header (+3 addressee hash on GUILD), n from the Bloom's popcount
const nHat = (ones) => ones >= 1024 ? 400 : Math.log(1 - ones / 1024) / (3 * Math.log(1 - 1 / 1024));
const bloomFp = (n) => Math.pow(1 - Math.exp(-3 * n / 1024), 3);
const gcsBits = (n, P) => n * (P + 1.582);                // measured 7.53-7.64 bits/elt at P = 6 (bench_s.lua)
function sV2Len(d, chan, P) {
  const n = Math.round(nHat(d.bloomOnes));
  const body = Math.ceil(gcsBits(n, P) / 8);
  return 17 + (chan === 'GUILD' ? 3 : 0) + Math.ceil(body * 1.0117);
}
const pEq = (n) => Math.max(1, Math.ceil(-Math.log2(Math.max(1e-6, bloomFp(n)))));
// ---- W v2: 'w' + count byte + 4 B salted prefix per id (+3 B addressee hash on GUILD)
const wV2Len = (d, chan) => 2 + 4 * d.ids.length + (chan === 'GUILD' ? 3 : 0);

async function* zip(a, b) {
  const ia = readline.createInterface({ input: fs.createReadStream(a), crlfDelay: Infinity })[Symbol.asyncIterator]();
  const ib = readline.createInterface({ input: fs.createReadStream(b), crlfDelay: Infinity })[Symbol.asyncIterator]();
  while (true) {
    const [x, y] = await Promise.all([ia.next(), ib.next()]);
    if (x.done || y.done) return;
    yield [JSON.parse(x.value), JSON.parse(y.value)];
  }
}

async function runOne(run) {
  const A = {
    run, frames: 0, bytes: 0,
    B: { n: 0, today: 0, v1: 0, full: 0, cond: 0, condShort: 0, condNoPub: 0, condFull: 0, uni: 0, pubNeededUni: 0, shortOk: 0, escToday: 0 },
    S: { n: 0, today: 0, gcs6: 0, gcsEq: 0, gcs5t: 0, nSum: 0, nHist: {}, todayEsc: 0 },
    W: { n: 0, today: 0, v2: 0, ids: 0 },
    M: { n: 0, parts: 0, hdrToday: 0, hdrV2: 0 },
    C: { items: 0, frames: 0, hdrBytes: 0, frames240: 0, frames246: 0, single240: 0, single246: 0 },
    E: { bytes: 0 },
    tailMerge: { tails: 0, mergeable: 0 },
    repack: { groups: 0, msgsToday: 0, msgsFfdV1: 0, msgsFfdV2: 0 },
  };
  const link = new Map();          // "s>r" -> { pubAt, heardAt } (unicast pub rule: pin acknowledged by r's next frame)
  const lastHeardDig = new Map();  // "s<r" -> digest s last heard from r (B or S)
  const bcCount = new Map();       // "s|chan" -> broadcast beacons so far (pub every 4th)
  const chunkGroups = new Map();   // "from|chan|to|msgId" -> {len, frames, t}
  let tick = null;                 // frames of the current (from, chan, to, t) group, for tail merge / repack
  const flushTick = () => {
    if (!tick) return;
    const g = tick; tick = null;
    // parts in this tick for this destination, v1 and v2 sizes (chunk non-tail frames stay their own messages)
    const items = [];
    for (const f of g.frames) {
      if (f.kind === 'chunk' && !f.tail) continue;
      for (const p of f.parts) items.push(p);
    }
    const ffd = (sizes, per, hdr) => {
      const bins = [];
      for (const s of sizes.slice().sort((a, b) => b - a)) {
        let placed = false;
        for (let i = 0; i < bins.length; i++) if (bins[i] + s + per <= 250) { bins[i] += s + per; placed = true; break; }
        if (!placed) bins.push(hdr + s + per);
      }
      return bins.length;
    };
    const todayMsgs = g.frames.filter(f => !(f.kind === 'chunk' && !f.tail)).length;
    A.repack.groups++; A.repack.msgsToday += todayMsgs;
    A.repack.msgsFfdV1 += ffd(items.map(p => p.v1), 5, 1);
    A.repack.msgsFfdV2 += ffd(items.map(p => p.v2), 1, 1);
    // tail merge: a chunk tail plus single-frame entries queued in the same tick for the same destination
    for (const f of g.frames) if (f.kind === 'chunk' && f.tail) {
      A.tailMerge.tails++;
      const others = g.frames.filter(x => x !== f && x.kind !== 'chunk');
      if (others.some(x => 1 + (f.v2tail + 1) + x.parts.reduce((a, p) => a + p.v2 + 1, 0) <= 250)) A.tailMerge.mergeable++;
    }
  };
  const framesFile = path.join(RUNS, run + '.frames.jsonl');
  const fieldsFile = path.join(RUNS, run + '.fields.jsonl');
  if (!fs.existsSync(framesFile) || !fs.existsSync(fieldsFile)) {
    throw new Error(`Missing unarchived corpus input(s) for "${run}": expected ${framesFile} and ${fieldsFile} (set AZNET_CORPUS_RUNS if stored externally; corpus_ctl.json remains archived).`);
  }
  for await (const [fr, fd] of zip(framesFile, fieldsFile)) {
    if (fr.n !== fd.n) throw new Error('desync at ' + fr.n);
    A.frames++; A.bytes += fr.len;
    const uni = fr.chan === 'WHISPER' || fr.chan === 'BNET';
    const key = fr.from + '|' + fr.chan + '|' + fr.to + '|' + fr.t;
    if (!tick || tick.key !== key) { flushTick(); tick = { key, frames: [] }; }
    const partSizes = (tag, len, dec, hdr) => {
      // returns {v1, v2} for one payload part
      if (tag === 'B') {
        const d = dec;
        A.B.n++; A.B.today += len; A.B.v1 += len - (A_maxTsLen(d) - 1);
        const full = beaconV2Len(d, true, true), nopub = beaconV2Len(d, false, true), short = beaconV2Len(d, false, false);
        A.B.full += full;
        let pick = full;
        if (uni) {
          A.B.uni++;
          const lk = link.get(fr.from + '>' + fr.to) || {};
          const pubNeeded = !(lk.pubAt !== undefined && lk.heardAt !== undefined && lk.heardAt > lk.pubAt);
          if (pubNeeded) { A.B.pubNeededUni++; pick = full; A.B.condFull++; }
          else {
            const ld = lastHeardDig.get(fr.from + '<' + fr.to);
            if (ld === d.digest) { pick = short; A.B.shortOk++; A.B.condShort++; } else { pick = nopub; A.B.condNoPub++; }
          }
          if (fr.status === 'ok') {
            if (pick === full) lk.pubAt = fr.t;
            link.set(fr.from + '>' + fr.to, lk);
            // r learns s's digest; s's next frame from r acknowledges the pin (r -> s heard)
            lastHeardDig.set(fr.to + '<' + fr.from, d.digest);
            const back = link.get(fr.to + '>' + fr.from) || {}; back.heardAt = fr.t; link.set(fr.to + '>' + fr.from, back);
          }
        } else {
          const k = fr.from + '|' + fr.chan, c = (bcCount.get(k) || 0); bcCount.set(k, c + 1);
          pick = (c % 4 === 0) ? full : nopub;
          if (pick === full) A.B.condFull++; else A.B.condNoPub++;
        }
        A.B.cond += pick;
        return { v1: len - (A_maxTsLen(dec) - 1), v2: pick };
      }
      if (tag === 'S') {
        const d = dec;
        const n = Math.round(nHat(d.bloomOnes));
        A.S.n++; A.S.today += len; A.S.nSum += n; const nb = Math.min(200, Math.floor(n / 20) * 20); A.S.nHist[nb] = (A.S.nHist[nb] || 0) + 1;
        const g6 = sV2Len(d, fr.chan, 6), ge = sV2Len(d, fr.chan, pEq(n));
        A.S.gcs6 += g6; A.S.gcsEq += ge;
        A.S.gcs5t += 17 + (fr.chan === 'GUILD' ? 3 : 0) + Math.ceil(Math.ceil(n * 7.07 / 8) * 1.0117);
        if (uni && fr.status === 'ok') {
          lastHeardDig.set(fr.to + '<' + fr.from, d.digest);
          const back = link.get(fr.to + '>' + fr.from) || {}; back.heardAt = fr.t; link.set(fr.to + '>' + fr.from, back);
        }
        return { v1: len, v2: g6 };
      }
      if (tag === 'W') { A.W.n++; A.W.today += len; A.W.ids += dec.ids.length; const v = wV2Len(dec, fr.chan); A.W.v2 += v; return { v1: len, v2: v }; }
      A.E.bytes += len;
      return { v1: len, v2: len };
    };
    if (fd.tag === 'M') {
      A.M.n++; A.M.parts += fd.parts.length; A.M.hdrToday += 1 + fd.parts.reduce((a, p) => a + p.hdr, 0); A.M.hdrV2 += 1 + fd.parts.length;
      const parts = fd.parts.map(p => partSizes(p.tag, p.len, p.dec));
      tick.frames.push({ kind: 'M', parts });
    } else if (fd.tag === 'C') {
      A.C.frames++; A.C.hdrBytes += fd.hdr;
      const gk = fr.from + '|' + fr.chan + '|' + fr.to + '|' + fd.msgId;
      if (fd.i === fd.tot && fd.assembled) {
        const L = fd.assembled.len;
        A.C.items++;
        const f240 = L <= 250 ? 1 : Math.ceil(L / 240), f246 = L <= 250 ? 1 : Math.ceil(L / 246);
        A.C.frames240 += f240; A.C.frames246 += f246; if (f240 === 1) A.C.single240++; if (f246 === 1) A.C.single246++;
        const tail = L - 246 * (f246 - 1) + (f246 > 1 ? 4 : 0);
        if (fd.assembled.tag === 'EP' || fd.assembled.tag === 'ER' || fd.assembled.tag === 'EV') A.E.bytes += 0;   // envelope bytes counted via len below
        tick.frames.push({ kind: 'chunk', tail: true, v2tail: tail, parts: [{ v1: fr.len, v2: tail }] });
      } else tick.frames.push({ kind: 'chunk', tail: false, parts: [] });
    } else {
      const tg = fd.tag.startsWith('E') ? 'E' : fd.tag;
      const p = partSizes(tg, fr.len, fd.dec);
      tick.frames.push({ kind: 'single', parts: [p] });
    }
  }
  flushTick();
  return A;
}
// maxTs field length on the wire (EncodeInt chars): v1 sender sends "A" instead
function A_maxTsLen(d) { let n = d.maxTs, c = 0; if (!n) return 1; while (n > 0) { c++; n = Math.floor(n / 64); } return c; }

(async () => {
  const runs = process.argv.slice(2).length ? process.argv.slice(2) : ['gate', 'guild', 'bnet'];
  const res = {};
  for (const r of runs) { res[r] = await runOne(r); console.error('done', r); }
  fs.writeFileSync(path.join(__dirname, 'corpus_ctl.json'), JSON.stringify(res, null, 1));
  for (const r of runs) {
    const A = res[r], B = A.B, S = A.S, C = A.C, M = A.M;
    console.log(`\n== ${r}: ${A.frames} frames, ${(A.bytes / 1e6).toFixed(2)} MB`);
    console.log(`B n=${B.n} today ${(B.today / B.n).toFixed(1)} | v1(maxTs="A") ${(B.v1 / B.n).toFixed(1)} | v2 full ${(B.full / B.n).toFixed(1)} | v2 cond ${(B.cond / B.n).toFixed(1)} (full ${B.condFull}, nopub ${B.condNoPub}, short ${B.condShort}); unicast ${B.uni}, pub needed ${(B.pubNeededUni / B.uni).toFixed(3)}`);
    console.log(`S n=${S.n} today ${(S.today / S.n).toFixed(1)} | mean n^ ${(S.nSum / S.n).toFixed(1)} | GCS P6 ${(S.gcs6 / S.n).toFixed(1)} | GCS P5t ${(S.gcs5t / S.n).toFixed(1)} | GCS fp<=Bloom ${(S.gcsEq / S.n).toFixed(1)}  nHist ${JSON.stringify(S.nHist)}`);
    console.log(`W n=${A.W.n} today ${(A.W.today / Math.max(1, A.W.n)).toFixed(1)} v2 ${(A.W.v2 / Math.max(1, A.W.n)).toFixed(1)} ids/W ${(A.W.ids / Math.max(1, A.W.n)).toFixed(2)}`);
    console.log(`M n=${M.n} parts/M ${(M.parts / M.n).toFixed(2)} hdr today ${(M.hdrToday / M.n).toFixed(1)} v2 ${(M.hdrV2 / M.n).toFixed(1)}`);
    console.log(`C items ${C.items} frames ${C.frames} (${(C.frames / C.items).toFixed(2)}/item) -> 240 B slices ${C.frames240} (${(C.frames240 / C.items).toFixed(2)}), 246 B ${C.frames246} (${(C.frames246 / C.items).toFixed(2)}); hdr ${C.hdrBytes} B`);
    console.log(`tail merge: tails ${A.tailMerge.tails}, mergeable ${A.tailMerge.mergeable}`);
    console.log(`repack (same tick, same dest): groups ${A.repack.groups}, msgs today ${A.repack.msgsToday}, FFD v1 sizes ${A.repack.msgsFfdV1}, FFD v2 sizes ${A.repack.msgsFfdV2}`);
  }
})().catch(e => { console.error(e); process.exit(1); });
