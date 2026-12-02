'use strict';
// Multi-threaded full-fidelity engine: the adopters' real Lua VMs are split across worker threads
// (adopter slot % workers), and the result does not depend on how many workers there are.
//
// Every worker and the coordinator (main thread) build the same seeded World and advance it in
// lockstep; nothing in the World depends on the engine except two answers that are made global:
//   * has(player, item) - read from a SharedArrayBuffer of holdings that each worker writes for
//     its own players (bits only change in the delivery phase, never while the world advances);
//   * the outcome of a publish (and of each preseeded item) - the owning worker publishes it on a
//     small Atomics channel (SyncChan) that the other workers block on.
// Engine-wide random streams (login tick offsets, post text) are drawn by every worker for every
// event, owned or not, so they stay in step.
//
// One 0.25 s step is two phases, exactly as in the single-process engine:
//   A  world.advance(t): logins, roster changes, publishes run on the owning worker;
//   B  deliver everything sent since the previous delivery, then tick every online client.
// Each frame carries an order key (phase class, cause, send number within the cause) where the
// cause is a global activation number in phase A, the global delivery rank of the frame being
// processed in phase B, or the client's position in world.onlineAd for a tick. The coordinator
// sorts all sends of a delivery batch by that key and hands out ranks, so every client receives
// its frames in the same order as in the single-process engine, whatever the partition count.
//
// Metrics stay in one place: workers record what the engine would have told Metrics (MetricsTap)
// and the coordinator replays it into the real Metrics (Metrics.replay) at the same point of its
// own World replica - phase-A records at their activation, phase-B records after the world step.

const os = require('node:os');
const path = require('node:path');
const { CH_NAMES } = require('./world');
const { CLS, REPLAY_OPS: O } = require('./metrics');
const { LuaEngine, CHAN_BY_NAME, luaLit } = require('./engine-lua');

const CLASS_D = 0, CLASS_T = 1, CLASS_A = 2;   // delivery < tick < world advance (next step's batch order)
const SPAN = 2 ** 44;                            // causes per class (delivery cause = rank * 65536 + recipient)
const KIND_BNET = 5, KIND_NOTFOUND = 6;          // copy kinds; 0..4 are CH codes of SendAddonMessage chat types
const OP_PUB = 50;                               // [op, item, cls, textLen, lineLen]: a publish outcome
const COPY = 7;                                  // Int32 fields per copy: sendIdx, k, dest, kind, from, payOff, payLen

const enc = new TextEncoder(), dec = new TextDecoder();
const latin1Bytes = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; };
const latin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]); return s; };

class F64Buf {
  constructor(n = 1024) { this.a = new Float64Array(n); this.n = 0; }
  need(k) {
    if (this.n + k <= this.a.length) return;
    let m = this.a.length * 2;
    while (m < this.n + k) m *= 2;
    const b = new Float64Array(m); b.set(this.a.subarray(0, this.n)); this.a = b;
  }
  take() { const out = this.a.slice(0, this.n); this.n = 0; return out; }
}

class I32Buf {
  constructor(n = 1024) { this.a = new Int32Array(n); this.n = 0; }
  need(k) {
    if (this.n + k <= this.a.length) return;
    let m = this.a.length * 2;
    while (m < this.n + k) m *= 2;
    const b = new Int32Array(m); b.set(this.a.subarray(0, this.n)); this.a = b;
  }
  take() { const out = this.a.slice(0, this.n); this.n = 0; return out; }
}

class U8Buf {
  constructor(n = 4096) { this.a = new Uint8Array(n); this.n = 0; }
  append(u8) {
    if (this.n + u8.length > this.a.length) {
      let m = this.a.length * 2;
      while (m < this.n + u8.length) m *= 2;
      const b = new Uint8Array(m); b.set(this.a.subarray(0, this.n)); this.a = b;
    }
    const off = this.n;
    this.a.set(u8, off); this.n += u8.length;
    return off;
  }
  take() { const out = this.a.slice(0, this.n); this.n = 0; return out; }
}

// One-writer / many-readers rendezvous between workers. Event e is written by exactly one worker
// and read by all others, and every worker meets the events in the same order (the World is
// replicated), so a single slot suffices: the writer of e waits until all readers acked e - 1.
// Header (Int32): [0] last event written, [1] acks for it, [2] change counter (wait/notify), [3] length.
class SyncChan {
  constructor(sab, n) { this.h = new Int32Array(sab, 0, 4); this.buf = new Uint8Array(sab, 16); this.n = n; this.e = 0; this.waitMs = 0; }
  _wait(cond) {
    const h = this.h, t0 = performance.now();
    try { this._spin(cond); } finally { this.waitMs += performance.now() - t0; }
  }
  _spin(cond) {
    const h = this.h;
    for (;;) {
      const v = Atomics.load(h, 2);
      if (cond()) return;
      if (Atomics.wait(h, 2, v, 600000) === 'timed-out') throw new Error(`lua-par: partition sync timed out at event ${this.e}`);
    }
  }
  _bump() { Atomics.add(this.h, 2, 1); Atomics.notify(this.h, 2); }
  write(obj) {
    const e = ++this.e, h = this.h, n = this.n;
    if (n === 1) return;
    this._wait(() => Atomics.load(h, 0) === e - 1 && Atomics.load(h, 1) === n - 1);
    const b = enc.encode(JSON.stringify(obj));
    if (b.length > this.buf.length) throw new Error(`lua-par: sync payload of ${b.length} bytes`);
    this.buf.set(b);
    Atomics.store(h, 3, b.length);
    Atomics.store(h, 1, 0);
    Atomics.store(h, 0, e);
    this._bump();
  }
  read() {
    const e = ++this.e, h = this.h;
    this._wait(() => Atomics.load(h, 0) === e);
    const obj = JSON.parse(dec.decode(this.buf.slice(0, Atomics.load(h, 3))));
    Atomics.add(h, 1, 1);
    this._bump();
    return obj;
  }
}

// Stands in for Metrics inside a worker: keeps what the engine itself reads (item classes, cert
// items, holdings of the worker's own players) and records every Metrics call for the coordinator.
// Records are grouped into segments by order key (see header).
class MetricsTap {
  constructor(world, owns, holdSab, W, maxItems) {
    this.world = world;
    this.W = W;
    this.hold = new Uint32Array(holdSab);
    this.maxItems = maxItems;
    this.nItems = 0;
    this.itemCls = new Uint8Array(maxItems);
    this.certItem = new Map();
    this.certs = new Array(world.nAdopters).fill(null);   // own slots only: authors whose cert is held
    for (let s = 0; s < world.nAdopters; s++) if (owns(world.adPlayer[s])) this.certs[s] = new Set([world.adPlayer[s]]);
    this.log = new F64Buf(1 << 14);
    this.segs = new F64Buf(1 << 10);
    this.key = -1; this.open = false;          // -1: records made while the VMs boot
  }

  cause(key) { if (this.open) { this.segs.a[this.segs.n - 1] = this.log.n; this.open = false; } this.key = key; }
  _rec(k) {
    if (!this.open) { this.segs.need(3); const s = this.segs.a; s[this.segs.n++] = this.key; s[this.segs.n++] = this.log.n; s[this.segs.n++] = 0; this.open = true; }
    this.log.need(k);
    return this.log.a;
  }
  take() {
    this.cause(this.key);
    return { log: this.log.take(), segs: this.segs.take() };
  }

  _addItem(cls) {
    const idx = this.nItems++;
    if (idx >= this.maxItems) throw new Error(`lua-par: more than ${this.maxItems} items`);
    this.itemCls[idx] = cls;
    return idx;
  }
  _set(s, item) {
    const wi = s * this.W + (item >>> 5), bit = 1 << (item & 31);
    if (this.hold[wi] & bit) return false;
    this.hold[wi] |= bit;
    return true;
  }

  _clear(s, item) {
    const wi = s * this.W + (item >>> 5), bit = 1 << (item & 31);
    if (!(this.hold[wi] & bit)) return false;
    this.hold[wi] &= ~bit;
    return true;
  }

  newItem(kind, author, t, extra) {
    const cls = CLS[kind], idx = this._addItem(cls);
    const appId = this.world.appId ? this.world.appId((extra && extra.app) || 'scrolls') : 0;
    const a = this._rec(6); let n = this.log.n;
    a[n++] = O.NEW_ITEM; a[n++] = cls; a[n++] = author; a[n++] = t; a[n++] = idx; a[n++] = appId; this.log.n = n;
    return idx;
  }
  has(player, item) {
    const s = this.world.slot[player];
    return (this.hold[s * this.W + (item >>> 5)] >>> (item & 31)) & 1;
  }
  gain(player, item, t) {
    if (!this._set(this.world.slot[player], item)) return false;
    const a = this._rec(4); let n = this.log.n;
    a[n++] = O.GAIN; a[n++] = player; a[n++] = item; a[n++] = t; this.log.n = n;
    return true;
  }
  lose(player, item) {
    if (!this._clear(this.world.slot[player], item)) return false;
    const a = this._rec(3); let n = this.log.n;
    a[n++] = O.LOSE; a[n++] = player; a[n++] = item; this.log.n = n;
    return true;
  }
  gainCert(player, author, t) {
    const s = this.world.slot[player], set = this.certs[s];
    if (set.has(author)) return false;
    set.add(author);
    const a = this._rec(4); let n = this.log.n;
    a[n++] = O.GAIN_CERT; a[n++] = player; a[n++] = author; a[n++] = t; this.log.n = n;
    const item = this.certItem.get(author);
    if (item !== undefined) this._set(s, item);       // Metrics.gainCert does the matching gain()
    return true;
  }
  // Every worker runs this for every successful publish (record = only on the publishing worker).
  trackCert(author, t, record = true) {
    if (record) { const a = this._rec(3); let n = this.log.n; a[n++] = O.TRACK_CERT; a[n++] = author; a[n++] = t; this.log.n = n; }
    if (this.certItem.has(author) || this.certItem.size >= 256) return;
    const item = this._addItem(CLS.K);
    this.certItem.set(author, item);
    for (let s = 0; s < this.certs.length; s++) if (this.certs[s] && this.certs[s].has(author)) this._set(s, item);
  }
  itemTx(cls, copies) { const a = this._rec(3); let n = this.log.n; a[n++] = O.ITEM_TX; a[n++] = cls; a[n++] = copies; this.log.n = n; }
  itemRx(cls, code, bytes, chan) { const a = this._rec(5); let n = this.log.n; a[n++] = O.ITEM_RX; a[n++] = cls; a[n++] = code; a[n++] = bytes; a[n++] = chan; this.log.n = n; }
  content(bytes) { const a = this._rec(2); a[this.log.n++] = O.CONTENT; a[this.log.n++] = bytes; }
  broadcast(t, sender, chan, tag, bytes) {
    const a = this._rec(6); let n = this.log.n;
    a[n++] = O.BROADCAST; a[n++] = t; a[n++] = sender; a[n++] = chan; a[n++] = tag; a[n++] = bytes; this.log.n = n;
  }
  unicast(t, sender, chan, tag, bytes, dest, status) {
    const a = this._rec(8); let n = this.log.n;
    a[n++] = O.UNICAST; a[n++] = t; a[n++] = sender; a[n++] = chan; a[n++] = tag; a[n++] = bytes; a[n++] = dest; a[n++] = status; this.log.n = n;
  }
  bnetRefused() { const a = this._rec(1); a[this.log.n++] = O.BNET_REFUSED; }
  pub(item, kind, textLen, lineLen) {
    const a = this._rec(5); let n = this.log.n;
    a[n++] = OP_PUB; a[n++] = item; a[n++] = CLS[kind]; a[n++] = textLen; a[n++] = lineLen; this.log.n = n;
  }
}

// The single-process LuaEngine restricted to one partition's VMs (opts.owns), with frames routed by
// recipient partition and the World's two engine-dependent answers made global (see header).
class PartLuaEngine extends LuaEngine {
  constructor(world, tap, sc, opts) {
    super(world, tap, sc, opts);
    this.nParts = opts.nParts;
    this.partOf = opts.partOf;
    this.sync = opts.sync;
    this.act = 0; this.hi = 0; this.sub = 0; this.sendOpen = false; this.curSend = -1;
    this.sends = new F64Buf(1 << 10);
    this.out = Array.from({ length: this.nParts }, () => ({ meta: new I32Buf(1 << 12), pay: new U8Buf(), lastSend: -1, off: 0 }));
    this.created = null;   // items created by the publish in progress: [index, cls, id]
    this.lastLine = null;
    this.inbound = null;
    this.fromArr = new Array(world.N); this.chanArr = [];   // sender / chat-type byte strings by index
  }

  _cause(cls, cause) { this.hi = cls * SPAN + cause; this.sub = 0; this.m.cause(this.hi); }
  _activate() { this.act++; this._cause(CLASS_A, this.act); }

  _send(...args) { this.sub++; this.sendOpen = false; return super._send(...args); }
  _sendBNet(...args) { this.sub++; this.sendOpen = false; return super._sendBNet(...args); }

  _copy(dest, k, kind, from, bytes) {
    if (!this.sendOpen) {
      this.sends.need(2);
      this.sends.a[this.sends.n++] = this.hi; this.sends.a[this.sends.n++] = this.sub;
      this.curSend = this.sends.n / 2 - 1;
      this.sendOpen = true;
    }
    const o = this.out[this.partOf(dest)];
    if (o.lastSend !== this.curSend) { o.lastSend = this.curSend; o.off = o.pay.append(bytes); }
    o.meta.need(COPY);
    const a = o.meta.a; let n = o.meta.n;
    a[n++] = this.curSend; a[n++] = k; a[n++] = dest; a[n++] = kind; a[n++] = from; a[n++] = o.off; a[n++] = bytes.length;
    o.meta.n = n;
  }
  _pushAddon(dest, tb, chatType, from) { this._copy(dest, 0, CHAN_BY_NAME[chatType], from, tb); }
  _pushBroadcast(aud, i, tb, chatType) {
    const kind = CHAN_BY_NAME[chatType];
    if (aud.length > 65536) throw new Error('lua-par: audience over 65536');
    for (let k = 0; k < aud.length; k++) if (aud[k] !== i) this._copy(aud[k], k, kind, i, tb);
  }
  _pushNotFound(i, target) { this._copy(i, 0, KIND_NOTFOUND, i, latin1Bytes(target)); }
  _pushBNet(dest, tb, from) { this._copy(dest, 0, KIND_BNET, from, tb); }

  takeOut() {
    const out = this.out.map(o => { o.lastSend = -1; return { meta: o.meta.take(), pay: o.pay.take() }; });
    const sends = this.sends.take();
    this.sendOpen = false;
    return { sends, out };
  }

  // ---- items made global
  _got(i, kind, id) {
    if (kind !== 'K' && !this.idToItem.has(id)) {
      if (!this.created) throw new Error(`lua-par: P${i} stored unknown ${kind} ${id} outside a publish`);
      super._got(i, kind, id);
      this.created.push([this.idToItem.get(id), CLS[kind], id]);
      return;
    }
    super._got(i, kind, id);
  }
  _rememberLine(item, line) { super._rememberLine(item, line); this.lastLine = line; }
  _register(created) {
    for (const [idx, cls, id] of created) {
      const j = this.m._addItem(cls);
      if (j !== idx) throw new Error(`lua-par: item ${idx} registered as ${j}`);
      this.idToItem.set(id, idx);
      this.itemId[idx] = id;
    }
  }

  publish(a, actor, targetItem, t) {
    this.t = t;
    this._activate();
    if (this.vms[actor]) {
      this.created = []; this.lastLine = null;
      const item = super.publish(a, actor, targetItem, t);
      const created = this.created;
      this.created = null;
      if (a.change) return item;
      const line = item >= 0 ? this.lastLine : null;
      this.m.pub(item, a.kind, a.kind === 'V' ? 0 : (a.titleLen || 0) + a.bodyLen, line ? line.length : 0);
      this.sync.write({ c: created, item, line });
      return item;
    }
    this._publishCode(a, targetItem);           // draws the same text as the owner
    if (a.change) return targetItem;
    const r = this.sync.read();
    this._register(r.c);
    if (r.item >= 0) { this._rememberLine(r.item, r.line); this.m.trackCert(actor, t, false); }
    return r.item;
  }

  preseed(list) {
    if (!list.length) return;
    const w = this.world;
    this.seeding = true;
    const targets = [];
    for (let s = 0; s < w.nAdopters; s++) { const p = w.adPlayer[s]; if (!w.cold[p]) targets.push(p); }
    for (const it of list) {
      let author = it.author;
      if (w.cold[author]) author = targets[0];
      this._activate();
      const publishes = it.kind === 'P' || it.seedPost.item >= 0, target = it.kind === 'P' ? -1 : it.seedPost.item;
      const vm = this.vms[author];
      let item, kline, eline;
      if (vm) {
        this.created = [];
        vm.exec('__net(false)');
        this.lastPublished = -1;
        this.currentPublishApp = it.app || 'scrolls';
        this.currentPublishScope = it.scope || 'realm';
        if (publishes) this._luaPublish(vm, it, target);
        this.currentPublishApp = null;
        this.currentPublishScope = null;
        item = this.lastPublished;
        vm.exec('__net(true)');
        const created = this.created;
        this.created = null;
        if (item >= 0) [kline, eline] = vm.exec(`return __lines(${JSON.stringify(this.itemId[item])})`).split('\0');
        this.m.pub(item, it.kind, 0, 0);
        this.sync.write({ c: created, item, k: kline, e: eline });
      } else {
        if (publishes) this._publishCode(it, target);
        const r = this.sync.read();
        this._register(r.c);
        item = r.item; kline = r.k; eline = r.e;
      }
      if (publishes && item < 0) throw new Error(`lua-par: preseed failed for ${it.kind} by P${author}`);
      if (item < 0) continue;
      it.item = item;
      this._rememberLine(item, eline);
      const k = luaLit(kline), e = luaLit(eline);
      const sc = it.scope || 'realm';
      for (const p of targets) {
        if (p === author) continue;
        if (sc === 'guild' && (w.guild[p] < 0 || w.guild[p] !== w.guild[author])) continue;
        this._activate();
        if (this.vms[p]) this.vms[p].exec(`__seed(${k}, ${e})`);
      }
    }
    this.seeding = false;
  }

  onLogin(i, cold, t) {
    this.t = t;
    this._activate();
    const dt = this.rng() * 2;        // drawn by every partition: one engine-wide stream
    const vm = this.vms[i];
    if (!vm) return;
    vm.fire('PLAYER_LOGIN');
    vm.tick(dt);
  }
  onRoster(i) { this._activate(); if (this.vms[i] && this.world.online[i]) this.vms[i].fire('GROUP_ROSTER_UPDATE'); }
  onFriendOnline(i) { this._activate(); if (this.vms[i]) this.vms[i].fire('FRIENDLIST_UPDATE'); }

  // Phase B. this.inbound: [{ meta, pay, ranks }] - copies for this partition from every sender
  // batch, each list already in (rank, recipient index) order.
  step(t, dt) {
    this.t = t;
    const w = this.world, src = this.inbound || [];
    this.inbound = null;
    const pos = new Int32Array(src.length);
    const keyAt = (s) => src[s].ranks[src[s].meta[pos[s]]] * 65536 + src[s].meta[pos[s] + 1];
    let lastPay = null, lastOff = -1, tb = null;
    for (;;) {
      let best = -1, bk = Infinity;
      for (let s = 0; s < src.length; s++) {
        if (pos[s] >= src[s].meta.length) continue;
        const k = keyAt(s);
        if (k < bk) { bk = k; best = s; }
      }
      if (best < 0) break;
      const S = src[best], m = S.meta, p = pos[best];
      pos[best] = p + COPY;
      const dest = m[p + 2];
      if (!w.online[dest]) continue;
      const off = m[p + 5];
      if (S.pay !== lastPay || off !== lastOff) { lastPay = S.pay; lastOff = off; tb = S.pay.subarray(off, off + m[p + 6]); }
      this._cause(CLASS_D, bk);
      const vm = this.vms[dest], kind = m[p + 3], from = m[p + 4];
      if (kind === KIND_NOTFOUND) vm.notFound(latin1(tb));
      else if (kind === KIND_BNET) vm.bnet(tb, 1000 + from);
      else {
        const fb = this.fromArr[from] || (this.fromArr[from] = this._bytesOf(this.fromB, this.fullName(from)));
        vm.addon(tb, this.chanArr[kind] || (this.chanArr[kind] = this._bytesOf(this.chanB, CH_NAMES[kind])), fb);
      }
    }
    const on = w.onlineAd;
    for (let k = 0; k < on.length; k++) {
      const vm = this.vms[on[k]];
      if (!vm) continue;
      this._cause(CLASS_T, k);
      vm.tick(dt);
    }
  }

  digests() {
    const on = this.world.onlineAd, counts = new Map();
    for (let k = 0; k < on.length; k++) {
      const vm = this.vms[on[k]];
      if (!vm) continue;
      const d = vm.digest();
      counts.set(d, (counts.get(d) || 0) + 1);
    }
    return Array.from(counts);
  }
}

// ------------------------------------------------------------------------------- worker side
async function workerMain(parentPort, d) {
  // The wasmoon runtime pins thisProgram (process.argv[1]) while it creates instances, so the
  // lua_State address and pairs() order no longer depend on the script path. Adopting the parent's
  // argv[1] is kept anyway so anything else that reads it sees the same value as the main thread.
  process.argv[1] = d.argv1;
  const { World } = require('./world');
  const { ClientLimits } = require('./limits');
  const { createRuntime } = require('./lua-host');
  const world = new World(d.sc);
  const limits = new ClientLimits(world, d.sc);
  const partOf = (p) => world.slot[p] % d.nParts;
  const owns = (p) => world.slot[p] >= 0 && partOf(p) === d.part;
  let nOwned = 0;
  for (let s = 0; s < world.nAdopters; s++) if (s % d.nParts === d.part) nOwned++;
  const runtime = await createRuntime(d.runtime, Math.max(1, nOwned));
  const tap = new MetricsTap(world, owns, d.holdSab, d.W, d.maxItems);
  const engine = new PartLuaEngine(world, tap, d.sc, {
    runtime, addonDir: d.addonDir, limits, owns, partOf, nParts: d.nParts, sync: new SyncChan(d.syncSab, d.nParts),
  });
  world.hooks = {
    preseed: (list) => engine.preseed(list),
    login: (i, cold, t) => engine.onLogin(i, cold, t),
    logout: (i, t) => engine.onLogout(i, t),
    roster: (i) => engine.onRoster(i),
    friendOnline: (i, who) => engine.onFriendOnline(i, who),
    combat: (i, on) => engine.onCombat(i, on),
    has: (i, item) => engine.has(i, item),
    publish: (a, actor, target, t) => engine.publish(a, actor, target, t),
  };
  const reply = (extra = {}) => {
    const { sends, out } = engine.takeOut();
    const { log, segs } = tap.take();
    const transfer = [sends.buffer, log.buffer, segs.buffer];
    for (const o of out) transfer.push(o.meta.buffer, o.pay.buffer);
    parentPort.postMessage({ type: 'out', sends, out, log, segs, ...extra }, transfer);
  };
  const busy = { A: 0, B: 0 };
  const sync = engine.sync;
  parentPort.on('message', (m) => {
    const t0 = performance.now();
    try {
      if (m.cmd === 'start') { world.start(); reply(); }
      else if (m.cmd === 'A') { world.advance(m.t); busy.A += performance.now() - t0; reply(); }
      else if (m.cmd === 'B') { engine.inbound = m.inbound; engine.step(m.t, m.dt); const extra = m.digest ? { digest: engine.digests() } : {}; extra.ms = performance.now() - t0; busy.B += extra.ms; reply(extra); }
      else if (m.cmd === 'final') parentPort.postMessage({ type: 'final', stats: engine.stats(), limits: limits.counts, digest: engine.digests(), busy: { ...busy, syncWait: sync.waitMs } });
    } catch (e) {
      parentPort.postMessage({ type: 'error', error: e.stack || String(e) });
    }
  });
  parentPort.postMessage({ type: 'ready', bootMs: engine.bootMs });
}

// -------------------------------------------------------------------------- coordinator side
// Worker count for a Lua run of nAd adopters. sc.luaWorkers: number, or 'auto' = enough workers
// that each runs at least luaMinPerWorker clients, within the core budget (AZNET_SIM_CORES, which
// lib/pool.js sets per child so parallel scenarios do not oversubscribe, else the logical cores).
function luaWorkerCount(sc, nAd) {
  const v = process.env.AZNET_LUA_WORKERS || sc.luaWorkers;
  if (v != null && v !== 'auto' && v !== '') return Math.max(1, Math.min(nAd, Number(v) | 0));
  const cores = Number(process.env.AZNET_SIM_CORES) || (os.availableParallelism ? os.availableParallelism() : os.cpus().length);
  const per = sc.luaMinPerWorker || 48;
  return Math.max(1, Math.min(cores, Math.floor(nAd / per)));
}

async function runSimParallel(sc, opts = {}) {
  const { Worker } = require('node:worker_threads');
  const { World } = require('./world');
  const { Metrics } = require('./metrics');
  const { ClientLimits } = require('./limits');
  const { defaultRuntimeName } = require('./lua-host');
  const t0 = Date.now();
  const world = new World(sc);
  const metrics = new Metrics(world, sc);
  const limits = new ClientLimits(world, sc);
  metrics.limits = limits;
  const cpu0 = process.cpuUsage();
  const nParts = opts.workers;
  let trace = null;
  if (opts.trace) {
    const { Trace } = require('./trace');
    trace = new Trace(world, metrics, sc, 'lua');
    metrics.trace = trace;
  }

  // Shared state: holdings bitsets (one fixed-width row per adopter) and the publish channel.
  const maxItems = world.actions.length + world.preseed.length + 256 + 64;
  const W = Math.ceil(maxItems / 32);
  const holdSab = new SharedArrayBuffer(world.nAdopters * W * 4);
  const syncSab = new SharedArrayBuffer(16 + (1 << 20));
  new Int32Array(syncSab, 0, 4)[1] = nParts - 1;

  const runtime = sc.luaRuntime || defaultRuntimeName();
  let failure = null;
  const workers = [], waiting = [];
  const fail = (e) => {
    if (failure) return;
    failure = e instanceof Error ? e : new Error(String(e));
    for (const q of waiting) for (const r of q.splice(0)) r.reject(failure);
    for (const w of workers) w.terminate();
  };
  for (let p = 0; p < nParts; p++) {
    const w = new Worker(path.join(__dirname, 'lua-worker.js'), {
      workerData: { sc, part: p, nParts, addonDir: opts.addonDir, runtime, holdSab, syncSab, W, maxItems, argv1: process.argv[1] },
      resourceLimits: { maxOldGenerationSizeMb: 4096 },
    });
    const q = [];
    waiting.push(q);
    w.on('message', (m) => {
      if (m.type === 'error') return fail(new Error(`Lua worker ${p}: ${m.error}`));
      const r = q.shift();
      if (r) r.resolve(m);
    });
    w.on('error', (e) => fail(new Error(`Lua worker ${p}: ${e.stack || e}`)));
    w.on('exit', (code) => { if (code !== 0 && !failure) fail(new Error(`Lua worker ${p} exited with code ${code}`)); });
    workers.push(w);
  }
  const next = (p) => new Promise((resolve, reject) => { if (failure) reject(failure); else waiting[p].push({ resolve, reject }); });
  const all = (mk) => Promise.all(workers.map((w, p) => {
    const pr = next(p);
    if (mk) { const [msg, transfer] = mk(p); w.postMessage(msg, transfer); }
    return pr;
  }));

  let ready;
  try { ready = await all(null); } catch (e) { fail(e); throw e; }
  const bootMs = Date.now() - t0;

  // Engine facade for Metrics / sim callers.
  const eng = {
    name: 'lua', workers: nParts, sizeSamples: { P: [], R: [] }, digest: null, statsOut: null,
    digestStats() {
      if (!this.digest) throw new Error('lua-par: digest requested for a step that did not collect one');
      const counts = new Map();
      let best = 0;
      for (const list of this.digest) for (const [d, c] of list) { const v = (counts.get(d) || 0) + c; counts.set(d, v); if (v > best) best = v; }
      const on = world.onlineAd.length;
      return { modalShare: on ? best / on : 1, distinct: counts.size };
    },
    stats() { return this.statsOut; },
  };

  // ---- replay of worker records into the coordinator's Metrics
  let aLogs = null, act = 0, lastPub = null;
  const onOther = (op, ev, k) => {
    if (op !== OP_PUB) throw new Error(`lua-par: unknown record ${op}`);
    const item = ev[k + 1], cls = ev[k + 2];
    lastPub = { item };
    if (item >= 0 && (cls === CLS.P || cls === CLS.R) && ev[k + 4] > 0) eng.sizeSamples[cls === CLS.P ? 'P' : 'R'].push([ev[k + 3], ev[k + 4]]);
    return k + 5;
  };
  const replayAct = () => {
    act++;
    const key = CLASS_A * SPAN + act;
    lastPub = null;
    for (const L of aLogs) {
      const s = L.segs;
      if (L.cur < s.length && s[L.cur] < key) throw new Error(`lua-par: coordinator skipped activation ${s[L.cur] - CLASS_A * SPAN}`);
      if (L.cur < s.length && s[L.cur] === key) { metrics.replay(L.log, s[L.cur + 1], s[L.cur + 2], onOther); L.cur += 3; }
    }
    return lastPub;
  };
  const setALogs = (reps) => { aLogs = reps.map(r => ({ log: r.log, segs: r.segs, cur: 0 })); };
  const checkALogs = () => { for (const L of aLogs) if (L.cur !== L.segs.length) throw new Error('lua-par: unreplayed world-phase records'); };
  const replayB = (reps) => {
    if (!trace) { for (const r of reps) metrics.replay(r.log, 0, r.log.length, onOther); return; }
    // With a trace, keep the exact single-process event order (Metrics itself is order-independent here).
    const order = [];
    reps.forEach((r, w) => { for (let k = 0; k < r.segs.length; k += 3) order.push([r.segs[k], w, r.segs[k + 1], r.segs[k + 2]]); });
    order.sort((x, y) => x[0] - y[0]);
    for (const [, w, a, b] of order) metrics.replay(reps[w].log, a, b, onOther);
  };

  world.hooks = {
    preseed: (list) => {
      if (!list.length) return;
      const targets = [];
      for (let s = 0; s < world.nAdopters; s++) { const p = world.adPlayer[s]; if (!world.cold[p]) targets.push(p); }
      for (const it of list) {
        let author = it.author;
        if (world.cold[author]) author = targets[0];
        const publishes = it.kind === 'P' || it.seedPost.item >= 0;
        const r = replayAct();
        if (!r) throw new Error('lua-par: preseed outcome missing');
        if (publishes && r.item < 0) throw new Error(`lua-par: preseed failed for ${it.kind} by P${author}`);
        if (r.item < 0) continue;
        it.item = r.item;
        const scItem = it.scope || 'realm';
        if (metrics.items[r.item]) metrics.items[r.item].scope = scItem;
        for (const p of targets) {
          if (p !== author) {
            if (scItem === 'guild' && (world.guild[p] < 0 || world.guild[p] !== world.guild[author])) continue;
            replayAct();
          }
        }
      }
    },
    login: (i, cold, t) => { metrics.onLogin(i, cold, t); if (trace) trace.onSession(i, 1, t); replayAct(); },
    logout: (i, t) => { metrics.onLogout(i, t); if (trace) trace.onSession(i, 0, t); },
    move: trace ? (i, c, t) => trace.onMove(i, c, t) : null,
    roster: () => replayAct(),
    friendOnline: () => replayAct(),
    combat: () => {},
    groupFormed: trace ? (g, t) => trace.onGroup(g, t, 1) : null,
    groupChanged: trace ? (g, t) => trace.onGroup(g, t, 2) : null,
    groupEnded: trace ? (g, t) => trace.onGroup(g, t, 0) : null,
    has: (i, item) => metrics.has(i, item) === 1,
    publish: (a, actor, target, t) => {
      const r = replayAct();
      let item = target;
      if (!a.change) {
        if (!r) throw new Error('lua-par: publish outcome missing');
        item = r.item;
        if (item >= 0 && metrics.items[item] && a.scope) metrics.items[item].scope = a.scope;
      }
      if (trace && item >= 0) trace.onPublish(actor, item, t);
      return item;
    },
  };

  // ---- routing: rank every send of a delivery batch, give each partition its copies
  const route = (batches) => {
    let S = 0;
    for (const b of batches) S += b.sends.length / 2;
    const hi = new Float64Array(S), lo = new Float64Array(S), idx = new Uint32Array(S);
    let n = 0;
    for (const b of batches) for (let k = 0; k < b.sends.length; k += 2) { hi[n] = b.sends[k]; lo[n] = b.sends[k + 1]; idx[n] = n; n++; }
    const order = Array.from(idx).sort((x, y) => (hi[x] - hi[y]) || (lo[x] - lo[y]));
    const rankOf = new Float64Array(S);
    for (let r = 0; r < S; r++) rankOf[order[r]] = r;
    const inbound = workers.map(() => [[], []]);
    let base = 0;
    for (const b of batches) {
      const m = b.sends.length / 2;
      const ranks = rankOf.slice(base, base + m);
      base += m;
      b.out.forEach((o, d) => { if (o.meta.length) { inbound[d][0].push({ meta: o.meta, pay: o.pay, ranks }); inbound[d][1].push(o.meta.buffer, o.pay.buffer); } });
    }
    return inbound;
  };

  const terminate = () => Promise.all(workers.map(w => w.terminate()));
  let t = 0;
  try {
    const setupSec = (Date.now() - t0) / 1000;
    const t1 = Date.now();
    const startRep = await all(() => [{ cmd: 'start' }, []]);
    setALogs(startRep);
    for (const L of aLogs) while (L.cur < L.segs.length && L.segs[L.cur] < 0) { metrics.replay(L.log, L.segs[L.cur + 1], L.segs[L.cur + 2], onOther); L.cur += 3; }
    world.start();
    checkALogs();
    const prof = { replay: 0, waitA: 0, route: 0, waitB: 0, slowestB: 0 };
    let carry = startRep;                // sends not yet delivered (start, then each phase B)
    let pendingB = null, prevT = 0;
    const dt = sc.step, steps = Math.round(sc.duration / dt);
    const progressEvery = opts.progress ? Math.max(1, Math.floor(steps / 20)) : 0;
    for (let k = 1; k <= steps; k++) {
      t = k * dt;
      const aP = all(() => [{ cmd: 'A', t }, []]);
      let c0 = performance.now();
      if (pendingB) { replayB(pendingB); metrics.clock(prevT, eng); }
      prof.replay += performance.now() - c0; c0 = performance.now();
      const aRep = await aP;
      prof.waitA += performance.now() - c0; c0 = performance.now();
      const inbound = route([...carry, ...aRep]);
      prof.route += performance.now() - c0;
      const want = t >= metrics.nextSample;
      const bP = all((p) => [{ cmd: 'B', t, dt, inbound: inbound[p][0], digest: want }, inbound[p][1]]);
      setALogs(aRep);
      c0 = performance.now();
      world.advance(t);
      checkALogs();
      prof.replay += performance.now() - c0; c0 = performance.now();
      const bRep = await bP;
      prof.waitB += performance.now() - c0;
      let mx = 0; for (const r of bRep) if (r.ms > mx) mx = r.ms;
      prof.slowestB += mx;
      eng.digest = want ? bRep.map(r => r.digest) : null;
      carry = bRep; pendingB = bRep; prevT = t;
      if (progressEvery && k % progressEvery === 0) {
        process.stderr.write(`\r  ${Math.round(100 * k / steps)}%  t=${t.toFixed(0)}s  wall=${((Date.now() - t1) / 1000).toFixed(1)}s  (${nParts} Lua workers)   `);
      }
    }
    if (pendingB) { replayB(pendingB); metrics.clock(t, eng); }
    if (progressEvery) process.stderr.write('\r' + ' '.repeat(60) + '\r');
    const fin = await all(() => [{ cmd: 'final' }, []]);
    await terminate();
    eng.digest = fin.map(f => f.digest);
    for (const key of Object.keys(limits.counts)) limits.counts[key] = fin.reduce((s, f) => s + f.limits[key], 0);
    const stats = { ...fin[0].stats };
    for (const key of Object.keys(stats)) if (typeof stats[key] === 'number') stats[key] = fin.reduce((s, f) => s + f.stats[key], 0);
    stats.bootMs = bootMs;
    eng.statsOut = stats;

    const runSec = (Date.now() - t1) / 1000;
    const summary = metrics.finalize(t, eng, {
      engine: 'lua',
      wallSec: Math.round((setupSec + runSec) * 100) / 100,
      engineStats: eng.stats(),
    });
    const cpu = process.cpuUsage(cpu0);
    summary.timing = {
      setupSec: Math.round(setupSec * 100) / 100, runSec: Math.round(runSec * 100) / 100,
      simSecPerWallSec: Math.round(sc.duration / Math.max(1e-3, runSec)),
      peakRssMB: Math.round(process.memoryUsage().rss / 1048576),
      cpuSec: Math.round((cpu.user + cpu.system) / 1e4) / 100,   // main thread + workers (process-wide)
      luaWorkers: nParts, bootSec: Math.round(bootMs / 10) / 100,
      workerBootMs: ready.map(r => r.bootMs),
      // Where the wall time went: coordinator (replaying metrics, routing, waiting for each phase) and
      // per worker (busy in each phase, of which blocked on another worker's publish).
      coordinatorSec: Object.fromEntries(Object.entries(prof).map(([k, v]) => [k, Math.round(v / 10) / 100])),
      workerSec: ['A', 'B', 'syncWait'].reduce((o, k) => { o[k] = fin.map(f => Math.round(f.busy[k] / 10) / 100); return o; }, {}),
    };
    const budgets = require('./budgets');
    summary.shared = budgets.sharedMetrics(summary);
    summary.budgets = budgets.score(summary, limits.p);
    return { summary, series: metrics.series, trace: trace ? trace.build(summary) : null, world, metrics, engine: eng };
  } catch (e) {
    fail(e);
    await terminate().catch(() => {});
    throw failure || e;
  }
}

module.exports = { runSimParallel, luaWorkerCount, workerMain, PartLuaEngine, MetricsTap, SyncChan };
