'use strict';
/**
 * Opaque-Box Step 1 & R3 Client-Limits 4-Tier Conformance Suite
 *
 * Strictly derived from:
 *  - ORIGINAL_REQUEST.md (§R2, §R3)
 *  - docs/phase4-adversarial-review.md (§5, §6)
 *  - docs/wave0-api-contract.md
 *  - PROJECT.md Interface Contracts
 *  - test/loadsim/client-limits.json schema consumers (test/sim/lib/limits.js, test/loadsim/partition.js)
 *
 * Rules:
 *  - Opaque-box only: NEVER inspects private Lua locals or uses debug.getupvalue.
 *  - Zero §6.B rejected proposals or Step 2 / Step 3 wire2/wallAt assumptions.
 *  - Self-contained: never modifies harness-env.js, wow-mock.lua, or addon Lua files.
 */

const { describe, test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const harness = require('./harness-env');
const { luaStr, AZNET_FILES } = harness;
const { resolveProfile } = require('./sim/lib/limits');
const { loadScenario } = require('./sim/lib/scenario');
const { runSim } = require('./sim/lib/sim');
const { Partition } = require('./loadsim/partition');

let testRt;
const suiteWorlds = [];
const testWorlds = [];

before(async () => {
  testRt = await harness.createTestRuntime();
  await testRt.prepare(16);
});

afterEach(() => {
  while (testWorlds.length) testWorlds.pop().close();
});

after(() => {
  while (suiteWorlds.length) suiteWorlds.pop().close();
});

// ============================================================================
// Pure-JS Strict v1 Reference Parser / Emitter / Peer Emulator (M6(c) Oracle)
// Implements exact pre-Step-1 anchored v1 wire grammar, Crypto.lua 189-bit
// Schnorr signatures, SHA-256 PoW, Wire.Esc, Store.Digest mod 65521, and Bloom.
// ============================================================================

const V1Ref = (() => {
  const B64_ENC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const B64_DEC = new Map();
  for (let i = 0; i < B64_ENC.length; i++) B64_DEC.set(B64_ENC[i], i);

  const P_BIG = BigInt('0x18290918b063e1522c5b15b271b1375bf6f144ea0dfe1105');
  const Q_BIG = BigInt('0x8ce366521408f094b2b0e6191411ee61');
  const G_BIG = BigInt('0x0db88a8ae0628661b1ee4d677127f1bb463eff8ba886889b');
  const DIGEST_MOD = 65521;

  function modPow(base, exp, mod) {
    let res = 1n;
    let b = base % mod;
    let e = exp;
    while (e > 0n) {
      if (e & 1n) res = (res * b) % mod;
      b = (b * b) % mod;
      e >>= 1n;
    }
    return res;
  }

  function bigToBE(val, len) {
    const out = Buffer.alloc(len);
    let v = val;
    for (let i = len - 1; i >= 0; i--) {
      out[i] = Number(v & 0xffn);
      v >>= 8n;
    }
    return out;
  }

  function beToBig(buf) {
    if (!buf || buf.length === 0) return 0n;
    return BigInt('0x' + Buffer.from(buf).toString('hex'));
  }

  function b64Encode(buf) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf, 'latin1');
    if (b.length === 0) return '';
    let out = '';
    for (let i = 0; i < b.length; i += 3) {
      const b1 = b[i];
      const b2 = i + 1 < b.length ? b[i + 1] : 0;
      const b3 = i + 2 < b.length ? b[i + 2] : 0;
      const v = (b1 << 16) | (b2 << 8) | b3;
      out += B64_ENC[(v >>> 18) & 63];
      out += B64_ENC[(v >>> 12) & 63];
      if (i + 1 < b.length) {
        out += B64_ENC[(v >>> 6) & 63];
        if (i + 2 < b.length) out += B64_ENC[v & 63];
      }
    }
    return out;
  }

  function b64Decode(enc) {
    if (typeof enc !== 'string') return null;
    if (enc === '') return Buffer.alloc(0);
    const out = [];
    for (let i = 0; i < enc.length; i += 4) {
      const v1 = B64_DEC.get(enc[i]);
      const v2 = i + 1 < enc.length ? B64_DEC.get(enc[i + 1]) : undefined;
      if (v1 === undefined || v2 === undefined) return null;
      const v3 = i + 2 < enc.length ? B64_DEC.get(enc[i + 2]) : undefined;
      const v4 = i + 3 < enc.length ? B64_DEC.get(enc[i + 3]) : undefined;
      if (i + 2 < enc.length && v3 === undefined) return null;
      if (i + 3 < enc.length && v4 === undefined) return null;
      out.push((v1 << 2) | (v2 >> 4));
      if (v3 !== undefined) {
        out.push(((v2 & 15) << 4) | (v3 >> 2));
        if (v4 !== undefined) out.push(((v3 & 3) << 6) | v4);
      }
    }
    return Buffer.from(out);
  }

  function encodeInt(n) {
    let v = Math.floor(Math.max(0, Number(n) || 0));
    if (v === 0) return 'A';
    const chars = [];
    while (v > 0) {
      chars.push(B64_ENC[v % 64]);
      v = Math.floor(v / 64);
    }
    return chars.reverse().join('');
  }

  function decodeInt(s) {
    if (typeof s !== 'string' || s === '' || s.length > 9) return null;
    let acc = 0;
    for (let i = 0; i < s.length; i++) {
      const d = B64_DEC.get(s[i]);
      if (d === undefined) return null;
      acc = acc * 64 + d;
    }
    return acc;
  }

  function esc(rawBuf) {
    const b = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf, 'latin1');
    const out = [];
    for (let i = 0; i < b.length; i++) {
      const x = (b[i] + 128) & 0xff;
      if (x === 0) out.push(1, 2);
      else if (x === 1) out.push(1, 3);
      else if (x === 9) out.push(1, 4);
      else out.push(x);
    }
    return Buffer.from(out).toString('latin1');
  }

  function unesc(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c === 1 && i + 1 < str.length) {
        const nxt = str.charCodeAt(i + 1);
        if (nxt === 2) { c = 0; i++; }
        else if (nxt === 3) { c = 1; i++; }
        else if (nxt === 4) { c = 9; i++; }
      }
      out.push((c + 128) & 0xff);
    }
    return Buffer.from(out);
  }

  function b64ToWire(b64) { return esc(b64Decode(b64) || Buffer.alloc(0)); }
  function b64FromWire(f, nbytes) {
    if (typeof f !== 'string') return null;
    const raw = unesc(f);
    if (nbytes !== undefined && raw.length !== nbytes) return null;
    return b64Encode(raw);
  }
  function hexToWire(hex) { return esc(Buffer.from(hex, 'hex')); }
  function hexFromWire(f, nbytes) {
    if (typeof f !== 'string') return null;
    const raw = unesc(f);
    if (nbytes !== undefined && raw.length !== nbytes) return null;
    return raw.toString('hex');
  }

  function sha256Raw(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'latin1');
    return crypto.createHash('sha256').update(buf).digest();
  }

  function hashId(msg, chars = 12) {
    return b64Encode(sha256Raw(msg)).slice(0, chars);
  }

  function keyId(pubB64) {
    return b64Encode(sha256Raw('AzNet-KID-v1:' + pubB64)).slice(0, 8);
  }

  function genKeyPair(seedStr) {
    const d = sha256Raw('AzNet-KeyGen-v1|' + seedStr);
    const x = (beToBig(d) % (Q_BIG - 1n)) + 1n;
    const y = modPow(G_BIG, x, P_BIG);
    const privRaw = bigToBE(x, 16);
    const pubRaw = bigToBE(y, 24);
    const priv = b64Encode(privRaw);
    const pub = b64Encode(pubRaw);
    return { priv, pub, kid: keyId(pub) };
  }

  function sign(privB64, pubB64, message) {
    const privRaw = b64Decode(privB64);
    const pubRaw = b64Decode(pubB64);
    if (!privRaw || privRaw.length !== 16 || !pubRaw || pubRaw.length !== 24) return null;
    const x = beToBig(privRaw);
    const kDig = sha256Raw(Buffer.concat([
      Buffer.from('AzNet-Nonce-v1:', 'latin1'), privRaw,
      Buffer.from(':', 'latin1'), pubRaw,
      Buffer.from(':' + String(message), 'latin1'),
    ]));
    const k = (beToBig(kDig) % (Q_BIG - 1n)) + 1n;
    const rBytes = bigToBE(modPow(G_BIG, k, P_BIG), 24);
    const eDig = sha256Raw(Buffer.concat([
      Buffer.from('AzNet-Sig-v1:', 'latin1'), rBytes, pubRaw,
      Buffer.from(String(message), 'latin1'),
    ]));
    const e = beToBig(eDig) % Q_BIG;
    const s = (k - ((x * e) % Q_BIG) + Q_BIG) % Q_BIG;
    return b64Encode(Buffer.concat([bigToBE(e, 16), bigToBE(s, 16)]));
  }

  function verify(pubB64, message, sigB64) {
    if (typeof sigB64 !== 'string' || sigB64.length !== 43) return false;
    const pubRaw = b64Decode(pubB64);
    const sigRaw = b64Decode(sigB64);
    if (!pubRaw || pubRaw.length !== 24 || !sigRaw || sigRaw.length !== 32) return false;
    const e = beToBig(sigRaw.subarray(0, 16));
    const s = beToBig(sigRaw.subarray(16, 32));
    if (e >= Q_BIG || s >= Q_BIG) return false;
    const Y = beToBig(pubRaw);
    if (Y <= 1n || Y >= P_BIG - 1n) return false;
    if (modPow(Y, Q_BIG, P_BIG) !== 1n) return false;
    const Rp = (modPow(G_BIG, s, P_BIG) * modPow(Y, e, P_BIG)) % P_BIG;
    const rBytes = bigToBE(Rp, 24);
    const eDig = sha256Raw(Buffer.concat([
      Buffer.from('AzNet-Sig-v1:', 'latin1'), rBytes, pubRaw,
      Buffer.from(String(message), 'latin1'),
    ]));
    return (beToBig(eDig) % Q_BIG) === e;
  }

  function checkZeroBits(rawHash, bits) {
    if (!bits || bits <= 0) return true;
    const fullBytes = Math.floor(bits / 8);
    for (let i = 0; i < fullBytes; i++) if (rawHash[i] !== 0) return false;
    const rem = bits % 8;
    if (rem > 0) {
      const b = rawHash[fullBytes];
      if (Math.floor(b / (2 ** (8 - rem))) !== 0) return false;
    }
    return true;
  }

  function mintPoW(stem, bits = 6) {
    for (let n = 0; n < 262144; n++) {
      const tok = encodeInt(n);
      if (checkZeroBits(sha256Raw('AzNet-PoW:' + stem + ':' + tok), bits)) return tok;
    }
    return 'A';
  }

  function verifyPoW(stem, tok, bits = 6) {
    if (bits <= 0) return true;
    if (typeof tok !== 'string' || tok.length === 0 || tok.length > 5) return false;
    return checkZeroBits(sha256Raw('AzNet-PoW:' + stem + ':' + tok), bits);
  }

  function envStem(kind, author, kid, ts, bodyWire) {
    return ['AzNet-Env-v1', kind, author, kid, String(ts), bodyWire].join('\n');
  }
  function envSignString(scopeTag, kind, author, kid, ts, pow, bodyWire) {
    return ['AzNet-Env-v2', scopeTag, kind, author, kid, String(ts), pow, bodyWire].join('\n');
  }
  function makeEnvId(kind, author, kid, ts, bodyWire) {
    if (kind === 'K') return 'K_' + kid;
    if (kind === 'V') {
      const m = /^([^\t]+)/.exec(bodyWire || '');
      const target = m ? m[1] : (bodyWire || '');
      return 'V_' + hashId(target + ':' + author + ':' + kid, 10);
    }
    return hashId(envStem(kind, author, kid, ts, bodyWire), 12);
  }
  function itemKey(id, ts) {
    return `${id}:${Math.round(ts || 0)}`;
  }

  // Exact pre-Step-1 anchored v1 parsers
  function parseV1Beacon(line) {
    // Sync.lua:1316: ^B\t(%d+)(%u%d)\t([^\t]+)\t([^\t]+)\t(%d+)\t([%w_%-]+)\t([^\t]+)\t?([^\t]*)$
    const m = /^B\t(\d+)([A-Z]\d)\t([^\t]+)\t([^\t]+)\t(\d+)\t([A-Za-z0-9_-]+)\t([^\t]+)(?:\t([^\t]*))?$/.exec(line);
    if (!m) return null;
    const [, verS, scope, kidF, digestF, cntS, maxTs64, pubF, vecF = ''] = m;
    const kid = b64FromWire(kidF, 6);
    const digest = hexFromWire(digestF, 8);
    const pub = b64FromWire(pubF, 24);
    if (!kid || !digest || !pub) return null;
    let buckets = null;
    if (vecF !== '') {
      const raw = unesc(vecF);
      if (raw.length === 24) {
        const sums = [], cnts = [];
        for (let i = 0; i < 8; i++) {
          const b = i * 3;
          sums.push(raw[b] * 256 + raw[b + 1]);
          cnts.push(raw[b + 2]);
        }
        buckets = { sums, cnts };
      }
    }
    return { ver: Number(verS), scope, kid, digest, count: Number(cntS), maxTs64, maxTs: decodeInt(maxTs64), pub, buckets };
  }

  function parseV1Summary(line) {
    const m = /^S\t([QA])\t([^\t]+)\t(\d+\.\d+)\t([^\t]+)(?:\t([^\t]*))?(?:\t([^\t]*))?$/.exec(line);
    if (!m) return null;
    const [, sKind, digestF, shard, bfF, addr = '', svF = ''] = m;
    const peerDigest = hexFromWire(digestF, 8);
    const bm = /^([A-Za-z0-9_-]+):(.+)$/.exec(bfF);
    if (!peerDigest || !bm) return null;
    const bfBytes = unesc(bm[2]);
    if (bfBytes.length !== 128) return null;
    return { sKind, peerDigest, shard, bf: { salt: bm[1], bytes: bfBytes }, addr, svF };
  }

  function parseV1Pull(line) {
    const m = /^W\t([^\t]*)(?:\t([^\t]*))?$/.exec(line);
    if (!m) return null;
    return { list: m[1], addr: m[2] || '' };
  }

  function parseV1EnvelopeFrame(line) {
    const m = /^E\t([PRVD])\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$/.exec(line);
    if (!m) return null;
    const [, kind, author, pubF, ts64, pow, sigF, wire] = m;
    let ts = decodeInt(ts64);
    if (ts !== null) ts = Math.floor(ts);
    const pub = b64FromWire(pubF, 24);
    const sig = b64FromWire(sigF, 32);
    if (!pub || !sig || ts === null) return null;
    return { kind, author, kid: keyId(pub), pub, ts, pow, sig, wire };
  }

  function parseV1Body(kind, bodyWire) {
    if (kind === 'P') {
      const m = /^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)$/.exec(bodyWire);
      if (!m) return null;
      return { app: m[1], board: m[2], title: m[3], body: m[4], tags: m[5] };
    }
    if (kind === 'R') {
      const m = /^([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$/.exec(bodyWire);
      if (!m) return null;
      return { app: m[1], root: m[2], parent: m[3], body: m[4] };
    }
    if (kind === 'V') {
      const m = /^([A-Za-z0-9_-]+)\t([+-]?\d)$/.exec(bodyWire);
      if (!m) return null;
      const val = Number(m[2]);
      if (val !== -1 && val !== 0 && val !== 1) return null;
      return { target: m[1], val };
    }
    if (kind === 'D') {
      const m = /^([A-Za-z0-9_-]+)$/.exec(bodyWire);
      if (!m) return null;
      return { target: m[1] };
    }
    return null;
  }

  function computeDigest(envsMap) {
    const dg = [0, 0, 0, 0];
    const bSum = new Array(8).fill(0);
    const bCnt = new Array(8).fill(0);
    let count = 0;
    let maxTs = 0;
    for (const e of envsMap.values()) {
      const h = sha256Raw(itemKey(e.id, e.ts));
      const w1 = h[0] * 256 + h[1];
      const w2 = h[2] * 256 + h[3];
      const w3 = h[4] * 256 + h[5];
      const w4 = h[6] * 256 + h[7];
      dg[0] = (dg[0] + w1) % DIGEST_MOD;
      dg[1] = (dg[1] + w2) % DIGEST_MOD;
      dg[2] = (dg[2] + w3) % DIGEST_MOD;
      dg[3] = (dg[3] + w4) % DIGEST_MOD;
      const b = h[8] % 8;
      bSum[b] = (bSum[b] + ((w1 + w2 * 3 + w3 * 7 + w4 * 11) % DIGEST_MOD)) % DIGEST_MOD;
      bCnt[b]++;
      count++;
      if ((e.ts || 0) > maxTs) maxTs = e.ts;
    }
    const hex = dg.map(x => x.toString(16).padStart(4, '0')).join('');
    const vec = Buffer.alloc(24);
    for (let i = 0; i < 8; i++) {
      vec[i * 3] = (bSum[i] >> 8) & 0xff;
      vec[i * 3 + 1] = bSum[i] & 0xff;
      vec[i * 3 + 2] = bCnt[i] & 0xff;
    }
    return { digest: hex, count, maxTs, vec };
  }

  function encodeEnvelope(e) {
    return ['E', e.kind, e.author, b64ToWire(e.pub), encodeInt(e.ts), e.pow || 'A', b64ToWire(e.sig), e.wire].join('\t');
  }

  function bloomHas(bf, idStr) {
    const raw = sha256Raw('AzNet-BF:' + bf.salt + ':' + idStr);
    for (let k = 0; k < 3; k++) {
      const pos = (raw[k * 2] * 256 + raw[k * 2 + 1]) % 1024;
      const idx = pos >> 3;
      const mask = 1 << (pos & 7);
      if ((bf.bytes[idx] & mask) === 0) return false;
    }
    return true;
  }

  function buildBloom(envsMap, salt = 's1') {
    const bytes = Buffer.alloc(128);
    for (const e of envsMap.values()) {
      const raw = sha256Raw('AzNet-BF:' + salt + ':' + itemKey(e.id, e.ts));
      for (let k = 0; k < 3; k++) {
        const pos = (raw[k * 2] * 256 + raw[k * 2 + 1]) % 1024;
        bytes[pos >> 3] |= (1 << (pos & 7));
      }
    }
    return { salt, bytes };
  }

  /**
   * Pure-JS strict unpatched v1 peer emulator for M6(c) mixed-version tests.
   * Rejects any trailing C1 fields on B/S/W/P/V/D; accepts standard v1 and B(maxTs="A", kidF).
   */
  function createStrictV1Peer(world, name, opts = {}) {
    const realm = opts.realm !== undefined ? opts.realm : 'Forever';
    const fullName = realm ? `${name} ${realm}` : name;
    const scopeTag = `${opts.ruleset || 'N'}${opts.region || 1}`;
    const kp = genKeyPair(fullName);
    const envs = new Map();
    const peers = new Map();
    const rej = new Set();
    const reassembly = new Map();
    const rxLog = [];
    const txLog = [];
    let crashed = false;

    const peer = {
      name,
      fullName,
      realm,
      guild: opts.guild !== undefined ? opts.guild : null,
      faction: opts.faction || 'Alliance',
      online: opts.online !== undefined ? opts.online : true,
      isStrictV1: true,
      kp,
      envs,
      peers,
      rej,
      rxLog,
      txLog,
      get crashed() { return crashed; },
      digest() { return computeDigest(envs); },
      makeBeacon() {
        const d = computeDigest(envs);
        return ['B', '1' + scopeTag, b64ToWire(kp.kid), hexToWire(d.digest), String(d.count), encodeInt(d.maxTs), b64ToWire(kp.pub), esc(d.vec)].join('\t');
      },
      makeSummary(sKind = 'Q', addr = '') {
        const d = computeDigest(envs);
        const bf = buildBloom(envs, 'v1');
        return ['S', sKind, hexToWire(d.digest), '0.0', `${bf.salt}:${esc(bf.bytes)}`, addr, esc(d.vec.subarray(0, 3))].join('\t');
      },
      authorPost({ app, board = 'tavern', title, body, tags = [], ts }) {
        const useTs = ts || Math.floor(world.clockNow());
        const wire = [app, board, title, body, tags.join(',')].join('\t');
        const stem = envStem('P', fullName, kp.kid, useTs, wire);
        const pow = mintPoW(stem, 6);
        const sig = sign(kp.priv, kp.pub, envSignString(scopeTag, 'P', fullName, kp.kid, useTs, pow, wire));
        const id = makeEnvId('P', fullName, kp.kid, useTs, wire);
        const env = { id, kind: 'P', author: fullName, kid: kp.kid, pub: kp.pub, ts: useTs, pow, sig, wire };
        envs.set(id, env);
        return env;
      },
      sendFrame(frame, chatType, target = '') {
        txLog.push({ frame, chatType, target });
        if (chatType === 'GUILD') {
          for (const n of world.nodes.values()) {
            if (n.online && n.guild === peer.guild && n.faction === peer.faction) {
              n.deliverAddon('AzNet1', frame, 'GUILD', fullName);
            }
          }
          for (const vp of world.v1Peers.values()) {
            if (vp !== peer && vp.online && vp.guild === peer.guild && vp.faction === peer.faction) {
              vp.receive('AzNet1', frame, 'GUILD', fullName);
            }
          }
        } else if (chatType === 'WHISPER') {
          const shortT = target.replace(/ .*$/, '');
          const n = world.nodes.get(shortT);
          if (n && n.online && n.faction === peer.faction) {
            n.deliverAddon('AzNet1', frame, 'WHISPER', fullName);
          }
          const vp = world.v1Peers.get(shortT);
          if (vp && vp.online && vp.faction === peer.faction) {
            vp.receive('AzNet1', frame, 'WHISPER', fullName);
          }
        }
      },
      broadcastAll(chatType = 'GUILD', target = '') {
        peer.sendFrame(peer.makeBeacon(), chatType, target);
        for (const e of envs.values()) {
          const line = encodeEnvelope(e);
          if (line.length <= 250) {
            peer.sendFrame(line, chatType, target);
          } else {
            const slice = 215;
            const tot = Math.ceil(line.length / slice);
            const mid = encodeInt((envs.size + txLog.length) % 4096);
            for (let i = 1; i <= tot; i++) {
              const part = line.slice((i - 1) * slice, i * slice);
              peer.sendFrame(`C\t${mid}\t${i}\t${tot}\t${part}`, chatType, target);
            }
          }
        }
      },
      receive(prefix, text, chan, sender) {
        try {
          if (prefix !== 'AzNet1' || !peer.online || sender === fullName) return;
          rxLog.push({ text, chan, sender });
          if (text.startsWith('C\t')) {
            const cm = /^C\t([A-Za-z0-9_-]+)\t(\d+)\t(\d+)\t(.*)$/.exec(text);
            if (!cm) return;
            const [, mid, iS, tS, slice] = cm;
            const i = Number(iS), tot = Number(tS);
            const key = `${sender}:${mid}`;
            let r = reassembly.get(key);
            if (!r) { r = { tot, parts: new Array(tot), got: 0 }; reassembly.set(key, r); }
            if (!r.parts[i - 1]) { r.parts[i - 1] = slice; r.got++; }
            if (r.got === r.tot) {
              reassembly.delete(key);
              peer._handlePayload(r.parts.join(''), chan, sender);
            }
            return;
          }
          if (text.startsWith('M\t')) {
            let pos = 1;
            while (pos < text.length) {
              if (text[pos] !== '\t') break;
              const colon = text.indexOf(':', pos + 1);
              if (colon < 0) break;
              const len = Number(text.slice(pos + 1, colon));
              if (!Number.isInteger(len) || len < 1 || colon + 1 + len > text.length) break;
              const part = text.slice(colon + 1, colon + 1 + len);
              peer._handlePayload(part, chan, sender);
              pos = colon + 1 + len;
            }
            return;
          }
          peer._handlePayload(text, chan, sender);
        } catch (err) {
          crashed = true;
        }
      },
      _handlePayload(line, chan, sender) {
        if (line.startsWith('B\t')) {
          const b = parseV1Beacon(line);
          if (!b || b.scope !== scopeTag) return;
          peers.set(sender, { name: sender, kid: b.kid, digest: b.digest, count: b.count, chan });
          const myDig = computeDigest(envs).digest;
          if (b.digest !== myDig && (chan === 'WHISPER' || b.count < envs.size)) {
            // Answer lagging peer with our beacon + summary or items
            const target = chan === 'WHISPER' ? sender : '';
            if (chan === 'WHISPER') {
              peer.sendFrame(peer.makeBeacon(), 'WHISPER', sender);
              for (const e of envs.values()) {
                const wireLine = encodeEnvelope(e);
                if (wireLine.length <= 250) peer.sendFrame(wireLine, 'WHISPER', sender);
              }
            } else {
              peer.sendFrame(peer.makeBeacon(), 'GUILD', '');
            }
          }
          return;
        }
        if (line.startsWith('S\t')) {
          const s = parseV1Summary(line);
          if (!s) return;
          if (chan === 'GUILD' && s.addr !== fullName) return;
          const outChan = chan === 'WHISPER' ? 'WHISPER' : 'GUILD';
          const outTgt = chan === 'WHISPER' ? sender : '';
          for (const e of envs.values()) {
            if (!bloomHas(s.bf, itemKey(e.id, e.ts))) {
              const wireLine = encodeEnvelope(e);
              if (wireLine.length <= 250) peer.sendFrame(wireLine, outChan, outTgt);
            }
          }
          if (s.sKind === 'Q' && s.peerDigest !== computeDigest(envs).digest) {
            peer.sendFrame(peer.makeSummary('A', chan === 'GUILD' ? sender : ''), outChan, outTgt);
          }
          return;
        }
        if (line.startsWith('W\t')) {
          const w = parseV1Pull(line);
          if (!w) return;
          if (chan === 'GUILD' && w.addr !== fullName) return;
          const outChan = chan === 'WHISPER' ? 'WHISPER' : 'GUILD';
          const outTgt = chan === 'WHISPER' ? sender : '';
          for (const id of w.list.split(',').filter(Boolean)) {
            const e = envs.get(id);
            if (e) {
              const wireLine = encodeEnvelope(e);
              if (wireLine.length <= 250) peer.sendFrame(wireLine, outChan, outTgt);
            }
          }
          return;
        }
        if (line.startsWith('E\t')) {
          const env = parseV1EnvelopeFrame(line);
          if (!env) return;
          const id = makeEnvId(env.kind, env.author, env.kid, env.ts, env.wire);
          const parsed = parseV1Body(env.kind, env.wire);
          if (!parsed) {
            // Pre-Step-1 Store.lua:1041 negative-caches P/D on parsePayload failure
            if (env.kind !== 'V') rej.add(itemKey(id, env.ts));
            return;
          }
          if ((env.kind === 'P' || env.kind === 'R') && !verifyPoW(envStem(env.kind, env.author, env.kid, env.ts, env.wire), env.pow, 6)) return;
          if (!verify(env.pub, envSignString(scopeTag, env.kind, env.author, env.kid, env.ts, env.pow, env.wire), env.sig)) return;
          const prev = envs.get(id);
          if (prev && !(env.kind === 'V' && env.ts > prev.ts)) return;
          envs.set(id, { id, ...env, data: parsed });
        }
      },
    };
    return peer;
  }

  return {
    b64Encode, b64Decode, encodeInt, decodeInt, esc, unesc,
    b64ToWire, b64FromWire, hexToWire, hexFromWire,
    sha256Raw, hashId, keyId, genKeyPair, sign, verify,
    mintPoW, verifyPoW, envStem, envSignString, makeEnvId, itemKey,
    parseV1Beacon, parseV1Summary, parseV1Pull, parseV1EnvelopeFrame, parseV1Body,
    computeDigest, encodeEnvelope, bloomHas, buildBloom, createStrictV1Peer,
  };
})();

// ============================================================================
// Self-Contained Opaque-Box Conformance World (createConformanceWorld)
// ============================================================================

function createConformanceWorld(isSuite = false) {
  const nodes = new Map();
  const byBnetId = new Map();
  const v1Peers = new Map();
  const wireLog = [];
  const bnetLog = [];
  let nextBnetId = 1000;

  const world = {
    nodes,
    byBnetId,
    v1Peers,
    wireLog,
    bnetLog,

    clockNow() {
      for (const n of nodes.values()) {
        return Number(n.exec('return GetServerTime()'));
      }
      return 1700000100;
    },

    close() {
      for (const n of nodes.values()) n.vm.close();
      nodes.clear();
      byBnetId.clear();
      v1Peers.clear();
    },

    attachStrictV1Peer(name, opts = {}) {
      const vp = V1Ref.createStrictV1Peer(world, name, opts);
      v1Peers.set(name, vp);
      return vp;
    },

    addNode(name, opts = {}) {
      const vm = testRt.acquireVM();
      const gameAccountID = ++nextBnetId;
      const node = {
        name,
        realm: opts.realm !== undefined ? opts.realm : 'Forever',
        ruleset: opts.ruleset || 'N',
        region: opts.region || 1,
        guild: opts.guild !== undefined ? opts.guild : null,
        faction: opts.faction || 'Alliance',
        party: opts.party || null,
        raid: opts.raid || false,
        inInstance: opts.inInstance || false,
        online: opts.online !== undefined ? opts.online : true,
        gameAccountID,
        vm,
        L: vm.L,
        bnetMode: opts.bnetMode || 'numeric', // 'numeric' | 'legacy' | 'none'
        bnetResultQueue: [],
        bnetHandler: null,
        sendResultByChan: {},
      };

      const exec = (code, chunkName = '=exec') => vm.exec(code, chunkName);
      node.exec = exec;
      node.json = (expr) => JSON.parse(exec(`return __json(${expr})`));

      // Host C_ChatInfo.SendAddonMessage
      vm.setGlobalFn('__hostSendAddon', (a) => {
        const prefix = a.str(1);
        const text = a.latin1(2);
        const chatType = a.str(3);
        const target = a.isString(4) ? a.str(4) : '';
        const atMono = Number(exec('return __mock.t'));
        const fullSender = node.realm ? `${name} ${node.realm}` : name;

        if (text.length > 255) {
          throw new Error(`Frame > 255 bytes (${text.length}B): ${text.slice(0, 40)}`);
        }
        if (text.includes('\0')) {
          throw new Error(`NUL byte on wire: ${JSON.stringify(text)}`);
        }

        const chanForced = node.sendResultByChan[chatType];
        const forcedRes = chanForced !== undefined ? Number(chanForced) : Number(exec('return __node.sendResult or 0'));
        wireLog.push({ from: fullSender, prefix, text, chatType, target, atMono, result: forcedRes });

        if (forcedRes !== 0) {
          a.retInt(forcedRes);
          return;
        }
        if (!node.online) {
          a.retInt(9);
          return;
        }

        if (chatType === 'WHISPER') {
          const shortTarget = target.replace(/ .*$/, '');
          const dest = nodes.get(shortTarget);
          const v1Dest = v1Peers.get(shortTarget);
          if (v1Dest && v1Dest.online && v1Dest.faction === node.faction) {
            v1Dest.receive(prefix, text, 'WHISPER', fullSender);
          } else if (!dest || !dest.online || dest.faction !== node.faction) {
            node.deliverSystem(`No player named '${target}' is currently playing.`);
          } else {
            dest.deliverAddon(prefix, text, 'WHISPER', fullSender);
          }
        } else if (chatType === 'GUILD') {
          if (!node.guild) {
            a.retInt(9);
            return;
          }
          for (const peer of nodes.values()) {
            if (peer.online && peer.guild === node.guild && peer.faction === node.faction) {
              peer.deliverAddon(prefix, text, 'GUILD', fullSender);
            }
          }
          for (const vp of v1Peers.values()) {
            if (vp.online && vp.guild === node.guild && vp.faction === node.faction) {
              vp.receive(prefix, text, 'GUILD', fullSender);
            }
          }
        } else if (chatType === 'YELL' || chatType === 'SAY') {
          a.retInt(4);
          return;
        } else if (chatType === 'PARTY' || chatType === 'RAID') {
          for (const peer of nodes.values()) {
            if (peer.online && peer.party && peer.party === node.party) {
              peer.deliverAddon(prefix, text, chatType, fullSender);
            }
          }
        }
        a.retInt(0);
      });

      // Host BNet SendGameData / BNSendGameData bridge
      vm.setGlobalFn('__hostBNetSend', (a) => {
        const targetGid = a.int(1);
        const prefix = a.str(2);
        const text = a.latin1(3);
        const atMono = Number(exec('return __mock.t'));

        if (text.length > 4078) {
          throw new Error(`BNet frame > 4078B (${text.length})`);
        }
        if (text.includes('\0')) {
          throw new Error(`NUL byte on BNET wire: ${JSON.stringify(text)}`);
        }

        let action;
        if (node.bnetHandler) {
          action = node.bnetHandler(targetGid, prefix, text);
        } else if (node.bnetResultQueue.length > 0) {
          action = node.bnetResultQueue.shift();
        }

        if (action && typeof action === 'object' && action.throw) {
          bnetLog.push({ from: name, targetGid, prefix, text, atMono, result: 'throw:' + action.throw, delivered: false });
          a.retBool(false);
          a.retStr(String(action.throw));
          return;
        }

        const dest = byBnetId.get(targetGid);
        if (node.bnetMode === 'legacy') {
          const resBool = action !== undefined ? Boolean(action) : Boolean(dest && dest.online);
          bnetLog.push({ from: name, targetGid, prefix, text, atMono, result: resBool, delivered: resBool && Boolean(dest && dest.online) });
          if (resBool && dest && dest.online) {
            dest.vm.fire('BN_CHAT_MSG_ADDON', prefix, text, 'WHISPER', node.gameAccountID);
          }
          a.retBool(true);
          a.retBool(resBool);
          return;
        }

        const resCode = action !== undefined ? Number(action) : (dest && dest.online ? 0 : 12);
        const delivered = resCode === 0 && Boolean(dest && dest.online);
        bnetLog.push({ from: name, targetGid, prefix, text, atMono, result: resCode, delivered });
        if (delivered) {
          dest.vm.fire('BN_CHAT_MSG_ADDON', prefix, text, 'WHISPER', node.gameAccountID);
        }
        a.retBool(true);
        a.retInt(resCode);
      });

      // Host SHA-256 (raw bytes safe)
      vm.setGlobalFn('__fastShaRaw', (a) => {
        const raw = a.isString(1) ? a.bytes(1) : Buffer.alloc(0);
        a.retBytes(crypto.createHash('sha256').update(raw).digest());
      });

      exec(harness.readWowMock(), '@wow-mock.lua');
      exec('math.randomseed(' + (harness.TEST_SEED + nodes.size * 7919) + ')', '=seed');

      exec(`
        local enc
        enc = function(v, out)
          local t = type(v)
          if v == nil then out[#out + 1] = "null"
          elseif t == "boolean" then out[#out + 1] = tostring(v)
          elseif t == "number" then
            if v ~= v or v == math.huge or v == -math.huge then out[#out + 1] = "null"
            else out[#out + 1] = string.format("%.17g", v) end
          elseif t == "string" then out[#out + 1] = '"' .. v:gsub('[%c"\\\\\\128-\\255]', function(c) return string.format("\\\\u%04x", c:byte()) end) .. '"'
          elseif t == "table" then
            local n = #v
            local isArr = n > 0 or next(v) == nil
            if isArr then for k in pairs(v) do if type(k) ~= "number" or k < 1 or k > n or k % 1 ~= 0 then isArr = false break end end end
            if isArr then
              out[#out + 1] = "["
              for i = 1, n do if i > 1 then out[#out + 1] = "," end enc(v[i], out) end
              out[#out + 1] = "]"
            else
              out[#out + 1] = "{"
              local first = true
              for k, val in pairs(v) do
                if (type(k) == "string" or type(k) == "number") and type(val) ~= "function" then
                  if not first then out[#out + 1] = "," end
                  first = false
                  out[#out + 1] = string.format("%q", tostring(k)) .. ":"
                  enc(val, out)
                end
              end
              out[#out + 1] = "}"
            end
          else out[#out + 1] = "null" end
        end
        function __json(v) local out = {}; enc(v, out); return table.concat(out) end
        function __fastSha(m) return __fastShaRaw(tostring(m or "")) end

        __node = {
          name = ${JSON.stringify(name)},
          realm = ${JSON.stringify(node.realm)},
          ruleset = ${JSON.stringify(node.ruleset)},
          region = ${Number(node.region)},
          guild = ${JSON.stringify(node.guild)},
          combat = false,
          encounter = false,
          chatLockdown = false,
          inInstance = ${Boolean(node.inInstance)},
          raid = ${Boolean(node.raid)},
          party = ${Boolean(node.party)},
          serverTimeOffset = nil,
          profMs = 0,
          profStep = 0,
          sendResult = 0,
          secretChecks = 0,
          secretTags = {},
          guildRoster = {},
          charFriends = {},
          bnetFriends = {},
          bnetById = {},
          ignored = {},
          sysLog = {},
          filters = {},
        }

        function GetServerTime()
          if __node.serverTimeOffset ~= nil then
            return math.floor(__mock.t + __node.serverTimeOffset)
          end
          return math.floor(__mock.t) + 1700000000
        end

        local secretMt = {
          __eq = function() error("secret value compared") end,
          __lt = function() error("secret value ordered") end,
          __le = function() error("secret value ordered") end,
          __concat = function() error("secret value concatenated") end,
        }
        function __makeSecret(v, tag)
          return setmetatable({ __secret = true, __val = v, __tag = tag }, secretMt)
        end

        ERR_CHAT_PLAYER_NOT_FOUND_S = "No player named '%s' is currently playing."
        BNET_CLIENT_WOW = "WoW"
        function UnitName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function UnitFullName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function GetRealmName() return "" end
        __RULESET = __node.ruleset
        __REGION = __node.region
        Enum = Enum or {}
        Enum.GameRule = Enum.GameRule or { PvPRuleset = 213, RPRuleset = 214, HardcoreRuleset = 10 }
        Enum.SendAddonMessageResult = Enum.SendAddonMessageResult or {
          Success = 0, InvalidPrefix = 1, InvalidMessage = 2, AddonMessageThrottle = 3,
          InvalidChatType = 4, NotInGroup = 5, TargetRequired = 6, InvalidChannel = 7,
          ChannelThrottle = 8, GeneralError = 9, NotInGuild = 10, AddOnMessageLockdown = 11,
          TargetOffline = 12,
        }
        C_GameRules = { IsGameRuleActive = function(rule)
          local r = __RULESET or "N"
          if rule == Enum.GameRule.PvPRuleset then return r == "P" or r == "Q" end
          if rule == Enum.GameRule.RPRuleset then return r == "R" or r == "Q" end
          if rule == Enum.GameRule.HardcoreRuleset then return r == "H" end
          return false
        end }
        function GetCurrentRegion() return __REGION or 1 end
        function IsInGuild() return __node.guild ~= nil end
        function IsInRaid() return __node.raid == true end
        function IsInGroup() return __node.raid == true or __node.party == true end
        function IsInInstance() return __node.inInstance == true end
        function InCombatLockdown() return __node.combat end
        function IsEncounterInProgress() return __node.encounter end
        function issecretvalue(v)
          __node.secretChecks = __node.secretChecks + 1
          if type(v) == "table" and v.__secret == true then
            if v.__tag then __node.secretTags[v.__tag] = true end
            return true
          end
          return false
        end
        function debugprofilestop()
          __node.profMs = __node.profMs + (__node.profStep or 0)
          return __node.profMs
        end
        function GetNumGuildMembers() return #__node.guildRoster end
        function GetGuildRosterInfo(i)
          local e = __node.guildRoster[i]
          if not e then return nil end
          return e.name, "Member", 1, 60, "Warrior", "Stormwind", "", "", e.online, 0, "WARRIOR"
        end
        function BNGetNumFriends() return #__node.bnetFriends end
        local function __callBNetSend(gid, prefix, text)
          local okFlag, val = __hostBNetSend(gid, prefix, text)
          if not okFlag then error(val) end
          return val
        end
        C_BattleNet = {
          GetFriendAccountInfo = function(i) return __node.bnetFriends[i] end,
          GetFriendNumGameAccounts = function(i)
            local f = __node.bnetFriends[i]
            return (f and f.gameAccounts and #f.gameAccounts) or (f and f.gameAccountInfo and 1) or 0
          end,
          GetFriendGameAccountInfo = function(i, j)
            local f = __node.bnetFriends[i]
            if not f then return nil end
            if f.gameAccounts then return f.gameAccounts[j] end
            if j == 1 then return f.gameAccountInfo end
            return nil
          end,
          GetGameAccountInfoByID = function(id) return __node.bnetById[id] end,
          SendGameData = function(gid, prefix, text) return __callBNetSend(gid, prefix, text) end,
        }
        function BNSendGameData(gid, prefix, text) return __callBNetSend(gid, prefix, text) end
        C_FriendList = {
          ShowFriends = function() end,
          GetNumFriends = function() return #__node.charFriends end,
          GetFriendInfoByIndex = function(i) return __node.charFriends[i] end,
          GetFriendInfo = function(who)
            for i = 1, #__node.charFriends do
              local f = __node.charFriends[i]
              if f.name == who then return f end
            end
            return nil
          end,
          IsIgnored = function(who) return __node.ignored[who] == true end,
        }
        function ChatFrame_AddMessageEventFilter(ev, fn)
          __node.filters[ev] = __node.filters[ev] or {}
          table.insert(__node.filters[ev], fn)
        end
        function __deliverSys(msg)
          for _, fn in ipairs(__node.filters["CHAT_MSG_SYSTEM"] or {}) do
            if fn(DEFAULT_CHAT_FRAME, "CHAT_MSG_SYSTEM", msg) then return end
          end
          table.insert(__node.sysLog, msg)
        end
        C_ChatInfo = {
          RegisterAddonMessagePrefix = function() return true end,
          SendAddonMessage = function(p, t, c, tgt) return __hostSendAddon(p, t, c or "GUILD", tgt or "") end,
          InChatMessagingLockdown = function() return __node.chatLockdown == true end,
        }
      `, '=node-setup');

      if (node.bnetMode === 'legacy') {
        exec('C_BattleNet.SendGameData = nil');
      } else if (node.bnetMode === 'none') {
        exec('C_BattleNet.SendGameData = nil; BNSendGameData = nil');
      }

      if (opts.preSeedLua) {
        exec(opts.preSeedLua, '=preseed');
      }

      for (const f of AZNET_FILES) {
        exec(harness.readAddonFile(f), '@AzNet/' + f);
      }

      if (opts.fastSha) {
        exec('AzNet.Crypto.SHA256Raw = __fastSha');
      }

      if (opts.fastSig) {
        exec(`
          local A, C = AzNet, AzNet.Crypto
          function C.GenerateKeyPair(extra)
            local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
            local pub = C.HashId("pub:" .. priv, 32)
            return priv, pub, C.KeyId(pub)
          end
          function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
          function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
          function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
          function C.MintPoW() return "A" end
          function C.VerifyPoW() return true end
          if AzNetDB and AzNetDB.identity then AzNetDB.identity = {} end
          if AzNetDB and AzNetDB.realms then
            for _, r in pairs(AzNetDB.realms) do r.certs = {} end
          end
        `);
      }

      if (!opts.realBudget) {
        exec('local W = AzNet.Wire; W.RATE_BYTES_PER_SEC = 600; W.BURST_BYTES = 1200; W.MSG_BURST = 10; W.MSG_PER_SEC = 10; W.WHISPER_TARGETS_PER_MIN = 50; W.PACK = false');
      }
      exec('AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false');

      node.login = () => exec('__fire("PLAYER_LOGIN")');
      if (!opts.skipLogin) {
        node.login();
      }

      node.setTime = (t) => exec(`__mock.t = ${Number(t)}`);
      node.advanceTime = (dt) => exec(`__mock.t = __mock.t + ${Number(dt)}`);
      node.setServerTime = (ts) => exec(`__node.serverTimeOffset = ${Number(ts)} - __mock.t`);
      node.tick = (dt = 0.25, steps = 4) => exec(`for _ = 1, ${steps} do __tick(${dt}) end`);
      node.fire = (ev, ...args) => vm.fire(ev, ...args);
      node.deliverAddon = (prefix, text, chan, sender) => vm.fire('CHAT_MSG_ADDON', prefix, text, chan, sender);
      node.deliverBnet = (prefix, text, senderGid) => vm.fire('BN_CHAT_MSG_ADDON', prefix, text, 'WHISPER', senderGid);
      node.deliverSystem = (msg) => exec(`__deliverSys(${JSON.stringify(msg)})`);
      node.setCombat = (on) => exec(`__node.combat = ${Boolean(on)}`);
      node.setEncounter = (on) => exec(`__node.encounter = ${Boolean(on)}`);
      node.setChatLockdown = (on) => exec(`__node.chatLockdown = ${Boolean(on)}`);
      node.setProfStep = (ms) => exec(`__node.profStep = ${Number(ms)}`);
      node.setSendResult = (code, chan = null) => {
        if (chan) node.sendResultByChan[chan] = code;
        else exec(`__node.sendResult = ${Number(code)}`);
      };
      node.setBnetQueue = (arr) => { node.bnetResultQueue = [...arr]; };

      nodes.set(name, node);
      byBnetId.set(gameAccountID, node);
      world.syncGuildRosters();
      return node;
    },

    syncGuildRosters() {
      for (const n of nodes.values()) {
        if (!n.guild) {
          n.exec('__node.guildRoster = {}');
          continue;
        }
        const entries = [];
        for (const peer of nodes.values()) {
          if (peer.guild === n.guild && peer.faction === n.faction) {
            const full = peer.realm ? `${peer.name} ${peer.realm}` : peer.name;
            entries.push(`{ name = ${JSON.stringify(full)}, online = ${Boolean(peer.online)} }`);
          }
        }
        n.exec(`__node.guildRoster = { ${entries.join(', ')} }`);
      }
    },

    linkBnet(a, b) {
      for (const [src, dst] of [[a, b], [b, a]]) {
        const full = dst.realm ? `${dst.name} ${dst.realm}` : dst.name;
        src.exec(`
          local entry = {
            gameAccountInfo = {
              gameAccountID = ${dst.gameAccountID},
              characterName = ${JSON.stringify(full)},
              realmName = "",
              clientProgram = "WoW",
              isOnline = true,
            },
          }
          table.insert(__node.bnetFriends, entry)
          __node.bnetById[${dst.gameAccountID}] = entry.gameAccountInfo
        `);
      }
    },

    linkCharFriend(a, b) {
      for (const [src, dst] of [[a, b], [b, a]]) {
        const full = dst.realm ? `${dst.name} ${dst.realm}` : dst.name;
        src.exec(`table.insert(__node.charFriends, { name = ${JSON.stringify(full)}, connected = true, mobile = false })`);
      }
    },

    tickAll(rounds = 8, dt = 0.25) {
      for (let r = 0; r < rounds; r++) {
        for (const n of nodes.values()) {
          if (n.online) n.exec(`__tick(${dt})`);
        }
      }
    },
  };

  (isSuite ? suiteWorlds : testWorlds).push(world);
  return world;
}

/**
 * Helper to craft a signed envelope inside a Lua node with custom bodyWire (e.g. trailing C1 tab fields)
 * using the node's own Store + Crypto implementations (works with both real Crypto and fastSig).
 */
function craftSignedEnvelopeLua(node, { kind, bodyWire, ts, idRecExpr = 'AzNet.Store.EnsureIdentity()' }) {
  return node.json(`(function()
    local S, C = AzNet.Store, AzNet.Crypto
    local id = ${idRecExpr}
    local now = ${ts !== undefined ? Number(ts) : 'AzNet.Now()'}
    local bw = ${luaStr(bodyWire)}
    local stem = S.EnvStem(${JSON.stringify(kind)}, id.author, id.kid, now, bw)
    local pow = (${JSON.stringify(kind)} == "P" or ${JSON.stringify(kind)} == "R") and C.MintPoW(stem, S.POW_POST_BITS) or "A"
    local sig = C.Sign(id.priv, id.pub, S.EnvSignString(${JSON.stringify(kind)}, id.author, id.kid, now, pow, bw))
    local eid = S.MakeEnvId(${JSON.stringify(kind)}, id.author, id.kid, now, bw)
    local env = { kind = ${JSON.stringify(kind)}, author = id.author, kid = id.kid, pub = id.pub, ts = now, pow = pow, sig = sig, wire = bw }
    local frame = AzNet.Wire.EncodeEnvelope(env)
    return { id = eid, ts = now, frame = frame, env = env }
  end)()`);
}

function getFailureKeys(node) {
  return node.json(`(function() local k = {} for key in pairs(AzNet.failures) do k[#k + 1] = key end return k end)()`);
}

function unpackWirePayloads(text) {
  if (typeof text !== 'string') return [];
  if (!text.startsWith('M\t')) return [text];
  const parts = [];
  let pos = 1;
  while (pos < text.length) {
    if (text[pos] !== '\t') break;
    const colon = text.indexOf(':', pos + 1);
    if (colon < 0) break;
    const len = Number(text.slice(pos + 1, colon));
    if (!Number.isInteger(len) || len < 1 || colon + 1 + len > text.length) break;
    parts.push(text.slice(colon + 1, colon + 1 + len));
    pos = colon + 1 + len;
  }
  return parts;
}

function countWirePayloads(log, pred) {
  let n = 0;
  for (const f of log) {
    for (const p of unpackWirePayloads(f.text)) {
      if (pred(f, p)) n++;
    }
  }
  return n;
}

// ============================================================================
// TIER 1 — FEATURE COVERAGE (62 tests across F1–F12)
// ============================================================================

describe('Tier 1 — F1: C1 Must-Ignore Trailing Tab Fields (6 tests)', () => {
  test('F1-T1-1: B beacon with trailing fields accepted and updates Peers()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    const baseB = bob.exec('return AzNet.Sync.MakeBeacon()');
    const extB = `${baseB}\tf1\tfeat99`;

    alice.deliverAddon('AzNet1', extB, 'GUILD', 'Bob Forever');
    const peers = alice.json('AzNet.Peers()');
    const bobPeer = peers.find(p => p.name === 'Bob Forever');
    assert.ok(bobPeer, 'Extended B beacon must register peer in Peers()');
    assert.equal(bobPeer.kid, bobId.kid);
    assert.equal(bobPeer.online, true);
    assert.deepEqual(getFailureKeys(alice), []);
  });

  test('F1-T1-2: S summary (Q & A) with trailing fields triggers normal sync', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    bob.online = false;
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "S Ext", body = "Body" }))');
    bob.online = true;
    assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)}) == nil`), true, 'Bob must not hold p1 before extended S\\tQ');
    w.wireLog.length = 0;

    // Bob sends S\tQ with two extra trailing fields
    const baseSQ = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0, "Alice Forever")');
    const extSQ = `${baseSQ}\textraS1\textraS2`;
    alice.deliverAddon('AzNet1', extSQ, 'GUILD', 'Bob Forever');
    alice.tick(0.25, 6);

    const sentE = w.wireLog.some(f => f.from === 'Alice Forever' && f.text.startsWith('E\t'));
    assert.equal(sentE, true, 'Alice must parse extended S\\tQ and transmit missing E frame');
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'Bob must receive post after extended S\\tQ');

    // Bob also accepts an extended S\tA cleanly
    const baseSA = alice.exec('return AzNet.Sync.MakeSummary("A", 0, 0, "Bob Forever")');
    bob.deliverAddon('AzNet1', `${baseSA}\textraA1`, 'GUILD', 'Alice Forever');
    assert.deepEqual(getFailureKeys(bob), []);
  });

  test('F1-T1-3: W pull request with trailing fields serves missing item (GUILD & WHISPER)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });

    // Keep Bob offline during PublishPost so Bob does NOT pre-receive p1/p2 via GUILD broadcast
    bob.online = false;
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Pull", body = "Item" }))');
    const p2 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Pull2", body = "Item2" }))');
    bob.online = true;
    assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)}) == nil`), true, 'Bob must not hold p1 before GUILD W');
    assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(p2.id)}) == nil`), true, 'Bob must not hold p2 before WHISPER W');

    w.wireLog.length = 0;
    alice.deliverAddon('AzNet1', `W\t${p1.id}\tAlice Forever\textraW1\textraW2`, 'GUILD', 'Bob Forever');
    alice.tick(0.25, 6);
    assert.equal(
      w.wireLog.some(f => f.from === 'Alice Forever' && unpackWirePayloads(f.text).some(p => p.startsWith('E\tP\t'))),
      true,
      'Alice must transmit E\\tP\\t in response to extended GUILD W',
    );
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'GUILD W with trailing fields must serve missing item');

    w.wireLog.length = 0;
    alice.deliverAddon('AzNet1', `W\t${p2.id}\t\textraW1`, 'WHISPER', 'Bob Forever');
    alice.tick(0.25, 6);
    assert.equal(
      w.wireLog.some(f => f.from === 'Alice Forever' && f.chatType === 'WHISPER' && unpackWirePayloads(f.text).some(p => p.startsWith('E\tP\t'))),
      true,
      'Alice must transmit E\\tP\\t in response to extended WHISPER W',
    );
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p2.id)})`), 'WHISPER W with empty addressee + trailing fields must serve missing item');
  });

  test('F1-T1-4: P envelope with trailing fields accepted, preserved, and relayed verbatim', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const carol = w.addNode('Carol', { guild: 'G2' });
    w.linkCharFriend(bob, carol);

    const crafted = craftSignedEnvelopeLua(alice, {
      kind: 'P',
      bodyWire: 'scrolls\ttavern\tExt Title\tExt Body\tquest,rp\text1\text2',
    });
    bob.deliverAddon('AzNet1', crafted.frame, 'GUILD', 'Alice Forever');

    const post = bob.json(`AzNet.GetPost(${JSON.stringify(crafted.id)})`);
    assert.ok(post, 'Extended P envelope must be accepted and stored');
    assert.equal(post.title, 'Ext Title');
    assert.equal(post.body, 'Ext Body');
    assert.deepEqual(post.tags, ['quest', 'rp']);
    assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(crafted.id)}, ${crafted.ts})`), false);

    // Relay from Bob -> Carol via Sync
    bob.tick(0.5, 4);
    carol.tick(0.5, 4);
    bob.exec('AzNet.SyncNow()');
    w.tickAll(16, 0.5);

    const carolPost = carol.json(`AzNet.GetPost(${JSON.stringify(crafted.id)})`);
    assert.ok(carolPost, 'Carol must receive relayed extended P with intact raw env.wire');
    assert.equal(carol.exec(`return AzNet.Store.RawEnvelope(${JSON.stringify(crafted.id)}).wire`), crafted.env.wire);
    assert.equal(bob.json('AzNet.Store.Digest()'), carol.json('AzNet.Store.Digest()'));
  });

  test('F1-T1-5: R envelope with trailing fields ignores extras in body', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Root", body = "RootBody" }))');
    w.tickAll(6, 0.25);

    const crafted = craftSignedEnvelopeLua(alice, {
      kind: 'R',
      bodyWire: `scrolls\t${p1.id}\t${p1.id}\tHello reply\textra_r1\textra_r2`,
    });
    bob.deliverAddon('AzNet1', crafted.frame, 'GUILD', 'Alice Forever');

    const reply = bob.json(`AzNet.GetReply(${JSON.stringify(crafted.id)})`);
    assert.ok(reply, 'Extended R envelope must be accepted');
    assert.equal(reply.body, 'Hello reply', 'Trailing C1 fields must NOT be appended into R.body');
    assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(crafted.id)}, ${crafted.ts})`), false);
    const thread = bob.json(`AzNet.GetThread(${JSON.stringify(p1.id)})`);
    assert.equal(thread.comments.length, 1);
    assert.equal(thread.comments[0].body, 'Hello reply');
  });

  test('F1-T1-6: V and D envelopes with trailing fields accepted and never neg-cached', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Target", body = "Body" }))');
    w.tickAll(6, 0.25);

    const extV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1\tscrolls\textV` });
    bob.deliverAddon('AzNet1', extV.frame, 'GUILD', 'Alice Forever');
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 1);
    assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(extV.id)}, ${extV.ts})`), false);

    const extD = craftSignedEnvelopeLua(alice, { kind: 'D', bodyWire: `${p1.id}\tscrolls\t1700000000` });
    bob.deliverAddon('AzNet1', extD.frame, 'GUILD', 'Alice Forever');
    assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)}) == nil`), true);
    assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(extD.id)}, ${extD.ts})`), false);
  });
});

describe('Tier 1 — F2: BNET Numeric Enum & Conservative Bucket (5 tests)', () => {
  test('F2-T1-1: C_BattleNet.SendGameData returning 0 succeeds cleanly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);

    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "BNet0", body = "Hi Horde" }))');
    w.tickAll(12, 0.5);

    const stats = alice.json('AzNet.Wire.stats');
    assert.ok(stats.framesSent >= 1);
    assert.equal(stats.throttledOut, 0);
    assert.equal(stats.sendErrors, 0);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'Bob must receive post via BN_CHAT_MSG_ADDON');
  });

  test('F2-T1-2: Legacy BNSendGameData boolean true compatibility', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', bnetMode: 'legacy', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);

    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "LegacyBN", body = "Hello" }))');
    w.tickAll(12, 0.5);

    const stats = alice.json('AzNet.Wire.stats');
    assert.ok(stats.framesSent >= 1);
    assert.equal(stats.throttledOut, 0);
    assert.equal(stats.sendErrors, 0);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`));
  });

  test('F2-T1-3: Numeric 3 (AddonMessageThrottle) pauses and retries without dropping item', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);
    alice.setBnetQueue([3, 3]);

    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Retry3", body = "Do not drop" }))');
    const st1 = alice.json('AzNet.Wire.stats');
    const q1 = alice.json('AzNet.Wire.QueueDepth()');
    assert.ok(st1.throttledOut >= 1, 'Numeric 3 must increment throttledOut');
    assert.equal(st1.sendErrors, 0, 'Numeric 3 must NOT increment sendErrors');
    assert.equal(st1.framesSent, 0, 'Throttled attempt must NOT count as framesSent');
    assert.ok(q1 > 0, 'Throttled item must remain queued');

    alice.advanceTime(10);
    w.tickAll(20, 0.5);
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'Retried item must deliver after throttle clears');
  });

  test('F2-T1-4: Numeric 8 (ChannelThrottle) pauses and retries without dropping item', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);
    alice.setBnetQueue([8, 8]);

    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Retry8", body = "ChannelThrottle" }))');
    const st1 = alice.json('AzNet.Wire.stats');
    assert.ok(st1.throttledOut >= 1, 'Numeric 8 must increment throttledOut');
    assert.equal(st1.sendErrors, 0);
    assert.equal(st1.framesSent, 0);

    alice.advanceTime(10);
    w.tickAll(20, 0.5);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`));
  });

  test('F2-T1-5: Conservative BNET message bucket paces burst and drains over time', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', fastSig: true, realBudget: true });
    w.linkBnet(alice, bob);
    alice.exec('AzNet.DB().cfg.friendBridge = false');

    // Queue 15 small (~14B) BNET frames with W.PACK = false so byte bucket allows >= 14 frames in 2s;
    // only a conservative BNET message bucket caps the 2s burst at <= 6.
    alice.exec(`
      local W = AzNet.Wire
      W.PACK = false
      for i = 1, 15 do
        local payload = "B\\t1N1\\tsmall_" .. string.format("%02d", i)
        assert(#payload <= 24)
        W.Enqueue(payload, "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_burst_" .. i)
      end
      W.Flush()
    `);
    for (let s = 0; s < 4; s++) {
      alice.tick(0.5, 1); // 2s burst window
    }
    const burstSent = w.bnetLog.length;
    assert.ok(burstSent >= 1 && burstSent <= 6, `Expected conservative BNET burst <= 6 over 2s, got ${burstSent}`);

    for (let s = 0; s < 160; s++) {
      alice.tick(0.5, 1); // 80s drain (3 + 80*0.19 = 18.2 >= 15)
    }
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0, 'All 15 queued BNET frames must drain within 80s');
    assert.equal(w.bnetLog.length, 15);
  });
});

describe('Tier 1 — F3: Stale V Queueing & Relay Cancellation (5 tests)', () => {
  test('F3-T1-1: Newer V replaces older queued V in-place before flush', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "VoteT", body = "B" }))');
    w.tickAll(8, 0.25);

    alice.setCombat(true);
    alice.setServerTime(1700000010);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    alice.setServerTime(1700000011);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);

    w.wireLog.length = 0;
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);

    const aliceGuildVs = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && f.chatType === 'GUILD' && p.startsWith('E\tV\t'));
    assert.equal(aliceGuildVs, 1, 'Expected only 1 coalesced V frame on GUILD, not 2');
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('F3-T1-2: Stale inbound V on GUILD does NOT cancel newer queued V', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "StaleNoCancel", body = "B" }))');
    w.tickAll(8, 0.25);

    // Craft older V(ts=1700000012, +1) from Alice's key before Alice votes -1 at ts=1700000015
    const staleV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: 1700000012 });
    alice.setCombat(true);
    alice.setServerTime(1700000015);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);

    // Deliver stale V on GUILD while Alice is in lockdown (still queued)
    alice.setCombat(false);
    // Inject stale V directly before Flush runs: use ReceiveFrame while queued
    alice.setCombat(true);
    bob.deliverAddon('AzNet1', staleV.frame, 'GUILD', 'Alice Forever'); // ensure bob holds stale
    alice.deliverAddon('AzNet1', staleV.frame, 'GUILD', 'Bob Forever');
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');

    w.wireLog.length = 0;
    w.tickAll(45, 0.25);

    const sentNewV = w.wireLog.some(f => f.from === 'Alice Forever' && f.chatType === 'GUILD' && f.text.includes('\t'));
    assert.equal(sentNewV, true, 'Alice must still transmit her newer V(ts=1700000015, -1)');
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('F3-T1-3: Newer inbound V on GUILD DOES cancel older queued V', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "NewCancelsOld", body = "B" }))');
    w.tickAll(8, 0.25);

    const newerV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: 1700001005 });

    alice.setCombat(true);
    alice.setServerTime(1700001002);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    const beforeEcho = alice.json('AzNet.Wire.stats.suppressedEcho');

    // Exit combat just long enough to process inbound echo before outbound jitter expires
    alice.setCombat(false);
    alice.deliverAddon('AzNet1', newerV.frame, 'GUILD', 'Bob Forever');
    const afterEcho = alice.json('AzNet.Wire.stats.suppressedEcho');

    w.wireLog.length = 0;
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);

    assert.ok(afterEcho > beforeEcho, 'Newer inbound V must cancel older queued V (suppressedEcho++)');
    const aliceVs = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && f.chatType === 'GUILD' && p.startsWith('E\tV\t'));
    assert.equal(aliceVs, 0, 'Alice must NOT transmit cancelled older V');
    assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('F3-T1-4: Stale V on GUILD does NOT cancel newer pendingGuildRelay', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const carol = w.addNode('Carol', { guild: 'G2', realBudget: true });
    w.linkCharFriend(alice, carol);

    // Ensure Alice has >= 2 guild crowd awareness
    const dave = w.addNode('Dave', { guild: 'G1', realBudget: true });
    w.tickAll(16, 0.5);

    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "RelayStale", body = "B" }))');
    w.tickAll(12, 0.5);

    const nowTs = alice.json('AzNet.Now()');
    const staleV = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: nowTs + 5 });
    const newerV = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: nowTs + 10 });

    // Carol whispers newer V to Alice -> Alice schedules pendingGuildRelay
    alice.deliverAddon('AzNet1', newerV.frame, 'WHISPER', 'Carol Forever');
    // Immediately Bob hears/relays stale V on GUILD before Alice's relay fires
    alice.deliverAddon('AzNet1', staleV.frame, 'GUILD', 'Bob Forever');
    bob.deliverAddon('AzNet1', staleV.frame, 'GUILD', 'Dave Forever');

    w.wireLog.length = 0;
    w.tickAll(60, 0.5);

    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1, 'Alice must still relay newer V(ts+10, -1) to GUILD');
  });

  test('F3-T1-5: Newer V on GUILD DOES cancel older pendingGuildRelay', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const dave = w.addNode('Dave', { guild: 'G1', realBudget: true });
    const carol = w.addNode('Carol', { guild: 'G2', realBudget: true });
    w.linkCharFriend(alice, carol);
    w.tickAll(16, 0.5);

    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "RelayCancel", body = "B" }))');
    w.tickAll(12, 0.5);

    const nowTs = alice.json('AzNet.Now()');
    const olderV = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: nowTs + 5 });
    const newerV = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: nowTs + 10 });

    // Carol whispers older V to Alice -> pendingGuildRelay
    alice.deliverAddon('AzNet1', olderV.frame, 'WHISPER', 'Carol Forever');
    // Guildmate Bob broadcasts newer V on GUILD
    alice.deliverAddon('AzNet1', newerV.frame, 'GUILD', 'Bob Forever');

    w.wireLog.length = 0;
    w.tickAll(40, 0.5);

    const aliceRelayedOlder = w.wireLog.some(f => f.from === 'Alice Forever' && f.chatType === 'GUILD' && f.text === olderV.frame);
    assert.equal(aliceRelayedOlder, false, 'Newer V on GUILD must cancel older pendingGuildRelay');
  });
});

describe('Tier 1 — F4: Deterministic Same-Second V Tiebreak (5 tests)', () => {
  test('F4-T1-1: Opposite arrival orders (+1/-1 vs -1/+1 at ts=T) converge identically', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Tie", body = "B" }))');
    const pFrame = carol.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);
    alice.deliverAddon('AzNet1', pFrame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', pFrame, 'WHISPER', 'Carol Forever');

    const T = carol.json('AzNet.Now()') + 5;
    const vUp = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const vDown = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    alice.deliverAddon('AzNet1', vUp.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', vDown.frame, 'WHISPER', 'Carol Forever');

    bob.deliverAddon('AzNet1', vDown.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', vUp.frame, 'WHISPER', 'Carol Forever');

    assert.deepEqual(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`), bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`));
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
  });

  test('F4-T1-2: Opposite arrival orders (0 vs +1 and 0 vs -1 at ts=T) converge identically', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "T1", body = "B" }))');
    const p2 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "T2", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;

    const v1Zero = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t0`, ts: T });
    const v1Up = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    alice.deliverAddon('AzNet1', v1Zero.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v1Up.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v1Up.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v1Zero.frame, 'WHISPER', 'Carol Forever');
    assert.deepEqual(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`), bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`));

    const v2Zero = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p2.id}\t0`, ts: T });
    const v2Down = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p2.id}\t-1`, ts: T });
    alice.deliverAddon('AzNet1', v2Zero.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v2Down.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v2Down.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v2Zero.frame, 'WHISPER', 'Carol Forever');
    assert.deepEqual(alice.json(`AzNet.GetScore(${JSON.stringify(p2.id)})`), bob.json(`AzNet.GetScore(${JSON.stringify(p2.id)})`));
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
  });

  test('F4-T1-3: Same-second, same-val, different-wire/sig tiebreak converges identically', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "SigTie", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;

    // Both "1" and "+1" parse as val=1 in v1, while having distinct bodyWire and distinct sig
    const va = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const vb = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t+1`, ts: T });

    alice.deliverAddon('AzNet1', va.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', vb.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', vb.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', va.frame, 'WHISPER', 'Carol Forever');

    const sigA = alice.exec(`local e = AzNet.Store.RawEnvelope(${JSON.stringify(va.id)}); return e and e.sig or ""`);
    const sigB = bob.exec(`local e = AzNet.Store.RawEnvelope(${JSON.stringify(va.id)}); return e and e.sig or ""`);
    assert.ok(sigA.length > 0 && sigB.length > 0);
    assert.equal(sigA, sigB, 'Same-second tiebreak must select identical winning sig regardless of arrival order');
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
  });

  test('F4-T1-4: Store.ItemKey(id, ts) format preserved (id:ts unchanged)', () => {
    const w = createConformanceWorld();
    const node = w.addNode('KeyCheck');
    const k = node.exec('return AzNet.Store.ItemKey("V_abc1234567", 1700000123)');
    assert.equal(k, 'V_abc1234567:1700000123');
  });

  test('F4-T1-5: Losing same-second vote is NOT negative-cached', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "NoNeg", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;

    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    // Discover winner via Alice/Bob opposite order
    alice.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    const winnerScore = alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`);
    const winner = winnerScore === 1 ? v1 : v2;
    const loser = winnerScore === 1 ? v2 : v1;

    // On fresh node Bob: ingest winner first, then loser -> loser returns duplicate and IsRejected == false
    const resLoser = bob.json(`(function()
      local w = AzNet.Wire.DecodeEnvelope(${luaStr(winner.frame)})
      local l = AzNet.Wire.DecodeEnvelope(${luaStr(loser.frame)})
      assert(AzNet.Store.IngestEnvelope(w, "Carol Forever"))
      local ok, why = AzNet.Store.IngestEnvelope(l, "Carol Forever")
      return { ok = ok, why = why, rej = AzNet.Store.IsRejected(${JSON.stringify(winner.id)}, ${T}) }
    end)()`);
    assert.equal(resLoser.ok, false);
    assert.equal(resLoser.why, 'duplicate');
    assert.equal(resLoser.rej, false, 'Losing same-second V must NOT be negative-cached');

    // On fresh node Dave: ingest loser first, then winner -> winner succeeds!
    const dave = w.addNode('Dave');
    const resWin = dave.json(`(function()
      local w = AzNet.Wire.DecodeEnvelope(${luaStr(winner.frame)})
      local l = AzNet.Wire.DecodeEnvelope(${luaStr(loser.frame)})
      assert(AzNet.Store.IngestEnvelope(l, "Carol Forever"))
      local ok = AzNet.Store.IngestEnvelope(w, "Carol Forever")
      return { ok = ok, score = AzNet.GetScore(${JSON.stringify(p1.id)}).score }
    end)()`);
    assert.equal(resWin.ok, true);
    assert.equal(resWin.score, winnerScore);
  });
});

describe('Tier 1 — F5: Bounded Shard 0.0 S\\tQ Sync Handling (5 tests)', () => {
  test('F5-T1-1: First S\\tQ 0.0 probe from lagging peer answered normally', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    const bob = w.addNode('Bob', { fastSig: true });
    w.linkCharFriend(alice, bob);
    alice.exec(`
      __syncs = {}
      AzNet.On("sync", function(sender, n) table.insert(__syncs, { s = sender, n = n }) end)
      for i = 1, 12 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "P" .. i, body = "Body " .. i }))
      end
    `);
    const sq = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    alice.deliverAddon('AzNet1', sq, 'WHISPER', 'Bob Forever');
    for (let r = 0; r < 40; r++) {
      w.tickAll(2, 0.5);
      if (bob.json('#AzNet.QueryPosts({ app = "scrolls", limit = 50 })') === 12) break;
    }

    const syncs = alice.json('__syncs');
    assert.ok(syncs.length >= 1 && syncs[0].n > 0);
    assert.equal(bob.json('#AzNet.QueryPosts({ app = "scrolls", limit = 50 })'), 12);
  });

  test('F5-T1-2: Normal sharded sync (bits >= 1) converges 60-item store without stalling', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSha: true, fastSig: true });
    const bob = w.addNode('Bob', { fastSha: true, fastSig: true });
    w.linkCharFriend(alice, bob);
    alice.exec(`
      for i = 1, 60 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Item" .. i, body = "Body " .. i }))
      end
    `);
    for (let round = 0; round < 80; round++) {
      if (round % 10 === 0) alice.exec('AzNet.SyncNow()');
      w.tickAll(4, 0.5);
      if (bob.json('AzNet.Store.Digest()') === alice.json('AzNet.Store.Digest()')) break;
    }
    assert.equal(bob.json('AzNet.Store.Digest()'), alice.json('AzNet.Store.Digest()'));
  });

  test('F5-T1-3: Store.MissingForBloom returns accurate 6-tuple (commonDigest, remShardSum, remShardCnt)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSha: true, fastSig: true });
    const bob = w.addNode('Bob', { fastSha: true, fastSig: true });
    alice.exec(`
      local S = AzNet.Store
      for i = 1, 40 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "S" .. i, body = "B" .. i }))
      end
    `);
    // Copy first 30 envelopes into Bob via EncodeEnvelope/ReceiveFrame
    const frames = alice.json(`(function()
      local list = AzNet.QueryPosts({ app = "scrolls", sort = "new", limit = 30 })
      local out = {}
      for _, p in ipairs(list) do
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);
    for (let i = 0; i < frames.length; i++) {
      if (i > 0) bob.advanceTime(1);
      bob.deliverAddon('AzNet1', frames[i], 'WHISPER', 'Alice Forever');
    }
    assert.equal(bob.json('AzNet.Wire.stats.droppedInFlood'), 0, 'Spaced 30 P frames must not trip M10');

    const bobDig = bob.json('AzNet.Store.Digest()');
    const bf0 = bob.exec('return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("t0", 0, 0))');
    const bf2 = bob.exec('return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("t2", 0, 2))');
    const bobShard2 = bob.json('(function() local s, c = AzNet.Store.ShardDigest(0, 2) return { s = s, c = c } end)()');

    const res = alice.json(`(function()
      local bf0 = AzNet.Crypto.BloomDecode(${luaStr(bf0)})
      local m0, _, mc0, cd0, rs0, rc0 = AzNet.Store.MissingForBloom(bf0, 24, 0, 0)
      local bf2 = AzNet.Crypto.BloomDecode(${luaStr(bf2)})
      local m2, _, mc2, cd2, rs2, rc2 = AzNet.Store.MissingForBloom(bf2, 24, 0, 2)
      return { cd0 = cd0, rs2 = rs2, rc2 = rc2, mc0 = mc0 }
    end)()`);
    assert.equal(res.cd0, bobDig, 'commonDigest for shard 0.0 on subset must equal Bob Digest');
    assert.equal(res.rs2, bobShard2.s);
    assert.equal(res.rc2, bobShard2.c);
    assert.equal(res.mc0, 10);
  });

  test('F5-T1-4: Honest peer recovers normally after cooldown expires', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    const mallory = w.addNode('Mallory', { fastSig: true });
    w.linkCharFriend(alice, mallory);
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "P1", body = "B1" }))');
    alice.setTime(110);
    const sq = mallory.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    alice.deliverAddon('AzNet1', sq, 'WHISPER', 'Mallory Forever');
    alice.tick(0.25, 4);
    assert.equal(mallory.json('#AzNet.QueryPosts({ app = "scrolls" })'), 1);

    // Advance past cooldown (100s > SYNC_PEER_COOLDOWN=90s, < SYNC_STALE_COOLDOWN=300s) and add a new post
    alice.advanceTime(100);
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "P2", body = "B2" }))');
    const sq2 = mallory.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    alice.deliverAddon('AzNet1', sq2, 'WHISPER', 'Mallory Forever');
    alice.tick(0.25, 8);
    assert.equal(mallory.json('#AzNet.QueryPosts({ app = "scrolls" })'), 2);
  });

  test('F5-T1-5: Per-sender isolation — spammer S\\tQ 0.0 flood does NOT block honest peer', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    const mallory = w.addNode('Mallory', { fastSig: true });
    const bob = w.addNode('Bob', { fastSig: true });
    w.linkCharFriend(alice, mallory);
    w.linkCharFriend(alice, bob);
    alice.exec(`
      __syncs = {}
      AzNet.On("sync", function(sender, n) table.insert(__syncs, { s = sender, n = n }) end)
      for i = 1, 15 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "H" .. i, body = "B" .. i }))
      end
    `);
    alice.setTime(110);
    const malSQ = mallory.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    for (let i = 0; i < 20; i++) {
      alice.deliverAddon('AzNet1', malSQ, 'WHISPER', 'Mallory Forever');
    }
    alice.setTime(111);
    const bobSQ = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    alice.deliverAddon('AzNet1', bobSQ, 'WHISPER', 'Bob Forever');
    alice.tick(0.25, 8);

    const bobSynced = alice.json('__syncs').some(s => s.s === 'Bob Forever' && s.n > 0);
    assert.equal(bobSynced, true, 'Honest Bob S\\tQ 0.0 must be served immediately despite Mallory flood');
    assert.ok(bob.json('#AzNet.QueryPosts({ app = "scrolls", limit = 20 })') > 0);
  });
});

describe('Tier 1 — F6: Store.GarbageCollect() Hysteresis & Parity (5 tests)', () => {
  function seedPostsLua(count, { app = 'scrolls', trust = 0, startTs = 'now - 5000', prefix = 'P' } = {}) {
    return `(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local users = math.max(1, math.ceil(${count} / 20))
      local per = 20
      local made = 0
      for u = 1, users do
        local author = ${JSON.stringify(prefix)} .. "User" .. u .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair(${JSON.stringify(prefix)} .. "_" .. u)
        local c = { author = author, kid = kid, pub = pub, ts = now - 100000, sig = C.Sign(priv, pub, S.CertSignString(author, kid, pub, now - 100000)) }
        assert(S.IngestCert(c, ${trust >= 2 ? 'author' : 'nil'}))
        for j = 1, per do
          made = made + 1
          if made > ${count} then break end
          local ts = (${startTs}) + made
          local wire = S.BuildBodyWire("P", { app = ${JSON.stringify(app)}, board = "g", title = ${JSON.stringify(prefix)} .. made, body = "body " .. made })
          local env = { kind = "P", author = author, kid = kid, ts = ts, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("P", author, kid, ts, "A", wire)), wire = wire }
          assert(S.IngestEnvelope(env, ${trust >= 2 ? 'author' : 'nil'}))
        end
        if made >= ${count} then break end
      end
    end)()`;
  }

  test('F6-T1-1: Crossing 1500 evicts down to <= 1425 (95% hysteresis)', () => {
    const w = createConformanceWorld();
    const node = w.addNode('GC1', { fastSha: true, fastSig: true });
    node.exec(seedPostsLua(800, { app: 'scrolls', prefix: 'S' }));
    node.exec(seedPostsLua(701, { app: 'lfg', prefix: 'L' }));

    const res = node.json('(function() local d, c, m = AzNet.Store.Digest() return { count = c, evicted = AzNet.Store.stats.evicted } end)()');
    assert.ok(res.count <= 1425, `Expected count <= 1425 after GC hysteresis, got ${res.count}`);
    assert.ok(res.evicted >= 76, `Expected >= 76 evictions, got ${res.evicted}`);
  });

  test('F6-T1-2: Hysteresis prevents GC cliff on next 75 ingests (1426..1500)', () => {
    const w = createConformanceWorld();
    const node = w.addNode('GC2', { fastSha: true, fastSig: true });
    node.exec(seedPostsLua(1501, { app: 'scrolls', prefix: 'Base' }));
    const afterFirstGC = node.json('(function() local _, c = AzNet.Store.Digest() return { count = c, evicted = AzNet.Store.stats.evicted } end)()');
    assert.ok(afterFirstGC.count <= 1425, `Expected <= 1425 after first GC, got ${afterFirstGC.count}`);

    const gap = 1500 - afterFirstGC.count;
    node.exec(seedPostsLua(gap, { app: 'scrolls', prefix: 'Fill' }));
    const at1500 = node.json('(function() local _, c = AzNet.Store.Digest() return { count = c, evicted = AzNet.Store.stats.evicted } end)()');
    assert.equal(at1500.count, 1500);
    assert.equal(at1500.evicted, afterFirstGC.evicted, 'Next ingests up to 1500 must NOT trigger GC');

    // 1501st ingest triggers GC again down to <= 1425
    node.exec(seedPostsLua(1, { app: 'scrolls', prefix: 'Tip' }));
    const afterSecondGC = node.json('(function() local _, c = AzNet.Store.Digest() return { count = c, evicted = AzNet.Store.stats.evicted } end)()');
    assert.ok(afterSecondGC.count <= 1425);
    assert.ok(afterSecondGC.evicted > afterFirstGC.evicted);
  });

  test('F6-T1-3: Store.Digest() (dg, count, maxTs) strictly matches Store.RebuildIndex() after GC', () => {
    const w = createConformanceWorld();
    const node = w.addNode('GC3', { fastSha: true, fastSig: true });
    node.exec(seedPostsLua(1501, { app: 'scrolls', prefix: 'D' }));
    const res = node.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return { d1 = d1, c1 = c1, m1 = m1, d2 = d2, c2 = c2, m2 = m2 }
    end)()`);
    assert.ok(res.c1 <= 1425);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
    assert.equal(res.m1, res.m2);
  });

  test('F6-T1-4: TRUST_DIRECT retained strictly above TRUST_GOSSIP', () => {
    const w = createConformanceWorld();
    const node = w.addNode('GC4', { fastSha: true, fastSig: true });
    node.exec(seedPostsLua(900, { app: 'scrolls', trust: 2, startTs: 'now - 90000', prefix: 'Dir' }));
    node.exec(seedPostsLua(601, { app: 'lfg', trust: 0, startTs: 'now - 1000', prefix: 'Gos' }));
    const res = node.json('(function() local _, c = AzNet.Store.Digest() return { count = c, dir = #AzNet.QueryPosts({ app = "scrolls", limit = 1000 }) } end)()');
    assert.ok(res.count <= 1425);
    assert.equal(res.dir, 900, 'All 900 TRUST_DIRECT posts must survive GC');
  });

  test('F6-T1-5: Per-app fair share preserved under GC', () => {
    const w = createConformanceWorld();
    const node = w.addNode('GC5', { fastSha: true, fastSig: true });
    node.exec(seedPostsLua(150, { app: 'scrolls', trust: 0, startTs: 'now - 5000', prefix: 'Sc' }));
    node.exec(seedPostsLua(1351, { app: 'noisy', trust: 0, startTs: 'now - 2000', prefix: 'No' }));
    const res = node.json('(function() local _, c = AzNet.Store.Digest() return { count = c, sc = #AzNet.QueryPosts({ app = "scrolls", limit = 300 }) } end)()');
    assert.ok(res.count <= 1425);
    assert.equal(res.sc, 150, 'All 150 scrolls items must survive fair-share GC');
  });
});

describe('Tier 1 — F7: Non-Breaking A.Vote Outbound Coalescing / Debounce (5 tests)', () => {
  test('F7-T1-1: Rapid 10-call Vote burst on same target returns Score every time with zero errors', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "VoteBurst", body = "B" }))');

    const results = alice.json(`(function()
      local hits = 0
      AzNet.On("vote", function() hits = hits + 1 end)
      local out = {}
      for i = 1, 10 do
        local val = (i % 2 == 1) and 1 or -1
        local sc, err = AzNet.Vote(${JSON.stringify(p1.id)}, val)
        table.insert(out, { hasSc = sc ~= nil, err = err, myVote = sc and sc.myVote or nil, val = val })
      end
      return { out = out, hits = hits }
    end)()`);
    assert.equal(results.hits, 10);
    for (const r of results.out) {
      assert.equal(r.hasSc, true, 'Every Vote must return Score immediately');
      assert.equal(r.err, undefined, 'Vote must NEVER return "busy" or error');
      assert.equal(r.myVote, r.val);
    }
  });

  test('F7-T1-2: Rapid burst coalesces wire frames and converges peer to final value', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Coalesce", body = "B" }))');
    w.tickAll(12, 0.25);
    w.wireLog.length = 0;

    // 10 rapid votes over 0.2s ending in -1
    for (let i = 1; i <= 10; i++) {
      const val = i % 2 === 1 ? 1 : -1;
      alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, ${val}))`);
      alice.advanceTime(0.02);
    }
    w.tickAll(45, 0.25);

    const vFrames = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && f.chatType === 'GUILD' && p.startsWith('E\tV\t'));
    assert.ok(vFrames >= 1 && vFrames <= 2, `Expected 10 rapid votes to coalesce to <= 2 wire V frames, got ${vFrames}`);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('F7-T1-3: Isolated single Vote still propagates promptly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "SingleV", body = "B" }))');
    w.tickAll(10, 0.25);

    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    w.tickAll(40, 0.25);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 1);
  });

  test('F7-T1-4: Rapid votes on 5 distinct targets all propagate without dropping any', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const ids = [];
    for (let i = 1; i <= 5; i++) {
      ids.push(bob.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "T${i}", body = "B${i}" })).id`));
    }
    w.tickAll(24, 0.25);

    for (const id of ids) {
      const sc = alice.json(`assert(AzNet.Vote(${JSON.stringify(id)}, 1))`);
      assert.equal(sc.myVote, 1);
    }
    w.tickAll(100, 0.25);
    for (const id of ids) {
      assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(id)}).score`), 1, `Target ${id} must receive vote`);
    }
  });

  test('F7-T1-5: appHandle.Vote inherits non-breaking coalescing behavior', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "HandleV", body = "B" }))');
    w.tickAll(10, 0.25);
    w.wireLog.length = 0;

    const sc = alice.json(`(function()
      local h = assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 6 do
        local v = (i % 2 == 1) and 1 or -1
        local s, err = h.Vote(${JSON.stringify(p1.id)}, v)
        assert(s and not err)
      end
      return h.GetScore(${JSON.stringify(p1.id)})
    end)()`);
    assert.equal(sc.myVote, -1);
    w.tickAll(45, 0.25);

    const vFrames = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && f.chatType === 'GUILD' && p.startsWith('E\tV\t'));
    assert.ok(vFrames >= 1 && vFrames <= 2, `Expected coalesced handle.Vote frames <= 2, got ${vFrames}`);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });
});

describe('Tier 1 — F8: B Beacon Compatibility (maxTs="A" + kidF Kept) (5 tests)', () => {
  test('F8-T1-1: MakeBeacon() emits maxTs = "A" on populated store', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    alice.setServerTime(1750000123);
    alice.exec(`
      for i = 1, 3 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "B" .. i, body = "Body" }))
      end
    `);
    const beacon = alice.exec('return AzNet.Sync.MakeBeacon()');
    const fields = beacon.split('\t');
    assert.equal(fields[0], 'B');
    assert.equal(fields[5], 'A', 'Beacon field 6 (maxTs64) must equal "A"');
  });

  test('F8-T1-2: MakeBeacon() preserves kidF (6 raw bytes escaped) and 8-bucket vector', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Kid", body = "Vec" }))');
    const res = alice.json(`(function()
      local b = AzNet.Sync.MakeBeacon()
      local parts = {}
      for f in string.gmatch(b .. "\\t", "([^\\t]*)\\t") do parts[#parts + 1] = f end
      local id = AzNet.Identity()
      local kidDec = AzNet.Wire.B64FromWire(parts[3], 6)
      local vecDec = AzNet.Store.DecodeBuckets(AzNet.Wire.Unesc(parts[8]))
      return { n = #parts, kidMatch = (kidDec == id.kid), hasVec = (vecDec ~= nil and #vecDec.cnts == 8) }
    end)()`);
    assert.ok(res.n >= 8);
    assert.equal(res.kidMatch, true);
    assert.equal(res.hasVec, true);
  });

  test('F8-T1-3: Unpatched strict v1 receiver parses Step-1 B beacon cleanly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    alice.setServerTime(1750000555);
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "V1Compat", body = "B" }))');
    const beacon = alice.exec('return AzNet.Sync.MakeBeacon()');
    const parsed = V1Ref.parseV1Beacon(beacon);
    assert.ok(parsed, 'Strict v1 anchored beacon regex must accept Step-1 B beacon');
    assert.equal(parsed.maxTs64, 'A');
    assert.equal(parsed.maxTs, 0);
    assert.equal(parsed.kid, alice.json('AzNet.Identity()').kid);
    assert.ok(parsed.buckets && parsed.buckets.cnts.length === 8);
  });

  test('F8-T1-4: Two-node sync succeeds using maxTs="A" beacons', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "SyncB", body = "Hi" }))');
    alice.exec('AzNet.SyncNow()');
    w.tickAll(16, 0.5);

    assert.equal(bob.json('AzNet.Store.Digest()'), alice.json('AzNet.Store.Digest()'));
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`));
    assert.ok(bob.json('AzNet.Peers()').some(p => p.name === 'Alice Forever'));
  });

  test('F8-T1-5: Local Store.Digest() retains real maxTs despite B emitting "A"', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    alice.setServerTime(1750000123);
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "RealMaxTs", body = "B" }))');
    const maxTs = alice.json('select(3, AzNet.Store.Digest())');
    const beacon = alice.exec('return AzNet.Sync.MakeBeacon()');
    assert.equal(maxTs, 1750000123);
    assert.equal(beacon.split('\t')[5], 'A');
  });
});

describe('Tier 1 — F9: TouchPeer Untrusted kid Guard (5 tests)', () => {
  test('F9-T1-1: Legitimate B sets Peers() kid and direct E/cert yields trust = 2 (verified = true)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    const bFrame = bob.exec('return AzNet.Sync.MakeBeacon()');
    alice.deliverAddon('AzNet1', bFrame, 'GUILD', 'Bob Forever');

    const peerAfterB = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    assert.ok(peerAfterB);
    assert.equal(peerAfterB.kid, bobId.kid);

    // Direct post from Bob establishes cert with TRUST_DIRECT (trust = 2, verified = true)
    bob.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Direct", body = "Hi" }))');
    w.tickAll(4, 0.25);
    const peerAfterE = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    assert.equal(peerAfterE.kid, bobId.kid);
    assert.equal(peerAfterE.trust, 2);
    assert.equal(peerAfterE.verified, true);
  });

  test('F9-T1-2: Forged B with mismatched kid != KeyId(pub) does NOT poison Peers()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    const fakeKid = 'FAKEKID1';
    const fakeBeacon = [
      'B', '1N1', V1Ref.b64ToWire(fakeKid), V1Ref.hexToWire('0000000000000000'),
      '0', 'A', V1Ref.b64ToWire(bobId.pub), '',
    ].join('\t');

    alice.deliverAddon('AzNet1', fakeBeacon, 'GUILD', 'Bob Forever');
    const peerAfter = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    if (peerAfter) {
      assert.notEqual(peerAfter.kid, fakeKid, 'Mismatched kidF must NEVER poison Peers().kid');
      assert.equal(peerAfter.verified, false);
    }
  });

  test('F9-T1-3: Conflicting B with invalid pub rejected by PinDirectKey does NOT poison Peers()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');

    // Invalid subgroup pub (Y = 2, 2^q mod p != 1) with matching KeyId -> PinDirectKey returns false
    const badPubRaw = Buffer.alloc(24);
    badPubRaw[23] = 2;
    const badPub = V1Ref.b64Encode(badPubRaw);
    const badKid = V1Ref.keyId(badPub);
    const conflictBeacon = [
      'B', '1N1', V1Ref.b64ToWire(badKid), V1Ref.hexToWire('0000000000000000'),
      '0', 'A', V1Ref.b64ToWire(badPub), '',
    ].join('\t');
    alice.deliverAddon('AzNet1', conflictBeacon, 'GUILD', 'Bob Forever');

    const peer = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    assert.equal(peer.kid, bobId.kid, 'Pinned kid1 must NEVER be overwritten when PinDirectKey rejects');
  });

  test('F9-T1-4: Forged K cert frame (from relay OR direct sender) claiming pinned author does NOT poison Peers()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');

    // 1) Relay K frame with conflicting keypair (shadowed by direct key)
    const kp2 = V1Ref.genKeyPair('AttackerCert2');
    const ts = alice.json('AzNet.Now()');
    const cSig = V1Ref.sign(kp2.priv, kp2.pub, ['AzNet-Cert-v2', 'N1', 'Bob Forever', kp2.kid, kp2.pub, String(ts)].join('\n'));
    const kFrame = ['K', 'Bob Forever', V1Ref.b64ToWire(kp2.kid), V1Ref.encodeInt(ts), V1Ref.b64ToWire(kp2.pub), V1Ref.b64ToWire(cSig)].join('\t');
    alice.deliverAddon('AzNet1', kFrame, 'GUILD', 'Mallory Forever');

    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);
    assert.equal(alice.json(`AzNet.Store.GetCert("Bob Forever", ${JSON.stringify(kp2.kid)}) == nil`), true);

    // 2) Forged K frame delivered with sender == author ("Bob Forever") and mismatched kid / bad sig
    // Must exercise Sync.lua:1595 (sender == cert.author) TouchPeer guard!
    const badKFrame = ['K', 'Bob Forever', V1Ref.b64ToWire('FAKEKID9'), V1Ref.encodeInt(ts + 1), V1Ref.b64ToWire(kp2.pub), V1Ref.b64ToWire(cSig)].join('\t');
    alice.deliverAddon('AzNet1', badKFrame, 'GUILD', 'Bob Forever');

    const peer = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    assert.equal(peer.kid, bobId.kid, 'Rejected K with sender == author must NOT poison Peers().kid');
    assert.equal(alice.json('AzNet.Store.GetCert("Bob Forever", "FAKEKID9") == nil'), true);
  });

  test('F9-T1-5: Relay E from Carol carrying Bob item does NOT set Carol kid to Bob kid', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Relay", body = "FromBob" }))');
    const frame = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);

    alice.deliverAddon('AzNet1', frame, 'WHISPER', 'Carol Forever');
    const carolPeer = alice.json('AzNet.Peers()').find(p => p.name === 'Carol Forever');
    assert.ok(carolPeer);
    assert.equal(carolPeer.kid, undefined, 'Relayer Carol must not inherit author Bob kid');
  });
});

describe('Tier 1 — F10: deferredIn Fairness & 0-8s Lockdown-Exit Jitter (5 tests)', () => {
  test('F10-T1-1: Work-conserving 5-sender 64-frame fill during lockdown queues all 64 frames', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.setCombat(true);
    const senders = ['S1', 'S2', 'S3', 'S4', 'S5'].map(n => w.addNode(n, { guild: null, fastSha: true, fastSig: true }));
    const counts = [13, 13, 13, 13, 12]; // sum = 64

    const senderFrames = [];
    for (let s = 0; s < 5; s++) {
      const frames = senders[s].json(`(function()
        local out = {}
        for i = 1, ${counts[s]} do
          local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "S${s}_" .. i, body = "b" }))
          out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
        end
        return out
      end)()`);
      assert.ok(frames.reduce((a, f) => a + f.length, 0) <= 2500, 'Per-sender load <= 2500 B');
      senderFrames.push(frames);
    }

    for (let s = 0; s < 5; s++) {
      for (const f of senderFrames[s]) {
        alice.deliverAddon('AzNet1', f, 'GUILD', `${senders[s].name} Forever`);
      }
    }
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 64, 'Work-conserving fill must queue all 64 frames across 5 senders');
    assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 0);

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 40; i++) alice.exec('AzNet.Wire.DrainDeferred()');
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 0);
    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 100 })'), 64);
  });

  test('F10-T1-2: Single flooder (<= 2,500 B) cannot starve honest quiet senders in deferredIn', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.setCombat(true);
    const honest = ['H1', 'H2', 'H3', 'H4'].map(n => w.addNode(n, { guild: null, fastSha: true, fastSig: true }));

    const honestFrames = [];
    for (const h of honest) {
      const frames = h.json(`(function()
        local out = {}
        for i = 1, 2 do
          local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = ${JSON.stringify(h.name)} .. "_" .. i, body = "honest" }))
          out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
        end
        return out
      end)()`);
      honestFrames.push({ sender: `${h.name} Forever`, frames });
    }

    // Mallory sends 60 tiny valid W frames (~16 B each = ~960 B <= 2500 B M10 shield!)
    let malloryTotalBytes = 0;
    for (let i = 1; i <= 60; i++) {
      const wf = `W\tmissing_${String(i).padStart(4, '0')}`;
      malloryTotalBytes += wf.length;
      alice.deliverAddon('AzNet1', wf, 'GUILD', 'Mallory Forever');
    }
    assert.ok(malloryTotalBytes <= 2500, 'Mallory total must stay <= 2500 B so M10 does not drop before deferredIn fairness');

    for (const hf of honestFrames) {
      for (const f of hf.frames) {
        alice.deliverAddon('AzNet1', f, 'GUILD', hf.sender);
      }
    }

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 40; i++) alice.exec('AzNet.Wire.DrainDeferred()');

    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 50 })'), 8, 'All 8 honest posts must survive deferredIn and ingest');
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 4, 'Excess flooder frames must be dropped');
  });

  test('F10-T1-3: Round-robin drain across senders under 2 ms per-frame verify budget', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.setCombat(true);
    const sA = w.addNode('SenderA', { guild: null, fastSha: true, fastSig: true });
    const sB = w.addNode('SenderB', { guild: null, fastSha: true, fastSig: true });

    const aFrames = sA.json(`(function()
      local out = {}
      for i = 1, 8 do
        local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "A" .. i, body = "b" }))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);
    const bFrames = sB.json(`(function()
      local out = {}
      for i = 1, 2 do
        local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "B" .. i, body = "b" }))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);

    for (const f of aFrames) alice.deliverAddon('AzNet1', f, 'GUILD', 'SenderA Forever');
    for (const f of bFrames) alice.deliverAddon('AzNet1', f, 'GUILD', 'SenderB Forever');

    // Step debugprofilestop 1.2ms per call so DrainDeferred stops after <= 2 verifications
    alice.setProfStep(1.2);
    alice.setCombat(false);
    alice.exec('AzNet.Wire.DrainDeferred()');
    alice.exec('AzNet.Wire.DrainDeferred()');

    const posts = alice.json('AzNet.QueryPosts({ app = "scrolls", limit = 20 })');
    const hasA = posts.some(p => p.author === 'SenderA Forever');
    const hasB = posts.some(p => p.author === 'SenderB Forever');
    assert.equal(hasA, true, 'Round-robin drain must serve SenderA');
    assert.equal(hasB, true, 'Round-robin drain must interleave SenderB before draining all 8 of SenderA');
  });

  test('F10-T1-4: DrainEvents() and DrainDeferred() execute immediately upon lockdown exit (t_exit + 0 s)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: null, realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Immediate", body = "Hi" }))');
    const frame = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);

    alice.exec(`
      __evSeen = {}
      AzNet.On("post", function(p) table.insert(__evSeen, p.id) end)
    `);
    alice.setCombat(true);
    alice.deliverAddon('AzNet1', frame, 'GUILD', 'Bob Forever');
    assert.equal(alice.json('#__evSeen'), 0);
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 1);

    // Exit lockdown at exact t=0 delta -> fire PLAYER_REGEN_ENABLED + DrainDeferred
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    alice.exec('AzNet.Wire.DrainDeferred()');
    assert.deepEqual(alice.json('__evSeen'), [p1.id], 'Inbound post and DrainEvents must fire immediately on lockdown exit without 0-8s jitter');
  });

  test('F10-T1-5: Outbound 0-8s jitter holds sends on lockdown exit across [0, 8] s', () => {
    const w = createConformanceWorld();
    const sendTimes = [];
    const count = 12;
    for (let i = 1; i <= count; i++) {
      const n = w.addNode(`Raider${i}`, { guild: 'RaidG', fastSha: true, fastSig: true, realBudget: true });
      n.setTime(20);
      n.setCombat(true);
      n.exec(`assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "R${i}", body = "Loot" }))`);
    }
    assert.equal(w.wireLog.length, 0, 'Zero frames may leave during lockdown');

    for (const n of w.nodes.values()) {
      n.setTime(50);
      n.setCombat(false);
      n.fire('PLAYER_REGEN_ENABLED');
    }
    // Check at exact exit t=50.0 (before ticking)
    assert.equal(w.wireLog.length, 0, 'Zero nodes should dump immediately at t=50.0 before jitter');

    for (let step = 0; step < 40; step++) {
      w.tickAll(1, 0.25);
    }
    for (let i = 1; i <= count; i++) {
      const full = `Raider${i} Forever`;
      const hit = w.wireLog.find(f => f.from === full && f.text.startsWith('E\tP\t'));
      assert.ok(hit, `${full} must transmit within 10 s after lockdown exit`);
      assert.ok(hit.atMono >= 50.0 && hit.atMono <= 58.5, `${full} send time ${hit.atMono} outside [50, 58.5]`);
      sendTimes.push(hit.atMono);
    }
    sendTimes.sort((a, b) => a - b);
    const spread = sendTimes[sendTimes.length - 1] - sendTimes[0];
    const median = sendTimes[Math.floor(sendTimes.length / 2)];
    assert.ok(spread > 1.0, `Expected staggered jitter spread > 1.0 s across 12 nodes, got ${spread}`);
    assert.ok(median > 50.5, `Expected median send time > 50.5 s, got ${median}`);
  });
});

describe('Tier 1 — F11: M10 Inbound Shield & M1-M3 App/Peer Isolation (6 tests)', () => {
  test('F11-T1-1: M10 shield accepts compliant sender (<= 2,000 B in 10 s)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.setTime(100);
    for (let i = 1; i <= 8; i++) {
      const payload = `W\tp_${String(i).padStart(4, '0')}_${'x'.repeat(230)}`; // ~237B -> 8*237 = 1896 B <= 2000 B
      alice.deliverAddon('AzNet1', payload, 'GUILD', 'Bob Forever');
      alice.advanceTime(0.2);
    }
    assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 0);
    assert.equal(alice.json('AzNet.Wire.stats.framesRecv'), 8);
  });

  test('F11-T1-2: M10 shield drops rogue sender exceeding 2,500 B / 10 s without affecting honest peer', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    const bobFrames = bob.json(`(function()
      local out = {}
      for i = 1, 4 do
        local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Honest" .. i, body = "Safe" }))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);

    alice.setTime(100);
    for (let i = 1; i <= 16; i++) {
      const flood = `W\tm_${String(i).padStart(3, '0')}_${'z'.repeat(230)}`; // 16 * 236 = 3776 B > 2500 B
      alice.deliverAddon('AzNet1', flood, 'GUILD', 'Mallory Forever');
    }
    for (const f of bobFrames) {
      alice.deliverAddon('AzNet1', f, 'GUILD', 'Bob Forever');
    }
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 5, 'M10 2,500 B/10s shield must drop excess from Mallory');
    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 10 })'), 4, 'Honest Bob posts must all be accepted');
  });

  test('F11-T1-3: AzNet.IsAppRegistered and Store.EnvApp attribution contract', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const res = alice.json(`(function()
      local hasRegFn = type(AzNet.IsAppRegistered) == "function"
      local hasEnvApp = type(AzNet.Store.EnvApp) == "function"
      if not hasRegFn or not hasEnvApp then
        return { hasRegFn = hasRegFn, hasEnvApp = hasEnvApp }
      end
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Attr", body = "B" }))
      local r = assert(AzNet.PublishReply({ app = "scrolls", root = p.id, body = "Rep" }))
      local sc = assert(AzNet.Vote(p.id, 1))
      local vEnv = AzNet.Store.RawEnvelope(AzNet.Store.MakeEnvId("V", AzNet.Identity().author, AzNet.Identity().kid, AzNet.Now(), p.id .. "\\t1"))
      local unattV = { kind = "V", data = { target = "nonexistent_post_id", val = 1 } }
      local dEnv = { kind = "D", data = { target = p.id } }
      return {
        hasRegFn = true,
        hasEnvApp = true,
        regTrue = AzNet.IsAppRegistered("scrolls"),
        regFalse = AzNet.IsAppRegistered("unknown"),
        appP = AzNet.Store.EnvApp(AzNet.Store.RawEnvelope(p.id)),
        appR = AzNet.Store.EnvApp(AzNet.Store.RawEnvelope(r.id)),
        appV = AzNet.Store.EnvApp(vEnv),
        appUnattV = AzNet.Store.EnvApp(unattV),
        appD = AzNet.Store.EnvApp(dEnv),
      }
    end)()`);
    assert.equal(res.hasRegFn, true, 'AzNet.IsAppRegistered must be exported');
    assert.equal(res.hasEnvApp, true, 'Store.EnvApp must be exported');
    assert.equal(res.regTrue, true);
    assert.equal(res.regFalse, false);
    assert.equal(res.appP, 'scrolls');
    assert.equal(res.appR, 'scrolls');
    assert.equal(res.appV, 'scrolls');
    assert.equal(res.appUnattV, '__unscoped__');
    assert.equal(res.appD, 'scrolls');
  });

  test('F11-T1-4: M1 policed CONTROL lane prevents noisy app from starving beacons and S sync', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 25 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "Spam" .. i, body = string.rep("x", 160) }))
      end
      AzNet.Wire.Enqueue(AzNet.Sync.MakeBeacon(), "GUILD", nil, AzNet.Wire.PRI_NORMAL, "CTL_B1")
      AzNet.Wire.Enqueue(AzNet.Sync.MakeSummary("A", 0, 0, "Bob Forever"), "GUILD", nil, AzNet.Wire.PRI_LOW, "CTL_S1")
      AzNet.Wire.Enqueue("W\\tmissing123\\tBob Forever", "GUILD", nil, AzNet.Wire.PRI_LOW, "CTL_W1")
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 60; s++) alice.tick(0.5, 1);

    const ctlSent = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && (p.startsWith('B\t') || p.startsWith('S\t') || p.startsWith('W\t')));
    assert.ok(ctlSent >= 2, `CONTROL frames must not be starved by noisy app backlog; got ${ctlSent}`);
  });

  test('F11-T1-5: M1/M2 app isolation + __foreign__ pool bounds foreign/slug-split traffic', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      -- Enqueue foreign slugs BEFORE scrolls with identical payload sizes so FIFO or 1:1 cannot pass
      for i = 1, 20 do
        local slug = "slug" .. ((i - 1) % 10 + 1)
        W.Enqueue("E\\tP\\tforeign_item_" .. string.format("%02d", i) .. "_" .. string.rep("f", 110), "GUILD", nil, W.PRI_LOW, "fg_" .. i, true, { app = slug, from = "PeerB" })
      end
      for i = 1, 20 do
        W.Enqueue("E\\tP\\tscrolls_item_" .. string.format("%02d", i) .. "_" .. string.rep("s", 110), "GUILD", nil, W.PRI_LOW, "sc_" .. i, true, { app = "scrolls", from = "PeerA" })
      end
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 96; s++) alice.tick(0.5, 1); // 48 s partial drain (~12 frames) under contention

    const scrollsSent = w.wireLog.filter(f => f.text.includes('scrolls_item_')).length;
    const foreignSent = w.wireLog.filter(f => f.text.includes('foreign_item_')).length;
    assert.ok(scrollsSent > 0 && foreignSent > 0, `Both pools should make progress (scrolls=${scrollsSent}, foreign=${foreignSent})`);
    assert.ok(scrollsSent > foreignSent, `Installed scrolls (w=2, ${scrollsSent}) must strictly exceed 10 foreign slugs in __foreign__ (w=1, ${foreignSent})`);
  });

  test('F11-T1-6: M2 per-neighbour relay fairness + M3 interactive policing', () => {
    const w = createConformanceWorld();
    // Part A: M2 per-neighbour relay fairness
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      for i = 1, 20 do
        W.Enqueue("E\\tP\\tn1_" .. i .. "_" .. string.rep("a", 120), "GUILD", nil, W.PRI_LOW, "n1_" .. i, true, { app = "scrolls", from = "Flooder1" })
      end
      for i = 1, 6 do
        W.Enqueue("E\\tP\\tn2_" .. i .. "_" .. string.rep("b", 120), "GUILD", nil, W.PRI_LOW, "n2_" .. i, true, { app = "scrolls", from = "Honest2" })
      end
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 48; s++) alice.tick(0.5, 1); // 24 s (~7 frames)
    const n2Sent = w.wireLog.filter(f => f.text.includes('n2_')).length;
    assert.ok(n2Sent >= 3, `Honest neighbour N2 must interleave fairly during N1 flood; got ${n2Sent}/6`);

    // Part B: M3 interactive policing
    const bob = w.addNode('Bob', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    bob.exec(`
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 12 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "NoisyBurst" .. i, body = string.rep("n", 130) }))
      end
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "ScrollsUrgent", body = string.rep("s", 130) }))
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 30; s++) bob.tick(0.5, 1);
    const postIdx = w.wireLog.findIndex(f => f.from === 'Bob Forever' && f.text.includes('ScrollsUrgent'));
    assert.ok(postIdx >= 0 && postIdx < 10, `Scrolls interactive post must NOT sit behind all 12 noisy posts (index ${postIdx})`);
  });
});

describe('Tier 1 — F12: client-limits.json Schema & Byte 1-255 Verification (5 tests)', () => {
  const limitsPath = path.join(__dirname, 'loadsim', 'client-limits.json');
  const rawLimits = JSON.parse(fs.readFileSync(limitsPath, 'utf8'));

  test('F12-T1-1: client-limits.json parses cleanly and passes limits.js resolveProfile("forever")', () => {
    const p = resolveProfile({ limits: 'forever' });
    assert.equal(p.name, 'forever');
    assert.equal(p.enforce, true);
    assert.equal(p.maxFrame, 255);
    assert.equal(p.yell, false);
    assert.equal(p.yellResult, 4);
    assert.equal(p.prefixBucket.burst, 10);
  });

  test('F12-T1-2: partition.js loads cleanly and limitProfile schema check succeeds for "forever"', () => {
    assert.equal(typeof Partition, 'function');
    const p = rawLimits.profiles.forever;
    const unverified = [];
    for (const k of Object.keys(p)) {
      const v = p[k];
      if (!v || typeof v !== 'object') continue;
      const { verified, note, ...vals } = v;
      if (verified === false) {
        unverified.push(`${k} = ${JSON.stringify(vals)}`);
      } else if (verified && typeof verified === 'object') {
        const open = {};
        for (const field of Object.keys(vals)) if (verified[field] !== true) open[field] = vals[field];
        if (Object.keys(open).length) unverified.push(`${k} = ${JSON.stringify(open)}`);
      }
    }
    assert.ok(Array.isArray(unverified) && unverified.length > 0);
  });

  test('F12-T1-3: Forever 1.60.1 byte 1-255 pass-through on GUILD and BNET recorded as verified: true', () => {
    const f = rawLimits.profiles.forever;
    const candidates = [];
    for (const [k, v] of Object.entries(f)) {
      if (!v || typeof v !== 'object') continue;
      if (k === 'byteSafety' || ('guildBytes1to255' in v && 'bnetBytes1to255' in v)) {
        candidates.push({ key: k, val: v });
      }
    }
    assert.ok(candidates.length >= 1, 'profiles.forever must contain a byteSafety entry for Forever 1.60.1');
    const hasVerifiedBytePass = candidates.some(({ val }) => {
      if (val.guildBytes1to255 !== true || val.bnetBytes1to255 !== true) return false;
      if ('nulSafe' in val && val.nulSafe !== false) return false;
      const ver = val.verified;
      const noteText = JSON.stringify(val).toLowerCase();
      const mentionsNulUnsafe = noteText.includes('nul') || noteText.includes('0x00') || noteText.includes('zero');
      if (!mentionsNulUnsafe) return false;
      if (ver === true) return true;
      if (ver && typeof ver === 'object') {
        if (ver.guildBytes1to255 !== true || ver.bnetBytes1to255 !== true) return false;
        if ('nulSafe' in val && ver.nulSafe !== true) return false;
        return true;
      }
      return false;
    });
    assert.equal(hasVerifiedBytePass, true, 'Forever 1.60.1 byte 1-255 GUILD + BNET pass-through (only NUL unsafe) must be marked verified: true with matching boolean fields');
  });

  test('F12-T1-4: Existing verified Forever 1.60.1 facts remain verified: true', () => {
    const f = rawLimits.profiles.forever;
    assert.equal(f.yell.verified, true);
    assert.equal(f.prefixThrottle.verified.burst, true);
    assert.equal(f.prefixThrottle.verified.result, true);
    assert.equal(f.prefixThrottle.verified.exemptChatTypes, true);
  });

  test('F12-T1-5: Simulator ClientLimits instantiates and runs with updated client-limits.json', () => {
    const sc = loadScenario('capital-rush', { engine: 'abstract', duration: 120, 'client.limits': 'forever' });
    const res = runSim(sc);
    assert.ok(res.summary);
    assert.ok(res.summary.limits.unverified.length > 0);
    assert.equal(res.summary.server.byChannel.YELL.frames, 0);
  });
});

// ============================================================================
// TIER 2 — BOUNDARY, CORNER & NEGATIVE CASES (63 tests across F1–F12)
// ============================================================================

describe('Tier 2 — F1 Boundaries & Negative (6 tests)', () => {
  test('F1-T2-1: P with empty optional tags + trailing fields (app\\tboard\\tt\\tb\\t\\text1)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const crafted = craftSignedEnvelopeLua(alice, {
      kind: 'P',
      bodyWire: 'scrolls\ttavern\tEmptyTags\tBodyText\t\text1',
    });
    bob.deliverAddon('AzNet1', crafted.frame, 'WHISPER', 'Alice Forever');
    const post = bob.json(`AzNet.GetPost(${JSON.stringify(crafted.id)})`);
    assert.ok(post);
    assert.deepEqual(post.tags, []);
  });

  test('F1-T2-2: Trailing fields up to MAX_BODY_WIRE_INGEST (1400 B) vs 1401 B', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    const bob = w.addNode('Bob', { fastSig: true });

    const basePrefix = 'scrolls\ttavern\tT\tB\t\t'; // 19 bytes
    const bw1400 = basePrefix + 'x'.repeat(1400 - basePrefix.length);
    const bw1401 = basePrefix + 'x'.repeat(1401 - basePrefix.length);
    assert.equal(bw1400.length, 1400);
    assert.equal(bw1401.length, 1401);

    const c1400 = craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: bw1400 });
    const ok1400 = bob.json(`(function() local ok, err = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(c1400.frame)}), "Alice Forever") return { ok = ok, err = err } end)()`);
    assert.equal(ok1400.ok, true, '1400 B extended bodyWire must be accepted');

    const c1401 = craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: bw1401 });
    const ok1401 = bob.json(`(function() local ok, err = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(c1401.frame)}), "Alice Forever") return { ok = ok, err = err } end)()`);
    assert.equal(ok1401.ok, false);
    assert.equal(ok1401.err, 'invalid fields');
  });

  test('F1-T2-3: Re-delivery of extended P/V/D never triggers 3,600 s negative-cache', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const extP = craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: 'scrolls\ttavern\tT\tB\ttag\textP' });
    const extV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${extP.id}\t1\textV` });
    const extD = craftSignedEnvelopeLua(alice, { kind: 'D', bodyWire: `${extP.id}\textD` });

    for (const c of [extP, extV, extD]) {
      bob.deliverAddon('AzNet1', c.frame, 'WHISPER', 'Alice Forever');
      assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(c.id)}, ${c.ts})`), false);
    }
    const redelivV = bob.json(`(function()
      local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(extV.frame)}), "Alice Forever")
      return { ok = ok, why = why, rejS = AzNet.Store.stats.rejectedSchema, rejC = AzNet.Store.stats.rejectedCached }
    end)()`);
    assert.equal(redelivV.ok, false);
    assert.equal(redelivV.why, 'duplicate');
    assert.equal(redelivV.rejS, 0);
    assert.equal(redelivV.rejC, 0);
  });

  test('F1-T2-4: Strict rejection of malformed base P/R/V/D', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    const bob = w.addNode('Bob', { fastSig: true });
    const cases = [
      craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: 'scrolls\ttavern\tT\tB' }), // 4 fields
      craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: 'Bad App!\ttavern\tT\tB\t' }),
      craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: 'scrolls\ttavern\t\t\t' }), // empty title+body
      craftSignedEnvelopeLua(alice, { kind: 'R', bodyWire: 'scrolls\tbad/id\tbad/id\tbody' }),
      craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: 'post1\t2' }),
      craftSignedEnvelopeLua(alice, { kind: 'D', bodyWire: '' }),
    ];
    for (const c of cases) {
      const res = bob.json(`(function()
        local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(c.frame)}), "Alice Forever")
        return { ok = ok, why = why }
      end)()`);
      assert.equal(res.ok, false);
      assert.equal(res.why, 'malformed payload');
    }
  });

  test('F1-T2-5: Strict rejection of malformed base B/S/W/E & unknown E kind', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');

    alice.deliverAddon('AzNet1', `B\t1N1\t${V1Ref.b64ToWire(bobId.kid)}\t${V1Ref.hexToWire('0000000000000000')}\t0\tA`, 'GUILD', 'Bob Forever'); // missing pubF
    alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire('0000000000000000')}\t5.2\ts1:${V1Ref.esc(Buffer.alloc(128))}`, 'WHISPER', 'Bob Forever');
    alice.deliverAddon('AzNet1', 'W', 'WHISPER', 'Bob Forever');
    alice.deliverAddon('AzNet1', 'E\tX\tBob Forever\tbad\tA\tA\tbad\tbody', 'WHISPER', 'Bob Forever');
    alice.deliverAddon('AzNet1', `E\tP\tBob Forever\t${V1Ref.b64ToWire(bobId.pub)}\tA\tA\tshort\tbody`, 'WHISPER', 'Bob Forever');

    assert.deepEqual(getFailureKeys(alice), []);
    assert.equal(alice.json('#AzNet.Peers()'), 0);
    const unk = alice.json('(function() local ok, why = AzNet.Store.IngestEnvelope({ kind = "X" }) return { ok = ok, why = why } end)()');
    assert.equal(unk.ok, false);
    assert.equal(unk.why, 'unknown kind');
  });

  test('F1-T2-6: B trailing empty tabs (\\t\\t\\t) and non-ASCII/escaped trailing field accepted', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const baseB = bob.exec('return AzNet.Sync.MakeBeacon()');
    alice.deliverAddon('AzNet1', `${baseB}\t\t\t`, 'GUILD', 'Bob Forever');
    assert.equal(alice.json('#AzNet.Peers()'), 1);

    const carol = w.addNode('Carol', { guild: 'G1' });
    const cB = carol.exec('return AzNet.Sync.MakeBeacon()');
    alice.deliverAddon('AzNet1', `${cB}\t${V1Ref.esc(Buffer.from([0x80, 0xff, 0x01]))}`, 'GUILD', 'Carol Forever');
    assert.equal(alice.json('#AzNet.Peers()'), 2);
  });
});

describe('Tier 2 — F2 Boundaries & Negative (5 tests)', () => {
  test('F2-T2-1: Non-throttle numeric Enum errors (4, 9, 12) counted as sendErrors and dropped', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', fastSig: true, realBudget: true });
    w.linkBnet(alice, bob);
    alice.setBnetQueue([4, 9, 12]);

    alice.exec(`
      local W = AzNet.Wire
      for i = 1, 3 do
        W.Enqueue("B\\t1N1\\t" .. string.rep("x", 120) .. i, "BNET", ${bob.gameAccountID}, W.PRI_LOW, "err_" .. i)
      end
      W.Flush()
    `);
    alice.tick(1, 2);
    const st = alice.json('AzNet.Wire.stats');
    assert.equal(st.sendErrors, 3);
    assert.equal(st.throttledOut, 0);
    assert.equal(st.framesSent, 0);
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);
  });

  test('F2-T2-2: Legacy boolean false and Lua error throw handled as sendErrors', () => {
    const w = createConformanceWorld();
    const alice1 = w.addNode('Alice1', { faction: 'Alliance', bnetMode: 'legacy', fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', fastSig: true, realBudget: true });
    w.linkBnet(alice1, bob);
    alice1.setBnetQueue([false]);
    alice1.exec(`AzNet.Wire.Enqueue("B\\t1N1\\tleg", "BNET", ${bob.gameAccountID}, AzNet.Wire.PRI_LOW, "l1"); AzNet.Wire.Flush()`);
    assert.equal(alice1.json('AzNet.Wire.stats.sendErrors'), 1);

    const alice2 = w.addNode('Alice2', { faction: 'Alliance', fastSig: true, realBudget: true });
    w.linkBnet(alice2, bob);
    alice2.setBnetQueue([{ throw: 'boom' }]);
    alice2.exec(`AzNet.Wire.Enqueue("B\\t1N1\\tthr", "BNET", ${bob.gameAccountID}, AzNet.Wire.PRI_LOW, "t1"); AzNet.Wire.Flush()`);
    assert.equal(alice2.json('AzNet.Wire.stats.sendErrors'), 1);
    assert.equal(alice2.json('AzNet.Wire.stats.throttledOut'), 0);
    assert.equal(alice2.json('AzNet.Wire.QueueDepth()'), 0);
  });

  test('F2-T2-3: Sustained BNET rate respects conservative message bucket over 20 s', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', fastSig: true, realBudget: true });
    w.linkBnet(alice, bob);

    alice.exec(`
      local W = AzNet.Wire
      for i = 1, 30 do
        W.Enqueue("B\\t1N1\\t" .. string.rep("y", 120) .. string.format("%02d", i), "BNET", ${bob.gameAccountID}, W.PRI_LOW, "sust_" .. i)
      end
    `);
    w.bnetLog.length = 0;
    for (let s = 0; s < 40; s++) alice.tick(0.5, 1); // 20s

    // Byte bucket alone would permit (600 + 20*140)/(130+40) = 20 frames; conservative BNET bucket keeps <= 16
    assert.ok(w.bnetLog.length <= 16, `Expected <= 16 BNET frames in 20s, got ${w.bnetLog.length}`);
  });

  test('F2-T2-4: BNET throttle 3/8 does not permanently wedge GUILD or WHISPER', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const guildie = w.addNode('Guildie', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const bnetPeer = w.addNode('BnetPeer', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bnetPeer);
    alice.setBnetQueue([3, 3, 3, 3]);

    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "GuildOk", body = "Not wedged" }))');
    alice.advanceTime(10);
    w.tickAll(12, 0.5);
    assert.ok(guildie.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'GUILD must still receive posts even while BNET is throttled');
  });

  test('F2-T2-5: Missing BNET API / non-numeric target returns clean failure without crash', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', bnetMode: 'none', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);
    alice.exec('AzNet.SyncNow()');
    w.tickAll(6, 0.5);
    assert.equal(alice.json('AzNet.Wire.stats.framesSent'), 0);
    assert.deepEqual(getFailureKeys(alice), []);
  });
});

describe('Tier 2 — F3 Boundaries & Negative (5 tests)', () => {
  test('F3-T2-1: Stale V enqueued while newer V already queued is ignored', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "OrderQ", body = "B" }))');
    w.tickAll(8, 0.25);

    const vNew = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: 1700001005 });
    const vOld = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: 1700001000 });

    alice.setCombat(true);
    alice.exec(`
      local W = AzNet.Wire
      W.Enqueue(${luaStr(vNew.frame)}, "GUILD", nil, W.PRI_HIGH, ${JSON.stringify(vNew.id)}, nil, { ts = 1700001005 })
      W.Enqueue(${luaStr(vOld.frame)}, "GUILD", nil, W.PRI_HIGH, ${JSON.stringify(vOld.id)}, nil, { ts = 1700001000 })
    `);
    w.wireLog.length = 0;
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);

    const sent = w.wireLog.filter(f => f.from === 'Alice Forever' && f.chatType === 'GUILD' && f.text.startsWith('E\tV\t'));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, vNew.frame, 'Newer queued V must not be overwritten by stale V');
  });

  test('F3-T2-2: Equal-ts V echo cancel obeys same-version and tiebreak rules', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "EqTs", body = "B" }))');
    w.tickAll(8, 0.25);

    const T = alice.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const v2 = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    // Determine winner vs loser
    bob.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Alice Forever');
    bob.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Alice Forever');
    const winFrame = bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`) === 1 ? v1.frame : v2.frame;
    const loseFrame = winFrame === v1.frame ? v2.frame : v1.frame;

    // 1) Exact same version echo cancels
    alice.setCombat(true);
    alice.exec(`AzNet.Wire.Enqueue(${luaStr(winFrame)}, "GUILD", nil, AzNet.Wire.PRI_NORMAL, ${JSON.stringify(v1.id)}, nil, { ts = ${T} })`);
    const b1 = alice.json('AzNet.Wire.stats.suppressedEcho');
    alice.setCombat(false);
    alice.deliverAddon('AzNet1', winFrame, 'GUILD', 'Bob Forever');
    assert.ok(alice.json('AzNet.Wire.stats.suppressedEcho') > b1);

    // 2) Losing same-second V must NOT cancel winning queued V
    const c = w.addNode('Carol', { guild: 'G1', realBudget: true });
    c.setCombat(true);
    c.exec(`AzNet.Wire.Enqueue(${luaStr(winFrame)}, "GUILD", nil, AzNet.Wire.PRI_NORMAL, ${JSON.stringify(v1.id)}, nil, { ts = ${T} })`);
    const b2 = c.json('AzNet.Wire.stats.suppressedEcho');
    c.setCombat(false);
    c.deliverAddon('AzNet1', loseFrame, 'GUILD', 'Bob Forever');
    assert.equal(c.json('AzNet.Wire.stats.suppressedEcho'), b2, 'Losing same-second V must NOT cancel queued winner');
  });

  test('F3-T2-3: Multi-flip chain (+1 -> -1 -> 0 -> +1) while queued sends only final +1', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "FlipChain", body = "B" }))');
    w.tickAll(8, 0.25);

    alice.setCombat(true);
    let ts = 1700000010;
    for (const val of [1, -1, 0, 1]) {
      alice.setServerTime(ts++);
      alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, ${val}))`);
    }
    w.wireLog.length = 0;
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);

    const vs = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && f.chatType === 'GUILD' && p.startsWith('E\tV\t'));
    assert.equal(vs, 1);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 1);
  });

  test('F3-T2-4: Different voter (author2, kid2) on same target never collides', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "DiffVoter", body = "B" }))');
    w.tickAll(8, 0.25);

    const bobV = craftSignedEnvelopeLua(bob, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: 1700001006 });
    alice.setCombat(true);
    alice.setServerTime(1700001005);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    const before = alice.json('AzNet.Wire.stats.suppressedEcho');
    alice.setCombat(false);
    alice.deliverAddon('AzNet1', bobV.frame, 'GUILD', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.stats.suppressedEcho'), before);
    w.wireLog.length = 0;
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);
    assert.equal(w.wireLog.some(f => f.from === 'Alice Forever' && f.chatType === 'GUILD' && f.text.startsWith('E\tV\t')), true);
  });

  test('F3-T2-5: V on different targets P1 vs P2 by same voter never collides', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "T1", body = "B" }))');
    const p2 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "T2", body = "B" }))');
    w.tickAll(10, 0.25);

    alice.setCombat(true);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1)); assert(AzNet.Vote(${JSON.stringify(p2.id)}, -1))`);
    const v1Frame = alice.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(AzNet.Store.MakeEnvId("V", AzNet.Identity().author, AzNet.Identity().kid, AzNet.Now(), ${JSON.stringify(p1.id)} .. "\\t1")))`);
    alice.setCombat(false);
    alice.deliverAddon('AzNet1', v1Frame, 'GUILD', 'Bob Forever');
    w.wireLog.length = 0;
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);

    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p2.id)}).score`), -1, 'V on P2 must still transmit');
  });
});

describe('Tier 2 — F4 Boundaries & Negative (5 tests)', () => {
  test('F4-T2-1: Newer timestamp T+1 ALWAYS beats any tiebroken T', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "NewBeatsTie", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    alice.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');

    const cur = alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`);
    const loserVal = cur === 1 ? -1 : 1;
    const vNew = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t${loserVal}`, ts: T + 1 });
    alice.deliverAddon('AzNet1', vNew.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', vNew.frame, 'WHISPER', 'Carol Forever');

    assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), loserVal);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), loserVal);
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
  });

  test('F4-T2-2: Older timestamp T-1 NEVER beats T and IS negative-cached', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "OldFail", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 10;
    const vT = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const vOld = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T - 1 });

    const res = alice.json(`(function()
      assert(AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(vT.frame)}), "Carol Forever"))
      local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(vOld.frame)}), "Carol Forever")
      return { ok = ok, why = why, rej = AzNet.Store.IsRejected(${JSON.stringify(vT.id)}, ${T - 1}), sc = AzNet.GetScore(${JSON.stringify(p1.id)}).score }
    end)()`);
    assert.equal(res.ok, false);
    assert.equal(res.why, 'duplicate');
    assert.equal(res.rej, true);
    assert.equal(res.sc, 1);
  });

  test('F4-T2-3: Invalid signature on winning-tiebreak V_bad(ts=T) does NOT overwrite valid V_loser(ts=T)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "BadSig", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });

    const flipFirstSigChar = `
      local first = sig:sub(1, 1)
      return (first == "A" and "B" or "A") .. sig:sub(2)
    `;

    // Direction A: v1(-1) valid first, then v2(+1) with corrupted first sig char
    const resA = alice.json(`(function()
      local e1 = AzNet.Wire.DecodeEnvelope(${luaStr(v1.frame)})
      assert(AzNet.Store.IngestEnvelope(e1, "Carol Forever"))
      local e2 = AzNet.Wire.DecodeEnvelope(${luaStr(v2.frame)})
      local sig = e2.sig
      e2.sig = (function() ${flipFirstSigChar} end)()
      local ok, why = AzNet.Store.IngestEnvelope(e2, "Carol Forever")
      return { ok = ok, why = why, sc = AzNet.GetScore(${JSON.stringify(p1.id)}).score }
    end)()`);

    // Direction B: v2(+1) valid first, then v1(-1) with corrupted first sig char
    const resB = bob.json(`(function()
      local e2 = AzNet.Wire.DecodeEnvelope(${luaStr(v2.frame)})
      assert(AzNet.Store.IngestEnvelope(e2, "Carol Forever"))
      local e1 = AzNet.Wire.DecodeEnvelope(${luaStr(v1.frame)})
      local sig = e1.sig
      e1.sig = (function() ${flipFirstSigChar} end)()
      local ok, why = AzNet.Store.IngestEnvelope(e1, "Carol Forever")
      return { ok = ok, why = why, sc = AzNet.GetScore(${JSON.stringify(p1.id)}).score }
    end)()`);

    assert.equal(resA.ok, false);
    assert.equal(resB.ok, false);
    assert.equal(resA.sc, -1, 'Direction A must keep valid -1 vote intact');
    assert.equal(resB.sc, 1, 'Direction B must keep valid +1 vote intact');
    assert.ok(['invalid signature', 'duplicate'].includes(resA.why), `Unexpected resA.why=${resA.why}`);
    assert.ok(['invalid signature', 'duplicate'].includes(resB.why), `Unexpected resB.why=${resB.why}`);
    assert.equal(
      resA.why === 'invalid signature' || resB.why === 'invalid signature',
      true,
      `Whichever tiebreak direction wins must reject the bad signature with "invalid signature" (A=${resA.why}, B=${resB.why})`,
    );
  });

  test('F4-T2-4: Re-emitting "vote" event only when replacement actually wins', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const bob = w.addNode('Bob');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "EvVote", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    const probe = w.addNode('Probe');
    probe.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');
    probe.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    const winVal = probe.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`);
    const winner = winVal === 1 ? v1 : v2;
    const loser = winVal === 1 ? v2 : v1;

    alice.exec('__vHits = {}; AzNet.On("vote", function(v) table.insert(__vHits, v.val) end)');
    alice.deliverAddon('AzNet1', loser.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', winner.frame, 'WHISPER', 'Carol Forever');
    assert.equal(alice.json('#__vHits'), 2);
    assert.equal(alice.json('__vHits[2]'), winVal);

    bob.exec('__vHits = {}; AzNet.On("vote", function(v) table.insert(__vHits, v.val) end)');
    bob.deliverAddon('AzNet1', winner.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', loser.frame, 'WHISPER', 'Carol Forever');
    assert.equal(bob.json('#__vHits'), 1);
    assert.equal(bob.json('__vHits[1]'), winVal);
  });

  test('F4-T2-5: Store.Digest() matches Store.RebuildIndex() after same-second replacement', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const carol = w.addNode('Carol');
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "DigTie", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1`, ts: T });

    alice.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    const res = alice.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return { d1 = d1, c1 = c1, m1 = m1, d2 = d2, c2 = c2, m2 = m2 }
    end)()`);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
    assert.equal(res.m1, res.m2);
  });
});

describe('Tier 2 — F5 Boundaries & Negative (5 tests)', () => {
  test('F5-T2-1: Rapid repeated S\\tQ 0.0 flood from single sender is bounded', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSha: true, fastSig: true });
    alice.exec(`
      __syncs = 0
      AzNet.On("sync", function() __syncs = __syncs + 1 end)
      for i = 1, 30 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "F5_" .. i, body = "b" }))
      end
    `);
    alice.setTime(10);
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("m")))');
    w.wireLog.length = 0;
    for (let i = 1; i <= 25; i++) {
      const dg = `00000000000000${String(i).padStart(2, '0')}`;
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire(dg)}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever');
      alice.advanceTime(0.05);
    }
    alice.tick(0.25, 8);
    assert.ok(alice.json('__syncs') <= 2, `Repeated S\\tQ 0.0 probes must be bounded (<= 2 sync bursts), got ${alice.json('__syncs')}`);
  });

  test('F5-T2-2: Repeated S\\tQ 0.0 on GUILD (addressed to Alice) also bounded', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true });
    alice.exec(`
      __syncs = 0
      AzNet.On("sync", function() __syncs = __syncs + 1 end)
      for i = 1, 20 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "FG_" .. i, body = "b" }))
      end
    `);
    alice.setTime(10);
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("g")))');
    for (let i = 1; i <= 15; i++) {
      const dg = `00000000000001${String(i).padStart(2, '0')}`;
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire(dg)}\t0.0\t${bf}\tAlice Forever`, 'GUILD', 'Mallory Forever');
      alice.advanceTime(0.05);
    }
    alice.tick(0.25, 8);
    assert.ok(alice.json('__syncs') <= 2, `GUILD S\\tQ 0.0 flood must be bounded, got ${alice.json('__syncs')}`);
  });

  test('F5-T2-3: Matched peerDigest == myDigest short-circuits before MissingForBloom', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    alice.exec(`
      __syncs = 0
      AzNet.On("sync", function() __syncs = __syncs + 1 end)
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Match", body = "b" }))
    `);
    const dg = alice.json('AzNet.Store.Digest()');
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("x")))');
    w.wireLog.length = 0;
    for (let i = 0; i < 20; i++) {
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire(dg)}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever');
    }
    alice.tick(0.25, 4);
    assert.equal(alice.json('__syncs'), 0);
    assert.equal(w.wireLog.length, 0);
  });

  test('F5-T2-4: Invalid shard specs (0.5, 4.2, neg) rejected before scan', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Sh", body = "b" }))');
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("x")))');
    const dg = V1Ref.hexToWire('1111222233334444');
    w.wireLog.length = 0;
    alice.deliverAddon('AzNet1', `S\tQ\t${dg}\t0.5\t${bf}`, 'WHISPER', 'Mallory Forever');
    alice.deliverAddon('AzNet1', `S\tQ\t${dg}\t4.2\t${bf}`, 'WHISPER', 'Mallory Forever');
    alice.deliverAddon('AzNet1', `S\tQ\t${dg}\t-1.0\t${bf}`, 'WHISPER', 'Mallory Forever');
    alice.tick(0.25, 4);
    assert.equal(w.wireLog.length, 0);
    assert.deepEqual(getFailureKeys(alice), []);
  });

  test('F5-T2-5: S\\tA (answer) with 0.0 does not loop into S\\tQ/S\\tA ping-pong', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { fastSig: true });
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "NoLoop", body = "b" }))');
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("a")))');
    const dg = V1Ref.hexToWire('1111222233334444');
    w.wireLog.length = 0;
    for (let i = 0; i < 10; i++) {
      alice.deliverAddon('AzNet1', `S\tA\t${dg}\t0.0\t${bf}`, 'WHISPER', 'Bob Forever');
    }
    alice.tick(0.25, 6);
    const saReplies = w.wireLog.filter(f => f.text.startsWith('S\tA\t'));
    assert.equal(saReplies.length, 0, 'S\\tA must never be answered with S\\tA');
  });
});

describe('Tier 2 — F6 Boundaries & Negative (5 tests)', () => {
  function seedN(node, count, { app = 'scrolls', tsExpr = 'now - 5000', prefix = 'K', mute = false } = {}) {
    node.exec(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local users = math.max(1, math.ceil(${count} / 20))
      local made = 0
      for u = 1, users do
        local author = ${JSON.stringify(prefix)} .. "U" .. u .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair(${JSON.stringify(prefix)} .. "_" .. u)
        local c = { author = author, kid = kid, pub = pub, ts = now - 100000, sig = C.Sign(priv, pub, S.CertSignString(author, kid, pub, now - 100000)) }
        assert(S.IngestCert(c, nil))
        ${mute ? 'AzNet.Mute(author, true)' : ''}
        for j = 1, 20 do
          made = made + 1
          if made > ${count} then break end
          local ts = (${tsExpr}) + made
          local wire = S.BuildBodyWire("P", { app = ${JSON.stringify(app)}, board = "g", title = ${JSON.stringify(prefix)} .. made, body = "b" })
          local env = { kind = "P", author = author, kid = kid, ts = ts, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("P", author, kid, ts, "A", wire)), wire = wire }
          assert(S.IngestEnvelope(env, nil))
        end
        if made >= ${count} then break end
      end
    end)()`);
  }

  test('F6-T2-1: Exact 1500 items does NOT trigger GC', () => {
    const w = createConformanceWorld();
    const node = w.addNode('Exact1500', { fastSha: true, fastSig: true });
    seedN(node, 1500, { prefix: 'Ex' });
    const res = node.json('(function() local _, c = AzNet.Store.Digest() return { c = c, evicted = AzNet.Store.stats.evicted } end)()');
    assert.equal(res.c, 1500);
    assert.equal(res.evicted, 0);
  });

  test('F6-T2-2: Expired and muted items evicted before live unverified', () => {
    const w = createConformanceWorld();
    const node = w.addNode('ExpMute', { fastSha: true, fastSig: true });
    // 40 items near TTL edge (now - TTL_SECONDS + 5), 100 muted, 1360 live (= 1500 <= MAX_ENVS, zero premature GC)
    seedN(node, 40, { tsExpr: 'now - AzNet.Store.TTL_SECONDS + 5', prefix: 'Exp' });
    seedN(node, 100, { tsExpr: 'now - 1000', prefix: 'Mut', mute: true });
    seedN(node, 1360, { tsExpr: 'now - 2000', prefix: 'Liv' });

    // Advance 200 s so the 40 Exp items expire (1460 non-expired), then add 41 more -> item 1 purges 40 Exp, item 41 hits 1501 -> GC evicts down to <= 1425
    node.advanceTime(200);
    seedN(node, 41, { tsExpr: 'now - 100', prefix: 'New' });

    const res = node.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      local expInDb, mutedInDb = 0, 0
      for _, e in pairs(AzNet.RealmDB().envs) do
        if type(e.author) == "string" then
          if e.author:sub(1, 3) == "Exp" then expInDb = expInDb + 1
          elseif e.author:sub(1, 3) == "Mut" then mutedInDb = mutedInDb + 1 end
        end
      end
      local livCount = #AzNet.QueryPosts({ app = "scrolls", limit = 2000 })
      return { d1 = d1, d2 = d2, c1 = c1, c2 = c2, expInDb = expInDb, mutedInDb = mutedInDb, livCount = livCount }
    end)()`);
    assert.ok(res.c1 <= 1425, `Expected GC hysteresis <= 1425, got ${res.c1}`);
    assert.equal(res.expInDb, 0, 'All 40 expired items must be evicted');
    assert.ok(res.mutedInDb <= 24, `Expected >= 76 of 100 muted items removed from rdb.envs, got ${res.mutedInDb} remaining`);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
    assert.equal(res.livCount, 1401, 'All 1401 live unmuted posts (1360 + 41) must survive ahead of muted items');
  });

  test('F6-T2-3: idx.maxTs recomputed accurately when highest-ts item is evicted', () => {
    const w = createConformanceWorld();
    const node = w.addNode('MaxTsGC', { fastSha: true, fastSig: true });
    const baseNow = node.json('AzNet.Now()');
    seedN(node, 1500, { tsExpr: 'now - 5000', prefix: 'Base' });
    // Insert 1 muted item with ts = baseNow + 200 (within MAX_SKEW=300, strictly higher than baseNow - 5000 + 1500)
    seedN(node, 1, { tsExpr: `${baseNow + 200}`, prefix: 'HighMut', mute: true });

    const res = node.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return { m1 = m1, m2 = m2, d1 = d1, d2 = d2, c1 = c1, c2 = c2 }
    end)()`);
    assert.equal(res.m1, res.m2, 'maxTs after GC must match RebuildIndex() when highest-ts item is evicted');
    assert.equal(res.d1, res.d2);
    assert.ok(res.m1 < baseNow + 200);
  });

  test('F6-T2-4: Store.Digest() sync parity between Node A (GCd) and Node B (fresh)', () => {
    const w = createConformanceWorld();
    const nodeA = w.addNode('GCA', { fastSha: true, fastSig: true });
    const nodeB = w.addNode('GCB', { fastSha: true, fastSig: true });
    seedN(nodeA, 1550, { prefix: 'Parity' });

    const parity = nodeA.json(`(function()
      local S = AzNet.Store
      local d1, c1, m1 = S.Digest()
      local frames = {}
      local seenCerts = {}
      for id, e in pairs(AzNet.RealmDB().envs) do
        local c = S.GetCert(e.author, e.kid)
        if c and not seenCerts[e.author .. ":" .. e.kid] then
          seenCerts[e.author .. ":" .. e.kid] = true
          frames[#frames + 1] = c
        end
      end
      return { d1 = d1, c1 = c1, m1 = m1 }
    end)()`);
    // Copy surviving envs from A to B
    nodeB.exec(`
      local S = AzNet.Store
      -- Read serialized frames from nodeA
    `);
    const exported = nodeA.json(`(function()
      local out = {}
      for id in pairs(AzNet.RealmDB().envs) do
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(id))
      end
      return out
    end)()`);
    for (const f of exported) {
      nodeB.exec(`assert(AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(f)}), nil))`);
    }

    assert.equal(nodeB.json('AzNet.Store.Digest()'), parity.d1);
    const bfB = nodeB.exec('return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("par", 0, 0))');
    const missCount = nodeA.json(`(function()
      local _, _, mc = AzNet.Store.MissingForBloom(AzNet.Crypto.BloomDecode(${luaStr(bfB)}), 100, 0, 0)
      return mc
    end)()`);
    assert.equal(missCount, 0);
  });

  test('F6-T2-5: GC evicting a P updates QueryPosts / GetThread / Digest cleanly', () => {
    const w = createConformanceWorld();
    const node = w.addNode('VictimGC', { fastSha: true, fastSig: true });
    // Create 1 very old muted P with an attached R and V, then push past 1500
    const ids = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local priv, pub, kid = C.GenerateKeyPair("vic")
      local author = "Vic Forever"
      assert(S.IngestCert({ author = author, kid = kid, pub = pub, ts = now - 100000, sig = C.Sign(priv, pub, S.CertSignString(author, kid, pub, now - 100000)) }, nil))
      AzNet.Mute(author, true)
      local pw = S.BuildBodyWire("P", { app = "scrolls", board = "g", title = "VicP", body = "VicB" })
      local pTs = now - 100000
      local pEnv = { kind = "P", author = author, kid = kid, ts = pTs, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("P", author, kid, pTs, "A", pw)), wire = pw }
      local _, pStored = assert(S.IngestEnvelope(pEnv, nil))
      local rw = S.BuildBodyWire("R", { app = "scrolls", root = pStored.id, parent = pStored.id, body = "VicRep" })
      local rEnv = { kind = "R", author = author, kid = kid, ts = pTs + 1, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("R", author, kid, pTs + 1, "A", rw)), wire = rw }
      assert(S.IngestEnvelope(rEnv, nil))
      local vw = S.BuildBodyWire("V", { target = pStored.id, val = 1 })
      local vEnv = { kind = "V", author = author, kid = kid, ts = pTs + 2, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("V", author, kid, pTs + 2, "A", vw)), wire = vw }
      assert(S.IngestEnvelope(vEnv, nil))
      return { pId = pStored.id }
    end)()`);
    seedN(node, 1500, { prefix: 'Fill' });

    const res = node.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return {
        gpNil = AzNet.GetPost(${JSON.stringify(ids.pId)}) == nil,
        thNil = AzNet.GetThread(${JSON.stringify(ids.pId)}).post == nil,
        d1 = d1, d2 = d2, c1 = c1, c2 = c2,
      }
    end)()`);
    assert.equal(res.gpNil, true);
    assert.equal(res.thNil, true);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
  });
});

describe('Tier 2 — F7 Boundaries & Negative (5 tests)', () => {
  test('F7-T2-1: Invalid Vote(P1, 2) mid-burst returns (nil, "invalid_vote") without cancelling valid vote', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "BadMid", body = "B" }))');
    w.tickAll(8, 0.25);

    const res = alice.json(`(function()
      local s1 = assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))
      local s2, err = AzNet.Vote(${JSON.stringify(p1.id)}, 2)
      return { s1 = s1.myVote, s2Nil = s2 == nil, err = err, cur = AzNet.GetScore(${JSON.stringify(p1.id)}).myVote }
    end)()`);
    assert.equal(res.s1, 1);
    assert.equal(res.s2Nil, true);
    assert.equal(res.err, 'invalid_vote');
    assert.equal(res.cur, 1);

    w.tickAll(45, 0.25);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 1);
  });

  test('F7-T2-2: Pre-ready AzNet.Vote still returns (nil, "not_ready")', () => {
    const w = createConformanceWorld();
    const node = w.addNode('PreReady', { skipLogin: true });
    const res = node.json('(function() local s, e = AzNet.Vote("p1", 1) return { isNil = s == nil, err = e } end)()');
    assert.equal(res.isNil, true);
    assert.equal(res.err, 'not_ready');
  });

  test('F7-T2-3: Vote-to-0 after +1 in burst cancels net vote on peer', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "ZeroV", body = "B" }))');
    w.tickAll(8, 0.25);

    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    alice.advanceTime(0.05);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 0))`);
    assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 0);

    w.tickAll(45, 0.25);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 0);
  });

  test('F7-T2-4: Debounced vote during lockdown waits for lockdown exit + jitter', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "LockV", body = "B" }))');
    w.tickAll(8, 0.25);
    w.wireLog.length = 0;

    alice.setCombat(true);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1)); assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);
    alice.tick(0.5, 4);
    assert.equal(w.wireLog.filter(f => f.from === 'Alice Forever').length, 0);

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('F7-T2-5: Store.Digest() and GetScore() reflect committed local vote immediately after Vote()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "ImmCommit", body = "B" }))');
    const preDg = alice.json('AzNet.Store.Digest()');
    const sc = alice.json(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1))`);
    const postDg = alice.json('AzNet.Store.Digest()');
    assert.equal(sc.myVote, 1);
    assert.notEqual(postDg, preDg, 'Local Store.Digest() must update immediately on Vote()');
  });
});

describe('Tier 2 — F8 Boundaries & Negative (5 tests)', () => {
  test('F8-T2-1: MakeBeacon() on empty store also emits "A" and valid kidF', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice');
    const id = alice.json('AzNet.Identity()');
    const b = alice.exec('return AzNet.Sync.MakeBeacon()');
    const parts = b.split('\t');
    assert.equal(parts[4], '0');
    assert.equal(parts[5], 'A');
    assert.equal(V1Ref.b64FromWire(parts[2], 6), id.kid);
  });

  test('F8-T2-2: Inbound B with non-"A" maxTs64 from unpatched v1 peer still accepted', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const kp = V1Ref.genKeyPair('LegacyPeer');
    const bV1 = ['B', '1N1', V1Ref.b64ToWire(kp.kid), V1Ref.hexToWire('0000000000000000'), '0', 'B1x9K', V1Ref.b64ToWire(kp.pub), ''].join('\t');
    alice.deliverAddon('AzNet1', bV1, 'GUILD', 'Legacy Forever');
    const peer = alice.json('AzNet.Peers()').find(p => p.name === 'Legacy Forever');
    assert.ok(peer);
    assert.equal(peer.kid, kp.kid);
  });

  test('F8-T2-3: Inbound B with missing kidF (empty field 3) safely rejected', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const kp = V1Ref.genKeyPair('NoKid');
    const badB = ['B', '1N1', '', V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(kp.pub), ''].join('\t');
    alice.deliverAddon('AzNet1', badB, 'GUILD', 'Bad Forever');
    assert.equal(alice.json('#AzNet.Peers()'), 0);
    assert.deepEqual(getFailureKeys(alice), []);
  });

  test('F8-T2-4: B beacon length stays <= 250 bytes (MAX_FRAME) with maxTs="A"', () => {
    const w = createConformanceWorld();
    for (let i = 1; i <= 10; i++) {
      const n = w.addNode(`Len${i}`);
      n.exec(`assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "L${i}", body = "B" }))`);
      const b = n.exec('return AzNet.Sync.MakeBeacon()');
      assert.ok(b.length <= 250, `Beacon length ${b.length} > 250`);
      assert.equal(b.includes('\0'), false);
    }
  });

  test('F8-T2-5: Foreign-ruleset B with maxTs="A" on BNET triggers polite foreign retell', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { ruleset: 'N', region: 1, realBudget: true });
    const bob = w.addNode('Bob', { ruleset: 'P', region: 1, realBudget: true });
    w.linkBnet(alice, bob);

    const bForeign = bob.exec('return AzNet.Sync.MakeBeacon()');
    w.bnetLog.length = 0;
    alice.deliverBnet('AzNet1', bForeign, bob.gameAccountID);
    alice.tick(0.25, 6);

    const reply = w.bnetLog.find(f => f.from === 'Alice' && f.text.startsWith('B\t'));
    assert.ok(reply, 'Alice must reply with her own B beacon on foreign ruleset B');
    assert.equal(reply.text.split('\t')[5], 'A');
  });
});

describe('Tier 2 — F9 Boundaries & Negative (5 tests)', () => {
  test('F9-T2-1: Spoofed/invalid E (from relay OR direct sender) claiming pinned author does NOT overwrite Peers()', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');

    // 1) Relay spoof with valid kp2 claiming Bob Forever -> shadowed by direct key
    const kp2 = V1Ref.genKeyPair('SpoofE');
    const ts = alice.json('AzNet.Now()');
    const wire = 'scrolls\ttavern\tSpoof\tBody\t';
    const pow = V1Ref.mintPoW(V1Ref.envStem('P', 'Bob Forever', kp2.kid, ts, wire), 6);
    const sig = V1Ref.sign(kp2.priv, kp2.pub, V1Ref.envSignString('N1', 'P', 'Bob Forever', kp2.kid, ts, pow, wire));
    const spoofFrame = ['E', 'P', 'Bob Forever', V1Ref.b64ToWire(kp2.pub), V1Ref.encodeInt(ts), pow, V1Ref.b64ToWire(sig), wire].join('\t');

    const ing = alice.json(`(function()
      local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(spoofFrame)}), "Mallory Forever")
      return { ok = ok, why = why }
    end)()`);
    assert.equal(ing.ok, false);
    assert.equal(ing.why, 'shadowed by direct key');
    alice.deliverAddon('AzNet1', spoofFrame, 'WHISPER', 'Mallory Forever');
    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);

    // 2) Forged E delivered with sender == author ("Bob Forever") and invalid signature ->
    // exercises Sync.lua:1621 (sender == env.author) TouchPeer guard!
    const badSig = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
    const badDirectFrame = ['E', 'P', 'Bob Forever', V1Ref.b64ToWire(kp2.pub), V1Ref.encodeInt(ts + 1), pow, V1Ref.b64ToWire(badSig), wire].join('\t');
    alice.deliverAddon('AzNet1', badDirectFrame, 'WHISPER', 'Bob Forever');
    assert.equal(
      alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid,
      bobId.kid,
      'Rejected E with sender == author must NOT poison Peers().kid via Sync.lua:1621 TouchPeer',
    );
  });

  test('F9-T2-2: Legitimate B with kidF mismatch does NOT echo-cancel K_<kid_fake>', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    const fakeKid = 'BADKID99';

    alice.setCombat(true);
    alice.exec(`AzNet.Wire.Enqueue("K\\tBob Forever\\t...", "GUILD", nil, AzNet.Wire.PRI_NORMAL, ${JSON.stringify('K_' + fakeKid)})`);
    const pre = alice.json('AzNet.Wire.stats.suppressedEcho');
    alice.setCombat(false);
    const badB = ['B', '1N1', V1Ref.b64ToWire(fakeKid), V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(bobId.pub), ''].join('\t');
    alice.deliverAddon('AzNet1', badB, 'GUILD', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.stats.suppressedEcho'), pre);
  });

  test('F9-T2-3: S and W frames (passing kid=nil to TouchPeer) preserve existing pinned kid', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)'), 'WHISPER', 'Bob Forever');
    alice.deliverAddon('AzNet1', 'W\tmissing_1\tAlice Forever', 'WHISPER', 'Bob Forever');

    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);
  });

  test('F9-T2-4: Empty or invalid-length kidF in B rejected cleanly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const kp = V1Ref.genKeyPair('BadLen');
    for (const badBytes of [Buffer.alloc(5, 65), Buffer.alloc(7, 65)]) {
      const badB = ['B', '1N1', V1Ref.esc(badBytes), V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(kp.pub), ''].join('\t');
      alice.deliverAddon('AzNet1', badB, 'GUILD', 'BadLen Forever');
    }
    assert.equal(alice.json('#AzNet.Peers()'), 0);
    assert.deepEqual(getFailureKeys(alice), []);
  });

  test('F9-T2-5: Valid PinDirectKey upgrade on B emits "cert" snapshot if upgrading from TRUST_GOSSIP', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: null });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Upgrade", body = "B" }))');
    const pFrame = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);

    // Alice first learns Bob's key via relay from Carol (TRUST_GOSSIP)
    alice.deliverAddon('AzNet1', pFrame, 'WHISPER', 'Carol Forever');
    alice.exec('__certs = {}; AzNet.On("cert", function(c) table.insert(__certs, c) end)');

    // Later Bob directly sends B on GUILD
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');
    const certs = alice.json('__certs');
    assert.ok(certs.some(c => c.author === 'Bob Forever' && c.trust === 2 && c.verified === true), 'Upgrading cert to TRUST_DIRECT must emit "cert"');
    const peer = alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever');
    assert.equal(peer.trust, 2);
  });
});

describe('Tier 2 — F10 Boundaries & Negative (6 tests)', () => {
  test('F10-T2-1: deferredIn.at keeps A.MonoTime() (catch-up does NOT stall with wall clock 1.75e9)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.setTime(100);
    bob.setTime(100);
    alice.setServerTime(1750000000);
    bob.setServerTime(1750000000);

    bob.exec(`
      for i = 1, 10 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "CU_" .. i, body = "Catchup" }))
      end
    `);
    // Alice hears Bob's beacon and sends S\tQ, then enters 3s lockdown as Bob's E frames arrive
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');
    alice.setCombat(true);
    const sq = alice.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');
    bob.deliverAddon('AzNet1', sq, 'WHISPER', 'Alice Forever');
    bob.tick(0.5, 16); // delivers into Alice's deferredIn during lockdown

    alice.setTime(103);
    bob.setTime(103);
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(30, 0.5);

    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
  });

  test('F10-T2-2: Exceeding 64 in deferredIn NEVER falls through to synchronous onPayloadFn in lockdown', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true });
    alice.setCombat(true);
    const senders = Array.from({ length: 7 }, (_, i) => w.addNode(`Snd${i}`, { guild: null, fastSha: true, fastSig: true }));
    const batches = senders.map(s => s.json(`(function()
      local out = {}
      for i = 1, 10 do
        local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = ${JSON.stringify(s.name)} .. "_" .. i, body = "b" }))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`));

    for (let s = 0; s < 7; s++) {
      for (const f of batches[s]) alice.deliverAddon('AzNet1', f, 'GUILD', `${senders[s].name} Forever`);
    }
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 64);
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 6);
    assert.equal(alice.json('AzNet.Store.stats.accepted'), 0, 'Nothing may verify synchronously in lockdown');
  });

  test('F10-T2-3: Re-entering combat mid-jitter cancels/re-holds outbound until next exit', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    alice.setTime(50);
    alice.setCombat(true);
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "ReEnter", body = "B" }))');

    w.wireLog.length = 0;
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    alice.tick(0.25, 1); // 50.25 -> still inside jitter (or even if jitter=0 edge, wait)
    alice.setCombat(true);
    alice.setTime(50.5);
    alice.tick(0.5, 18); // advance to 59.5 while back in combat
    const sentDuringRecombat = w.wireLog.filter(f => f.from === 'Alice Forever' && f.atMono >= 50.5);
    assert.equal(sentDuringRecombat.length, 0, 'Re-entering combat must hold outbound until next exit');

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 40; i++) alice.tick(0.25, 1);
    assert.ok(w.wireLog.some(f => f.from === 'Alice Forever' && f.text.startsWith('E\tP\t')));
  });

  test('F10-T2-4: ENCOUNTER_END triggers same DrainEvents + outbound jitter as PLAYER_REGEN_ENABLED', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "EncIn", body = "B" }))');
    const pFrame = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);

    alice.exec('__encSeen = 0; AzNet.On("post", function() __encSeen = __encSeen + 1 end)');
    alice.setTime(50);
    alice.setEncounter(true);
    alice.deliverAddon('AzNet1', pFrame, 'GUILD', 'Bob Forever');
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "EncOut", body = "B" }))');
    assert.equal(alice.json('__encSeen'), 0);

    w.wireLog.length = 0;
    alice.setEncounter(false);
    alice.fire('ENCOUNTER_END');
    alice.exec('AzNet.Wire.DrainDeferred()');
    assert.equal(alice.json('__encSeen'), 1, 'ENCOUNTER_END must drain deferred events/inbound immediately');
    assert.equal(w.wireLog.length, 0, 'ENCOUNTER_END must apply outbound exit jitter');

    for (let i = 0; i < 40; i++) alice.tick(0.25, 1);
    assert.ok(w.wireLog.some(f => f.from === 'Alice Forever' && f.text.startsWith('E\tP\t')));
  });

  test('F10-T2-5: Frame budget >= 2.0 ms in non-lockdown defers excess frames into deferredIn fairly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true });
    const sA = w.addNode('SA', { guild: null, fastSha: true, fastSig: true });
    const sB = w.addNode('SB', { guild: null, fastSha: true, fastSig: true });
    const aF = sA.json('(function() local o={} for i=1,12 do local p=assert(AzNet.PublishPost({app="scrolls",board="g",title="A"..i,body="b"})) o[i]=AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id)) end return o end)()');
    const bF = sB.json('(function() local o={} for i=1,4 do local p=assert(AzNet.PublishPost({app="scrolls",board="g",title="B"..i,body="b"})) o[i]=AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id)) end return o end)()');

    alice.setTime(200);
    alice.setProfStep(2.5);
    for (const f of aF) alice.deliverAddon('AzNet1', f, 'GUILD', 'SA Forever');
    for (const f of bF) alice.deliverAddon('AzNet1', f, 'GUILD', 'SB Forever');

    assert.ok(alice.json('AzNet.Wire.DeferredCount()') >= 14, 'Frames past 2.0ms budget must defer into deferredIn');
    alice.setProfStep(1.0);
    alice.exec('AzNet.Wire.DrainDeferred(); AzNet.Wire.DrainDeferred()');
    const posts = alice.json('AzNet.QueryPosts({ app = "scrolls", limit = 20 })');
    assert.equal(posts.some(p => p.author === 'SB Forever'), true, 'Fairness drain must serve SB promptly');
  });

  test('F10-T2-6: M packed frame containing 3 small payloads in lockdown obeys per-sender fairness', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true });
    const honest = w.addNode('Honest', { guild: null, fastSha: true, fastSig: true });
    const hFrames = honest.json('(function() local o={} for i=1,4 do local p=assert(AzNet.PublishPost({app="scrolls",board="g",title="MH"..i,body="b"})) o[i]=AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id)) end return o end)()');

    alice.setCombat(true);
    // 22 M frames x 3 small W payloads each = 66 (> 64 DEFERRED_IN_MAX) deliveries (~720 B <= 2,500 B M10 shield)
    let packBytes = 0;
    for (let i = 1; i <= 22; i++) {
      const p1 = `W\tm_${i}_1`, p2 = `W\tm_${i}_2`, p3 = `W\tm_${i}_3`;
      const m = `M\t${p1.length}:${p1}\t${p2.length}:${p2}\t${p3.length}:${p3}`;
      packBytes += m.length;
      alice.deliverAddon('AzNet1', m, 'GUILD', 'PackFlood Forever');
    }
    assert.ok(packBytes <= 2500, `PackFlood total bytes ${packBytes} must stay <= 2500 B M10 shield`);
    for (const f of hFrames) alice.deliverAddon('AzNet1', f, 'GUILD', 'Honest Forever');

    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 64);
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 6, 'At least 6 excess M-unpacked flood payloads must be dropped');

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 30; i++) alice.exec('AzNet.Wire.DrainDeferred()');
    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 10 })'), 4, 'Honest sender 4 items must survive M-packed flood in deferredIn');
  });
});

describe('Tier 2 — F11 Boundaries & Negative (6 tests)', () => {
  test('F11-T2-1: M10 leaky/sliding shield boundary at 2,500 B & recovery after 10 s', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    alice.setTime(100);
    for (let i = 1; i <= 10; i++) {
      alice.deliverAddon('AzNet1', `W\tb_${String(i).padStart(2, '0')}_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever'); // 10 * 250 = 2500 B
    }
    assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 0, 'Exact 2,500 B must be accepted');

    alice.advanceTime(0.5);
    alice.deliverAddon('AzNet1', `W\tb_11_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever');
    assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 1, '2,750 B within 10 s must drop');

    alice.advanceTime(10.5); // t = 111.0
    const preRecv = alice.json('AzNet.Wire.stats.framesRecv');
    alice.deliverAddon('AzNet1', `W\tb_12_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever');
    assert.equal(alice.json('AzNet.Wire.stats.framesRecv'), preRecv + 1, 'After 10.5s decay, new 250 B frame must be accepted');
  });

  test('F11-T2-2: M1 work conservation — sole active app uses 100% of app bandwidth', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      for i = 1, 5 do assert(AzNet.RegisterApp({ id = "app" .. i })) end
      for i = 1, 12 do
        AzNet.Wire.Enqueue("E\\tP\\tsole_" .. i .. "_" .. string.rep("z", 120), "GUILD", nil, AzNet.Wire.PRI_LOW, "s_" .. i, true, { app = "app1", from = "P1" })
      end
    `);
    w.wireLog.length = 0;
    // With MSG_BURST=3, MSG_PER_SEC=0.19, 12 non-packable frames need ~48s (< 60s LOW_TTL_BCAST)
    for (let s = 0; s < 110; s++) alice.tick(0.5, 1); // 55s
    assert.equal(w.wireLog.filter(f => f.text.includes('sole_')).length, 12);
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);
  });

  test('F11-T2-3: Wire.Enqueue without meta (7th arg omitted) still succeeds cleanly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const res = alice.json(`(function()
      local W = AzNet.Wire
      local ok1 = W.Enqueue("B\\t1N1\\taaa", "GUILD", nil, W.PRI_NORMAL, "nometa_b")
      local ok2 = W.Enqueue("E\\tP\\tbbb", "GUILD", nil, W.PRI_LOW, "nometa_e")
      W.Flush()
      return { ok1 = ok1, ok2 = ok2 }
    end)()`);
    assert.equal(res.ok1, true);
    assert.equal(res.ok2, true);
    assert.ok(w.wireLog.length >= 1);
  });

  test('F11-T2-4: M packing across/within children keeps frame <= 250 B and preserves payloads', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "PackM", body = "B" }))');
    w.tickAll(8, 0.25);

    // Queue 6 small V frames across scrolls and unscoped
    const vFrames = [];
    for (let i = 1; i <= 6; i++) {
      const voter = w.addNode(`Voter${i}`, { guild: 'G1', realBudget: true });
      vFrames.push(craftSignedEnvelopeLua(voter, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: alice.json('AzNet.Now()') + i }));
    }
    w.wireLog.length = 0;
    alice.exec(`assert(AzNet.RegisterApp({ id = "scrolls" }))`);
    for (let i = 0; i < 6; i++) {
      const app = i < 3 ? 'scrolls' : '__unscoped__';
      alice.exec(`AzNet.Wire.Enqueue(${luaStr(vFrames[i].frame)}, "GUILD", nil, AzNet.Wire.PRI_NORMAL, ${JSON.stringify('vk_' + i)}, nil, { app = ${JSON.stringify(app)} })`);
    }
    alice.tick(0.25, 32);

    assert.equal(w.wireLog.some(f => f.text.startsWith('M\t')), true, 'Expected at least one M packed frame');
    for (const f of w.wireLog) {
      assert.ok(f.text.length <= 250, `Packed frame ${f.text.length} > 250`);
      assert.equal(f.text.includes('\0'), false);
    }
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).up`), 6);
  });

  test('F11-T2-5: Pre-ready / invalid IsAppRegistered & unattached D in EnvApp', () => {
    const w = createConformanceWorld();
    const node = w.addNode('PreAttr', { skipLogin: true });
    const res = node.json(`(function()
      local hasReg = type(AzNet.IsAppRegistered) == "function"
      local hasEnvApp = type(AzNet.Store.EnvApp) == "function"
      if not hasReg or not hasEnvApp then return { hasReg = hasReg, hasEnvApp = hasEnvApp } end
      return {
        hasReg = true,
        hasEnvApp = true,
        rNil = AzNet.IsAppRegistered(nil),
        rNum = AzNet.IsAppRegistered(123),
        rEmpty = AzNet.IsAppRegistered(""),
        rStr = AzNet.IsAppRegistered("scrolls"),
        envMissingD = AzNet.Store.EnvApp({ kind = "D", data = { target = "missing_id" } }),
      }
    end)()`);
    assert.equal(res.hasReg, true, 'AzNet.IsAppRegistered must exist');
    assert.equal(res.hasEnvApp, true, 'Store.EnvApp must exist');
    assert.equal(res.rNil, false);
    assert.equal(res.rNum, false);
    assert.equal(res.rEmpty, false);
    assert.equal(res.rStr, false);
    assert.equal(res.envMissingD, '__unscoped__');
  });

  test('F11-T2-6: M3 interactive bucket refills slowly (~1 / 30 s) and does not stay permanently depleted', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 6 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "DrainBurst" .. i, body = string.rep("x", 130) }))
      end
    `);
    for (let s = 0; s < 30; s++) alice.tick(0.5, 1); // drain initial burst
    alice.advanceTime(65); // refill M3 interactive bucket
    alice.tick(0.5, 2);

    w.wireLog.length = 0;
    alice.exec(`
      local W = AzNet.Wire
      for i = 1, 15 do
        W.Enqueue("E\\tP\\tbulk_sc_" .. i .. "_" .. string.rep("b", 120), "GUILD", nil, W.PRI_HIGH, "bsc_" .. i, true, { app = "scrolls", from = "P1", interactive = false })
      end
      assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "RefilledUrgent", body = string.rep("u", 130) }))
    `);
    for (let s = 0; s < 10; s++) alice.tick(0.5, 1);

    const idxUrgent = w.wireLog.findIndex(f => f.text.includes('RefilledUrgent'));
    assert.ok(idxUrgent >= 0 && idxUrgent <= 4, `Refilled M3 interactive post must transmit ahead of bulk backlog (index ${idxUrgent})`);
  });
});

describe('Tier 2 — F12 Boundaries & Negative (5 tests)', () => {
  const limitsPath = path.join(__dirname, 'loadsim', 'client-limits.json');
  const rawLimits = JSON.parse(fs.readFileSync(limitsPath, 'utf8'));

  test('F12-T2-1: Unprobed Forever 1.60.1 properties strictly remain verified: false', () => {
    const f = rawLimits.profiles.forever;
    assert.equal(f.validChatTypes.verified, false);
    assert.equal(f.say.verified, false);
    assert.equal(f.prefixThrottle.verified.perSec, false);
    assert.equal(f.prefixThrottle.verified.exemptionLiftedInInstances, false);
    assert.equal(f.offlineWhisper.verified, false);
    assert.equal(f.lockdown.verified, false);
    assert.equal(f.restrictedAccounts.verified, false);
    assert.equal(f.maxFrameBytes.verified, false);
  });

  test('F12-T2-2: Battle.net max frame size & invalid UTF-8 remain verified: false (untested)', () => {
    const f = rawLimits.profiles.forever;
    assert.equal(f.maxFrameBytes.verified, false);
    for (const [k, v] of Object.entries(f)) {
      if (!v || typeof v !== 'object') continue;
      const lower = k.toLowerCase();
      const rawTxt = JSON.stringify(v).toLowerCase();
      if (lower.includes('utf8') || lower.includes('utf_8') || lower === 'bnet') {
        assert.notEqual(v.verified, true, `${k}.verified must NOT be boolean true`);
      }
      if ('maxFrameBytes' in v || rawTxt.includes('4078') || lower.includes('utf8') || lower.includes('utf_8')) {
        assert.notEqual(v.verified, true, `${k}.verified must NOT mark maxFrameBytes/4078/utf8 as true`);
      }
      if ('invalidUtf8' in v) {
        assert.notEqual(v.invalidUtf8, true, `${k}.invalidUtf8 must not be true`);
      }
      if (v.verified && typeof v.verified === 'object') {
        for (const [subK, subV] of Object.entries(v.verified)) {
          const sl = subK.toLowerCase();
          if (sl.includes('maxframe') || sl.includes('maxsize') || sl.includes('utf8') || sl.includes('utf_8') || sl.includes('4078') || (lower === 'bnet' && sl.includes('throttle'))) {
            assert.equal(subV, false, `${k}.${subK} must remain false`);
          }
        }
      }
    }
  });

  test('F12-T2-3: resolveProfile / limitProfile unverified list omits verified byte 1-255 and includes unverified items', () => {
    const p = resolveProfile({ limits: 'forever' });
    for (const reqUnv of ['validChatTypes', 'say', 'prefixThrottle.perSec', 'prefixThrottle.exemptionLiftedInInstances', 'offlineWhisper', 'lockdown', 'restrictedAccounts', 'maxFrameBytes']) {
      assert.equal(p.unverified.includes(reqUnv), true, `Expected ${reqUnv} in unverified list`);
    }
    const byteKeyUnverified = p.unverified.some(item => {
      const l = item.toLowerCase();
      return (l.includes('byte') && !l.includes('maxframe')) && (l.includes('255') || l.includes('pass'));
    });
    assert.equal(byteKeyUnverified, false, 'Verified byte 1-255 pass-through must not appear as unverified');
  });

  test('F12-T2-4: none, retail, and classic-yell profiles remain intact & valid', () => {
    const f = resolveProfile({ limits: 'forever' });
    const r = resolveProfile({ limits: 'retail' });
    const c = resolveProfile({ limits: 'classic-yell' });
    const n = resolveProfile({ limits: 'none' });
    assert.equal(f.enforce, true);
    assert.equal(r.enforce, true);
    assert.equal(c.yell, true);
    assert.equal(n.enforce, false);
    assert.throws(() => resolveProfile({ limits: 'does-not-exist' }));
  });

  test('F12-T2-5: Wire-level byte 1-255 round-trip (Wire.Esc / Wire.Unesc) produces zero NUL bytes', () => {
    const w = createConformanceWorld();
    const node = w.addNode('ByteRT');
    const allBytes = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) allBytes[i] = i;
    const rawStr = allBytes.toString('latin1');

    const esc = node.exec(`return AzNet.Wire.Esc(${luaStr(rawStr)})`);
    assert.equal(esc.includes('\0'), false, 'Wire.Esc must NEVER emit NUL (0x00)');
    for (let i = 0; i < esc.length; i++) {
      const code = esc.charCodeAt(i);
      assert.ok(code >= 1 && code <= 255, `Byte ${code} outside 1..255`);
    }
    const rt = node.exec(`return AzNet.Wire.Unesc(${luaStr(esc)})`);
    assert.equal(rt, rawStr, 'Wire.Unesc(Wire.Esc(all 256 bytes)) must round-trip identically');
  });
});

// ============================================================================
// TIER 3 — CROSS-FEATURE PAIRWISE COMBINATIONS (14 tests)
// ============================================================================

describe('Tier 3 — Cross-Feature Pairwise Combinations (14 tests)', () => {
  test('T3-01 (F1 + F3): Stale extended V does NOT cancel newer queued V and is not neg-cached', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "T301", body = "B" }))');
    w.tickAll(8, 0.25);

    const staleExtV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1\tscrolls\textV`, ts: 1700000010 });
    alice.setCombat(true);
    alice.setServerTime(1700000015);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);
    alice.setCombat(false);
    alice.deliverAddon('AzNet1', staleExtV.frame, 'GUILD', 'Bob Forever');
    assert.equal(alice.json(`AzNet.Store.IsRejected(${JSON.stringify(staleExtV.id)}, 1700000010)`), false);

    alice.fire('PLAYER_REGEN_ENABLED');
    w.tickAll(45, 0.25);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('T3-02 (F1 + F4): Two extended same-second votes arrive in opposite orders and converge identically', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { realBudget: true });
    const bob = w.addNode('Bob', { realBudget: true });
    const carol = w.addNode('Carol', { realBudget: true });
    const p1 = carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "T302", body = "B" }))');
    const T = carol.json('AzNet.Now()') + 5;
    const v1 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t1\textA`, ts: T });
    const v2 = craftSignedEnvelopeLua(carol, { kind: 'V', bodyWire: `${p1.id}\t-1\textB`, ts: T });

    alice.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v2.frame, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', v1.frame, 'WHISPER', 'Carol Forever');

    const aScore = alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`);
    const bScore = bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)})`);
    assert.equal(alice.json(`AzNet.Store.RawEnvelope(${JSON.stringify(v1.id)}) ~= nil`), true, 'Alice must store extended V envelope');
    assert.equal(bob.json(`AzNet.Store.RawEnvelope(${JSON.stringify(v1.id)}) ~= nil`), true, 'Bob must store extended V envelope');
    assert.notEqual(alice.json('AzNet.Store.Digest()'), '0000000000000000', 'Store Digest must be non-empty');
    assert.equal(alice.json('AzNet.Store.stats.rejectedSchema'), 0);
    assert.equal(bob.json('AzNet.Store.stats.rejectedSchema'), 0);
    assert.equal(aScore.up + aScore.down, 1, 'Exactly one winning vote must be counted');
    assert.ok(aScore.score === 1 || aScore.score === -1);
    assert.deepEqual(aScore, bScore);
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
    assert.equal(alice.json(`AzNet.Store.IsRejected(${JSON.stringify(v1.id)}, ${T})`), false);
  });

  test('T3-03 (F1 + F8): Step-1 emits B(maxTs="A", kidF) + ext P to both v1 peer and Step-1 peer', () => {
    const w = createConformanceWorld();
    const s1A = w.addNode('Step1A', { guild: 'G1', realBudget: true });
    const s1B = w.addNode('Step1B', { guild: 'G1', realBudget: true });
    const v1 = w.attachStrictV1Peer('V1Peer', { guild: 'G1' });

    const stdP = s1A.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Std", body = "V1Ok" }))');
    const extP = craftSignedEnvelopeLua(s1A, { kind: 'P', bodyWire: 'scrolls\tg\tExtP\tExtB\t\text1' });
    const extB = `${s1A.exec('return AzNet.Sync.MakeBeacon()')}\textB`;

    // Deliver standard post + beacon to v1 and Step-1, plus extended B & P
    w.tickAll(12, 0.25);
    s1B.deliverAddon('AzNet1', extB, 'GUILD', 'Step1A Forever');
    s1B.deliverAddon('AzNet1', extP.frame, 'GUILD', 'Step1A Forever');
    v1.receive('AzNet1', s1A.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Step1A Forever');

    assert.equal(v1.crashed, false);
    assert.ok(v1.peers.has('Step1A Forever'), 'v1 peer must accept Step-1 B(maxTs="A", kidF)');
    assert.ok(v1.envs.has(stdP.id), 'v1 peer must store standard P');
    assert.ok(s1B.json(`AzNet.GetPost(${JSON.stringify(extP.id)})`), 'Step-1 peer must store extended P');
    assert.equal(s1B.json(`AzNet.Store.IsRejected(${JSON.stringify(extP.id)}, ${extP.ts})`), false);
  });

  test('T3-04 (F1 + F2): Extended P over BNET under numeric throttle 3 preserves raw env.wire', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, bob);
    alice.setBnetQueue([3]);

    const extP = craftSignedEnvelopeLua(alice, { kind: 'P', bodyWire: 'scrolls\tg\tBNetExt\tBodyText\ttag\text1\text2' });
    const ing = alice.json(`(function()
      local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(extP.frame)}), AzNet.Identity().author)
      if ok then
        AzNet.Wire.Enqueue(${luaStr(extP.frame)}, "BNET", ${bob.gameAccountID}, AzNet.Wire.PRI_HIGH, ${JSON.stringify(extP.id)}, nil, { app = "scrolls" })
        AzNet.Wire.Flush()
      end
      return { ok = ok, why = why }
    end)()`);
    assert.equal(ing.ok, true, ing.why);
    assert.equal(alice.json('AzNet.Wire.stats.throttledOut'), 1);
    alice.advanceTime(10);
    w.tickAll(16, 0.5);

    const bobPost = bob.json(`AzNet.GetPost(${JSON.stringify(extP.id)})`);
    assert.ok(bobPost);
    assert.equal(bob.exec(`return AzNet.Store.RawEnvelope(${JSON.stringify(extP.id)}).wire`), extP.env.wire);
  });

  test('T3-05 (F2 + F11): BNET bridge DRR prevents noisy from starving scrolls & CONTROL across throttle 3', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { faction: 'Horde', fastSha: true, fastSig: true, realBudget: true });
    w.linkBnet(alice, bob);
    alice.setBnetQueue([3, 0, 3]);

    alice.exec(`
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      for i = 1, 20 do
        W.Enqueue("E\\tP\\tnoisy_" .. i .. "_" .. string.rep("n", 110), "BNET", ${bob.gameAccountID}, W.PRI_LOW, "bn_n_" .. i, true, { app = "noisy", from = "P1" })
      end
      for i = 1, 6 do
        W.Enqueue("E\\tP\\tscrolls_" .. i .. "_" .. string.rep("s", 110), "BNET", ${bob.gameAccountID}, W.PRI_LOW, "bn_s_" .. i, true, { app = "scrolls", from = "P2" })
      end
      W.Enqueue(AzNet.Sync.MakeBeacon(), "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_bcn")
    `);
    for (let s = 0; s < 40; s++) alice.tick(0.5, 1);

    const sentScrolls = w.bnetLog.filter(f => f.delivered && f.text.includes('scrolls_')).length;
    const sentCtl = w.bnetLog.filter(f => f.delivered && f.text.startsWith('B\t')).length;
    assert.ok(sentCtl >= 1, 'CONTROL BNET frame must not be starved');
    assert.ok(sentScrolls >= 2, `scrolls must share BNET fairly across throttle recoveries (got ${sentScrolls})`);
  });

  test('T3-06 (F3 + F7): Stale inbound V does NOT cancel debounced local Vote burst', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "T306", body = "B" }))');
    w.tickAll(8, 0.25);

    const oldV = craftSignedEnvelopeLua(alice, { kind: 'V', bodyWire: `${p1.id}\t1`, ts: 1700000010 });
    alice.setServerTime(1700000020);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1)); assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);
    alice.deliverAddon('AzNet1', oldV.frame, 'GUILD', 'Bob Forever');
    w.tickAll(45, 0.25);

    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('T3-07 (F4 + F6): Same-second tiebroken V + TRUST_DIRECT P survive GC and match RebuildIndex()', () => {
    const w = createConformanceWorld();
    const node = w.addNode('Node', { fastSha: true, fastSig: true });
    const ids = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local pPriv, pPub, pKid = C.GenerateKeyPair("directP")
      assert(S.IngestCert({ author = "DirAuthor Forever", kid = pKid, pub = pPub, ts = now - 50000, sig = C.Sign(pPriv, pPub, S.CertSignString("DirAuthor Forever", pKid, pPub, now - 50000)) }, "DirAuthor Forever"))
      local pw = S.BuildBodyWire("P", { app = "scrolls", board = "g", title = "KeepMe", body = "Direct" })
      local _, pSt = assert(S.IngestEnvelope({ kind = "P", author = "DirAuthor Forever", kid = pKid, ts = now - 40000, pow = "A", sig = C.Sign(pPriv, pPub, S.EnvSignString("P", "DirAuthor Forever", pKid, now - 40000, "A", pw)), wire = pw }, "DirAuthor Forever"))

      local vPriv, vPub, vKid = C.GenerateKeyPair("voter")
      assert(S.IngestCert({ author = "Voter Forever", kid = vKid, pub = vPub, ts = now - 50000, sig = C.Sign(vPriv, vPub, S.CertSignString("Voter Forever", vKid, vPub, now - 50000)) }, "Voter Forever"))
      local T = now - 100
      for _, val in ipairs({ 1, -1 }) do
        local vw = S.BuildBodyWire("V", { target = pSt.id, val = val })
        S.IngestEnvelope({ kind = "V", author = "Voter Forever", kid = vKid, ts = T, pow = "A", sig = C.Sign(vPriv, vPub, S.EnvSignString("V", "Voter Forever", vKid, T, "A", vw)), wire = vw }, "Voter Forever")
      end
      return { pId = pSt.id, scoreBefore = AzNet.GetScore(pSt.id).score }
    end)()`);

    // Seed 1499 unverified items (2 + 1499 = 1501) to trigger GC on final insert
    node.exec(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local made = 0
      for u = 1, 75 do
        local a = "Bulk" .. u .. " Forever"
        local pr, pu, ki = C.GenerateKeyPair("bk" .. u)
        assert(S.IngestCert({ author = a, kid = ki, pub = pu, ts = now - 10000, sig = C.Sign(pr, pu, S.CertSignString(a, ki, pu, now - 10000)) }, nil))
        for j = 1, 20 do
          made = made + 1
          if made > 1499 then break end
          local pw = S.BuildBodyWire("P", { app = "lfg", board = "g", title = "B" .. made, body = "b" })
          assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, ts = now - 5000 + made, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, now - 5000 + made, "A", pw)), wire = pw }, nil))
        end
        if made >= 1499 then break end
      end
    end)()`);

    const after = node.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return { d1 = d1, d2 = d2, c1 = c1, c2 = c2, hasP = AzNet.GetPost(${JSON.stringify(ids.pId)}) ~= nil, sc = AzNet.GetScore(${JSON.stringify(ids.pId)}).score }
    end)()`);
    assert.ok(after.c1 <= 1425);
    assert.equal(after.hasP, true);
    assert.equal(after.sc, ids.scoreBefore);
    assert.equal(after.d1, after.d2);
  });

  test('T3-08 (F5 + F11): M10 drops >2500B S\\tQ 0.0 flood while CONTROL delivers honest Bob S\\tA and P', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 10 do assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "A" .. i, body = "b" })) end
    `);
    alice.setTime(100);
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("z")))');
    for (let i = 1; i <= 18; i++) {
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire('0000000000000001')}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever'); // 18 * ~165 = ~2970 B > 2500 B
    }
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 1);

    const bobSQ = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 2)');
    alice.deliverAddon('AzNet1', bobSQ, 'WHISPER', 'Bob Forever');
    w.tickAll(24, 0.5);
    assert.ok(bob.json('#AzNet.QueryPosts({ app = "scrolls", limit = 20 })') > 0);
  });

  test('T3-09 (F6 + F11): GC fair-share preserves scrolls while M1/M3 DRR transmits new scrolls post promptly', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function seed(app, count, prefix)
        local made = 0
        for u = 1, math.ceil(count / 20) do
          local a = prefix .. u .. " Forever"
          local pr, pu, ki = C.GenerateKeyPair(prefix .. u)
          assert(S.IngestCert({ author = a, kid = ki, pub = pu, ts = now - 10000, sig = C.Sign(pr, pu, S.CertSignString(a, ki, pu, now - 10000)) }, nil))
          for j = 1, 20 do
            made = made + 1
            if made > count then break end
            local pw = S.BuildBodyWire("P", { app = app, board = "g", title = prefix .. made, body = "b" })
            assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, ts = now - 5000 + made, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, now - 5000 + made, "A", pw)), wire = pw }, nil))
          end
          if made >= count then break end
        end
      end
      seed("scrolls", 150, "Sc")
      seed("noisy", 1400, "No")
    `);
    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 300 })'), 150);

    w.wireLog.length = 0;
    alice.exec(`
      for i = 1, 15 do
        AzNet.Wire.Enqueue("E\\tP\\tn_" .. i .. "_" .. string.rep("n", 120), "GUILD", nil, AzNet.Wire.PRI_HIGH, "nq_" .. i, nil, { app = "noisy" })
      end
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "P_new_scrolls", body = string.rep("s", 120) }))
    `);
    for (let s = 0; s < 16; s++) alice.tick(0.5, 1);
    const idx = w.wireLog.findIndex(f => f.text.includes('P_new_scrolls'));
    assert.ok(idx >= 0 && idx < 10, `P_new_scrolls must transmit promptly ahead of noisy backlog (index ${idx})`);
  });

  test('T3-10 (F7 + F10): Vote burst during lockdown commits locally, drains events at exit, sends coalesced -1 after jitter', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "T310", body = "B" }))');
    w.tickAll(8, 0.25);

    alice.exec('__vEv = {}; AzNet.On("vote", function(v) table.insert(__vEv, v.val) end)');
    alice.setTime(50);
    alice.setCombat(true);
    alice.exec(`assert(AzNet.Vote(${JSON.stringify(p1.id)}, 1)); assert(AzNet.Vote(${JSON.stringify(p1.id)}, -1))`);
    assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).myVote`), -1);
    assert.equal(alice.json('#__vEv'), 0, 'Events deferred during combat');

    w.wireLog.length = 0;
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    assert.deepEqual(alice.json('__vEv'), [1, -1], 'Deferred vote events drain immediately on exit');
    assert.equal(w.wireLog.filter(f => f.from === 'Alice Forever').length, 0, 'Outbound held by 0-8s jitter');

    w.tickAll(45, 0.25);
    const sentV = countWirePayloads(w.wireLog, (f, p) => f.from === 'Alice Forever' && p.startsWith('E\tV\t'));
    assert.equal(sentV, 1);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);
  });

  test('T3-11 (F8 + F9): Valid B(maxTs="A", kid1) pins kid1; forged B(maxTs="A", kid_bad) blocked', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });
    const bobId = bob.json('AzNet.Identity()');
    const validB = bob.exec('return AzNet.Sync.MakeBeacon()');
    assert.equal(validB.split('\t')[5], 'A');
    alice.deliverAddon('AzNet1', validB, 'GUILD', 'Bob Forever');

    const badB = ['B', '1N1', V1Ref.b64ToWire('BADKID01'), V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(bobId.pub), ''].join('\t');
    alice.deliverAddon('AzNet1', badB, 'GUILD', 'Bob Forever');
    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);
  });

  test('T3-12 (F9 + F10): Attacker forged B/E in lockdown does not poison Peers() or starve honest deferredIn', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const carol = w.addNode('Carol', { guild: 'G1', realBudget: true });
    const bobId = bob.json('AzNet.Identity()');
    const validB = bob.exec('return AzNet.Sync.MakeBeacon()');
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "HonestBob", body = "B" }))');
    const validP = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p1.id)}))`);
    const carolFrames = carol.json(`(function()
      local out = {}
      for i = 1, 4 do
        local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "CarolH" .. i, body = "B" }))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);

    // Mismatched kid != KeyId(bobId.pub) so PinDirectKey rejects it; TouchPeer guard must block it!
    const badB = ['B', '1N1', V1Ref.b64ToWire('FAKEKID1'), V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(bobId.pub), ''].join('\t');
    assert.ok(validP.length + 30 * badB.length <= 2500, 'Bob frames must stay <= 2500 B M10 shield');
    assert.ok(32 * badB.length <= 2500, 'Mallory frames must stay <= 2500 B M10 shield');

    alice.deliverAddon('AzNet1', validB, 'GUILD', 'Bob Forever');
    alice.setCombat(true);
    // validP enters Bob's deferredIn queue BEFORE the 30 forged badBs (so badBs drain AFTER validP)
    alice.deliverAddon('AzNet1', validP, 'GUILD', 'Bob Forever');
    for (let i = 0; i < 30; i++) alice.deliverAddon('AzNet1', badB, 'GUILD', 'Bob Forever');
    for (let i = 0; i < 32; i++) alice.deliverAddon('AzNet1', badB, 'GUILD', 'Mallory Forever');
    for (const f of carolFrames) alice.deliverAddon('AzNet1', f, 'GUILD', 'Carol Forever');

    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 64, 'deferredIn must reach DEFERRED_IN_MAX = 64');
    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') >= 3, 'Excess flood frames past 64 must be dropped');

    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 30; i++) alice.exec('AzNet.Wire.DrainDeferred()');

    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid, 'Forged Bs draining after validP must NOT poison kid');
    assert.ok(alice.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'Bob honest post must survive');
    assert.equal(
      alice.json('AzNet.QueryPosts({ app = "scrolls", author = "Carol Forever", limit = 10 })').length,
      4,
      'All 4 honest Carol posts must survive deferredIn saturation',
    );
  });

  test('T3-13 (F5 + F10): S\\tQ 0.0 probes + honest E posts in lockdown preserve MonoTime catch-up & fairness', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSha: true, fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { guild: null, fastSha: true, fastSig: true });
    alice.setTime(100);
    bob.setTime(100);
    alice.setServerTime(1750000000);
    bob.setServerTime(1750000000);
    alice.exec('__syncs = 0; AzNet.On("sync", function() __syncs = __syncs + 1 end)');
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "HostP", body = "B" }))');

    const bobFrames = bob.json('(function() local o={} for i=1,5 do local p=assert(AzNet.PublishPost({app="scrolls",board="g",title="Bob"..i,body="b"})) o[i]=AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id)) end return o end)()');
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("m")))');

    alice.setCombat(true);
    for (let i = 0; i < 30; i++) {
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire('0000000000000009')}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever');
    }
    for (const f of bobFrames) alice.deliverAddon('AzNet1', f, 'WHISPER', 'Bob Forever');

    alice.setTime(103);
    alice.setCombat(false);
    alice.fire('PLAYER_REGEN_ENABLED');
    for (let i = 0; i < 30; i++) alice.exec('AzNet.Wire.DrainDeferred()');

    assert.equal(alice.json('#AzNet.QueryPosts({ app = "scrolls", limit = 20 })'), 6);
    assert.ok(alice.json('__syncs') <= 2);
  });

  test('T3-14 (F1 + F12): Byte 1-255 safety + extended C1 P transmitted over GUILD and BNET', () => {
    const w = createConformanceWorld();
    const profile = resolveProfile({ limits: 'forever' });
    assert.equal(profile.maxFrame, 255);

    const alice = w.addNode('Alice', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const guildie = w.addNode('Guildie', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const horde = w.addNode('HordeB', { faction: 'Horde', realBudget: true });
    w.linkBnet(alice, horde);

    const hiBytes = Buffer.from([0x80, 0x99, 0xfe, 0xff, 0xc3, 0xa9]).toString('latin1');
    const extP = craftSignedEnvelopeLua(alice, {
      kind: 'P',
      bodyWire: `scrolls\tg\tHiByte\tBody ${hiBytes}\t\textMeta_${V1Ref.esc(Buffer.from([0x00, 0x01, 0x09, 0xff]))}`,
    });
    const ing = alice.json(`(function()
      local ok, why = AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(extP.frame)}), AzNet.Identity().author)
      if ok then
        AzNet.Wire.Enqueue(${luaStr(extP.frame)}, "GUILD", nil, AzNet.Wire.PRI_HIGH, "g_" .. ${JSON.stringify(extP.id)}, nil, { app = "scrolls" })
        AzNet.Wire.Enqueue(${luaStr(extP.frame)}, "BNET", ${horde.gameAccountID}, AzNet.Wire.PRI_HIGH, "b_" .. ${JSON.stringify(extP.id)}, nil, { app = "scrolls" })
      end
      return { ok = ok, why = why }
    end)()`);
    assert.equal(ing.ok, true, ing.why);
    w.tickAll(24, 0.5);

    for (const f of [...w.wireLog, ...w.bnetLog]) {
      assert.ok(f.text.length <= 255);
      assert.equal(f.text.includes('\0'), false);
    }
    assert.ok(guildie.json(`AzNet.GetPost(${JSON.stringify(extP.id)})`));
    assert.ok(horde.json(`AzNet.GetPost(${JSON.stringify(extP.id)})`));
  });
});

// ============================================================================
// TIER 4 — REAL-WORLD END-TO-END APPLICATION SCENARIOS (7 tests)
// ============================================================================

describe('Tier 4 — Real-World E2E Scenarios (7 tests)', () => {
  test('T4-01: M6(c) Mixed-Version Convergence (Unpatched v1 Peers + Step-1 Extended Peers)', () => {
    const w = createConformanceWorld();
    // Guild A: 2 Step-1 nodes + 2 strict-v1 peers
    const a1 = w.addNode('A1', { guild: 'GuildA', realBudget: true });
    const a2 = w.addNode('A2', { guild: 'GuildA', realBudget: true });
    const v1A1 = w.attachStrictV1Peer('V1A1', { guild: 'GuildA' });
    const v1A2 = w.attachStrictV1Peer('V1A2', { guild: 'GuildA' });
    // Guild B: 1 Step-1 + 1 strict-v1, bridged via WHISPER to A1
    const b1 = w.addNode('B1', { guild: 'GuildB', realBudget: true });
    const v1B1 = w.attachStrictV1Peer('V1B1', { guild: 'GuildB' });
    w.linkCharFriend(a1, b1);

    // Standard v1 posts authored by both Step-1 and v1 peers
    const pA1 = a1.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "StdFromS1", body = "Hello" }))');
    const pV1 = v1A1.authorPost({ app: 'scrolls', board: 'tavern', title: 'StdFromV1', body: 'Legacy' });
    const pB1 = v1B1.authorPost({ app: 'scrolls', board: 'tavern', title: 'StdFromGuildB', body: 'Bridge' });

    // Deliver standard v1 posts into the guilds + bridge
    v1A1.broadcastAll('GUILD');
    v1B1.broadcastAll('GUILD');
    for (let r = 0; r < 30; r++) {
      if (r % 8 === 0) {
        a1.exec('AzNet.SyncNow()');
        b1.exec('AzNet.SyncNow()');
        v1A1.sendFrame(v1A1.makeBeacon(), 'GUILD');
        v1A2.sendFrame(v1A2.makeBeacon(), 'GUILD');
        v1B1.sendFrame(v1B1.makeBeacon(), 'GUILD');
      }
      w.tickAll(4, 0.5);
    }

    // Strict v1 peers must accept Step-1 beacons and converge on all standard v1 items without crashing
    for (const vp of [v1A1, v1A2, v1B1]) {
      assert.equal(vp.crashed, false);
      assert.ok(vp.envs.has(pA1.id), `${vp.name} must store Step-1 standard post`);
      assert.ok(vp.envs.has(pV1.id), `${vp.name} must store v1 GuildA post`);
    }
    assert.ok(a1.json(`AzNet.GetPost(${JSON.stringify(pB1.id)})`));
    assert.ok(a2.json(`AzNet.GetPost(${JSON.stringify(pB1.id)})`));

    // Now Step-1 peer authors extended C1 P, V, and R items
    const extP = craftSignedEnvelopeLua(a1, { kind: 'P', bodyWire: 'scrolls\ttavern\tExtM6\tBodyM6\ttag1\tfeat_v2' });
    const extV = craftSignedEnvelopeLua(a2, { kind: 'V', bodyWire: `${extP.id}\t1\textV` });
    a1.exec(`assert(AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(extP.frame)}), "A1 Forever"))`);
    a2.deliverAddon('AzNet1', extP.frame, 'GUILD', 'A1 Forever');
    b1.deliverAddon('AzNet1', extP.frame, 'WHISPER', 'A1 Forever');
    a2.exec(`assert(AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(extV.frame)}), "A2 Forever"))`);
    a1.deliverAddon('AzNet1', extV.frame, 'GUILD', 'A2 Forever');
    b1.deliverAddon('AzNet1', extV.frame, 'WHISPER', 'A2 Forever');

    // Also verify strict v1 peers do not crash if exposed to extended frames
    v1A1.receive('AzNet1', extP.frame, 'GUILD', 'A1 Forever');
    v1A1.receive('AzNet1', `${a1.exec('return AzNet.Sync.MakeBeacon()')}\textB`, 'GUILD', 'A1 Forever');
    assert.equal(v1A1.crashed, false);

    // All Step-1 nodes achieve identical Store.Digest() and zero neg-cache on extended items
    assert.equal(a1.json('AzNet.Store.Digest()'), a2.json('AzNet.Store.Digest()'));
    assert.equal(a1.json('AzNet.Store.Digest()'), b1.json('AzNet.Store.Digest()'));
    assert.equal(a2.json(`AzNet.Store.IsRejected(${JSON.stringify(extP.id)}, ${extP.ts})`), false);
  });

  test('T4-02: Raid-End Recovery Burst (12 nodes, 0-8 s Jitter + deferredIn + M1/M3)', () => {
    const w = createConformanceWorld();
    const raiders = [];
    for (let i = 1; i <= 12; i++) {
      const r = w.addNode(`Raid${i}`, { guild: 'RaidGuild', party: 'RaidParty', raid: true, fastSha: true, fastSig: true, realBudget: true });
      r.exec(`
        assert(AzNet.RegisterApp({ id = "raidloot" }))
        assert(AzNet.RegisterApp({ id = "scrolls" }))
        __evCount = 0
        AzNet.On("post", function() __evCount = __evCount + 1 end)
      `);
      raiders.push(r);
    }

    // Enter 30s encounter lockdown
    for (const r of raiders) r.setEncounter(true);
    const postIds = [];
    for (let i = 0; i < 12; i++) {
      const p = raiders[i].json(`assert(AzNet.PublishPost({ app = ${i % 2 === 0 ? '"raidloot"' : '"scrolls"'}, board = "g", title = "Loot${i}", body = "Drop" }))`);
      postIds.push(p.id);
    }
    for (let i = 0; i < 12; i++) {
      raiders[i].exec(`assert(AzNet.Vote(${JSON.stringify(postIds[(i + 1) % 12])}, 1)); assert(AzNet.Vote(${JSON.stringify(postIds[(i + 1) % 12])}, -1))`);
    }
    assert.equal(w.wireLog.length, 0, 'Zero frames may leave during 30s encounter');

    for (const r of raiders) r.advanceTime(30);
    const exitAt = Number(raiders[0].exec('return __mock.t'));
    for (const r of raiders) {
      r.setEncounter(false);
      r.fire('ENCOUNTER_END');
    }

    // Step 45s post-combat
    for (let step = 0; step < 180; step++) {
      w.tickAll(1, 0.25);
    }

    const firstPosts = [];
    for (const r of raiders) {
      const full = `${r.name} Forever`;
      const hit = w.wireLog.find(f => f.from === full && unpackWirePayloads(f.text).some(p => p.startsWith('E\tP\t')));
      assert.ok(hit, `${full} must transmit post`);
      firstPosts.push(hit.atMono);
      assert.equal(r.json('AzNet.Wire.stats.droppedInFlood'), 0);
      assert.equal(r.json('#AzNet.QueryPosts({ app = "raidloot", limit = 20 })') + r.json('#AzNet.QueryPosts({ app = "scrolls", limit = 20 })'), 12);
    }
    const spread = Math.max(...firstPosts) - Math.min(...firstPosts);
    assert.ok(spread > 1.0 && Math.min(...firstPosts) >= exitAt, `12-node outbound burst must stagger via jitter (spread=${spread})`);
  });

  test('T4-03: Noisy / Buggy Addon Coexistence (Vote Storm + noisy Flood vs scrolls)', () => {
    const w = createConformanceWorld();
    const n1 = w.addNode('N1', { guild: 'G1', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    const n2 = w.addNode('N2', { guild: 'G1', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    const n3 = w.addNode('N3', { guild: 'G1', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    const bnet = w.addNode('BNetBridge', { faction: 'Horde', fastSha: true, fastSig: true, realBudget: true });
    w.linkBnet(n1, bnet);

    for (const n of [n1, n2, n3, bnet]) {
      n.exec('assert(AzNet.RegisterApp({ id = "noisy" })); assert(AzNet.RegisterApp({ id = "scrolls" }))');
    }

    const targetP = n2.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Target", body = "Target" }))');
    w.tickAll(10, 0.25);
    w.wireLog.length = 0;

    // N1 noisy vote storm: 31 Vote() calls spaced over 1.55s (0.05s ticks), ending on +1 (vs -1 on burst #4)
    n1.exec('__voteOk = true');
    for (let i = 1; i <= 31; i++) {
      const val = i % 2 === 1 ? 1 : -1;
      n1.exec(`local sc, err = AzNet.Vote(${JSON.stringify(targetP.id)}, ${val}); if not sc or err ~= nil then __voteOk = false end`);
      n1.tick(0.05, 1);
    }
    assert.equal(n1.json('__voteOk'), true, 'All 31 Vote() calls must succeed immediately with zero error');

    n1.exec(`
      for i = 1, 25 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "Noise" .. i, body = string.rep("x", 120) }))
      end
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Sc1", body = "Clean1" }))
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "Sc2", body = "Clean2" }))
    `);

    const n2Sc = n2.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "N2Sc", body = "Hi" }))');
    // Cold-joining N4 catches up scrolls
    const n4 = w.addNode('N4', { guild: 'G1', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    n4.exec('assert(AzNet.RegisterApp({ id = "scrolls" }))');

    // Phase 1: first 40s -> scrolls posts Sc1/Sc2 must transmit early while noisy backlog is still draining
    for (let s = 0; s < 80; s++) {
      if (s === 0 || s === 25) {
        n1.exec('AzNet.SyncNow()');
        n4.exec('AzNet.SyncNow()');
      }
      w.tickAll(1, 0.5);
    }
    const sc1Early = w.wireLog.some(f => f.from === 'N1 Forever' && f.text.includes('Sc1'));
    const sc2Early = w.wireLog.some(f => f.from === 'N1 Forever' && f.text.includes('Sc2'));
    const noisySentAt40 = w.wireLog.filter(f => f.from === 'N1 Forever' && f.text.includes('Noise')).length;
    assert.equal(sc1Early && sc2Early, true, `scrolls posts Sc1/Sc2 must transmit early within 40s ahead of noisy backlog (noisySent=${noisySentAt40})`);
    assert.ok(noisySentAt40 < 20, `noisy backlog must still be draining at 40s (got ${noisySentAt40}/25)`);

    // Phase 2: finish remaining 80s (120s total) to verify convergence across guild + BNET
    for (let s = 0; s < 160; s++) {
      if (s % 32 === 0) {
        n1.exec('AzNet.SyncNow()');
        n4.exec('AzNet.SyncNow()');
      }
      w.tickAll(1, 0.5);
    }

    const vSent = countWirePayloads(w.wireLog, (f, p) => f.from === 'N1 Forever' && p.startsWith('E\tV\t'));
    assert.ok(vSent < 10, `31 noisy votes must coalesce << 31 wire frames (got ${vSent})`);
    assert.equal(n2.json(`AzNet.GetScore(${JSON.stringify(targetP.id)}).score`), 1, 'N2 must converge to final vote +1');
    assert.equal(bnet.json(`AzNet.GetScore(${JSON.stringify(targetP.id)}).score`), 1, 'BNetBridge must converge to final vote +1');
    assert.ok(n2.json('AzNet.QueryPosts({ app = "scrolls", limit = 10 })').length >= 3);
    assert.ok(bnet.json(`AzNet.GetPost(${JSON.stringify(n2Sc.id)})`) || bnet.json('AzNet.QueryPosts({ app = "scrolls", limit = 10 })').length >= 1);
    assert.ok(n4.json('AzNet.QueryPosts({ app = "scrolls", limit = 10 })').length >= 2);
  });

  test('T4-04: Sybil, Spoof & Flooder Attack Resilience (M10 + F5 + F9 + M2 + F1)', () => {
    const w = createConformanceWorld();
    const alice = w.addNode('Alice', { guild: 'G1', realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    const carol = w.addNode('Carol', { guild: 'G1', realBudget: true });
    for (const n of [alice, bob, carol]) n.exec('assert(AzNet.RegisterApp({ id = "scrolls" }))');

    // Pin Bob's genuine key & direct cert on Alice
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');
    bob.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "BobPin", body = "Trusted" }))');
    w.tickAll(4, 0.25);

    // Mallory launches concurrent attacks:
    // (a) 4 KB / 10s M10 inbound flood, (b) 20 S\tQ 0.0 probes, (c) forged B/K claiming Bob, (d) malformed P & kind X, (e) 8 foreign slugs
    const kpFake = V1Ref.genKeyPair('MallorySpoof');
    const badB = ['B', '1N1', V1Ref.b64ToWire(kpFake.kid), V1Ref.hexToWire('0000000000000000'), '0', 'A', V1Ref.b64ToWire(bobId.pub), ''].join('\t');
    const nowTs = alice.json('AzNet.Now()');
    const badKSig = V1Ref.sign(kpFake.priv, kpFake.pub, ['AzNet-Cert-v2', 'N1', 'Bob Forever', kpFake.kid, kpFake.pub, String(nowTs)].join('\n'));
    const badK = ['K', 'Bob Forever', V1Ref.b64ToWire(kpFake.kid), V1Ref.encodeInt(nowTs), V1Ref.b64ToWire(kpFake.pub), V1Ref.b64ToWire(badKSig)].join('\t');
    const bf = alice.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("atk")))');
    for (let i = 1; i <= 20; i++) {
      alice.deliverAddon('AzNet1', `S\tQ\t${V1Ref.hexToWire('0000000000000001')}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever'); // > 3.2 KB -> triggers M10
    }
    for (let i = 1; i <= 16; i++) {
      alice.deliverAddon('AzNet1', `W\tf_${i}_${'q'.repeat(230)}`, 'GUILD', 'Mallory Forever');
    }
    alice.deliverAddon('AzNet1', badB, 'GUILD', 'Bob Forever');
    alice.deliverAddon('AzNet1', badK, 'GUILD', 'Mallory Forever');
    alice.deliverAddon('AzNet1', 'E\tX\tMallory Forever\tbad\tA\tA\tbad\tbad', 'WHISPER', 'Mallory Forever');

    // Queue 8 foreign slugs alongside scrolls on Alice to verify M2 __foreign__ cap
    alice.exec(`
      for i = 1, 16 do
        AzNet.Wire.Enqueue("E\\tP\\tfor_" .. i .. "_" .. string.rep("f", 100), "GUILD", nil, AzNet.Wire.PRI_LOW, "f_" .. i, true, { app = "foreign" .. ((i - 1) % 8 + 1), from = "M" })
      end
    `);

    const pScrolls = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "SafeScrolls", body = "Delivered" }))');
    for (let r = 0; r < 40; r++) {
      if (r % 10 === 0) alice.exec('AzNet.SyncNow()');
      w.tickAll(2, 0.5);
    }

    assert.ok(alice.json('AzNet.Wire.stats.droppedInFlood') > 0);
    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);
    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').trust, 2);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(pScrolls.id)})`));
    assert.ok(carol.json(`AzNet.GetPost(${JSON.stringify(pScrolls.id)})`));
  });

  test('T4-05: Full-Store Turnover (>1500 Envelopes, TRUST_DIRECT, Same-Second V, & Cold Joiner)', () => {
    const w = createConformanceWorld();
    const nodeA = w.addNode('NodeA', { guild: 'G1', fastSha: true, fastSig: true });
    const nodeB = w.addNode('NodeB', { guild: 'G1', fastSha: true, fastSig: true });

    const tieTarget = nodeA.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      -- 300 TRUST_DIRECT scrolls (15 authors x 20 posts <= QUOTA_UNVERIFIED_PER_APP=20 on cold-joiner NodeB)
      local pDir = {}
      for u = 1, 15 do
        local a = "DirSc" .. u .. " Forever"
        local pr, pu, ki = C.GenerateKeyPair("ds" .. u)
        assert(S.IngestCert({ author = a, kid = ki, pub = pu, ts = now - 80000, sig = C.Sign(pr, pu, S.CertSignString(a, ki, pu, now - 80000)) }, a))
        for j = 1, 20 do
          local pw = S.BuildBodyWire("P", { app = "scrolls", board = "g", title = "DS" .. u .. "_" .. j, body = "b" })
          local ts = now - 70000 + (u - 1) * 20 + j
          local _, st = assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, ts = ts, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, ts, "A", pw)), wire = pw }, a))
          pDir[#pDir + 1] = st.id
        end
      end
      -- Same-second V1/V2 tiebreak on first direct post
      local vp, vpu, vki = C.GenerateKeyPair("tieVoter")
      assert(S.IngestCert({ author = "TieVoter Forever", kid = vki, pub = vpu, ts = now - 80000, sig = C.Sign(vp, vpu, S.CertSignString("TieVoter Forever", vki, vpu, now - 80000)) }, "TieVoter Forever"))
      local T = now - 10
      for _, val in ipairs({ 1, -1 }) do
        local vw = S.BuildBodyWire("V", { target = pDir[1], val = val })
        S.IngestEnvelope({ kind = "V", author = "TieVoter Forever", kid = vki, ts = T, pow = "A", sig = C.Sign(vp, vpu, S.EnvSignString("V", "TieVoter Forever", vki, T, "A", vw)), wire = vw }, "TieVoter Forever")
      end
      -- 200 TRUST_GOSSIP scrolls + 1,000 TRUST_GOSSIP lfg (40 muted + 960 unmuted) -> 300 + 1 + 200 + 40 + 960 = 1501 triggers GC on final insert
      local function seedUnv(app, n, prefix, mute)
        local made = 0
        for u = 1, math.ceil(n / 20) do
          local a = prefix .. u .. " Forever"
          local pr, pu, ki = C.GenerateKeyPair(prefix .. u)
          assert(S.IngestCert({ author = a, kid = ki, pub = pu, ts = now - 50000, sig = C.Sign(pr, pu, S.CertSignString(a, ki, pu, now - 50000)) }, nil))
          if mute then AzNet.Mute(a, true) end
          for j = 1, 20 do
            made = made + 1
            if made > n then break end
            local pw = S.BuildBodyWire("P", { app = app, board = "g", title = prefix .. made, body = "b" })
            assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, ts = now - 40000 + made, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, now - 40000 + made, "A", pw)), wire = pw }, nil))
          end
          if made >= n then break end
        end
      end
      seedUnv("scrolls", 200, "GsSc", false)
      seedUnv("lfg", 40, "MutLfg", true)
      seedUnv("lfg", 960, "GsLfg", false)
      return pDir[1]
    end)()`);

    const pre = nodeA.json(`(function()
      local d1, c1, m1 = AzNet.Store.Digest()
      AzNet.Store.RebuildIndex()
      local d2, c2, m2 = AzNet.Store.Digest()
      return { d1 = d1, d2 = d2, c1 = c1, c2 = c2, m1 = m1, m2 = m2, scDir = #AzNet.QueryPosts({ app = "scrolls", minTrust = 2, limit = 400 }), score = AzNet.GetScore(${JSON.stringify(tieTarget)}).score }
    end)()`);
    assert.ok(pre.c1 <= 1425);
    assert.equal(pre.scDir, 300, 'All 300 TRUST_DIRECT scrolls items must survive');
    assert.equal(pre.d1, pre.d2);
    assert.equal(pre.m1, pre.m2);

    // Cold joiner NodeB syncs remaining items (via exported frames simulating full catch-up) and matches Digest & GetScore
    const exported = nodeA.json(`(function()
      local out = {}
      for id in pairs(AzNet.RealmDB().envs) do
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(id))
      end
      return out
    end)()`);
    for (const f of exported) {
      nodeB.exec(`assert(AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(f)}), nil))`);
    }
    assert.equal(nodeB.json('AzNet.Store.Digest()'), pre.d1);
    assert.equal(nodeB.json(`AzNet.GetScore(${JSON.stringify(tieTarget)}).score`), pre.score);
  });

  test('T4-06: Cross-Faction BNet Bridge Under Throttle (3/8), Conservative Pacing, & Lockdown', () => {
    const w = createConformanceWorld();
    const h1 = w.addNode('H1', { guild: 'HordeG', faction: 'Horde', fastSha: true, fastSig: true, realBudget: true });
    const h2 = w.addNode('H2', { guild: 'HordeG', faction: 'Horde', fastSha: true, fastSig: true, realBudget: true });
    const a1 = w.addNode('A1', { guild: 'AllyG', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    const a2 = w.addNode('A2', { guild: 'AllyG', faction: 'Alliance', fastSha: true, fastSig: true, realBudget: true });
    w.linkBnet(h1, a1);

    h1.setBnetQueue([3, 8, 0, 3, 0]);
    a1.setBnetQueue([8, 0]);

    // H2 publishes 4 standard + 2 extended C1 posts + 4 votes
    const pids = [];
    for (let i = 1; i <= 4; i++) {
      pids.push(h2.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "CF_${i}", body = "HordePost" })).id`));
    }
    for (let i = 1; i <= 2; i++) {
      const ext = craftSignedEnvelopeLua(h2, { kind: 'P', bodyWire: `scrolls\tg\tCFExt_${i}\tBody\t\text${i}` });
      pids.push(ext.id);
      h2.deliverAddon('AzNet1', ext.frame, 'GUILD', 'H2 Forever');
      h1.deliverAddon('AzNet1', ext.frame, 'GUILD', 'H2 Forever');
    }
    for (let i = 0; i < 4; i++) {
      h2.exec(`assert(AzNet.Vote(${JSON.stringify(pids[i])}, 1))`);
    }

    // A1 undergoes 5s combat lockdown while H1 bridges items
    a1.setCombat(true);
    for (let s = 0; s < 10; s++) {
      if (s === 0) h1.exec('AzNet.SyncNow()');
      w.tickAll(2, 0.25);
    }
    a1.setCombat(false);
    a1.fire('PLAYER_REGEN_ENABLED');

    for (let s = 0; s < 100; s++) {
      if (s % 15 === 0) {
        h1.exec('AzNet.SyncNow()');
        a1.exec('AzNet.SyncNow()');
      }
      w.tickAll(2, 0.5);
      if (a2.json('AzNet.Store.Digest()') === h2.json('AzNet.Store.Digest()')) break;
    }

    assert.equal(h1.json('AzNet.Wire.stats.sendErrors'), 0);
    assert.equal(a1.json('AzNet.Wire.stats.sendErrors'), 0);
    assert.equal(a2.json('AzNet.Store.Digest()'), h2.json('AzNet.Store.Digest()'));
  });

  test('T4-07: Forever 1.60.1 Profile + Wire Byte-Safety Compliance End-to-End', () => {
    const w = createConformanceWorld();
    const rawLimits = JSON.parse(fs.readFileSync(path.join(__dirname, 'loadsim', 'client-limits.json'), 'utf8'));
    const prof = resolveProfile({ limits: 'forever' });
    assert.equal(prof.enforce, true);
    assert.equal(rawLimits.profiles.forever.maxFrameBytes.verified, false);

    // Check verified byte 1-255 Forever entry exists with explicit non-NUL booleans
    const bs = rawLimits.profiles.forever.byteSafety;
    assert.ok(bs && typeof bs === 'object', 'profiles.forever.byteSafety must exist');
    assert.equal(bs.guildBytes1to255, true);
    assert.equal(bs.bnetBytes1to255, true);
    assert.equal(bs.nulSafe, false);
    assert.equal(bs.verified && bs.verified.guildBytes1to255, true);
    assert.equal(bs.verified && bs.verified.bnetBytes1to255, true);

    const a1 = w.addNode('A1', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const a2 = w.addNode('A2', { guild: 'G1', faction: 'Alliance', realBudget: true });
    const b1 = w.addNode('B1', { faction: 'Horde', realBudget: true });
    w.linkBnet(a1, b1);

    const binTitle = 'Binary \u00e9\u00fc\u00df';
    const p = a1.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = ${JSON.stringify(binTitle)}, body = "Bytes 1-255" }))`);
    const ext = craftSignedEnvelopeLua(a1, { kind: 'P', bodyWire: `scrolls\tg\tExtByte\tSafe\t\t${V1Ref.esc(Buffer.from([0, 1, 9, 128, 255]))}` });
    a1.deliverAddon('AzNet1', ext.frame, 'GUILD', 'A1 Forever');
    a2.deliverAddon('AzNet1', ext.frame, 'GUILD', 'A1 Forever');
    b1.deliverBnet('AzNet1', ext.frame, a1.gameAccountID);
    a1.exec(`assert(AzNet.Vote(${JSON.stringify(p.id)}, 1))`);
    for (let s = 0; s < 50; s++) {
      if (s % 12 === 0) a1.exec('AzNet.SyncNow()');
      w.tickAll(2, 0.5);
    }

    for (const f of [...w.wireLog, ...w.bnetLog]) {
      assert.ok(f.text.length <= 255);
      assert.equal(f.text.includes('\0'), false);
    }
    assert.equal(a2.json('AzNet.Store.Digest()'), a1.json('AzNet.Store.Digest()'));
    assert.equal(b1.json('AzNet.Store.Digest()'), a1.json('AzNet.Store.Digest()'));
  });
});
