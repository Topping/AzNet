'use strict';
// One partition of the simulated world: owns the Lua VMs of a subset of players (all of them in the
// default single-process mode) and executes the three phases of every 0.25 s step for them:
//
//   beginStep : advance time, bring cold joiners online, deliver the frames queued during the previous step
//   exec      : run a scheduled user action (post / reply / vote) on one owned player
//   endStep   : OnUpdate-tick every owned online player (this is where the addon's send queue drains)
//
// Frames sent in step k are delivered in step k+1 (a fixed 0.25 s latency), so partitions only have to
// exchange messages at step boundaries. Every queued frame carries an ordinal (`ord`) = position of its
// sender in the canonical single-threaded execution order (event ordinal, or 1e6 + sender index for ticks);
// receivers deliver in ord order, which makes the result independent of how players are partitioned.

const nodeCrypto = require('node:crypto');
const { buildWorld, mulberry32 } = require('./world');
const lualib = require('./lua-shims');

const DT = 0.25;
const TICK_ORD_BASE = 1e6;

const sha256 = typeof nodeCrypto.hash === 'function'
  ? (buf) => nodeCrypto.hash('sha256', buf, 'buffer')
  : (buf) => nodeCrypto.createHash('sha256').update(buf).digest();

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function asciiBytes(s) {
  const u = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff;
  return u;
}

function concatBytes(...parts) {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = Buffer.allocUnsafe(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const C_POW = asciiBytes('AzNet-PoW:');
const C_BF = asciiBytes('AzNet-BF:');
const C_COLON = asciiBytes(':');

// A.EncodeInt(n): big-endian base64url digits, "A" for 0
function encodeInt(n) {
  if (n === 0) return 'A';
  let s = '';
  while (n > 0) { s = B64URL[n % 64] + s; n = Math.floor(n / 64); }
  return s;
}

function hasZeroBits(hash, bits) {
  if (!(bits > 0)) return true;
  const fb = Math.floor(bits / 8);
  for (let i = 0; i < fb; i++) if (hash[i] !== 0) return false;
  const rem = bits % 8;
  if (rem > 0 && (hash[fb] >> (8 - rem)) !== 0) return false;
  return true;
}

class Partition {
  // opts: { rt, sources, rng: 'shared'|'per-vm', crypto: 'fast', luaProfile, partIndex, partCount }
  constructor(cfg, opts) {
    this.cfg = cfg;
    this.opts = opts;
    this.rt = opts.rt;
    this.partIndex = opts.partIndex || 0;
    this.partCount = opts.partCount || 1;
    this.world = opts.world || buildWorld(cfg);
    this.players = this.world.players;
    this.simTime = this.world.startTime;
    this.startSec = Math.floor(this.world.startTime);
    this.curOrd = 0;
    this.chanBytes = new Map();
    this.outbound = [];
    for (let i = 0; i < this.partCount; i++) this.outbound.push([]);

    const n = cfg.numPlayers;
    const secs = Math.ceil(cfg.durationSec) + 2;
    this.secs = secs;
    this.m = {
      txPackets: 0, txBytes: 0, serverDeliveries: 0, serverDeliveredBytes: 0,
      byChanTx: { GUILD: 0, YELL: 0, PARTY: 0, WHISPER: 0, BNET: 0 },
      byChanDeliveries: { GUILD: 0, YELL: 0, PARTY: 0, WHISPER: 0, BNET: 0 },
      byTagTx: { B: 0, S: 0, W: 0, K: 0, E: 0, C: 0 },
      // per-second series (index = floor(simTime) - startSec); all additive, so partitions merge by summing
      secDeliveries: new Float64Array(secs),
      nodeSecTxBytes: new Float64Array(n * secs),
      nodeSecRxBytes: new Float64Array(n * secs),
      nodeSecRxPkts: new Float64Array(n * secs),
    };

    this.guildBuckets = new Map();
    this.zoneBuckets = new Map();
    this.rebuildIndexes();
    this.owned = this.players.filter(p => this.owns(p));
    this.initVMs();
  }

  owns(p) { return p.idx % this.partCount === this.partIndex; }
  partOf(p) { return p.idx % this.partCount; }

  rebuildIndexes() {
    this.guildBuckets.clear();
    this.zoneBuckets.clear();
    for (const p of this.players) {
      if (!p.online) continue;
      if (p.guild) {
        if (!this.guildBuckets.has(p.guild)) this.guildBuckets.set(p.guild, []);
        this.guildBuckets.get(p.guild).push(p);
      }
      const zk = `${p.faction}:${p.zone}`;
      if (!this.zoneBuckets.has(zk)) this.zoneBuckets.set(zk, []);
      this.zoneBuckets.get(zk).push(p);
    }
  }

  chanToBytes(chan) {
    let b = this.chanBytes.get(chan);
    if (!b) { b = this.rt.bytes(chan); this.chanBytes.set(chan, b); }
    return b;
  }

  // ---- host functions exposed to every Lua VM (user = the player object) -------------------------------
  hostFns() {
    const self = this;
    const world = this.world;
    const fns = {
      GetTime(p, a) { a.retNum(self.simTime); },
      GetServerTime(p, a) { a.retInt(Math.floor(self.simTime) + 1700000000); },
      __hostRand(p, a) { a.retNum(p.rng()); },

      __hostSendAddon(p, a) { self.sendAddon(p, a); },
      BNSendGameData(p, a) { self.sendBNet(p, a); },

      BNGetNumFriends(p, a) {
        let n = 0;
        for (const f of p.bnetFriends) if (f.online) n++;
        a.retInt(n); a.retInt(n);
      },
      // i-th (1-based) ONLINE Battle.net friend -> gameAccountID, characterName, realmName  (nil if none)
      __hostBNetFriend(p, a) {
        const f = p.bnetFriends.filter(x => x.online)[a.int(1) - 1];
        if (!f) return a.retNil();
        a.retInt(f.gameAccountID); a.retStr(f.name); a.retStr(f.realm);
      },
      __hostBNetById(p, a) {
        const f = world.byBnet.get(a.int(1));
        if (!f) return a.retNil();
        a.retInt(f.gameAccountID); a.retStr(f.name); a.retStr(f.realm);
      },
      __hostNumFriends(p, a) { a.retInt(p.charFriends.length); },
      // i-th (1-based) character friend -> fullName, connected  (nil if none)
      __hostFriendByIdx(p, a) {
        const f = p.charFriends[a.int(1) - 1];
        if (!f) return a.retNil();
        a.retStr(f.full); a.retBool(f.online);
      },

      // ---- native primitives behind the fast-crypto switch (same outputs as the pure-Lua stub) ----------
      __hostSHA256(p, a) { a.retBytes(sha256(a.bytes(1))); },
      __hostSHA256Hex(p, a) { a.retStr(sha256(a.bytes(1)).toString('hex')); },
      // base64url( sha256(msg)[1..nbytes] ) truncated to nchars
      __hostHashB64(p, a) {
        const h = sha256(a.bytes(1));
        const nb = a.int(2), nc = a.int(3);
        const s = (nb >= 32 ? h : h.subarray(0, nb)).toString('base64url');
        a.retStr(nc < s.length ? s.slice(0, nc) : s);
      },
      __hostPowMint(p, a) {
        const stem = a.bytes(1), bits = a.int(2);
        for (let n = 0; n <= 65535; n++) {
          const tok = encodeInt(n);
          if (hasZeroBits(sha256(concatBytes(C_POW, stem, C_COLON, asciiBytes(tok))), bits)) return a.retStr(tok);
        }
        a.retStr('A');
      },
      __hostPowCheck(p, a) {
        a.retBool(hasZeroBits(sha256(concatBytes(C_POW, a.bytes(1), C_COLON, a.bytes(2))), a.int(3)));
      },
      // Bloom filter = 128 raw bytes (1024 bits, 3 hashes), kept as an immutable Lua string
      __hostBloomAdd(p, a) {
        const out = Buffer.from(a.bytes(1));
        const r = sha256(concatBytes(C_BF, a.bytes(2), C_COLON, a.bytes(3)));
        for (let k = 0; k < 6; k += 2) {
          const pos = (r[k] * 256 + r[k + 1]) % 1024;
          out[pos >> 3] |= 1 << (pos & 7);
        }
        a.retBytes(out);
      },
      __hostBloomHas(p, a) {
        const raw = a.bytes(1);
        const r = sha256(concatBytes(C_BF, a.bytes(2), C_COLON, a.bytes(3)));
        for (let k = 0; k < 6; k += 2) {
          const pos = (r[k] * 256 + r[k + 1]) % 1024;
          if (!(raw[pos >> 3] & (1 << (pos & 7)))) return a.retBool(false);
        }
        a.retBool(true);
      },
      __hostB64(p, a) { a.retStr(Buffer.from(a.bytes(1)).toString('base64url')); },
      __hostB64Dec(p, a) { a.retBytes(Buffer.from(a.str(1), 'base64url')); },
    };
    return fns;
  }

  initVMs() {
    const fns = this.hostFns();
    const { rt, opts, cfg } = this;
    for (const p of this.owned) {
      p.rng = mulberry32(((cfg.seed || 42) * 0x9e3779b1 + 10000 + p.idx * 7919) >>> 0);
      p.fullBytes = rt.bytes(p.full);
      const vm = rt.newVM(p, fns);
      p.vm = vm;
      vm.exec(lualib.preamble(p, opts.rng), '=exec');
      for (const src of opts.sources) {
        if (opts.crypto !== 'real' && src.name === '@AzNet/Crypto.lua') {
          vm.exec(lualib.FAST_CRYPTO, '@AzNet/FastSimCrypto.lua');
        } else {
          vm.exec(src.code, src.name);
        }
      }
      if (opts.luaProfile) vm.exec(lualib.luaProfiler(opts.luaProfile), '=luaprof');
      if (p.online) vm.exec('__fire("PLAYER_LOGIN")');
    }
  }

  // ---- send paths -----------------------------------------------------------------------------------
  // Frames that may cross a thread boundary must own their buffer: structured clone copies the WHOLE
  // underlying ArrayBuffer of a view.
  compact(u8) {
    return (this.partCount > 1 && u8.byteLength !== u8.buffer.byteLength) ? u8.slice() : u8;
  }

  enqueue(r, pkt) {
    if (this.partCount === 1 || this.owns(r)) r.rxQueue.push(pkt);
    else this.outbound[this.partOf(r)].push(r.idx, pkt);
  }

  sendAddon(p, a) {
    const prefix = a.bytes(1);
    const text = a.bytes(2);
    const chatType = a.str(3);
    const target = a.isString(4) ? a.str(4) : '';
    if (!p.online) return a.retInt(9);

    const m = this.m;
    const bytes = text.length;
    const si = Math.floor(this.simTime) - this.startSec;
    m.txPackets++;
    m.txBytes += bytes;
    m.byChanTx[chatType] = (m.byChanTx[chatType] || 0) + 1;
    const tag = String.fromCharCode(text[0]);
    if (m.byTagTx[tag] !== undefined) m.byTagTx[tag]++;
    m.nodeSecTxBytes[p.idx * this.secs + si] += bytes;

    let recipients = [];
    if (chatType === 'GUILD') {
      if (!p.guild) return a.retInt(9);
      recipients = this.guildBuckets.get(p.guild) || [];
    } else if (chatType === 'YELL') {
      recipients = this.zoneBuckets.get(`${p.faction}:${p.zone}`) || [];
    } else if (chatType === 'PARTY' || chatType === 'RAID') {
      if (!p.party) return a.retInt(9);
      recipients = this.world.parties.get(p.party).filter(x => x.online);
    } else if (chatType === 'WHISPER') {
      const dest = this.world.byName.get(target.replace(/-.*$/, ''));
      if (!dest || !dest.online || dest.faction !== p.faction) return a.retInt(9);
      recipients = [dest];
    }

    const nr = recipients.length;
    if (nr > 0) {
      m.serverDeliveries += nr;
      m.serverDeliveredBytes += bytes * nr;
      m.byChanDeliveries[chatType] = (m.byChanDeliveries[chatType] || 0) + nr;
      m.secDeliveries[si] += nr;
      const pkt = { bn: false, prefix: this.compact(prefix), text: this.compact(text), chan: this.chanToBytes(chatType), from: p.idx, ord: this.curOrd };
      for (let i = 0; i < nr; i++) {
        const r = recipients[i];
        if (r.idx !== p.idx) {
          m.nodeSecRxBytes[r.idx * this.secs + si] += bytes;
          m.nodeSecRxPkts[r.idx * this.secs + si]++;
          this.enqueue(r, pkt);
        }
      }
    }
    a.retInt(0);
  }

  sendBNet(p, a) {
    const targetGid = a.int(1);
    const prefix = a.bytes(2);
    const text = a.bytes(3);
    if (!p.online) return a.retBool(false);
    const dest = this.world.byBnet.get(targetGid);
    if (!dest || !dest.online || !p.bnetFriends.includes(dest)) return a.retBool(false);

    const m = this.m;
    const bytes = text.length;
    const si = Math.floor(this.simTime) - this.startSec;
    m.txPackets++;
    m.txBytes += bytes;
    m.byChanTx.BNET++;
    const tag = String.fromCharCode(text[0]);
    if (m.byTagTx[tag] !== undefined) m.byTagTx[tag]++;
    m.nodeSecTxBytes[p.idx * this.secs + si] += bytes;
    m.serverDeliveries++;
    m.serverDeliveredBytes += bytes;
    m.byChanDeliveries.BNET++;
    m.secDeliveries[si]++;
    m.nodeSecRxBytes[dest.idx * this.secs + si] += bytes;
    m.nodeSecRxPkts[dest.idx * this.secs + si]++;
    this.enqueue(dest, { bn: true, prefix: this.compact(prefix), text: this.compact(text), chan: null, from: p.idx, ord: this.curOrd });
    a.retBool(true);
  }

  // ---- step phases ----------------------------------------------------------------------------------
  // inbound: flat array [recipientIdx, pkt, recipientIdx, pkt, ...] produced by other partitions' endStep
  beginStep(inbound) {
    this.simTime += DT;
    const players = this.players;

    if (inbound && inbound.length) {
      for (let i = 0; i < inbound.length; i += 2) {
        const r = players[inbound[i]];
        r.rxQueue.push(inbound[i + 1]);
        r.rxUnsorted = true;
      }
    }

    // Bring cold joiners online when their joinAt arrives (every partition tracks everyone's online flag)
    let anyJoined = false;
    for (const p of players) {
      if (!p.online && this.simTime >= p.joinAt) {
        p.online = true;
        anyJoined = true;
        if (p.vm) p.vm.exec('__fire("PLAYER_LOGIN")');
      }
    }
    if (anyJoined) this.rebuildIndexes();

    // Deliver the frames queued during the previous step
    for (const p of this.owned) {
      if (!p.online || p.rxQueue.length === 0) continue;
      const batch = p.rxQueue;
      p.rxQueue = [];
      if (p.rxUnsorted) {
        batch.sort((x, y) => x.ord - y.ord); // stable: frames of one sender keep their send order
        p.rxUnsorted = false;
      }
      const vm = p.vm;
      for (let i = 0; i < batch.length; i++) {
        const pkt = batch[i];
        const sender = players[pkt.from];
        if (pkt.bn) vm.fireBNet(pkt.prefix, pkt.text, sender.gameAccountID);
        else vm.fireAddon(pkt.prefix, pkt.text, pkt.chan, sender.fullBytes || (sender.fullBytes = this.rt.bytes(sender.full)));
      }
    }
  }

  // Run a scheduled user action on an owned player. `ord` = ordinal of the action within this step.
  exec(playerIdx, code, ord) {
    this.curOrd = ord;
    return this.players[playerIdx].vm.exec(code);
  }

  endStep() {
    for (const p of this.owned) {
      if (!p.online) continue;
      this.curOrd = TICK_ORD_BASE + p.idx;
      p.vm.tick(DT);
    }
    if (this.partCount === 1) return null;
    const out = this.outbound;
    this.outbound = [];
    for (let i = 0; i < this.partCount; i++) this.outbound.push([]);
    return out;
  }

  // ---- end of run -----------------------------------------------------------------------------------
  finish(publishedIds) {
    let present = 0;
    const idList = publishedIds.map(x => JSON.stringify(x)).join(',');
    for (const p of this.owned) {
      present += Number(p.vm.exec(`
        local n = 0
        for _, id in ipairs({ ${idList} }) do
          if AzNet.GetPost(id) then n = n + 1 end
        end
        return tostring(n)
      `));
    }
    let luaProfile = null;
    if (this.opts.luaProfile) {
      luaProfile = [];
      for (const p of this.owned) {
        p.vm.exec('debug.sethook()');
        luaProfile.push(p.vm.exec('return __luaprofDump()'));
      }
    }
    return { metrics: this.m, present, luaProfile };
  }
}

module.exports = { Partition, DT };
