'use strict';
// Control-plane / framing instrumentation + variant runner on a parametrised copy of the snapshot abstract engine.
// Usage: node simrun.js <out.json> <variant[,variant...]> [path=value ...]
//   variants: base | bv1 | bv2 | bcond | gcseq | gcs6 | slice240 | c4 | m1 | tailm | sortpack | bnet560 | all-v1 | all-v2
const path = require('node:path');
const fs = require('node:fs');
const LIB = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'test', 'sim', 'lib') + path.sep;
// substitute the engine before sim.js requires it
const v2mod = require('./engine-v2.js');
require.cache[require.resolve(LIB + 'engine-abstract.js')] = { id: LIB + 'engine-abstract.js', filename: LIB + 'engine-abstract.js', loaded: true, exports: v2mod };
const { loadScenario, parseValue } = require(LIB + 'scenario');
const { runSim } = require(LIB + 'sim');
const { AbstractEngine } = v2mod;
const { Metrics, TAG, TAGS } = require(LIB + 'metrics');
const { CH } = require(LIB + 'world');

const out = process.argv[2];
const variants = new Set((process.argv[3] || 'base').split(','));
const over = {};
for (const a of process.argv.slice(4)) { const i = a.indexOf('='); over[a.slice(0, i)] = parseValue(a.slice(i + 1)); }
over.engine = 'abstract';
const sc = loadScenario(process.env.SCN || 'entangled-realm', over);
const has = (v) => variants.has(v) || (variants.has('all-v2') && ['bcond', 'gcseq', 'c4', 'm1', 'tailm'].includes(v)) ||
  (variants.has('all-v1') && ['bv1', 'slice240'].includes(v));

// ------------------------------------------------------------------ sender-local + receiver-local beacon state (no global oracle)
const EMPTY_MAP = new Map();
const bcCount = new Map();           // s slot -> Map(chan -> sent broadcast count in current session/group)
const lastGroupId = new Map();       // s slot -> sender's last seen world.groupOf[adPlayer[s]]
const senderSentPubAt = new Map();   // s slot -> Map(dp player -> t) set in _rawSend on res===0 unicast full B
const peerAckedPub = new Map();      // s slot -> Map(dp player -> t) set in _recv on unicast B / addressed S with _holdsYourKey
const peerAdvertisedDig = new Map(); // s slot -> Map(dp player -> {d1,d2,t}) set in _recv on B / addressed S
const rHeldPins = new Map();         // r player -> Set(sp player) persistent SavedVariables-like pin set (cleared on cold login only)
const diagHeard = new Map();         // rs slot -> Map(sp player -> {d1,d2,cnt,bSum,bCnt,t}) passive diagnostic only
const getM = (m, k) => { let x = m.get(k); if (!x) m.set(k, x = new Map()); return x; };
const getSet = (m, k) => { let x = m.get(k); if (!x) m.set(k, x = new Set()); return x; };
let W = null, ENG = null;

// ------------------------------------------------------------------ variant sizing (sender-side rules at enqueue)
const GCS_HDR = 17;             // tag 1, flags 1, shard+P 1, digest 8, salt 2, shardVec 3, n 1
const ESC = 1.0117;
const bloomFp = (n) => Math.pow(1 - Math.exp(-3 * n / 1024), 3);
const gcsBytes = (n, P) => Math.ceil(n * (P + 1.582) / 8 * ESC);
const gcsFp = (P) => 1 - Math.exp(-Math.pow(2, -P));
function beaconKind(eng, s, e) {
  if (e.c === CH.WHISPER || e.c === CH.BNET) {
    const dp = e.to;
    const sentAt = (senderSentPubAt.get(s) || EMPTY_MAP).get(dp);
    const ackAt = (peerAckedPub.get(s) || EMPTY_MAP).get(dp);
    const pubNeed = !(ackAt !== undefined && (sentAt === undefined || ackAt > sentAt));
    if (pubNeed) return 'full';
    const k = (peerAdvertisedDig.get(s) || EMPTY_MAP).get(dp);
    return (k && k.d1 === e.d1 && k.d2 === e.d2) ? 'short' : 'nopub';
  }
  const p = eng.world.adPlayer[s];
  if (e.c === CH.PARTY || e.c === CH.RAID) {
    const gid = eng.world.groupOf[p];
    if (lastGroupId.get(s) !== gid) {
      lastGroupId.set(s, gid);
      const m = bcCount.get(s);
      if (m) { m.delete(CH.PARTY); m.delete(CH.RAID); }
    }
  }
  const m = getM(bcCount, s);
  const c = m.get(e.c) || 0;
  m.set(e.c, c + 1);
  return (c % 4 === 0) ? 'full' : 'nopub';
}
const sizeStats = { B: {}, S: { nHist: {}, bytes: 0, cnt: 0 } };
const bump = (o, k, v = 1) => { o[k] = (o[k] || 0) + v; };
global.__V2 = {
  slice: has('slice240') ? 240 : (has('c4') ? 246 : 215),
  chdr: has('c4') ? 4 : 10,
  mpart: has('m1') ? 1 : 5,
  mhdr: 1,
  tailM: has('tailm'),
  sortPack: has('sortpack'),
  bnetMax: has('bnet560') ? 560 : 250,
  bnetSlice: has('bnet560') ? 550 : (has('slice240') ? 240 : (has('c4') ? 246 : 215)),
  onEnqueue(eng, s, pri, e) {
    ENG = eng;
    if (e.tag === TAG.B && !e._sized) {
      e._sized = true;
      const base = e.len;
      if (has('bcond')) {
        const kind = beaconKind(eng, s, e);
        e._carriedPub = (kind === 'full');
        e.len = kind === 'full' ? 56 : kind === 'nopub' ? 32 : 11;   // incl. ~0.6 B / 0.3 B escape
        bump(sizeStats.B, kind);
      } else if (has('bv2')) { e._carriedPub = true; e.len = 56; bump(sizeStats.B, 'full'); }
      else if (has('bv1')) { e._carriedPub = true; e.len = base - 5; bump(sizeStats.B, 'v1'); }
      else { e._carriedPub = true; bump(sizeStats.B, 'today'); }
    }
    if (e.tag === TAG.S && !e._sized) {
      e._sized = true;
      const n = e.n;
      let P = null;
      if (has('gcseq')) P = Math.max(1, Math.ceil(-Math.log2(Math.max(1e-6, bloomFp(n)))));
      else if (has('gcs6')) P = 6;
      if (P !== null) {
        e.len = GCS_HDR + (e.c === CH.GUILD ? 3 : 0) + gcsBytes(n, P);
        e.fp = gcsFp(P);
      }
      sizeStats.S.cnt++; sizeStats.S.bytes += e.len; bump(sizeStats.S.nHist, Math.min(400, Math.floor(n / 10) * 10));
    }
  },
};

// ------------------------------------------------------------------ instrumentation
const ST = {
  beacon: { frames: 0, byCh: {}, deliveries: 0, pubNew: 0, sameDigestAsLastHeard: 0, inSyncWithListener: 0,
    senderKnowsInSync: 0, framesAllInSync: 0, framesAnyPubNew: 0, bucketsChangedHist: {}, cntHist: {}, dtHist: {},
    uni: { frames: 0, pubNew: 0, inSync: 0, senderKnowsInSync: 0, sameAsLast: 0 },
    bc: { frames: 0, anyPubNew: 0, allInSync: 0, listeners: 0 } },
  summary: { built: 0, nHist: {}, bitsHist: {}, byKindCh: {} },
  missing: { answers: 0, dA: {}, dB: {}, dTot: {}, sumA: 0, sumB: 0, n: {} },
  framing: { msgs: 0, single: 0, mFrames: 0, mParts: 0, chunks: 0, chunkTails: 0, tailWithCompanion: 0,
    tailBytes: 0, payloadBytes: 0, frameBytes: 0, slackHist: {}, leftSameDest: 0, partsHist: {} },
};
const hb = (o, k) => { o[k] = (o[k] || 0) + 1; };
const bucketKey = (n, w) => String(Math.floor(n / w) * w);

const origSummary = AbstractEngine.prototype._summary;
AbstractEngine.prototype._summary = function (s, peer, kind, now, sIdx, bits) {
  const r = origSummary.call(this, s, peer, kind, now, sIdx, bits);
  ST.summary.built++; hb(ST.summary.nHist, bucketKey(r.n, 10)); hb(ST.summary.bitsHist, bits);
  return r;
};
const origMissing = AbstractEngine.prototype._missing;
AbstractEngine.prototype._missing = function (rs, e, sp = -1) {
  // true symmetric difference inside the shard: dA = responder has / requester lacks, dB = the reverse
  const m = this.m, Wd = m.W, base = rs * Wd, snap = e.snap, gone = this.gone[rs];
  const mask = e.bits ? this._shardMask(e.bits, e.sIdx) : null;
  let dA = 0, dB = 0;
  for (let k = 0; k < Wd; k++) {
    const mine = m.hold[base + k] & (mask ? mask[k] : 0xffffffff), theirs = (k < snap.length ? snap[k] : 0);
    let a = mine & ~theirs, b = theirs & ~mine & (mask ? mask[k] : 0xffffffff);
    while (a) { const bt = 31 - Math.clz32(a & -a); a &= a - 1; const it = (k << 5) + bt; if (m.itemCls[it] !== 3 && !(gone && gone.has(it))) dA++; }
    while (b) { const bt = 31 - Math.clz32(b & -b); b &= b - 1; const it = (k << 5) + bt; if (m.itemCls[it] !== 3) dB++; }
  }
  const M = ST.missing; M.answers++; M.sumA += dA; M.sumB += dB;
  hb(M.dA, Math.min(dA, 200)); hb(M.dB, Math.min(dB, 200)); hb(M.dTot, Math.min(dA + dB, 200)); hb(M.n, bucketKey(e.n, 20));
  return origMissing.call(this, rs, e, sp);
};

const clearSession = (s) => {
  bcCount.delete(s);
  lastGroupId.delete(s);
  senderSentPubAt.delete(s);
  peerAckedPub.delete(s);
  peerAdvertisedDig.delete(s);
  diagHeard.delete(s);
};
const origLogin = AbstractEngine.prototype.onLogin;
AbstractEngine.prototype.onLogin = function (i, cold, t) {
  clearSession(this.world.slot[i]);
  if (cold) rHeldPins.delete(i);
  return origLogin.call(this, i, cold, t);
};
const origLogout = AbstractEngine.prototype.onLogout;
AbstractEngine.prototype.onLogout = function (i, t) {
  clearSession(this.world.slot[i]);
  return origLogout.call(this, i, t);
};
const origRoster = AbstractEngine.prototype.onRoster;
AbstractEngine.prototype.onRoster = function (i) {
  const s = this.world.slot[i];
  const gid = this.world.groupOf[i];
  if (lastGroupId.get(s) !== gid) {
    lastGroupId.set(s, gid);
    const m = bcCount.get(s);
    if (m) { m.delete(CH.PARTY); m.delete(CH.RAID); }
  }
  return origRoster.call(this, i);
};

const origRecv = AbstractEngine.prototype._recv;
AbstractEngine.prototype._recv = function (r, rs, f, crowdBase, now) {
  const res = origRecv.call(this, r, rs, f, crowdBase, now);
  const e = f.e, sp = this.world.adPlayer[f.s];
  if (this.world.realm[sp] !== this.world.realm[r] || this._isForeign(rs, sp)) return res;
  const unicast = f.to >= 0;
  if (e.tag === TAG.B) {
    const B = ST.beacon;
    const hm = getM(diagHeard, rs), prev = hm.get(sp);
    const pubNew = !(rHeldPins.get(r) && rHeldPins.get(r).has(sp));
    const same = !!(prev && prev.d1 === e.d1 && prev.d2 === e.d2);
    const inSync = this.h1[rs] === e.d1 && this.h2[rs] === e.d2;
    B.deliveries++; if (pubNew) B.pubNew++; if (same) B.sameDigestAsLastHeard++; if (inSync) B.inSyncWithListener++;
    if (prev) {
      let ch = 0; for (let b = 0; b < 8; b++) if (prev.bSum[b] !== e.bSum[b] || prev.bCnt[b] !== e.bCnt[b]) ch++;
      hb(B.bucketsChangedHist, ch);
      hb(B.dtHist, now - prev.t < 60 ? '<60' : now - prev.t < 300 ? '<300' : now - prev.t < 1200 ? '<1200' : '>=1200');
    } else hb(B.bucketsChangedHist, 'first');
    if (unicast) { B.uni.pubNew += pubNew ? 1 : 0; B.uni.inSync += inSync ? 1 : 0; B.uni.sameAsLast += same ? 1 : 0; }
    else { B.bc.listeners++; }
    hm.set(sp, { d1: e.d1, d2: e.d2, cnt: e.cnt, bSum: e.bSum, bCnt: e.bCnt, t: now });
    if (!has('bcond') || e._carriedPub) getSet(rHeldPins, r).add(sp);
    getM(peerAdvertisedDig, rs).set(sp, { d1: e.d1, d2: e.d2, t: now });
    if (unicast && e._holdsYourKey === true) getM(peerAckedPub, rs).set(sp, now);
  } else if (e.tag === TAG.S) {
    if (unicast || (e.c === CH.GUILD && e.addr === r)) {
      getM(peerAdvertisedDig, rs).set(sp, { d1: e.d1, d2: e.d2, t: now });
      if (e._holdsYourKey === true) getM(peerAckedPub, rs).set(sp, now);
    }
  }
  return res;
};

const origRaw = AbstractEngine.prototype._rawSend;
let CTX = null;
AbstractEngine.prototype._rawSend = function (s, p, e, flen, now, extras = null) {
  W = this.world;
  CTX = { e, extras };
  let res;
  try { res = origRaw.call(this, s, p, e, flen, now, extras); } finally { CTX = null; }
  if (res !== 0) return res;
  const w = this.world, F = ST.framing;
  const parts = extras ? [e, ...extras] : [e];
  F.msgs++; F.frameBytes += flen;
  hb(F.slackHist, bucketKey(250 - flen, 10));
  if (extras) { F.mFrames++; F.mParts += parts.length; hb(F.partsHist, parts.length); }
  else F.single++;
  if (e.nf > 1) {
    F.chunks++;
    if (e.sent === e.nf - 1 && !extras) {
      F.chunkTails++; F.tailBytes += flen;
      // would a queued single-frame entry for this destination have fitted next to the tail (today's M format)?
      const Q = this.q[s];
      let found = false;
      if (Q) for (let pri = 0; pri <= 2 && !found; pri++) for (const x of Q[pri]) {
        if (x !== e && x.c === e.c && x.to === e.to && x.nf === 1 && x.sent === 0 && 1 + flen + 5 + x.len + 5 <= 250) { found = true; break; }
      }
      if (found) F.tailWithCompanion++;
    }
  }
  // left-over single-frame entries for the same destination after this message
  { const Q = this.q[s]; let left = 0;
    if (Q) for (let pri = 0; pri <= 2; pri++) for (const x of Q[pri]) if (x.c === e.c && x.to === e.to && x.sent === 0 && !parts.includes(x)) left++;
    if (left) F.leftSameDest++; }
  { let content = false; for (const x of parts) { if (x.tag === TAG.P || x.tag === TAG.R || x.tag === TAG.V || x.tag === TAG.D) { content = true; if (x !== e || e.sent === e.nf - 1) F.envTx = (F.envTx || 0) + 1; } } if (content) F.contentMsgs = (F.contentMsgs || 0) + 1; }
  const uni = (e.c === CH.WHISPER || e.c === CH.BNET);
  for (const x of parts) {
    if (e.nf > 1 && x === e) F.payloadBytes += (e.sent === e.nf - 1 ? (e.len - this.V2.slice * (e.nf - 1)) : this.V2.slice);
    else F.payloadBytes += x.len;
    const target = uni ? e.to : (x.tag === TAG.S && x.c === CH.GUILD && x.addr >= 0 ? x.addr : -1);
    if (target >= 0 && (x.tag === TAG.B || x.tag === TAG.S)) {
      x._holdsYourKey = !!(rHeldPins.get(p) && rHeldPins.get(p).has(target));
    }
    if (x.tag === TAG.B && uni && x._carriedPub) {
      getM(senderSentPubAt, s).set(e.to, now);
    }
    if (x.tag !== TAG.B) continue;
    // ---- passive send-side beacon stats (delivery stats recorded in _recv)
    const B = ST.beacon; B.frames++; hb(B.byCh, e.c); hb(B.cntHist, bucketKey(x.cnt, 100));
    if (uni) B.uni.frames++; else B.bc.frames++;
  }
  return res;
};

// ------------------------------------------------------------------ per-client accounting (as report 5's decomp.js)
const perSlot = new Map();
const origTx = Metrics.prototype._tx;
Metrics.prototype._tx = function (sender, chan, tag, bytes, t) {
  const s = this.world.slot[sender];
  let ps = perSlot.get(s);
  if (!ps) perSlot.set(s, ps = { bytes: 0, oh: 0, msgs: { bc: 0, wh: 0, bn: 0 }, ctl: 0, ctlMsgs: 0, kind: {} });
  const cls = chan === CH.WHISPER ? 'wh' : chan === CH.BNET ? 'bn' : 'bc';
  ps.msgs[cls]++; ps.bytes += bytes; ps.oh += 40;
  if (CTX) {
    const parts = CTX.extras ? [CTX.e, ...CTX.extras] : [CTX.e];
    let ctlMsg = true;
    for (const x of parts) {
      const k = TAGS[x.tag];
      const share = CTX.extras ? x.len : bytes;
      ps.kind[k] = (ps.kind[k] || 0) + share;
      if (k === 'B' || k === 'S' || k === 'W') ps.ctl += share; else ctlMsg = false;
    }
    if (ctlMsg) ps.ctlMsgs++;
  }
  return origTx.apply(this, arguments);
};

const t0 = Date.now();
const res = runSim(sc, {});
const wall = (Date.now() - t0) / 1000;
const w = res.world, S = res.summary;
const rows = [];
for (let s = 0; s < w.nAdopters; s++) {
  const sec = w.onlineSec[w.adPlayer[s]];
  if (sec < 5) continue;
  const ps = perSlot.get(s) || { bytes: 0, oh: 0, msgs: { bc: 0, wh: 0, bn: 0 }, ctl: 0, ctlMsgs: 0, kind: {} };
  rows.push({ sec, ...ps });
}
const N = rows.length, mean = (f) => rows.reduce((a, r) => a + f(r), 0) / N;
const q = (f, p) => { const v = rows.map(f).sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.floor(p * v.length))]; };
const perClient = {
  n: N, wallSec: wall,
  payloadBps: mean(r => r.bytes / r.sec), chargedBps: mean(r => (r.bytes + r.oh) / r.sec),
  payloadP99: q(r => r.bytes / r.sec, 0.99),
  msgPerSec: mean(r => (r.msgs.bc + r.msgs.wh + r.msgs.bn) / r.sec),
  msgs: { bc: mean(r => r.msgs.bc / r.sec), wh: mean(r => r.msgs.wh / r.sec), bn: mean(r => r.msgs.bn / r.sec) },
  msgsP99: { bc: q(r => r.msgs.bc / r.sec, 0.99), wh: q(r => r.msgs.wh / r.sec, 0.99), bn: q(r => r.msgs.bn / r.sec, 0.99) },
  controlBps: mean(r => r.ctl / r.sec), controlMsgPerSec: mean(r => r.ctlMsgs / r.sec),
  byKindBps: Object.fromEntries(['B', 'S', 'W', 'P', 'R', 'V', 'D', 'K', 'C'].map(k => [k, mean(r => (r.kind[k] || 0) / r.sec)])),
};
const pick = (o, ks) => Object.fromEntries(ks.filter(k => o && o[k] !== undefined).map(k => [k, o[k]]));
const outObj = { variants: [...variants], over, V2: { ...global.__V2, onEnqueue: undefined }, perClient, sizeStats, ST,
  summaryKeys: Object.keys(S), budgets: S.budgets, shared: S.shared, engineStats: S.engineStats, delivery: pick(S, ['items', 'convergence', 'coldJoin', 'rejoin', 'amplification', 'window60s']) };
fs.writeFileSync(out, JSON.stringify(outObj, null, 1));
console.log(JSON.stringify({ variants: [...variants], wall, payload: perClient.payloadBps.toFixed(2), charged: perClient.chargedBps.toFixed(2), msgps: perClient.msgPerSec.toFixed(4), ctl: perClient.controlBps.toFixed(2) }));
