'use strict';
// Replay trace for tools/viz. Two levels of detail behind one format:
//   mode "node"    - every player is a node (population <= trace.maxNodes)
//   mode "cluster" - guilds (and buckets of small guilds / unguilded players)
//                    are the nodes; messages become aggregated flows and the
//                    epidemic state becomes a per-cluster coverage fraction.
// Message events are down-sampled to trace.maxMessages by stride doubling, so
// a 10^5-node trace stays a few MB.

const fs = require('node:fs');
const path = require('node:path');
const { CH, CH_NAMES } = require('./world');
const { TAGS } = require('./metrics');
const { substream } = require('./rng');

const r2 = (x) => Math.round(x * 100) / 100;

class Trace {
  constructor(world, metrics, sc, engineName) {
    this.w = world; this.m = metrics; this.sc = sc; this.engine = engineName;
    this.rng = substream(sc.seed, 'trace');
    const T = sc.trace;
    this.mode = world.N <= T.maxNodes ? 'node' : 'cluster';
    this.session = []; this.move = []; this.group = []; this.pub = [];
    this.msg = []; this.msgStride = 1; this.msgSeen = 0;
    this.maxMsg = T.maxMessages;
    this.maxMoves = 250000; this.movesTruncated = false;
    this.featured = []; this.featuredByItem = new Map();
    this.postCount = 0;
    this.featureEvery = Math.max(1, Math.floor(world.nPosts / Math.max(1, T.featured)));
    if (this.mode === 'cluster') this._buildClusters();
  }

  // ------------------------------------------------------------ clustering
  _buildClusters() {
    const w = this.w, T = this.sc.trace;
    const maxC = T.maxClusters;
    const clusterOf = this.clusterOf = new Int32Array(w.N).fill(-1);
    const clusters = this.clusters = [];   // { size (adopters), players, realm, faction, kind }
    const ranked = w.guilds.filter(g => g.adopters > 0).sort((a, b) => b.adopters - a.adopters);
    const miscBudget = Math.max(2 * w.R * 4, Math.floor(maxC * 0.35));
    const own = ranked.slice(0, Math.max(0, maxC - miscBudget));
    for (const g of own) {
      const id = clusters.length;
      clusters.push({ size: g.adopters, players: g.members.length, realm: g.realm, faction: g.faction, kind: 0 });
      for (let k = 0; k < g.members.length; k++) clusterOf[g.members[k]] = id;
    }
    // Everything else: small guilds stay together, packed into buckets per (realm, faction).
    const rest = [];
    for (let r = 0; r < w.R; r++) rest.push([[], []]);
    for (const g of ranked.slice(own.length)) rest[g.realm][g.faction].push(Array.from(g.members).filter(i => w.adopter[i]));
    for (let s = 0; s < w.nAdopters; s++) { const p = w.adPlayer[s]; if (w.guild[p] < 0) rest[w.realm[p]][w.faction[p]].push([p]); }
    let restTotal = 0;
    for (let r = 0; r < w.R; r++) for (let f = 0; f < 2; f++) for (const grp of rest[r][f]) restTotal += grp.length;
    const bucketSize = Math.max(8, Math.ceil(restTotal / Math.max(1, miscBudget - 2 * w.R)));
    for (let r = 0; r < w.R; r++) {
      for (let f = 0; f < 2; f++) {
        let cur = -1, fill = 0;
        for (const grp of rest[r][f]) {
          if (cur < 0 || fill + grp.length > bucketSize) {
            cur = clusters.length; fill = 0;
            clusters.push({ size: 0, players: 0, realm: r, faction: f, kind: 1 });
          }
          for (const p of grp) clusterOf[p] = cur;
          clusters[cur].size += grp.length; clusters[cur].players += grp.length;
          fill += grp.length;
        }
      }
    }
    this.flows = new Map();
    this.sampleEvery = Math.max(this.sc.metrics.sampleSec, Math.ceil(this.sc.duration / 240));
    this.nextCov = 0;
    this.covT = [];
    this.clusterOnline = new Int32Array(clusters.length);
    this.onlineSamples = [];
  }

  // ----------------------------------------------------------------- hooks
  onSession(i, on, t) {
    if (this.mode === 'node') this.session.push(r2(t), i, on);
    else { const c = this.clusterOf[i]; if (c >= 0) this.clusterOnline[c] += on ? 1 : -1; }
  }

  onMove(i, cell, t) {
    if (this.mode !== 'node') return;
    if (this.move.length >= this.maxMoves * 3) { this.movesTruncated = true; return; }
    this.move.push(r2(t), i, cell);
  }

  onGroup(g, t, kind) {
    if (this.mode !== 'node') return;
    this.group.push([r2(t), g.id, kind === 0 ? 0 : (kind === 2 ? 3 : (g.raid ? 2 : 1)), ...g.members]);
  }

  onItem(idx, it) {
    if (it.kind !== 'P' || it.t < 0) return;
    if (this.postCount++ % this.featureEvery === 0 && this.featured.length < this.sc.trace.featured) {
      const f = { item: idx, arrivals: [] };
      if (this.mode === 'cluster') { f.held = new Int32Array(this.clusters.length); f.cov = []; }
      this.featured.push(f);
      this.featuredByItem.set(idx, f);
    }
  }

  onGain(player, item, t) {
    const f = this.featuredByItem.get(item);
    if (!f) return;
    if (this.mode === 'node') f.arrivals.push(player, r2(t));
    else { const c = this.clusterOf[player]; if (c >= 0) f.held[c]++; }
  }

  onPublish(actor, item, t) {
    this.pub.push(r2(t), this.mode === 'node' ? actor : this.clusterOf[actor], item);
  }

  _keepMsg() {
    if (this.msgSeen++ % this.msgStride !== 0) return false;
    if (this.msg.length >= this.maxMsg * 9) {
      // Decimate: keep every other record and double the stride.
      const old = this.msg, out = [];
      for (let k = 0; k < old.length; k += 18) for (let j = 0; j < 9; j++) out.push(old[k + j]);
      this.msg = out;
      this.msgStride *= 2;
    }
    return true;
  }

  onBroadcast(t, sender, chan, tag, aud) {
    if (this.mode === 'node') {
      if (!this._keepMsg()) return;
      const rec = [r2(t), sender, chan, tag, aud.length - 1, -1, -1, -1, -1];
      const n = aud.length;
      if (n > 1) {
        for (let k = 0; k < 4 && k < n - 1; k++) {
          let r = aud[Math.floor(this.rng() * n)];
          if (r === sender) r = aud[(aud.indexOf(sender) + 1 + k) % n];
          if (r !== sender) rec[5 + k] = r;
        }
      }
      for (let j = 0; j < 9; j++) this.msg.push(rec[j]);
    } else {
      const sc = this.clusterOf[sender];
      if (chan === CH.GUILD) { this._flow(sc, sc, chan, tag, aud.length); return; }
      const n = aud.length;
      for (let k = 0; k < 3 && k < n; k++) {
        const r = aud[Math.floor(this.rng() * n)];
        if (r !== sender) this._flow(sc, this.clusterOf[r], chan, tag, Math.max(1, Math.round((n - 1) / 3)));
      }
    }
  }

  onUnicast(t, sender, chan, tag, dest) {
    if (this.mode === 'node') {
      if (!this._keepMsg()) return;
      this.msg.push(r2(t), sender, chan, tag, 1, dest, -1, -1, -1);
    } else this._flow(this.clusterOf[sender], this.clusterOf[dest], chan, tag, 1);
  }

  _flow(a, b, chan, tag, n) {
    if (a < 0 || b < 0) return;
    const key = ((a * this.clusters.length + b) * 8 + chan) * 16 + tag;
    this.flows.set(key, (this.flows.get(key) || 0) + n);
  }

  onSample(t) {
    if (this.mode !== 'cluster' || t < this.nextCov) return;
    this.nextCov += this.sampleEvery;
    this.covT.push(r2(t));
    for (const f of this.featured) {
      // Posts published after earlier samples: pad with empty rows so every post has one row per covT entry.
      while (f.cov.length < this.covT.length - 1) f.cov.push(new Uint8Array(this.clusters.length));
      const row = new Uint8Array(this.clusters.length);
      for (let c = 0; c < row.length; c++) row[c] = Math.min(255, Math.round(255 * f.held[c] / Math.max(1, this.clusters[c].size)));
      f.cov.push(row);
    }
    const on = new Uint8Array(this.clusters.length);
    for (let c = 0; c < on.length; c++) on[c] = Math.min(255, Math.round(255 * this.clusterOnline[c] / Math.max(1, this.clusters[c].size)));
    this.onlineSamples.push(on);
    // Emit the heaviest flows of this interval as replayable message records.
    const top = Array.from(this.flows.entries()).sort((x, y) => y[1] - x[1]).slice(0, Math.max(40, Math.floor(this.maxMsg / 240)));
    const nC = this.clusters.length;
    for (const [key, n] of top) {
      const tag = key % 16, chan = Math.floor(key / 16) % 8, ab = Math.floor(key / 128);
      const tt = r2(Math.max(0, t - this.rng() * this.sampleEvery));
      this.msg.push(tt, Math.floor(ab / nC), chan, tag, n, ab % nC, -1, -1, -1);
    }
    this.flows.clear();
  }

  // ----------------------------------------------------------------- output
  build(summary) {
    const w = this.w, sc = this.sc;
    const out = {
      format: 'aznet-trace', version: 1, mode: this.mode,
      meta: {
        scenario: sc.name, description: sc.description, engine: this.engine, seed: sc.seed,
        players: w.N, adopters: w.nAdopters, duration: sc.duration, sampleSec: sc.metrics.sampleSec,
        chan: CH_NAMES, tag: TAGS, msgStride: this.msgStride, movesTruncated: this.movesTruncated,
      },
      summary,
      series: this.m.series,
      items: this.m.items.map(it => [it.kind, this.mode === 'node' ? it.author : this.clusterOf[it.author], r2(it.t)]),
    };
    if (this.mode === 'node') {
      // Sort message records by time (decimation keeps order, but be safe).
      out.nodes = { count: w.N, guild: Array.from(w.guild), faction: Array.from(w.faction), realm: Array.from(w.realm), adopter: Array.from(w.adopter) };
      out.guilds = w.guilds.map(g => [g.members.length, g.realm, g.faction, g.adopters]);
      const edges = (adj) => {
        const e = [];
        for (let i = 0; i < w.N; i++) for (let k = 0; k < adj[i].length; k++) { const j = adj[i][k]; if (j > i && w.adopter[i] && w.adopter[j]) e.push(i, j); }
        return e.length > 60000 ? e.slice(0, 60000) : e;
      };
      out.links = { friend: edges(w.charFriends), bnet: edges(w.bnetFriends) };
      out.cells = { zone: w.cells.map(c => c.zone), hub: w.cells.map(c => c.hub), realm: w.cells.map(c => c.realm), faction: w.cells.map(c => c.faction) };
      out.ev = { session: this.session, move: this.move, group: this.group, pub: this.pub, msg: this.msg };
      out.featured = this.featured.map(f => ({ item: f.item, arrivals: f.arrivals }));
    } else {
      const C = this.clusters;
      out.nodes = { count: C.length, size: C.map(c => c.size), players: C.map(c => c.players), realm: C.map(c => c.realm), faction: C.map(c => c.faction), kind: C.map(c => c.kind) };
      // Aggregated social bridges between clusters (BNet + character friends), heaviest first.
      const agg = new Map();
      const add = (adj, kind) => {
        for (let i = 0; i < w.N; i++) {
          if (!w.adopter[i]) continue;
          const a = this.clusterOf[i];
          for (let k = 0; k < adj[i].length; k++) {
            const j = adj[i][k];
            if (j <= i || !w.adopter[j]) continue;
            const b = this.clusterOf[j];
            if (a === b || a < 0 || b < 0) continue;
            const key = (Math.min(a, b) * C.length + Math.max(a, b)) * 2 + kind;
            agg.set(key, (agg.get(key) || 0) + 1);
          }
        }
      };
      add(w.charFriends, 0); add(w.bnetFriends, 1);
      const top = Array.from(agg.entries()).sort((x, y) => y[1] - x[1]).slice(0, 6000);
      const fr = [], bn = [];
      for (const [key, n] of top) { const ab = Math.floor(key / 2); (key % 2 ? bn : fr).push(Math.floor(ab / C.length), ab % C.length, n); }
      out.links = { friend: fr, bnet: bn, weighted: true };
      out.ev = { pub: this.pub, msg: this.msg };
      const b64 = (rows) => Buffer.concat(rows.map(r => Buffer.from(r.buffer, r.byteOffset, r.byteLength))).toString('base64');
      out.covT = this.covT;
      out.online = b64(this.onlineSamples);
      out.featured = this.featured.map(f => ({ item: f.item, cov: b64(f.cov) }));
    }
    return out;
  }
}

function writeTrace(file, trace) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const json = JSON.stringify(trace);
  fs.writeFileSync(file, json);
  // Script wrapper so the static viewer can load it from file:// without a server.
  const name = path.basename(file).replace(/\.trace\.json$|\.json$/, '');
  const jsFile = file.replace(/\.json$/, '.js');
  fs.writeFileSync(jsFile, `(window.AZNET_TRACES = window.AZNET_TRACES || {})[${JSON.stringify(name)}] = ${json};\n`);
  return [file, jsFile].map(f => `${f} (${(fs.statSync(f).size / 1048576).toFixed(2)} MB)`);
}

module.exports = { Trace, writeTrace };
