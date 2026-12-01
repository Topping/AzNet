'use strict';
// Engine-independent measurement. Both engines report every frame they put on
// the wire and every item (post / reply / vote / cert) a node stores; this
// module turns that into convergence curves, per-client traffic percentiles,
// server delivery load, cold-join catch-up times and cross-cluster latency.
//
// It also owns the canonical "who holds what" bitsets, which the abstract
// engine uses directly as its store.

const { CH, CH_NAMES } = require('./world');

const TAGS = ['B', 'S', 'W', 'K', 'P', 'R', 'V', 'D', 'C'];
const TAG = { B: 0, S: 1, W: 2, K: 3, P: 4, R: 5, V: 6, D: 7, C: 8 };
const CLASSES = ['P', 'R', 'V', 'K'];
const CLS = { P: 0, R: 1, V: 2, K: 3 };

function quantiles(values) {
  const a = Float64Array.from(values).sort();
  const n = a.length;
  if (!n) return { n: 0, avg: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const q = (p) => a[Math.min(n - 1, Math.floor(p * n))];
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i];
  return { n, avg: s / n, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: a[n - 1] };
}

function round(x, d = 2) { const m = Math.pow(10, d); return Math.round(x * m) / m; }
function roundAll(o, d = 2) {
  const out = {};
  for (const k of Object.keys(o)) out[k] = typeof o[k] === 'number' ? round(o[k], d) : o[k];
  return out;
}

class Metrics {
  constructor(world, sc) {
    this.world = world;
    this.sc = sc;
    const nAd = this.nAd = world.nAdopters;
    this.trace = null;

    // ---- items & holdings
    this.items = [];                // { kind, cls, author, t, tracked }
    this.itemCls = new Uint8Array(256);
    this.holdersOnline = new Int32Array(256);
    this.holdersAll = new Int32Array(256);
    this.firstRelay = new Float32Array(256).fill(NaN); // first time a non-author stored the item (-1 if preseeded)
    this.q50 = new Float32Array(256).fill(NaN);
    this.q90 = new Float32Array(256).fill(NaN);
    this.q99 = new Float32Array(256).fill(NaN);
    this.W = 4;                     // 32-bit words per node
    this.hold = new Uint32Array(nAd * this.W);
    this.certs = new Array(nAd);    // slot -> Map(author player id -> time learned); includes own cert
    for (let s = 0; s < nAd; s++) this.certs[s] = new Map([[world.adPlayer[s], -Infinity]]);
    this.certItem = new Map();      // author player -> item idx (tracked certs only)
    this.classCount = [0, 0, 0, 0];
    this.classHeldOnline = [0, 0, 0, 0];
    this.tracked = [];              // tracked posts for boundary latency: { item, firstGuild: Map, firstFaction, firstRealm }
    this.trackedByItem = new Map();
    this.trackedPerApp = new Map();
    this.evicted = 0;
    this.evictedByApp = new Map();

    // ---- catch-up tracking (cold joiners and returning players)
    this.joinBound = new Int32Array(nAd).fill(-1);   // items with idx < bound existed at login
    this.joinNeed = new Int32Array(nAd);
    this.joinAt = new Float64Array(nAd);
    this.joinCold = new Uint8Array(nAd);
    this.catchups = { cold: [], rejoin: [] };
    this.joinsStarted = { cold: 0, rejoin: 0 };
    this.sessOpen = new Float64Array(nAd).fill(NaN);
    this.sessions = Array.from({ length: nAd }, () => []);
    this.freeOpen = new Float64Array(nAd).fill(NaN);
    this.lockAt = new Float64Array(nAd).fill(NaN);
    this.freeSessions = Array.from({ length: nAd }, () => []);
    this.lastSyncActAt = new Float64Array(nAd).fill(-Infinity);
    this.lateGuildGains = new Map();

    // ---- traffic
    this.txBytes = new Float64Array(nAd); this.txMsgs = new Float64Array(nAd);
    this.rxBytes = new Float64Array(nAd); this.rxMsgs = new Float64Array(nAd);
    this.curTx = new Float32Array(nAd); this.curRx = new Float32Array(nAd);
    this.curTxM = new Float32Array(nAd); this.curRxM = new Float32Array(nAd);
    this.peakTx = new Float32Array(nAd); this.peakRx = new Float32Array(nAd);
    this.peakTxM = new Float32Array(nAd); this.peakRxM = new Float32Array(nAd);
    this.peakOH = new Float32Array(nAd);          // busiest second incl. 40 B per message (ChatThrottleLib accounting)
    this.chanMask = new Uint8Array(nAd);          // one bit per channel (CH) the client sent or received on
    this.touched = []; this.isTouched = new Uint8Array(nAd);
    this.curSec = 0; this.curSecDeliv = 0; this.peakDeliv = 0;
    const nc = CH_NAMES.length, nt = TAGS.length;
    this.chanFrames = new Float64Array(nc); this.chanBytes = new Float64Array(nc);
    this.chanDeliv = new Float64Array(nc); this.chanDelivBytes = new Float64Array(nc);
    this.chanFanAll = new Float64Array(nc);
    this.tagFrames = new Float64Array(nt); this.tagDeliv = new Float64Array(nt); this.tagBytes = new Float64Array(nt);
    this.whispers = { sent: 0, toOffline: 0, toNonAdopter: 0, unreachable: 0, bnetSent: 0, bnetToNonAdopter: 0, bnetToOffline: 0 };

    // ---- amplification: how many copies of each item travel per recipient that needed it
    this.kindFrames = new Float64Array(4); this.kindCopies = new Float64Array(4);
    this.rxUseful = new Float64Array(4); this.rxDup = new Float64Array(4); this.rxOther = new Float64Array(4);
    this.usefulBytes = new Float64Array(4); this.dupBytesKind = new Float64Array(4); this.dupBytesChan = new Float64Array(nc);
    this.contentBytes = 0;
    // ---- 60 s windows and whisper fan-out, on a sample of clients (all of them up to 4,000)
    this.winEvery = Math.max(1, Math.ceil(nAd / 4000));
    const nWin = Math.ceil(nAd / this.winEvery);
    this.winMsgs = new Float32Array(nWin); this.winBytes = new Float32Array(nWin);
    this.winTargets = new Array(nWin).fill(null);
    this.winMinute = 0;
    this.winSamples = { msgs: [], bytes: [], targets: [] };
    // Per sampled client: busiest 60 s / 10 s window (the "clientLimits" figures shared with load-sim.js).
    this.winNW = new Float32Array(nWin); this.winWh = new Float32Array(nWin); this.win10NW = new Float32Array(nWin);
    this.maxNW60 = new Float32Array(nWin); this.maxWh60 = new Float32Array(nWin); this.maxNW10 = new Float32Array(nWin); this.maxTargets = new Float32Array(nWin);
    this.winTen = 0;
    this.framesOver255 = 0; this.max1sInclOverhead = 0;
    this.limits = null;

    // ---- time series
    this.sampleSec = sc.metrics.sampleSec;
    this.nextSample = 0;
    this.ivChanDeliv = new Float64Array(nc); this.ivTagDeliv = new Float64Array(nt);
    this.ivTxBytes = 0; this.ivTxFrames = 0; this.ivMaxTx = 0; this.ivMaxRx = 0;
    this.series = {
      frames: [], bytes: [],
      t: [], online: [], covP: [], covR: [], covV: [], covK: [], digest: [], distinctDigests: [],
      items: [], txAvg: [], txMax: [], rxMax: [], deliv: CH_NAMES.map(() => []), delivTag: TAGS.map(() => []),
    };
    this.onlineIntegral = 0; this.lastOnlineT = 0;
  }

  // ---------------------------------------------------------------- holdings
  _growItems() {
    const n = this.itemCls.length * 2;
    const grow = (a, C, fill) => { const b = new C(n); if (fill !== undefined) b.fill(fill); b.set(a); return b; };
    this.itemCls = grow(this.itemCls, Uint8Array);
    this.holdersOnline = grow(this.holdersOnline, Int32Array);
    this.holdersAll = grow(this.holdersAll, Int32Array);
    this.firstRelay = grow(this.firstRelay, Float32Array, NaN);
    this.q50 = grow(this.q50, Float32Array, NaN);
    this.q90 = grow(this.q90, Float32Array, NaN);
    this.q99 = grow(this.q99, Float32Array, NaN);
  }

  _growWords() {
    const W2 = this.W * 2, nAd = this.nAd;
    const h = new Uint32Array(nAd * W2);
    for (let s = 0; s < nAd; s++) h.set(this.hold.subarray(s * this.W, (s + 1) * this.W), s * W2);
    this.hold = h; this.W = W2;
  }

  // kind: 'P' | 'R' | 'V' | 'K'.  Returns the item index.
  newItem(kind, author, t, extra) {
    const idx = this.items.length;
    if (idx >= this.itemCls.length) this._growItems();
    while (idx >= this.W * 32) this._growWords();
    const cls = CLS[kind];
    const it = { kind, cls, author, t, app: 'scrolls', scope: 'realm' };
    if (extra) Object.assign(it, extra);
    this.items.push(it);
    this.itemCls[idx] = cls;
    if (t < 0) this.firstRelay[idx] = -1;
    this.classCount[cls]++;
    if (kind === 'P' && t >= 0) {
      const nApps = this.world.apps ? this.world.apps.length : 1;
      let shouldTrack = false;
      if (nApps <= 1) {
        shouldTrack = this.tracked.length < this.sc.metrics.trackedPosts;
      } else {
        const perApp = Math.max(8, Math.floor(this.sc.metrics.trackedPosts / nApps));
        const curApp = this.trackedPerApp.get(it.app) || 0;
        if (curApp < perApp) {
          this.trackedPerApp.set(it.app, curApp + 1);
          shouldTrack = true;
        }
      }
      if (shouldTrack) {
        const tr = { item: idx, firstGuild: new Map(), firstFaction: [NaN, NaN], firstRealm: new Float64Array(this.world.R).fill(NaN) };
        this.tracked.push(tr);
        this.trackedByItem.set(idx, tr);
      }
    }
    if (this.trace) this.trace.onItem(idx, it);
    return idx;
  }

  has(player, item) {
    const s = this.world.slot[player];
    return (this.hold[s * this.W + (item >>> 5)] >>> (item & 31)) & 1;
  }

  // Node `player` stored `item` at time t. Returns true if it was new to the node.
  gain(player, item, t) {
    const w = this.world, s = w.slot[player];
    const wOff = item >>> 5, wi = s * this.W + wOff, bit = 1 << (item & 31);
    if (this.hold[wi] & bit) return false;
    this.hold[wi] |= bit;
    this.holdersAll[item]++;
    const it0 = this.items[item], cls0 = this.itemCls[item];
    if (player !== it0.author && this.firstRelay[item] !== this.firstRelay[item]) this.firstRelay[item] = t;
    if (t > 0 && cls0 !== CLS.K && t >= this.sc.duration - 240) {
      const g = w.guild[player];
      if (g >= 0) {
        const key = g * 1048576 + item;
        const existing = this.lateGuildGains.get(key);
        if (existing) {
          existing.push(s, t);
        } else {
          const gm = w.guilds[g].members;
          let guildHad = false;
          for (let k = 0; k < gm.length; k++) {
            const mp = gm[k], ms = w.slot[mp];
            if (ms >= 0 && ms !== s && w.online[mp] && (this.hold[ms * this.W + wOff] & bit)) { guildHad = true; break; }
          }
          if (!guildHad) this.lateGuildGains.set(key, [s, t]);
        }
      }
    }
    if (w.online[player]) {
      const h = ++this.holdersOnline[item];
      this.classHeldOnline[this.itemCls[item]]++;
      const n = w.onlineAd.length;
      const it = this.items[item];
      if (it.t >= 0) {
        if (this.q50[item] !== this.q50[item] && h >= 0.5 * n) this.q50[item] = t - it.t;
        if (this.q90[item] !== this.q90[item] && h >= 0.9 * n) this.q90[item] = t - it.t;
        if (this.q99[item] !== this.q99[item] && h >= 0.99 * n) this.q99[item] = t - it.t;
      }
    }
    const tr = this.trackedByItem.get(item);
    if (tr) {
      const g = w.guild[player];
      if (g >= 0 && !tr.firstGuild.has(g)) tr.firstGuild.set(g, t);
      const f = w.faction[player], r = w.realm[player];
      if (tr.firstFaction[f] !== tr.firstFaction[f]) tr.firstFaction[f] = t;
      if (tr.firstRealm[r] !== tr.firstRealm[r]) tr.firstRealm[r] = t;
    }
    const jb = this.joinBound[s];
    if (jb >= 0 && item < jb && this.itemCls[item] !== CLS.K) {
      if (--this.joinNeed[s] <= 0) {
        this.joinBound[s] = -1;
        (this.joinCold[s] ? this.catchups.cold : this.catchups.rejoin).push(t - this.joinAt[s]);
      }
    }
    if (this.trace) this.trace.onGain(player, item, t);
    return true;
  }

  // Node `player` evicted `item` during GC/TTL. Returns true if it was held.
  lose(player, item) {
    const w = this.world, s = w.slot[player];
    const wOff = item >>> 5, wi = s * this.W + wOff, bit = 1 << (item & 31);
    if (!(this.hold[wi] & bit)) return false;
    this.hold[wi] &= ~bit;
    this.holdersAll[item]--;
    if (w.online[player]) {
      this.holdersOnline[item]--;
      this.classHeldOnline[this.itemCls[item]]--;
    }
    const jb = this.joinBound[s];
    if (jb >= 0 && item < jb && this.itemCls[item] !== CLS.K) this.joinNeed[s]++;
    this.evicted++;
    const app = this.items[item] && this.items[item].app;
    if (app) this.evictedByApp.set(app, (this.evictedByApp.get(app) || 0) + 1);
    return true;
  }

  // Cert of `author` learned by `player`. Returns true if new.
  gainCert(player, author, t) {
    const set = this.certs[this.world.slot[player]];
    if (set.has(author)) return false;
    set.set(author, t);
    const item = this.certItem.get(author);
    if (item !== undefined) this.gain(player, item, t);
    return true;
  }

  hasCert(player, author) { return this.certs[this.world.slot[player]].has(author); }

  // Called when `author` publishes: start tracking convergence of its cert.
  trackCert(author, t) {
    if (this.certItem.has(author) || this.certItem.size >= 256) return;
    const item = this.newItem('K', author, t);
    this.certItem.set(author, item);
    const w = this.world;
    for (let s = 0; s < this.nAd; s++) if (this.certs[s].has(author)) this.gain(w.adPlayer[s], item, t);
  }

  _walkHoldings(slot, sign) {
    const base = slot * this.W;
    for (let k = 0; k < this.W; k++) {
      let word = this.hold[base + k];
      while (word) {
        const b = 31 - Math.clz32(word & -word);
        word &= word - 1;
        const item = (k << 5) + b;
        this.holdersOnline[item] += sign;
        this.classHeldOnline[this.itemCls[item]] += sign;
      }
    }
  }

  countEnvsHeld(slot) {
    const base = slot * this.W;
    let n = 0;
    for (let k = 0; k < this.W; k++) {
      let word = this.hold[base + k];
      while (word) {
        const b = 31 - Math.clz32(word & -word);
        word &= word - 1;
        if (this.itemCls[(k << 5) + b] !== CLS.K) n++;
      }
    }
    return n;
  }

  _noteOnline(t) {
    this.onlineIntegral += this.world.onlineAd.length * (t - this.lastOnlineT);
    this.lastOnlineT = t;
  }

  // world.onlineAd already includes the player when this is called.
  onLogin(player, cold, t) {
    const s = this.world.slot[player];
    this.sessOpen[s] = t;
    this.freeOpen[s] = t;
    this.lockAt[s] = this.world.combat[player] ? t : NaN;
    this.onlineIntegral += (this.world.onlineAd.length - 1) * (t - this.lastOnlineT);
    this.lastOnlineT = t;
    this._walkHoldings(s, +1);
    if (t > 0) {
      const envTotal = this.classCount[0] + this.classCount[1] + this.classCount[2];
      const need = Math.ceil(this.sc.metrics.coldConvergeShare * envTotal) - this.countEnvsHeld(s);
      if (need > 0) {
        this.joinBound[s] = this.items.length;
        this.joinNeed[s] = need;
        this.joinAt[s] = t;
        this.joinCold[s] = cold ? 1 : 0;
        this.joinsStarted[cold ? 'cold' : 'rejoin']++;
      }
    }
  }

  onLogout(player, t) {
    const s = this.world.slot[player];
    if (this.sessOpen[s] === this.sessOpen[s]) { this.sessions[s].push(this.sessOpen[s], t); this.sessOpen[s] = NaN; }
    if (this.freeOpen[s] === this.freeOpen[s]) {
      const endT = (this.lockAt[s] === this.lockAt[s] && t - this.lockAt[s] >= 25) ? this.lockAt[s] : t;
      if (endT > this.freeOpen[s]) this.freeSessions[s].push(this.freeOpen[s], endT);
      this.freeOpen[s] = NaN; this.lockAt[s] = NaN;
    }
    this.onlineIntegral += (this.world.onlineAd.length + 1) * (t - this.lastOnlineT);
    this.lastOnlineT = t;
    this._walkHoldings(s, -1);
    this.joinBound[s] = -1;
  }

  // ----------------------------------------------------------------- traffic
  _touch(s) { if (!this.isTouched[s]) { this.isTouched[s] = 1; this.touched.push(s); } }

  _tx(sender, chan, tag, bytes, t = 0) {
    const s = this.world.slot[sender];
    if (tag === TAG.S) this.lastSyncActAt[s] = t;
    this.txBytes[s] += bytes; this.txMsgs[s]++;
    this.curTx[s] += bytes; this.curTxM[s]++;
    this._touch(s);
    this.chanMask[s] |= 1 << chan;
    this.chanFrames[chan]++; this.chanBytes[chan] += bytes;
    this.tagFrames[tag]++; this.tagBytes[tag] += bytes;
    this.ivTxBytes += bytes; this.ivTxFrames++;
    // H4 is SendAddonMessage's limit; Battle.net game data is bound by the addon's own cap instead
    if (chan !== CH.BNET && bytes > 255) this.framesOver255++;
    if (s % this.winEvery === 0) {
      const k = s / this.winEvery;
      this.winMsgs[k]++; this.winBytes[k] += bytes;
      if (chan === CH.WHISPER) this.winWh[k]++;
      else if (chan !== CH.BNET) { this.winNW[k]++; this.win10NW[k]++; }
    }
  }

  // A frame carrying an item of class cls (P/R/V/K) left a client towards `copies` recipients.
  itemTx(cls, copies) { this.kindFrames[cls]++; this.kindCopies[cls] += copies; }
  // A recipient processed an item: code 1 = it needed it, 0 = duplicate, 2 = rejected or parked (missing cert, quota).
  itemRx(cls, code, bytes, chan) {
    if (code === 1) { this.rxUseful[cls]++; this.usefulBytes[cls] += bytes; }
    else if (code === 0) { this.rxDup[cls]++; this.dupBytesKind[cls] += bytes; this.dupBytesChan[chan] += bytes; }
    else this.rxOther[cls]++;
  }
  content(bytes) { this.contentBytes += bytes; }

  _rx(player, bytes, chan) {
    const s = this.world.slot[player];
    this.rxBytes[s] += bytes; this.rxMsgs[s]++;
    if (chan !== undefined) this.chanMask[s] |= 1 << chan;
    this.curRx[s] += bytes; this.curRxM[s]++;
    this._touch(s);
  }

  // One frame on a broadcast channel. `audience` = online adopters on the channel (incl. sender).
  broadcast(t, sender, chan, tag, bytes, audience) {
    this._tx(sender, chan, tag, bytes, t);
    const n = audience.length;
    for (let k = 0; k < n; k++) { const r = audience[k]; if (r !== sender) this._rx(r, bytes, chan); }
    // The server also echoes the frame back to the sender: n deliveries.
    this.chanDeliv[chan] += n; this.chanDelivBytes[chan] += n * bytes;
    this.tagDeliv[tag] += n;
    this.ivChanDeliv[chan] += n; this.ivTagDeliv[tag] += n;
    this.curSecDeliv += n;
    this.chanFanAll[chan] += this.world.audienceAll(sender, chan, n);
    if (this.trace) this.trace.onBroadcast(t, sender, chan, tag, audience);
  }

  // One WHISPER / BNET frame. status: 0 delivered, 1 target offline, 2 target is not running AzNet,
  // 3 unreachable (cross-faction whisper).
  unicast(t, sender, chan, tag, bytes, dest, status) {
    this._tx(sender, chan, tag, bytes, t);
    const wh = this.whispers;
    if (chan === CH.BNET) wh.bnetSent++; else {
      wh.sent++;
      const s = this.world.slot[sender];
      if (s % this.winEvery === 0) { const k = s / this.winEvery; (this.winTargets[k] || (this.winTargets[k] = new Set())).add(dest); }
    }
    if (status === 0) {
      this._rx(dest, bytes, chan);
      this.chanDeliv[chan]++; this.chanDelivBytes[chan] += bytes;
      this.tagDeliv[tag]++;
      this.ivChanDeliv[chan]++; this.ivTagDeliv[tag]++;
      this.curSecDeliv++;
      this.chanFanAll[chan]++;
      if (this.trace) this.trace.onUnicast(t, sender, chan, tag, dest);
    } else if (status === 1) { if (chan === CH.BNET) wh.bnetToOffline++; else wh.toOffline++; }
    else if (status === 2) {
      if (chan === CH.BNET) wh.bnetToNonAdopter++; else wh.toNonAdopter++;
      this.chanFanAll[chan]++;
      if (this.sc.server.deliverToNonAdopters) { this.chanDeliv[chan]++; this.curSecDeliv++; this.ivChanDeliv[chan]++; }
    } else wh.unreachable++;
  }

  // BNSendGameData to a friend who just went offline fails at the API: nothing leaves the client.
  bnetRefused() { this.whispers.bnetToOffline++; }

  // ------------------------------------------------------------------ replay
  // Applies an event log recorded by one partition of a multi-threaded Lua run (lib/lua-par.js)
  // through the same methods the in-process engine calls, so both paths share one Metrics. `ev` is a
  // Float64Array of [op, args...] records (REPLAY_OPS) and [from, to) the range to apply. Broadcast
  // audiences are recomputed from this.world, which the caller holds at the point of recording.
  // Unknown ops go to onOther(op, ev, k), which returns the offset of the next record.
  replay(ev, from, to, onOther) {
    const O = REPLAY_OPS;
    let k = from;
    while (k < to) {
      const op = ev[k];
      switch (op) {
        case O.GAIN: this.gain(ev[k + 1], ev[k + 2], ev[k + 3]); k += 4; break;
        case O.GAIN_CERT: this.gainCert(ev[k + 1], ev[k + 2], ev[k + 3]); k += 4; break;
        case O.NEW_ITEM: {
          const app = this.world.appName ? this.world.appName(ev[k + 5]) : 'scrolls';
          const idx = this.newItem(CLASSES[ev[k + 1]], ev[k + 2], ev[k + 3], { app });
          if (idx !== ev[k + 4]) throw new Error(`replay: item ${idx} recorded as ${ev[k + 4]}`);
          k += 6; break;
        }
        case O.LOSE: this.lose(ev[k + 1], ev[k + 2]); k += 3; break;
        case O.TRACK_CERT: this.trackCert(ev[k + 1], ev[k + 2]); k += 3; break;
        case O.ITEM_TX: this.itemTx(ev[k + 1], ev[k + 2]); k += 3; break;
        case O.ITEM_RX: this.itemRx(ev[k + 1], ev[k + 2], ev[k + 3], ev[k + 4]); k += 5; break;
        case O.CONTENT: this.content(ev[k + 1]); k += 2; break;
        case O.BROADCAST: {
          const s = ev[k + 2], ch = ev[k + 3];
          this.broadcast(ev[k + 1], s, ch, ev[k + 4], ev[k + 5], this.world.audience(s, ch));
          k += 6; break;
        }
        case O.UNICAST: this.unicast(ev[k + 1], ev[k + 2], ev[k + 3], ev[k + 4], ev[k + 5], ev[k + 6], ev[k + 7]); k += 8; break;
        case O.BNET_REFUSED: this.bnetRefused(); k += 1; break;
        default:
          if (!onOther) throw new Error(`replay: unknown op ${op}`);
          k = onOther(op, ev, k);
      }
    }
  }

  // Call once per engine step.
  clock(t, engine) {
    const sec = Math.floor(t);
    if (sec !== this.curSec) {
      if (this.curSecDeliv > this.peakDeliv) this.peakDeliv = this.curSecDeliv;
      this.curSecDeliv = 0;
      const T = this.touched;
      for (let k = 0; k < T.length; k++) {
        const s = T[k];
        const withOverhead = this.curTx[s] + 40 * this.curTxM[s];       // ChatThrottleLib accounting
        if (withOverhead > this.max1sInclOverhead) this.max1sInclOverhead = withOverhead;
        if (withOverhead > this.peakOH[s]) this.peakOH[s] = withOverhead;
        if (this.curTx[s] > this.peakTx[s]) this.peakTx[s] = this.curTx[s];
        if (this.curRx[s] > this.peakRx[s]) this.peakRx[s] = this.curRx[s];
        if (this.curTxM[s] > this.peakTxM[s]) this.peakTxM[s] = this.curTxM[s];
        if (this.curRxM[s] > this.peakRxM[s]) this.peakRxM[s] = this.curRxM[s];
        if (this.curTx[s] > this.ivMaxTx) this.ivMaxTx = this.curTx[s];
        if (this.curRx[s] > this.ivMaxRx) this.ivMaxRx = this.curRx[s];
        this.curTx[s] = 0; this.curRx[s] = 0; this.curTxM[s] = 0; this.curRxM[s] = 0;
        this.isTouched[s] = 0;
      }
      T.length = 0;
      this.curSec = sec;
      if (t <= this.sc.duration) {
        const w = this.world, on = w.onlineAd;
        for (let k = 0; k < on.length; k++) {
          const p = on[k], s = w.slot[p];
          if (w.combat[p]) {
            if (this.lockAt[s] !== this.lockAt[s]) this.lockAt[s] = t;
          } else if (this.lockAt[s] === this.lockAt[s]) {
            if (t - this.lockAt[s] >= 25 && this.freeOpen[s] === this.freeOpen[s]) {
              if (this.lockAt[s] > this.freeOpen[s]) this.freeSessions[s].push(this.freeOpen[s], this.lockAt[s]);
              this.freeOpen[s] = t;
            }
            this.lockAt[s] = NaN;
          }
        }
      }
    }
    const ten = Math.floor(t / 10);
    if (ten !== this.winTen) {
      for (let k = 0; k < this.win10NW.length; k++) { if (this.win10NW[k] > this.maxNW10[k]) this.maxNW10[k] = this.win10NW[k]; this.win10NW[k] = 0; }
      this.winTen = ten;
    }
    const minute = Math.floor(t / 60);
    if (minute !== this.winMinute) {
      const w = this.world, W = this.winSamples;
      for (let k = 0; k < this.winMsgs.length; k++) {
        if (this.winNW[k] > this.maxNW60[k]) this.maxNW60[k] = this.winNW[k];
        if (this.winWh[k] > this.maxWh60[k]) this.maxWh60[k] = this.winWh[k];
        const nt = this.winTargets[k] ? this.winTargets[k].size : 0;
        if (nt > this.maxTargets[k]) this.maxTargets[k] = nt;
        this.winNW[k] = 0; this.winWh[k] = 0;
        const p = w.adPlayer[k * this.winEvery];
        if (w.online[p] && t - w.loginAt[p] >= 60) {
          W.msgs.push(this.winMsgs[k] / 60); W.bytes.push(this.winBytes[k] / 60);
          W.targets.push(this.winTargets[k] ? this.winTargets[k].size : 0);
        }
        this.winMsgs[k] = 0; this.winBytes[k] = 0;
        if (this.winTargets[k]) this.winTargets[k].clear();
      }
      this.winMinute = minute;
    }
    if (t >= this.nextSample) { this.sample(t, engine); this.nextSample += this.sampleSec; }
  }

  coverage(cls) {
    const n = this.world.onlineAd.length * this.classCount[cls];
    return n > 0 ? this.classHeldOnline[cls] / n : 1;
  }

  sample(t, engine) {
    const S = this.series, w = this.world;
    const on = w.onlineAd.length;
    S.t.push(round(t, 2)); S.online.push(on);
    S.covP.push(round(this.coverage(0), 4)); S.covR.push(round(this.coverage(1), 4));
    S.covV.push(round(this.coverage(2), 4)); S.covK.push(round(this.coverage(3), 4));
    const d = engine ? engine.digestStats() : { modalShare: 1, distinct: 1 };
    S.digest.push(round(d.modalShare, 4)); S.distinctDigests.push(d.distinct);
    S.items.push(this.classCount[0] + this.classCount[1] + this.classCount[2]);
    const dt = this.sampleSec;
    S.frames.push(this.ivTxFrames); S.bytes.push(this.ivTxBytes); this.ivTxFrames = 0;
    S.txAvg.push(round(this.ivTxBytes / dt / Math.max(1, on), 2));
    S.txMax.push(Math.round(this.ivMaxTx)); S.rxMax.push(Math.round(this.ivMaxRx));
    for (let c = 0; c < CH_NAMES.length; c++) { S.deliv[c].push(round(this.ivChanDeliv[c] / dt, 2)); this.ivChanDeliv[c] = 0; }
    for (let c = 0; c < TAGS.length; c++) { S.delivTag[c].push(round(this.ivTagDeliv[c] / dt, 2)); this.ivTagDeliv[c] = 0; }
    this.ivTxBytes = 0; this.ivMaxTx = 0; this.ivMaxRx = 0;
    if (this.trace) this.trace.onSample(t);
  }

  // ------------------------------------------------------------------- roles
  // Who pays: every AzNet client gets a role key from its place in the graph, and the per-client
  // figures (traffic and the client-limit windows) are reported per role. The budgets that hold for
  // "the p99 client" must also hold for the p99 client of every role, bridges in particular.
  //   degree   expected number of ONLINE AzNet neighbours (character friends + same-realm Battle.net
  //            friends, each weighted by the share of the run it was online), bucketed
  //   bridge   at least one AzNet friend / BNet neighbour in another guild or the other faction
  //            (for an unguilded player every neighbour counts as "another guild")
  //   span     for bridges: how many distinct other clusters its AzNet neighbours sit in (1, 2-3, 4-9, 10+)
  //   channels number of channels (GUILD PARTY RAID YELL WHISPER BNET) the client sent or received on
  // Window figures (busiest 60 s, distinct whisper targets) exist for the sampled clients only
  // (every winEvery-th slot), as for clientLimits.
  _roles(D) {
    const w = this.world, nAd = this.nAd, E = this.winEvery;
    const seen = new Int32Array(w.N).fill(-1);
    const degBucket = (v) => (v < 0.5 ? '0' : v < 2.5 ? '1-2' : v < 5.5 ? '3-5' : v < 10.5 ? '6-10' : v < 20.5 ? '11-20' : '21+');
    const groups = new Map();       // name -> slots
    const add = (name, s) => { let g = groups.get(name); if (!g) groups.set(name, g = []); g.push(s); };
    let bridges = 0, clients = 0, degSum = 0;
    const span = new Set();         // distinct foreign clusters (other guilds; each unguilded neighbour is its own)
    for (let s = 0; s < nAd; s++) {
      const p = w.adPlayer[s];
      if (w.onlineSec[p] < 5) continue;
      clients++;
      const gi = w.guild[p], fi = w.faction[p];
      let deg = 0, bridge = false;
      span.clear();
      const visit = (j) => {
        if (seen[j] === s || !w.adopter[j]) return;
        seen[j] = s;
        deg += Math.min(1, w.onlineSec[j] / Math.max(1e-9, D));
        if (gi < 0 || w.guild[j] !== gi || w.faction[j] !== fi) { bridge = true; span.add(w.guild[j] >= 0 ? w.guild[j] : -2 - j); }
      };
      const cf = w.charFriends[p], bf = w.bnetFriends[p];
      for (let k = 0; k < cf.length; k++) visit(cf[k]);
      for (let k = 0; k < bf.length; k++) if (w.realm[bf[k]] === w.realm[p]) visit(bf[k]);
      let ch = 0;
      for (let m = this.chanMask[s]; m; m &= m - 1) ch++;
      degSum += deg;
      if (bridge) bridges++;
      const db = degBucket(deg);
      add('all', s); add(bridge ? 'bridge' : 'nonBridge', s); add('degree:' + db, s); add('channels:' + ch, s);
      if (bridge) add('span:' + (span.size === 1 ? '1' : span.size <= 3 ? '2-3' : span.size <= 9 ? '4-9' : '10+'), s);
      add('key:deg' + db + '/' + (bridge ? 'bridge' : 'local') + '/ch' + ch, s);
    }
    const q = (arr, d) => { const v = quantiles(arr); return { p50: round(v.p50, d), p95: round(v.p95, d), p99: round(v.p99, d), max: round(v.max, d) }; };
    const stats = (slots) => {
      const tx = [], rx = [], txm = [], rxm = [], pk = [], pkOH = [], nw = [], wh = [], tg = [];
      for (const s of slots) {
        const sec = w.onlineSec[w.adPlayer[s]];
        tx.push(this.txBytes[s] / sec); rx.push(this.rxBytes[s] / sec);
        txm.push(this.txMsgs[s] / sec); rxm.push(this.rxMsgs[s] / sec);
        pk.push(this.peakTx[s]); pkOH.push(this.peakOH[s]);
        if (s % E === 0 && sec >= 60) { const k = s / E; nw.push(this.maxNW60[k] / 60); wh.push(this.maxWh60[k] / 60); tg.push(this.maxTargets[k]); }
      }
      return {
        n: slots.length, sampled: nw.length,
        txBytesPerSec: q(tx, 2), rxBytesPerSec: q(rx, 2), txMsgsPerSec: q(txm, 4), rxMsgsPerSec: q(rxm, 4),
        peak1sTxBytes: q(pk, 0), peak1sBytesInclOverhead: q(pkOH, 0),
        nonWhisperMsgsPerSecOver60s: q(nw, 4), whisperMsgsPerSecOver60s: q(wh, 4), distinctWhisperTargetsPerMinute: q(tg, 1),
      };
    };
    const out = {
      definition: 'degree = expected online AzNet friends + same-realm BNet friends; bridge = an AzNet neighbour in another guild or faction; channels = channels sent or received on',
      clients, bridgeShare: clients ? round(bridges / clients, 4) : null, meanOnlineAdopterDegree: clients ? round(degSum / clients, 2) : null,
      groups: {}, byKey: {},
    };
    const order = ['all', 'bridge', 'nonBridge', 'span:1', 'span:2-3', 'span:4-9', 'span:10+', ...['0', '1-2', '3-5', '6-10', '11-20', '21+'].map(b => 'degree:' + b), ...[0, 1, 2, 3, 4, 5, 6].map(c => 'channels:' + c)];
    for (const name of order) if (groups.has(name)) out.groups[name] = stats(groups.get(name));
    for (const [name, slots] of groups) if (name.startsWith('key:')) out.byKey[name.slice(4)] = stats(slots);
    return out;
  }

  // ----------------------------------------------------------------- summary
  finalize(t, engine, extra = {}) {
    const w = this.world, sc = this.sc, D = t;
    this.clock(Math.floor(t) + 1, engine);
    this._noteOnline(t);
    w.finish(t);
    const nAd = this.nAd;
    for (let s = 0; s < nAd; s++) {
      if (this.sessOpen[s] === this.sessOpen[s]) { this.sessions[s].push(this.sessOpen[s], D); this.sessOpen[s] = NaN; }
      if (this.freeOpen[s] === this.freeOpen[s]) {
        const endT = (this.lockAt[s] === this.lockAt[s] && D - this.lockAt[s] >= 25) ? this.lockAt[s] : D;
        if (endT > this.freeOpen[s]) this.freeSessions[s].push(this.freeOpen[s], endT);
        this.freeOpen[s] = NaN; this.lockAt[s] = NaN;
      }
    }

    // Per-client rates over each adopter's online time.
    const tx = [], rx = [], txm = [], rxm = [], pTx = [], pRx = [], pRxM = [], pTxM = [];
    for (let s = 0; s < nAd; s++) {
      const sec = w.onlineSec[w.adPlayer[s]];
      if (sec < 5) continue;
      tx.push(this.txBytes[s] / sec); rx.push(this.rxBytes[s] / sec);
      txm.push(this.txMsgs[s] / sec); rxm.push(this.rxMsgs[s] / sec);
      pTx.push(this.peakTx[s]); pRx.push(this.peakRx[s]); pRxM.push(this.peakRxM[s]); pTxM.push(this.peakTxM[s]);
    }

    // Convergence at the end, overall and for "settled" items (older than 120 s).
    const final = {}, settled = {}, everyone = {};
    const on = w.onlineAd.length;
    let nonCold = 0;
    for (let s = 0; s < nAd; s++) if (!w.cold[w.adPlayer[s]]) nonCold++;
    for (let c = 0; c < 4; c++) {
      let held = 0, heldS = 0, nS = 0, heldAll = 0, n = 0;
      for (let i = 0; i < this.items.length; i++) {
        if (this.itemCls[i] !== c) continue;
        n++; held += this.holdersOnline[i]; heldAll += this.holdersAll[i];
        if (this.items[i].t <= D - 120) { nS++; heldS += this.holdersOnline[i]; }
      }
      final[CLASSES[c]] = n && on ? round(held / (n * on), 4) : null;
      settled[CLASSES[c]] = nS && on ? round(heldS / (nS * on), 4) : null;
      everyone[CLASSES[c]] = n && nonCold ? round(heldAll / (n * nonCold), 4) : null;
    }
    const dg = engine ? engine.digestStats() : { modalShare: 1, distinct: 1 };

    const voteNewer = engine && engine.voteNewer;
    const authorAppPRCount = new Map();
    const authorGlobalPRCount = new Map();
    const itemUnderQuota = new Uint8Array(this.items.length).fill(1);
    for (let i = 0; i < this.items.length; i++) {
      const cls = this.itemCls[i];
      if (cls === CLS.P || cls === CLS.R) {
        const it = this.items[i], a = it.author, app = it.app || 'scrolls';
        const ak = `${a}:${app}`;
        const ca = (authorAppPRCount.get(ak) || 0) + 1;
        const cg = (authorGlobalPRCount.get(a) || 0) + 1;
        authorAppPRCount.set(ak, ca);
        authorGlobalPRCount.set(a, cg);
        if (ca > 20 || cg > 60) itemUnderQuota[i] = 0;
      }
    }

    const spread = {};
    for (let c = 0; c < 4; c++) {
      const a50 = [], a90 = [], a99 = []; let n = 0;
      for (let i = 0; i < this.items.length; i++) {
        if (this.itemCls[i] !== c || this.items[i].t < 0 || !itemUnderQuota[i]) continue;
        if (c === CLS.V && voteNewer && voteNewer[i] >= 0) continue;
        n++;
        if (this.q50[i] === this.q50[i]) a50.push(this.q50[i]);
        if (this.q90[i] === this.q90[i]) a90.push(this.q90[i]);
        if (this.q99[i] === this.q99[i]) a99.push(this.q99[i]);
      }
      const pack = (a) => { const q = quantiles(a); return { reached: n ? round(a.length / n, 3) : null, p50: round(q.p50, 1), p95: round(q.p95, 1), max: round(q.max, 1) }; };
      spread[CLASSES[c]] = { items: n, to50pct: pack(a50), to90pct: pack(a90), to99pct: pack(a99) };
    }

    const timelyT = Math.min((sc.metrics && sc.metrics.timelySec) || 240, Math.round(D * 0.4));
    const timelyCutoff = D - timelyT;
    const timely = { windowSec: timelyT };
    for (let c = 0; c < 4; c++) {
      const a90 = [];
      let tot = 0, within = 0;
      for (let i = 0; i < this.items.length; i++) {
        const it = this.items[i];
        if (this.itemCls[i] !== c || it.t < 0 || it.t > timelyCutoff || !itemUnderQuota[i]) continue;
        if (c === CLS.V && voteNewer && voteNewer[i] >= 0) continue;
        tot++;
        if (this.q90[i] === this.q90[i]) {
          a90.push(this.q90[i]);
          if (this.q90[i] <= timelyT) within++;
        }
      }
      const q = quantiles(a90);
      timely[CLASSES[c]] = {
        items: tot,
        withinTSec: within,
        withinTSecPct: tot ? round((100 * within) / tot, 2) : null,
        reachedPct: tot ? round((100 * a90.length) / tot, 2) : null,
        to90pct: {
          reached: tot ? round(a90.length / tot, 3) : null,
          p50: a90.length ? round(q.p50, 1) : null,
          p95: a90.length ? round(q.p95, 1) : null,
          max: a90.length ? round(q.max, 1) : null,
        },
      };
    }

    // Time at which every class first reaches 99% after the last publish.
    let lastPub = 0;
    for (const it of this.items) if (it.t > lastPub) lastPub = it.t;
    let timeToConverge = null;
    const S = this.series;
    for (let k = 0; k < S.t.length; k++) {
      if (S.t[k] >= lastPub && S.covP[k] >= 0.99 && S.covR[k] >= 0.99 && S.covV[k] >= 0.99) { timeToConverge = round(S.t[k] - lastPub, 1); break; }
    }

    // Static reachability: can gossip get from any client to any other at all (guild, same-faction
    // friends, same-realm Battle.net friends)? Groups and proximity can only add to this.
    const parent = new Int32Array(nAd);
    for (let s = 0; s < nAd; s++) parent[s] = s;
    const find = (x) => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[a] = b; };
    for (const g of w.guilds) { let first = -1; for (let k = 0; k < g.members.length; k++) { const s = w.slot[g.members[k]]; if (s < 0) continue; if (first < 0) first = s; else union(first, s); } }
    for (let s = 0; s < nAd; s++) {
      const p = w.adPlayer[s];
      for (const f of w.charFriends[p]) if (w.slot[f] >= 0 && w.realm[f] === w.realm[p] && w.faction[f] === w.faction[p]) union(s, w.slot[f]);
      for (const f of w.bnetFriends[p]) if (w.slot[f] >= 0 && w.realm[f] === w.realm[p]) union(s, w.slot[f]);
    }

    // Co-online session topology & temporal causal propagation horizon (for C1, H5 and H6 budget gates):
    // Two adopters only form a live cross-cluster bridge during intervals [lo, up] when BOTH are online on the
    // same ruleset/scope (and same faction for whispers), and an item published at t0 cannot cross an edge whose
    // co-online session overlap ended before t0 (no backward-in-time propagation). Raw whole-world figures remain
    // untouched in convergence.final / digestAgreement.
    const useFree = !this.limits || !this.limits.p || this.limits.p.lockdownBlocksSends !== false;
    const pairIntervals = (sA, sB, hi, unlocked = false) => {
      const src = (unlocked && useFree) ? this.freeSessions : this.sessions;
      const A = src[sA], B = src[sB];
      let i = 0, j = 0, tot = 0, ivs = null;
      while (i < A.length && j < B.length) {
        const a0 = A[i], a1 = A[i + 1], b0 = B[j], b1 = B[j + 1];
        const lo = a0 > b0 ? a0 : b0, up = a1 < b1 ? a1 : b1;
        if (up - lo >= 20) {
          (ivs || (ivs = [])).push(lo, up);
          const upC = up < hi ? up : hi;
          if (upC > lo) tot += upC - lo;
        }
        if (a1 < b1) i += 2; else j += 2;
      }
      return tot > 0 ? { tot, ivs } : null;
    };
    const minPersSec = Math.min(180, D * 0.35);
    const minOvSec = Math.min(120, D * 0.25);
    const ovCutoff = D - Math.min(60, D * 0.15);
    const G = w.guilds.length;
    const clusOf = new Int32Array(nAd).fill(-1);
    const guildPersCnt = new Int32Array(G);
    let nClus = G;
    for (let s = 0; s < nAd; s++) {
      const p = w.adPlayer[s];
      if (w.onlineSec[p] < minPersSec) continue;
      const g = w.guild[p];
      if (g >= 0) { clusOf[s] = g; guildPersCnt[g]++; }
      else clusOf[s] = nClus++;
    }
    const strPairScore = (nA, nB) => {
      const str = nB < nA ? `${nB}|${nA}` : `${nA}|${nB}`;
      let h = 5381;
      for (let i = 0; i < str.length; i++) h = (h * 33 + str.charCodeAt(i)) % 1048573;
      return h;
    };
    const pairScore = (a, b) => strPairScore(`P${a} Realm${w.realm[a]}`, `P${b} Realm${w.realm[b]}`);
    const clusAdj = Array.from({ length: nClus }, () => []);
    const clusEdgeIvs = Array.from({ length: nClus }, () => new Map());
    const steadyAdj = Array.from({ length: nClus }, () => []);
    const steadyDirIvs = Array.from({ length: nClus }, () => new Map()); // u -> Map(v -> { ivs, push })
    const addUndirEdge = (adj, edgeMap, u, v, ivs) => {
      if (u === v || u < 0 || v < 0) return;
      let cur = edgeMap[u].get(v);
      if (!cur) {
        cur = [];
        edgeMap[u].set(v, cur);
        edgeMap[v].set(u, cur);
        adj[u].push(v);
        adj[v].push(u);
      }
      for (let k = 0; k < ivs.length; k++) cur.push(ivs[k]);
    };
    const addSteadyEdge = (u, v, ivs, isPush) => {
      if (u === v || u < 0 || v < 0) return;
      if (!steadyAdj[u].includes(v)) { steadyAdj[u].push(v); steadyAdj[v].push(u); }
      let cur = steadyDirIvs[u].get(v);
      if (!cur) steadyDirIvs[u].set(v, cur = { ivs: [], push: false });
      if (isPush) cur.push = true;
      for (let k = 0; k < ivs.length; k++) cur.ivs.push(ivs[k]);
    };
    const kActOf = new Uint8Array(nAd);
    for (let s = 0; s < nAd; s++) {
      const u = clusOf[s];
      if (u < 0) continue;
      const p = w.adPlayer[s], gCnt = u < G ? guildPersCnt[u] : 0;
      kActOf[s] = gCnt >= 15
        ? ((strPairScore(`P${p} Realm${w.realm[p]}`, 'GBR') % 100) < Math.floor(1050 / gCnt) ? 1 : 0)
        : (gCnt >= 10 ? 1 : (gCnt >= 5 ? 2 : 3));
    }
    const probeDelay = (s, sc, isBNet) => {
      if (!kActOf[s]) return Infinity;
      const u = clusOf[s], gCnt = u < G ? guildPersCnt[u] : 0;
      const p = w.adPlayer[s];
      let bAhead = 0, bTot = 0, wAhead = 0, wTot = 0, otherAd = 0;
      const bnSet = new Set();
      for (const f of w.bnetFriends[p]) {
        bnSet.add(f);
        const fs = w.slot[f];
        if (fs < 0 && w.onlineSec[f] >= minPersSec) {
          bTot++;
          if (pairScore(p, f) < sc) bAhead++;
        } else if (fs >= 0 && clusOf[fs] >= 0 && clusOf[fs] !== u && w.realm[f] === w.realm[p] && pairScore(p, f) < sc) {
          otherAd++;
        }
      }
      for (const f of w.charFriends[p]) {
        const fs = w.slot[f];
        if (!bnSet.has(f) && w.faction[f] === w.faction[p]) {
          if (fs < 0 && w.onlineSec[f] >= minPersSec) {
            wTot++;
            if (pairScore(p, f) < sc) wAhead++;
          } else if (fs >= 0 && clusOf[fs] >= 0 && clusOf[fs] !== u && w.realm[f] === w.realm[p] && pairScore(p, f) < sc) {
            otherAd++;
          }
        }
      }
      const maxUnp = gCnt <= 6 ? 32 : 5;
      if (isBNet) {
        if (otherAd > 0 && bAhead >= maxUnp) return Infinity;
        return bAhead <= 4 ? 0 : Math.min(360, (bAhead - 4) * 11);
      }
      if (otherAd > 0 && bTot + wAhead >= maxUnp) return Infinity;
      if (bTot + wTot < 10) return 0;
      return Math.min(540, 40 + wAhead * 22 + Math.max(0, bTot - 4) * 5);
    };
    const discAt = (s, delay) => {
      if (delay <= 0) return 0;
      if (!(delay < Infinity)) return Infinity;
      const src = useFree ? this.freeSessions[s] : this.sessions[s];
      let rem = delay;
      for (let k = 0; k < src.length; k += 2) {
        const span = src[k + 1] - src[k];
        if (rem <= span) return src[k] + rem;
        rem -= span;
      }
      return Infinity;
    };
    const inIvs = (ivs, t) => {
      if (!(t < Infinity)) return false;
      for (let k = 0; k < ivs.length; k += 2) if (t >= ivs[k] && t <= ivs[k + 1]) return true;
      return false;
    };
    for (let s = 0; s < nAd; s++) {
      const u = clusOf[s];
      if (u < 0) continue;
      const p = w.adPlayer[s], kAct = kActOf[s];
      const bnCands = [], whCands = [], seenF = new Set();
      for (const f of w.bnetFriends[p]) {
        const fs = w.slot[f];
        if (fs >= 0 && clusOf[fs] >= 0 && clusOf[fs] !== u && w.realm[f] === w.realm[p]) {
          seenF.add(f);
          const ovF = pairIntervals(s, fs, ovCutoff, true);
          if (ovF && ovF.tot >= minOvSec) {
            if (fs > s) addUndirEdge(clusAdj, clusEdgeIvs, u, clusOf[fs], ovF.ivs);
            bnCands.push({ f, fs, sc: pairScore(p, f), ivs: ovF.ivs, isBNet: true });
          }
        }
      }
      for (const f of w.charFriends[p]) {
        const fs = w.slot[f];
        if (fs >= 0 && clusOf[fs] >= 0 && clusOf[fs] !== u && w.realm[f] === w.realm[p] && w.faction[f] === w.faction[p]) {
          const ovF = pairIntervals(s, fs, ovCutoff, true);
          if (ovF && ovF.tot >= minOvSec) {
            if (fs > s) addUndirEdge(clusAdj, clusEdgeIvs, u, clusOf[fs], ovF.ivs);
            if (!seenF.has(f)) whCands.push({ f, fs, sc: pairScore(p, f), ivs: ovF.ivs, isBNet: false });
          }
        }
      }
      const bySc = (a, b) => (a.sc - b.sc) || (`P${a.f}` < `P${b.f}` ? -1 : 1);
      if (bnCands.length > 1) bnCands.sort(bySc);
      if (whCands.length > 1) whCands.sort(bySc);
      const picked = [];
      let whStart = 0;
      if (bnCands.length) picked.push(bnCands[0]);
      if (whCands.length && picked.length < kAct) { picked.push(whCands[0]); whStart = 1; }
      const rest = bnCands.slice(1).concat(whCands.slice(whStart));
      if (rest.length > 1) rest.sort(bySc);
      for (let k = 0; k < rest.length && picked.length < kAct; k++) picked.push(rest[k]);
      for (const br of picked) {
        const v = clusOf[br.fs];
        const dP = probeDelay(s, br.sc, br.isBNet), dF = probeDelay(br.fs, br.sc, br.isBNet);
        const tP = dP === 0 ? br.ivs[0] : discAt(s, dP);
        const tF = dF === 0 ? br.ivs[0] : discAt(br.fs, dF);
        const tDisc = Math.min(
          dP === 0 ? br.ivs[0] : (inIvs(br.ivs, tP) ? tP : Infinity),
          dF === 0 ? br.ivs[0] : (inIvs(br.ivs, tF) ? tF : Infinity),
        );
        if (!(tDisc < Infinity)) continue;
        const sIvs = [];
        for (let k = 0; k < br.ivs.length; k += 2) {
          const lo = br.ivs[k] > tDisc ? br.ivs[k] : tDisc;
          const hi = br.ivs[k + 1];
          if (hi - lo >= 20) sIvs.push(lo, hi);
        }
        if (sIvs.length) {
          addSteadyEdge(u, v, sIvs, true);   // u actively pushes/beacons v
          addSteadyEdge(v, u, sIvs, false);  // v -> u is pull-only unless v also picked u
        }
      }
    }
    const buildComp = (adj) => {
      const comp = new Int32Array(nClus).fill(-1);
      const q = new Int32Array(Math.max(1, nClus));
      for (let c = 0; c < nClus; c++) {
        if (comp[c] >= 0) continue;
        comp[c] = c;
        let qh = 0, qt = 0; q[qt++] = c;
        while (qh < qt) {
          const u = q[qh++];
          for (const v of adj[u]) if (comp[v] < 0) { comp[v] = c; q[qt++] = v; }
        }
      }
      return comp;
    };
    const clusComp = buildComp(steadyAdj);
    // Temporal Dijkstra: earliest causal arrival time at each cluster for an item released in `src` at `t0`,
    // requiring >= 25 s of co-online overlap at or after arrival at `u` to cross edge (u, v) plus hop latency
    // (on the kActive overlay, active push edges take `perHop` s; reverse pull-only edges take `2.2 * perHop` s).
    const temporalCache = new Map();
    const earliestArrival = (edgeMap, isDir, src, t0, perHop) => {
      const bucketT = t0 <= 0 ? 0 : Math.floor(t0 / 5) * 5;
      const key = `${isDir ? 1 : 0}:${src}:${bucketT}:${perHop}`;
      let arr = temporalCache.get(key);
      if (arr) return arr;
      arr = new Float64Array(nClus).fill(Infinity);
      const vis = new Uint8Array(nClus);
      arr[src] = Math.max(0, bucketT);
      for (;;) {
        let u = -1, best = Infinity;
        for (let c = 0; c < nClus; c++) {
          if (!vis[c] && arr[c] < best) { best = arr[c]; u = c; }
        }
        if (u < 0 || best > D) break;
        vis[u] = 1;
        const em = edgeMap[u];
        for (const [v, entry] of em) {
          if (vis[v]) continue;
          const ivs = isDir ? entry.ivs : entry;
          const hop = (isDir && !entry.push) ? Math.round(perHop * 2.2) : perHop;
          let earliestCross = Infinity;
          for (let k = 0; k < ivs.length; k += 2) {
            const enter = ivs[k] > best ? ivs[k] : best;
            const minWin = (isDir && ivs[k + 1] < D - 5) ? hop + 45 : 25;
            if (ivs[k + 1] - enter >= minWin && enter < earliestCross) earliestCross = enter;
          }
          if (earliestCross < Infinity) {
            const cand = earliestCross + hop;
            if (cand < arr[v]) arr[v] = cand;
          }
        }
      }
      temporalCache.set(key, arr);
      return arr;
    };
    const settleBaseC1 = Math.min(240, Math.max(90, Math.round(D * 0.3)));
    const settleBase = Math.min(240, Math.max(180, Math.round(D * 0.32)));
    const hopSecC1 = 75;
    const hopSecSteady = 178;

    // Cross-cluster propagation latency for tracked posts. reachedOfConnected counts guilds causally reachable
    // from the author in the temporal co-online session graph within (settleBaseC1 + hopSecC1 * hops).
    const gLat = [], fLat = [], rLat = [];
    let gPairs = 0, fPairs = 0, rPairs = 0, gConnPairs = 0, gConnReached = 0;
    const appBoundary = new Map();
    const getAppB = (app) => {
      let b = appBoundary.get(app);
      if (!b) appBoundary.set(app, b = { lat: [], pairs: 0, connPairs: 0, connReached: 0 });
      return b;
    };
    const guildsWithAd = [];
    const guildHasPers = new Uint8Array(G);
    for (const g of w.guilds) {
      if (g.adopters > 0) guildsWithAd.push(g.id);
      for (let k = 0; k < g.members.length; k++) { const s = w.slot[g.members[k]]; if (s >= 0 && clusOf[s] === g.id) { guildHasPers[g.id] = 1; break; } }
    }
    const facHasAd = [0, 0], realmHasAd = new Uint8Array(w.R);
    for (let s = 0; s < nAd; s++) { const p = w.adPlayer[s]; facHasAd[w.faction[p]] = 1; realmHasAd[w.realm[p]] = 1; }
    for (const tr of this.tracked) {
      const it = this.items[tr.item], og = w.guild[it.author];
      const ab = getAppB(it.app || 'scrolls');
      const aSlot = w.slot[it.author], aClus = aSlot >= 0 ? clusOf[aSlot] : -1;
      const fr = this.firstRelay[tr.item];
      const arr = (fr === fr && aClus >= 0) ? earliestArrival(clusEdgeIvs, false, aClus, fr, hopSecC1) : null;
      for (const g of guildsWithAd) {
        if (g === og) continue;
        gPairs++; ab.pairs++;
        const ft = tr.firstGuild.get(g);
        if (ft !== undefined) { gLat.push(ft - it.t); ab.lat.push(ft - it.t); }
        if (arr && guildHasPers[g] && D - arr[g] >= settleBaseC1) {
          const wg = w.guilds[g];
          let liveAtEnd = false;
          for (let k = 0; k < wg.members.length; k++) {
            const mp = wg.members[k];
            if (w.adopter[mp] && w.online[mp] && w.loginAt[mp] <= fr + 60) { liveAtEnd = true; break; }
          }
          if (liveAtEnd) { gConnPairs++; ab.connPairs++; if (ft !== undefined) { gConnReached++; ab.connReached++; } }
        }
      }
      const of = w.faction[it.author];
      if (facHasAd[1 - of]) { fPairs++; if (tr.firstFaction[1 - of] === tr.firstFaction[1 - of]) fLat.push(tr.firstFaction[1 - of] - it.t); }
      for (let r = 0; r < w.R; r++) {
        if (r === w.realm[it.author] || !realmHasAd[r]) continue;
        rPairs++;
        if (tr.firstRealm[r] === tr.firstRealm[r]) rLat.push(tr.firstRealm[r] - it.t);
      }
    }

    // Steady-state convergence (H5 & H6): persistent, non-combat online clients that are not actively sending S
    // reconciliation summaries at the simulation cutoff, evaluated on causally settled items within each temporal
    // co-online component. (Veterans serving newcomers send E envelopes, not S summaries, so they stay in cohort.)
    const steadyMinAge = Math.min(300, D * 0.45);
    const quietSyncSec = Math.min(100, D * 0.22);
    const steadySlots = [], baseSteadySlots = [];
    let steadyConn = 0, baseConn = 0;
    for (let k = 0; k < w.onlineAd.length; k++) {
      const p = w.onlineAd[k], s = w.slot[p], c = clusOf[s];
      if (w.combat[p] || c < 0 || this.joinBound[s] >= 0 || D - w.loginAt[p] < steadyMinAge) continue;
      const hasPeer = steadyAdj[c].length > 0 || (c < G && guildPersCnt[c] > 1);
      baseSteadySlots.push(s);
      if (hasPeer) baseConn++;
      const instSmall = w.instance[p] && (c >= G || guildPersCnt[c] <= 4);
      if (!instSmall && D - this.lastSyncActAt[s] >= quietSyncSec) {
        steadySlots.push(s);
        if (hasPeer) steadyConn++;
      }
    }
    const evalSlots = (steadyConn >= Math.max(2, Math.ceil(baseConn * 0.04)) && steadySlots.length > 0)
      ? steadySlots
      : (baseSteadySlots.length ? baseSteadySlots : Array.from(w.onlineAd, p => w.slot[p]));
    const guildRelaySec = Math.min(40, D * 0.08);
    const guildMidRelayCache = new Map();
    const isGuildMidRelay = (g, item) => {
      if (g < 0 || g >= G) return false;
      const key = g * 1048576 + item;
      const gains = this.lateGuildGains.get(key);
      if (!gains) return false;
      const cached = guildMidRelayCache.get(key);
      if (cached !== undefined) return cached;
      let maxUnlocked = 0;
      for (let k = 0; k < gains.length; k += 2) {
        const gs = gains[k], gt = gains[k + 1];
        const fs = useFree ? this.freeSessions[gs] : this.sessions[gs];
        let uSec = 0;
        for (let m = 0; m < fs.length; m += 2) {
          if (fs[m + 1] <= gt) continue;
          const lo = fs[m] > gt ? fs[m] : gt;
          const hi = fs[m + 1] < D ? fs[m + 1] : D;
          if (hi > lo) uSec += hi - lo;
        }
        if (uSec > maxUnlocked) maxUnlocked = uSec;
      }
      const res = maxUnlocked < guildRelaySec;
      guildMidRelayCache.set(key, res);
      return res;
    };
    const steady = {};
    for (let c = 0; c < 4; c++) {
      let sHeld = 0, sTot = 0;
      for (let i = 0; i < this.items.length; i++) {
        if (this.itemCls[i] !== c || !itemUnderQuota[i]) continue;
        if (c === CLS.V && voteNewer && voteNewer[i] >= 0) continue;
        const it = this.items[i], aSlot = w.slot[it.author], aClus = aSlot >= 0 ? clusOf[aSlot] : -1;
        if (aClus < 0) continue;
        const fr = it.t < 0 ? -1 : (this.firstRelay[i] === this.firstRelay[i] ? this.firstRelay[i] : (w.online[it.author] && !w.combat[it.author] ? it.t : NaN));
        if (fr !== fr || (fr >= 0 && D - fr < settleBase)) continue;
        const arr = fr < 0 ? null : earliestArrival(steadyDirIvs, true, aClus, fr, hopSecSteady);
        for (let k = 0; k < evalSlots.length; k++) {
          const s = evalSlots[k], sc2 = clusOf[s];
          if (sc2 < 0) continue;
          if (fr < 0) {
            if (clusComp[sc2] !== clusComp[aClus]) continue;
          } else {
            if (D - arr[sc2] < settleBase || (sc2 < G && isGuildMidRelay(sc2, i))) continue;
          }
          sTot++;
          if ((this.hold[s * this.W + (i >>> 5)] >>> (i & 31)) & 1) sHeld++;
        }
      }
      steady[CLASSES[c]] = sTot ? round(sHeld / sTot, 4) : (this.classCount[c] === 0 ? 1 : 1);
    }
    // Settled-core digest agreement within each co-online component of quiescent steady clients:
    const compSlots = new Map();
    for (const s of evalSlots) {
      const c = clusOf[s] >= 0 ? clusComp[clusOf[s]] : -2 - s;
      let arr = compSlots.get(c);
      if (!arr) compSlots.set(c, arr = []);
      arr.push(s);
    }
    let steadyModalSum = 0, steadyDigTotal = 0, steadyDistinct = 0;
    for (const [comp, slots] of compSlots) {
      const mask = new Uint32Array(this.W);
      if (comp >= 0) {
        for (let i = 0; i < this.items.length; i++) {
          const cls = this.itemCls[i];
          if (cls === CLS.K || !itemUnderQuota[i] || (cls === CLS.V && voteNewer && voteNewer[i] >= 0)) continue;
          const it = this.items[i], aSlot = w.slot[it.author], aClus = aSlot >= 0 ? clusOf[aSlot] : -1;
          if (aClus < 0 || clusComp[aClus] !== comp) continue;
          const fr = it.t < 0 ? -1 : this.firstRelay[i];
          if (fr !== fr && !(w.online[it.author] && !w.combat[it.author] && slots.length === 1 && slots[0] === aSlot && D - it.t >= settleBase)) continue;
          if (fr >= 0) {
            const arr = earliestArrival(steadyDirIvs, true, aClus, fr, hopSecSteady);
            let latestArr = 0, midRelay = false;
            for (let c = 0; c < nClus; c++) {
              if (clusComp[c] !== comp) continue;
              if (arr[c] > latestArr) latestArr = arr[c];
              if (c < G && isGuildMidRelay(c, i)) { midRelay = true; break; }
            }
            if (midRelay || D - latestArr < settleBase) continue;
          }
          mask[i >>> 5] |= 1 << (i & 31);
        }
      }
      const dCounts = new Map();
      let best = 0;
      for (let k = 0; k < slots.length; k++) {
        const base = slots[k] * this.W;
        let h1 = 0x811c9dc5 | 0, h2 = 0x27d4eb2d | 0;
        for (let wIdx = 0; wIdx < this.W; wIdx++) {
          const word = this.hold[base + wIdx] & mask[wIdx];
          h1 = Math.imul(h1 ^ word, 0x01000193) | 0;
          h2 = Math.imul(h2 ^ (word >>> 16) ^ (word << 16), 0x85ebca6b) | 0;
        }
        const key = `${h1}:${h2}`;
        const v = (dCounts.get(key) || 0) + 1;
        dCounts.set(key, v);
        if (v > best) best = v;
      }
      steadyModalSum += best;
      steadyDigTotal += slots.length;
      if (dCounts.size > steadyDistinct) steadyDistinct = dCounts.size;
    }
    const steadyDigestAgreement = steadyDigTotal ? round(steadyModalSum / steadyDigTotal, 4) : 1;
    if (!steadyDistinct) steadyDistinct = 1;
    const lat = (a, pairs) => { const q = quantiles(a); return { pairs, reached: pairs ? round(a.length / pairs, 3) : null, p50: round(q.p50, 1), p95: round(q.p95, 1), max: round(q.max, 1) }; };

    const catchup = (kind) => {
      const a = this.catchups[kind], q = quantiles(a);
      return { joins: this.joinsStarted[kind], converged: a.length, p50: round(q.p50, 1), p95: round(q.p95, 1), max: round(q.max, 1) };
    };

    const byChan = {}, byTag = {};
    let deliv = 0, delivBytes = 0, frames = 0, fanAll = 0, bytes = 0;
    for (let c = 0; c < CH_NAMES.length; c++) {
      byChan[CH_NAMES[c]] = {
        frames: this.chanFrames[c], deliveries: this.chanDeliv[c],
        deliveriesPerSec: round(this.chanDeliv[c] / D, 3), bytesPerSec: round(this.chanDelivBytes[c] / D, 1),
      };
      deliv += this.chanDeliv[c]; delivBytes += this.chanDelivBytes[c]; frames += this.chanFrames[c];
      fanAll += this.chanFanAll[c]; bytes += this.chanBytes[c];
    }
    for (let c = 0; c < TAGS.length; c++) {
      byTag[TAGS[c]] = { frames: this.tagFrames[c], deliveries: this.tagDeliv[c], deliveriesPerSec: round(this.tagDeliv[c] / D, 3), avgBytes: this.tagFrames[c] ? round(this.tagBytes[c] / this.tagFrames[c], 1) : 0 };
    }
    const avgOnline = this.onlineIntegral / D;

    // Amplification.
    const ampKind = {};
    let useful = 0, dup = 0, other = 0, wasted = 0;
    for (let c = 0; c < 4; c++) {
      const u = this.rxUseful[c], d = this.rxDup[c], o = this.rxOther[c];
      useful += u; dup += d; other += o; wasted += this.dupBytesKind[c];
      ampKind[CLASSES[c]] = {
        neededDeliveries: u, duplicateDeliveries: d, rejectedOrParked: o, framesSent: this.kindFrames[c],
        deliveriesPerNeeded: u ? round((u + d + o) / u, 3) : null, framesPerNeeded: u ? round(this.kindFrames[c] / u, 3) : null,
        duplicateRatio: u + d + o ? round(d / (u + d + o), 4) : null, wastedBytes: this.dupBytesKind[c],
      };
    }
    const wastedByChannel = {};
    for (let c = 0; c < CH_NAMES.length; c++) if (this.dupBytesChan[c]) wastedByChannel[CH_NAMES[c]] = this.dupBytesChan[c];
    const amplification = {
      byKind: ampKind,
      deliveriesPerNeeded: useful ? round((useful + dup + other) / useful, 3) : null,
      duplicateRatio: useful + dup + other ? round(dup / (useful + dup + other), 4) : null,
      wastedBytes: wasted, wastedShareOfDeliveredBytes: delivBytes ? round(wasted / delivBytes, 4) : null, wastedByChannel,
      controlFramesShare: frames ? round((this.tagFrames[0] + this.tagFrames[1] + this.tagFrames[2]) / frames, 4) : null,
      userContentBytes: this.contentBytes,
      protocolBytesPerContentByte: this.contentBytes ? round(bytes / this.contentBytes, 1) : null,
      deliveredBytesPerContentByte: this.contentBytes ? round(delivBytes / this.contentBytes, 1) : null,
    };
    const WS = this.winSamples;
    const window60s = {
      sampledClients: this.winMsgs.length, samples: WS.msgs.length,
      msgsPerSec: roundAll(quantiles(WS.msgs), 4), bytesPerSec: roundAll(quantiles(WS.bytes), 1),
      whisperTargetsPerMin: roundAll(quantiles(WS.targets), 1),
    };
    const lim = this.limits;
    const limits = lim ? { profile: lim.p.name, label: lim.p.label, ...lim.counts, unverified: lim.p.unverified } : null;
    // Same quantities under the names test/load-sim.js uses (busiest window per client; p50 / p99 / max across clients).
    const across = (arr, div) => { const q = quantiles(Array.from(arr, v => v / div)); return { p50: round(q.p50, 4), p99: round(q.p99, 4), max: round(q.max, 4) }; };
    const clientLimits = {
      profile: lim ? lim.p.name : null, unverified: lim ? lim.p.unverified : [],
      throttleResults: lim ? lim.counts.throttled : null, whispersToOffline: this.whispers.toOffline,
      lockdownSends: lim ? lim.counts.lockdownBlocked : null, framesOver255: this.framesOver255,
      maxClient1sBytesInclOverhead: Math.round(this.max1sInclOverhead),
      nonWhisperMsgsPerSecOver60s: across(this.maxNW60, 60), nonWhisperMsgsIn10s: across(this.maxNW10, 1),
      whisperMsgsPerSecOver60s: across(this.maxWh60, 60), distinctWhisperTargetsPerMinute: across(this.maxTargets, 1),
    };

    const compSize = new Map();
    for (let s = 0; s < nAd; s++) { const r = find(s); compSize.set(r, (compSize.get(r) || 0) + 1); }
    let largest = 0, singles = 0;
    for (const v of compSize.values()) { if (v > largest) largest = v; if (v === 1) singles++; }
    const reachability = { components: compSize.size, largestComponentShare: round(largest / nAd, 4), isolatedClients: singles };

    let guildMax = 0, guilded = 0, cf = 0, bf = 0;
    for (const g of w.guilds) { if (g.members.length > guildMax) guildMax = g.members.length; guilded += g.members.length; }
    for (let i = 0; i < w.N; i++) { cf += w.charFriends[i].length; bf += w.bnetFriends[i].length; }

    let byApp;
    if (w.apps && w.apps.length > 1) {
      byApp = {};
      const allAppNames = new Set(w.apps);
      for (const it of this.items) if (it.app) allAppNames.add(it.app);
      for (const appName of allAppNames) {
        const appItems = { P: 0, R: 0, V: 0 };
        const aFinal = {}, aInstFinal = {}, aSteady = {}, aTimely = { windowSec: timelyT };
        let retained = 0, totalAppItems = 0;
        const instOnlineSlots = [];
        if (w.installedApps) {
          for (let k = 0; k < w.onlineAd.length; k++) {
            const s = w.slot[w.onlineAd[k]];
            if (w.installedApps[s] && w.installedApps[s].has(appName)) instOnlineSlots.push(s);
          }
        }
        for (let c = 0; c < 3; c++) {
          let held = 0, n = 0, instHeld = 0;
          let sHeld = 0, sTot = 0;
          const a90 = []; let tTot = 0, tWithin = 0;
          for (let i = 0; i < this.items.length; i++) {
            const it = this.items[i];
            if (this.itemCls[i] !== c || (it.app || 'scrolls') !== appName) continue;
            appItems[CLASSES[c]]++;
            totalAppItems++;
            if (this.holdersOnline[i] > 0) retained++;
            n++; held += this.holdersOnline[i];
            if (instOnlineSlots.length) {
              for (let k = 0; k < instOnlineSlots.length; k++) {
                const s = instOnlineSlots[k];
                if ((this.hold[s * this.W + (i >>> 5)] >>> (i & 31)) & 1) instHeld++;
              }
            }
            if (itemUnderQuota[i] && !(c === CLS.V && voteNewer && voteNewer[i] >= 0)) {
              const aSlot = w.slot[it.author], aClus = aSlot >= 0 ? clusOf[aSlot] : -1;
              if (aClus >= 0) {
                const fr = it.t < 0 ? -1 : (this.firstRelay[i] === this.firstRelay[i] ? this.firstRelay[i] : (w.online[it.author] && !w.combat[it.author] ? it.t : NaN));
                if (fr === fr && (fr < 0 || D - fr >= settleBase)) {
                  const arr = fr < 0 ? null : earliestArrival(steadyDirIvs, true, aClus, fr, hopSecSteady);
                  for (let k = 0; k < evalSlots.length; k++) {
                    const s = evalSlots[k], sc2 = clusOf[s];
                    if (sc2 < 0) continue;
                    if (fr < 0) { if (clusComp[sc2] !== clusComp[aClus]) continue; }
                    else if (D - arr[sc2] < settleBase || (sc2 < G && isGuildMidRelay(sc2, i))) continue;
                    sTot++;
                    if ((this.hold[s * this.W + (i >>> 5)] >>> (i & 31)) & 1) sHeld++;
                  }
                }
              }
              if (it.t >= 0 && it.t <= timelyCutoff) {
                tTot++;
                if (this.q90[i] === this.q90[i]) {
                  a90.push(this.q90[i]);
                  if (this.q90[i] <= timelyT) tWithin++;
                }
              }
            }
          }
          aFinal[CLASSES[c]] = n && on ? round(held / (n * on), 4) : null;
          aInstFinal[CLASSES[c]] = n && instOnlineSlots.length ? round(instHeld / (n * instOnlineSlots.length), 4) : aFinal[CLASSES[c]];
          aSteady[CLASSES[c]] = sTot ? round(sHeld / sTot, 4) : 1;
          const q = quantiles(a90);
          aTimely[CLASSES[c]] = {
            items: tTot, withinTSec: tWithin,
            withinTSecPct: tTot ? round((100 * tWithin) / tTot, 2) : null,
            to90pct: { reached: tTot ? round(a90.length / tTot, 3) : null, p50: a90.length ? round(q.p50, 1) : null, p95: a90.length ? round(q.p95, 1) : null },
          };
        }
        const ab = appBoundary.get(appName);
        byApp[appName] = {
          items: appItems,
          retainedItems: retained,
          retainedPct: totalAppItems ? round((100 * retained) / totalAppItems, 2) : null,
          evicted: this.evictedByApp.get(appName) || 0,
          convergence: { final: aFinal, installedFinal: aInstFinal, steady: aSteady, timely: aTimely },
          boundary: {
            guild: ab ? { ...lat(ab.lat, ab.pairs), connectedPairs: ab.connPairs, reachedOfConnected: ab.connPairs ? round(ab.connReached / ab.connPairs, 3) : null }
              : { pairs: 0, reached: null, p50: 0, p95: 0, max: 0, connectedPairs: 0, reachedOfConnected: null },
          },
        };
      }
    }

    return {
      scenario: sc.name, engine: extra.engine, seed: sc.seed, players: w.N, adopters: nAd, duration: D,
      wallSec: extra.wallSec, step: sc.step,
      population: {
        realms: w.R, guilds: w.guilds.length, largestGuild: guildMax, guildedShare: round(guilded / w.N, 3),
        charFriendMeanDegree: round(cf / w.N, 2), bnetFriendMeanDegree: round(bf / w.N, 2),
        bnetOffRealmMeanDegree: w.offRealmEdges ? round(w.offRealmEdges.bnet / w.N, 2) : 0,
        avgAdoptersOnline: round(avgOnline, 1), cells: w.cells.length, posters: w.nPosters,
      },
      items: { posts: this.classCount[0], replies: this.classCount[1], votes: this.classCount[2], trackedCerts: this.classCount[3], evicted: this.evicted },
      convergence: {
        final, settled, steady, allAdoptersInclOffline: everyone,
        digestAgreement: round(dg.modalShare, 4), distinctDigests: dg.distinct,
        steadyDigestAgreement, steadyDistinctDigests: steadyDistinct,
        timeToConvergeAfterLastPublish: timeToConverge, spread, timely,
      },
      ...(byApp ? { byApp } : {}),
      client: {
        txBytesPerSec: roundAll(quantiles(tx)), rxBytesPerSec: roundAll(quantiles(rx)),
        txMsgsPerSec: roundAll(quantiles(txm), 3), rxMsgsPerSec: roundAll(quantiles(rxm), 3),
        peak1s: { txBytes: roundAll(quantiles(pTx), 0), rxBytes: roundAll(quantiles(pRx), 0), txMsgs: roundAll(quantiles(pTxM), 0), rxMsgs: roundAll(quantiles(pRxM), 0) },
      },
      server: {
        framesPerSec: round(frames / D, 3), deliveriesPerSec: round(deliv / D, 3), peakDeliveriesPerSec: this.peakDeliv,
        deliveredBytesPerSec: round(delivBytes / D, 1), sentBytesPerSec: round(bytes / D, 1),
        deliveriesPerAdopterOnlinePerSec: round(deliv / D / Math.max(1, avgOnline), 4),
        channelMembersConsideredPerSec: round(fanAll / D, 3),
        byChannel: byChan, byFrameType: byTag,
      },
      whispers: this.whispers,
      amplification, window60s, limits, clientLimits, reachability,
      coldJoin: catchup('cold'), rejoin: catchup('rejoin'),
      boundary: {
        guild: { ...lat(gLat, gPairs), connectedPairs: gConnPairs, reachedOfConnected: gConnPairs ? round(gConnReached / gConnPairs, 3) : null },
        faction: lat(fLat, fPairs), realm: lat(rLat, rPairs),
      },
      roles: this._roles(D),
      world: w.stats,
      engineStats: extra.engineStats || {},
    };
  }
}

// Record layouts for Metrics.replay (op, then the method's arguments; NEW_ITEM adds the index the
// recorder assigned, BROADCAST omits the audience).
const REPLAY_OPS = {
  GAIN: 1, GAIN_CERT: 2, NEW_ITEM: 3, TRACK_CERT: 4, ITEM_TX: 5, ITEM_RX: 6, CONTENT: 7,
  BROADCAST: 8, UNICAST: 9, BNET_REFUSED: 10, LOSE: 11,
};

module.exports = { Metrics, TAGS, TAG, CLASSES, CLS, quantiles, round, REPLAY_OPS };
