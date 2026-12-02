'use strict';
// Abstract engine: a compact JavaScript model of the AzNet protocol state
// machine (Sync.lua + Store.lua + Wire.lua, ported up to 621840d, plus the phase-3 changes noted inline) with no Lua
// VMs, no strings and no crypto. It keeps the mechanisms that decide traffic
// and convergence:
//
//   * per-channel Trickle beacon timers on GUILD and PARTY/RAID, suppression on
//     matching digests (no YELL transport: InvalidChatType on the target client)
//   * slotted probabilistic sync election on digest mismatch, crowd size from
//     recent speakers or known online peers; a lagging broadcast peer gets a
//     beacon pulled forward instead
//   * additive envelope-only digest, one version per vote slot, quota on posts +
//     replies, negative cache advertised in the Bloom summary
//   * S (Bloom summary) as request Q / response A, 10-item / 14-frame batches,
//     Bloom false positives from the filter load, sharding past 180 keys,
//     per-peer 25 s / 90 s interval, follow-ups, deferred requests, stale pairs
//   * newcomer catch-up from at most 2 serving peers, beacon reply to a newcomer,
//     echo-cancelled guild relay of fresh unicast items
//   * certs only where needed (per-peer memo, Bloom proof, per-channel memo),
//     W requests, pending-cert queue, dirty-bridge relay, friend/BNet beacons
//   * Wire: 3 priority queues, dedup keys, echo cancellation, chunking,
//     fixed outbound budget (bytes, messages per class, whisper targets), combat pause
//
// What it abstracts away (see README "Modelling simplifications"): frame bytes
// come from a calibrated size model, a listener's view of broadcast peers is
// kept per channel instead of per listener, retention priority ignores trust
// and vote score, GC / TTL / cert eviction are not modelled.
//
// State is struct-of-arrays indexed by adopter slot so 10^5 nodes fit in RAM.

const fs = require('node:fs');
const path = require('node:path');
const { CH } = require('./world');
const { TAG } = require('./metrics');
const { substream } = require('./rng');

// Wire dedup-key kinds (kT < 16): ENV = env.id, CERT = K_<kid>, SYNC = SQ_<peer>, SYNC_A = SA_<peer>, BREP = BREP_<peer>.
const K_ENV = 1, K_CERT = 2, K_BEACON = 3, K_BEACON_BN = 4, K_BEACON_FR = 5, K_SYNC = 6, K_PROBE = 7, K_SYNC_A = 8, K_BREP = 9, K_WANT = 10, K_WANT_ITEM = 11, K_GBEACON = 12, K_GSYNC = 13, K_GSYNC_A = 14, K_EPHEM = 15;
const PRI_HIGH = 0, PRI_NORMAL = 1, PRI_LOW = 2;
const popcnt = (x) => { x -= (x >>> 1) & 0x55555555; x = (x & 0x33333333) + ((x >>> 2) & 0x33333333); return (Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24); };
const vlen = (v) => (v < 128 ? 1 : v < 16384 ? 2 : 3);
const W_APPS = new Set(['scrolls', 'lfg', 'market', 'guildcal', 'presence']);
const STATIC_APP_TAG = new Map([['scrolls', 1], ['lfg', 2], ['market', 3], ['guildcal', 4], ['presence', 5]]);
const APP_TAG_CACHE = new Map();

const DEFAULT_CAL = {
  B: 76, S: 194, W: 12, K_base: 95, V_base: 81,
  P_base: 84, P_ratio: 0.93, R_base: 109, R_ratio: 0.93,
  chunkHeader: 10,
};

function loadCalibration() {
  const f = path.join(__dirname, 'calibration.json');
  if (fs.existsSync(f)) { try { return { ...DEFAULT_CAL, ...JSON.parse(fs.readFileSync(f, 'utf8')).sizes }; } catch (_) { /* defaults */ } }
  return { ...DEFAULT_CAL };
}

// Sliding "who spoke on this channel" tracker, shared by all listeners: Sync.lua's chanPeers (300 s) and the
// known online peers last heard on the channel that crowdSize also counts (621840d: 600 s, PEER_ONLINE_TTL).
class ChanStat {
  constructor() {
    this.map = new Map();               // sender slot -> last time
    this.ring = new Int32Array(256);    // senders per 10 s bucket (covers PEER_ONLINE_TTL = 1800 s)
    this.epoch = new Int32Array(256).fill(-1);
    this.last = [];                     // most recent distinct senders [slot, at]
    this.certK = new Map();             // author -> last time its cert (K) was heard on the channel
    this.certB = new Map();             // sender -> last time its beacon (pinning its key) was heard
  }
  note(slot, now) {
    const old = this.map.get(slot);
    if (old !== undefined) {
      const ob = Math.floor(old / 10), oi = ob & 255;
      if (this.epoch[oi] === ob && this.ring[oi] > 0) this.ring[oi]--;
    }
    const nb = Math.floor(now / 10), ni = nb & 255;
    if (this.epoch[ni] !== nb) { this.epoch[ni] = nb; this.ring[ni] = 0; }
    this.ring[ni]++;
    this.map.set(slot, now);
    const L = this.last;
    for (let k = 0; k < L.length; k++) if (L[k][0] === slot) { L.splice(k, 1); break; }
    L.push([slot, now]);
    if (L.length > 4) L.shift();
    if (this.map.size > 4096 && this.map.size > 8 * this.count(now - 1800, now, 1800)) {
      for (const [k, at] of this.map) if (now - at > 1800) this.map.delete(k);
    }
  }
  count(since, now, win = 300) {
    const lo = Math.floor(Math.max(since, now - win) / 10), hi = Math.floor(now / 10);
    let n = 0;
    for (let b = Math.max(lo, hi - win / 10); b <= hi; b++) { const i = b & 255; if (this.epoch[i] === b) n += this.ring[i]; }
    return n;
  }
  heard(slot, since, now, win = 300) {
    const at = this.map.get(slot);
    return at !== undefined && at >= since && now - at <= win;
  }
}

class AbstractEngine {
  constructor(world, metrics, sc, opts = {}) {
    this.name = 'abstract';
    this.limits = opts.limits;
    this.world = world; this.m = metrics; this.sc = sc;
    // Every client draws from its own stream, so a change at one client does not reshuffle the
    // randomness of clients it never talks to (needed for counterfactual probes, and it keeps
    // results independent of the order clients are processed in).
    this.rs = new Int32Array(world.nAdopters);
    { const seedRng = substream(sc.seed, 'abstract-engine'); for (let k = 0; k < this.rs.length; k++) this.rs[k] = (seedRng() * 4294967296) | 0; }
    this.cal = loadCalibration();
    const P = sc.protocol || {};
    this.BG = P.beaconGuildSec != null ? P.beaconGuildSec : 120;
    this.BF = P.beaconFriendsSec != null ? P.beaconFriendsSec : 180;
    this.COOL = P.syncPeerCooldown != null ? P.syncPeerCooldown : 90;   // Y.SYNC_PEER_COOLDOWN (digest unchanged)
    this.MIN_INTERVAL = 25;              // Y.SYNC_PEER_MIN_INTERVAL (peer digest moved)
    this.FOLLOWUP = 3.0;                 // Y.SYNC_PEER_FOLLOWUP_SEC
    this.BATCH_ITEMS = 10;               // Y.SYNC_BATCH_ITEMS
    this.MAX_FRAMES = 14;                // Y.SYNC_MAX_FRAMES: wire frames one S may trigger
    this.CATCHUP_DIFF = 20;              // Y.CATCHUP_DIFF
    this.CATCHUP_LEASE = 45;             // Y.CATCHUP_LEASE
    this.MAX_INFLIGHT = 2;               // Y.MAX_INFLIGHT_SYNC
    this.MAX_STALE_TRIES = 2;            // requests per (my digest, peer digest) pair per 300 s
    // Wire's fixed outbound budget: byte bucket (incl. 40 B per message), broadcast / whisper message buckets,
    // at most 5 distinct whisper targets per rolling minute.
    this.RATE = P.rateBytesPerSec != null ? P.rateBytesPerSec : 140;
    this.BURST = P.burstBytes != null ? P.burstBytes : 600;
    this.MSG_OVERHEAD = 40; this.MSG_BURST = 3; this.MSG_PER_SEC = 0.19; this.WH_TARGETS = 5;
    this.BNET_MSG_BURST = 5; this.BNET_MSG_PER_SEC = 0.50;
    this.INTERACTIVE_BURST = 3; this.INTERACTIVE_PER_SEC = 1 / 30;
    this.LOW_TTL_UNICAST = 90; this.LOW_TTL_BCAST = 60;   // Wire.LOW_TTL_*
    this.PACK = P.pack != null ? !!P.pack : true;           // Wire.PACK
    this.RELAY_MAX_AGE = 480;                                // Sync.GUILD_RELAY_MAX_AGE
    this.VOTE_DEBOUNCE_SEC = 1.5;                            // Sync.VOTE_DEBOUNCE_SEC
    this.EPHEM_COALESCE_SEC = 1.0;                           // Sync.EPHEMERAL_COALESCE_SEC
    this.INSTALLED_RESERVE_RATIO = 0.70;                     // Store.INSTALLED_RESERVE_RATIO
    this.SOFT_QUOTA_PRESSURE = 0.80;                         // Store.SOFT_QUOTA_PRESSURE
    this.azText = P.azText != null ? !!P.azText : true;      // Wire.FEAT_AZTEXT (default true)
    this.allowGuildV2Upgrade = P.allowGuildV2Upgrade != null ? !!P.allowGuildV2Upgrade : true; // Sync.ALLOW_GUILD_V2_UPGRADE (default true)
    this._now = 0;

    const n = this.n = world.nAdopters;
    const f64 = (fill) => { const a = new Float64Array(n); if (fill !== undefined) a.fill(fill); return a; };
    this.nextGuild = f64(NaN); this.nextGroup = f64(NaN); this.nextFriends = f64(NaN);
    this.guildInt = f64(this.BG); this.groupInt = f64(this.BG);
    this.guildIntAt = f64(0); this.groupIntAt = f64(0);
    this.lastProbe = f64(-999); this.probeInt = f64(120);
    this.dirtyAt = f64(NaN); this.dirtyFrom = new Int8Array(n); this.dirtyPeer = new Int32Array(n).fill(-1);
    this.dirtyGRelay = new Uint8Array(n); this.dirtyNeedG = new Uint8Array(n); this.dirtyUni = new Uint8Array(n);
    this.dirtyItem = new Int32Array(n).fill(-1);
    this.dirtyPD1 = new Int32Array(n); this.dirtyPD2 = new Int32Array(n);
    this.lastDirtySent = f64(-999);
    this.tokens = f64(this.BURST); this.tokLast = f64(NaN);
    this.tokBc = f64(this.MSG_BURST); this.tokWh = f64(this.MSG_BURST);
    this.tokBn = f64(this.BNET_MSG_BURST);
    this.whTargets = new Array(n).fill(null);   // slot -> flat [peer0, at0, peer1, at1, ...] (rolling 60 s)
    this.whMinAt = f64(Infinity);
    this.minLowExp = f64(Infinity);
    this.qBnet = new Int32Array(n);
    this.qWh = new Int32Array(n);
    this.qBc = new Int32Array(n);
    this.certGuild = f64(-1e9); this.certGroup = f64(-1e9);
    this.lastRx = f64(-1e9);
    this.h1 = new Int32Array(n); this.h2 = new Int32Array(n);
    this.bSum = new Int32Array(n * 8); this.bCnt = new Int32Array(n * 8);
    this.envCount = new Int32Array(n);      // total envelopes in Store (all scopes)
    this.realmCount = new Int32Array(n);    // scope === 'realm' envelopes in Store
    this.gH1 = new Int32Array(n); this.gH2 = new Int32Array(n); this.guildCount = new Int32Array(n);
    this.nextGuildScope = f64(NaN); this.lastGuildScopeAnn = f64(-999);
    this.guildSlot = new Array(n).fill(null);
    this.peerGuildSyncAt = new Array(n).fill(null);
    this.guildAnnPeers = new Array(n).fill(null);
    this.guildHasV1 = new Uint8Array(n);
    this.guildPeerFeat = new Array(n).fill(null);
    this.friendEnvSent = new Array(n).fill(null);
    this.ownFriends = new Array(n).fill(null);
    this.lastVoteOut = new Array(n).fill(null);
    this.pendVoteOut = new Array(n).fill(null);
    this.ephemLast = new Array(n).fill(null);
    this.ephemPend = new Array(n).fill(null);
    this.ephemSeq = new Int32Array(n);
    this.groupEpoch = new Int32Array(n);
    this.lastGroupOf = new Int32Array(n).fill(-1);
    this.itemGroupEpoch = new Array(n).fill(null);
    this.nodeTargetApp = new Array(n).fill(null);
    this.appEnvCnt = new Array(n).fill(null);
    this.realmParts = new Array(n).fill(null);
    this.guildParts = new Array(n).fill(null);
    this.annD1 = new Int32Array(n); this.annD2 = new Int32Array(n); this.annHas = new Uint8Array(n); this.annCnt = new Int32Array(n);
    this.annBD1 = new Int32Array(n); this.annBD2 = new Int32Array(n); this.annBHas = new Uint8Array(n);
    this.annBSum = new Int32Array(n * 8); this.annBCnt = new Int32Array(n * 8);
    this.catchUpUntil = f64(NaN);          // newcomer catch-up latched until (621840d)
    this.catchUpMax = f64(NaN);            // hard 90 s ceiling on one catch-up lease window
    this.serving = new Array(n).fill(null); // slot -> Map peer -> { startedAt, untilAt }: peers serving our catch-up
    this.chosen = new Array(n).fill(null);  // slot -> Set of peers chosen during the catch-up window
    this.relay = new Array(n).fill(null);   // slot -> Map item -> due time: pending echo-cancelled guild relays
    this.relayCert = new Array(n).fill(null); // slot -> Map author -> last K sent on GUILD by the guild relay
    this.fu = new Array(n).fill(null);     // slot -> Map peer -> pending follow-up request (Sync peerFollowUp)
    this.syncRecent = new Array(n).fill(null); // slot -> Map peer -> syncAt (for MAX_INFLIGHT_SYNC)
    this.cursor = new Int32Array(n);
    this.ovCursor = new Int32Array(n);
    this.unpSent = new Int32Array(n);
    this.q = new Array(n).fill(null);
    this.intBuckets = new Array(n).fill(null);
    this.itemFrom = new Array(n).fill(null);
    this.qk = new Array(n).fill(null); this.qk2 = new Array(n).fill(null);
    this.qn = new Int32Array(n);
    this.isActive = new Uint8Array(n); this.active = [];
    this.pendDefer = new Set();
    this.contacts = new Array(n).fill(null);
    this.slots = new Array(n).fill(null);
    this.pendCert = new Array(n).fill(null);
    this.gone = new Array(n).fill(null);     // slot -> Set of superseded vote versions (held, not in the store)
    this.rej = new Array(n).fill(null);      // slot -> Map item -> expiry: the negative cache
    this.voteOlder = []; this.voteNewer = []; // item -> previous / next version of the same vote slot, or -1
    this.voteSlot = new Map();               // voter * 2^20 + target item -> newest version
    this.pend = [];
    this.notFound = [];
    this.nameLen = new Uint8Array(world.N);
    this.v2NameBits = new Uint16Array(world.N);
    this.pName = new Array(world.N);
    for (let i = 0; i < world.N; i++) {
      this.pName[i] = `P${i}`;
      const fn = `P${i} Realm${world.realm[i]}`;
      this.nameLen[i] = fn.length;   // Forever "First Last"
      this.v2NameBits[i] = AbstractEngine.v2NameBitsOf(fn);
    }
    this.gbrHash = new Uint8Array(n);
    for (let s = 0; s < n; s++) {
      const p = world.adPlayer[s];
      this.gbrHash[s] = AbstractEngine._strPairScore(`P${p} Realm${world.realm[p]}`, 'GBR') % 100;
    }
    this.bnetScores = new Array(n).fill(null);
    this.charScores = new Array(n).fill(null);
    // Rulesets (phase 3): a simulated realm is one scope (ruleset + region). Saved per client, so kept across relog:
    this.frn = new Array(n).fill(null);    // slot -> Map peer -> toldAt: Battle.net friends known to be on another scope
    this.itemLen = [];              // v1 wire payload length of envelope items
    this.itemTitleLen = [];         // raw title length for P
    this.itemBodyLen = [];          // raw body length for P/R
    this.itemRoot = [];             // for replies: root post item
    this.itemApp = [];              // app slug for P/R
    this.itemScope = [];            // 'realm' | 'guild' | 'group' | 'friends'
    this.itemExt = [];              // 1 if extended-field item (versionMix)
    this.itemVal = [];              // vote value (+1/-1)
    this.itemTarget = [];           // target post item for V
    this.hasGroupScoped = false;
    this.hasGuildScoped = false;
    this.hasFriendsScoped = false;
    this.hasMixed = !!(sc.versionMix && this.world.versionCohort);
    this.relayInstallersOnly = sc.relayPolicy === 'installers' && !!this.world.installedApps;
    this.authorItems = new Map();   // author player -> item indexes (Store's per-author quota)
    this.authorAll = new Map();     // author player -> every item it signed (Bloom author lookups)
    this.authorVotes = new Map();   // author player -> vote item indexes
    this.targetVotes = new Map();   // target item -> vote item indexes
    this._gcDirStamp = new Int32Array(world.N);
    this._gcDirVal = new Uint8Array(world.N);
    this._gcStamp = 0;
    this._gcAppIdMap = new Map([['__unscoped__', 0]]);
    this._gcAppStats = [{ uCnt: 0, uMinP: Infinity, uMinId: -1, dCnt: 0, dMinP: Infinity, dMinId: -1 }];
    this.MAX_ENVS = P.maxEnvs != null ? P.maxEnvs : 1500;
    this.GC_TARGET = P.gcTarget != null ? P.gcTarget : Math.floor(this.MAX_ENVS * 0.95);
    this.TTL_SECONDS = P.ttlSeconds != null ? P.ttlSeconds : 14 * 86400;
    this.QUOTA_UNVERIFIED = 20; this.QUOTA_VERIFIED = 80;
    this.QUOTA_UNVERIFIED_GLOBAL = 60; this.QUOTA_VERIFIED_GLOBAL = 240;
    this.QUOTA_UNATTACHED_V_UNVERIFIED = 20; this.QUOTA_UNATTACHED_V_VERIFIED = 40;
    this.guildStat = new Array(world.guilds.length).fill(null);
    this.ticksEvery = Math.max(1, Math.round(2.0 / sc.step));
    this.buckets = Array.from({ length: this.ticksEvery }, () => []);
    this.bucketOf = new Int32Array(n).fill(-1); this.bucketPos = new Int32Array(n);
    this.stepIdx = 0;
    this.st = { framesSent: 0, suppressedEcho: 0, accepted: 0, duplicate: 0, rejectedCached: 0, pendingCert: 0, sSent: 0, sSkippedCooldown: 0, sSkippedStale: 0, sFollowUpTried: 0, sFollowUpSent: 0, sDeferredTried: 0, sDeferredSent: 0, sShardWalkTried: 0, sShardWalkSent: 0, sServingRefused: 0, catchUps: 0, servingChosen: 0, beaconReplies: 0, guildRelayed: 0, guildRelayCancelled: 0, bloomFalsePositives: 0, dropped: 0, throttled: 0,
      unreachableDropped: 0, expired: 0, superseded: 0, packed: 0, sBeaconTried: 0, sBeaconSent: 0, sSlotTried: 0, sSlotSent: 0, sResponseSent: 0, sQueuedQG: 0, sQueuedQU: 0, sQueuedAG: 0, sQueuedAU: 0, sAnswered: 0, sAnswerEnvs: 0, sAnswerCerts: 0, rejectedQuota: 0, rejectedSoftQuota: 0, evicted: 0, rejectedSkew: 0, rejectedSchema: 0, ephemeralSent: 0, ephemeralRecv: 0 };
  }

  _rnd(s) {
    let t = (this.rs[s] = (this.rs[s] + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  // --------------------------------------------------- Wire-v2 / GCS helpers
  static v2NameBitsOf(name) {
    let bits = 0, wordStart = true;
    for (let i = 0; i < name.length; i++) {
      const c = name.charCodeAt(i);
      if (c >= 97 && c <= 122) { if (wordStart) bits += 5; bits += 5; wordStart = false; }
      else if (c >= 65 && c <= 90) { if (!wordStart) bits += 5; bits += 5; wordStart = false; }
      else if (c === 32) { bits += 5; wordStart = true; }
      else if (c >= 48 && c <= 57) { bits += 9; wordStart = false; }
      else { bits += 13; wordStart = false; }
    }
    return bits + 5; // SYM_END
  }

  static appTag(app) {
    if (!app || app === '__unscoped__') return 0;
    const st = STATIC_APP_TAG.get(app);
    if (st !== undefined) return st;
    let c = APP_TAG_CACHE.get(app);
    if (c !== undefined) return c;
    let h = 0x811c9dc5;
    for (let i = 0; i < app.length; i++) h = Math.imul(h ^ app.charCodeAt(i), 0x01000193) >>> 0;
    c = 6 + ((AbstractEngine.mix(h) >>> 0) % 250);
    APP_TAG_CACHE.set(app, c);
    return c;
  }

  static chooseGcsP(n) {
    const nn = Math.max(0, n | 0);
    const fpB = Math.pow(1 - Math.exp(-3 * nn / 1024), 3);
    const pTarget = fpB > 0 ? Math.ceil(-Math.log2(fpB)) : 15;
    const pBudget = Math.floor(1680 / Math.max(1, nn)) - 2;
    return Math.max(6, Math.min(15, Math.min(pTarget, pBudget)));
  }

  static gcsBitsBytes(n, P) {
    if (n <= 0) return 0;
    return Math.ceil((n * (P + 1) + Math.floor((n * n) / (n + 1))) / 8);
  }

  // ----------------------------------------------------------------- digest
  static mix(x) {
    x = Math.imul(x ^ (x >>> 16), 0x85ebca6b);
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
    return x ^ (x >>> 16);
  }
  static bucketWord(item) { return (AbstractEngine.mix(item * 2 + 1) >>> 0) % 65521; }

  _rememberTargetApp(s, tgt, app) {
    if (tgt < 0 || !app || app === '__unscoped__') return;
    let m = this.nodeTargetApp[s];
    if (!m) m = this.nodeTargetApp[s] = new Map();
    if (!m.has(tgt) && m.size >= 2000) m.delete(m.keys().next().value);
    m.set(tgt, app);
  }

  _knownTargetApp(s, r, tgt) {
    if (tgt < 0) return null;
    if (this._inStore(s, r, tgt)) return this.itemApp[tgt] || null;
    const m = this.nodeTargetApp[s];
    return m ? (m.get(tgt) || null) : null;
  }

  static _fnvStr(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) h = Math.imul(h ^ str.charCodeAt(i), 0x01000193) >>> 0;
    return h >>> 0;
  }

  _isCurrentGroupEnv(s, item) {
    const m = this.itemGroupEpoch[s];
    return !!m && m.get(item) === this.groupEpoch[s];
  }

  _bumpPart(partsArr, s, app, d1, sign) {
    const slug = app || '__unscoped__';
    const tag = AbstractEngine.appTag(slug);
    let pm = partsArr[s];
    if (!pm) pm = partsArr[s] = new Map();
    let rec = pm.get(tag);
    if (!rec) {
      if (sign <= 0) return;
      rec = { fp: 0, cnt: 0, slugs: new Map() };
      pm.set(tag, rec);
    }
    const sc = (rec.slugs.get(slug) || 0) + sign;
    if (sc <= 0) rec.slugs.delete(slug); else rec.slugs.set(slug, sc);
    rec.cnt += sign;
    if (rec.cnt <= 0) { pm.delete(tag); return; }
    rec.fp = (rec.fp + sign * (d1 & 0xffff)) & 0xffff;
    if (rec.fp === 0) rec.fp = 1;
  }

  _bumpAppCnt(s, app, sign) {
    const key = app || '__unscoped__';
    let am = this.appEnvCnt[s];
    if (!am) am = this.appEnvCnt[s] = new Map();
    const nv = (am.get(key) || 0) + sign;
    if (nv <= 0) am.delete(key);
    else am.set(key, nv);
  }

  // Store digest: strictly scope === 'realm' in h1/h2/bSum/bCnt/realmCount; scope === 'guild' in gH1/gH2/guildCount.
  _mixItem(s, item, sign = 1, appOverride = null) {
    const r = this.world.adPlayer[s];
    const app = appOverride || this._envApp(s, r, item);
    this._bumpAppCnt(s, app, sign);
    const sc = this.itemScope[item] || 'realm';
    const d1 = AbstractEngine.mix(item * 2 + 1), d2 = AbstractEngine.mix(item * 2654435761 + 97);
    if (sc === 'realm') {
      this.h1[s] = (this.h1[s] + sign * d1) | 0;
      this.h2[s] = (this.h2[s] + sign * d2) | 0;
      const bi = s * 8 + (AbstractEngine.shardByte(item) & 7);
      const bw = (d1 >>> 0) % 65521;
      this.bSum[bi] = (this.bSum[bi] + sign * bw + 65521) % 65521;
      this.bCnt[bi] += sign;
      this.realmCount[s] += sign;
      this._bumpPart(this.realmParts, s, app, d1, sign);
    } else if (sc === 'guild') {
      this.gH1[s] = (this.gH1[s] + sign * d1) | 0;
      this.gH2[s] = (this.gH2[s] + sign * d2) | 0;
      this.guildCount[s] += sign;
      this._bumpPart(this.guildParts, s, app, d1, sign);
    }
  }

  _rebindVotesForPost(s, r, postItem, app) {
    if (!app || app === '__unscoped__') return;
    const vt = this.targetVotes.get(postItem);
    if (!vt || !vt.length) return;
    const m = this.nodeTargetApp[s];
    if (m && m.get(postItem) === app) return; // already bound via targetApp hint
    for (let k = 0; k < vt.length; k++) {
      const v = vt[k];
      if (!this._inStore(s, r, v)) continue;
      this._bumpAppCnt(s, '__unscoped__', -1);
      this._bumpAppCnt(s, app, 1);
      const sc = this.itemScope[v] || 'realm';
      const d1 = AbstractEngine.mix(v * 2 + 1);
      if (sc === 'realm') { this._bumpPart(this.realmParts, s, '__unscoped__', d1, -1); this._bumpPart(this.realmParts, s, app, d1, 1); }
      else if (sc === 'guild') { this._bumpPart(this.guildParts, s, '__unscoped__', d1, -1); this._bumpPart(this.guildParts, s, app, d1, 1); }
    }
  }

  // --------------------------------------------------------------- contacts
  _rec(s, peer) {
    let m = this.contacts[s];
    if (!m) m = this.contacts[s] = new Map();
    let r = m.get(peer);
    if (!r) {
      r = { t: -Infinity, d1: 0, d2: 0, hasD: false, cnt: -1, ch: CH.WHISPER, off: 0, syncAt: -999, sd1: 0, sd2: 0, hasSd: false,
        stM1: 0, stM2: 0, stP1: 0, stP2: 0, stTries: 0, stUntil: 0, cursor: -1, brepAt: -999, bSentAt: -999, rx: 0, rxF: 0, lastIn: -999, certU: -1e9, kids: null,
        pbHas: false, pbD1: 0, pbD2: 0, pbSum: null, pbCnt: null, exHas: false, exD1: 0, exD2: 0,
        fbAt: NaN, fbMiss: 0, fbNext: -999, idleD1: 0, idleD2: 0, idleHas: false, idleStep: 0, idleAt: 0,
        feat: 1, isV1: false, holdsMyKey: false, iHoldKey: false, partsHas: false, partsD1: 0, partsD2: 0, parts: null,
        gHas: false, gD1: 0, gD2: 0 };
      m.set(peer, r);
    }
    return r;
  }
  _peek(s, peer) { const m = this.contacts[s]; return m ? m.get(peer) : undefined; }

  // Sync's peerCerts (fb309e0): the certs a peer demonstrably holds (it relayed the cert or an envelope signed
  // by it, its Bloom summary contains one, or we sent it), at most 256 per peer, per session.
  _notePeerCert(rec, author) {
    let k = rec.kids;
    if (!k) k = rec.kids = new Set();
    if (k.has(author)) return;
    if (k.size >= 256) k.clear();
    k.add(author);
  }
  _peerHasCert(rec, author) { return !!rec && !!rec.kids && rec.kids.has(author); }

  _guildStat(g) { return this.guildStat[g] || (this.guildStat[g] = new ChanStat()); }
  _chanStat(p, chan) {
    const w = this.world;
    if (chan === CH.GUILD) return w.guild[p] >= 0 ? this._guildStat(w.guild[p]) : null;
    if (chan !== CH.PARTY && chan !== CH.RAID) return null;
    const g = w.groups.get(w.groupOf[p]);
    if (!g) return null;
    return g.stat || (g.stat = new ChanStat());
  }
  // Sync's crowdSize (621840d): recent speakers (300 s) or, if more, the known online peers last heard on the
  // channel (600 s, at most MAX_PEERS = 120 rows in the peer table) - Trickle keeps a converged channel quiet,
  // so recent speakers alone undercount a large guild.
  _crowd(s, p, chan, now) {
    const st = this._chanStat(p, chan);
    if (!st) return 1;
    const login = this.world.loginAt[p];
    const since = Math.max(now - 300, login);
    let c = st.count(since, now);
    if (st.heard(s, since, now)) c--;
    const since18 = Math.max(now - 1800, login);
    let k = st.count(since18, now, 1800);
    if (st.heard(s, since18, now, 1800)) k--;
    return Math.max(1, c, Math.min(120, k));
  }
  // Y.RequestMissing: a W for an item that came in on GUILD or PARTY/RAID goes back on that channel, addressed.
  _want(rs, r, sp, e, chan) {
    if (chan === CH.GUILD && this.world.guild[r] >= 0) {
      e.c = CH.GUILD; e.to = -1; e.addr = sp; e.len += 1 + this.nameLen[sp];
      if (e.reqCert >= 0) { e.kT = K_WANT; e.kR = e.reqCert; } else { e.kT = K_WANT_ITEM; e.kR = e.reqItem; }
      return this._enqueue(rs, PRI_NORMAL, e);
    }
    if ((chan === CH.PARTY || chan === CH.RAID) && this.world.groupChan(r) === chan) {
      e.c = chan; e.to = -1; e.addr = sp; e.len += 1 + this.nameLen[sp];
      if (e.reqCert >= 0) { e.kT = K_WANT; e.kR = e.reqCert; } else { e.kT = K_WANT_ITEM; e.kR = e.reqItem; }
      return this._enqueue(rs, PRI_NORMAL, e);
    }
    return this._toPeer(rs, r, sp, e, PRI_NORMAL);
  }
  // Sync's E / K handlers count GUILD frames from a peer towards its batch while a follow-up with it is pending.
  _syncingOnGuild(rs, sp, chan) { return chan === CH.GUILD && !!this.fu[rs] && this.fu[rs].has(sp); }
  _guildHeard(p, f, now) {
    const w = this.world, g = w.guild[p];
    if (g < 0 || w.guild[f] !== g || !w.adopter[f]) return false;
    const st = this.guildStat[g];
    return !!st && st.heard(w.slot[f], Math.max(now - 300, w.loginAt[p]), now);
  }
  _isBnetPeer(p, peer) {
    const w = this.world;
    return w.realm[p] === w.realm[peer] && w.bnetFriends[p].includes(peer);
  }

  _qAdd(s, pri, e) {
    if (e.c === CH.BNET) this.qBnet[s]++;
    else if (e.c === CH.WHISPER) this.qWh[s]++;
    else this.qBc[s]++;
    if (pri === PRI_LOW) {
      const ttl = e.c === CH.WHISPER || e.c === CH.BNET ? this.LOW_TTL_UNICAST : this.LOW_TTL_BCAST;
      const exp = e.at + ttl;
      if (exp < this.minLowExp[s]) this.minLowExp[s] = exp;
    }
  }
  _qDel(s, e) {
    if (e.c === CH.BNET) this.qBnet[s]--;
    else if (e.c === CH.WHISPER) this.qWh[s]--;
    else this.qBc[s]--;
  }

  // ------------------------------------------------------------------- wire
  _baseQuantum(chatType) {
    const msgRate = chatType === CH.BNET ? this.BNET_MSG_PER_SEC : this.MSG_PER_SEC;
    return Math.max((250 + this.MSG_OVERHEAD) / this.RATE, 1 / msgRate);
  }
  _frameCost(bytesCharged, chatType, msgShare = 1) {
    const msgRate = chatType === CH.BNET ? this.BNET_MSG_PER_SEC : this.MSG_PER_SEC;
    return Math.max(bytesCharged / this.RATE, msgShare / msgRate);
  }
  _consumeInteractive(s, appSlug, now) {
    let ib = this.intBuckets[s];
    if (!ib) ib = this.intBuckets[s] = new Map();
    let rec = ib.get(appSlug);
    if (!rec) {
      rec = { tokens: this.INTERACTIVE_BURST, lastAt: now };
      ib.set(appSlug, rec);
    } else {
      const dt = Math.max(0, now - rec.lastAt);
      rec.lastAt = now;
      rec.tokens = Math.min(this.INTERACTIVE_BURST, rec.tokens + dt * this.INTERACTIVE_PER_SEC);
    }
    if (rec.tokens >= 1) { rec.tokens -= 1; return true; }
    return false;
  }
  _noteItemFrom(s, item, from) {
    let fm = this.itemFrom[s];
    if (!fm) fm = this.itemFrom[s] = new Map();
    if (!fm.has(item) && fm.size >= 2000) {
      const firstK = fm.keys().next().value;
      fm.delete(firstK);
    }
    fm.set(item, from);
  }
  _removeOrderItem(arr, cur, key) {
    const idx = arr.indexOf(key);
    if (idx < 0) return cur;
    arr.splice(idx, 1);
    if (arr.length === 0) return 0;
    if (idx < cur) return cur - 1;
    if (cur >= arr.length) return 0;
    return cur;
  }
  _drrRemove(s, Q, x, knownIdx = -1) {
    const arr = x._arr;
    if (arr) {
      if (knownIdx >= 0 && arr[knownIdx] === x) arr.splice(knownIdx, 1);
      else { const k = arr.indexOf(x); if (k >= 0) arr.splice(k, 1); }
    }
    this.qn[s]--;
    this._qDel(s, x);
    this._unkey(s, x);
    if (x._lane === 1) {
      const ch = x._child;
      if (ch) {
        ch.count--;
        if (!x._isInt) {
          const sl = x._sl, fr = x._fr;
          if (fr && fr.items.length === 0 && sl) {
            sl.byFrom.delete(fr.key);
            sl.fromCursor = this._removeOrderItem(sl.fromOrder, sl.fromCursor, fr.key);
          }
          if (sl) {
            sl.count--;
            if (sl.count === 0) {
              ch.slugs.delete(sl.key);
              ch.slugCursor = this._removeOrderItem(ch.slugOrder, ch.slugCursor, sl.key);
            }
          }
        }
        if (ch.count === 0) {
          Q.apps.delete(ch.key);
          Q.appCursor = this._removeOrderItem(Q.appOrder, Q.appCursor, ch.key);
        }
      }
    }
  }
  _visitDrrArrays(Q, fn, includeCtlHigh = true) {
    for (let p = includeCtlHigh ? PRI_HIGH : PRI_NORMAL; p <= PRI_LOW; p++) fn(Q.ctl[p]);
    for (let i = 0; i < Q.appOrder.length; i++) {
      const ch = Q.apps.get(Q.appOrder[i]);
      if (!ch) continue;
      fn(ch.intQ);
      for (let j = 0; j < ch.slugOrder.length; j++) {
        const sl = ch.slugs.get(ch.slugOrder[j]);
        if (!sl) continue;
        for (let k = 0; k < sl.fromOrder.length; k++) {
          const fr = sl.byFrom.get(sl.fromOrder[k]);
          if (fr) fn(fr.items);
        }
      }
    }
  }

  _enqueue(s, pri, e) {
    let Q = this.q[s];
    if (!Q) {
      Q = this.q[s] = {
        ctl: [[], [], []],
        ctlBucket: {
          lastAt: NaN,
          bytes: Math.min(this.BURST, Math.max(250 + this.MSG_OVERHEAD, 0.70 * this.BURST)),
          bcast: Math.max(1, 0.70 * this.MSG_BURST),
          whisper: Math.max(1, 0.70 * this.MSG_BURST),
          bnet: Math.max(1, 0.70 * this.BNET_MSG_BURST),
        },
        ctlFloor: { lastAt: NaN, bytes: 0, bcast: 0, whisper: 0, bnet: 0, starving: false },
        apps: new Map(),
        appOrder: [],
        appCursor: 0,
        seq: 0,
      };
    }
    if (e.kT) {
      // Dedup-key index (Wire's queuedByKey) plus a per-(key, channel) count for echo cancellation.
      let ks = this.qk[s];
      if (!ks) { ks = this.qk[s] = new Set(); this.qk2[s] = new Map(); }
      if (e.kT === K_ENV && e.item >= 0 && this.voteOlder[e.item] >= 0) {
        for (let v = this.voteOlder[e.item]; v >= 0; v = this.voteOlder[v]) {
          const vck = (v * 16 + K_ENV) * 8 + e.c, vfk = vck * 2097152 + (e.to + 1);
          if (!ks.has(vfk)) continue;
          let replaced = false;
          this._visitDrrArrays(Q, (arr) => {
            if (replaced) return;
            for (let k = 0; k < arr.length; k++) {
              const x = arr[k];
              if (x.kT === K_ENV && x.kR === v && x.c === e.c && x.to === e.to && x.sent === 0) {
                this._unkey(s, x);
                x.item = e.item; x.kR = e.kR; x.len = e.len;
                const nck = (e.kR * 16 + K_ENV) * 8 + e.c, nfk = nck * 2097152 + (e.to + 1);
                ks.add(nfk);
                const k2 = this.qk2[s];
                k2.set(nck, (k2.get(nck) || 0) + 1);
                this.st.superseded++;
                replaced = true;
                break;
              }
            }
          }, false);
          if (replaced) return true;
        }
      }
      const ck = (e.kR * 16 + e.kT) * 8 + e.c, fk = ck * 2097152 + (e.to + 1);
      if (ks.has(fk)) {
        if (e.tag === TAG.B) {
          for (let pri0 = 0; pri0 <= PRI_LOW; pri0++) {
            const arr = Q.ctl[pri0];
            for (let k = 0; k < arr.length; k++) {
              const old = arr[k];
              if (old.sent === 0 && old.kT === e.kT && old.kR === e.kR && old.c === e.c && old.to === e.to) {
                old.len = e.len; old.nf = 1;
                old.d1 = e.d1; old.d2 = e.d2; old.cnt = e.cnt;
                old.bSum = e.bSum; old.bCnt = e.bCnt;
                old.extBeacon = e.extBeacon; old.v1Only = e.v1Only; old.feat = e.feat;
                old.v2 = false; old.at = this._now;
                return true;
              }
            }
          }
        } else if (e.isEphem && e.ephemReplace) {
          let replacedEp = false;
          this._visitDrrArrays(Q, (arr) => {
            if (replacedEp) return;
            for (let k = 0; k < arr.length; k++) {
              const old = arr[k];
              if (old.sent === 0 && old.isEphem && old.kT === e.kT && old.kR === e.kR && old.c === e.c && old.to === e.to) {
                old.len = e.len; old.nf = 1;
                old.ephemBodyLen = e.ephemBodyLen;
                old.v2 = false; old.at = this._now;
                replacedEp = true;
                break;
              }
            }
          }, false);
          if (replacedEp) return true;
        }
        return true;
      }
      ks.add(fk);
      const k2 = this.qk2[s];
      k2.set(ck, (k2.get(ck) || 0) + 1);
    }
    if (e.tag === TAG.S) this.st[(e.kind === 'A' ? 'sQueuedA' : 'sQueuedQ') + (e.c === CH.GUILD ? 'G' : 'U')]++;
    const limit = 250;                       // Wire.MAX_FRAME (Battle.net frames too)
    e.nf = e.len <= limit ? 1 : Math.ceil(e.len / 215);
    e.sent = 0;
    e.at = this._now;                    // Wire entry.at (phase 3: LOW entries expire)
    e.pri = pri;
    e._seq = ++Q.seq;
    if ((e.item == null || e.item < 0) && !e.isEphem) {
      e._lane = 0;
      e._arr = Q.ctl[pri];
      Q.ctl[pri].push(e);
    } else {
      const p = this.world.adPlayer[s];
      const appSlug = e.isEphem ? (e.ephemApp || 'scrolls') : this._envApp(s, p, e.item);
      const isInstalled = appSlug !== '__unscoped__' && (!this.world.installedApps || this.world.installedApps[s].has(appSlug));
      const childKey = isInstalled ? appSlug : '__foreign__';
      const fromKey = e.isEphem ? -1 : (((e.c === CH.WHISPER || e.c === CH.BNET) && e.serve) ? -1 : (e.from != null ? e.from : -1));
      let ch = Q.apps.get(childKey);
      if (!ch) {
        ch = { key: childKey, weight: isInstalled ? 2 : 1, deficit: 0, isForeign: !isInstalled, intQ: [], slugs: new Map(), slugOrder: [], slugCursor: 0, count: 0 };
        Q.apps.set(childKey, ch);
        Q.appOrder.push(childKey);
      }
      const wantInt = e.isEphem ? !!e.ephemInt : !!e.intCand;
      const useInt = isInstalled && wantInt && this._consumeInteractive(s, appSlug, this._now);
      e._lane = 1;
      e._child = ch;
      e._isInt = useInt;
      ch.count++;
      if (useInt) {
        e._arr = ch.intQ;
        ch.intQ.push(e);
      } else {
        let sl = ch.slugs.get(appSlug);
        if (!sl) { sl = { key: appSlug, byFrom: new Map(), fromOrder: [], fromCursor: 0, count: 0 }; ch.slugs.set(appSlug, sl); ch.slugOrder.push(appSlug); }
        let fr = sl.byFrom.get(fromKey);
        if (!fr) { fr = { key: fromKey, items: [], deficit: 0 }; sl.byFrom.set(fromKey, fr); sl.fromOrder.push(fromKey); }
        sl.count++;
        e._sl = sl;
        e._fr = fr;
        e._arr = fr.items;
        fr.items.push(e);
      }
    }
    this.qn[s]++;
    this._qAdd(s, pri, e);
    if (!this.isActive[s]) { this.isActive[s] = 1; this.active.push(s); }
    return true;
  }

  _hasQueued(s, c, to, kT, kR) {
    const ks = this.qk[s];
    return !!ks && ks.has(((kR * 16 + kT) * 8 + c) * 2097152 + (to + 1));
  }

  _unkey(s, e) {
    if (!e.kT) return;
    const ck = (e.kR * 16 + e.kT) * 8 + e.c;
    this.qk[s].delete(ck * 2097152 + (e.to + 1));
    const k2 = this.qk2[s], c = k2.get(ck);
    if (c > 1) k2.set(ck, c - 1); else k2.delete(ck);
  }

  _cancelEcho(s, kT, kR, chan) {
    const Q = this.q[s];
    if (!Q || !this.qn[s]) return;
    const k2 = this.qk2[s];
    if (!k2 || !k2.has((kR * 16 + kT) * 8 + chan)) return;
    const hits = [];
    this._visitDrrArrays(Q, (arr) => {
      for (let k = 0; k < arr.length; k++) {
        const x = arr[k];
        if (x.kT === kT && x.kR === kR && x.sent === 0 && x.c === chan) hits.push(x);
      }
    }, true);
    for (let k = 0; k < hits.length; k++) {
      this._drrRemove(s, Q, hits[k]);
      this.st.suppressedEcho++;
    }
  }

  _isV1Only(s) {
    const coh = this.hasMixed ? this.world.versionCohort[s] : null;
    return !!(coh && coh.v1Only);
  }

  _localFeat(s) {
    if (this._isV1Only(s)) return 1;
    return 11 | (this.azText ? 32 : 0);
  }

  _isV2Dest(s, p, chan, to) {
    if (this._isV1Only(s)) return false;
    if (chan === CH.WHISPER || chan === CH.BNET) {
      if (to < 0) return false;
      const r = this._peek(s, to);
      return !!(r && !r.isV1 && (r.feat & 2));
    }
    if (chan === CH.GUILD) {
      if (!this.allowGuildV2Upgrade || this.guildHasV1[s]) return false;
      const g = this.world.guild[p];
      if (g < 0) return false;
      const gpf = this.guildPeerFeat[s];
      if (gpf) {
        for (const ft of gpf.values()) {
          if (!(ft & 2)) return false;
        }
      }
      return true;
    }
    return false;
  }

  _useGcsDest(s, p, chan, to) {
    if (!this._isV2Dest(s, p, chan, to)) return false;
    if (chan === CH.WHISPER || chan === CH.BNET) {
      const r = this._peek(s, to);
      return !!(r && (r.feat & 8));
    }
    return true;
  }

  _beacon(s) {
    const off = s * 8;
    const coh = this.hasMixed ? this.world.versionCohort[s] : null;
    const extBeacon = !!(coh && coh.extBeacon);
    const v1Only = !!(coh && coh.v1Only);
    const cnt = this.realmCount[s];
    return {
      tag: TAG.B,
      len: this.cal.B - (v1Only ? 1 : 0) + (cnt > 9 ? (cnt > 99 ? 2 : 1) : 0) + (extBeacon ? 3 : 0),
      d1: this.h1[s], d2: this.h2[s], cnt,
      bSum: this.bSum.slice(off, off + 8), bCnt: this.bCnt.slice(off, off + 8),
      extBeacon, v1Only, feat: this._localFeat(s), v2: false,
    };
  }

  _guildBeaconEntry(s) {
    const gCnt = this.guildCount[s];
    return {
      tag: TAG.C, isGBeacon: true,
      len: 14 + (gCnt > 9 ? (gCnt > 99 ? 2 : 1) : 0),
      gD1: this.gH1[s], gD2: this.gH2[s], gCnt,
      kT: K_GBEACON, kR: 0, c: CH.GUILD, to: -1,
    };
  }

  _matchingExclParts(s, peer, peerD1, peerD2) {
    const rec = this._peek(s, peer);
    if (!rec || !rec.partsHas || rec.partsD1 !== peerD1 || rec.partsD2 !== peerD2 || !rec.parts) return null;
    const myP = this.realmParts[s];
    if (!myP || myP.size === 0 || myP.size > 8 || rec.parts.size > 8) return null;
    let hasDiff = false;
    for (const [tag, me] of myP) {
      if (rec.parts.get(tag) !== me.fp) { hasDiff = true; break; }
    }
    if (!hasDiff) {
      for (const [tag, pfp] of rec.parts) {
        const me = myP.get(tag);
        if (!me || me.fp !== pfp) { hasDiff = true; break; }
      }
    }
    if (!hasDiff) return null;
    let excl = null;
    for (const [tag, me] of myP) {
      if (tag >= 1 && me.slugs && me.slugs.size === 1 && me.cnt >= 3 && me.fp > 0 && rec.parts.get(tag) === me.fp) {
        if (!excl) excl = new Map();
        excl.set(tag, me.fp);
        if (excl.size >= 8) break;
      }
    }
    return excl;
  }

  _cloneRealmParts(s) {
    const myP = this.realmParts[s];
    if (!myP || myP.size === 0 || myP.size > 8) return null;
    const out = new Map();
    for (const [tag, me] of myP) if (me.cnt > 0) out.set(tag, me.fp);
    return out.size ? out : null;
  }

  _v2ItemBytes(s, p, item, chan, st) {
    if (this.itemExt[item]) {
      const v1Len = this.itemLen[item];
      return { bytes: 1 + vlen(v1Len) + v1Len, hintApp: null }; // X_LEGACY fallback
    }
    const it = this.m.items[item], k = it.kind, author = it.author;
    const ts = it.t >= 0 ? Math.floor(it.t) : 0;
    const now = Math.floor(this._now);
    let I = 0;
    if (st.prevAuthor === author) I = 2;
    else if (st.ids.indexOf(author) >= 0) I = 3;
    else if (chan !== CH.BNET && p === author) I = 1;

    let tsBits = 21;
    if (st.prevAuthor >= 0 && st.prevTs === ts) tsBits = 0;
    else if (ts >= now - 600 && ts <= now + 60) tsBits = 10;
    else if (st.prevAuthor >= 0 && ts - st.prevTs >= -128 && ts - st.prevTs <= 127) tsBits = 8;

    let bits = 8 + (I === 3 ? 4 : 0) + tsBits + 2; // hdr + J + ts + scope
    let appVal = null;
    if (k === 'P' || k === 'R') appVal = this.itemApp[item] || 'scrolls';
    else appVal = this._knownTargetApp(s, p, this.itemTarget[item]);

    if (!appVal || appVal === '__unscoped__') {
      bits += 3; // acode = 6
    } else {
      const same = (st.prevApp !== null && st.prevApp === appVal) || (st.prevApp === null && appVal === 'scrolls');
      bits += 3;
      if (!same && !W_APPS.has(appVal)) bits += 8 * (1 + appVal.length);
      if (k === 'V' || k === 'D') bits += 1; // appSigned
    }

    let useAz = false;
    if (k === 'P') {
      useAz = this.azText && (this.itemTitleLen[item] + this.itemBodyLen[item]) >= 24;
      bits += 2 + 1 + 1 + 1 + (useAz ? 4 : 0);
    } else if (k === 'R') {
      useAz = this.azText && this.itemBodyLen[item] >= 24;
      bits += 1 + 1 + 1 + (useAz ? 4 : 0);
    } else if (k === 'V') {
      bits += 2;
    }
    if (I === 0) bits += this.v2NameBits[author];

    let bytes = ((bits + 7) >> 3) + (I <= 1 ? 24 : 0) + 32;
    if (k === 'P' || k === 'R') bytes += 1; // pow varint

    if (k === 'P') {
      if (useAz) {
        const cLen = Math.max(4, Math.round(0.40 * (this.itemTitleLen[item] + this.itemBodyLen[item])));
        bytes += vlen(cLen) + cLen;
      } else {
        const tLen = Math.round(this.cal.P_ratio * this.itemTitleLen[item]);
        const bLen = Math.round(this.cal.P_ratio * this.itemBodyLen[item]);
        bytes += vlen(tLen) + tLen + vlen(bLen) + bLen;
      }
    } else if (k === 'R') {
      bytes += 9; // root (parent == root in sim)
      const bLen = Math.round((useAz ? 0.50 : this.cal.R_ratio) * this.itemBodyLen[item]);
      bytes += vlen(bLen) + bLen;
    } else {
      bytes += 9; // target
    }

    st.prevAuthor = author;
    st.prevTs = ts;
    if (appVal && appVal !== '__unscoped__') st.prevApp = appVal;
    if (st.ids.indexOf(author) < 0 && st.ids.length < 16) st.ids.push(author);
    return { bytes, hintApp: (k === 'V' || k === 'D') ? appVal : null };
  }

  _materializeV2Raw(s, p, e, st, now, mutateEntry = false) {
    if (e.item != null && e.item >= 0) {
      const r = this._v2ItemBytes(s, p, e.item, e.c, st);
      if (mutateEntry) { e.v2 = true; e.v2HintApp = r.hintApp; }
      return r.bytes;
    }
    if (e.tag === TAG.B) {
      const cnt = this.realmCount[s];
      const rec = e.to >= 0 ? this._peek(s, e.to) : null;
      const needFull = e.c === CH.GUILD ? true : !(rec && rec.holdsMyKey);
      const pm = this.realmParts[s];
      const nTags = pm ? Math.min(8, pm.size) : 0;
      const hasRest = pm ? pm.size > 8 : false;
      const hasGuild = e.c === CH.GUILD && this.guildCount[s] > 0;
      let body = 10 + (cnt > 0 ? 26 : 0) + (needFull ? 24 : 0) + 1;
      if (cnt > 0 || hasGuild) {
        body += 1 + 3 * nTags + (hasRest ? 2 : 0);
        if (hasGuild) {
          const gm = this.guildParts[s], ng = gm ? Math.min(8, gm.size) : 0;
          body += 8 + vlen(this.guildCount[s]) + 1 + 3 * ng + (gm && gm.size > 8 ? 2 : 0);
        }
      }
      if (mutateEntry) {
        const off = s * 8;
        e.d1 = this.h1[s]; e.d2 = this.h2[s]; e.cnt = cnt;
        e.bSum = this.bSum.slice(off, off + 8); e.bCnt = this.bCnt.slice(off, off + 8);
        e.v2 = true; e.v1Only = false; e.feat = this._localFeat(s);
        e.holdKey = !!(rec && rec.iHoldKey);
        e.parts = this._cloneRealmParts(s);
        if (hasGuild) { e.gD1 = this.gH1[s]; e.gD2 = this.gH2[s]; e.gCnt = this.guildCount[s]; }
      }
      return 1 + vlen(body) + body;
    }
    if (e.isGSync) {
      if (!this._useGcsDest(s, p, CH.GUILD, e.addr)) {
        return 1 + vlen(e.len) + e.len;
      }
      const { snap, n } = this._guildSnapshot(s, now, e.sIdx, e.bits);
      const nn = Math.min(255, n);
      let P = AbstractEngine.chooseGcsP(nn);
      let bitsBytes = AbstractEngine.gcsBitsBytes(nn, P);
      while (P > 6 && bitsBytes > 215) { P--; bitsBytes = AbstractEngine.gcsBitsBytes(nn, P); }
      const body = 2 + 8 + 2 + 1 + 3 + bitsBytes;
      if (mutateEntry) {
        e.gD1 = this.gH1[s]; e.gD2 = this.gH2[s]; e.gCnt = this.guildCount[s];
        e.snap = snap; e.n = nn;
        e.v2 = true; e.gcs = true; e.gcsP = P;
      }
      return 1 + vlen(body) + body;
    }
    if (e.tag === TAG.S) {
      const targetPeer = e.c === CH.GUILD ? e.addr : e.to;
      if (!this._useGcsDest(s, p, e.c, targetPeer)) {
        return 1 + vlen(e.len) + e.len;
      }
      const excl = (e.allowExcl && e.kind === 'Q' && targetPeer >= 0)
        ? this._matchingExclParts(s, targetPeer, e.peerD1, e.peerD2) : null;
      const { snap, n } = this._snapshot(s, now, e.sIdx, e.bits, excl, true);
      const nn = Math.min(255, n);
      let P = AbstractEngine.chooseGcsP(nn);
      let bitsBytes = AbstractEngine.gcsBitsBytes(nn, P);
      while (P > 6 && bitsBytes > 215) { P--; bitsBytes = AbstractEngine.gcsBitsBytes(nn, P); }
      const nExcl = excl ? excl.size : 0;
      const hasAddr = e.c === CH.GUILD;
      const body = 2 + 8 + 2 + 3 + 1 + (hasAddr ? 3 : 0) + (nExcl > 0 ? 1 + 3 * nExcl : 0) + bitsBytes;
      if (mutateEntry) {
        const mod = 1 << e.bits, off = s * 8;
        let sSum = 0, sCnt = 0;
        if (mod <= 8) {
          for (let b = 0; b < 8; b++) if (mod === 1 || (b % mod) === e.sIdx) { sSum = (sSum + this.bSum[off + b]) % 65521; sCnt += this.bCnt[off + b]; }
        } else {
          sSum = e.sSum; sCnt = e.sCnt;
        }
        e.d1 = this.h1[s]; e.d2 = this.h2[s]; e.cnt = this.realmCount[s];
        e.snap = snap; e.n = nn; e.sSum = sSum; e.sCnt = sCnt & 255;
        e.v2 = true; e.gcs = true; e.gcsP = P; e.exclParts = excl;
      }
      return 1 + vlen(body) + body;
    }
    if (e.tag === TAG.W) {
      const hasAddr = e.c === CH.GUILD;
      const body = 1 + (hasAddr ? 3 : 0) + 4;
      if (mutateEntry) e.v2 = true;
      return 1 + 1 + body;
    }
    if (e.isEphem) {
      const body = 1 + 1 + e.ephemBodyLen;
      if (mutateEntry) e.v2 = true;
      return 1 + vlen(body) + body;
    }
    return 1 + vlen(e.len) + e.len;
  }

  _toPeer(s, p, peer, e, pri) {
    e.c = this._isBnetPeer(p, peer) ? CH.BNET : CH.WHISPER;
    e.to = peer;
    return this._enqueue(s, pri, e);
  }

  _pickBestInArr(s, arr, inst, now) {
    const lim = Math.min(arr.length, 128);
    let fbK = -1;
    for (let k = 0; k < lim; k++) {
      const x = arr[k];
      if (this._msgOk(s, x, inst)) {
        if (x.sent > 0) return k;
        if (x.c !== CH.WHISPER && x.c !== CH.BNET) {
          if (!(inst && fbK >= 0 && arr[fbK].c === CH.WHISPER && now - arr[fbK].at >= 15)) return k;
        } else if (fbK < 0) fbK = k;
      }
    }
    return fbK;
  }

  _ctlBudgetOk(cb, x, bytesCharged, inst) {
    if (cb.bytes < bytesCharged) return false;
    if (x.c === CH.BNET) return cb.bnet >= 1;
    if (x.c === CH.WHISPER) return cb.whisper >= 1 && (!inst || cb.bcast >= 1);
    return cb.bcast >= 1;
  }

  _ctlWithinCap(Q, x, bytesCharged, inst) {
    return this._ctlBudgetOk(Q.ctlBucket, x, bytesCharged, inst);
  }

  _ctlFloorOk(Q, x, bytesCharged, inst) {
    return this._ctlBudgetOk(Q.ctlFloor, x, bytesCharged, inst);
  }

  _spendCtlBudget(Q, x, bytesCharged, inst, msgShare = 1) {
    const cb = Q.ctlBucket, cf = Q.ctlFloor;
    cb.bytes = Math.max(0, cb.bytes - bytesCharged);
    cf.bytes = Math.max(0, cf.bytes - bytesCharged);
    if (x.c === CH.BNET) {
      cb.bnet = Math.max(0, cb.bnet - msgShare);
      cf.bnet = Math.max(0, cf.bnet - msgShare);
    } else if (x.c === CH.WHISPER) {
      cb.whisper = Math.max(0, cb.whisper - msgShare);
      cf.whisper = Math.max(0, cf.whisper - msgShare);
      if (inst) {
        cb.bcast = Math.max(0, cb.bcast - msgShare);
        cf.bcast = Math.max(0, cf.bcast - msgShare);
      }
    } else {
      cb.bcast = Math.max(0, cb.bcast - msgShare);
      cf.bcast = Math.max(0, cf.bcast - msgShare);
    }
  }

  _hasEligibleApp(s, Q, inst) {
    let intPri = 99, intSeq = Infinity;
    for (let i = 0; i < Q.appOrder.length; i++) {
      const ch = Q.apps.get(Q.appOrder[i]);
      if (!ch || ch.isForeign || ch.intQ.length === 0) continue;
      for (let m = 0; m < Math.min(ch.intQ.length, 128); m++) {
        const it = ch.intQ[m];
        if (this._msgOk(s, it, inst) && (it.pri < intPri || (it.pri === intPri && it._seq < intSeq))) {
          intPri = it.pri;
          intSeq = it._seq;
        }
      }
    }
    if (intSeq < Infinity) return { work: true, isInt: true, pri: intPri, seq: intSeq };
    let bestPri = 99, bestSeq = Infinity;
    for (let i = 0; i < Q.appOrder.length; i++) {
      const ch = Q.apps.get(Q.appOrder[i]);
      if (!ch) continue;
      for (let j = 0; j < ch.slugOrder.length; j++) {
        const sl = ch.slugs.get(ch.slugOrder[j]);
        if (!sl) continue;
        for (let k = 0; k < sl.fromOrder.length; k++) {
          const fr = sl.byFrom.get(sl.fromOrder[k]);
          if (fr) {
            for (let m = 0; m < Math.min(fr.items.length, 128); m++) {
              const it = fr.items[m];
              if (this._msgOk(s, it, inst) && (it.pri < bestPri || (it.pri === bestPri && it._seq < bestSeq))) {
                bestPri = it.pri;
                bestSeq = it._seq;
              }
            }
          }
        }
      }
    }
    return bestSeq < Infinity ? { work: true, isInt: false, pri: bestPri, seq: bestSeq } : { work: false, isInt: false, pri: 99, seq: Infinity };
  }

  _pickAppsItem(s, Q, inst, now) {
    const nApps = Q.appOrder.length;
    if (nApps === 0) return null;
    const startCur = Q.appCursor < nApps ? Q.appCursor : 0;

    // Tier 1: M3 interactive FIFO across installed apps (RR)
    for (let step = 0; step < nApps; step++) {
      const idx = (startCur + step) % nApps;
      const ch = Q.apps.get(Q.appOrder[idx]);
      if (ch && !ch.isForeign && ch.intQ.length > 0) {
        const k = this._pickBestInArr(s, ch.intQ, inst, now);
        if (k >= 0) {
          return { lane: 1, isInt: true, child: ch, childIdx: idx, arr: ch.intQ, arrIdx: k, head: ch.intQ[k], nextAppCursor: (idx + 1) % nApps };
        }
      }
    }

    // Tier 2: M1/M2 weighted DRR across bulk queues
    const savedChDef = new Map(), savedFromDef = new Map();
    const savedAppCur = startCur;
    let cur = startCur;
    const maxRounds = 16 * nApps;
    for (let r = 0; r < maxRounds; r++) {
      const ch = Q.apps.get(Q.appOrder[cur]);
      let firstChat = -1;
      if (ch) {
        for (let j = 0; j < ch.slugOrder.length && firstChat < 0; j++) {
          const sl = ch.slugs.get(ch.slugOrder[j]);
          if (!sl) continue;
          for (let k = 0; k < sl.fromOrder.length && firstChat < 0; k++) {
            const fr = sl.byFrom.get(sl.fromOrder[k]);
            if (fr) for (let m = 0; m < Math.min(fr.items.length, 128); m++) { if (this._msgOk(s, fr.items[m], inst)) { firstChat = fr.items[m].c; break; } }
          }
        }
      }
      if (ch && firstChat >= 0) {
        const qCh = this._baseQuantum(firstChat);
        if (ch.deficit <= 0) {
          if (!savedChDef.has(ch)) savedChDef.set(ch, ch.deficit);
          ch.deficit += ch.weight * qCh;
        }
        if (ch.deficit > 0) {
          const nSlugs = ch.slugOrder.length;
          const sc = ch.slugCursor < nSlugs ? ch.slugCursor : 0;
          for (let sStep = 0; sStep < nSlugs; sStep++) {
            const sIdx = (sc + sStep) % nSlugs;
            const sl = ch.slugs.get(ch.slugOrder[sIdx]);
            if (!sl) continue;
            const nFrom = sl.fromOrder.length;
            const fc = sl.fromCursor < nFrom ? sl.fromCursor : 0;
            for (let fStep = 0; fStep < 16 * nFrom; fStep++) {
              const fIdx = (fc + fStep) % nFrom;
              const fr = sl.byFrom.get(sl.fromOrder[fIdx]);
              if (fr && fr.items.length > 0) {
                const k = this._pickBestInArr(s, fr.items, inst, now);
                if (k >= 0) {
                  const it = fr.items[k];
                  const qFr = this._baseQuantum(it.c);
                  if (fr.deficit <= 0) {
                    if (!savedFromDef.has(fr)) savedFromDef.set(fr, fr.deficit);
                    fr.deficit += qFr;
                  }
                  if (fr.deficit > 0) {
                    return { lane: 1, isInt: false, child: ch, childIdx: cur, sl, slugIdx: sIdx, fr, fromIdx: fIdx, arr: fr.items, arrIdx: k, head: it, savedChDef, savedFromDef, savedAppCur };
                  }
                }
              }
            }
          }
        }
      }
      cur = (cur + 1) % nApps;
    }
    for (const [obj, v] of savedChDef) obj.deficit = v;
    for (const [obj, v] of savedFromDef) obj.deficit = v;
    return null;
  }

  _rollbackPick(Q, pick) {
    if (!pick) return;
    if (pick.savedChDef) for (const [obj, v] of pick.savedChDef) obj.deficit = v;
    if (pick.savedFromDef) for (const [obj, v] of pick.savedFromDef) obj.deficit = v;
    if (pick.savedAppCur != null) Q.appCursor = pick.savedAppCur;
  }

  _flush(s, now) {
    const Q = this.q[s];
    if (!Q) return;
    const p = this.world.adPlayer[s];
    const cb = Q.ctlBucket, cf = Q.ctlFloor;
    if (this.tokLast[s] === this.tokLast[s]) {
      const dt = Math.max(0, now - this.tokLast[s]);
      this.tokens[s] = Math.min(this.BURST, this.tokens[s] + dt * this.RATE);
      this.tokBc[s] = Math.min(this.MSG_BURST, this.tokBc[s] + dt * this.MSG_PER_SEC);
      this.tokWh[s] = Math.min(this.MSG_BURST, this.tokWh[s] + dt * this.MSG_PER_SEC);
      this.tokBn[s] = Math.min(this.BNET_MSG_BURST, this.tokBn[s] + dt * this.BNET_MSG_PER_SEC);
      const ctlByteCap = Math.min(this.BURST, Math.max(250 + this.MSG_OVERHEAD, 0.70 * this.BURST));
      cb.bytes = Math.min(ctlByteCap, cb.bytes + dt * 0.70 * this.RATE);
      cb.bcast = Math.min(Math.max(1, 0.70 * this.MSG_BURST), cb.bcast + dt * 0.70 * this.MSG_PER_SEC);
      cb.whisper = Math.min(Math.max(1, 0.70 * this.MSG_BURST), cb.whisper + dt * 0.70 * this.MSG_PER_SEC);
      cb.bnet = Math.min(Math.max(1, 0.70 * this.BNET_MSG_BURST), cb.bnet + dt * 0.70 * this.BNET_MSG_PER_SEC);
      if (!cf.starving || (Q.ctl[0].length + Q.ctl[1].length + Q.ctl[2].length === 0)) {
        cf.bytes = 0; cf.bcast = 0; cf.whisper = 0; cf.bnet = 0;
        cf.starving = false;
      } else {
        const ctlFloorByteCap = Math.min(this.BURST, Math.max(250 + this.MSG_OVERHEAD, 0.40 * this.BURST));
        cf.bytes = Math.min(ctlFloorByteCap, cf.bytes + dt * 0.40 * this.RATE);
        cf.bcast = Math.min(Math.max(1, 0.40 * this.MSG_BURST), cf.bcast + dt * 0.40 * this.MSG_PER_SEC);
        cf.whisper = Math.min(Math.max(1, 0.40 * this.MSG_BURST), cf.whisper + dt * 0.40 * this.MSG_PER_SEC);
        cf.bnet = Math.min(Math.max(1, 0.40 * this.BNET_MSG_BURST), cf.bnet + dt * 0.40 * this.BNET_MSG_PER_SEC);
      }
    }
    this.tokLast[s] = now;
    const wt = this.whTargets[s];
    if (wt && wt.length && now - this.whMinAt[s] >= 60) {
      let minAt = Infinity;
      for (let k = wt.length - 2; k >= 0; k -= 2) {
        const at = wt[k + 1];
        if (now - at >= 60) {
          const last = wt.length - 2;
          if (k !== last) { wt[k] = wt[last]; wt[k + 1] = wt[last + 1]; }
          wt.length = last;
        } else if (at < minAt) minAt = at;
      }
      this.whMinAt[s] = minAt;
    }
    // Wire's expireLow: unsent sync (PRI_LOW) entries that waited too long are stale.
    if (this.qn[s] > 0 && now > this.minLowExp[s]) {
      let minExp = Infinity;
      const hits = [];
      this._visitDrrArrays(Q, (arr) => {
        for (let k = 0; k < arr.length; k++) {
          const x = arr[k];
          if (x.pri !== PRI_LOW) continue;
          const ttl = x.c === CH.WHISPER || x.c === CH.BNET ? this.LOW_TTL_UNICAST : this.LOW_TTL_BCAST;
          const maxAge = x.sent === 0 ? ttl : Math.max(ttl, 90);
          const expAt = x.at + maxAge;
          if (now - x.at > maxAge) hits.push(x);
          else if (expAt < minExp) minExp = expAt;
        }
      }, true);
      for (let k = 0; k < hits.length; k++) {
        this._drrRemove(s, Q, hits[k]);
        this.st.expired++;
      }
      this.minLowExp[s] = minExp;
    }
    if (this.world.combat[p]) return;            // Wire: nothing goes out in lockdown, own posts included (phase 3)
    if (this.qn[s] === 0) return;
    const inst = !!this.world.instance[p];
    if ((this.qBnet[s] === 0 || this.tokBn[s] < 1) && (this.qBc[s] === 0 || this.tokBc[s] < 1) && (this.qWh[s] === 0 || this.tokWh[s] < 1 || (inst && this.tokBc[s] < 1))) return;
    let sent = 0;
    while (sent < 6) {
      let ctlArr = null, ctlIdx = -1;
      for (let pri = 0; pri <= PRI_LOW; pri++) {
        const k = this._pickBestInArr(s, Q.ctl[pri], inst, now);
        if (k >= 0) { ctlArr = Q.ctl[pri]; ctlIdx = k; break; }
      }
      const appInfo = this._hasEligibleApp(s, Q, inst);
      const appWork = appInfo.work;
      let pick = null;
      if (ctlArr) {
        const ctlHead = ctlArr[ctlIdx];
        let ctlFlen = ctlHead.nf === 1 ? ctlHead.len : (ctlHead.sent < ctlHead.nf - 1 ? 215 : ctlHead.len - 215 * (ctlHead.nf - 1)) + this.cal.chunkHeader;
        if (ctlHead.sent === 0 && this._isV2Dest(s, p, ctlHead.c, ctlHead.to)
          && (ctlHead.tag === TAG.B || ctlHead.tag === TAG.S || ctlHead.tag === TAG.W || ctlHead.isGBeacon || ctlHead.isGSync)) {
          ctlFlen = Math.min(ctlFlen, 64);
        }
        const capOk = this._ctlWithinCap(Q, ctlHead, ctlFlen + this.MSG_OVERHEAD, inst);
        const allowCtl = !appWork
          || (capOk
            && (ctlHead.pri < appInfo.pri
              || (ctlHead.pri === appInfo.pri && ctlHead._seq < appInfo.seq)
              || this._ctlFloorOk(Q, ctlHead, ctlFlen + this.MSG_OVERHEAD, inst)));
        if (allowCtl) {
          pick = { lane: 0, arr: ctlArr, arrIdx: ctlIdx, head: ctlHead };
        } else if (capOk && (now - ctlHead.at >= 1.5)) {
          cf.starving = true;
        }
      }
      if (!pick) pick = this._pickAppsItem(s, Q, inst, now);
      if (!pick && ctlArr && !appWork) pick = { lane: 0, arr: ctlArr, arrIdx: ctlIdx, head: ctlArr[ctlIdx] };
      if (!pick) return;
      const e = pick.head;
      if (e.c === CH.WHISPER && !this._reachable(s, p, e.to, now)) {
        this._rollbackPick(Q, pick);
        this._drrRemove(s, Q, e, pick.arrIdx);
        this.st.unreachableDropped++;
        continue;
      }
      const useV2 = !e.v1Chunked && (e.v2Chunked || (e.sent === 0 && this._isV2Dest(s, p, e.c, e.to)));
      let flen = 0, headPartLen = 0, extras = null, extrasLens = null, extrasSnaps = null, headSnap = null;
      const packLimit = Math.min(250, Math.floor(this.tokens[s] - this.MSG_OVERHEAD));

      if (!useV2) {
        if (e.nf > 1) e.v1Chunked = true;
        flen = e.nf === 1 ? e.len : (e.sent < e.nf - 1 ? 215 : e.len - 215 * (e.nf - 1)) + this.cal.chunkHeader;
        if (this.tokens[s] < flen + this.MSG_OVERHEAD) { this._rollbackPick(Q, pick); return; }
        headPartLen = flen;
        if (this.PACK && e.nf === 1 && e.sent === 0 && packLimit > flen) {
          let tot = 1 + e.len + 5;
          const tryPackArr = (arr) => {
            for (let k = 0; k < Math.min(arr.length, 128); k++) {
              const x = arr[k];
              if (x === e || x.nf !== 1 || x.sent !== 0 || x.c !== e.c || x.to !== e.to || tot + x.len + 5 > packLimit) continue;
              tot += x.len + 5;
              (extras || (extras = [])).push(x);
            }
          };
          const tryPackApps = (skipCh) => {
            for (let i = 0; i < Q.appOrder.length; i++) {
              const ch = Q.apps.get(Q.appOrder[i]);
              if (!ch || ch === skipCh) continue;
              tryPackArr(ch.intQ);
              for (let j = 0; j < ch.slugOrder.length; j++) {
                const sl = ch.slugs.get(ch.slugOrder[j]);
                if (sl) for (let k = 0; k < sl.fromOrder.length; k++) tryPackArr(sl.byFrom.get(sl.fromOrder[k]).items);
              }
            }
          };
          if (pick.lane === 0) {
            for (let pri = 0; pri <= PRI_LOW; pri++) tryPackArr(Q.ctl[pri]);
            if (e.c !== CH.BNET) tryPackApps(null);
          } else {
            const headCh = e._child;
            if (headCh) {
              tryPackArr(headCh.intQ);
              for (let j = 0; j < headCh.slugOrder.length; j++) {
                const sl = headCh.slugs.get(headCh.slugOrder[j]);
                if (sl) for (let k = 0; k < sl.fromOrder.length; k++) tryPackArr(sl.byFrom.get(sl.fromOrder[k]).items);
              }
            }
            tryPackApps(headCh);
            if (e.c !== CH.BNET) {
              for (let pri = 0; pri <= PRI_LOW; pri++) tryPackArr(Q.ctl[pri]);
            }
          }
          if (extras) {
            if (tot + this.MSG_OVERHEAD <= this.tokens[s]) flen = tot;
            else extras = null;
          }
        }
      } else {
        const collectV2Extras = (baseRawLen, st) => {
          const rawCap = Math.min(249, packLimit - 1);
          if (pick.lane === 0 || baseRawLen >= rawCap) return 0; // Wire.lua:3123 CONTROL head sends standalone
          let curRaw = baseRawLen;
          const tryAddV2 = (arr) => {
            for (let k = 0; k < Math.min(arr.length, 128); k++) {
              const x = arr[k];
              if (x === e || x.sent !== 0 || x.v2Chunked || x.v1Chunked || x.c !== e.c || x.to !== e.to || x.tag === TAG.K) continue;
              if (curRaw >= rawCap) break;
              const snapPrevA = st.prevAuthor, snapPrevTs = st.prevTs, snapPrevApp = st.prevApp, snapIdsN = st.ids.length;
              const bLen = this._materializeV2Raw(s, p, x, st, now, false);
              if (bLen > 0 && curRaw + bLen <= rawCap) {
                curRaw += bLen;
                (extras || (extras = [])).push(x);
                (extrasLens || (extrasLens = [])).push(bLen);
                (extrasSnaps || (extrasSnaps = [])).push({ prevAuthor: snapPrevA, prevTs: snapPrevTs, prevApp: snapPrevApp, ids: st.ids.slice(0, snapIdsN) });
              } else {
                st.prevAuthor = snapPrevA; st.prevTs = snapPrevTs; st.prevApp = snapPrevApp; st.ids.length = snapIdsN;
              }
            }
          };
          const headCh = e._child;
          if (headCh) {
            tryAddV2(headCh.intQ);
            for (let j = 0; j < headCh.slugOrder.length; j++) {
              const sl = headCh.slugs.get(headCh.slugOrder[j]);
              if (sl) for (let k = 0; k < sl.fromOrder.length; k++) tryAddV2(sl.byFrom.get(sl.fromOrder[k]).items);
            }
          }
          for (let pass = 0; pass < 2; pass++) {
            const wantForeign = pass === 1;
            for (let i = 0; i < Q.appOrder.length; i++) {
              const ch = Q.apps.get(Q.appOrder[i]);
              if (!ch || ch === headCh || ch.isForeign !== wantForeign) continue;
              tryAddV2(ch.intQ);
              for (let j = 0; j < ch.slugOrder.length; j++) {
                const sl = ch.slugs.get(ch.slugOrder[j]);
                if (sl) for (let k = 0; k < sl.fromOrder.length; k++) tryAddV2(sl.byFrom.get(sl.fromOrder[k]).items);
              }
            }
          }
          if (e.c !== CH.BNET) {
            for (let pri = 0; pri <= PRI_LOW; pri++) tryAddV2(Q.ctl[pri]);
          }
          return curRaw;
        };

        if (!e.v2Chunked) {
          const st = { prevAuthor: -1, prevTs: -1e9, prevApp: null, ids: [] };
          headSnap = { prevAuthor: -1, prevTs: -1e9, prevApp: null, ids: [] };
          const headRaw = this._materializeV2Raw(s, p, e, st, now, false);
          if (headRaw <= 249) {
            flen = headRaw + 1;
            if (this.tokens[s] < flen + this.MSG_OVERHEAD) { this._rollbackPick(Q, pick); return; }
            e.nf = 1;
            headPartLen = headRaw;
            if (this.PACK && packLimit > flen) {
              const packedRaw = collectV2Extras(headRaw, st);
              if (extras) {
                if (packedRaw + 1 + this.MSG_OVERHEAD <= this.tokens[s]) flen = packedRaw + 1;
                else { extras = null; extrasLens = null; extrasSnaps = null; }
              }
            }
          } else {
            const totChunks = Math.max(2, Math.ceil(headRaw / 246));
            const c1Len = 1 + 3 + 246;
            if (this.tokens[s] < c1Len + this.MSG_OVERHEAD) { this._rollbackPick(Q, pick); return; }
            e.v2Chunked = true;
            e.nf = totChunks;
            e.v2TailSlice = Math.max(1, headRaw - 246 * (totChunks - 1));
            flen = c1Len;
            headPartLen = c1Len - 1;
          }
        } else {
          const isLast = e.sent === e.nf - 1;
          const sliceLen = isLast ? e.v2TailSlice : 246;
          flen = 1 + 3 + sliceLen;
          if (this.tokens[s] < flen + this.MSG_OVERHEAD) { this._rollbackPick(Q, pick); return; }
          headPartLen = flen - 1;
          if (isLast && this.PACK) {
            const cpBytes = 1 + vlen(2 + sliceLen) + 2 + sliceLen;
            if (cpBytes + 2 <= packLimit) {
              const st = { prevAuthor: -1, prevTs: -1e9, prevApp: null, ids: [] };
              const packedRaw = collectV2Extras(cpBytes, st);
              if (extras) {
                if (packedRaw + 1 + this.MSG_OVERHEAD <= this.tokens[s]) { flen = packedRaw + 1; headPartLen = cpBytes; }
                else { extras = null; extrasLens = null; extrasSnaps = null; }
              }
            }
          }
        }
      }

      const cost = flen + this.MSG_OVERHEAD;
      if (this.tokens[s] < cost) { this._rollbackPick(Q, pick); return; }
      if (useV2) {
        if (headSnap) this._materializeV2Raw(s, p, e, headSnap, now, true);
        if (extras && extrasSnaps) {
          for (let k = 0; k < extras.length; k++) this._materializeV2Raw(s, p, extras[k], extrasSnaps[k], now, true);
        }
      }
      const res = this._rawSend(s, p, e, flen, now, extras);
      if (res === 2) {
        this._rollbackPick(Q, pick);
        this.tokens[s] = 0;
        if (e.c === CH.BNET) this.tokBn[s] = 0;
        this.st.throttled++;
        return;
      }
      this.tokens[s] -= cost;
      this._msgSpend(s, e, inst, now);
      sent++;
      const qBase = this._baseQuantum(e.c);
      let sumParts = headPartLen;
      if (extras) {
        for (let k = 0; k < extras.length; k++) sumParts += extrasLens ? extrasLens[k] : extras[k].len;
      }
      const overhead = (flen - sumParts) + this.MSG_OVERHEAD;
      const headBytes = extras ? (headPartLen + overhead * (headPartLen / sumParts)) : cost;
      const headShare = extras ? (headPartLen / sumParts) : 1;
      if (pick.lane === 0) {
        cf.starving = false;
        if (appWork) this._spendCtlBudget(Q, e, headBytes, inst, headShare);
      } else {
        const headCost = this._frameCost(headBytes, e.c, headShare);
        const ch = pick.child;
        if (pick.isInt) {
          ch.deficit = Math.max(-ch.weight * qBase, ch.deficit - headCost);
          Q.appCursor = pick.nextAppCursor;
        } else {
          ch.deficit -= headCost;
          pick.fr.deficit -= headCost;
          pick.sl.fromCursor = pick.fr.deficit <= 0 ? (pick.fromIdx + 1) % pick.sl.fromOrder.length : pick.fromIdx;
          ch.slugCursor = (pick.slugIdx + 1) % ch.slugOrder.length;
          Q.appCursor = ch.deficit <= 0 ? (pick.childIdx + 1) % Q.appOrder.length : pick.childIdx;
        }
      }
      if (extras) {
        for (let k = 0; k < extras.length; k++) {
          const x = extras[k];
          const xPartLen = extrasLens ? extrasLens[k] : x.len;
          const bytesX = xPartLen + overhead * (xPartLen / sumParts);
          const shareX = xPartLen / sumParts;
          if (x._lane === 0) {
            if (appWork) this._spendCtlBudget(Q, e, bytesX, inst, shareX);
          } else {
            const costX = this._frameCost(bytesX, e.c, shareX);
            const pch = x._child;
            if (pch) {
              if (x._isInt) pch.deficit = Math.max(-pch.weight * qBase, pch.deficit - costX);
              else { pch.deficit -= costX; if (x._fr) x._fr.deficit -= costX; }
            }
          }
        }
      }
      if (res === 1) {
        this._drrRemove(s, Q, e, pick.arrIdx);
        this.st.dropped++;
        continue;
      }
      this.st.framesSent++;
      if (++e.sent >= e.nf) this._drrRemove(s, Q, e, pick.arrIdx);
      if (extras) {
        this.st.packed += extras.length;
        for (let k = 0; k < extras.length; k++) {
          const x = extras[k];
          x.sent = x.nf;
          this._drrRemove(s, Q, x);
        }
      }
    }
  }

  _reachable(s, p, dest, now) {
    const w = this.world;
    if (!w.online[dest]) return false;
    const rec = this._peek(s, dest);
    if (rec && rec.off > now) return false;
    if (w.charFriends[p].includes(dest)) return true;
    if (w.guild[p] >= 0 && w.guild[dest] === w.guild[p]) return true;
    const g = w.groupOf[p];
    return g >= 0 && w.groupOf[dest] === g;
  }

  _canWhisperTarget(s, peer, now) {
    const wt = this.whTargets[s];
    if (!wt || !wt.length) return true;
    let has = false, minAt = Infinity;
    for (let k = wt.length - 2; k >= 0; k -= 2) {
      const at = wt[k + 1];
      if (now - at >= 60) {
        const last = wt.length - 2;
        if (k !== last) { wt[k] = wt[last]; wt[k + 1] = wt[last + 1]; }
        wt.length = last;
      } else {
        if (at < minAt) minAt = at;
        if (wt[k] === peer) has = true;
      }
    }
    this.whMinAt[s] = minAt;
    return has || (wt.length >> 1) < this.WH_TARGETS - 1;
  }

  _guildSyncPreferred(s, p, peer, now) {
    if (!this._guildHeard(p, peer, now)) return false;
    if (this._isBnetPeer(p, peer)) return false;
    if (!this._reachable(s, p, peer, now)) return true;
    const gCrowd = this._crowd(s, p, CH.GUILD, now);
    if (gCrowd > 4) return false;
    return !this._canWhisperTarget(s, peer, now);
  }

  // Wire.DropServeTo(PeerChannel(peer), serveTag): drop matching unsent serve entries queued for a peer.
  _dropServeTo(s, peer, serveTag = 0) {
    const Q = this.q[s];
    if (!Q || !this.qn[s]) return;
    const hits = [];
    this._visitDrrArrays(Q, (arr) => {
      for (let k = 0; k < arr.length; k++) {
        const x = arr[k];
        if (x.serve && (serveTag ? (x.serve === 1 || x.serve === serveTag) : (x.serve !== 777 && x.serve !== 888))
          && x.sent === 0 && x.to === peer && (x.c === CH.WHISPER || x.c === CH.BNET)) {
          hits.push(x);
        }
      }
    }, false);
    for (let k = 0; k < hits.length; k++) {
      this._drrRemove(s, Q, hits[k]);
      this.st.superseded++;
    }
  }

  // Wire's msgBudgetOk / spendMsgBudget.
  _msgOk(s, e, inst) {
    if (e.c === CH.BNET) return this.tokBn[s] >= 1;
    if (e.c === CH.WHISPER) {
      if (this.tokWh[s] < 1 || (inst && this.tokBc[s] < 1)) return false;
      const wt = this.whTargets[s];
      if (!wt || (wt.length >> 1) < this.WH_TARGETS) return true;
      for (let k = 0; k < wt.length; k += 2) if (wt[k] === e.to) return true;
      return false;
    }
    return this.tokBc[s] >= 1;
  }
  _msgSpend(s, e, inst, now) {
    if (e.c === CH.BNET) { this.tokBn[s] -= 1; return; }
    if (e.c === CH.WHISPER) {
      this.tokWh[s] -= 1;
      if (inst) this.tokBc[s] -= 1;
      let wt = this.whTargets[s];
      if (!wt) { this.whTargets[s] = [e.to, now]; this.whMinAt[s] = now; return; }
      let minAt = Infinity, found = false;
      for (let k = 0; k < wt.length; k += 2) {
        if (wt[k] === e.to) { wt[k + 1] = now; found = true; }
        if (wt[k + 1] < minAt) minAt = wt[k + 1];
      }
      if (!found) { wt.push(e.to, now); if (now < minAt) minAt = now; }
      this.whMinAt[s] = minAt;
      return;
    }
    this.tokBc[s] -= 1;
  }

  // Returns 0 = sent, 1 = refused for good (drop the entry), 2 = throttled (keep it, back off).
  // extras: entries packed into the same M frame (Wire.PACK); they are delivered and counted with e.
  _rawSend(s, p, e, flen, now, extras = null) {
    const w = this.world, m = this.m, L = this.limits;
    const tag = e.nf > 1 || extras ? TAG.C : e.tag;          // the Lua engine classifies M frames like C frames
    const last = e.sent === e.nf - 1;
    const all = extras ? [e, ...extras] : null;
    const clsOf = (x) => (x.kT === K_ENV ? m.itemCls[x.item] : (x.kT === K_CERT ? 3 : -1));
    const cls = clsOf(e);
    const each = (fn) => { if (all) for (const x of all) fn(x, clsOf(x)); else fn(e, cls); };
    if (e.c === CH.WHISPER) {
      const code = L.check(p, CH.WHISPER, now);
      if (code) return (code === 3 || code === 8) ? 2 : 1;
      const dest = e.to;
      let status = 0;
      if (!w.online[dest]) status = 1;
      else if (w.faction[dest] !== w.faction[p]) status = 3;
      else if (!w.adopter[dest]) status = 2;
      m.unicast(now, p, CH.WHISPER, tag, flen, dest, status);
      if (status === 0) { if (last) each((x, c) => { this.pend.push({ e: x, s, to: dest, aud: null, st: null }); if (c >= 0) m.itemTx(c, 1); }); return 0; }
      if (status === 2) { if (last) each((x, c) => { if (c >= 0) m.itemTx(c, 0); }); return 0; }
      this.notFound.push(s, dest);
      return L.p.offlineWhisperFails ? 1 : 0;
    }
    if (e.c === CH.BNET) {
      const dest = e.to;
      if (!w.online[dest]) { m.bnetRefused(); return 1; }
      const code = L.check(p, CH.BNET, now);
      if (code) return (code === 3 || code === 8) ? 2 : 1;
      const status = w.adopter[dest] ? 0 : 2;
      m.unicast(now, p, CH.BNET, tag, flen, dest, status);
      if (last) each((x, c) => { if (status === 0) this.pend.push({ e: x, s, to: dest, aud: null, st: null }); if (c >= 0) m.itemTx(c, status === 0 ? 1 : 0); });
      return 0;
    }
    const aud = w.audience(p, e.c);
    if (!aud) return 1;
    const code = L.check(p, e.c, now);
    if (code) return (code === 3 || code === 8) ? 2 : 1;
    m.broadcast(now, p, e.c, tag, flen, aud);
    if (last) { const a = aud.slice(), st = this._chanStat(p, e.c); each((x, c) => { this.pend.push({ e: x, s, to: -1, aud: a, st }); if (c >= 0) m.itemTx(c, aud.length - 1); }); }
    return 0;
  }

  // ----------------------------------------------------------- sync actions
  // shouldSendCert(certChanKey(chan, target, ourKid), ttl). On a broadcast channel the memo is also set by
  // hearing our cert there (621840d).
  _certMemo(s, chan, rec, ttl, now) {
    if (chan === CH.GUILD || chan === CH.PARTY || chan === CH.RAID) {
      const p = this.world.adPlayer[s];
      const own = chan === CH.GUILD ? this.certGuild[s] : this.certGroup[s];
      if (now - Math.max(own, this._chanCertHeard(p, chan, p, false)) < ttl) return false;
      if (chan === CH.GUILD) this.certGuild[s] = now; else this.certGroup[s] = now;
      return true;
    }
    if (now - rec.certU < ttl) return false;
    rec.certU = now;
    return true;
  }

  // When a listener on `chan` last heard `author`'s cert there (a K, or with withBeacon a beacon from the author
  // itself, which pins the key): Sync then counts the cert as sent on that channel. -1e9 if not since login.
  _chanCertHeard(p, chan, author, withBeacon) {
    const st = this._chanStat(p, chan);
    if (!st) return -1e9;
    const login = this.world.loginAt[p];
    let at = st.certK.get(author);
    let best = at !== undefined && at >= login ? at : -1e9;
    if (withBeacon) { at = st.certB.get(author); if (at !== undefined && at >= login && at > best) best = at; }
    return best;
  }
  // shouldSendCert(certChanKey("GUILD", nil, kid), 600) for another author's cert (the guild relay).
  _relayCertMemo(s, p, author, now) {
    let m = this.relayCert[s];
    if (!m) m = this.relayCert[s] = new Map();
    const own = m.has(author) ? m.get(author) : -1e9;
    if (now - Math.max(own, this._chanCertHeard(p, CH.GUILD, author, true)) < 600) return false;
    m.set(author, now);
    return true;
  }

  _envEntry(item) { return { tag: TAG[this.m.items[item].kind], len: this.itemLen[item], kT: K_ENV, kR: item, item }; }
  _certEntry(author) { return { tag: TAG.K, len: this.cal.K_base + this.nameLen[author], kT: K_CERT, kR: author, a: author }; }

  static _strPairScore(nA, nB) {
    const s = nB < nA ? `${nB}|${nA}` : `${nA}|${nB}`;
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = (h * 33 + s.charCodeAt(i)) % 1048573;
    return h;
  }
  static _pairScore(a, b, rA = 0, rB = 0) {
    return AbstractEngine._strPairScore(`P${a} Realm${rA}`, `P${b} Realm${rB}`);
  }

  _guildHeardSession(p, f) {
    const w = this.world, g = w.guild[p];
    return g >= 0 && w.guild[f] === g;
  }

  _selectBridges(s, p, now) {
    const w = this.world;
    const gCrowd = w.guild[p] >= 0 ? this._crowd(s, p, CH.GUILD, now) : 0;
    const kActive = gCrowd >= 15
      ? (this.gbrHash[s] < Math.floor(1050 / gCrowd) ? 1 : 0)
      : (gCrowd >= 10 ? 1 : (gCrowd >= 5 ? 2 : 3));
    if (kActive === 0) return { active: [], overflow: [], unpBNet: [], unpWh: [], kActive: 0, hasConfBNet: false };
    const confBNet = [], confWh = [], unpBNet = [], unpWh = [];
    const seen = new Set();

    const bn = w.bnetFriends[p];
    let bSc = this.bnetScores[s];
    if (!bSc && bn.length) {
      bSc = new Int32Array(bn.length);
      for (let k = 0; k < bn.length; k++) bSc[k] = AbstractEngine._pairScore(p, bn[k], w.realm[p], w.realm[bn[k]]);
      this.bnetScores[s] = bSc;
    }
    for (let k = 0; k < bn.length; k++) {
      const f = bn[k];
      if (!w.online[f] || this._isForeign(s, f)) continue;
      seen.add(f);
      if (this._guildHeardSession(p, f)) continue;
      const r = this._peek(s, f);
      const sc = bSc[k];
      if (r && r.t > -Infinity) {
        if (!(r.off > now)) confBNet.push({ f, c: CH.BNET, sc, cnt: this._knownCount(f, r) });
      } else {
        unpBNet.push({ f, c: CH.BNET, sc });
      }
    }

    const cfAll = w.charFriends[p];
    if (cfAll.length) {
      let cSc = this.charScores[s];
      if (!cSc) {
        cSc = new Int32Array(cfAll.length);
        for (let k = 0; k < cfAll.length; k++) cSc[k] = AbstractEngine._pairScore(p, cfAll[k], w.realm[p], w.realm[cfAll[k]]);
        this.charScores[s] = cSc;
      }
      const onlineIdx = [];
      for (let k = 0; k < cfAll.length; k++) if (w.online[cfAll[k]]) onlineIdx.push(k);
      const cfLen = onlineIdx.length;
      if (cfLen) {
        this.cursor[s] = (this.cursor[s] % cfLen) + 1;
        for (let k = 0; k < cfLen; k++) {
          const ci = onlineIdx[(this.cursor[s] + k - 1) % cfLen];
          const f = cfAll[ci];
          if (seen.has(f) || this._isForeign(s, f) || this._guildHeardSession(p, f)) continue;
          seen.add(f);
          const r = this._peek(s, f);
          const sc = cSc[ci];
          if (r && r.t > -Infinity) {
            if (!(r.off > now)) confWh.push({ f, c: CH.WHISPER, sc, cnt: this._knownCount(f, r) });
          } else {
            unpWh.push({ f, c: CH.WHISPER, sc });
          }
        }
      }
    }

    const myCnt = this.realmCount[s], pName = this.pName;
    const bySc = (a, b) => {
      const aCold = myCnt >= 20 && a.cnt === 0 ? 1 : 0;
      const bCold = myCnt >= 20 && b.cnt === 0 ? 1 : 0;
      return (aCold - bCold) || (a.sc - b.sc) || (pName[a.f] < pName[b.f] ? -1 : 1);
    };
    if (confBNet.length > 1) confBNet.sort(bySc);
    if (confWh.length > 1) confWh.sort(bySc);
    if (unpBNet.length > 1) unpBNet.sort(bySc);
    if (unpWh.length > 1) unpWh.sort(bySc);

    const active = [], overflow = [];
    let whStart = 0;
    if (confBNet.length) active.push(confBNet[0]);
    if (confWh.length && active.length < kActive) { active.push(confWh[0]); whStart = 1; }
    const rest = [];
    for (let i = 1; i < confBNet.length; i++) rest.push(confBNet[i]);
    for (let i = whStart; i < confWh.length; i++) rest.push(confWh[i]);
    if (rest.length > 1) rest.sort(bySc);
    for (let i = 0; i < rest.length; i++) {
      if (active.length < kActive) active.push(rest[i]);
      else overflow.push(rest[i]);
    }
    return { active, overflow, unpBNet, unpWh, kActive, hasConfBNet: confBNet.length > 0 };
  }

  _isFriendPeer(p, peer) {
    const w = this.world;
    return w.charFriends[p].includes(peer) || this._isBnetPeer(p, peer);
  }

  _collectOnlineFriends(s, p, maxCount, now) {
    const w = this.world, out = [], seen = new Set();
    const bn = w.bnetFriends[p];
    for (let k = 0; k < bn.length && out.length < maxCount; k++) {
      const f = bn[k];
      if (!w.online[f] || seen.has(f) || this._isForeign(s, f)) continue;
      seen.add(f);
      out.push({ f, c: CH.BNET });
    }
    const cf = w.charFriends[p];
    for (let k = 0; k < cf.length && out.length < maxCount; k++) {
      const f = cf[k];
      if (seen.has(f) || this._isForeign(s, f) || !this._reachable(s, p, f, now)) continue;
      seen.add(f);
      out.push({ f, c: CH.WHISPER });
    }
    return out;
  }

  _markFriendEnvSent(s, peer, item) {
    let fm = this.friendEnvSent[s];
    if (!fm) fm = this.friendEnvSent[s] = new Map();
    let set = fm.get(peer);
    if (!set) { set = new Set(); fm.set(peer, set); }
    else if (set.size >= 256 && !set.has(item)) set.clear();
    set.add(item);
  }

  _broadcastEnvelope(s, p, item, now, prevD1, prevD2) {
    this._noteItemFrom(s, item, -1);
    const w = this.world;
    const scope = this.itemScope[item] || 'realm';
    const sent = new Set();
    const push = (chan, to) => {
      const key = chan * 2097152 + (to + 1);
      if (sent.has(key)) return;
      sent.add(key);
      const e = this._envEntry(item); e.c = chan; e.to = to; e.from = -1; e.intCand = true;
      this._enqueue(s, PRI_HIGH, e);
    };
    if (scope === 'group') {
      const gc = w.groupChan(p);
      if (gc >= 0 && this._isCurrentGroupEnv(s, item)) push(gc, -1);
      return;
    }
    if (scope === 'guild') {
      if (w.guild[p] >= 0) push(CH.GUILD, -1);
      return;
    }
    if (scope === 'friends') {
      const friends = this._collectOnlineFriends(s, p, 25, now);
      for (let i = 0; i < friends.length; i++) {
        push(friends[i].c, friends[i].f);
        this._markFriendEnvSent(s, friends[i].f, item);
      }
      return;
    }
    if (w.guild[p] >= 0) push(CH.GUILD, -1);
    const gc = w.groupChan(p);
    if (gc >= 0) push(gc, -1);

    const login = w.loginAt[p];
    const { active, unpBNet, unpWh, kActive } = this._selectBridges(s, p, now);
    const pushCap = w.guild[p] >= 0 ? 1 : kActive;
    let pushed = 0;
    for (let i = 0; i < active.length && i < pushCap; i++) {
      const br = active[i];
      push(br.c, br.f);
      pushed++;
      const r = this._peek(s, br.f);
      if (r && r.hasD && r.d1 === prevD1 && r.d2 === prevD2 && r.t >= login) {
        r.d1 = this.h1[s]; r.d2 = this.h2[s]; r.cnt = this.realmCount[s];
      }
    }
    if (pushed < pushCap) {
      const peers = this._recentNonGuildPeers(s, p, now);
      for (let i = 0; i < peers.length && pushed < pushCap; i++) {
        const [f] = peers[i];
        if (this._isForeign(s, f) || this._guildHeardSession(p, f)) continue;
        const isBn = this._isBnetPeer(p, f) && w.online[f];
        if (!isBn && !this._reachable(s, p, f, now)) continue;
        push(isBn ? CH.BNET : CH.WHISPER, f);
        pushed++;
        const r = this._peek(s, f);
        if (r && r.hasD && r.d1 === prevD1 && r.d2 === prevD2 && r.t >= login) {
          r.d1 = this.h1[s]; r.d2 = this.h2[s]; r.cnt = this.realmCount[s];
        }
      }
    }
    if (pushed === 0) {
      const u = unpBNet[0] || unpWh[0];
      if (u) {
        const r = this._peek(s, u.f);
        if (!(r && r.fbAt === r.fbAt)) push(u.c, u.f);
      }
    }
  }

  _sendEphemeralEntry(s, p, scope, app, bodyLen, pri, now, ephemKey = '', isInt = false) {
    const w = this.world;
    const seq = ++this.ephemSeq[s];
    const hasKey = ephemKey !== '';
    const kR = hasKey ? ((AbstractEngine._fnvStr(`${scope}\0${app}\0${ephemKey}`) >>> 0) & 0x7ffff) : (seq & 0x7ffff);
    const v1Len = 7 + (seq >= 64 ? 2 : 1) + app.length + 1 + ephemKey.length + 1 + bodyLen;
    const emit = (chan, to) => {
      const e = {
        tag: TAG.C, isEphem: true, ephemScope: scope, ephemApp: app,
        ephemBodyLen: app.length + 1 + ephemKey.length + 1 + bodyLen,
        ephemInt: isInt, ephemReplace: hasKey,
        len: v1Len, c: chan, to, kT: K_EPHEM, kR,
      };
      this._enqueue(s, pri, e);
    };
    if (scope === 'guild') {
      if (w.guild[p] >= 0) { emit(CH.GUILD, -1); return true; }
      return false;
    }
    if (scope === 'group') {
      const gc = w.groupChan(p);
      if (gc >= 0) { emit(gc, -1); return true; }
      return false;
    }
    if (scope === 'friends') {
      const fr = this._collectOnlineFriends(s, p, 25, now);
      for (let i = 0; i < fr.length; i++) emit(fr[i].c, fr[i].f);
      return fr.length > 0;
    }
    let any = false;
    if (w.guild[p] >= 0) { emit(CH.GUILD, -1); any = true; }
    const gc = w.groupChan(p);
    if (gc >= 0) { emit(gc, -1); any = true; }
    const { active, kActive } = this._selectBridges(s, p, now);
    const cap = w.guild[p] >= 0 ? 1 : kActive;
    for (let i = 0; i < active.length && i < cap; i++) {
      emit(active[i].c, active[i].f);
      any = true;
    }
    return any;
  }

  sendEphemeral(actor, app, scope, payload, opts, t) {
    if (t !== undefined) this._now = t;
    const now = this._now, w = this.world;
    if (!w.online[actor]) return false;
    const s = w.slot[actor];
    const appSlug = app || 'scrolls';
    const sc = scope || 'realm';
    const payLen = typeof payload === 'string' ? payload.length : (payload | 0) || 4;
    if (payLen <= 0 || payLen > 180) return false;
    const ephemKey = (opts && typeof opts.key === 'string') ? opts.key : '';
    let lm = this.ephemLast[s];
    if (!lm) lm = this.ephemLast[s] = new Map();
    const rateKey = `${sc}:${appSlug}`;
    const lastAt = lm.get(rateKey);
    if (!w.combat[actor] && (lastAt === undefined || now - lastAt >= this.EPHEM_COALESCE_SEC)) {
      lm.set(rateKey, now);
      this.st.ephemeralSent++;
      const ok = this._sendEphemeralEntry(s, actor, sc, appSlug, payLen, PRI_HIGH, now, ephemKey, true);
      this._flush(s, now);
      return ok;
    }
    let pm = this.ephemPend[s];
    if (!pm) pm = this.ephemPend[s] = new Map();
    const slotKey = ephemKey ? `${sc}:${appSlug}:${ephemKey}` : `${sc}:${appSlug}:__seq_${++this.ephemSeq[s]}`;
    if (!pm.has(slotKey) && pm.size >= 32) {
      const fk = pm.keys().next().value;
      pm.delete(fk);
    }
    pm.set(slotKey, { sc, app: appSlug, ephemKey, payLen, due: (lastAt !== undefined ? lastAt : now) + this.EPHEM_COALESCE_SEC });
    this.pendDefer.add(s);
    return true;
  }

  _drainEphemAndVotes(s, p, now) {
    if (this.world.combat[p]) return;
    const pv = this.pendVoteOut[s];
    if (pv && pv.size) {
      for (const [target, rec] of pv) {
        if (now < rec.due) continue;
        pv.delete(target);
        if (!this._inStore(s, p, rec.item)) continue;
        let lv = this.lastVoteOut[s];
        if (!lv) lv = this.lastVoteOut[s] = new Map();
        lv.set(target, now);
        this._broadcastEnvelope(s, p, rec.item, now, rec.prevD1, rec.prevD2);
      }
    }
    const pm = this.ephemPend[s];
    if (pm && pm.size) {
      const byGroup = new Map();
      for (const [k, rec] of pm) {
        if (now < rec.due) continue;
        pm.delete(k);
        const gk = `${rec.sc}\0${rec.app}`;
        let g = byGroup.get(gk);
        if (!g) { g = { sc: rec.sc, app: rec.app, ephemKey: rec.ephemKey || '', totalLen: 0, count: 0 }; byGroup.set(gk, g); }
        if (g.totalLen + rec.payLen + 2 <= 180) {
          if (g.count > 0) g.ephemKey = '';
          g.totalLen += rec.payLen + (g.count > 0 ? 1 : 0);
          g.count++;
        }
      }
      for (const g of byGroup.values()) {
        let lm = this.ephemLast[s];
        if (!lm) lm = this.ephemLast[s] = new Map();
        lm.set(`${g.sc}:${g.app}`, now);
        this.st.ephemeralSent++;
        this._sendEphemeralEntry(s, p, g.sc, g.app, g.totalLen, PRI_LOW, now, g.count === 1 ? g.ephemKey : '', false);
      }
    }
  }

  _onlineCharFriends(p) {
    const w = this.world, a = w.charFriends[p], out = [];
    for (let k = 0; k < a.length; k++) if (w.online[a[k]]) out.push(a[k]);
    return out;
  }

  // Sync.Peers() restricted to what BroadcastEnvelope uses: online, last heard off-guild, newest first.
  _recentNonGuildPeers(s, p, now) {
    const w = this.world, out = [];
    const m = this.contacts[s];
    if (m) for (const [peer, r] of m) if (now - r.t <= 1800 && !(r.off > now)) out.push([peer, r.t, r.ch]);
    const add = (st, chan, since) => {
      if (!st) return;
      for (const [slot, at] of st.last) if (slot !== s && at >= since && now - at <= 1800) out.push([w.adPlayer[slot], at, chan]);
    };
    const gc = w.groupChan(p);
    if (gc >= 0) add(this._chanStat(p, gc), gc, w.loginAt[p]);
    out.sort((a, b) => b[1] - a[1]);
    return out;
  }

  _sendSyncSummary(s, p, peer, d1, d2, hasHint, now, cause, opts) {
    const ok = this._sendSyncSummary0(s, p, peer, d1, d2, hasHint, now, opts);
    this.st[cause + 'Tried']++;
    if (ok) this.st[cause + 'Sent']++;
    return ok;
  }

  // The peer digest Sync would use: the hint, else the last digest this node heard from the peer
  // (rdb.peers[peer].digest). Sets this.kd1 / this.kd2 and returns whether one is known.
  _knownDigest(s, peer, rec, hasHint, d1, d2) {
    if (hasHint) { this.kd1 = d1; this.kd2 = d2; return true; }
    if (rec && rec.hasD) { this.kd1 = rec.d1; this.kd2 = rec.d2; return true; }
    const w = this.world;
    if (w.adopter[peer] && this.annHas[w.slot[peer]]) { const ps = w.slot[peer]; this.kd1 = this.annD1[ps]; this.kd2 = this.annD2[ps]; return true; }
    return false;
  }
  _knownCount(peer, rec) {
    if (rec && rec.cnt >= 0) return rec.cnt;
    const w = this.world;
    return w.adopter[peer] ? this.annCnt[w.slot[peer]] : 0;
  }
  _fuMap(s) { return this.fu[s] || (this.fu[s] = new Map()); }
  _fuDel(s, peer) { const f = this.fu[s]; if (f) f.delete(peer); }
  _slotDel(s, peer) { const sl = this.slots[s]; if (sl) sl.delete(peer); }

  // Look up the peer's latest announced 8-bucket vector matching (k1, k2), setting this.pbS / this.pbC / this.pbOff.
  _knownBuckets(s, p, peer, rec, k1, k2) {
    if (rec && rec.pbHas && rec.pbD1 === k1 && rec.pbD2 === k2) {
      this.pbS = rec.pbSum; this.pbC = rec.pbCnt; this.pbOff = 0; return true;
    }
    const w = this.world;
    if (w.adopter[peer]) {
      const ps = w.slot[peer];
      if (this.annBHas[ps] && this.annBD1[ps] === k1 && this.annBD2[ps] === k2) {
        const login = w.loginAt[p];
        let heardB = w.guild[p] >= 0 && w.guild[peer] === w.guild[p] && this._chanCertHeard(p, CH.GUILD, peer, true) >= login;
        if (!heardB) {
          const gc = w.groupChan(p);
          if (gc >= 0 && w.groupOf[peer] === w.groupOf[p]) heardB = this._chanCertHeard(p, gc, peer, true) >= login;
        }
        if (heardB) { this.pbS = this.annBSum; this.pbC = this.annBCnt; this.pbOff = ps * 8; return true; }
      }
    }
    return false;
  }

  // Store.BucketDiffMask + Sync.pickDiffShard: sets this.pIdx, this.pDiff, this.pCanPull.
  _pickDiffShard(s, p, peer, rec, known, k1, k2, mod, cur, fixedIdx, now) {
    const start = cur % mod;
    if (!known || !this._knownBuckets(s, p, peer, rec, k1, k2)) {
      this.pIdx = fixedIdx != null ? fixedIdx % mod : start; this.pDiff = mod; this.pCanPull = false; return;
    }
    const ps = this.pbS, pc = this.pbC, poff = this.pbOff, moff = s * 8;
    let hasRej = false;
    const rc = this.rej[s];
    if (rc && rc.size) { for (const [it, exp] of rc) { if (exp <= now) rc.delete(it); else { hasRej = true; break; } } }
    let mask = 0, okPull = this.realmCount[s] > 0 && !hasRej, totPull = 0, totPush = 0;
    for (let b = 0; b < 8; b++) {
      const ms = this.bSum[moff + b], mc = this.bCnt[moff + b] & 255;
      const pSum = ps[poff + b], pCnt = pc[poff + b] & 255;
      if (ms !== pSum || mc !== pCnt) {
        mask |= 1 << b;
        if (okPull) {
          const dc = (pCnt - mc) & 255;
          if ((dc === 1 || dc === 2) && pSum !== ms) { totPull += dc; if (totPull > 6) okPull = false; }
          else if (dc === 255 && pSum !== ms) { totPush++; if (totPush > 6) okPull = false; }
          else okPull = false;
        }
      }
    }
    if (totPull === 0) okPull = false;
    this.pCanPull = okPull;
    if (mod <= 1 || mask === 0) {
      this.pIdx = fixedIdx != null ? fixedIdx % mod : start; this.pDiff = mod; return;
    }
    let shardMask = 0;
    for (let b = 0; b < 8; b++) {
      if (mask & (1 << b)) {
        shardMask |= 1 << (b % mod);
        if (mod === 16) shardMask |= 1 << ((b + 8) % mod);
      }
    }
    let numDiff = 0, picked = -1;
    for (let k = 0; k < mod; k++) {
      const sh = (start + k) % mod;
      if (shardMask & (1 << sh)) { numDiff++; if (picked < 0) picked = sh; }
    }
    if (numDiff === 0) { this.pIdx = fixedIdx != null ? fixedIdx % mod : start; this.pDiff = mod; return; }
    this.pIdx = fixedIdx != null ? fixedIdx % mod : picked;
    this.pDiff = numDiff;
  }

  // Store.ExactMissingForBuckets: 0-RTT / 1-RTT symmetric 8-cell IBLT solver; sets this.exPeerExtra.
  _exactMissing(rs, e, r = -1, sp = -1) {
    this.exPeerExtra = false;
    if (!e.bSum || !e.bCnt) return null;
    const sameGuild = r >= 0 && sp >= 0 && this.world.guild[r] >= 0 && this.world.guild[r] === this.world.guild[sp];
    const moff = rs * 8, ps = e.bSum, pc = e.bCnt;
    const need = new Int8Array(8), delta = new Int32Array(8);
    let total = 0, peerExtra = 0;
    for (let b = 0; b < 8; b++) {
      const ms = this.bSum[moff + b], mc = this.bCnt[moff + b] & 255;
      const pSum = ps[b], pCnt = pc[b] & 255;
      const dc = (mc - pCnt) & 255, ds = (ms - pSum + 65521) % 65521;
      if (dc === 0) { if (ds !== 0) return null; }
      else if (dc === 1 || dc === 2) { need[b] = dc; delta[b] = ds; total += dc; if (total > 8) return null; }
      else if (dc === 255 || dc === 254) { if (ds === 0) return null; peerExtra += 256 - dc; if (peerExtra > 6) return null; }
      else return null;
    }
    if (total === 0) return null;
    if (peerExtra > 0) {
      for (let b = 0; b < 8; b++) if (need[b] > 1) return null;
    }
    const m = this.m, W = m.W, base = rs * W, gone = this.gone[rs], picked = [];
    for (let b = 0; b < 8; b++) {
      const nb = need[b];
      if (!nb) continue;
      const mask = this._shardMask(3, b), ds = delta[b];
      if (nb === 1) {
        let hit = -1, matches = 0;
        for (let k = 0; k < W; k++) {
          let word = m.hold[base + k] & mask[k];
          while (word) {
            const bit = 31 - Math.clz32(word & -word); word &= word - 1;
            const it = (k << 5) + bit;
            if (m.itemCls[it] === 3 || (gone && gone.has(it))) continue;
            if ((this.itemScope[it] || 'realm') !== 'realm') continue;
            if (AbstractEngine.bucketWord(it) === ds) { hit = it; matches++; if (peerExtra === 0) break; }
          }
          if (peerExtra === 0 && hit >= 0) break;
        }
        if (hit < 0 || (peerExtra > 0 && matches !== 1)) return null;
        picked.push(hit);
      } else {
        const seen = new Map();
        let p1 = -1, p2 = -1;
        for (let k = 0; k < W && p1 < 0; k++) {
          let word = m.hold[base + k] & mask[k];
          while (word) {
            const bit = 31 - Math.clz32(word & -word); word &= word - 1;
            const it = (k << 5) + bit;
            if (m.itemCls[it] === 3 || (gone && gone.has(it))) continue;
            if ((this.itemScope[it] || 'realm') !== 'realm') continue;
            const bw = AbstractEngine.bucketWord(it), want = (ds - bw + 65521) % 65521;
            if (seen.has(want)) { p1 = seen.get(want); p2 = it; break; }
            seen.set(bw, it);
          }
        }
        if (p1 < 0) return null;
        picked.push(p1, p2);
      }
    }
    if (peerExtra === 0) {
      let c1 = this.h1[rs], c2 = this.h2[rs];
      for (let k = 0; k < picked.length; k++) {
        const it = picked[k];
        c1 = (c1 - AbstractEngine.mix(it * 2 + 1)) | 0;
        c2 = (c2 - AbstractEngine.mix(it * 2654435761 + 97)) | 0;
      }
      if (c1 !== e.d1 || c2 !== e.d2) return null;
    }
    this.exPeerExtra = peerExtra > 0;
    const items = m.items;
    picked.sort((a, b) => {
      const ka = items[a].kind === 'P' ? 3 : items[a].kind === 'R' ? 2 : 1;
      const kb = items[b].kind === 'P' ? 3 : items[b].kind === 'R' ? 2 : 1;
      return (kb - ka) || (items[b].t - items[a].t) || (a - b);
    });
    return picked;
  }

  // Y.SendSyncSummary (fef1fdd): per-peer interval 25 s when the peer's digest moved since our last request,
  // 90 s when it did not, FOLLOWUP s for a pagination follow-up, 0 when forced; a request that is too early
  // is deferred to a follow-up; a (my digest, peer digest) pair that already had its tries is left alone for
  // 300 s.
  _sendSyncSummary0(s, p, peer, d1, d2, hasHint, now, opts) {
    const rec = this._rec(s, peer);
    if (rec.off > now) { this._fuDel(s, peer); this._slotDel(s, peer); return false; }
    const known = this._knownDigest(s, peer, rec, hasHint, d1, d2), k1 = this.kd1, k2 = this.kd2;
    const m1 = this.h1[s], m2 = this.h2[s];
    if (known && k1 === m1 && k2 === m2) {
      if (this._isServing(s, peer)) this._clearCatchUp(s);
      this._fuDel(s, peer); this._slotDel(s, peer);
      return false;
    }
    const force = !!(opts && opts.force), isFollowUp = !!(opts && opts.followUp);
    const fu = this._fuMap(s);
    // Newcomer catch-up (621840d): while latched, at most MAX_SERVING_PEERS peers may serve us.
    this._pruneServing(s, now);
    const peerCount = this._knownCount(peer, rec), myCount = this.realmCount[s];
    if ((myCount === 0 && peerCount > 0) || peerCount - myCount >= this.CATCHUP_DIFF) this._latchCatchUp(s, now);
    if (this.catchUpUntil[s] === this.catchUpUntil[s]) {
      if (!this._acquireServing(s, peer, now, force)) {
        this._slotDel(s, peer);
        if (known && !fu.has(peer)) fu.set(peer, { due: now + (this.retryWait || 8.0), known, k1, k2, deferred: true });
        this.st.sServingRefused++;
        return false;
      }
    } else if (!force && !isFollowUp) {
      const sr = this.syncRecent[s];
      if (sr && sr.size) {
        let inFlight = 0;
        for (const [other, at] of sr) {
          if (now - at >= 10.0) { sr.delete(other); continue; }
          if (other === peer) continue;
          const or = this._peek(s, other);
          if (!or || (!(or.off > now) && !(or.hasD && or.d1 === m1 && or.d2 === m2))) inFlight++;
        }
        if (inFlight >= this.MAX_INFLIGHT) {
          this._slotDel(s, peer);
          if (known && !fu.has(peer)) fu.set(peer, { due: now + 5.0, known, k1, k2, deferred: true });
          return false;
        }
      }
    }
    const samePair = known && rec.stTries > 0 && rec.stM1 === m1 && rec.stM2 === m2 && rec.stP1 === k1 && rec.stP2 === k2;
    // Bloom shards (0a35465): every shard gets its own tries before a pair counts as stale.
    let minBits = opts && opts.minBits || 0;
    if (this.catchUpUntil[s] === this.catchUpUntil[s] && peerCount >= 36 && minBits < 1) minBits = 1;
    const bits = this._shardBits(s, minBits), mod = 1 << bits;
    if (!force && samePair && rec.stTries >= this.MAX_STALE_TRIES * mod && now < rec.stUntil) {
      this.st.sSkippedStale++;
      fu.delete(peer); this._slotDel(s, peer);
      return false;
    }
    const lastAt = rec.syncAt, moved = known && !(rec.hasSd && rec.sd1 === k1 && rec.sd2 === k2);
    const minWait = force ? 0 : isFollowUp ? this.FOLLOWUP : moved ? this.MIN_INTERVAL : this.COOL;
    if (now - lastAt < minWait) {
      if (moved && !fu.has(peer)) fu.set(peer, { due: lastAt + minWait, known, k1, k2, deferred: true });
      this.st.sSkippedCooldown++;
      return false;
    }
    if (rec.cursor < 0) {
      if (this.catchUpUntil[s] === this.catchUpUntil[s] && this.chosen[s]) {
        let ord = 0;
        for (const k of this.chosen[s]) if (k < peer) ord++;
        rec.cursor = Math.floor(ord * mod / 2) % mod;
      } else {
        rec.cursor = (AbstractEngine.mix(peer + 1) >>> 0) % mod;
      }
    }
    this._pickDiffShard(s, p, peer, rec, known, k1, k2, mod, rec.cursor, opts && opts.shardIdx, now);
    const sIdx = this.pIdx, numDiff = this.pDiff, canPull = this.pCanPull;
    if (!opts || (opts.shardIdx == null && !opts.sameShard)) rec.cursor = (sIdx + 1) % mod;
    rec.syncAt = now; rec.rx = 0; rec.rxF = 0;
    (this.syncRecent[s] || (this.syncRecent[s] = new Map())).set(peer, now);
    if (known) { rec.sd1 = k1; rec.sd2 = k2; rec.hasSd = true; }
    this._slotDel(s, peer);
    let curTries = 1;
    if (known) {
      if (!force && samePair) { rec.stTries++; curTries = rec.stTries; }
      else { rec.stM1 = m1; rec.stM2 = m2; rec.stP1 = k1; rec.stP2 = k2; rec.stTries = 1; }
      rec.stUntil = now + 300;
    } else if (force) rec.stTries = 0;
    const sKind = opts && opts.sKind === 'A' ? 'A' : 'Q';
    const viaG = this._guildSyncPreferred(s, p, peer, now);
    if (sKind === 'Q' && canPull && !viaG && !force && !isFollowUp && curTries === 1) {
      fu.delete(peer);
      rec.bSentAt = now;
      const b = this._beacon(s); b.kT = K_BREP; b.kR = peer;
      this.st.beaconReplies++;
      return this._toPeer(s, p, peer, b, PRI_LOW);
    }
    const maxRem = sKind === 'A' ? 0 : Math.max(0, numDiff - 1);
    const rem = opts && opts.rem != null ? Math.min(opts.rem, maxRem) : maxRem;
    const allowExcl = sKind === 'Q' && known && curTries === 1 && !(opts && opts.sameShard) && !force;
    const q = this._summary(s, peer, sKind, now, sIdx, bits, allowExcl, k1, k2);
    const qC = viaG ? CH.GUILD : (this._isBnetPeer(p, peer) ? CH.BNET : CH.WHISPER);
    const qTo = viaG ? -1 : peer;
    fu.set(peer, { due: now + this.FOLLOWUP, known, k1, k2, deferred: false, last: sIdx, bits, rem, sKind, qC, qTo, qKT: sKind === 'A' ? K_SYNC_A : K_SYNC, qKR: q.kR });
    if (sKind === 'A') this.st.sResponseSent++; else this.st.sSent++;
    // Phase 3: a guildmate heard on GUILD in the last 300 s is asked on GUILD (summary addressed to it).
    if (viaG) { q.c = CH.GUILD; q.to = -1; q.addr = peer; q.len += 1 + this.nameLen[peer]; return this._enqueue(s, PRI_LOW, q); }
    return this._toPeer(s, p, peer, q, PRI_LOW);
  }

  // ------------------------------------------------- newcomer catch-up (621840d)
  _isServing(s, peer) { const sv = this.serving[s], ch = this.chosen[s]; return !!((sv && sv.has(peer)) || (ch && ch.has(peer))); }
  _latchCatchUp(s, now) { if (this.catchUpUntil[s] !== this.catchUpUntil[s]) { this.catchUpUntil[s] = now + this.CATCHUP_LEASE; this.catchUpMax[s] = now + 90; this.st.catchUps++; } }
  _clearCatchUp(s) { this.catchUpUntil[s] = NaN; this.catchUpMax[s] = NaN; this.serving[s] = null; this.chosen[s] = null; }
  // pruneServingPeers: sets this.srvActive / this.srvChosen.
  _pruneServing(s, now) {
    this.srvActive = 0; this.srvChosen = 0;
    if (this.serving[s] === null && this.chosen[s] === null && this.catchUpUntil[s] !== this.catchUpUntil[s]) return;
    if (this.catchUpUntil[s] === this.catchUpUntil[s] && now >= this.catchUpUntil[s]) { this._clearCatchUp(s); return; }
    const sv = this.serving[s];
    if (sv && sv.size) {
      const m1 = this.h1[s], m2 = this.h2[s];
      for (const [peer, r] of sv) {              // (deleting the current entry while iterating a Map is safe)
        const rec = this._peek(s, peer);
        if (this._knownDigest(s, peer, rec, false, 0, 0) && this.kd1 === m1 && this.kd2 === m2) { this._clearCatchUp(s); this.srvActive = 0; return; }
        const off = rec && rec.off > now;
        const lastIn = rec && rec.lastIn > -900 ? rec.lastIn : r.startedAt;
        if (now >= r.untilAt || now - lastIn >= 25.0 || off) { sv.delete(peer); if (this.chosen[s]) this.chosen[s].delete(peer); }
        else this.srvActive++;
      }
    }
    this.srvChosen = this.chosen[s] ? this.chosen[s].size : 0;
  }
  // acquireServingSlot: true if `peer` may serve us now; else this.retryWait says when to try again (or 0).
  _acquireServing(s, peer, now, allowSecondNow) {
    this._pruneServing(s, now);
    const active = this.srvActive, chosenN = this.srvChosen;
    this.retryWait = 0;
    let sv = this.serving[s];
    const ex = sv && sv.get(peer);
    if (ex) { ex.untilAt = now + 90; return true; }
    let ch = this.chosen[s];
    if (ch && ch.has(peer)) { (sv || (this.serving[s] = new Map())).set(peer, { startedAt: now, untilAt: now + 90 }); return true; }
    if (chosenN >= 2 || active >= 2) return false;
    if (!sv) sv = this.serving[s] = new Map();
    if (active === 1 && !allowSecondNow) {
      const pRec = this._peek(s, peer);
      const pCnt = this._knownCount(peer, pRec);
      if (pCnt - this.realmCount[s] < 40) {
        for (const [name, r] of sv) {
          const rec = this._peek(s, name);
          if (now - r.startedAt < 6.0 || now - (rec ? rec.lastIn : -999) < 4.0) { this.retryWait = 6.0; return false; }
        }
      }
    }
    sv.set(peer, { startedAt: now, untilAt: now + 90 });
    if (!ch) ch = this.chosen[s] = new Set();
    ch.add(peer);
    this.st.servingChosen++;
    return true;
  }

  _shardDiffers(s, p, peer, rec, k1, k2, sIdx, bits) {
    if (bits == null || bits > 3) return null;
    if (!this._knownBuckets(s, p, peer, rec, k1, k2)) return null;
    const mod = 1 << bits, ps = this.pbS, pc = this.pbC, po = this.pbOff, moff = s * 8;
    let pSum = 0, pCnt = 0, mSum = 0, mCnt = 0;
    for (let b = 0; b < 8; b++) {
      if (mod === 1 || (b % mod) === sIdx) {
        pSum = (pSum + ps[po + b]) % 65521; pCnt = (pCnt + pc[po + b]) & 255;
        mSum = (mSum + this.bSum[moff + b]) % 65521; mCnt = (mCnt + this.bCnt[moff + b]) & 255;
      }
    }
    return pSum !== mSum || pCnt !== mCnt;
  }

  // Sync.Tick's requester-driven follow-up loop (fef1fdd): re-request when the responder hit its batch cap,
  // or when a deferred request's peer holds at least as much as we do; keep waiting while its stream runs.
  _followUps(s, p, now) {
    const fu = this.fu[s];
    if (!fu || !fu.size) return;
    let fired = 0;
    const m1 = this.h1[s], m2 = this.h2[s];
    const streamPause = Math.max(1.5, 1.25 / Math.max(0.05, this.MSG_PER_SEC));
    const streamWait = Math.max(8.0, 2.5 / Math.max(0.05, this.MSG_PER_SEC));
    // Iterating the Map directly is safe: entries are only deleted, or re-set for the current peer with a later
    // due time (a re-added entry is visited again and skipped).
    for (const [peer, f] of fu) {
      if (now < f.due) continue;
      const rec = this._peek(s, peer);
      if (!rec || rec.off > now) { fu.delete(peer); continue; }
      const known = this._knownDigest(s, peer, rec, false, 0, 0);
      if (known && this.kd1 === m1 && this.kd2 === m2) { fu.delete(peer); continue; }
      if (f.qKT && this._hasQueued(s, f.qC, f.qTo, f.qKT, f.qKR)) { f.due = now + 2.0; continue; }
      const hitCap = rec.rx >= this.BATCH_ITEMS || rec.rxF >= this.MAX_FRAMES - 2;
      const streamDone = rec.rx > 0 && now - rec.lastIn >= streamPause;
      const emptyDone = rec.rx === 0 && now - rec.syncAt >= 35.0;
      const k1 = known ? this.kd1 : f.k1, k2 = known ? this.kd2 : f.k2, hint = known || f.known;
      const shDiff = !f.deferred && f.bits != null && hint ? this._shardDiffers(s, p, peer, rec, k1, k2, f.last, f.bits) : null;
      if (hitCap || (streamDone && shDiff === true)) {
        if (fired < 2) {
          fu.delete(peer);
          // Stay on the same shard if it truncated or still differs, so it is drained before moving on.
          if (this._sendSyncSummary(s, p, peer, k1, k2, hint, now, 'sFollowUp',
            { followUp: true, shardIdx: f.last, minBits: f.bits, rem: f.rem, sKind: f.sKind, sameShard: true })) fired++;
        }
      } else if (!f.deferred && f.sKind !== 'A' && ((streamDone && ((f.rem || 0) > 0 || shDiff === false)) || (emptyDone && shDiff !== true && (f.rem || 0) > 0))) {
        // Shard walk (0a35465): the next shard once the stream for this one has paused.
        if (fired < 2) {
          fu.delete(peer);
          if (this._sendSyncSummary(s, p, peer, k1, k2, hint, now, 'sShardWalk', { followUp: true, minBits: f.bits, rem: Math.max(0, (f.rem || 0) - 1) })) fired++;
        }
      } else if (f.deferred && this._knownCount(peer, rec) + 4 >= this.realmCount[s]) {
        if (fired < 2) {
          fu.delete(peer);
          if (this._sendSyncSummary(s, p, peer, k1, k2, hint, now, 'sDeferred')) fired++;
        }
      } else if (!f.deferred && ((rec.rx > 0 && now - rec.lastIn < streamWait) || (rec.rx === 0 && now - rec.syncAt < 40.0))) {
        f.due = now + 2.0;
      } else {
        fu.delete(peer);
      }
    }
  }

  // Y.MakeSummary: S \t Q|A \t digest \t shard \t salt:bloom (9af45e8). Q = request, A = the response to a Q.
  // the Bloom covers shard sIdx of 2^bits (0a35465).
  _summary(s, peer, kind, now, sIdx, bits, allowExcl = false, peerD1 = 0, peerD2 = 0) {
    const { snap, n } = this._snapshot(s, now, sIdx, bits);
    const mod = 1 << bits, off = s * 8;
    let sSum = 0, sCnt = 0;
    if (mod <= 8) {
      for (let b = 0; b < 8; b++) {
        if (mod === 1 || (b % mod) === sIdx) { sSum = (sSum + this.bSum[off + b]) % 65521; sCnt += this.bCnt[off + b]; }
      }
    } else {
      const m = this.m, W = m.W, base = s * W, mask = this._shardMask(bits, sIdx), gone = this.gone[s];
      for (let k = 0; k < W; k++) {
        let word = m.hold[base + k] & mask[k];
        while (word) {
          const bit = 31 - Math.clz32(word & -word); word &= word - 1;
          const it = (k << 5) + bit;
          if (m.itemCls[it] === 3 || (gone && gone.has(it)) || (this.itemScope[it] || 'realm') !== 'realm') continue;
          sSum = (sSum + AbstractEngine.bucketWord(it)) % 65521; sCnt++;
        }
      }
    }
    return {
      tag: TAG.S, len: this.cal.S, kT: kind === 'A' ? K_SYNC_A : K_SYNC, kR: peer * 16 + sIdx, kind, snap, sIdx, bits,
      d1: this.h1[s], d2: this.h2[s], cnt: this.realmCount[s], sSum, sCnt: sCnt & 255, n, at: now,
      allowExcl, peerD1, peerD2, gcs: false,
    };
  }

  _guildSummaryEntry(s, peer, kind, now, sIdx = 0, bits = 0) {
    const { snap, n } = this._guildSnapshot(s, now, sIdx, bits);
    return {
      tag: TAG.C, isGSync: true, kind, snap, sIdx, bits, n,
      gD1: this.gH1[s], gD2: this.gH2[s], gCnt: this.guildCount[s],
      c: CH.GUILD, to: -1, addr: peer,
      len: this.cal.S + 2 + this.nameLen[peer],
      kT: kind === 'A' ? K_GSYNC_A : K_GSYNC, kR: peer, at: now,
    };
  }

  // Store.BloomShardBits: the fewest shard bits (>= minBits, <= 4) with at most 180 keys per 1024-bit filter.
  _shardBits(s, minBits) {
    let bits = Math.max(0, Math.min(4, minBits | 0));
    const c = this.rej[s], total = this.realmCount[s] + (c ? c.size : 0);
    while (bits < 4 && total > 180 * (1 << bits)) bits++;
    return bits;
  }
  // Byte 9 of SHA-256(id:ts) stands in as a fixed per-item hash byte.
  static shardByte(item) { return AbstractEngine.mix(Math.imul(item, 0x9e3779b1) + 0x51ed27) & 255; }

  // Sync's friendBeaconDue / noteFriendBeacon: active bridges re-verify at 90 -> 220 -> 1200 -> 2400 s, passive
  // synced peers stay silent, and non-adopters back off 30 min -> 60 min -> 120 min.
  _noteIdleMatch(s, f, now) {
    const r = this._rec(s, f);
    const m1 = this.h1[s], m2 = this.h2[s];
    if (r.fbAt !== r.fbAt && r.fbNext <= 0) { r.fbMiss = 0; r.fbD1 = m1; r.fbD2 = m2; r.fbNext = now + this.BF; }
    if (r.idleHas && r.idleD1 === m1 && r.idleD2 === m2) r.idleStep = Math.min(4, r.idleStep + 1);
    else { r.idleHas = true; r.idleD1 = m1; r.idleD2 = m2; r.idleStep = 1; }
    r.idleAt = now;
  }
  _friendDue(s, p, f, now, isActive = false) {
    const r = this._peek(s, f);
    if (!r) return true;
    if (r.off > now) return false;
    const m1 = this.h1[s], m2 = this.h2[s];
    if (r.hasD && r.d1 === m1 && r.d2 === m2 && r.t >= this.world.loginAt[p]) {
      if (!isActive) return false;
      const sameIdle = r.idleHas && r.idleD1 === m1 && r.idleD2 === m2;
      const step = sameIdle ? r.idleStep : 0;
      const wait = step === 0 ? 90 : step === 1 ? 220 : step === 2 ? 1200 : 2400;
      const ref = Math.max(r.t, sameIdle ? r.idleAt : 0);
      return (now - ref) >= wait;
    }
    if ((r.fbAt === r.fbAt || r.fbNext > 0) && r.fbMiss === 0 && (r.fbD1 !== m1 || r.fbD2 !== m2)) return true;
    return !(r.fbAt === r.fbAt && !(r.t >= r.fbAt) && now < r.fbNext);
  }
  _friendNote(s, p, f, now, isActive = false) {
    const r = this._rec(s, f);
    r.bSentAt = now;
    const m1 = this.h1[s], m2 = this.h2[s];
    const isSessionPeer = r.t >= this.world.loginAt[p];
    const isIdleMatch = isActive && isSessionPeer && r.hasD && r.d1 === m1 && r.d2 === m2;
    if (isIdleMatch) {
      if (r.idleHas && r.idleD1 === m1 && r.idleD2 === m2) r.idleStep = Math.min(4, r.idleStep + 1);
      else { r.idleHas = true; r.idleD1 = m1; r.idleD2 = m2; r.idleStep = 1; }
      r.idleAt = now;
      r.fbMiss = 0; r.fbAt = NaN; r.fbD1 = m1; r.fbD2 = m2; r.fbNext = now + this.BF;
      return;
    }
    if (r.fbAt !== r.fbAt) r.fbMiss = 0;
    else if (r.t >= r.fbAt) r.fbMiss = 0;
    else r.fbMiss++;
    r.idleHas = true; r.idleD1 = m1; r.idleD2 = m2; r.idleStep = 0; r.idleAt = now;
    r.fbAt = now; r.fbD1 = m1; r.fbD2 = m2;
    if (r.fbMiss >= 1) {
      r.fbNext = now + (isSessionPeer ? 240 * Math.pow(3, Math.min(r.fbMiss - 1, 2)) : Math.max(this.BF * 10, 1800) * Math.pow(2, Math.min(r.fbMiss - 1, 2)));
    } else {
      r.fbNext = now + this.BF;
    }
  }

  _beaconFriends(s, p, max, now, confirmedOnly = false, excludePeer = -1) {
    const { active, unpBNet, unpWh, kActive, hasConfBNet } = this._selectBridges(s, p, now);
    let sent = 0;
    for (let i = 0; i < active.length; i++) {
      const br = active[i];
      if (br.f === excludePeer) continue;
      const due = confirmedOnly ? this._friendDue(s, p, br.f, now, false) : this._friendDue(s, p, br.f, now, true);
      if (due) {
        this._friendNote(s, p, br.f, now, true);
        const b = this._beacon(s); b.c = br.c; b.to = br.f;
        b.kT = br.c === CH.BNET ? K_BEACON_BN : K_BEACON_FR; b.kR = br.f;
        this._enqueue(s, PRI_LOW, b);
        if (++sent >= max) return;
      }
    }
    if (confirmedOnly) return;

    if (kActive === 0) return;
    const gCrowd = this.world.guild[p] >= 0 ? this._crowd(s, p, CH.GUILD, now) : 0;
    const maxUnp = (gCrowd <= 6 && active.length < kActive) ? 32 : 5;
    const lonely = active.length === 0;
    let remUnp = lonely ? 999 : Math.max(0, maxUnp - this.unpSent[s]);
    let bCap = (lonely || maxUnp > 5) ? Math.max(max, 4) : (active.length < kActive ? Math.min(remUnp, 3) : (!hasConfBNet ? Math.min(remUnp, 1) : 0));
    if (!lonely && bCap > remUnp) bCap = remUnp;
    let bSent = 0;
    for (let i = 0; i < unpBNet.length && bSent < bCap; i++) {
      const u = unpBNet[i];
      if (this._friendDue(s, p, u.f, now, false)) {
        this._friendNote(s, p, u.f, now, false);
        const b = this._beacon(s); b.c = CH.BNET; b.to = u.f; b.kT = K_BEACON_BN; b.kR = u.f;
        this._enqueue(s, PRI_LOW, b);
        bSent++;
        if (!lonely) this.unpSent[s]++;
      }
    }

    remUnp = lonely ? 999 : Math.max(0, maxUnp - this.unpSent[s]);
    const wCap = (lonely || maxUnp > 5) ? Math.min(remUnp, Math.max(max, 3)) : (active.length < kActive ? Math.min(remUnp, 2) : 0);
    let wSent = 0;
    for (let i = 0; i < unpWh.length && wSent < wCap; i++) {
      const u = unpWh[i];
      if (this._friendDue(s, p, u.f, now, false)) {
        this._friendNote(s, p, u.f, now, false);
        const b = this._beacon(s); b.c = CH.WHISPER; b.to = u.f; b.kT = K_BEACON_FR; b.kR = u.f;
        this._enqueue(s, PRI_LOW, b);
        wSent++;
        if (!lonely) this.unpSent[s]++;
      }
    }
  }

  _forwardDirtyBridges(s, p, max, now, excludePeer, allowOverflow = false) {
    const { active, overflow } = this._selectBridges(s, p, now);
    if (!active.length) return;
    let sent = 0;
    for (let i = 0; i < active.length; i++) {
      const br = active[i];
      if (br.f === excludePeer) continue;
      if (!this._friendDue(s, p, br.f, now, false)) continue;
      this._friendNote(s, p, br.f, now, true);
      const b = this._beacon(s); b.c = br.c; b.to = br.f;
      b.kT = br.c === CH.BNET ? K_BEACON_BN : K_BEACON_FR; b.kR = br.f;
      this._enqueue(s, PRI_LOW, b);
      if (++sent >= max) return;
    }
    if (allowOverflow && sent === 0 && overflow.length > 0) {
      this.ovCursor[s] = (this.ovCursor[s] % overflow.length) + 1;
      for (let k = 0; k < overflow.length; k++) {
        const ov = overflow[(this.ovCursor[s] + k - 1) % overflow.length];
        if (ov.f !== excludePeer && this._friendDue(s, p, ov.f, now, false)) {
          this._friendNote(s, p, ov.f, now, false);
          const b = this._beacon(s); b.c = ov.c; b.to = ov.f;
          b.kT = ov.c === CH.BNET ? K_BEACON_BN : K_BEACON_FR; b.kR = ov.f;
          this._enqueue(s, PRI_LOW, b);
          return;
        }
      }
    }
  }

  _suppress(s, chan, ref, matched = false) {
    if (chan === CH.GUILD) {
      let base = this.guildInt[s];
      if (matched && (ref - this.guildIntAt[s]) >= base) { base = Math.min(1800, base * 3); this.guildInt[s] = base; this.guildIntAt[s] = ref; }
      const v = ref + base * 0.85 + this._rnd(s) * base * 0.65;
      if (!(this.nextGuild[s] >= v)) this.nextGuild[s] = v;
    } else if (chan === CH.PARTY || chan === CH.RAID) {
      let base = this.groupInt[s];
      if (matched && (ref - this.groupIntAt[s]) >= base) { base = Math.min(1800, base * 3); this.groupInt[s] = base; this.groupIntAt[s] = ref; }
      const v = ref + base * 0.85 + this._rnd(s) * base * 0.65;
      if (!(this.nextGroup[s] >= v)) this.nextGroup[s] = v;
    }
  }

  // ---------------------------------------------------------------- receive
  // Sync's noteForeignBeacon: remember the sender as foreign; over Battle.net answer with our beacon once per
  // FOREIGN_RETELL_SEC, unless our own beacon reached it in the last 300 s.
  _foreignBeacon(rs, r, sp, chan, now) {
    const m = this.frn[rs] || (this.frn[rs] = new Map());
    if (!m.has(sp)) m.set(sp, NaN);
    if (chan !== CH.BNET) return;
    const told = m.get(sp);
    if (told === told && now - told < 1800) return;
    m.set(sp, now);
    const rec = this._peek(rs, sp);
    if (rec && rec.fbAt === rec.fbAt && now - rec.fbAt < 300) return;
    const b = this._beacon(rs); b.c = CH.BNET; b.to = sp; b.kT = K_BEACON_BN; b.kR = sp;
    this._enqueue(rs, PRI_LOW, b);
  }
  _isForeign(s, f) { const m = this.frn[s]; return m !== null && m.has(f); }

  _processGuildBeacon(rs, r, sp, gD1, gD2, gCnt, crowdBase, f, now) {
    if (this.world.guild[r] < 0 || this.world.guild[sp] !== this.world.guild[r]) return;
    let ga = this.guildAnnPeers[rs];
    if (!ga) ga = this.guildAnnPeers[rs] = new Set();
    ga.add(sp);
    const pr = this._peek(rs, sp);
    if (pr) { pr.gHas = true; pr.gD1 = gD1; pr.gD2 = gD2; }
    if (gD1 === this.gH1[rs] && gD2 === this.gH2[rs]) {
      this.nextGuildScope[rs] = NaN;
      if (this.guildSlot[rs] && this.guildSlot[rs].target === sp) this.guildSlot[rs] = null;
      return;
    }
    const myGCnt = this.guildCount[rs];
    let crowd = crowdBase;
    const since = this.world.loginAt[r];
    if (f && f.st) {
      if (since > now - 300) crowd = f.st.count(since, now);
      if (f.st.heard(rs, now - 300, now)) crowd--;
    }
    const fullCrowd = Math.max(1, crowd, this._crowd(rs, r, CH.GUILD, now));
    if (myGCnt > gCnt) {
      if (this._rnd(rs) <= Math.min(1, 2.2 / fullCrowd)) {
        const gAt = now + 0.35 + this._rnd(rs) * Math.min(3.0, 0.6 + fullCrowd * 0.08);
        if (this._isV2Dest(rs, r, CH.GUILD, -1)) {
          if (!(this.nextGuild[rs] <= gAt)) this.nextGuild[rs] = gAt;
          return true;
        } else if (!(this.nextGuildScope[rs] <= gAt)) {
          this.nextGuildScope[rs] = gAt;
        }
      }
      return false;
    }
    if (!this.guildSlot[rs]) {
      const first = myGCnt === 0 && gCnt > 0;
      if (this._rnd(rs) <= (first ? 1 : Math.min(1, 1.8 / fullCrowd))) {
        const delay = first ? 0.25 + this._rnd(rs) * 0.7 : 0.6 + this._rnd(rs) * Math.min(8.0, 1.0 + fullCrowd * 0.1);
        const sBits = this._guildShardBits(rs);
        const sIdx = sBits > 0 ? Math.floor(this._rnd(rs) * (1 << sBits)) : 0;
        this.guildSlot[rs] = { target: sp, due: now + delay, gD1, gD2, sIdx, sBits };
      }
    }
  }

  _recv(r, rs, f, crowdBase, now) {
    const e = f.e, ss = f.s, sp = this.world.adPlayer[ss], chan = e.c;
    const unicast = f.to >= 0;
    if (this._isV1Only(rs) && e.v2) return;
    // Another scope (only Battle.net crosses one): its beacon marks it foreign, and nothing else is processed.
    if (this.world.realm[sp] !== this.world.realm[r] || this._isForeign(rs, sp)) {
      if (e.tag === TAG.B) this._foreignBeacon(rs, r, sp, chan, now);
      return;
    }
    this.lastRx[rs] = now;
    let rec = null, prevSeenSession = false, weSentRecently = false;
    if (unicast) {
      rec = this._rec(rs, sp);
      prevSeenSession = rec.t >= this.world.loginAt[r];
      weSentRecently = rec.fbAt === rec.fbAt && now - rec.fbAt < 300;
      rec.t = now; rec.ch = chan; rec.off = 0;
    }
    if (e.isEphem) {
      const esc = e.ephemScope || 'realm';
      if (esc === 'guild' && (chan !== CH.GUILD || this.world.guild[r] < 0)) return;
      if (esc === 'group' && chan !== CH.PARTY && chan !== CH.RAID) return;
      if (esc === 'friends' && (!unicast || !this._isFriendPeer(r, sp))) return;
      this.st.ephemeralRecv++;
      return;
    }
    if (e.isGBeacon) {
      if (chan !== CH.GUILD || this.world.guild[r] < 0) return;
      this._processGuildBeacon(rs, r, sp, e.gD1, e.gD2, e.gCnt, crowdBase, f, now);
      return;
    }
    if (e.isGSync) {
      if (chan !== CH.GUILD || this.world.guild[r] < 0) return;
      let ga = this.guildAnnPeers[rs];
      if (!ga) ga = this.guildAnnPeers[rs] = new Set();
      ga.add(sp);
      if (e.addr !== r) {
        if (e.kind === 'Q' && this.guildSlot[rs] && this.guildSlot[rs].target === e.addr) {
          this.guildSlot[rs].due = Math.max(this.guildSlot[rs].due, now + 3.5);
        }
        return;
      }
      if (e.gD1 === this.gH1[rs] && e.gD2 === this.gH2[rs]) return;
      const cands = this._guildMissing(rs, e);
      const wantA = e.kind === 'Q' && !this.missSubset && e.gCnt > 0;
      const gRec = this._rec(rs, sp);
      this._serve(rs, r, sp, gRec, cands, e.snap, this.missFp, wantA ? this.MAX_FRAMES - 1 : this.MAX_FRAMES, true, now, 888);
      if (wantA) {
        const myGBits = this._guildShardBits(rs);
        const a = this._guildSummaryEntry(rs, sp, 'A', now, e.sIdx % (1 << myGBits), myGBits);
        this._enqueue(rs, PRI_LOW, a);
      }
      return;
    }
    switch (e.tag) {
      case TAG.B: {
        const coh = this.hasMixed ? this.world.versionCohort[rs] : null;
        if (coh && coh.strict && e.extBeacon) return;
        if (!rec) rec = this._peek(rs, sp);
        if (chan === CH.GUILD) {
          if (e.v1Only) {
            this.guildHasV1[rs] = 1;
            if (this.guildPeerFeat[rs]) this.guildPeerFeat[rs].delete(sp);
          } else {
            let gpf = this.guildPeerFeat[rs];
            if (!gpf) gpf = this.guildPeerFeat[rs] = new Map();
            gpf.set(sp, e.feat || 11);
          }
        }
        if (rec) {
          rec.iHoldKey = true;
          rec.d1 = e.d1; rec.d2 = e.d2; rec.hasD = true; rec.cnt = e.cnt;
          if (e.bSum) { rec.pbHas = true; rec.pbD1 = e.d1; rec.pbD2 = e.d2; rec.pbSum = e.bSum; rec.pbCnt = e.bCnt; }
          if (e.v2) {
            rec.isV1 = false;
            rec.holdsMyKey = !!e.holdKey;
            if (e.parts) { rec.partsHas = true; rec.partsD1 = e.d1; rec.partsD2 = e.d2; rec.parts = e.parts; }
            else { rec.partsHas = false; rec.parts = null; }
            if (unicast) rec.feat = e.feat || 11;
            else if (rec.feat !== 1 && e.feat) rec.feat = e.feat;
          } else {
            rec.holdsMyKey = false;
            rec.partsHas = false; rec.parts = null;
            if (e.v1Only) {
              rec.isV1 = true; rec.feat = 1;
            } else {
              rec.isV1 = false;
              if (unicast) rec.feat = e.feat || 11;
              else if (rec.feat !== 1 && e.feat) rec.feat = e.feat;
            }
          }
        }
        if (!unicast) this._cancelEcho(rs, K_CERT, sp, chan);
        let needGuildV2Reply = false;
        if (chan === CH.GUILD && this.world.guild[r] >= 0) {
          if (e.v2 && e.gCnt > 0) {
            needGuildV2Reply = this._processGuildBeacon(rs, r, sp, e.gD1, e.gD2, e.gCnt, crowdBase, f, now) === true;
          } else if (this.guildCount[rs] > 0) {
            const ga = this.guildAnnPeers[rs];
            if (!(ga && ga.has(sp)) || now - this.lastGuildScopeAnn[rs] >= this.BG) {
              (ga || (this.guildAnnPeers[rs] = new Set())).add(sp);
              const gAt = now + 0.35 + this._rnd(rs) * 1.2;
              if (this._isV2Dest(rs, r, CH.GUILD, -1)) {
                if (!(this.nextGuild[rs] <= gAt)) this.nextGuild[rs] = gAt;
                needGuildV2Reply = true;
              } else if (!(this.nextGuildScope[rs] <= gAt)) {
                this.nextGuildScope[rs] = gAt;
              }
            }
          }
        }
        // Direct-friend 1-hop catch-up for our own 'friends'-scoped envelopes:
        if (unicast && this.hasFriendsScoped && this.ownFriends[rs] && this._isFriendPeer(r, sp)) {
          const ownF = this.ownFriends[rs];
          const sentSet = this.friendEnvSent[rs] ? this.friendEnvSent[rs].get(sp) : null;
          let fBudget = this.MAX_FRAMES;
          for (let fi = 0; fi < ownF.length && fBudget > 0; fi++) {
            const fe = ownF[fi];
            if (!this._inStore(rs, r, fe)) continue;
            if (sentSet && sentSet.has(fe)) continue;
            const n = this._sendEnvelopeTo(rs, r, sp, rec, fe, null, null, fBudget, false, now, 777);
            if (n < 0) break;
            this._markFriendEnvSent(rs, sp, fe);
            fBudget -= n;
          }
        }
        if (e.d1 === this.h1[rs] && e.d2 === this.h2[rs]) {
          if (rec) rec.exHas = false;
          if (unicast) {
            this._dropServeTo(rs, sp);
            this._noteIdleMatch(rs, sp, now);
            if (!prevSeenSession && !weSentRecently) {
              this._friendNote(rs, r, sp, now, true);
              const b = this._beacon(rs); b.kT = K_BREP; b.kR = sp;
              this._toPeer(rs, r, sp, b, PRI_LOW);
              this.st.beaconReplies++;
            }
          }
          if (this._isServing(rs, sp)) this._clearCatchUp(rs);
          this._slotDel(rs, sp);
          this._fuDel(rs, sp);
          if (rec) rec.stTries = 0;
          if (!(chan === CH.GUILD && needGuildV2Reply)) this._suppress(rs, chan, now, true);
          return;
        }
        const myCount = this.realmCount[rs], peerCount = e.cnt;
        if (peerCount >= myCount) {
          if (chan === CH.GUILD) { this.guildInt[rs] = this.BG; this.guildIntAt[rs] = now; }
          else if (chan === CH.PARTY || chan === CH.RAID) { this.groupInt[rs] = this.BG; this.groupIntAt[rs] = now; }
        }
        const newcomer = peerCount === 0 || myCount - peerCount >= this.CATCHUP_DIFF;
        if (unicast) {
          if (e.bSum && peerCount > 0 && myCount > 0 && Math.abs(myCount - peerCount) <= 8
            && !(rec.exHas && rec.exD1 === e.d1 && rec.exD2 === e.d2)) {
            const exact = this._exactMissing(rs, e, r, sp);
            if (exact && exact.length) {
              rec.exHas = true; rec.exD1 = e.d1; rec.exD2 = e.d2;
              rec.lastIn = now;
              this._dropServeTo(rs, sp, 999);
              const sendBrep = this.exPeerExtra && now - rec.brepAt >= 8.0 && now - rec.bSentAt >= 8.0;
              if (sendBrep) {
                rec.brepAt = now; rec.bSentAt = now;
                const b = this._beacon(rs); b.kT = K_BREP; b.kR = sp;
                this._toPeer(rs, r, sp, b, PRI_LOW);
                this.st.beaconReplies++;
              }
              this._serve(rs, r, sp, rec, exact, null, null, sendBrep ? this.MAX_FRAMES - 1 : this.MAX_FRAMES, false, now, 999);
              return;
            }
          }
          if (!newcomer) { this._sendSyncSummary(rs, r, sp, e.d1, e.d2, true, now, 'sBeacon'); return; }
          // 621840d: no Bloom summary at a cold / backlogged peer - answer with our beacon, so the newcomer picks
          // its (at most 2) servers itself.
          if (now - rec.brepAt >= this.MIN_INTERVAL) {
            rec.brepAt = now; rec.bSentAt = now;
            const b = this._beacon(rs); b.kT = K_BREP; b.kR = sp;
            this._toPeer(rs, r, sp, b, PRI_LOW);
            this.st.beaconReplies++;
          }
          return;
        }
        let crowd = crowdBase;
        // A listener only knows the senders it has heard itself since login.
        const since = this.world.loginAt[r];
        if (since > now - 300) crowd = f.st.count(since, now);
        if (f.st.heard(rs, now - 300, now)) crowd--;
        const fullCrowd = Math.max(1, crowd, this._crowd(rs, r, chan, now));
        if (myCount > peerCount) {
          // Lagging peer on a broadcast channel: ~2 electees pull their next beacon forward, so ONE up-to-date
          // beacon goes out (Trickle suppresses the rest) and the lagging peer pulls.
          if (this._rnd(rs) <= Math.min(1, 2.2 / fullCrowd)) {
            const replyAt = now + 0.35 + this._rnd(rs) * Math.min(4.0, 0.6 + fullCrowd * 0.08);
            if (chan === CH.GUILD) { if (!(this.nextGuild[rs] <= replyAt)) this.nextGuild[rs] = replyAt; }
            else if (!(this.nextGroup[rs] <= replyAt)) this.nextGroup[rs] = replyAt;
          }
          return;
        }
        // The broadcast peer holds at least as much as we do: volunteer to pull.
        this._suppress(rs, chan, now - 45);
        this._pruneServing(rs, now);
        const active = this.srvActive, chosenN = this.srvChosen;
        if ((myCount === 0 && peerCount > 0) || peerCount - myCount >= this.CATCHUP_DIFF) this._latchCatchUp(rs, now);
        const inCU = this.catchUpUntil[rs] === this.catchUpUntil[rs];
        let sl = this.slots[rs];
        if ((!inCU || (active < 2 && chosenN < 2)) && !(sl && sl.has(sp))) {
          const first = inCU && active === 0;
          if (this._rnd(rs) <= (first ? 1 : Math.min(1, 1.8 / fullCrowd))) {
            const delay = first ? 0.2 + this._rnd(rs) * 0.8 : 0.6 + this._rnd(rs) * Math.min(10, 1.2 + fullCrowd * 0.12);
            if (!sl) sl = this.slots[rs] = new Map();
            sl.set(sp, { due: now + delay, d1: e.d1, d2: e.d2 });
          }
        }
        return;
      }
      case TAG.S: {
        // On a broadcast channel only the addressee answers, on GUILD (phase 3); the rest only note the digest.
        let viaG = !unicast;
        const shardTag = 2 + e.bits * 16 + e.sIdx;
        if (viaG) {
          if (chan !== CH.GUILD || e.addr !== r) { const pr = this._peek(rs, sp); if (pr) { pr.d1 = e.d1; pr.d2 = e.d2; pr.hasD = true; } return; }
          rec = this._rec(rs, sp); rec.t = now; rec.ch = chan; rec.off = 0;
        } else {
          if (e.gcs && !rec.isV1 && !(rec.feat & 8)) rec.feat |= 10;
          this._dropServeTo(rs, sp, shardTag);
          if (this._guildSyncPreferred(rs, r, sp, now)) viaG = true;
        }
        rec.d1 = e.d1; rec.d2 = e.d2; rec.hasD = true; rec.lastIn = now;
        this._slotDel(rs, sp);
        if (e.d1 === this.h1[rs] && e.d2 === this.h2[rs]) {
          if (this._isServing(rs, sp)) this._clearCatchUp(rs);
          this._fuDel(rs, sp); rec.stTries = 0;
          return;
        }
        const cands = this._missing(rs, e, sp);
        const staleExcl = this.missStaleExcl;
        // Termination: only a request is answered with a summary, once, queued behind the envelopes, and only if
        // the requester may hold something we lack and (621840d) we have a free serving-peer slot.
        const wantA = e.kind === 'Q' && (!this.missSubset || staleExcl);
        this._pruneServing(rs, now);
        const peerCnt = this._knownCount(sp, rec), myCount = this.realmCount[rs];
        if ((myCount === 0 && peerCnt > 0) || peerCnt - myCount >= this.CATCHUP_DIFF) this._latchCatchUp(rs, now);
        let okSlot = true;
        if (wantA && this.catchUpUntil[rs] === this.catchUpUntil[rs]) okSlot = this._acquireServing(rs, sp, now, true);
        const needA = wantA && okSlot;
        this._serve(rs, r, sp, rec, cands, e.snap, this.missFp, needA ? this.MAX_FRAMES - 1 : this.MAX_FRAMES, viaG, now, shardTag);
        if (wantA && !okSlot && !this._fuMap(rs).has(sp)) {
          this._fuMap(rs).set(sp, { due: now + (this.retryWait || 8.0), known: true, k1: e.d1, k2: e.d2, deferred: true });
        }
        if (needA) {
          rec.rx = 0; rec.rxF = 0;
          const myBits = this._shardBits(rs, 0), mod = 1 << myBits;
          const aIdx = e.sIdx % mod;
          rec.cursor = (aIdx + 1) % mod;
          const a = this._summary(rs, sp, 'A', now, aIdx, myBits);
          const aC = viaG ? CH.GUILD : (this._isBnetPeer(r, sp) ? CH.BNET : CH.WHISPER);
          const aTo = viaG ? -1 : sp;
          this._fuMap(rs).set(sp, { due: now + this.FOLLOWUP, known: true, k1: e.d1, k2: e.d2, deferred: false, last: aIdx, bits: myBits, rem: 0, sKind: 'A', qC: aC, qTo: aTo, qKT: K_SYNC_A, qKR: a.kR });
          this.st.sResponseSent++;
          if (viaG) { a.c = CH.GUILD; a.to = -1; a.addr = sp; a.len += 1 + this.nameLen[sp]; this._enqueue(rs, PRI_LOW, a); }
          else this._toPeer(rs, r, sp, a, PRI_LOW);
        }
        if (staleExcl && unicast && now - rec.brepAt >= 5.0) {
          rec.brepAt = now; rec.bSentAt = now;
          const b = this._beacon(rs); b.kT = K_BREP; b.kR = sp;
          this._toPeer(rs, r, sp, b, PRI_LOW);
        }
        return;
      }
      case TAG.W: {
        // On GUILD / PARTY / RAID only the addressee answers on that channel; a request heard there cancels ours.
        const viaBcast = !unicast;
        if (viaBcast) {
          if (chan === CH.GUILD || chan === CH.PARTY || chan === CH.RAID) {
            if (e.reqCert >= 0) this._cancelEcho(rs, K_WANT, e.reqCert, chan);
            else this._cancelEcho(rs, K_WANT_ITEM, e.reqItem, chan);
          }
          if ((chan !== CH.GUILD && chan !== CH.PARTY && chan !== CH.RAID) || e.addr !== r) return;
          rec = this._rec(rs, sp); rec.t = now; rec.ch = chan; rec.off = 0;
        } else if (e.v2 && !rec.isV1 && rec.feat === 1) {
          rec.feat = 3;
        }
        if (e.reqCert >= 0) {
          if (this.m.hasCert(r, e.reqCert)) {
            const k = this._certEntry(e.reqCert);
            if (viaBcast && chan === CH.GUILD) { k.c = CH.GUILD; k.to = -1; this._enqueue(rs, PRI_LOW, k); this._guildCertMark(rs, r, e.reqCert, now); }
            else if (viaBcast) { k.c = chan; k.to = -1; this._enqueue(rs, PRI_LOW, k); }
            else this._toPeer(rs, r, sp, k, PRI_LOW);
            this._notePeerCert(rec, e.reqCert);
          }
        } else if (this._inStore(rs, r, e.reqItem)) {
          const es = this.itemScope[e.reqItem] || 'realm';
          if (es === 'group') {
            if ((chan !== CH.PARTY && chan !== CH.RAID) || this.world.groupChan(r) !== chan || !this._isCurrentGroupEnv(rs, e.reqItem)) return;
            const en = this._envEntry(e.reqItem); en.serve = 1; en.from = -1; en.c = chan; en.to = -1;
            this._enqueue(rs, PRI_LOW, en);
            return;
          }
          if (es === 'guild' && (chan !== CH.GUILD || this.world.guild[r] < 0)) return;
          if (es !== 'realm' && es !== 'guild') return;
          const ansViaG = (es === 'guild') || (chan === CH.GUILD && this._guildSyncPreferred(rs, r, sp, now));
          this._sendEnvelopeTo(rs, r, sp, rec, e.reqItem, null, null, Infinity, ansViaG, now);
        }
        return;
      }
      case TAG.K: {
        this._cancelEcho(rs, K_CERT, e.a, chan);
        this._cancelEcho(rs, K_WANT, e.a, chan);
        if (!rec) rec = this._peek(rs, sp);
        if (rec) { this._notePeerCert(rec, e.a); rec.lastIn = now; if (unicast || this._syncingOnGuild(rs, sp, chan)) rec.rxF++; }
        const newCert = this.m.gainCert(r, e.a, now);
        this.m.itemRx(3, newCert ? 1 : 0, e.len, chan);
        if (newCert) {
          const pc = this.pendCert[rs];
          if (pc && pc.has(e.a)) {
            const list = pc.get(e.a);
            pc.delete(e.a);
            for (const item of list) this.m.itemRx(this.m.itemCls[item], this._store(rs, r, item, chan, now, sp), this.itemLen[item], chan);
          }
        }
        return;
      }
      default: {                       // envelope (P / R / V)
        const item = e.item;
        const scItem = this.itemScope[item] || 'realm';
        const author = this.m.items[item].author;
        // Scope inbound enforcement (Sync.lua scopeAllowedIn):
        if (scItem === 'guild' && (chan !== CH.GUILD || this.world.guild[r] < 0)) return;
        if (scItem === 'group' && chan !== CH.PARTY && chan !== CH.RAID) return;
        if (scItem === 'friends' && (!unicast || sp !== author || !this._isFriendPeer(r, sp))) return;
        // A guildmate relayed it first: drop our pending guild relay of it (621840d).
        if (chan === CH.GUILD && this.relay[rs] && this.relay[rs].delete(item)) this.st.guildRelayCancelled++;
        this._cancelEcho(rs, K_ENV, item, chan);
        this._cancelEcho(rs, K_WANT_ITEM, item, chan);
        if (!rec) rec = this._peek(rs, sp);
        if (rec) {
          if (author === sp) rec.iHoldKey = true;
          this._notePeerCert(rec, author);
          rec.lastIn = now;
          if (unicast || this._syncingOnGuild(rs, sp, chan)) { rec.rx++; rec.rxF += e.nf; }
        }
        if (e.v2HintApp && this.itemTarget[item] >= 0) {
          this._rememberTargetApp(rs, this.itemTarget[item], e.v2HintApp);
        }
        if (this._rejHas(rs, item, now)) { this.st.rejectedCached++; this.m.itemRx(this.m.itemCls[item], 2, e.len, chan); return; }
        // Self-certifying envelope: the author's key comes with it (Store.AdmitKey), there is no cert to wait for.
        if (!this.m.hasCert(r, author)) this.m.gainCert(r, author, now);
        if (this._inStore(rs, r, item)) {
          this.st.duplicate++;
          this.m.itemRx(this.m.itemCls[item], 0, e.len, chan);
          return;
        }
        if (this.gone[rs] && this.gone[rs].has(item)) {
          if (this.voteNewer[item] >= 0 && this._newerVoteHeld(rs, r, item)) {
            this.st.duplicate++;
            this._rejRemember(rs, item, now);
            this.m.itemRx(this.m.itemCls[item], 0, e.len, chan);
            return;
          }
          this.gone[rs].delete(item);
        }
        const preD1 = this.h1[rs], preD2 = this.h2[rs];
        const res = this._store(rs, r, item, chan, now, sp);
        this.m.itemRx(this.m.itemCls[item], res, e.len, chan);
        if (res !== 1) return;
        this._noteItemFrom(rs, item, sp);
        if (scItem === 'realm' && rec && rec.hasD && rec.d1 === preD1 && rec.d2 === preD2 && rec.t >= this.world.loginAt[r]) {
          rec.d1 = this.h1[rs]; rec.d2 = this.h2[rs]; rec.cnt = this.realmCount[rs];
        }
        if (scItem === 'realm' && (unicast || chan === CH.GUILD)) {
          const sv = this.serving[rs], cur = sv && sv.get(sp);
          if (cur) {
            const cap = this.catchUpMax[rs] === this.catchUpMax[rs] ? this.catchUpMax[rs] : now + 90;
            cur.untilAt = Math.min(cap, now + 90);
            if (this.catchUpUntil[rs] === this.catchUpUntil[rs]) this.catchUpUntil[rs] = Math.min(cap, Math.max(this.catchUpUntil[rs], now + 30));
            if (this._knownDigest(rs, sp, rec, false, 0, 0) && this.kd1 === this.h1[rs] && this.kd2 === this.h2[rs]) this._clearCatchUp(rs);
          }
        }
        let queuedGRelay = false;
        const relayOk = scItem === 'realm';
        if (unicast && relayOk) {
          const gCrowdNow = this.world.guild[r] >= 0 ? this._crowd(rs, r, CH.GUILD, now) : 0;
          const isPost = this.m.items[item].kind === 'P';
          if (this.catchUpUntil[rs] !== this.catchUpUntil[rs] && gCrowdNow >= 2
            && !this._guildHeardSession(r, sp) && this.m.items[item].t >= this.world.loginAt[r] - 5
            && now - this.m.items[item].t <= this.RELAY_MAX_AGE) {
            let q = this.relay[rs];
            if (!q) q = this.relay[rs] = new Map();
            const gSpan = isPost ? Math.min(28.0, 9.0 + gCrowdNow * 0.5) : Math.min(16.0, 3.0 + gCrowdNow * 0.18);
            if (q.size < 24 && !q.has(item)) { q.set(item, now + (isPost ? 1.5 : 1.0) + this._rnd(rs) * gSpan); queuedGRelay = true; }
          }
        }
        if (relayOk) this._armDirty(rs, r, item, chan, now, sp, queuedGRelay, preD1, preD2);
        const sfu = this.fu[rs] && this.fu[rs].get(sp);
        const walkingShards = !!(sfu && !sfu.deferred && (sfu.rem || 0) > 0);
        const root = this.itemRoot[item];
        if ((scItem === 'realm' || scItem === 'guild' || scItem === 'group')
          && this.catchUpUntil[rs] !== this.catchUpUntil[rs] && !walkingShards && root >= 0 && !this._inStore(rs, r, root)) {
          this._want(rs, r, sp, { tag: TAG.W, len: this.cal.W + 2, reqCert: -1, reqItem: root }, chan);
        }
      }
    }
  }

  _isInstalledFor(rs, app) {
    if (!app || app === '__unscoped__') return false;
    return !this.world.installedApps || this.world.installedApps[rs].has(app);
  }

  _envApp(rs, r, item) {
    const kind = this.m.items[item].kind;
    if (kind === 'P' || kind === 'R') return this.itemApp[item] || '__unscoped__';
    const ka = this._knownTargetApp(rs, r, this.itemTarget[item]);
    return ka || '__unscoped__';
  }

  _itemAppForNode(rs, r, item) {
    const kind = this.m.items[item].kind;
    if (kind === 'P' || kind === 'R') return this.itemApp[item] || '__unscoped__';
    const tgt = this.itemTarget[item];
    if (tgt >= 0) {
      const ka = this._knownTargetApp(rs, r, tgt);
      if (ka) return ka;
      return this.itemApp[tgt] || '__unscoped__';
    }
    return this.m.items[item].app || '__unscoped__';
  }

  // Store's per-author quota: a node keeps at most 20 posts + replies per app (80 direct-verified) and
  // 60 globally (240 direct-verified). Unattached votes are capped at 20 (40 direct-verified).
  _overQuota(r, rs, item, sp) {
    const it = this.m.items[item];
    if (it.kind === 'V') {
      const tgt = this.itemTarget[item];
      if (tgt >= 0 && this._inStore(rs, r, tgt)) return false;
      const vList = this.authorVotes.get(it.author);
      if (!vList || vList.length < this.QUOTA_UNATTACHED_V_UNVERIFIED) return false;
      let unatt = 0;
      for (let k = 0; k < vList.length; k++) {
        const v = vList[k];
        if (!this._inStore(rs, r, v)) continue;
        const vt = this.itemTarget[v];
        if (vt < 0 || !this._inStore(rs, r, vt)) unatt++;
      }
      if (unatt < this.QUOTA_UNATTACHED_V_UNVERIFIED) return false;
      return unatt >= (this._direct(r, rs, it.author, sp) ? this.QUOTA_UNATTACHED_V_VERIFIED : this.QUOTA_UNATTACHED_V_UNVERIFIED);
    }
    const list = this.authorItems.get(it.author);     // posts + replies only
    if (!list || list.length < this.QUOTA_UNVERIFIED) return false;
    const app = this.itemApp[item] || '__unscoped__';
    let heldApp = 0, heldGlobal = 0;
    for (let k = 0; k < list.length; k++) {
      const itK = list[k];
      if (this._inStore(rs, r, itK)) {
        heldGlobal++;
        if ((this.itemApp[itK] || '__unscoped__') === app) heldApp++;
      }
    }
    if (heldApp < this.QUOTA_UNVERIFIED && heldGlobal < this.QUOTA_UNVERIFIED_GLOBAL) return false;
    const direct = this._direct(r, rs, it.author, sp);
    const appLim = direct ? this.QUOTA_VERIFIED : this.QUOTA_UNVERIFIED;
    const globLim = direct ? this.QUOTA_VERIFIED_GLOBAL : this.QUOTA_UNVERIFIED_GLOBAL;
    return heldApp >= appLim || heldGlobal >= globLim;
  }
  _direct(r, rs, author, sp) {
    if (author === r || author === sp) return true;
    const rec = this._peek(rs, author);
    if (rec && rec.t > -Infinity) return true;
    const w = this.world, g = w.guild[r];
    if (g >= 0 && w.guild[author] === g && this.guildStat[g] && this.guildStat[g].map.has(w.slot[author])) return true;
    const grpId = w.groupOf[r];
    if (grpId >= 0 && w.groupOf[author] === grpId) {
      const grp = w.groups.get(grpId);
      if (grp && grp.stat && grp.stat.map.has(w.slot[author])) return true;
    }
    return false;
  }

  // ---------------------------------------------------------- store state
  // In the store = held (metrics bit set) and not superseded by a newer version of the same vote.
  _inStore(rs, r, item) { return this.m.has(r, item) === 1 && !(this.gone[rs] && this.gone[rs].has(item)); }

  // A vote keeps its slot id when the voter changes it; the store holds one version per slot (4509b34).
  // Returns true if a newer version of `item` is in the store.
  _newerVoteHeld(rs, r, item) {
    for (let v = this.voteNewer[item]; v >= 0; v = this.voteNewer[v]) if (this._inStore(rs, r, v)) return true;
    return false;
  }
  // Drop older versions of vote `item` from the store and the digest (the metrics bit stays set).
  _dropOlderVotes(rs, r, item) {
    for (let v = this.voteOlder[item]; v >= 0; v = this.voteOlder[v]) {
      if (!this._inStore(rs, r, v)) continue;
      (this.gone[rs] || (this.gone[rs] = new Set())).add(v);
      this._mixItem(rs, v, -1);
      this.envCount[rs]--;
    }
  }

  // Store's negative cache (a97039b): refused item versions, 512 per node, 1 h, per session. Advertised in
  // our Bloom summary as if held, so peers stop offering them.
  _rejRemember(rs, item, now, ttl = 3600) {
    let c = this.rej[rs];
    if (!c) c = this.rej[rs] = new Map();
    if (!c.has(item) && c.size >= 512) {
      let soonK = -1, soonAt = Infinity;
      for (const [k, exp] of c) { if (exp <= now) c.delete(k); else if (exp < soonAt) { soonK = k; soonAt = exp; } }
      if (c.size >= 512 && soonK >= 0) c.delete(soonK);
    }
    c.set(item, now + ttl);
  }
  _rejHas(rs, item, now) {
    const c = this.rej[rs];
    if (!c) return false;
    const exp = c.get(item);
    if (exp === undefined) return false;
    if (exp <= now) { c.delete(item); return false; }
    return true;
  }

  _foreignEnvStats(rs) {
    let total = 0, maxApp = 0;
    const am = this.appEnvCnt[rs];
    if (am) {
      for (const [app, cnt] of am) {
        if (cnt > 0 && !this._isInstalledFor(rs, app)) {
          total += cnt;
          if (cnt > maxApp) maxApp = cnt;
        }
      }
    }
    return { total, maxApp };
  }

  _trimForeignSoftPool(rs, r, now, maxEvict) {
    if (maxEvict <= 0 || !this.world.installedApps) return 0;
    const m = this.m, W = m.W, base = rs * W, gone = this.gone[rs], items = m.items, hold = m.hold, itemCls = m.itemCls;
    const stamp = ++this._gcStamp, dirStamp = this._gcDirStamp, dirVal = this._gcDirVal;
    const cands = [];
    const prio = new Map(), appOf = new Map();
    const authorTot = new Map(), slugTot = new Map();
    for (let k = 0; k < W; k++) {
      let word = hold[base + k];
      while (word) {
        const b = 31 - Math.clz32(word & -word); word &= word - 1;
        const it = (k << 5) + b;
        if (itemCls[it] === 3 || (gone && gone.has(it))) continue;
        const app = this._envApp(rs, r, it);
        if (this._isInstalledFor(rs, app)) continue;
        const obj = items[it], author = obj.author;
        let isDir;
        if (dirStamp[author] === stamp) isDir = dirVal[author] === 1;
        else { isDir = this._direct(r, rs, author, -1); dirStamp[author] = stamp; dirVal[author] = isDir ? 1 : 0; }
        if (isDir) continue;
        const kind = obj.kind;
        const sc = (kind === 'P' || kind === 'R') ? this._itemScoreInStore(rs, r, it, stamp) : 0;
        const kb = kind === 'P' ? 7200 : kind === 'D' ? 5400 : kind === 'R' ? 3600 : 0;
        const ts = obj.t >= 0 ? obj.t : 0;
        prio.set(it, sc * 1800 + kb + ts);
        appOf.set(it, app);
        authorTot.set(author, (authorTot.get(author) || 0) + 1);
        slugTot.set(app, (slugTot.get(app) || 0) + 1);
        cands.push(it);
      }
    }
    if (!cands.length) return 0;
    cands.sort((a, b) => (prio.get(b) - prio.get(a)) || (b - a));
    const aRem = new Map(authorTot), sRem = new Map(slugTot);
    const aH = new Map(), sH = new Map();
    for (let k = 0; k < cands.length; k++) {
      const it = cands[k], au = items[it].author, ap = appOf.get(it);
      const ah = aRem.get(au); aH.set(it, ah); aRem.set(au, ah - 1);
      const sh = sRem.get(ap); sH.set(it, sh); sRem.set(ap, sh - 1);
    }
    cands.sort((a, b) => (aH.get(b) - aH.get(a)) || (sH.get(b) - sH.get(a)) || (prio.get(a) - prio.get(b)) || (a - b));
    const dropN = Math.min(maxEvict, cands.length);
    for (let k = 0; k < dropN; k++) this._evictItem(rs, r, cands[k]);
    return dropN;
  }

  // Store.IngestEnvelope after the cert check. Returns 1 = stored, 0 = duplicate (an older version of a vote we
  // hold), 2 = refused.
  _store(rs, r, item, chan, now, sp) {
    const coh = this.hasMixed ? this.world.versionCohort[rs] : null;
    if (coh && coh.strict && this.itemExt[item]) {
      this.st.rejectedSchema++;
      if (this.m.items[item].kind !== 'V') this._rejRemember(rs, item, now);
      return 2;
    }
    if (this.relayInstallersOnly) {
      const app = this._itemAppForNode(rs, r, item);
      if (app !== '__unscoped__' && !this.world.installedApps[rs].has(app)) {
        this._rejRemember(rs, item, now);
        return 2;
      }
    }
    const itObj = this.m.items[item], kind = itObj.kind;
    const itT = itObj.t >= 0 ? itObj.t : 0;
    if (now - itT > this.TTL_SECONDS) { this.st.rejectedSkew++; this._rejRemember(rs, item, now); return 2; }
    if (this.voteNewer[item] >= 0 && this._newerVoteHeld(rs, r, item)) { this.st.duplicate++; this._rejRemember(rs, item, now); return 0; }
    if (this._overQuota(r, rs, item, sp)) { this.st.rejectedQuota++; this._rejRemember(rs, item, now); return 2; }

    // Slice 2 receive-side soft quota on foreign unverified items above 80% store pressure:
    const hasReg = !!this.world.installedApps && this.MAX_ENVS >= 20;
    const softStart = hasReg ? Math.floor(this.MAX_ENVS * this.SOFT_QUOTA_PRESSURE) : Infinity;
    const foreignCap = hasReg ? Math.max(1, this.MAX_ENVS - Math.floor(this.MAX_ENVS * this.INSTALLED_RESERVE_RATIO)) : Infinity;
    const incApp = this._envApp(rs, r, item);
    if (hasReg && this.envCount[rs] >= softStart && !this._isInstalledFor(rs, incApp) && itObj.author !== r && !this._direct(r, rs, itObj.author, sp)) {
      const { total: fCnt, maxApp: fMax } = this._foreignEnvStats(rs);
      const curAppCnt = (this.appEnvCnt[rs] && this.appEnvCnt[rs].get(incApp)) || 0;
      if (fCnt >= foreignCap && curAppCnt >= fMax) {
        this.st.rejectedQuota++;
        this.st.rejectedSoftQuota++;
        this._rejRemember(rs, item, now, 60);
        return 2;
      }
    }

    if (!this.m.gain(r, item, now)) { this.st.duplicate++; return 0; }
    if (kind === 'P' || kind === 'R') {
      const pApp = this.itemApp[item] || 'scrolls';
      this._rebindVotesForPost(rs, r, item, pApp);
      this._rememberTargetApp(rs, item, pApp);
    }
    this._mixItem(rs, item);
    this.envCount[rs]++;
    if ((this.itemScope[item] || 'realm') === 'group') {
      (this.itemGroupEpoch[rs] || (this.itemGroupEpoch[rs] = new Map())).set(item, this.groupEpoch[rs]);
    }
    if (this.voteOlder[item] >= 0) this._dropOlderVotes(rs, r, item);
    if (hasReg && this.envCount[rs] >= softStart) {
      const { total: fCnt2 } = this._foreignEnvStats(rs);
      if (fCnt2 > foreignCap) {
        this._trimForeignSoftPool(rs, r, now, Math.min(fCnt2 - foreignCap, this.envCount[rs] - softStart + 1));
      }
    }
    if (this.envCount[rs] > this.MAX_ENVS) this._gc(rs, r, now);
    this.st.accepted++;
    return 1;
  }

  _evictItem(rs, r, it) {
    if (this.m.lose(r, it)) {
      this._mixItem(rs, it, -1);
      this.envCount[rs]--;
      this.st.evicted++;
    }
  }

  _gcAppIdx(app) {
    let id = this._gcAppIdMap.get(app);
    if (id === undefined) {
      id = this._gcAppStats.length;
      this._gcAppIdMap.set(app, id);
      this._gcAppStats.push({ uCnt: 0, uMinP: Infinity, uMinId: -1, dCnt: 0, dMinP: Infinity, dMinId: -1 });
    }
    return id;
  }

  _itemScoreInStore(rs, r, it, gcStamp = 0) {
    const vt = this.targetVotes.get(it);
    if (!vt || !vt.length) return 0;
    let verNet = 0, unvNet = 0;
    const hold = this.m.hold, base = rs * this.m.W, gone = this.gone[rs];
    const dirStamp = this._gcDirStamp, dirVal = this._gcDirVal;
    for (let k = 0; k < vt.length; k++) {
      const v = vt[k];
      if (!((hold[base + (v >>> 5)] >>> (v & 31)) & 1) || (gone && gone.has(v))) continue;
      const val = this.itemVal[v];
      if (!val) continue;
      const va = this.m.items[v].author;
      let isDir;
      if (va === r) isDir = true;
      else if (gcStamp) {
        if (dirStamp[va] === gcStamp) isDir = dirVal[va] === 1;
        else { isDir = this._direct(r, rs, va, -1); dirStamp[va] = gcStamp; dirVal[va] = isDir ? 1 : 0; }
      } else isDir = this._direct(r, rs, va, -1);
      if (isDir) verNet += val;
      else unvNet += val;
    }
    const capped = Math.max(-2, Math.min(2, unvNet));
    return verNet + capped;
  }

  static _computeAuthorWaterLevel(authorCounts, targetKeep) {
    const counts = [];
    let total = 0;
    for (const c of authorCounts.values()) {
      if (c > 0) { counts.push(c); total += c; }
    }
    if (!counts.length || total <= targetKeep) return Infinity;
    counts.sort((a, b) => a - b);
    let rem = targetKeep, n = counts.length;
    for (let i = 0; i < n; i++) {
      const remAuthors = n - i;
      const w = Math.floor(rem / remAuthors);
      if (counts[i] <= w) rem -= counts[i];
      else return Math.max(1, w);
    }
    return Math.max(1, counts[n - 1]);
  }

  _computeInstalledFloors(rs, bucketTotals, targetTotal) {
    const floors = new Map();
    if (!this.world.installedApps) return floors;
    const inst = [];
    let instSum = 0;
    for (const [b, tot] of bucketTotals) {
      if (b !== '__foreign__' && tot > 0 && this._isInstalledFor(rs, b)) {
        inst.push({ b, tot });
        instSum += tot;
      }
    }
    if (!inst.length) return floors;
    const reserveTotal = Math.min(targetTotal, Math.floor(this.MAX_ENVS * this.INSTALLED_RESERVE_RATIO));
    if (instSum <= reserveTotal) {
      for (let i = 0; i < inst.length; i++) floors.set(inst[i].b, inst[i].tot);
      return floors;
    }
    inst.sort((a, b) => (a.tot - b.tot) || (a.b < b.b ? -1 : 1));
    let rem = reserveTotal, n = inst.length;
    for (let i = 0; i < n; i++) {
      const remBuckets = n - i;
      const share = Math.floor(rem / remBuckets);
      if (inst[i].tot <= share) {
        floors.set(inst[i].b, inst[i].tot);
        rem -= inst[i].tot;
      } else {
        const extra = rem % remBuckets;
        for (let j = i; j < n; j++) floors.set(inst[j].b, share + ((j - i) < extra ? 1 : 0));
        break;
      }
    }
    return floors;
  }

  // Mirror of Store.GarbageCollect() (Store.lua:1621-1996): TTL expiration, TRUST_DIRECT priority,
  // installed-app 70% reservation, and author-first + bucket max-min water-filling eviction.
  _gc(rs, r, now) {
    const m = this.m, W = m.W, base = rs * W, gone = this.gone[rs], items = m.items, hold = m.hold, itemCls = m.itemCls;
    const checkTtl = now > this.TTL_SECONDS;
    const stamp = ++this._gcStamp;
    const dirStamp = this._gcDirStamp, dirVal = this._gcDirVal;

    const live = [];
    for (let k = 0; k < W; k++) {
      let word = hold[base + k];
      while (word) {
        const b = 31 - Math.clz32(word & -word);
        word &= word - 1;
        const it = (k << 5) + b;
        if (itemCls[it] === 3 || (gone && gone.has(it))) continue;
        if (checkTtl) {
          const itT = items[it].t >= 0 ? items[it].t : 0;
          if (now - itT > this.TTL_SECONDS) { this._evictItem(rs, r, it); continue; }
        }
        live.push(it);
      }
    }
    if (live.length <= this.MAX_ENVS) return;
    let needDrop = live.length - this.GC_TARGET;
    if (needDrop <= 0) return;

    const hasInst = !!this.world.installedApps;
    const prio = new Map(), appOf = new Map(), bucketOf = new Map();
    const unverified = [], direct = [];
    const authorLiveCnt = new Map(), authorSlugs = new Map(), authorSlugCnt = new Map();
    const bucketTotals = new Map(), foreignSlugCnt = new Map();

    for (let k = 0; k < live.length; k++) {
      const it = live[k], obj = items[it], kind = obj.kind, author = obj.author;
      let isDir;
      if (dirStamp[author] === stamp) isDir = dirVal[author] === 1;
      else { isDir = this._direct(r, rs, author, -1); dirStamp[author] = stamp; dirVal[author] = isDir ? 1 : 0; }
      const trust = isDir ? 2 : 0;
      const sc = (kind === 'P' || kind === 'R') ? this._itemScoreInStore(rs, r, it, stamp) : 0;
      const kb = kind === 'P' ? 7200 : kind === 'D' ? 5400 : kind === 'R' ? 3600 : 0;
      const ts = obj.t >= 0 ? obj.t : 0;
      prio.set(it, trust * 1e8 + sc * 1800 + kb + ts);
      const ap = this._envApp(rs, r, it);
      const bk = hasInst ? (this._isInstalledFor(rs, ap) ? ap : '__foreign__') : ap;
      appOf.set(it, ap);
      bucketOf.set(it, bk);
      bucketTotals.set(bk, (bucketTotals.get(bk) || 0) + 1);
      if (bk === '__foreign__') foreignSlugCnt.set(ap, (foreignSlugCnt.get(ap) || 0) + 1);
      authorLiveCnt.set(author, (authorLiveCnt.get(author) || 0) + 1);
      let sSet = authorSlugs.get(author);
      if (!sSet) { sSet = new Set(); authorSlugs.set(author, sSet); }
      if (!sSet.has(ap)) { sSet.add(ap); authorSlugCnt.set(author, sSet.size); }
      if (isDir) direct.push(it);
      else unverified.push(it);
    }

    const totalTarget = live.length - needDrop;
    const minFloors = this._computeInstalledFloors(rs, bucketTotals, totalTarget);
    const cmpPrioAsc = (a, b) => (prio.get(a) - prio.get(b)) || (a - b);
    const cmpPrioDesc = (a, b) => (prio.get(b) - prio.get(a)) || (b - a);

    const sortBucketAuthorFair = (list, bk) => {
      if (list.length <= 1) return;
      const isForeign = bk === '__foreign__';
      const byAuth = new Map(), bySlug = isForeign ? new Map() : null;
      for (let i = 0; i < list.length; i++) {
        const it = list[i], au = items[it].author;
        let al = byAuth.get(au);
        if (!al) { al = []; byAuth.set(au, al); }
        al.push(it);
        if (isForeign) {
          const ap = appOf.get(it);
          let sl = bySlug.get(ap);
          if (!sl) { sl = []; bySlug.set(ap, sl); }
          sl.push(it);
        }
      }
      const aH = new Map(), sH = isForeign ? new Map() : null;
      for (const [au, al] of byAuth) {
        al.sort(cmpPrioDesc);
        let h = authorLiveCnt.get(au) || al.length;
        for (let i = 0; i < al.length; i++) { aH.set(al[i], h); h--; }
      }
      if (isForeign) {
        for (const [ap, sl] of bySlug) {
          sl.sort(cmpPrioDesc);
          let h = foreignSlugCnt.get(ap) || sl.length;
          for (let i = 0; i < sl.length; i++) { sH.set(sl[i], h); h--; }
        }
      }
      list.sort((a, b) => {
        const dA = aH.get(b) - aH.get(a);
        if (dA !== 0) return dA;
        if (isForeign) {
          const dS = sH.get(b) - sH.get(a);
          if (dS !== 0) return dS;
        }
        return cmpPrioAsc(a, b);
      });
    };

    const evictAuthorRecord = (it) => {
      const au = items[it].author, bk = bucketOf.get(it), ap = appOf.get(it);
      authorLiveCnt.set(au, Math.max(0, (authorLiveCnt.get(au) || 1) - 1));
      bucketTotals.set(bk, Math.max(0, (bucketTotals.get(bk) || 1) - 1));
      if (bk === '__foreign__') foreignSlugCnt.set(ap, Math.max(0, (foreignSlugCnt.get(ap) || 1) - 1));
      this._evictItem(rs, r, it);
    };

    const evictFairShare = (pool, dropCount, baseByBucket) => {
      if (dropCount <= 0 || !pool.length) return;
      let dropLeft = dropCount;
      const evictedSet = new Set();

      // Step 1: Author-first outlier & Sybil multi-slug cap
      const wAuth = AbstractEngine._computeAuthorWaterLevel(authorLiveCnt, totalTarget);
      if (wAuth < Infinity) {
        const outlierCap = Math.max(wAuth * 2, wAuth + 5, 20);
        const poolByAuth = new Map(), bPoolCnt = new Map();
        for (let i = 0; i < pool.length; i++) {
          const it = pool[i], bk = bucketOf.get(it), au = items[it].author;
          bPoolCnt.set(bk, (bPoolCnt.get(bk) || 0) + 1);
          const totA = authorLiveCnt.get(au) || 0;
          const slugsA = authorSlugCnt.get(au) || 1;
          if ((slugsA > 1 && totA > wAuth) || totA > outlierCap) {
            let al = poolByAuth.get(au);
            if (!al) { al = []; poolByAuth.set(au, al); }
            al.push(it);
          }
        }
        const outlierAuthors = Array.from(poolByAuth.keys()).sort((a, b) => ((authorLiveCnt.get(b) || 0) - (authorLiveCnt.get(a) || 0)) || (a - b));
        for (let i = 0; i < outlierAuthors.length && dropLeft > 0; i++) {
          const au = outlierAuthors[i], al = poolByAuth.get(au);
          al.sort(cmpPrioAsc);
          const totA = authorLiveCnt.get(au) || 0;
          const wantEvict = Math.min(dropLeft, Math.max(0, totA - wAuth));
          let doneA = 0;
          for (let j = 0; j < al.length && doneA < wantEvict && dropLeft > 0; j++) {
            const it = al[j], bk = bucketOf.get(it);
            const curTotB = ((baseByBucket && baseByBucket.get(bk)) || 0) + (bPoolCnt.get(bk) || 0);
            const fl = minFloors.get(bk) || 0;
            if (curTotB > fl) {
              bPoolCnt.set(bk, bPoolCnt.get(bk) - 1);
              evictedSet.add(it);
              evictAuthorRecord(it);
              doneA++;
              dropLeft--;
            }
          }
        }
      }
      if (dropLeft <= 0) return;

      // Step 2: Bucket max-min water-filling with sortBucketAuthorFair + installed-app floors
      const groups = new Map(), buckets = [], baseMap = new Map(), keep = new Map();
      for (let i = 0; i < pool.length; i++) {
        const it = pool[i];
        if (evictedSet.has(it)) continue;
        const bk = bucketOf.get(it);
        let g = groups.get(bk);
        if (!g) {
          g = [];
          groups.set(bk, g);
          buckets.push(bk);
          baseMap.set(bk, (baseByBucket && baseByBucket.get(bk)) || 0);
        }
        g.push(it);
      }
      if (!buckets.length) return;
      for (let i = 0; i < buckets.length; i++) {
        const bk = buckets[i], g = groups.get(bk);
        sortBucketAuthorFair(g, bk);
        keep.set(bk, g.length);
      }

      const enforceBucketPass = (respectFloor) => {
        while (dropLeft > 0) {
          let maxTotal = -1, secondMax = 0;
          for (let i = 0; i < buckets.length; i++) {
            const bk = buckets[i], kp = keep.get(bk);
            const fl = respectFloor ? (minFloors.get(bk) || 0) : 0;
            const tot = baseMap.get(bk) + kp;
            if (kp > 0 && tot > fl && tot > maxTotal) maxTotal = tot;
          }
          if (maxTotal < 0) break;
          const topB = [];
          let minSlack = Infinity;
          for (let i = 0; i < buckets.length; i++) {
            const bk = buckets[i], kp = keep.get(bk);
            const fl = respectFloor ? (minFloors.get(bk) || 0) : 0;
            const tot = baseMap.get(bk) + kp;
            if (kp > 0 && tot > fl) {
              if (tot === maxTotal) {
                topB.push(bk);
                const slack = Math.min(kp, tot - fl);
                if (slack < minSlack) minSlack = slack;
              } else if (tot > secondMax) {
                secondMax = tot;
              }
            } else if (tot < maxTotal && tot > secondMax) {
              secondMax = tot;
            }
          }
          if (!topB.length || minSlack <= 0 || minSlack === Infinity) break;
          const gap = maxTotal - secondMax;
          const step = Math.min(gap > 0 ? gap : minSlack, minSlack);
          const needed = topB.length * step;
          if (dropLeft >= needed) {
            for (let i = 0; i < topB.length; i++) keep.set(topB[i], keep.get(topB[i]) - step);
            dropLeft -= needed;
          } else {
            const q = Math.floor(dropLeft / topB.length), rem = dropLeft % topB.length;
            if (q > 0) for (let i = 0; i < topB.length; i++) keep.set(topB[i], keep.get(topB[i]) - q);
            if (rem > 0) {
              topB.sort((a, b) => {
                const ga = groups.get(a), gb = groups.get(b);
                return cmpPrioAsc(ga[ga.length - keep.get(a)], gb[gb.length - keep.get(b)]);
              });
              for (let i = 0; i < rem; i++) keep.set(topB[i], keep.get(topB[i]) - 1);
            }
            dropLeft = 0;
          }
        }
      };

      enforceBucketPass(true);
      if (dropLeft > 0) enforceBucketPass(false);

      for (let i = 0; i < buckets.length; i++) {
        const bk = buckets[i], g = groups.get(bk);
        const toDrop = g.length - keep.get(bk);
        for (let j = 0; j < toDrop; j++) evictAuthorRecord(g[j]);
      }
    };

    if (unverified.length <= needDrop) {
      for (let k = 0; k < unverified.length; k++) evictAuthorRecord(unverified[k]);
      needDrop -= unverified.length;
      if (needDrop > 0) evictFairShare(direct, needDrop, null);
    } else {
      const baseByBucket = new Map();
      for (let k = 0; k < direct.length; k++) {
        const bk = bucketOf.get(direct[k]);
        baseByBucket.set(bk, (baseByBucket.get(bk) || 0) + 1);
      }
      evictFairShare(unverified, needDrop, baseByBucket);
    }
  }

  // Sync's E handler: arm the scoped cross-bridge relay (not for envelopes flushed from the pending-cert queue,
  // which Sync hands to Store.IngestEnvelope directly).
  _armDirty(rs, r, item, chan, now, sp = -1, queuedGRelay = false, preD1 = 0, preD2 = 0) {
    if (this.catchUpUntil[rs] === this.catchUpUntil[rs]) return;
    const needG = chan !== CH.GUILD && !queuedGRelay;
    const isUni = chan === CH.WHISPER || chan === CH.BNET;
    if (this.dirtyAt[rs] === this.dirtyAt[rs]) {
      this.dirtyItem[rs] = -2;
      if (this.dirtyFrom[rs] !== chan) this.dirtyFrom[rs] = -2;
      if (this.dirtyPeer[rs] !== sp) this.dirtyPeer[rs] = -1;
      if (queuedGRelay) this.dirtyGRelay[rs] = 1;
      if (needG) this.dirtyNeedG[rs] = 1;
      if (isUni) this.dirtyUni[rs] = 1;
      return;
    }
    const w = this.world;
    const hasBridge = w.guild[r] >= 0 || w.bnetFriends[r].length > 0 || this._onlineCharFriends(r).length > 0;
    if (!hasBridge) return;
    const wait = this.m.items[item].kind === 'V' ? 5 + this._rnd(rs) * 4 : 2.5 + this._rnd(rs) * 2.5;
    this.dirtyAt[rs] = Math.max(now + wait, this.lastDirtySent[rs] + 12);
    this.dirtyFrom[rs] = chan;
    this.dirtyPeer[rs] = sp;
    this.dirtyGRelay[rs] = queuedGRelay ? 1 : 0;
    this.dirtyNeedG[rs] = needG ? 1 : 0;
    this.dirtyUni[rs] = isUni ? 1 : 0;
    this.dirtyItem[rs] = item;
    this.dirtyPD1[rs] = preD1;
    this.dirtyPD2[rs] = preD2;
  }

  // What our Bloom/GCS summary covers: strictly realm-scoped store items (minus superseded votes and excluded D1
  // partitions) plus live realm negative-cache entries, restricted to shard sIdx of 2^bits.
  _snapshot(s, now, sIdx = 0, bits = 0, exclParts = null, isGcs = false) {
    const m = this.m, W = m.W, base = s * W, r = this.world.adPlayer[s];
    const snap = m.hold.slice(base, base + W);
    const mask = bits ? this._shardMask(bits, sIdx) : null;
    const realmMask = (this.hasGroupScoped || this.hasGuildScoped || this.hasFriendsScoped) ? this._realmOnlyMask() : this._envOnlyMask();
    const g = this.gone[s];
    if (g) for (const it of g) snap[it >>> 5] &= ~(1 << (it & 31));
    let n = 0;
    for (let k = 0; k < W; k++) {
      let word = snap[k] & realmMask[k];
      if (mask) word &= mask[k];
      if (exclParts && word) {
        let w2 = word;
        while (w2) {
          const b = 31 - Math.clz32(w2 & -w2); w2 &= w2 - 1;
          const it = (k << 5) + b;
          const tag = AbstractEngine.appTag(this._envApp(s, r, it));
          if (tag > 0 && exclParts.has(tag)) word &= ~(1 << b);
        }
      }
      snap[k] = word;
      n += popcnt(word);
    }
    const c = this.rej[s];
    if (c) {
      for (const [it, exp] of c) {
        if (isGcs && n >= 220) break;
        if (exp <= now) { c.delete(it); continue; }
        if ((this.itemScope[it] || 'realm') !== 'realm') continue;
        const wi = it >>> 5, bit = 1 << (it & 31);
        if (mask && !(mask[wi] & bit)) continue;
        if (!(snap[wi] & bit)) { snap[wi] |= bit; n++; }
      }
    }
    return { snap, n };
  }

  _guildSnapshot(s, now, sIdx = 0, bits = 0) {
    const m = this.m, W = m.W, base = s * W;
    const snap = m.hold.slice(base, base + W);
    const mask = bits ? this._shardMask(bits, sIdx) : null;
    const gMask = this._guildOnlyMask();
    const g = this.gone[s];
    if (g) for (const it of g) snap[it >>> 5] &= ~(1 << (it & 31));
    let n = 0;
    for (let k = 0; k < W; k++) {
      let word = snap[k] & gMask[k];
      if (mask) word &= mask[k];
      snap[k] = word;
      n += popcnt(word);
    }
    return { snap, n };
  }

  _guildShardBits(s) {
    let bits = 0;
    const total = this.guildCount[s];
    while (bits < 4 && total > 180 * (1 << bits)) bits++;
    return bits;
  }

  _envOnlyMask() {
    const m = this.m, nItems = m.items.length;
    if (this.envMaskItems === nItems && this.envMaskW === m.W && this.envMask) return this.envMask;
    const mask = new Uint32Array(m.W);
    for (let it = 0; it < nItems; it++) if (m.itemCls[it] !== 3) mask[it >>> 5] |= 1 << (it & 31);
    this.envMask = mask; this.envMaskItems = nItems; this.envMaskW = m.W;
    return mask;
  }

  _realmOnlyMask() {
    const m = this.m, nItems = m.items.length;
    if (this.rMaskItems === nItems && this.rMaskW === m.W && this.rMask) return this.rMask;
    const mask = new Uint32Array(m.W);
    for (let it = 0; it < nItems; it++) {
      if (m.itemCls[it] !== 3 && (this.itemScope[it] || 'realm') === 'realm') mask[it >>> 5] |= 1 << (it & 31);
    }
    this.rMask = mask; this.rMaskItems = nItems; this.rMaskW = m.W;
    return mask;
  }

  _guildOnlyMask() {
    const m = this.m, nItems = m.items.length;
    if (this.gMaskItems === nItems && this.gMaskW === m.W && this.gMask) return this.gMask;
    const mask = new Uint32Array(m.W);
    for (let it = 0; it < nItems; it++) {
      if (m.itemCls[it] !== 3 && this.itemScope[it] === 'guild') mask[it >>> 5] |= 1 << (it & 31);
    }
    this.gMask = mask; this.gMaskItems = nItems; this.gMaskW = m.W;
    return mask;
  }

  // Bit mask of the envelope items in shard idx of 2^bits (cert pseudo items excluded), rebuilt when items are added.
  _shardMask(bits, idx) {
    const m = this.m, nItems = m.items.length;
    if (this.maskItems !== nItems || this.maskW !== m.W) { this.masks = new Map(); this.maskItems = nItems; this.maskW = m.W; }
    const key = bits * 16 + idx;
    let mask = this.masks.get(key);
    if (!mask) {
      mask = new Uint32Array(m.W);
      const mod = 1 << bits;
      for (let it = 0; it < nItems; it++) {
        if (m.itemCls[it] !== 3 && AbstractEngine.shardByte(it) % mod === idx) mask[it >>> 5] |= 1 << (it & 31);
      }
      this.masks.set(key, mask);
    }
    return mask;
  }

  _fillStratifiedBatch(cands, maxN) {
    if (maxN <= 0 || !cands.length) return [];
    const items = this.m.items;
    if (cands.length === 1) return [cands[0]];
    const pC = [], rC = [], vC = [];
    for (let k = 0; k < cands.length; k++) {
      const it = cands[k], kind = items[it].kind;
      if (kind === 'P' || kind === 'D') pC.push(it);
      else if (kind === 'R') rC.push(it);
      else vC.push(it);
    }
    const byNewest = (a, b) => (items[b].t - items[a].t) || (a - b);
    if (pC.length > 1) pC.sort(byNewest);
    if (rC.length > 1) rC.sort(byNewest);
    if (vC.length > 1) vC.sort(byNewest);
    if (cands.length <= maxN) return pC.concat(rC, vC);
    let qP = Math.min(pC.length, Math.max(1, Math.floor(maxN * 0.4 + 0.5)));
    let qR = Math.min(rC.length, Math.max(1, Math.floor(maxN * 0.2 + 0.5)));
    let qV = Math.min(vC.length, Math.max(0, maxN - qP - qR));
    let rem = maxN - qP - qR - qV;
    if (rem > 0) { const add = Math.min(pC.length - qP, rem); qP += add; rem -= add; }
    if (rem > 0) { const add = Math.min(rC.length - qR, rem); qR += add; rem -= add; }
    if (rem > 0) { const add = Math.min(vC.length - qV, rem); qV += add; rem -= add; }
    const out = [];
    for (let k = 0; k < qP; k++) out.push(pC[k]);
    for (let k = 0; k < qR; k++) out.push(rC[k]);
    for (let k = 0; k < qV; k++) out.push(vC[k]);
    return out;
  }

  _selectInterestOrdered(rs, r, sp, cands) {
    if (cands.length <= 1) return cands;
    if (!this.world.installedApps) return this._fillStratifiedBatch(cands, this.BATCH_ITEMS);
    const fav = [], other = [];
    for (let k = 0; k < cands.length; k++) {
      const it = cands[k], app = this._envApp(rs, r, it);
      const isFav = app !== '__unscoped__' && this._isInstalledFor(rs, app);
      if (isFav) fav.push(it);
      else other.push(it);
    }
    if (!fav.length || !other.length) return this._fillStratifiedBatch(cands, this.BATCH_ITEMS);
    const out = this._fillStratifiedBatch(fav, this.BATCH_ITEMS);
    if (out.length < this.BATCH_ITEMS) {
      const tail = this._fillStratifiedBatch(other, this.BATCH_ITEMS - out.length);
      for (let k = 0; k < tail.length; k++) out.push(tail[k]);
    }
    return out;
  }

  _guildMissing(rs, e) {
    const m = this.m, W = m.W, base = rs * W, snap = e.snap, gone = this.gone[rs];
    const r = this.world.adPlayer[rs];
    const fp = e.gcs ? Math.pow(2, -(e.gcsP || 8)) : Math.pow(1 - Math.exp(-3 * e.n / 1024), 3);
    const gMask = this._guildOnlyMask();
    const mask = e.bits ? this._shardMask(e.bits, e.sIdx) : null;
    const cands = [];
    let fpItems = null;
    for (let k = 0; k < W; k++) {
      let word = m.hold[base + k] & gMask[k] & ~(k < snap.length ? snap[k] : 0);
      if (mask) word &= mask[k];
      while (word) {
        const b = 31 - Math.clz32(word & -word); word &= word - 1;
        const item = (k << 5) + b;
        if (gone && gone.has(item)) continue;
        if (this._rnd(rs) < fp) { this.st.bloomFalsePositives++; (fpItems || (fpItems = [])).push(item); continue; }
        cands.push(item);
      }
    }
    let c1 = this.gH1[rs], c2 = this.gH2[rs];
    for (let k = 0; k < cands.length; k++) {
      const it = cands[k];
      c1 = (c1 - AbstractEngine.mix(it * 2 + 1)) | 0;
      c2 = (c2 - AbstractEngine.mix(it * 2654435761 + 97)) | 0;
    }
    this.missFp = fpItems;
    this.missSubset = (c1 === e.gD1 && c2 === e.gD2) || e.gCnt === 0;
    return this._selectInterestOrdered(rs, r, -1, cands);
  }

  // Store.MissingForBloom / MissingForGcs: M13 interest-ordered missing-key selection + D1 exclParts + GCS 2^-P FP.
  _missing(rs, e, sp = -1) {
    const m = this.m, W = m.W, base = rs * W, snap = e.snap;
    const fp = e.gcs ? Math.pow(2, -(e.gcsP || 8)) : Math.pow(1 - Math.exp(-3 * e.n / 1024), 3);
    const cands = [];
    let fpItems = null;
    const gone = this.gone[rs];
    const r = this.world.adPlayer[rs];
    const rMask = (this.hasGroupScoped || this.hasGuildScoped || this.hasFriendsScoped) ? this._realmOnlyMask() : this._envOnlyMask();
    const mask = e.bits ? this._shardMask(e.bits, e.sIdx) : null;

    let staleExcl = false;
    const excl = e.exclParts || null;
    if (excl) {
      const myP = this.realmParts[rs];
      if (!myP || myP.size > 8) staleExcl = true;
      else {
        for (const [tag, reqFp] of excl) {
          const me = myP.get(tag);
          if (!me || !me.slugs || me.slugs.size !== 1 || me.fp !== reqFp) { staleExcl = true; break; }
        }
      }
    }
    this.missStaleExcl = staleExcl;

    for (let k = 0; k < W; k++) {
      let word = m.hold[base + k] & rMask[k] & ~(k < snap.length ? snap[k] : 0);
      if (mask) word &= mask[k];
      while (word) {
        const b = 31 - Math.clz32(word & -word);
        word &= word - 1;
        const item = (k << 5) + b;
        if (gone && gone.has(item)) continue;
        if (excl) {
          const tag = AbstractEngine.appTag(this._envApp(rs, r, item));
          if (tag > 0 && excl.has(tag)) continue;
        }
        if (this._rnd(rs) < fp) { this.st.bloomFalsePositives++; (fpItems || (fpItems = [])).push(item); continue; }
        cands.push(item);
      }
    }
    this.st.sAnswered++;
    let c1 = this.h1[rs], c2 = this.h2[rs], missBw = 0;
    for (let k = 0; k < cands.length; k++) {
      const it = cands[k];
      c1 = (c1 - AbstractEngine.mix(it * 2 + 1)) | 0;
      c2 = (c2 - AbstractEngine.mix(it * 2654435761 + 97)) | 0;
      missBw = (missBw + AbstractEngine.bucketWord(it)) % 65521;
    }
    let subset = !staleExcl && ((c1 === e.d1 && c2 === e.d2) || e.cnt === 0 || (e.d1 === 0 && e.d2 === 0));
    if (!subset && !staleExcl && e.sSum !== undefined) {
      const mod = 1 << e.bits, moff = rs * 8;
      let mSum = 0, mCnt = 0;
      if (mod <= 8) {
        for (let b = 0; b < 8; b++) {
          if (mod === 1 || (b % mod) === e.sIdx) { mSum = (mSum + this.bSum[moff + b]) % 65521; mCnt += this.bCnt[moff + b]; }
        }
      } else {
        for (let k = 0; k < W; k++) {
          let word = m.hold[base + k] & rMask[k] & mask[k];
          while (word) {
            const bit = 31 - Math.clz32(word & -word); word &= word - 1;
            const it = (k << 5) + bit;
            if (gone && gone.has(it)) continue;
            mSum = (mSum + AbstractEngine.bucketWord(it)) % 65521; mCnt++;
          }
        }
      }
      const remSum = (mSum - missBw + 65521) % 65521, remCnt = (mCnt - cands.length) & 255;
      if (e.sSum === remSum && e.sCnt === remCnt) subset = true;
    }
    const out = this._selectInterestOrdered(rs, r, sp, cands);
    this.missFp = fpItems;
    this.missSubset = subset;
    return out;
  }

  // The enqueue loop of Sync's S handler (9d4a68a): stop before an item whose cert + envelope frames would
  // overflow the frame budget, except for the first item. Returns how many items were queued.
  _serve(rs, r, sp, rec, cands, snap, fpItems, budget, viaG = false, now = 0, serveTag = 1) {
    let used = 0, sent = 0;
    for (let k = 0; k < cands.length; k++) {
      if (used >= budget) break;
      const n = this._sendEnvelopeTo(rs, r, sp, rec, cands[k], snap, fpItems, sent === 0 ? Infinity : budget - used, viaG, now, serveTag);
      if (n < 0) continue;
      used += n; sent++;
    }
    return sent;
  }

  // Sync's sendEnvelopeTo (fb309e0, 9d4a68a): the cert goes first only if the peer cannot be shown to hold it -
  // it is the author, our memo says so, or its Bloom summary (`snap`, plus the items that hit as false
  // positives) contains an envelope signed by that key. Returns the wire frames queued, or -1 if they would
  // not fit in `frameCap`.
  _sendEnvelopeTo(rs, r, sp, rec, item, snap, fpItems, frameCap = Infinity, viaG = false, now = 0, serveTag = 1) {
    const outC = viaG ? CH.GUILD : (this._isBnetPeer(r, sp) ? CH.BNET : CH.WHISPER);
    const outTo = viaG ? -1 : sp;
    let frames;
    if (this._isV2Dest(rs, r, outC, outTo)) {
      const v2Len = this._v2ItemBytes(rs, r, item, outC, { prevAuthor: -1, prevTs: -1e9, prevApp: null, ids: [] }).bytes;
      frames = v2Len <= 249 ? 1 : Math.ceil(v2Len / 246);
    } else {
      const len = this.itemLen[item];
      frames = len <= 250 ? 1 : Math.ceil(len / 215);
    }
    if (frames > frameCap) return -1;
    this.st.sAnswerEnvs++;
    const en = this._envEntry(item); en.serve = serveTag || 1;
    const fm = this.itemFrom[rs];
    en.from = (fm && fm.has(item)) ? fm.get(item) : (this.m.items[item].author === r ? -1 : sp);
    if (viaG) { en.c = CH.GUILD; en.to = -1; this._enqueue(rs, PRI_LOW, en); }
    else this._toPeer(rs, r, sp, en, PRI_LOW);
    return frames;
  }

  // Sync's certSentAt[certChanKey("GUILD", nil, kid)] after a cert went out on GUILD.
  _guildCertMark(rs, r, a, now) {
    if (a === r) { this.certGuild[rs] = now; return; }
    (this.relayCert[rs] || (this.relayCert[rs] = new Map())).set(a, now);
  }

  _bloomHasAuthor(rs, author, snap, fpItems) {
    const list = this.authorAll.get(author);
    if (!list) return false;
    const m = this.m, base = rs * m.W;
    for (let k = 0; k < list.length; k++) {
      const it = list[k], wi = it >>> 5, bit = 1 << (it & 31);
      if ((m.hold[base + wi] & bit) && wi < snap.length && (snap[wi] & bit)) return true;
    }
    if (fpItems) for (const it of fpItems) if (this.m.items[it].author === author) return true;
    return false;
  }

  // ------------------------------------------------------------------- tick
  _tick(s, now) {
    const w = this.world, p = w.adPlayer[s];
    if (w.combat[p]) return;
    this._drainEphemAndVotes(s, p, now);
    if (this.nextGuild[s] !== this.nextGuild[s]) this.nextGuild[s] = now + 4 + this._rnd(s) * 18;
    if (this.nextGroup[s] !== this.nextGroup[s]) this.nextGroup[s] = now + 5 + this._rnd(s) * 15;
    if (this.nextFriends[s] !== this.nextFriends[s]) this.nextFriends[s] = now + 3 + this._rnd(s) * 12;

    const sl = this.slots[s];
    if (sl && sl.size) {
      let fired = 0;
      for (const [peer, slot] of sl) {
        if (now < slot.due) continue;
        sl.delete(peer);
        const known = this._knownDigest(s, peer, this._peek(s, peer), false, 0, 0);
        if (!(known && this.kd1 === this.h1[s] && this.kd2 === this.h2[s]) && fired < 2) {
          if (this._sendSyncSummary(s, p, peer, slot.d1, slot.d2, true, now, 'sSlot')) fired++;
        }
      }
    }
    this._followUps(s, p, now);

    // Drain the jittered, echo-cancelled guild relays: at most 2 envelopes per tick (621840d).
    const inGuild = w.guild[p] >= 0;
    const rq = this.relay[s];
    if (inGuild && rq && rq.size) {
      let relayed = 0;
      for (const [item, due] of rq) {
        if (now < due) continue;
        rq.delete(item);
        const e = this._envEntry(item); e.c = CH.GUILD; e.to = -1;
        const fm = this.itemFrom[s];
        e.from = (fm && fm.has(item)) ? fm.get(item) : -2;
        this._enqueue(s, PRI_LOW, e);
        this.st.guildRelayed++;
        if (++relayed >= 2) break;
      }
    }

    if (inGuild && this.guildSlot[s] && now >= this.guildSlot[s].due) {
      const gs = this.guildSlot[s];
      this.guildSlot[s] = null;
      if (!(gs.gD1 === this.gH1[s] && gs.gD2 === this.gH2[s])) {
        let pgs = this.peerGuildSyncAt[s];
        if (!pgs) pgs = this.peerGuildSyncAt[s] = new Map();
        const lastGAt = pgs.get(gs.target) || -999;
        if (now - lastGAt >= 5.0) {
          pgs.set(gs.target, now);
          const myGBits = gs.sBits != null ? gs.sBits : this._guildShardBits(s);
          const sIdx = (gs.sIdx || 0) % (1 << myGBits);
          this._enqueue(s, PRI_LOW, this._guildSummaryEntry(s, gs.target, 'Q', now, sIdx, myGBits));
        }
      }
    }
    if (inGuild && this.nextGuildScope[s] === this.nextGuildScope[s] && now >= this.nextGuildScope[s]) {
      this.nextGuildScope[s] = NaN;
      this.lastGuildScopeAnn[s] = now;
      if (this.guildCount[s] > 0) this._enqueue(s, PRI_LOW, this._guildBeaconEntry(s));
    }

    if (inGuild && now >= this.nextGuild[s]) {
      let curInt = this.guildInt[s];
      if (now - this.guildIntAt[s] >= curInt) { curInt = Math.min(1800, curInt * 3); this.guildInt[s] = curInt; this.guildIntAt[s] = now; }
      this.nextGuild[s] = now + curInt + this._rnd(s) * Math.min(240, this._crowd(s, p, CH.GUILD, now) * 2.5);
      const b = this._beacon(s); b.c = CH.GUILD; b.to = -1; b.kT = K_BEACON; b.kR = 0;
      this._enqueue(s, PRI_LOW, b);
      if (this.guildCount[s] > 0 && !this._isV2Dest(s, p, CH.GUILD, -1)) {
        this.lastGuildScopeAnn[s] = now;
        this._enqueue(s, PRI_LOW, this._guildBeaconEntry(s));
      }
    }
    const gc = w.groupChan(p);
    if (gc >= 0 && now >= this.nextGroup[s]) {
      let curInt = this.groupInt[s];
      if (now - this.groupIntAt[s] >= curInt) { curInt = Math.min(1800, curInt * 3); this.groupInt[s] = curInt; this.groupIntAt[s] = now; }
      this.nextGroup[s] = now + curInt + this._rnd(s) * 30;
      const b = this._beacon(s); b.c = gc; b.to = -1; b.kT = K_BEACON; b.kR = 0;
      this._enqueue(s, PRI_LOW, b);
    }
    if (now >= this.nextFriends[s]) {
      const { active, kActive } = this._selectBridges(s, p, now);
      const gCrowd = inGuild ? this._crowd(s, p, CH.GUILD, now) : 0;
      const maxUnp = (gCrowd <= 6 && active.length < kActive) ? 32 : 5;
      const lonely = kActive > 0 && active.length === 0;
      const wantProbe = lonely || (active.length < kActive && this.unpSent[s] < maxUnp);
      const fBase = wantProbe ? Math.min(35, this.BF * 0.25) : Math.min(65, this.BF * 0.4);
      this.nextFriends[s] = now + fBase + this._rnd(s) * 20;
      if (kActive > 0) this._beaconFriends(s, p, 2, now, false);
    }
    if (this.dirtyAt[s] === this.dirtyAt[s] && now >= this.dirtyAt[s]) {
      const from = this.dirtyFrom[s], fromPeer = this.dirtyPeer[s];
      const needG = this.dirtyNeedG[s] === 1, uni = this.dirtyUni[s] === 1;
      this.dirtyAt[s] = NaN; this.dirtyPeer[s] = -1; this.dirtyGRelay[s] = 0; this.dirtyNeedG[s] = 0; this.dirtyUni[s] = 0; this.dirtyItem[s] = -1;
      this.lastDirtySent[s] = now;
      const bcastFrom = (from >= 0 && from !== CH.WHISPER && from !== CH.BNET) ? from : -1;
      if (needG && inGuild) {
        if (uni || this._rnd(s) <= Math.min(1, 2.0 / this._crowd(s, p, bcastFrom >= 0 ? bcastFrom : CH.PARTY, now))) {
          this.guildInt[s] = this.BG; this.guildIntAt[s] = now;
          const v = now + 1 + this._rnd(s) * 3;
          if (!(this.nextGuild[s] <= v)) this.nextGuild[s] = v;
        }
      }
      if (gc >= 0 && from !== gc) {
        if (uni || this._rnd(s) <= Math.min(1, 2.0 / this._crowd(s, p, bcastFrom >= 0 ? bcastFrom : CH.GUILD, now))) {
          this.groupInt[s] = this.BG; this.groupIntAt[s] = now;
          const v = now + 1 + this._rnd(s) * 3;
          if (!(this.nextGroup[s] <= v)) this.nextGroup[s] = v;
        }
      }
      const { active } = this._selectBridges(s, p, now);
      if (active.length > 0 && (uni || this._rnd(s) <= Math.min(1, 1.25 / this._crowd(s, p, bcastFrom >= 0 ? bcastFrom : CH.GUILD, now)))) {
        this._forwardDirtyBridges(s, p, uni && !inGuild ? 2 : 1, now, fromPeer, uni);
      }
    }
    if (now - this.lastProbe[s] >= this.probeInt[s]) {
      this.lastProbe[s] = now;
      if (!inGuild && gc < 0 && this.realmCount[s] === 0 && this.lastRx[s] < 0) {
        this.probeInt[s] = Math.min(960, this.probeInt[s] * 2);
        const m = this.contacts[s];
        if (m) for (const [peer, r] of m) {
          if (r.t > -Infinity && !(r.off > now) && now - r.t <= 6 * 3600) {
            const b = this._beacon(s); b.c = CH.WHISPER; b.to = peer; b.kT = K_PROBE; b.kR = peer;
            this._enqueue(s, PRI_LOW, b);
            break;
          }
        }
      }
    }
  }

  // --------------------------------------------------------- world callbacks
  has(player, item) {
    const s = this.world.slot[player];
    return s >= 0 ? this._inStore(s, player, item) : false;
  }

  _payloadLen(a, author) {
    const c = this.cal, nl = this.nameLen[author];
    const appAdj = (a.app ? a.app.length : 7) - 7;
    const extAdj = a.ext ? 5 : 0;
    const scAdj = (a.scope && a.scope !== 'realm') ? (3 + a.scope.length) : 0;
    if (a.kind === 'P') return Math.round(c.P_base + nl + appAdj + c.P_ratio * ((a.titleLen || 0) + (a.bodyLen || 0))) + extAdj + scAdj;
    if (a.kind === 'R') return Math.round(c.R_base + nl + appAdj + c.P_ratio * 0 + c.R_ratio * (a.bodyLen || 0)) + scAdj;
    return c.V_base + nl + (a.val < 0 ? 1 : 0) + scAdj;
  }

  _newItem(a, author, target, t) {
    const app = a.app || 'scrolls';
    const scope = a.scope || 'realm';
    const item = this.m.newItem(a.kind, author, t, { app, scope });
    this.itemLen[item] = this._payloadLen(a, author);
    this.itemTitleLen[item] = a.kind === 'P' ? (a.titleLen || 0) : 0;
    this.itemBodyLen[item] = (a.kind === 'P' || a.kind === 'R') ? (a.bodyLen || 0) : 0;
    this.itemRoot[item] = a.kind === 'R' ? target : -1;
    this.itemApp[item] = (a.kind === 'P' || a.kind === 'R') ? app : null;
    this.itemScope[item] = scope;
    if (scope === 'group') this.hasGroupScoped = true;
    else if (scope === 'guild') this.hasGuildScoped = true;
    else if (scope === 'friends') this.hasFriendsScoped = true;
    this.itemExt[item] = a.ext ? 1 : 0;
    this.itemVal[item] = a.kind === 'V' ? (a.val || 0) : 0;
    this.itemTarget[item] = a.kind === 'V' ? target : -1;
    if (a.kind !== 'V') {
      let list = this.authorItems.get(author);
      if (!list) { list = []; this.authorItems.set(author, list); }
      list.push(item);
    } else {
      let vl = this.authorVotes.get(author);
      if (!vl) { vl = []; this.authorVotes.set(author, vl); }
      vl.push(item);
      if (target >= 0) {
        let tv = this.targetVotes.get(target);
        if (!tv) { tv = []; this.targetVotes.set(target, tv); }
        tv.push(item);
      }
    }
    let all = this.authorAll.get(author);
    if (!all) { all = []; this.authorAll.set(author, all); }
    all.push(item);
    this.voteOlder[item] = -1; this.voteNewer[item] = -1;
    if (a.kind === 'V' && target >= 0) {
      // A changed vote is a new version (new item) of the same slot (voter, target).
      const key = author * 1048576 + target, prev = this.voteSlot.get(key);
      if (prev !== undefined) { this.voteOlder[item] = prev; this.voteNewer[prev] = item; }
      this.voteSlot.set(key, item);
    }
    return item;
  }

  preseed(list) {
    const w = this.world, m = this.m;
    for (const it of list) {
      let author = it.author;
      if (w.cold[author]) continue;
      if (it.kind !== 'P' && !(it.seedPost.item >= 0)) continue;
      const item = this._newItem(it, author, it.kind === 'P' ? -1 : it.seedPost.item, -1);
      it.item = item;
      const app = this.itemApp[item] || '__unscoped__';
      const scItem = this.itemScope[item] || 'realm';
      for (let s = 0; s < this.n; s++) {
        const p = w.adPlayer[s];
        if (w.cold[p]) continue;
        if (p !== author) {
          if (scItem === 'guild' && (w.guild[p] < 0 || w.guild[p] !== w.guild[author])) continue;
          if (this.relayInstallersOnly && it.kind !== 'V' && !w.installedApps[s].has(app)) continue;
        }
        m.gainCert(p, author, -1);
        if (p !== author && it.kind !== 'V') {
          const mine = this.authorItems.get(author);
          let heldApp = 0, heldGlobal = 0;
          for (let k = 0; k < mine.length; k++) {
            const mk = mine[k];
            if (m.has(p, mk)) { heldGlobal++; if ((this.itemApp[mk] || '__unscoped__') === app) heldApp++; }
          }
          if (heldApp >= this.QUOTA_UNVERIFIED || heldGlobal >= this.QUOTA_UNVERIFIED_GLOBAL) continue;
        }
        m.gain(p, item, -1);
        if (it.kind === 'P' || it.kind === 'R') this._rememberTargetApp(s, item, app);
        this._mixItem(s, item);
        this.envCount[s]++;
        if (this.envCount[s] > this.MAX_ENVS) this._gc(s, p, 0);
      }
    }
  }

  publish(a, actor, target, t) {
    this._now = t;
    const s = this.world.slot[actor];
    const prevD1 = this.h1[s], prevD2 = this.h2[s];
    const item = this._newItem(a, actor, target, t);
    this.m.gain(actor, item, t);
    if (a.kind === 'P' || a.kind === 'R') this._rememberTargetApp(s, item, a.app || 'scrolls');
    if (this.voteOlder[item] >= 0) this._dropOlderVotes(s, actor, item);
    this._mixItem(s, item);
    this.envCount[s]++;
    if ((a.scope || 'realm') === 'friends') {
      let of = this.ownFriends[s];
      if (!of) of = this.ownFriends[s] = [];
      of.push(item);
    } else if ((a.scope || 'realm') === 'group') {
      (this.itemGroupEpoch[s] || (this.itemGroupEpoch[s] = new Map())).set(item, this.groupEpoch[s]);
    }
    if (this.envCount[s] > this.MAX_ENVS) this._gc(s, actor, t);
    this.m.trackCert(actor, t);
    this.m.content(a.kind === 'V' ? 1 : (a.titleLen || 0) + a.bodyLen);
    if (a.kind === 'V' && target >= 0 && !this.world.combat[actor]) {
      let lv = this.lastVoteOut[s];
      if (!lv) lv = this.lastVoteOut[s] = new Map();
      const lastAt = lv.get(target);
      if (lastAt !== undefined && t - lastAt < this.VOTE_DEBOUNCE_SEC) {
        let pv = this.pendVoteOut[s];
        if (!pv) pv = this.pendVoteOut[s] = new Map();
        const ex = pv.get(target);
        if (ex) ex.item = item;
        else pv.set(target, { item, prevD1, prevD2, due: lastAt + this.VOTE_DEBOUNCE_SEC });
        this.pendDefer.add(s);
        return item;
      }
      lv.set(target, t);
    }
    this._broadcastEnvelope(s, actor, item, t, prevD1, prevD2);
    this._flush(s, t);
    return item;
  }

  _purgeScopeForSlot(s, targetScope) {
    const m = this.m, W = m.W, base = s * W, hold = m.hold, itemCls = m.itemCls;
    const r = this.world.adPlayer[s], gone = this.gone[s];
    for (let k = 0; k < W; k++) {
      let word = hold[base + k];
      while (word) {
        const b = 31 - Math.clz32(word & -word); word &= word - 1;
        const it = (k << 5) + b;
        if (itemCls[it] === 3 || (gone && gone.has(it))) continue;
        if ((this.itemScope[it] || 'realm') === targetScope) {
          if (m.lose(r, it)) {
            this._mixItem(s, it, -1);
            this.envCount[s]--;
          }
        }
      }
    }
  }

  onLogin(i, cold, t) {
    const s = this.world.slot[i];
    this.groupEpoch[s]++;
    this.lastGroupOf[s] = this.world.groupOf[i];
    // Fresh Lua session: queues, timers and per-session memos reset; the peer table (SavedVariables) survives.
    this.q[s] = null; this.intBuckets[s] = null; this.itemFrom[s] = null; this.qn[s] = 0; this.qk[s] = null; this.qk2[s] = null;
    this.qBnet[s] = 0; this.qWh[s] = 0; this.qBc[s] = 0; this.whMinAt[s] = Infinity; this.minLowExp[s] = Infinity;
    this.slots[s] = null; this.pendCert[s] = null; this.rej[s] = null; this.fu[s] = null; this.syncRecent[s] = null;
    this._clearCatchUp(s); this.relay[s] = null; this.relayCert[s] = null; this.unpSent[s] = 0;
    this.nextGuildScope[s] = NaN; this.lastGuildScopeAnn[s] = -999; this.guildSlot[s] = null;
    this.peerGuildSyncAt[s] = null; this.guildAnnPeers[s] = null; this.guildHasV1[s] = 0; this.guildPeerFeat[s] = null;
    this.friendEnvSent[s] = null; this.lastVoteOut[s] = null; this.pendVoteOut[s] = null;
    this.ephemLast[s] = null; this.ephemPend[s] = null; this.pendDefer.delete(s);
    this.tokens[s] = this.BURST; this.tokLast[s] = NaN; this.tokBc[s] = this.tokWh[s] = this.MSG_BURST; this.tokBn[s] = this.BNET_MSG_BURST; this.whTargets[s] = null;
    this.certGuild[s] = this.certGroup[s] = -1e9;
    this.dirtyAt[s] = NaN; this.dirtyPeer[s] = -1; this.dirtyGRelay[s] = 0; this.dirtyNeedG[s] = 0; this.dirtyUni[s] = 0; this.dirtyItem[s] = -1; this.lastDirtySent[s] = -999;
    this.lastProbe[s] = -999; this.probeInt[s] = 120; this.lastRx[s] = -1e9;
    this.guildInt[s] = this.BG; this.guildIntAt[s] = t;
    this.groupInt[s] = this.BG; this.groupIntAt[s] = t;
    const m = this.contacts[s];
    if (m) for (const r of m.values()) {
      r.syncAt = -999; r.hasSd = false; r.certU = -1e9; r.kids = null; r.fbAt = NaN; r.fbMiss = 0; r.fbNext = -999;
      r.stTries = 0; r.cursor = -1; r.rx = 0; r.rxF = 0; r.lastIn = -999; r.brepAt = -999; r.bSentAt = -999;
      r.pbHas = false; r.exHas = false; r.idleHas = false; r.idleStep = 0; r.idleAt = 0;
      r.feat = 1; r.isV1 = false; r.holdsMyKey = false; r.partsHas = false; r.parts = null; r.gHas = false;
    }
    this.nextGuild[s] = t + 4 + this._rnd(s) * 16;
    this.nextFriends[s] = t + 3 + this._rnd(s) * 10;
    this.nextGroup[s] = NaN;
    const b = (this.stepIdx + Math.floor(this._rnd(s) * this.ticksEvery)) % this.ticksEvery;
    this.bucketOf[s] = b; this.bucketPos[s] = this.buckets[b].length; this.buckets[b].push(s);
  }

  onLogout(i) {
    const s = this.world.slot[i], b = this.bucketOf[s];
    if (b >= 0) {
      const list = this.buckets[b], pos = this.bucketPos[s], last = list.pop();
      if (last !== s) { list[pos] = last; this.bucketPos[last] = pos; }
      this.bucketOf[s] = -1;
    }
    this.q[s] = null; this.intBuckets[s] = null; this.itemFrom[s] = null; this.qn[s] = 0; this.qk[s] = null; this.qk2[s] = null;
    this.qBnet[s] = 0; this.qWh[s] = 0; this.qBc[s] = 0; this.whMinAt[s] = Infinity; this.minLowExp[s] = Infinity;
    this.pendVoteOut[s] = null; this.ephemPend[s] = null; this.pendDefer.delete(s);
  }

  onRoster(i) {
    const s = this.world.slot[i];
    const curG = this.world.groupOf[i];
    if (curG !== this.lastGroupOf[s]) {
      if (this.lastGroupOf[s] >= 0 || curG < 0) this.groupEpoch[s]++;
      this.lastGroupOf[s] = curG;
    }
    const v = this.world.t + 3 + this._rnd(s) * 6;
    if (!(this.nextGroup[s] <= v)) this.nextGroup[s] = v;
  }
  onFriendOnline(i) {
    const s = this.world.slot[i], v = this.world.t + 2 + this._rnd(s) * 4;
    if (!(this.nextFriends[s] <= v)) this.nextFriends[s] = v;
  }
  onCombat() {}

  // -------------------------------------------------------------------- step
  step(t) {
    this._now = t;
    const w = this.world;
    // 1. deliver what was sent during the previous step
    const batch = this.pend; this.pend = [];
    const nf = this.notFound; this.notFound = [];
    for (let k = 0; k < nf.length; k += 2) {
      // "No player named X": Sync marks the peer offline for 30 minutes.
      const s = nf[k], peer = nf[k + 1];
      if (!w.online[w.adPlayer[s]]) continue;
      this._rec(s, peer).off = t + 1800;
      if (this.serving[s]) this.serving[s].delete(peer);
      if (this.chosen[s]) this.chosen[s].delete(peer);
      this._fuDel(s, peer); this._slotDel(s, peer);
    }
    for (let k = 0; k < batch.length; k++) {
      const f = batch[k], e = f.e;
      if (e.tag === TAG.B || e.tag === TAG.S) { this.annD1[f.s] = e.d1; this.annD2[f.s] = e.d2; this.annHas[f.s] = 1; }
      if (e.tag === TAG.B) {
        this.annCnt[f.s] = e.cnt;
        if (e.bSum) {
          this.annBD1[f.s] = e.d1; this.annBD2[f.s] = e.d2; this.annBHas[f.s] = 1;
          const bo = f.s * 8;
          for (let b = 0; b < 8; b++) { this.annBSum[bo + b] = e.bSum[b]; this.annBCnt[bo + b] = e.bCnt[b]; }
        }
      }
      if (f.aud) {
        const st = f.st, sp = w.adPlayer[f.s];
        st.note(f.s, t);
        if (e.tag === TAG.B) st.certB.set(sp, t);
        else if (e.tag === TAG.K) st.certK.set(e.a, t);
        const crowdBase = e.tag === TAG.B ? st.count(t - 300, t) : 1;
        const aud = f.aud, online = w.online, slot = w.slot;
        for (let j = 0; j < aud.length; j++) {
          const r = aud[j];
          if (r !== sp && online[r]) this._recv(r, slot[r], f, crowdBase, t);
        }
      } else if (w.online[f.to]) {
        this._recv(f.to, w.slot[f.to], f, 1, t);
      }
    }
    // 2. Drain sub-second debounced votes & coalesced ephemerals (Sync fastTick) + Wire.Flush
    if (this.pendDefer.size) {
      for (const s of this.pendDefer) {
        const p = w.adPlayer[s];
        if (!w.online[p]) { this.pendDefer.delete(s); continue; }
        this._drainEphemAndVotes(s, p, t);
        if ((!this.ephemPend[s] || !this.ephemPend[s].size) && (!this.pendVoteOut[s] || !this.pendVoteOut[s].size)) {
          this.pendDefer.delete(s);
        }
      }
    }
    const act = this.active, adPlayer = w.adPlayer, online = w.online;
    let keep = 0;
    for (let k = 0; k < act.length; k++) {
      const s = act[k], p = adPlayer[s];
      if (this.qn[s] > 0 && online[p]) this._flush(s, t);
      if (this.qn[s] > 0 && online[p]) act[keep++] = s; else this.isActive[s] = 0;
    }
    act.length = keep;
    // 3. Sync.Tick for the nodes whose 2 s heartbeat lands on this step
    const bucket = this.buckets[this.stepIdx % this.ticksEvery];
    for (let k = 0; k < bucket.length; k++) this._tick(bucket[k], t);
    this.stepIdx++;
  }

  digestStats() {
    const on = this.world.onlineAd, slot = this.world.slot, counts = new Map();
    let best = 0;
    for (let k = 0; k < on.length; k++) {
      const s = slot[on[k]];
      const key = (this.h1[s] >>> 0) * 2097152 + ((this.h2[s] >>> 0) & 0x1fffff);
      const c = (counts.get(key) || 0) + 1;
      counts.set(key, c);
      if (c > best) best = c;
    }
    return { modalShare: on.length ? best / on.length : 1, distinct: counts.size };
  }

  stats() {
    let depth = 0;
    for (let s = 0; s < this.n; s++) depth += this.qn[s];
    return { ...this.st, queueDepthAtEnd: depth };
  }
}

module.exports = { AbstractEngine, DEFAULT_CAL };
