'use strict';
// The World: a layered, time-varying player graph that is independent of the
// protocol engine. It owns
//   * the static topology  - realms, factions, heavy-tailed guilds, adoption,
//                            character-friend and Battle.net friend graphs
//   * the dynamic topology - login/logout sessions, zone/cell movement (yell
//                            range), parties/raids forming and dissolving,
//                            combat, AFK
//   * the user activity    - who posts / replies / votes and when
// and exposes the live channel membership (who would the server deliver a
// GUILD / PARTY / RAID / YELL frame to right now).
//
// All randomness comes from seed-derived sub-streams, and nothing here depends
// on engine state, so the full-fidelity and abstract engines replay the exact
// same world. (One exception: a reply/vote needs an actor who already holds the
// post; see _doAction.)

const { substream, gauss, expo, lognormal, poisson, powerLawInt, makeSampler, EventHeap } = require('./rng');

const CH = { GUILD: 0, PARTY: 1, RAID: 2, YELL: 3, WHISPER: 4, BNET: 5 };
const CH_NAMES = ['GUILD', 'PARTY', 'RAID', 'YELL', 'WHISPER', 'BNET'];

const EV_SESS = 1, EV_MOVE = 2, EV_COMBAT = 3, EV_GFORM_PARTY = 4, EV_GFORM_RAID = 5,
  EV_GEND = 6, EV_GCOMBAT = 7, EV_ACTION = 8, EV_SCHED = 9, EV_SCRIPT = 10;

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
  return arr;
}

function rangeVal(v, rng) {
  return Array.isArray(v) ? v[0] + rng() * (v[1] - v[0]) : v;
}

class World {
  constructor(sc) {
    this.sc = sc;
    this.N = sc.players;
    this.t = 0;
    this.hooks = {};
    this.heap = new EventHeap(Math.max(1024, this.N * 2));
    this.stats = { logins: 0, logouts: 0, moves: 0, partiesFormed: 0, raidsFormed: 0, actionsDone: 0, actionsSkipped: 0 };
    this._buildStatic();
    this._buildActions();
  }

  // ------------------------------------------------------------------ static
  _buildStatic() {
    const sc = this.sc, N = this.N;
    const rng = substream(sc.seed, 'topology');
    const R = this.R = Math.max(1, sc.realms.count | 0);

    this.realm = new Uint16Array(N);
    this.faction = new Uint8Array(N);       // 0 = Alliance, 1 = Horde
    this.guild = new Int32Array(N).fill(-1);
    this.adopter = new Uint8Array(N);
    this.slot = new Int32Array(N).fill(-1); // dense adopter index

    // Realms: contiguous blocks, optionally skewed in size.
    const rw = []; let rwSum = 0;
    for (let r = 0; r < R; r++) { const w = Math.pow(r + 1, -(sc.realms.sizeSkew || 0)); rw.push(w); rwSum += w; }
    let cursor = 0;
    for (let r = 0; r < R; r++) {
      const cnt = r === R - 1 ? N - cursor : Math.round(N * rw[r] / rwSum);
      for (let i = cursor; i < Math.min(N, cursor + cnt); i++) this.realm[i] = r;
      cursor = Math.min(N, cursor + cnt);
    }
    const pools = this.pools = [];           // pools[r][f] = player ids
    for (let r = 0; r < R; r++) pools.push([[], []]);
    for (let i = 0; i < N; i++) {
      const f = rng() < sc.realms.allianceShare ? 0 : 1;
      this.faction[i] = f;
      pools[this.realm[i]][f].push(i);
    }

    // Guilds: heavy-tailed sizes, each confined to one (realm, faction).
    const G = sc.guilds;
    this.guilds = [];
    const addGuild = (r, f, ids) => {
      const gid = this.guilds.length;
      const members = Int32Array.from(ids);
      for (let k = 0; k < members.length; k++) this.guild[members[k]] = gid;
      this.guilds.push({ id: gid, realm: r, faction: f, members });
    };
    const shuffled = [];
    for (let r = 0; r < R; r++) shuffled.push([shuffle(pools[r][0].slice(), rng), shuffle(pools[r][1].slice(), rng)]);
    if (Array.isArray(G.fixed)) {
      // Explicit sizes: numbers are dealt round-robin over non-empty (realm, faction) pools,
      // { size, realm, faction } pins a guild. Players left over stay unguilded.
      const order = [];
      for (let r = 0; r < R; r++) for (let f = 0; f < 2; f++) if (shuffled[r][f].length) order.push([r, f]);
      const used = shuffled.map(() => [0, 0]);
      G.fixed.forEach((entry, k) => {
        const [r, f] = typeof entry === 'object' ? [entry.realm || 0, entry.faction || 0] : order[k % order.length];
        const want = typeof entry === 'object' ? entry.size : entry;
        const pool = shuffled[r][f], p = used[r][f];
        const size = Math.min(want, pool.length - p);
        if (size > 0) { addGuild(r, f, pool.slice(p, p + size)); used[r][f] = p + size; }
      });
    } else {
      for (let r = 0; r < R; r++) {
        for (let f = 0; f < 2; f++) {
          const pool = shuffled[r][f];
          let quota = Math.round(pool.length * G.guildedShare), p = 0;
          while (quota > 0 && p < pool.length) {
            const size = Math.min(powerLawInt(rng, Math.max(1, G.minSize), Math.max(G.minSize, G.maxSize), G.sizeAlpha), quota, pool.length - p);
            if (size <= 0) break;
            addGuild(r, f, pool.slice(p, p + size));
            p += size; quota -= size;
          }
        }
      }
    }

    // Adoption: exact count, with per-guild propensity so adopters cluster.
    const A = sc.adoption;
    const sigma = 1.2 * (A.guildCorrelation || 0);
    const gProp = this.guilds.map(() => Math.exp(sigma * gauss(rng) - 0.5 * sigma * sigma));
    const score = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const p = this.guild[i] >= 0 ? gProp[this.guild[i]] : 1;
      score[i] = (rng() + 1e-12) / p;
    }
    const order = Array.from({ length: N }, (_, i) => i).sort((a, b) => score[a] - score[b]);
    const nAd = Math.max(2, Math.min(N, Math.round(A.rate * N)));
    for (let k = 0; k < nAd; k++) this.adopter[order[k]] = 1;
    this.adPlayer = new Int32Array(nAd);
    let s = 0;
    for (let i = 0; i < N; i++) if (this.adopter[i]) { this.slot[i] = s; this.adPlayer[s++] = i; }
    this.nAdopters = nAd;
    for (const g of this.guilds) {
      let c = 0;
      for (let k = 0; k < g.members.length; k++) c += this.adopter[g.members[k]];
      g.adopters = c;
    }

    // Friend graphs.
    this.offRealmEdges = { friends: 0, bnet: 0 };   // edges to players on realms that are not simulated (offRealm)
    this.charFriends = this._buildGraph(sc.friends, false, substream(sc.seed, 'friends'));
    this.bnetFriends = this._buildGraph(sc.bnet, true, substream(sc.seed, 'bnet'));

    // Activity weights (adopters only). Heavy skew: few posters, many lurkers.
    const act = sc.activity;
    const arng = substream(sc.seed, 'activity-weights');
    const postW = new Float64Array(nAd), voteW = new Float64Array(nAd);
    const posters = [];
    for (let k = 0; k < nAd; k++) {
      if (arng() >= act.lurkerShare) posters.push(k);
      voteW[k] = lognormal(arng, 1, 0.8);
    }
    if (!posters.length) posters.push(0);
    shuffle(posters, arng);
    posters.forEach((k, rank) => { postW[k] = Math.pow(rank + 1, -act.posterZipf); });
    this.postSampler = makeSampler(postW);
    this.voteSampler = makeSampler(voteW);
    this.nPosters = posters.length;

    // Cells (yell-range neighbourhoods). Capital hubs are faction-specific.
    const W = sc.world;
    this.cells = [];       // { realm, faction (-1 shared), zone, hub }
    this.hubSamplers = []; // [r][f] -> { ids, sampler }
    this.worldSamplers = [];
    let zoneId = 0;
    // Layering: WoW shards crowded areas, and yell range only ever covers a bounded crowd. If the
    // busiest cell would hold more than cellCap players, the cell set is replicated into layers.
    const hubTime = W.hubShare * W.dwellHubSec / Math.max(1e-9, W.hubShare * W.dwellHubSec + (1 - W.hubShare) * W.dwellWorldSec);
    let hubW = 0, hubTop = 0;
    for (let h = 0; h < W.hubsPerFaction; h++) for (let c = 0; c < W.hubCells; c++) { const v = Math.pow(h + 1, -1.5) * Math.pow(c + 1, -1.2); hubW += v; hubTop = Math.max(hubTop, v); }
    let zoneW = 0;
    for (let z = 0; z < W.zones; z++) zoneW += Math.pow(z + 1, -1.0) * W.cellsPerZone;
    const cap = W.cellCap > 0 ? W.cellCap : Infinity;
    this.layers = [];
    for (let r = 0; r < R; r++) {
      const hs = [];
      const realmOnline = (pools[r][0].length + pools[r][1].length) * sc.sessions.initialOnline;
      const worldLayers = Math.max(1, Math.ceil(realmOnline * (1 - hubTime) / Math.max(1e-9, zoneW) / cap));
      for (let f = 0; f < 2; f++) {
        const ids = [], w = [];
        const hubLayers = Math.max(1, Math.ceil(pools[r][f].length * sc.sessions.initialOnline * hubTime * hubTop / Math.max(1e-9, hubW) / cap));
        this.layers.push(hubLayers);
        for (let h = 0; h < W.hubsPerFaction; h++) {
          for (let c = 0; c < W.hubCells * hubLayers; c++) {
            ids.push(this.cells.length);
            // First capital dominates; inside a capital the first cell (AH) dominates.
            w.push(Math.pow(h + 1, -1.5) * Math.pow((c % W.hubCells) + 1, -1.2));
            this.cells.push({ realm: r, faction: f, zone: zoneId, hub: 1 });
          }
          zoneId++;
        }
        hs.push({ ids, sampler: makeSampler(w) });
      }
      this.hubSamplers.push(hs);
      const ids = [], w = [];
      for (let z = 0; z < W.zones; z++) {
        for (let c = 0; c < W.cellsPerZone * worldLayers; c++) {
          ids.push(this.cells.length);
          w.push(Math.pow(z + 1, -1.0));
          this.cells.push({ realm: r, faction: -1, zone: zoneId, hub: 0 });
        }
        zoneId++;
      }
      this.worldSamplers.push({ ids, sampler: makeSampler(w) });
    }
    this.nZones = zoneId;

    // Dynamic state.
    this.online = new Uint8Array(N);
    this.cold = new Uint8Array(N);
    this.afk = new Uint8Array(N);
    this.combat = new Uint8Array(N);
    this.instance = new Uint8Array(N);
    this.cell = new Int32Array(N).fill(-1);
    this.groupOf = new Int32Array(N).fill(-1);
    this.loginAt = new Float64Array(N).fill(-1);
    this.cellAt = new Float64Array(N);
    this.nextSess = new Float64Array(N).fill(-1);
    this.nextMove = new Float64Array(N).fill(-1);
    this.nextCombat = new Float64Array(N).fill(-1);
    this.onlineSec = new Float64Array(N);
    this.onlineAll = []; this.posOnline = new Int32Array(N).fill(-1);
    this.onlineAd = []; this.posOnlineAd = new Int32Array(N).fill(-1);
    this.guildOn = this.guilds.map(() => []);     // online adopters per guild
    this.posGuild = new Int32Array(N).fill(-1);
    this.guildOnAll = new Int32Array(this.guilds.length);
    const nKeys = this.cells.length * 2;
    this.cellOn = new Array(nKeys);
    for (let k = 0; k < nKeys; k++) this.cellOn[k] = [];
    this.posCell = new Int32Array(N).fill(-1);
    this.groups = new Map();
    this.nextGroupId = 0;
    this.dyn = substream(sc.seed, 'dynamics');

    this.apps = ['scrolls'];
    this.appIndex = new Map([['scrolls', 0]]);
    this.versionCohort = null;
    const vm = sc.versionMix;
    if (vm && Array.isArray(vm.cohorts) && vm.cohorts.length) {
      const vrng = substream(sc.seed, 'version-mix');
      const tot = vm.cohorts.reduce((s, c) => s + (c.share || 0), 0) || 1;
      const cdf = [];
      let acc = 0;
      for (const c of vm.cohorts) { acc += (c.share || 0) / tot; cdf.push(acc); }
      this.versionCohort = new Array(nAd);
      for (let k = 0; k < nAd; k++) {
        const u = vrng();
        let ci = 0;
        while (ci < cdf.length - 1 && u >= cdf[ci]) ci++;
        this.versionCohort[k] = vm.cohorts[ci];
      }
    }

    this.appSpecs = null;
    this.installedApps = null;
    this.installedByApp = null;
    const appList = act.apps;
    if (Array.isArray(appList) && appList.length) {
      const expanded = [];
      for (const spec of appList) {
        const nSlugs = spec.slugs || spec.slugCount || 1;
        if (nSlugs > 1) {
          const prefix = spec.slugPrefix || `${spec.id}-`;
          for (let j = 1; j <= nSlugs; j++) {
            const id = `${prefix}${j}`;
            this.appId(id);
            expanded.push({ ...spec, id, groupKey: spec.id, posts: spec.postsPerSlug != null ? spec.postsPerSlug : spec.posts });
          }
        } else {
          this.appId(spec.id);
          expanded.push({ ...spec, groupKey: spec.id });
        }
      }
      this.appSpecs = expanded;
      const irng = substream(sc.seed, 'app-installs');
      this.installedApps = Array.from({ length: nAd }, () => new Set());
      this.installedByApp = new Map();
      for (const sp of expanded) this.installedByApp.set(sp.id, []);
      for (let k = 0; k < nAd; k++) {
        const p = this.adPlayer[k];
        for (const sp of expanded) {
          const share = sp.installedShare != null ? sp.installedShare : 1.0;
          if (share >= 1 || irng() < share) {
            this.installedApps[k].add(sp.id);
            this.installedByApp.get(sp.id).push(p);
          }
        }
      }
    }
  }

  appId(name) {
    const slug = name || 'scrolls';
    let id = this.appIndex.get(slug);
    if (id === undefined) {
      id = this.apps.length;
      this.apps.push(slug);
      this.appIndex.set(slug, id);
    }
    return id;
  }

  appName(id) { return this.apps[id] || 'scrolls'; }

  _buildGraph(o, isBnet, rng) {
    const N = this.N, R = this.R;
    const adj = new Array(N);
    for (let i = 0; i < N; i++) adj[i] = [];
    const all = null;
    const pickFrom = (arr) => arr[Math.floor(rng() * arr.length)];
    const offS = R === 1 && o.offRealm ? (o.crossRealmShare || 0) : 0, offQ = offS > 0 ? 2 * offS / (1 + offS) : 0;
    for (let i = 0; i < N; i++) {
      let k = Math.min(o.maxDegree, lognormal(rng, o.meanDegree, o.degreeSigma)) / 2;
      let edges = Math.floor(k) + (rng() < k - Math.floor(k) ? 1 : 0);
      const r = this.realm[i], f = this.faction[i], g = this.guild[i];
      for (let e = 0; e < edges; e++) {
        // offRealm (single-realm scenarios): a share crossRealmShare of the friend LIST sits on realms
        // (rulesets) that are not simulated. Such a friend uses up a slot of the list, but the addon can
        // never reach them (same-realm links only, Sync.lua). A phantom adds one list entry and a real
        // edge two (one at each end), so the per-draw probability is 2s / (1 + s).
        if (offQ && rng() < offQ) { this.offRealmEdges[isBnet ? 'bnet' : 'friends']++; continue; }
        let j = -1;
        const u = rng();
        if (g >= 0 && u < o.inGuildShare && this.guilds[g].members.length > 1) {
          j = pickFrom(this.guilds[g].members);
        } else if (u < o.inGuildShare + o.closure && adj[i].length) {
          const fr = adj[pickFrom(adj[i])];
          if (fr.length) j = pickFrom(fr);
        }
        if (j < 0) {
          let rr = r, ff = f;
          if (R > 1 && rng() < (o.crossRealmShare || 0)) { rr = Math.floor(rng() * R); }
          if (isBnet && rng() < (o.crossFactionShare || 0)) ff = 1 - f;
          const pool = this.pools[rr][ff];
          if (pool.length) j = pickFrom(pool);
        }
        if (j < 0 || j === i) continue;
        if (!isBnet && this.faction[j] !== f) continue;          // character friends are same-faction
        if (adj[i].length >= o.maxDegree || adj[j].length >= o.maxDegree) continue;
        if (adj[i].includes(j)) continue;
        adj[i].push(j); adj[j].push(i);
      }
    }
    void all;
    return adj.map(a => Int32Array.from(a));
  }

  // --------------------------------------------------------------- activity
  _buildActions() {
    const sc = this.sc, act = sc.activity, D = sc.duration;
    const actions = [];
    let nPosts = 0, nScriptPosts = 0;
    this.sessionScript = [];
    this.preseed = [];

    if (!this.appSpecs) {
      const rng = substream(sc.seed, 'actions');
      const lo = act.activeWindow[0] * D, hi = act.activeWindow[1] * D;
      nPosts = typeof act.posts === 'number'
        ? act.posts
        : poisson(rng, act.postsPerAdopterHour * this.nAdopters * (hi - lo) / 3600);
      const cands = (sampler) => {
        const c = new Int32Array(8);
        for (let k = 0; k < 8; k++) c[k] = this.adPlayer[sampler.pick(rng)];
        return c;
      };
      const mkPost = (t, k) => ({
        t, kind: 'P', post: k, cands: cands(this.postSampler),
        titleLen: Math.round(rangeVal(act.titleLen, rng)),
        bodyLen: Math.max(8, Math.min(880, Math.round(lognormal(rng, act.bodyLenMean, act.bodyLenSigma)))),
      });
      for (let k = 0; k < nPosts; k++) {
        const t = lo + rng() * (hi - lo);
        actions.push(mkPost(t, k));
        const pop = lognormal(rng, 1, act.popularitySigma);
        const nR = poisson(rng, act.repliesPerPost * pop);
        const nV = Math.min(this.nAdopters, poisson(rng, act.votesPerPost * pop));
        for (let i = 0; i < nR; i++) {
          const tt = t + 5 + expo(rng, act.replyTauSec);
          if (tt < D - 1) actions.push({ t: tt, kind: 'R', post: k, cands: cands(this.voteSampler), bodyLen: Math.max(4, Math.min(480, Math.round(lognormal(rng, act.replyLenMean, 0.8)))) });
        }
        for (let i = 0; i < nV; i++) {
          const tt = t + 3 + expo(rng, act.voteTauSec);
          if (tt < D - 1) actions.push({ t: tt, kind: 'V', post: k, cands: cands(this.voteSampler), val: rng() < 0.85 ? 1 : -1 });
        }
      }
      // activity.script: explicit single events at fixed times (used by --probe).
      //   P / R / V  publish; R and V target the most recently published post
      //   VC         a previous voter on that post flips their vote
      for (const ev of act.script || []) {
        if (ev.kind === 'P') actions.push({ ...mkPost(ev.t, nPosts + nScriptPosts++), scripted: true });
        else if (ev.kind === 'R') actions.push({ t: ev.t, kind: 'R', post: -2, cands: cands(this.voteSampler), bodyLen: 60, scripted: true });
        else if (ev.kind === 'V') actions.push({ t: ev.t, kind: 'V', post: -2, cands: cands(this.voteSampler), val: 1, scripted: true });
        else if (ev.kind === 'VC') actions.push({ t: ev.t, kind: 'VC', post: -2, cands: new Int32Array(0), scripted: true });
        else this.sessionScript.push(ev);       // cold-login, logout, login, party
      }

      // Pre-existing content: published "before t=0" and already converged.
      const ps = act.preseed || {};
      for (let k = 0; k < (ps.posts || 0); k++) {
        const p = mkPost(-1, -1);
        p.author = p.cands[0];
        this.preseed.push(p);
        const nV = Math.min(this.nAdopters, poisson(rng, ps.votesPerPost || 0));
        const seen = new Set([p.author]);
        for (let i = 0; i < nV; i++) {
          const v = this.adPlayer[this.voteSampler.pick(rng)];
          if (seen.has(v)) continue;
          seen.add(v);
          this.preseed.push({ t: -1, kind: 'V', seedPost: p, author: v, val: rng() < 0.85 ? 1 : -1 });
        }
      }
    } else {
      const arng = substream(sc.seed, 'actions-apps');
      const lo = act.activeWindow[0] * D, hi = act.activeWindow[1] * D;
      const fixedAuthorsByGroup = new Map();
      const pickCands = (pool, sampler) => {
        const c = new Int32Array(8);
        if (!pool.length) return c;
        if (pool.length === this.nAdopters && sampler) {
          for (let k = 0; k < 8; k++) c[k] = this.adPlayer[sampler.pick(arng)];
        } else {
          for (let k = 0; k < 8; k++) c[k] = pool[Math.floor(arng() * pool.length)];
        }
        return c;
      };
      for (const sp of this.appSpecs) {
        const pool = this.installedByApp.get(sp.id);
        if (!pool || !pool.length) continue;
        let fixedAuthors = null;
        if (sp.authors && sp.authors.count > 0) {
          fixedAuthors = fixedAuthorsByGroup.get(sp.groupKey);
          if (!fixedAuthors) {
            fixedAuthors = [];
            const avail = pool.slice();
            for (let j = 0; j < sp.authors.count && avail.length; j++) {
              const idx = Math.floor(arng() * avail.length);
              fixedAuthors.push(avail.splice(idx, 1)[0]);
            }
            fixedAuthorsByGroup.set(sp.groupKey, fixedAuthors);
          }
        }
        const appNPosts = typeof sp.posts === 'number'
          ? sp.posts
          : poisson(arng, (sp.postsPerAdopterHour != null ? sp.postsPerAdopterHour : act.postsPerAdopterHour) * pool.length * (hi - lo) / 3600);
        const rPer = sp.repliesPerPost != null ? sp.repliesPerPost : act.repliesPerPost;
        const vPer = sp.votesPerPost != null ? sp.votesPerPost : act.votesPerPost;
        const bodyMean = sp.bodyLenMean != null ? sp.bodyLenMean : act.bodyLenMean;
        const replyMean = sp.replyLenMean != null ? sp.replyLenMean : act.replyLenMean;
        const scope = sp.scope || 'realm';
        let firstPostIdx = -1, firstPostT = Infinity;
        for (let k = 0; k < appNPosts; k++) {
          const postIdx = nPosts++;
          const t = lo + arng() * (hi - lo);
          if (firstPostIdx < 0 || t < firstPostT) { firstPostIdx = postIdx; firstPostT = t; }
          const postCands = fixedAuthors ? Int32Array.from({ length: 8 }, (_, j) => fixedAuthors[(k + j) % fixedAuthors.length]) : pickCands(pool, this.postSampler);
          actions.push({
            t, kind: 'P', post: postIdx, cands: postCands,
            titleLen: Math.round(rangeVal(act.titleLen, arng)),
            bodyLen: Math.max(8, Math.min(880, Math.round(lognormal(arng, bodyMean, act.bodyLenSigma)))),
            app: sp.id, scope,
          });
          const pop = lognormal(arng, 1, act.popularitySigma);
          const nR = poisson(arng, rPer * pop);
          const nV = Math.min(pool.length, poisson(arng, vPer * pop));
          for (let i = 0; i < nR; i++) {
            const tt = t + 5 + expo(arng, act.replyTauSec);
            if (tt < D - 1) actions.push({ t: tt, kind: 'R', post: postIdx, cands: pickCands(pool, this.voteSampler), bodyLen: Math.max(4, Math.min(480, Math.round(lognormal(arng, replyMean, 0.8)))), app: sp.id, scope });
          }
          for (let i = 0; i < nV; i++) {
            const tt = t + 3 + expo(arng, act.voteTauSec);
            if (tt < D - 1) actions.push({ t: tt, kind: 'V', post: postIdx, cands: pickCands(pool, this.voteSampler), val: arng() < 0.85 ? 1 : -1, app: sp.id, scope });
          }
        }
        if (sp.buggyVoters && sp.buggyVoters.count > 0 && firstPostIdx >= 0) {
          const iv = sp.buggyVoters.intervalSec || 2;
          const startAt = Math.max(sp.buggyVoters.startSec || 20, firstPostT + 15);
          for (let b = 0; b < sp.buggyVoters.count; b++) {
            const actor = pool[Math.floor(arng() * pool.length)];
            let step = 0;
            for (let tt = startAt; tt < D - 5; tt += iv) {
              actions.push({
                t: tt, kind: 'V', post: firstPostIdx, actor,
                cands: new Int32Array(0),
                val: (step % 2 === 0 ? 1 : -1),
                change: step > 0,
                app: sp.id, scope,
              });
              step++;
            }
          }
        }
        if (sp.preseed && sp.preseed.posts > 0) {
          const prng = substream(sc.seed, `actions-apps-preseed-${sp.id}`);
          const ps = sp.preseed;
          const psRPer = ps.repliesPerPost || 0;
          const psVPer = ps.votesPerPost || 0;
          const psCands = () => {
            const c = new Int32Array(8);
            for (let j = 0; j < 8; j++) c[j] = pool[Math.floor(prng() * pool.length)];
            return c;
          };
          for (let k = 0; k < ps.posts; k++) {
            const pc = psCands();
            const p = {
              t: -1, kind: 'P', post: -1, cands: pc, author: pc[0],
              titleLen: Math.round(rangeVal(act.titleLen, prng)),
              bodyLen: Math.max(8, Math.min(880, Math.round(lognormal(prng, bodyMean, act.bodyLenSigma)))),
              app: sp.id, scope,
            };
            this.preseed.push(p);
            const nR = poisson(prng, psRPer);
            for (let i = 0; i < nR; i++) {
              const rc = psCands();
              this.preseed.push({
                t: -1, kind: 'R', seedPost: p, cands: rc, author: rc[0],
                bodyLen: Math.max(4, Math.min(480, Math.round(lognormal(prng, replyMean, 0.8)))),
                app: sp.id, scope,
              });
            }
            const nV = Math.min(pool.length, poisson(prng, psVPer));
            const seen = new Set([p.author]);
            for (let i = 0; i < nV; i++) {
              const v = pool[Math.floor(prng() * pool.length)];
              if (seen.has(v)) continue;
              seen.add(v);
              this.preseed.push({ t: -1, kind: 'V', seedPost: p, author: v, val: prng() < 0.85 ? 1 : -1, app: sp.id, scope });
            }
          }
        }
      }
    }

    if (sc.versionMix && Array.isArray(sc.versionMix.cohorts)) {
      const extCoh = sc.versionMix.cohorts.find(c => c.emitExt && c.extPostShare > 0);
      if (extCoh) {
        const erng = substream(sc.seed, 'actions-ext');
        for (const a of actions) {
          if (a.kind === 'P') a.ext = erng() < extCoh.extPostShare;
        }
      }
    }

    actions.sort((a, b) => a.t - b.t);
    this.actions = actions;
    this.nPosts = nPosts + nScriptPosts;
    this.lastPost = -1;
    this.voters = new Map();
    this.scriptLog = [];
    this.postItem = new Int32Array(this.nPosts).fill(-1);   // post index -> engine item index
    this.postAuthor = new Int32Array(this.nPosts).fill(-1); // post index -> author player index
    this.voted = new Set();
  }

  // ---------------------------------------------------------------- dynamics
  start() {
    const sc = this.sc, S = sc.sessions, D = sc.duration, rng = this.dyn;
    // Cold joiners: adopters that first appear mid-run with an empty store.
    const nCold = Math.round((S.coldJoin.share || 0) * this.nAdopters);
    const perm = shuffle(Array.from(this.adPlayer), rng);
    for (let k = 0; k < nCold && k < perm.length - 2; k++) {
      const i = perm[k];
      this.cold[i] = 1;
      const at = (S.coldJoin.window[0] + rng() * (S.coldJoin.window[1] - S.coldJoin.window[0])) * D;
      this.nextSess[i] = at;
      this.heap.push(at, EV_SESS, i);
    }
    // History cannot have been written by someone who has not installed yet: hand a cold joiner's
    // seeded post to the next candidate author and drop their seeded votes.
    this.preseed = this.preseed.filter((p) => {
      if (!this.cold[p.author]) return true;
      if (p.kind !== 'P' && !(p.kind === 'R' && p.cands)) return false;
      const alt = Array.from(p.cands).find(c => !this.cold[c]);
      if (alt === undefined) return false;
      p.author = alt;
      return true;
    });
    // Scripted cold logins take the next unused adopters; other scripted session events fire as EV_SCRIPT.
    let coldCursor = nCold;
    this.scriptOut = [];
    this.scriptRng = substream(sc.seed, 'script');
    this.sessionScript.forEach((ev, idx) => {
      if ((ev.kind === 'cold-login' || ev.kind === 'cold-reserve') && coldCursor < perm.length - 2) {
        // cold-reserve keeps the client out without ever logging it in (the "no event" twin of cold-login)
        const i = perm[coldCursor++];
        this.cold[i] = 1;
        if (ev.kind === 'cold-login') { this.nextSess[i] = ev.t; this.heap.push(ev.t, EV_SESS, i); }
      } else if (ev.kind !== 'cold-reserve') this.heap.push(ev.t, EV_SCRIPT, idx);
    });
    for (const p of this.preseed) p.item = -1;
    if (this.hooks.preseed) this.hooks.preseed(this.preseed);
    const f0 = this._onlineTarget(0);
    for (let i = 0; i < this.N; i++) {
      if (this.cold[i]) continue;
      if (rng() < f0) this._login(i, 0, true);
      else this._scheduleLogin(i, 0);
    }
    const G = sc.groups;
    if (G.partyRatePerPlayerHour > 0) this._scheduleForm(EV_GFORM_PARTY, 0);
    if (G.raidRatePerPlayerHour > 0) this._scheduleForm(EV_GFORM_RAID, 0);
    (G.scheduled || []).forEach((s, idx) => {
      const count = s.count || 1;
      for (let c = 0; c < count; c++) this.heap.push(rangeVal(s.at || 0, rng), EV_SCHED, idx * 1000 + c);
    });
    for (let k = 0; k < this.actions.length; k++) this.heap.push(this.actions[k].t, EV_ACTION, k);
  }

  _onlineTarget(t) {
    const S = this.sc.sessions, d = S.diurnal || {};
    const amp = d.amplitude || 0;
    if (!amp) return Math.min(1, S.initialOnline);
    const shape = (h) => 1 + amp * Math.cos(2 * Math.PI * (h - (d.peakHour || 21)) / 24);
    const h0 = d.startHour || 20;
    return Math.max(0.01, Math.min(0.99, S.initialOnline * shape(h0 + t / 3600) / shape(h0)));
  }

  _scheduleLogin(i, t) {
    const S = this.sc.sessions;
    if (!(S.meanSessionMin > 0)) return;               // no churn: offline players stay offline
    const f = this._onlineTarget(t);
    const mu = 1 / (S.meanSessionMin * 60);
    const lambda = mu * f / Math.max(1e-6, 1 - f);
    const at = t + expo(this.dyn, 1 / lambda);
    this.nextSess[i] = at;
    this.heap.push(at, EV_SESS, i);
  }

  _login(i, t, initial) {
    const S = this.sc.sessions, rng = this.dyn;
    const wasCold = this.cold[i] === 1;
    if (wasCold && this.sessionScript && this.sessionScript.length) this.scriptLog.push({ t, kind: 'cold-login' });
    this.cold[i] = 0;
    this.online[i] = 1;
    this.loginAt[i] = t;
    this.stats.logins++;
    this.posOnline[i] = this.onlineAll.length; this.onlineAll.push(i);
    const g = this.guild[i];
    if (g >= 0) this.guildOnAll[g]++;
    this.afk[i] = rng() < S.afkShare ? 1 : 0;
    if (S.meanSessionMin > 0) {
      // On the initial snapshot we see sessions mid-way (memoryless, so same distribution).
      const at = t + expo(rng, S.meanSessionMin * 60);
      this.nextSess[i] = at;
      this.heap.push(at, EV_SESS, i);
    }
    if (this.adopter[i]) {
      this.posOnlineAd[i] = this.onlineAd.length; this.onlineAd.push(i);
      if (g >= 0) { this.posGuild[i] = this.guildOn[g].length; this.guildOn[g].push(i); }
      this._place(i, t, this.afk[i] === 1);
      if (this.hooks.login) this.hooks.login(i, wasCold, t);
    }
    if (!initial && this.hooks.friendOnline) this._notifyFriends(i);
  }

  _notifyFriends(i) {
    const fo = this.hooks.friendOnline;
    const a = this.charFriends[i], b = this.bnetFriends[i];
    for (let k = 0; k < a.length; k++) if (this.adopter[a[k]] && this.online[a[k]]) fo(a[k], i);
    for (let k = 0; k < b.length; k++) if (this.adopter[b[k]] && this.online[b[k]]) fo(b[k], i);
  }

  _logout(i, t) {
    this.online[i] = 0;
    this.stats.logouts++;
    this.onlineSec[i] += t - this.loginAt[i];
    this._swapRemove(this.onlineAll, this.posOnline, i);
    const g = this.guild[i];
    if (g >= 0) this.guildOnAll[g]--;
    if (this.groupOf[i] >= 0) this._leaveGroup(i, t);
    if (this.adopter[i]) {
      this._swapRemove(this.onlineAd, this.posOnlineAd, i);
      if (g >= 0) this._swapRemove(this.guildOn[g], this.posGuild, i);
      this._leaveCell(i);
      this.combat[i] = 0;
      if (this.hooks.logout) this.hooks.logout(i, t);
    }
    this._scheduleLogin(i, t);
  }

  _swapRemove(list, pos, i) {
    const p = pos[i];
    if (p < 0) return;
    const last = list.pop();
    if (last !== i) { list[p] = last; pos[last] = p; }
    pos[i] = -1;
  }

  cellKey(i) { return this.sc.world.yellCrossFaction ? this.cell[i] * 2 : this.cell[i] * 2 + this.faction[i]; }

  _leaveCell(i) {
    if (this.cell[i] < 0) return;
    this._swapRemove(this.cellOn[this.cellKey(i)], this.posCell, i);
    this.cell[i] = -1;
  }

  _enterCell(i, c, t) {
    this._leaveCell(i);
    this.cell[i] = c;
    this.cellAt[i] = t;
    if (c >= 0) {
      const list = this.cellOn[this.cellKey(i)];
      this.posCell[i] = list.length; list.push(i);
    }
    if (this.hooks.move) this.hooks.move(i, c, t);
  }

  // Pick the next yell-range cell for adopter i and schedule the following move.
  _place(i, t, forceHub) {
    const W = this.sc.world, rng = this.dyn;
    const r = this.realm[i], f = this.faction[i];
    const toHub = forceHub || rng() < W.hubShare;
    let c;
    if (toHub) { const h = this.hubSamplers[r][f]; c = h.ids[h.sampler.pick(rng)]; }
    else { const w = this.worldSamplers[r]; c = w.ids[w.sampler.pick(rng)]; }
    this._enterCell(i, c, t);
    this.stats.moves++;
    if (toHub && this.combat[i] && this.groupOf[i] < 0) this._setCombat(i, 0);
    if (this.afk[i]) { this.nextMove[i] = -1; return; }
    let dwell;
    if (rng() < W.transitShare) dwell = rangeVal(W.transitDwellSec, rng);
    else dwell = expo(rng, toHub ? W.dwellHubSec : W.dwellWorldSec);
    const at = t + Math.max(1, dwell);
    this.nextMove[i] = at;
    this.heap.push(at, EV_MOVE, i);
    // Solo combat only out in the world.
    if (!toHub && this.groupOf[i] < 0) this._scheduleSoloCombat(i, t);
  }

  _scheduleSoloCombat(i, t) {
    const C = this.sc.behaviour.combat;
    if (!(C.soloDuty > 0)) return;
    const mean = this.combat[i] ? C.soloBurstSec : C.soloBurstSec * (1 - C.soloDuty) / C.soloDuty;
    const at = t + expo(this.dyn, mean);
    this.nextCombat[i] = at;
    this.heap.push(at, EV_COMBAT, i);
  }

  _setCombat(i, on) {
    if (this.combat[i] === on) return;
    this.combat[i] = on;
    if (this.adopter[i] && this.hooks.combat) this.hooks.combat(i, on);
  }

  // ------------------------------------------------------------------ groups
  _scheduleForm(kind, t) {
    const G = this.sc.groups;
    const rate = (kind === EV_GFORM_RAID ? G.raidRatePerPlayerHour : G.partyRatePerPlayerHour) * Math.max(1, this.onlineAll.length) / 3600;
    this.heap.push(t + expo(this.dyn, 1 / rate), kind, 0);
  }

  _free(i) { return this.online[i] && this.groupOf[i] < 0 && !this.afk[i]; }

  _formGroup(t, raid, opts = {}) {
    const G = this.sc.groups, rng = this.dyn;
    const size = opts.size || (raid ? Math.round(rangeVal(G.raidSize, rng)) : G.partySize);
    const fromGuild = opts.fromGuild != null ? opts.fromGuild : G.fromGuild;
    let leader = -1;
    if (opts.guild != null) {
      const cand = Array.from(this.guilds[opts.guild].members).filter(i => this._free(i));
      if (cand.length) leader = cand[Math.floor(rng() * cand.length)];
    } else {
      for (let tries = 0; tries < 12 && leader < 0; tries++) {
        const i = this.onlineAll[Math.floor(rng() * this.onlineAll.length)];
        if (i != null && this._free(i)) leader = i;
      }
    }
    if (leader < 0) return null;
    const members = [leader];
    const f = this.faction[leader], r = this.realm[leader], g = this.guild[leader];
    const ok = (j) => j != null && j !== leader && this._free(j) && !members.includes(j) &&
      (G.crossFaction || this.faction[j] === f);
    for (let seat = 1; seat < size; seat++) {
      let pick = -1;
      for (let tries = 0; tries < 6 && pick < 0; tries++) {
        const u = rng();
        let j;
        if (g >= 0 && u < fromGuild) {
          const m = this.guilds[g].members; j = m[Math.floor(rng() * m.length)];
        } else if (u < fromGuild + G.fromFriends) {
          const fr = rng() < 0.5 ? this.charFriends[leader] : this.bnetFriends[leader];
          if (fr.length) j = fr[Math.floor(rng() * fr.length)];
        } else if (opts.fill !== false) {
          j = this.onlineAll[Math.floor(rng() * this.onlineAll.length)];
          if (j != null && !G.crossRealm && this.realm[j] !== r) j = null;
        }
        if (ok(j)) pick = j;
      }
      if (pick >= 0) members.push(pick);
    }
    if (members.length < 2) return null;
    const id = this.nextGroupId++;
    const grp = { id, raid, members, onAd: [], instance: rng() < G.inInstanceShare, combat: 0, formedAt: t };
    this.groups.set(id, grp);
    if (raid) this.stats.raidsFormed++; else this.stats.partiesFormed++;
    const leaderCell = this.cell[leader];
    for (const i of members) {
      this.groupOf[i] = id;
      if (this.adopter[i]) {
        grp.onAd.push(i);
        if (this.combat[i]) this._setCombat(i, 0);
        if (grp.instance) { this.instance[i] = 1; this._leaveCell(i); if (this.hooks.move) this.hooks.move(i, -1, t); }
        else if (leaderCell >= 0 && this.adopter[leader]) this._enterCell(i, leaderCell, t);
      }
    }
    const durMin = opts.durationMin || (raid ? G.raidDurationMin : G.partyDurationMin);
    this.heap.push(t + Math.max(30, expo(rng, durMin * 60)), EV_GEND, id);
    this._scheduleGroupCombat(grp, t);
    if (this.hooks.groupFormed) this.hooks.groupFormed(grp, t);
    if (this.hooks.roster) for (const i of grp.onAd) this.hooks.roster(i);
    return grp;
  }

  _scheduleGroupCombat(grp, t) {
    const C = this.sc.behaviour.combat;
    if (!(C.groupDuty > 0)) return;
    const burst = grp.raid ? C.raidBurstSec : C.groupBurstSec;
    const mean = grp.combat ? burst : burst * (1 - C.groupDuty) / C.groupDuty;
    this.heap.push(t + expo(this.dyn, mean), EV_GCOMBAT, grp.id);
  }

  _leaveGroup(i, t) {
    const grp = this.groups.get(this.groupOf[i]);
    this.groupOf[i] = -1;
    if (!grp) return;
    grp.members.splice(grp.members.indexOf(i), 1);
    const p = grp.onAd.indexOf(i);
    if (p >= 0) grp.onAd.splice(p, 1);
    this._releaseMember(i, t);
    if (this.hooks.groupChanged) this.hooks.groupChanged(grp, t);
    if (this.hooks.roster) for (const j of grp.onAd) this.hooks.roster(j);
    if (grp.members.length < 2) this._endGroup(grp, t);
  }

  _releaseMember(i, t) {
    if (!this.adopter[i]) return;
    if (this.combat[i]) this._setCombat(i, 0);
    const wasInst = this.instance[i];
    this.instance[i] = 0;
    if (this.hooks.roster) this.hooks.roster(i);
    if (this.online[i] && wasInst) this._place(i, t, true);   // hearth back to a capital
  }

  _endGroup(grp, t) {
    if (!this.groups.has(grp.id)) return;
    this.groups.delete(grp.id);
    const members = grp.members.slice();
    grp.members.length = 0; grp.onAd.length = 0;
    for (const i of members) { this.groupOf[i] = -1; this._releaseMember(i, t); }
    if (this.hooks.groupEnded) this.hooks.groupEnded(grp, t);
  }

  // --------------------------------------------------------------- user acts
  // The engine supplies has(player, item) and publish(action, actor) -> item index (or -1).
  _doAction(a, t) {
    const h = this.hooks;
    let target = -1;
    const post = a.post === -2 ? this.lastPost : a.post;
    if (a.kind !== 'P') {
      target = post >= 0 ? this.postItem[post] : -1;
      if (target < 0) { this.stats.actionsSkipped++; return; }
    }
    if (a.kind === 'VC') {
      const who = (this.voters.get(post) || []).filter(i => this.online[i]).pop();
      if (who === undefined) { this.stats.actionsSkipped++; return; }
      h.publish({ kind: 'V', val: -1, change: true }, who, target, t);
      this.scriptLog.push({ t, kind: 'VC' });
      this.stats.actionsDone++;
      return;
    }
    if (a.actor != null) {
      const i = a.actor;
      if (!this.online[i] || this.afk[i] || this.combat[i] || (a.kind !== 'P' && !h.has(i, target))) {
        this.stats.actionsSkipped++;
        return;
      }
      if (a.kind === 'V' && !a.change) {
        const key = i * 1048576 + post;
        if (this.voted.has(key)) { this.stats.actionsSkipped++; return; }
        this.voted.add(key);
      }
      const item = h.publish(a, i, target, t);
      if (item >= 0) {
        if (a.kind === 'P') { this.postItem[post] = item; this.postAuthor[post] = i; this.lastPost = post; }
        if (a.kind === 'V' && !a.change) { if (!this.voters.has(post)) this.voters.set(post, []); this.voters.get(post).push(i); }
        this.stats.actionsDone++;
        return;
      }
      this.stats.actionsSkipped++;
      return;
    }
    let cands = a.cands;
    if (a.scripted) {
      // Scripted events must happen: fall back to any eligible online adopter.
      cands = Array.from(a.cands).concat(this.onlineAd);
    }
    if (a.kind !== 'P' && a.scope === 'group' && post >= 0) {
      const pa = this.postAuthor[post];
      const pg = pa >= 0 ? this.groupOf[pa] : -1;
      const grp = pg >= 0 ? this.groups.get(pg) : null;
      if (grp && grp.onAd.length) {
        const mates = [], rest = [], seenM = new Set();
        for (let k = 0; k < cands.length; k++) {
          const i = cands[k];
          if (this.groupOf[i] === pg) { if (!seenM.has(i)) { mates.push(i); seenM.add(i); } }
          else rest.push(i);
        }
        const off = (cands[0] || 0) % grp.onAd.length;
        for (let k = 0; k < grp.onAd.length; k++) {
          const i = grp.onAd[(off + k) % grp.onAd.length];
          if (!seenM.has(i)) { mates.push(i); seenM.add(i); }
        }
        cands = mates.concat(rest);
      }
    }
    if (a.ext && this.versionCohort) {
      const extFirst = [], rest = [];
      for (let k = 0; k < cands.length; k++) {
        const i = cands[k];
        if (this.versionCohort[this.slot[i]] && this.versionCohort[this.slot[i]].emitExt) extFirst.push(i);
        else rest.push(i);
      }
      for (let k = 0; k < this.onlineAd.length && extFirst.length < 4; k++) {
        const i = this.onlineAd[k];
        if (this.versionCohort[this.slot[i]] && this.versionCohort[this.slot[i]].emitExt) extFirst.push(i);
      }
      cands = extFirst.concat(rest);
    }
    for (let k = 0; k < cands.length; k++) {
      const i = cands[k];
      if (!this.online[i] || this.afk[i] || this.combat[i]) continue;
      if (this.installedApps && a.app && !this.installedApps[this.slot[i]].has(a.app)) continue;
      if (a.kind !== 'P') {
        if (!h.has(i, target)) continue;
        if (a.kind === 'V') {
          const key = i * 1048576 + post;
          if (this.voted.has(key)) continue;
          this.voted.add(key);
        }
      }
      const item = h.publish(a, i, target, t);
      if (item >= 0) {
        if (a.kind === 'P') { this.postItem[post] = item; this.postAuthor[post] = i; this.lastPost = post; }
        if (a.kind === 'V') { if (!this.voters.has(post)) this.voters.set(post, []); this.voters.get(post).push(i); }
        if (a.scripted) this.scriptLog.push({ t, kind: a.kind });
        this.stats.actionsDone++;
        return;
      }
    }
    this.stats.actionsSkipped++;
  }

  // ------------------------------------------------------------------- clock
  advance(t) {
    const heap = this.heap;
    while (heap.peekTime() <= t) {
      heap.pop();
      const et = heap.outT, kind = heap.outK, a = heap.outA;
      this.t = et;
      switch (kind) {
        case EV_SESS:
          if (this.nextSess[a] !== et) break;
          if (this.online[a]) this._logout(a, et); else this._login(a, et, false);
          break;
        case EV_MOVE:
          if (this.nextMove[a] !== et || !this.online[a] || this.instance[a]) break;
          this._place(a, et, false);
          break;
        case EV_COMBAT: {
          if (this.nextCombat[a] !== et || !this.online[a] || this.groupOf[a] >= 0) break;
          const c = this.cell[a];
          if (c < 0 || this.cells[c].hub) { this._setCombat(a, 0); break; }
          this._setCombat(a, this.combat[a] ? 0 : 1);
          this._scheduleSoloCombat(a, et);
          break;
        }
        case EV_GFORM_PARTY: this._formGroup(et, false); this._scheduleForm(kind, et); break;
        case EV_GFORM_RAID: this._formGroup(et, true); this._scheduleForm(kind, et); break;
        case EV_SCHED: {
          const s = this.sc.groups.scheduled[Math.floor(a / 1000)], c = a % 1000;
          let gid = null;
          if (s.guild === 'top') {
            const ranked = this.guilds.slice().sort((x, y) => y.members.length - x.members.length);
            if (ranked[c]) gid = ranked[c].id;
          } else if (typeof s.guild === 'number') gid = s.guild;
          this._formGroup(et, s.kind !== 'party', {
            size: s.size != null ? Math.round(rangeVal(s.size, this.dyn)) : undefined,
            guild: gid, fromGuild: s.fromGuild != null ? s.fromGuild : (gid != null ? 1 : undefined),
            fill: s.fill, durationMin: s.durationMin,
          });
          break;
        }
        case EV_GEND: { const g = this.groups.get(a); if (g) this._endGroup(g, et); break; }
        case EV_GCOMBAT: {
          const g = this.groups.get(a);
          if (!g) break;
          g.combat = g.combat ? 0 : 1;
          for (const i of g.members) this._setCombat(i, g.combat);
          this._scheduleGroupCombat(g, et);
          break;
        }
        case EV_ACTION: this._doAction(this.actions[a], et); break;
        case EV_SCRIPT: {
          const ev = this.sessionScript[a];
          if (ev.kind === 'logout') {
            const pool = this.onlineAd.filter(i => !this.afk[i] && this.groupOf[i] < 0);
            if (pool.length > 2) { const i = pool.sort((x, y) => x - y)[Math.floor(this.scriptRng() * pool.length)]; this._logout(i, et); this.scriptOut.push(i); this.scriptLog.push({ t: et, kind: 'logout' }); }
          } else if (ev.kind === 'login') {
            const i = this.scriptOut.pop();
            if (i !== undefined) { this._login(i, et, false); this.scriptLog.push({ t: et, kind: 'login' }); }
          } else if (ev.kind === 'party') {
            if (this._formGroup(et, false, { size: ev.size || 5, durationMin: ev.durationMin || 30 })) this.scriptLog.push({ t: et, kind: 'party' });
          }
          break;
        }
      }
    }
    this.t = t;
  }

  finish(t) {
    for (let k = 0; k < this.onlineAll.length; k++) {
      const i = this.onlineAll[k];
      this.onlineSec[i] += t - this.loginAt[i];
    }
  }

  // Channel helpers used by both engines -----------------------------------
  groupChan(i) {
    const g = this.groups.get(this.groupOf[i]);
    return g ? (g.raid ? CH.RAID : CH.PARTY) : -1;
  }

  // Live array of online adopters that the server would deliver a broadcast to
  // (includes the sender). Returns null if the sender is not on that channel.
  audience(i, chan) {
    if (chan === CH.GUILD) { const g = this.guild[i]; return g >= 0 ? this.guildOn[g] : null; }
    if (chan === CH.YELL) { return this.cell[i] >= 0 ? this.cellOn[this.cellKey(i)] : null; }
    const g = this.groups.get(this.groupOf[i]);
    if (!g || (chan === CH.RAID) !== g.raid) return null;
    return g.onAd;
  }

  // Total channel members online (adopters + non-adopters): what the server has to consider.
  audienceAll(i, chan, adoptersInRange) {
    if (chan === CH.GUILD) { const g = this.guild[i]; return g >= 0 ? this.guildOnAll[g] : 0; }
    if (chan === CH.YELL) return Math.round(adoptersInRange / Math.max(0.01, this.nAdopters / this.N));
    const g = this.groups.get(this.groupOf[i]);
    return g ? g.members.length : 0;
  }
}

module.exports = { World, CH, CH_NAMES };
