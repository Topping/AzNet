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
const fs = require('node:fs');
const TRACE_FILE = process.env.AZNET_SIM_TRACE || null;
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

// Client/server limits of C_ChatInfo.SendAddonMessage (retail 12.x; sources: warcraft.wiki.gg API pages,
// Ace3 ChatThrottleLib - see test/README.md):
//  * per-PREFIX throttle since 10.2.7: burst of 10 messages, +1 message/s, on every chat type EXCEPT whispers
//    outside instanced content; a send beyond it returns Enum.SendAddonMessageResult.AddonMessageThrottle (3)
//    and nothing is sent. Battle.net game data has its own, undocumented limits and is not modelled.
//  * SAY / YELL addon messages do not exist in retail (Classic only): InvalidChatType (4), nothing is sent.
//  * a whisper to an offline character returns TargetOffline (12) and prints a system message.
//  * 12.0 lockdown (active encounter / Mythic+ / PvP match): AddOnMessageLockdown (11), nothing is sent.
// Which of these apply, and with which numbers, is data: named profiles in client-limits.json
// (--client-limits <name>; default "forever" = the addon's target client). Every value there carries a
// "verified" flag and the unverified ones of the active profile are listed at the end of each run.
const LIMITS = require('./client-limits.json');
const RESULT_NAME = { 0: 'Success', 3: 'AddonMessageThrottle', 4: 'InvalidChatType', 9: 'General', 11: 'AddOnMessageLockdown', 12: 'TargetOffline' };
const LOCKDOWN_SEC = 60;

function limitProfile(name) {
  const key = name || LIMITS.default;
  const p = LIMITS.profiles[key];
  if (!p) throw new Error(`unknown client-limits profile "${key}"; available: ${Object.keys(LIMITS.profiles).join(', ')}`);
  const unverified = [];
  for (const k of Object.keys(p)) {
    const v = p[k];
    if (!v || typeof v !== 'object') continue;
    const { verified, note, ...vals } = v;
    if (verified === false) {
      unverified.push(`${k} = ${JSON.stringify(vals)}`);
    } else if (verified && typeof verified === 'object') {
      // per-field flags: { burst: true, perSec: false, ... }
      const open = {};
      for (const field of Object.keys(vals)) if (verified[field] !== true) open[field] = vals[field];
      if (Object.keys(open).length) unverified.push(`${k} = ${JSON.stringify(open)}`);
    }
  }
  return { name: key, ...p, unverified };
}

const { LuaEngine } = require('../sim/lib/engine-lua');
const V2_TAG_TYPE = ['B', 'S', 'W', 'K', 'E:P', 'E:R', 'E:V', 'E:D', 'C:cont'];

function v2UnmaskHex(u8) {
  const n = u8.length;
  if (n < 2) return '';
  let off = 1, mask = u8[0];
  if (mask === 2) {
    if (n < 3) return '';
    mask = 0; off = 2;
  }
  const lim = Math.min(n, off + 40);
  let out = '';
  for (let i = off; i < lim; i++) out += ((u8[i] ^ mask) & 255).toString(16).padStart(2, '0');
  return out;
}

// Frame type of a wire frame (Uint8Array): first tab-separated field, envelopes split by kind.
const TAB = 9;
function frameType(text) {
  const c = text[0];
  if (c >= 128 || c === 2) {
    const ents = LuaEngine.dissectV2(latin1(text));
    if (ents && ents.length === 1) return V2_TAG_TYPE[ents[0].tag] || 'C:cont';
    if (ents && ents.length > 1) return 'M';
    return 'C:cont';
  }
  if (text[1] === TAB) {
    if (c === 69) return 'E:' + String.fromCharCode(text[2]);            // E \t kind \t ...
    if (c === 66 || c === 83 || c === 87 || c === 75) return String.fromCharCode(c); // B S W K
    if (c === 67) {                                                      // C \t msgId \t idx \t tot \t slice
      const len = text.length;
      let i = 2;
      while (i < len && text[i] !== TAB) i++;
      const idxStart = i + 1;
      let j = idxStart;
      while (j < len && text[j] !== TAB) j++;
      if (!(j === idxStart + 1 && text[idxStart] === 49)) return 'C:cont'; // idx != "1"
      let k = j + 1;
      while (k < len && text[k] !== TAB) k++;
      const s = k + 1;
      if (s >= len) return 'C:first(?)';
      if (text[s] === 69 && text[s + 1] === TAB) return 'C:first(E:' + String.fromCharCode(text[s + 2]) + ')';
      return 'C:first(' + String.fromCharCode(text[s]) + ')';
    }
  }
  return '?' + (c >= 33 && c < 127 ? String.fromCharCode(c) : '0x' + (c === undefined ? '' : c.toString(16)));
}

function latin1(u8) {
  if (!u8 || !u8.length) return '';
  return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('latin1');
}

// Identity of the item a frame carries, or null: 'P|R|V|D' + '|' + signature + '|' + content length for
// envelopes (one key per envelope VERSION - a changed vote is a new item), 'K|author:kid|0' for certs.
function itemKey(text, type) {
  const len = text.length;
  if (text[0] >= 128 || text[0] === 2) {
    const ents = LuaEngine.dissectV2(latin1(text));
    if (!ents || !ents.length) return null;
    for (let k = 0; k < ents.length; k++) {
      const e = ents[k];
      if (e.legacy) {
        const lu8 = Buffer.from(e.legacy, 'latin1');
        const lt = frameType(lu8);
        const lk = itemKey(lu8, lt);
        if (lk) return lk;
      } else if (e.tag >= 4 && e.tag <= 7) {
        const kind = 'PRVD'[e.tag - 4];
        const est = (kind === 'P' || kind === 'R') ? Math.max(24, Math.round((len - 64) * 1.8)) : 16;
        return kind + '|v2:' + v2UnmaskHex(text) + '|' + est;
      }
    }
    return null;
  }
  if (type.charCodeAt(0) === 69 && type.length === 3) {   // E \t kind \t author \t kid \t ts \t pow \t sig \t wire
    let tabs = 0, s6 = -1;
    for (let i = 0; i < len; i++) {
      if (text[i] !== TAB) continue;
      tabs++;
      if (tabs === 6) s6 = i + 1;
      else if (tabs === 7) return type[2] + '|' + latin1(text.subarray(s6, i)) + '|' + (len - i - 1);
    }
    return null;
  }
  if (type === 'K') {                                      // K \t author \t kid \t ts \t pub \t sig
    let tabs = 0, s1 = -1, s2 = -1;
    for (let i = 0; i < len; i++) {
      if (text[i] !== TAB) continue;
      tabs++;
      if (tabs === 1) s1 = i + 1;
      else if (tabs === 2) s2 = i;
      else if (tabs === 3) return 'K|' + latin1(text.subarray(s1, s2)) + ':' + latin1(text.subarray(s2 + 1, i)) + '|0';
    }
    return null;
  }
  return null;
}

const FANOUT_BINS = 65; // direct fan-out 0..63, last bin = 64 or more
const DEPTH_BINS = 65;  // cascade depth 1..63, last bin = 64 or more
// Cause context while nothing attributable is running (OnUpdate timers, logins).
const TIMER_CTX = { ptype: null, rclass: 'timer', root: null, depth: 0, sent: 0, isDelivery: false };

function bump(obj, key, field, by) {
  let o = obj[key];
  if (!o) o = obj[key] = { txPkts: 0, txBytes: 0, deliveries: 0, deliveredBytes: 0 };
  o[field] += by;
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
      nodeSecTxPkts: new Float64Array(n * secs),
      secTxPkts: new Float64Array(secs),
      secTxBytes: new Float64Array(secs),
      secDeliveredBytes: new Float64Array(secs),
      secTypeTxPkts: {},   // frame type -> Float64Array(secs)
      secTypeTxBytes: {},
      // breakdowns: { txPkts, txBytes, deliveries, deliveredBytes }
      byType: {}, byChan: {}, byChanType: {},
      unknownTagPackets: 0,
      // sends that reached no recipient, by reason (still counted as TX: the client did send them)
      undelivered: {}, undeliveredBytes: {}, whisperOfflineByType: {},
      // modelled server-side addon-message throttle (see THROTTLE)
      throttlesHit: 0,
      nodeThrottled: new Float64Array(n),
      throttleByChan: {},   // chat type -> sends beyond the throttle
      rejected: {},         // result name[:chat type] -> sends the API refused (nothing went on the wire)
      lockdownSends: 0,     // sends attempted while the client was in chat-messaging lockdown
      visibleErrors: 0,     // "No player named ..." system messages the addon did not filter out
      framesOver255: 0,     // non-BNet frames longer than the 255-byte API limit
      nodeSecTxPktsNW: new Float64Array(n * secs),  // non-whisper, non-BNet messages (the throttled chat types)
      nodeSecTxPktsWh: new Float64Array(n * secs),  // whispers
      nodeMinWhisperTargets: new Float64Array(n * (Math.ceil(secs / 60) + 1)), // distinct whisper targets per minute
      // ---- amplification (observation only) ----
      items: {},        // item key -> { tx, txBytes, deliveries, deliveredBytes }
      itemRx: {},       // 'CHAN/type' -> { frames, bytes, dupFrames, dupBytes }: item-carrying frames received
      rxByType: {},     // frame type -> frames handled by receivers (excludes the sender's own echo)
      causePairs: {},   // 'cause>frameType' -> frames sent; cause = type of the received frame that enqueued it,
                        //                     or a root class (timer, action:post, ...)
      fanoutHist: {},   // received frame type -> Float64Array(FANOUT_BINS): handled frames by #frames they caused
      cascade: {},      // root class -> { frames, bytes, deliveries }
      cascadeDepth: {}, // root class -> Float64Array(DEPTH_BINS)
      cascadeRoots: {}, // root key (scheduled user actions only) -> { frames, bytes, deliveries }
      unattributedFrames: 0,
    };
    this.ctx = TIMER_CTX;
    this.microX = this.world.micro ? this.players.length - 1 : -1;
    this.microServers = new Set();
    this.L = limitProfile(opts.clientLimits);
    this.limits = this.L.name;
    this.validChat = new Set(this.L.validChatTypes.value);
    this.throttleExempt = new Set(this.L.prefixThrottle.exemptChatTypes);
    this.shoutTokens = new Map(); // 'idx:SAY|YELL' -> { tokens, at } for profiles that throttle SAY/YELL separately
    this.whisperTargets = new Map(); // 'idx:minute' -> Set of target names
    this.arrivals = []; // flat [playerIdx, simTime, kind, id, ts, ...] from the accept hooks
    this.throttleTokens = new Float64Array(n).fill(this.L.prefixThrottle.burst);
    this.throttleAt = new Float64Array(n).fill(this.simTime);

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
      __hostLockdown(p, a) { a.retBool(self.inLockdown(p)); },
      // accept hook (A.On post/reply/vote/delete): kind, envelope id, ts
      __hostArrive(p, a) { self.arrivals.push(p.idx, self.simTime, a.str(1), a.str(2), a.num(3)); },
      // enqueue hook (wrapper around Wire.Enqueue): remember what was being handled when a payload was queued
      __hostEnq(p, a) { p.enq.set(a.str(1) + '|' + a.str(2) + '|' + a.str(3), self.ctx); },

      __hostSendAddon(p, a) { self.sendAddon(p, a); },
      BNSendGameData(p, a) { self.sendBNet(p, a); },

      BNGetNumFriends(p, a) {
        let n = 0;
        for (const f of p.bnetFriends) if (f.online) n++;
        a.retInt(n); a.retInt(n);
      },
      // i-th (1-based) ONLINE Battle.net friend -> gameAccountID, characterName, realmName  (nil if none)
      __hostBNetFriend(p, a) {
        const idx = a.int(1) - 1;
        const b = p.bnetFriends;
        let f;
        for (let k = 0, seen = 0; k < b.length; k++) {
          if (b[k].online && seen++ === idx) { f = b[k]; break; }
        }
        if (!f) return a.retNil();
        a.retInt(f.gameAccountID); a.retStr(f.full); a.retStr('');
      },
      __hostBNetById(p, a) {
        const f = world.byBnet.get(a.int(1));
        if (!f) return a.retNil();
        a.retInt(f.gameAccountID); a.retStr(f.full); a.retStr('');
      },
      __hostNumFriends(p, a) { a.retInt(p.charFriends.length); },
      // i-th (1-based) character friend -> fullName, connected  (nil if none)
      __hostFriendByIdx(p, a) {
        const f = p.charFriends[a.int(1) - 1];
        if (!f) return a.retNil();
        a.retStr(f.full); a.retBool(f.online);
      },

      // ---- native primitives behind the fast-crypto switch (same outputs as the pure-Lua stub) ----------
      __hostSHA256(p, a) { a.retBytes(sha256(a.bytesView ? a.bytesView(1) : a.bytes(1))); },
      __hostSHA256Hex(p, a) { a.retStr(sha256(a.bytesView ? a.bytesView(1) : a.bytes(1)).toString('hex')); },
      // base64url( sha256(msg)[1..nbytes] ) truncated to nchars
      __hostHashB64(p, a) {
        const h = sha256(a.bytesView ? a.bytesView(1) : a.bytes(1));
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
        a.retBool(hasZeroBits(sha256(concatBytes(C_POW, a.bytesView ? a.bytesView(1) : a.bytes(1), C_COLON, a.bytesView ? a.bytesView(2) : a.bytes(2))), a.int(3)));
      },
      // Bloom filter = 128 raw bytes (1024 bits, 3 hashes), kept as an immutable Lua string
      __hostBloomAdd(p, a) {
        const out = Buffer.from(a.bytesView ? a.bytesView(1) : a.bytes(1));
        const r = sha256(concatBytes(C_BF, a.bytesView ? a.bytesView(2) : a.bytes(2), C_COLON, a.bytesView ? a.bytesView(3) : a.bytes(3)));
        for (let k = 0; k < 6; k += 2) {
          const pos = (r[k] * 256 + r[k + 1]) % 1024;
          out[pos >> 3] |= 1 << (pos & 7);
        }
        a.retBytes(out);
      },
      __hostBloomHas(p, a) {
        const raw = a.bytesView ? a.bytesView(1) : a.bytes(1);
        const r = sha256(concatBytes(C_BF, a.bytesView ? a.bytesView(2) : a.bytes(2), C_COLON, a.bytesView ? a.bytesView(3) : a.bytes(3)));
        for (let k = 0; k < 6; k += 2) {
          const pos = (r[k] * 256 + r[k + 1]) % 1024;
          if (!(raw[pos >> 3] & (1 << (pos & 7)))) return a.retBool(false);
        }
        a.retBool(true);
      },
      __hostB64(p, a) { a.retStr(Buffer.from(a.bytesView ? a.bytesView(1) : a.bytes(1)).toString('base64url')); },
      __hostB64Dec(p, a) { a.retBytes(Buffer.from(a.str(1), 'base64url')); },
    };
    return fns;
  }

  initVMs() {
    const fns = this.hostFns();
    const { rt, opts, cfg } = this;
    this.evPlayerLogin = rt.bytes('PLAYER_LOGIN');
    let compiled = null;
    if (rt.compile) {
      compiled = {
        sources: opts.sources.map(src => (opts.crypto !== 'real' && src.name === '@AzNet/Crypto.lua')
          ? rt.compile(lualib.FAST_CRYPTO, '@AzNet/FastSimCrypto.lua')
          : rt.compile(src.code, src.name)),
        hooks: rt.compile(lualib.ARRIVE_HOOKS, '=hooks'),
        finalState: rt.compile(lualib.FINAL_STATE, '=final'),
        addonStats: rt.compile(lualib.ADDON_STATS, '=stats'),
      };
    }
    this.compiled = compiled;
    for (const p of this.owned) {
      p.rng = mulberry32(((cfg.seed || 42) * 0x9e3779b1 + 10000 + p.idx * 7919) >>> 0);
      p.fullBytes = rt.bytes(p.full);
      p.enq = new Map();  // 'chan|target|payload' -> cause context at enqueue time
      p.held = new Set(); // item keys this client has sent or been sent
      const vm = rt.newVM(p, fns);
      p.vm = vm;
      if (opts.sendRestrictedShare > 0) {
        const h2 = Math.imul(p.idx + 7, 40503) >>> 0;
        p.sendRestricted = (h2 % 1000) / 1000 < opts.sendRestrictedShare;
      }
      if (opts.lockdownShare > 0) {
        // deterministic, rng-free choice of who gets an encounter window and when
        const h = Math.imul(p.idx + 1, 2654435761) >>> 0;
        if ((h % 1000) / 1000 < opts.lockdownShare) {
          p.lockdownAt = this.world.startTime + 20 + (h >>> 10) % Math.max(1, Math.floor(cfg.durationSec) - 20 - LOCKDOWN_SEC);
        }
      }
      vm.exec(lualib.preamble(p, opts.rng, opts.legacyGroupRouting, {
        systemMessages: this.L.offlineWhisper.systemMessage,
        messagingLockdownApi: this.L.enforce !== false && this.L.lockdown.applies,
        encounters: opts.lockdownShare > 0,
      }), '=exec');
      if (compiled && vm.execBytecode) {
        for (let k = 0; k < opts.sources.length; k++) {
          const src = opts.sources[k];
          vm.execBytecode(compiled.sources[k], (opts.crypto !== 'real' && src.name === '@AzNet/Crypto.lua') ? '@AzNet/FastSimCrypto.lua' : src.name);
        }
        vm.execBytecode(compiled.hooks, '=hooks');
      } else {
        for (const src of opts.sources) {
          if (opts.crypto !== 'real' && src.name === '@AzNet/Crypto.lua') {
            vm.exec(lualib.FAST_CRYPTO, '@AzNet/FastSimCrypto.lua');
          } else {
            vm.exec(src.code, src.name);
          }
        }
        vm.exec(lualib.ARRIVE_HOOKS, '=hooks');
      }
      if (opts.luaProfile) vm.exec(lualib.luaProfiler(opts.luaProfile), '=luaprof');
      if (p.online) {
        if (vm.fireEvent) vm.fireEvent(this.evPlayerLogin);
        else vm.exec('__fire("PLAYER_LOGIN")');
      }
    }
  }

  // ---- send paths -----------------------------------------------------------------------------------
  // Frames that may cross a thread boundary must own their buffer: structured clone copies the WHOLE
  // underlying ArrayBuffer of a view.
  compact(u8) {
    return (this.partCount > 1 && u8.byteLength !== u8.buffer.byteLength) ? u8.slice() : u8;
  }

  // Causal attribution of a frame that is being sent: which received frame / user action / timer queued it.
  // Exact for single-frame payloads (matched by channel + target + bytes against the enqueue hook); frames
  // without a match (chunks of multi-frame payloads) fall back to the currently running context.
  attribute(p, chan, target, text, type, bytes) {
    const m = this.m;
    const key = chan + '|' + target + '|' + latin1(text);
    let c = p.enq.get(key);
    if (c) p.enq.delete(key);
    else { c = this.ctx; m.unattributedFrames++; }
    const rclass = c.rclass === 'timer' ? 'timer:' + type : c.rclass;
    const depth = c.depth + 1;
    const pair = (c.ptype || c.rclass) + '>' + type;
    m.causePairs[pair] = (m.causePairs[pair] || 0) + 1;
    if (c.isDelivery) {
      let h = m.fanoutHist[c.ptype];
      if (!h) h = m.fanoutHist[c.ptype] = new Float64Array(FANOUT_BINS);
      if (c.sent > 0) h[Math.min(c.sent, FANOUT_BINS - 1)]--;
      h[Math.min(c.sent + 1, FANOUT_BINS - 1)]++;
      c.sent++;
    }
    let cs = m.cascade[rclass];
    if (!cs) cs = m.cascade[rclass] = { frames: 0, bytes: 0, deliveries: 0 };
    cs.frames++;
    cs.bytes += bytes;
    let dh = m.cascadeDepth[rclass];
    if (!dh) dh = m.cascadeDepth[rclass] = new Float64Array(DEPTH_BINS);
    dh[Math.min(depth, DEPTH_BINS - 1)]++;
    let rs = null;
    if (c.root) {
      rs = m.cascadeRoots[c.root];
      if (!rs) rs = m.cascadeRoots[c.root] = { frames: 0, bytes: 0, deliveries: 0 };
      rs.frames++;
      rs.bytes += bytes;
    }
    let it = null;
    const item = itemKey(text, type);
    if (item) {
      it = m.items[item];
      if (!it) it = m.items[item] = { tx: 0, txBytes: 0, deliveries: 0, deliveredBytes: 0 };
      it.tx++;
      it.txBytes += bytes;
      p.held.add(item);
    }
    return { rclass, root: c.root, depth, item, cs, rs, it };
  }

  // TX accounting shared by both send paths; returns the frame type.
  countTx(p, chan, text, si) {
    const m = this.m;
    const bytes = text.length;
    m.txPackets++;
    m.txBytes += bytes;
    m.byChanTx[chan] = (m.byChanTx[chan] || 0) + 1;
    const tag = String.fromCharCode(text[0]);
    if (m.byTagTx[tag] !== undefined) m.byTagTx[tag]++;
    const row = p.idx * this.secs + si;
    m.nodeSecTxBytes[row] += bytes;
    m.nodeSecTxPkts[row]++;
    m.secTxPkts[si]++;
    m.secTxBytes[si] += bytes;
    const type = frameType(text);
    if (type.charCodeAt(0) === 63) m.unknownTagPackets++;
    bump(m.byType, type, 'txPkts', 1);
    bump(m.byType, type, 'txBytes', bytes);
    bump(m.byChan, chan, 'txPkts', 1);
    bump(m.byChan, chan, 'txBytes', bytes);
    const ct = chan + '/' + type;
    bump(m.byChanType, ct, 'txPkts', 1);
    bump(m.byChanType, ct, 'txBytes', bytes);
    let series = m.secTypeTxPkts[type];
    if (!series) {
      series = m.secTypeTxPkts[type] = new Float64Array(this.secs);
      m.secTypeTxBytes[type] = new Float64Array(this.secs);
    }
    series[si]++;
    m.secTypeTxBytes[type][si] += bytes;
    return type;
  }

  countDelivered(chan, type, bytes, nr, si) {
    const m = this.m;
    m.secDeliveredBytes[si] += bytes * nr;
    bump(m.byType, type, 'deliveries', nr);
    bump(m.byType, type, 'deliveredBytes', bytes * nr);
    bump(m.byChan, chan, 'deliveries', nr);
    bump(m.byChan, chan, 'deliveredBytes', bytes * nr);
    const ct = chan + '/' + type;
    bump(m.byChanType, ct, 'deliveries', nr);
    bump(m.byChanType, ct, 'deliveredBytes', bytes * nr);
  }

  undelivered(a, reason, type, bytes, result) {
    const m = this.m;
    m.undelivered[reason] = (m.undelivered[reason] || 0) + 1;
    m.undeliveredBytes[reason] = (m.undeliveredBytes[reason] || 0) + bytes;
    return a.retInt(result === undefined ? 9 : result);
  }

  // The API refused the send: nothing goes on the wire, the addon gets the result code.
  reject(a, code, chatType) {
    const k = (RESULT_NAME[code] || 'Result' + code) + ':' + chatType;
    this.m.rejected[k] = (this.m.rejected[k] || 0) + 1;
    return a.retInt(code);
  }

  // Optional scenario (--lockdown F): a share F of the players spends one 60 s window in an encounter, during
  // which the client is in chat-messaging lockdown (and counts as "in instanced content" for the throttle).
  inLockdown(p) {
    if (p.lockdownAt === undefined) return false;
    return this.simTime >= p.lockdownAt && this.simTime < p.lockdownAt + LOCKDOWN_SEC;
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
    // Debug aid: AZNET_SIM_TRACE=<file> appends one line per send attempt (sim seconds, sender, channel, target,
    // first bytes of the frame). Use with --workers 1; it does not influence the run.
    if (TRACE_FILE) fs.appendFileSync(TRACE_FILE, `${(this.simTime - this.startSec).toFixed(2)}	${p.name}	${chatType}	${target}	${bytes}	${Buffer.from(text.subarray(0, 70)).toString('latin1').replace(/	/g, ' ')}
`);
    const si = Math.floor(this.simTime) - this.startSec;

    const L = this.L;
    const enforce = L.enforce !== false;
    const isWhisper = chatType === 'WHISPER';
    const locked = this.inLockdown(p);
    const shout = chatType === 'YELL' ? L.yell : chatType === 'SAY' ? L.say : null;
    // optional scenario (--send-restricted F): trial / veteran accounts receive but cannot send addon messages
    if (enforce && p.sendRestricted) return this.reject(a, L.restrictedAccounts.result, chatType);
    if (locked) {
      m.lockdownSends++; // attempted while the client is in an encounter window
      if (enforce && L.lockdown.applies) return this.reject(a, L.lockdown.result, chatType);
    }
    if (enforce) {
      if (shout) {
        if (!shout.delivers) return this.reject(a, shout.result, chatType);
        if (shout.throttle) {
          // the profile's own per-client SAY/YELL allowance
          const key = p.idx + ':' + chatType;
          let b = this.shoutTokens.get(key);
          if (!b) { b = { tokens: shout.throttle.burst, at: this.simTime }; this.shoutTokens.set(key, b); }
          b.tokens = Math.min(shout.throttle.burst, b.tokens + (this.simTime - b.at) * shout.throttle.perSec);
          b.at = this.simTime;
          if (b.tokens < 1) {
            m.throttlesHit++;
            m.nodeThrottled[p.idx]++;
            m.throttleByChan[chatType] = (m.throttleByChan[chatType] || 0) + 1;
            return this.reject(a, shout.throttle.result, chatType);
          }
          b.tokens -= 1;
        }
      } else if (!this.validChat.has(chatType)) {
        return this.reject(a, 4, chatType);
      }
    }
    // Per-prefix throttle: every chat type except the exempt ones (whispers) outside instanced content.
    const T = L.prefixThrottle;
    if (!this.throttleExempt.has(chatType) || (locked && T.exemptionLiftedInInstances)) {
      const now = this.simTime;
      let tokens = Math.min(T.burst, this.throttleTokens[p.idx] + (now - this.throttleAt[p.idx]) * T.perSec);
      this.throttleAt[p.idx] = now;
      if (tokens >= 1) {
        tokens -= 1;
      } else {
        m.throttlesHit++;
        m.nodeThrottled[p.idx]++;
        m.throttleByChan[chatType] = (m.throttleByChan[chatType] || 0) + 1;
        if (enforce) {
          this.throttleTokens[p.idx] = tokens;
          return this.reject(a, T.result, chatType);
        }
      }
      this.throttleTokens[p.idx] = tokens;
    }
    if (bytes > L.maxFrameBytes.value) m.framesOver255++;
    const row = p.idx * this.secs + si;
    if (isWhisper) {
      m.nodeSecTxPktsWh[row]++;
      const wk = p.idx + ':' + Math.floor(si / 60);
      let set = this.whisperTargets.get(wk);
      if (!set) { set = new Set(); this.whisperTargets.set(wk, set); }
      set.add(target);
    } else {
      m.nodeSecTxPktsNW[row]++;
    }

    const type = this.countTx(p, chatType, text, si);
    const fr = this.attribute(p, chatType, target, text, type, bytes);

    let recipients = [];
    if (chatType === 'GUILD') {
      if (!p.guild) return this.undelivered(a, 'noGuild', type, bytes);
      recipients = this.guildBuckets.get(p.guild) || [];
    } else if (chatType === 'YELL') {
      recipients = this.zoneBuckets.get(`${p.faction}:${p.zone}`) || [];
    } else if (chatType === 'PARTY' || chatType === 'RAID' || (chatType === 'INSTANCE_CHAT' && !this.opts.legacyGroupRouting)) {
      // the group channels all reach the members of the sender's group (the only group kind simulated)
      if (!p.party) return this.undelivered(a, 'noParty', type, bytes);
      recipients = this.world.parties.get(p.party).filter(x => x.online);
    } else if (chatType === 'WHISPER') {
      const dest = this.world.byName.get(target.replace(/ .*$/, ''));
      if (!dest) return this.undelivered(a, 'whisperUnknownTarget', type, bytes);
      if (!dest.online) {
        m.whisperOfflineByType[type] = (m.whisperOfflineByType[type] || 0) + 1;
        // the game answers with a system message (delivered next step); the result code is the profile's
        if (L.offlineWhisper.systemMessage) {
          p.rxQueue.push({ sys: `No player named '${dest.full}' is currently playing.`, ord: this.curOrd });
        }
        return this.undelivered(a, 'whisperOffline', type, bytes, L.offlineWhisper.result);
      }
      if (dest.faction !== p.faction && !this.opts.crossFactionWhispers) return this.undelivered(a, 'whisperCrossFaction', type, bytes);
      recipients = [dest];
    } else {
      // a chat type the harness does not route (reported, so a fidelity gap is visible instead of silent)
      m.undelivered['unrouted:' + chatType] = (m.undelivered['unrouted:' + chatType] || 0) + 1;
      m.undeliveredBytes['unrouted:' + chatType] = (m.undeliveredBytes['unrouted:' + chatType] || 0) + bytes;
    }

    const nr = recipients.length;
    if (nr > 0) {
      m.serverDeliveries += nr;
      m.serverDeliveredBytes += bytes * nr;
      m.byChanDeliveries[chatType] = (m.byChanDeliveries[chatType] || 0) + nr;
      m.secDeliveries[si] += nr;
      this.countDelivered(chatType, type, bytes, nr, si);
      // deliveries that somebody else has to handle (a broadcast also echoes back to its sender)
      const others = nr - (recipients.indexOf(p) >= 0 ? 1 : 0);
      fr.cs.deliveries += others;
      if (fr.rs) fr.rs.deliveries += others;
      if (fr.it) { fr.it.deliveries += others; fr.it.deliveredBytes += bytes * others; }
      const pkt = { bn: false, prefix: this.compact(prefix), text: this.compact(text), chan: this.chanToBytes(chatType), from: p.idx, ord: this.curOrd,
                    chanName: chatType, type, rclass: fr.rclass, root: fr.root, depth: fr.depth, item: fr.item };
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
    const type = this.countTx(p, 'BNET', text, si);
    const fr = this.attribute(p, 'BNET', String(targetGid), text, type, bytes);
    fr.cs.deliveries++;
    if (fr.rs) fr.rs.deliveries++;
    if (fr.it) { fr.it.deliveries++; fr.it.deliveredBytes += bytes; }
    this.countDelivered('BNET', type, bytes, 1, si);
    m.serverDeliveries++;
    m.serverDeliveredBytes += bytes;
    m.byChanDeliveries.BNET++;
    m.secDeliveries[si]++;
    m.nodeSecRxBytes[dest.idx * this.secs + si] += bytes;
    m.nodeSecRxPkts[dest.idx * this.secs + si]++;
    this.enqueue(dest, { bn: true, prefix: this.compact(prefix), text: this.compact(text), chan: null, from: p.idx, ord: this.curOrd,
                         chanName: 'BNET', type, rclass: fr.rclass, root: fr.root, depth: fr.depth, item: fr.item });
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

    // Bring cold joiners online when their joinAt arrives (every partition tracks everyone's online flag).
    // Micro-scenarios may additionally take one player offline (leaveAt) and bring it back (rejoinAt).
    this.ctx = TIMER_CTX;
    let anyJoined = false;
    for (const p of players) {
      if (!p.online && !p.left && this.simTime >= p.joinAt) {
        p.online = true;
        anyJoined = true;
        if (p.vm) { if (p.vm.fireEvent) p.vm.fireEvent(this.evPlayerLogin); else p.vm.exec('__fire("PLAYER_LOGIN")'); }
      } else if (p.online && p.leaveAt !== undefined && !p.left && this.simTime >= p.leaveAt) {
        p.online = false;
        p.left = true;
        p.rxQueue = [];
        anyJoined = true;
      } else if (p.left && !p.rejoined && p.rejoinAt !== undefined && this.simTime >= p.rejoinAt) {
        p.online = true;
        p.rejoined = true;
        anyJoined = true;
        if (p.vm) { if (p.vm.fireEvent) p.vm.fireEvent(this.evPlayerLogin); else p.vm.exec('__fire("PLAYER_LOGIN")'); }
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
        if (pkt.sys) {
          // CHAT_MSG_SYSTEM through the addon's message filters; unfiltered = the player sees an error line
          this.ctx = TIMER_CTX;
          const res = vm.sysmsg ? vm.sysmsg(pkt.sys) : vm.exec(`return __sysmsg(${JSON.stringify(pkt.sys)})`);
          if (res !== '1') this.m.visibleErrors++;
          continue;
        }
        const sender = players[pkt.from];
        const m = this.m;
        m.rxByType[pkt.type] = (m.rxByType[pkt.type] || 0) + 1;
        if (pkt.item) {
          const k = pkt.chanName + '/' + pkt.type;
          let rx = m.itemRx[k];
          if (!rx) rx = m.itemRx[k] = { frames: 0, bytes: 0, dupFrames: 0, dupBytes: 0 };
          rx.frames++;
          rx.bytes += pkt.text.length;
          if (p.held.has(pkt.item)) { rx.dupFrames++; rx.dupBytes += pkt.text.length; }
          // micro-scenarios: which peers serve items to the designated late joiner?
          if (this.microX === p.idx) this.microServers.add(pkt.from);
          else p.held.add(pkt.item);
        }
        this.ctx = { ptype: pkt.type, rclass: pkt.rclass, root: pkt.root, depth: pkt.depth, sent: 0, isDelivery: true };
        if (pkt.bn) vm.fireBNet(pkt.prefix, pkt.text, sender.gameAccountID);
        else vm.fireAddon(pkt.prefix, pkt.text, pkt.chan, sender.fullBytes || (sender.fullBytes = this.rt.bytes(sender.full)));
      }
    }
  }

  // Run a scheduled user action on an owned player. `ord` = ordinal of the action within this step.
  // `cause` = { rclass, root } labels everything the action queues (e.g. 'action:post', 'action:post:17').
  exec(playerIdx, code, ord, cause) {
    this.curOrd = ord;
    this.ctx = { ptype: null, rclass: (cause && cause.rclass) || 'action', root: (cause && cause.root) || null, depth: 0, sent: 0, isDelivery: false };
    const out = this.players[playerIdx].vm.exec(code);
    this.ctx = TIMER_CTX;
    return out;
  }

  endStep() {
    this.ctx = TIMER_CTX;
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

  snapshot() {
    const cloneValMap = (src) => {
      const out = {};
      for (const k of Object.keys(src)) out[k] = { ...src[k] };
      return out;
    };
    const cloneTypedMap = (src) => {
      const out = {};
      for (const k of Object.keys(src)) out[k] = src[k].slice();
      return out;
    };
    const m = this.m;
    const mSnap = {
      txPackets: m.txPackets, txBytes: m.txBytes,
      serverDeliveries: m.serverDeliveries, serverDeliveredBytes: m.serverDeliveredBytes,
      byChanTx: { ...m.byChanTx },
      byChanDeliveries: { ...m.byChanDeliveries },
      byTagTx: { ...m.byTagTx },
      secDeliveries: m.secDeliveries.slice(),
      nodeSecTxBytes: m.nodeSecTxBytes.slice(),
      nodeSecRxBytes: m.nodeSecRxBytes.slice(),
      nodeSecRxPkts: m.nodeSecRxPkts.slice(),
      nodeSecTxPkts: m.nodeSecTxPkts.slice(),
      secTxPkts: m.secTxPkts.slice(),
      secTxBytes: m.secTxBytes.slice(),
      secDeliveredBytes: m.secDeliveredBytes.slice(),
      secTypeTxPkts: cloneTypedMap(m.secTypeTxPkts),
      secTypeTxBytes: cloneTypedMap(m.secTypeTxBytes),
      byType: cloneValMap(m.byType),
      byChan: cloneValMap(m.byChan),
      byChanType: cloneValMap(m.byChanType),
      unknownTagPackets: m.unknownTagPackets,
      undelivered: { ...m.undelivered },
      undeliveredBytes: { ...m.undeliveredBytes },
      whisperOfflineByType: { ...m.whisperOfflineByType },
      throttlesHit: m.throttlesHit,
      nodeThrottled: m.nodeThrottled.slice(),
      throttleByChan: { ...m.throttleByChan },
      rejected: { ...m.rejected },
      lockdownSends: m.lockdownSends,
      visibleErrors: m.visibleErrors,
      framesOver255: m.framesOver255,
      nodeSecTxPktsNW: m.nodeSecTxPktsNW.slice(),
      nodeSecTxPktsWh: m.nodeSecTxPktsWh.slice(),
      nodeMinWhisperTargets: m.nodeMinWhisperTargets.slice(),
      items: cloneValMap(m.items),
      itemRx: cloneValMap(m.itemRx),
      rxByType: { ...m.rxByType },
      causePairs: { ...m.causePairs },
      fanoutHist: cloneTypedMap(m.fanoutHist),
      cascade: cloneValMap(m.cascade),
      cascadeDepth: cloneTypedMap(m.cascadeDepth),
      cascadeRoots: cloneValMap(m.cascadeRoots),
      unattributedFrames: m.unattributedFrames,
    };
    const seen = new Map();
    const cloneCtx = (c) => {
      if (!c) return c;
      let r = seen.get(c);
      if (!r) { r = { ...c }; seen.set(c, r); }
      return r;
    };
    const cloneEnq = (src) => {
      if (!src) return null;
      const out = new Map();
      for (const [k, v] of src) out.set(k, cloneCtx(v));
      return out;
    };
    const shoutTokens = new Map();
    for (const [k, v] of this.shoutTokens) shoutTokens.set(k, { tokens: v.tokens, at: v.at });
    const whisperTargets = new Map();
    for (const [k, v] of this.whisperTargets) whisperTargets.set(k, new Set(v));
    return {
      simTime: this.simTime,
      curOrd: this.curOrd,
      ctx: cloneCtx(this.ctx),
      microX: this.microX,
      microServers: new Set(this.microServers),
      shoutTokens,
      whisperTargets,
      arrivals: this.arrivals.slice(),
      throttleTokens: this.throttleTokens.slice(),
      throttleAt: this.throttleAt.slice(),
      m: mSnap,
      players: this.players.map(p => ({
        online: p.online, left: p.left, rejoined: p.rejoined,
        joinAt: p.joinAt, leaveAt: p.leaveAt, rejoinAt: p.rejoinAt,
        rxUnsorted: p.rxUnsorted,
        rxQueue: p.rxQueue.slice(),
        enq: cloneEnq(p.enq),
        held: p.held ? new Set(p.held) : null,
        rngState: p.rng ? p.rng.getState() : 0,
      })),
      vms: this.owned.map(p => p.vm.snapshot()),
    };
  }

  restore(snap) {
    const cloneValMap = (src) => {
      const out = {};
      for (const k of Object.keys(src)) out[k] = { ...src[k] };
      return out;
    };
    const cloneTypedMap = (src) => {
      const out = {};
      for (const k of Object.keys(src)) out[k] = src[k].slice();
      return out;
    };
    const seen = new Map();
    const cloneCtx = (c) => {
      if (!c) return c;
      let r = seen.get(c);
      if (!r) { r = { ...c }; seen.set(c, r); }
      return r;
    };
    const cloneEnq = (src) => {
      if (!src) return null;
      const out = new Map();
      for (const [k, v] of src) out.set(k, cloneCtx(v));
      return out;
    };
    this.simTime = snap.simTime;
    this.curOrd = snap.curOrd;
    this.ctx = cloneCtx(snap.ctx);
    this.microX = snap.microX;
    this.microServers = new Set(snap.microServers);
    this.shoutTokens = new Map();
    for (const [k, v] of snap.shoutTokens) this.shoutTokens.set(k, { tokens: v.tokens, at: v.at });
    this.whisperTargets = new Map();
    for (const [k, v] of snap.whisperTargets) this.whisperTargets.set(k, new Set(v));
    this.arrivals = snap.arrivals.slice();
    this.throttleTokens = snap.throttleTokens.slice();
    this.throttleAt = snap.throttleAt.slice();
    const s = snap.m;
    this.m = {
      txPackets: s.txPackets, txBytes: s.txBytes,
      serverDeliveries: s.serverDeliveries, serverDeliveredBytes: s.serverDeliveredBytes,
      byChanTx: { ...s.byChanTx },
      byChanDeliveries: { ...s.byChanDeliveries },
      byTagTx: { ...s.byTagTx },
      secDeliveries: s.secDeliveries.slice(),
      nodeSecTxBytes: s.nodeSecTxBytes.slice(),
      nodeSecRxBytes: s.nodeSecRxBytes.slice(),
      nodeSecRxPkts: s.nodeSecRxPkts.slice(),
      nodeSecTxPkts: s.nodeSecTxPkts.slice(),
      secTxPkts: s.secTxPkts.slice(),
      secTxBytes: s.secTxBytes.slice(),
      secDeliveredBytes: s.secDeliveredBytes.slice(),
      secTypeTxPkts: cloneTypedMap(s.secTypeTxPkts),
      secTypeTxBytes: cloneTypedMap(s.secTypeTxBytes),
      byType: cloneValMap(s.byType),
      byChan: cloneValMap(s.byChan),
      byChanType: cloneValMap(s.byChanType),
      unknownTagPackets: s.unknownTagPackets,
      undelivered: { ...s.undelivered },
      undeliveredBytes: { ...s.undeliveredBytes },
      whisperOfflineByType: { ...s.whisperOfflineByType },
      throttlesHit: s.throttlesHit,
      nodeThrottled: s.nodeThrottled.slice(),
      throttleByChan: { ...s.throttleByChan },
      rejected: { ...s.rejected },
      lockdownSends: s.lockdownSends,
      visibleErrors: s.visibleErrors,
      framesOver255: s.framesOver255,
      nodeSecTxPktsNW: s.nodeSecTxPktsNW.slice(),
      nodeSecTxPktsWh: s.nodeSecTxPktsWh.slice(),
      nodeMinWhisperTargets: s.nodeMinWhisperTargets.slice(),
      items: cloneValMap(s.items),
      itemRx: cloneValMap(s.itemRx),
      rxByType: { ...s.rxByType },
      causePairs: { ...s.causePairs },
      fanoutHist: cloneTypedMap(s.fanoutHist),
      cascade: cloneValMap(s.cascade),
      cascadeDepth: cloneTypedMap(s.cascadeDepth),
      cascadeRoots: cloneValMap(s.cascadeRoots),
      unattributedFrames: s.unattributedFrames,
    };
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i], ps = snap.players[i];
      p.online = ps.online; p.left = ps.left; p.rejoined = ps.rejoined;
      p.joinAt = ps.joinAt; p.leaveAt = ps.leaveAt; p.rejoinAt = ps.rejoinAt;
      p.rxUnsorted = ps.rxUnsorted;
      p.rxQueue = ps.rxQueue.slice();
      p.enq = cloneEnq(ps.enq);
      p.held = ps.held ? new Set(ps.held) : null;
      if (p.rng) p.rng.setState(ps.rngState);
    }
    for (let i = 0; i < this.owned.length; i++) this.owned[i].vm.restore(snap.vms[i]);
    this.rebuildIndexes();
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
    // Final store of every owned client that ever logged in, read straight from the saved variables
    // (digest, envelope ids with kind / ts / author key, cert keys) + the addon's own counters.
    this.m.microServedByPeers = this.microServers.size;
    const minutes = Math.ceil(this.secs / 60) + 1;
    for (const [k, set] of this.whisperTargets) {
      const [idx, minute] = k.split(':').map(Number);
      this.m.nodeMinWhisperTargets[idx * minutes + minute] = set.size;
    }
    const finalStates = [];
    const luaStats = {};
    for (const p of this.owned) {
      if (!p.online) continue;
      finalStates.push({ idx: p.idx, text: (this.compiled && p.vm.execBytecode) ? p.vm.execBytecode(this.compiled.finalState, '=final') : p.vm.exec(lualib.FINAL_STATE) });
      const statsRes = (this.compiled && p.vm.execBytecode) ? p.vm.execBytecode(this.compiled.addonStats, '=stats') : p.vm.exec(lualib.ADDON_STATS);
      for (const kv of statsRes.split(',')) {
        const [k, v] = kv.split('=');
        if (k) luaStats[k] = (luaStats[k] || 0) + Number(v);
      }
    }
    return { metrics: this.m, present, luaProfile, finalStates, arrivals: this.arrivals, luaStats,
             limitsProfile: this.partIndex === 0 ? {
               name: this.L.name, description: this.L.description, enforce: this.L.enforce !== false, unverified: this.L.unverified,
               values: { throttleBurst: this.L.prefixThrottle.burst, throttlePerSec: this.L.prefixThrottle.perSec,
                         maxFrameBytes: this.L.maxFrameBytes.value, yellDelivers: this.L.yell.delivers },
             } : undefined };
  }
}

module.exports = { Partition, DT };
