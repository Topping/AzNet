'use strict';
// Turns the raw, additive measurements of a run (merged over all partitions) into the result object.
// Pure post-processing: nothing here can influence the simulation.

const KIND_NAME = { P: 'posts', R: 'replies', V: 'votes', D: 'deletes' };

function maxOf(arr) {
  let m = 0;
  for (let i = 0; i < arr.length; i++) if (arr[i] > m) m = arr[i];
  return m;
}

function round(x, d = 2) {
  const f = 10 ** d;
  return Math.round(x * f) / f;
}

// Nearest-rank percentiles of a list of numbers.
function pct(values, digits = 1) {
  if (!values.length) return { n: 0, p50: null, p95: null, p99: null, max: null, mean: null };
  const v = Array.from(values).sort((a, b) => a - b);
  const at = (q) => v[Math.min(v.length - 1, Math.max(0, Math.ceil(q * v.length) - 1))];
  let sum = 0;
  for (const x of v) sum += x;
  return { n: v.length, p50: round(at(0.5), digits), p95: round(at(0.95), digits), p99: round(at(0.99), digits),
           max: round(v[v.length - 1], digits), mean: round(sum / v.length, digits) };
}

function sortedObj(o, by) {
  const out = {};
  for (const k of Object.keys(o).sort(by || ((a, b) => (a < b ? -1 : a > b ? 1 : 0)))) out[k] = o[k];
  return out;
}

// ---- per-client rate distributions ------------------------------------------------------------------
// matrix: Float64Array(n * secs), one row per client, one column per simulated second.
// avg   = a client's mean rate over the seconds it was online   -> distribution across clients
// peak1s= a client's busiest single second                       -> distribution across clients
function perClientDist(matrix, n, secs, onlineFrom, lastSec, digits) {
  const avg = [], peak = [];
  for (let i = 0; i < n; i++) {
    const from = Math.min(onlineFrom[i], lastSec);
    let sum = 0, mx = 0;
    for (let s = from; s <= lastSec; s++) {
      const x = matrix[i * secs + s];
      sum += x;
      if (x > mx) mx = x;
    }
    avg.push(sum / Math.max(1, lastSec - from + 1));
    peak.push(mx);
  }
  const strip = ({ p50, p95, p99, max }) => ({ p50, p95, p99, max });
  return { avg: strip(pct(avg, digits)), peak1s: strip(pct(peak, digits)) };
}

// ---- final-state convergence ------------------------------------------------------------------------
// finalStates: [{ idx, digest, envs: Map(id -> { kind, ts, author }), certs: Set(key) }]
function convergence(finalStates) {
  const n = finalStates.length;
  // Universe = every envelope id held by anyone, at its newest timestamp (votes are last-writer-wins slots).
  const latest = new Map();
  const certUniverse = new Set();
  for (const st of finalStates) {
    for (const [id, e] of st.envs) {
      const cur = latest.get(id);
      if (!cur || e.ts > cur.ts) latest.set(id, { kind: e.kind, ts: e.ts, author: e.author });
    }
    for (const ck of st.certs) certUniverse.add(ck);
  }
  const authorCerts = new Set();
  for (const e of latest.values()) if (certUniverse.has(e.author)) authorCerts.add(e.author);

  const total = {}, have = {};
  for (const e of latest.values()) total[e.kind] = (total[e.kind] || 0) + 1;
  let fullySynced = 0;
  for (const st of finalStates) {
    let all = true;
    for (const [id, e] of latest) {
      const mine = st.envs.get(id);
      if (mine && mine.ts === e.ts) have[e.kind] = (have[e.kind] || 0) + 1;
      else all = false;
    }
    if (all) fullySynced++;
  }
  const out = { players: n, items: {} };
  let sumHave = 0, sumTotal = 0;
  for (const k of Object.keys(KIND_NAME)) {
    const t = total[k] || 0;
    out.items[KIND_NAME[k]] = t;
    if (k === 'D' && !t) continue;
    out[KIND_NAME[k] + 'Pct'] = t ? round(100 * (have[k] || 0) / (t * n), 3) : 100;
    sumHave += have[k] || 0;
    sumTotal += t * n;
  }
  out.allEnvelopesPct = sumTotal ? round(100 * sumHave / sumTotal, 3) : 100;
  out.playersWithEverythingPct = n ? round(100 * fullySynced / n, 2) : 100;

  let certHave = 0, authorCertHave = 0;
  for (const st of finalStates) {
    for (const ck of st.certs) {
      certHave++;
      if (authorCerts.has(ck)) authorCertHave++;
    }
  }
  out.items.certs = certUniverse.size;
  out.items.authorCerts = authorCerts.size;
  out.certsPct = certUniverse.size ? round(100 * certHave / (certUniverse.size * n), 3) : 100;
  out.authorCertsPct = authorCerts.size ? round(100 * authorCertHave / (authorCerts.size * n), 3) : 100;

  // Digest agreement: do all online peers advertise the same store digest (envelopes AND certs)?
  const groups = new Map();
  for (const st of finalStates) groups.set(st.digest, (groups.get(st.digest) || 0) + 1);
  const largest = Math.max(0, ...groups.values());
  out.digest = {
    allEqual: groups.size <= 1,
    distinct: groups.size,
    largestGroupPct: n ? round(100 * largest / n, 2) : 100,
  };
  return { out, latest };
}

// ---- propagation over time (from the accept hooks) -----------------------------------------------------
// arrivals: flat [playerIdx, simTime, kind, id, ts, ...] - one record per envelope accepted by a client
// (its own creations included). Times are simulated seconds since the start of the run.
function propagation(arrivals, players, startTime, durationSec, sampleEvery) {
  const n = players.length;
  // first arrival of each envelope id at each player (a re-voted slot counts once, at its first version)
  const byId = new Map(); // id -> { kind, created, times: Float64Array(n) filled with Infinity }
  for (let i = 0; i < arrivals.length; i += 5) {
    const idx = arrivals[i], t = arrivals[i + 1] - startTime, kind = arrivals[i + 2], id = arrivals[i + 3];
    let rec = byId.get(id);
    if (!rec) { rec = { kind, created: t, times: new Float64Array(n).fill(Infinity) }; byId.set(id, rec); }
    if (t < rec.times[idx]) rec.times[idx] = t;
    if (t < rec.created) rec.created = t;
  }
  const joinAt = players.map(p => p.joinAt - startTime);

  // Time for an envelope to reach 50% / 90% / 100% of ALL players (cold joiners included, so "100%" also
  // waits for everyone who logs in later). null = not reached before the run ended.
  const reach = (kinds) => {
    const t50 = [], t90 = [], t100 = [];
    let total = 0;
    for (const rec of byId.values()) {
      if (!kinds.includes(rec.kind)) continue;
      total++;
      const ts = Array.from(rec.times).filter(Number.isFinite).sort((a, b) => a - b);
      const need = (q) => Math.ceil(q * n);
      if (ts.length >= need(0.5)) t50.push(ts[need(0.5) - 1] - rec.created);
      if (ts.length >= need(0.9)) t90.push(ts[need(0.9) - 1] - rec.created);
      if (ts.length >= n) t100.push(ts[n - 1] - rec.created);
    }
    const s = (list) => { const p = pct(list, 2); return { reached: p.n, p50: p.p50, p95: p.p95, max: p.max }; };
    return { total, to50pct: s(t50), to90pct: s(t90), to100pct: s(t100) };
  };

  // Coverage curve: at time T, share of (online player, envelope that exists) pairs already delivered.
  const timeline = { t: [], postsPct: [], allEnvelopesPct: [] };
  for (let T = sampleEvery; T <= durationSec + 1e-9; T += sampleEvery) {
    let online = 0;
    for (let i = 0; i < n; i++) if (joinAt[i] <= T) online++;
    let haveP = 0, totP = 0, haveA = 0, totA = 0;
    for (const rec of byId.values()) {
      if (rec.created > T) continue;
      let c = 0;
      for (let i = 0; i < n; i++) if (rec.times[i] <= T) c++;
      haveA += c; totA += online;
      if (rec.kind === 'P') { haveP += c; totP += online; }
    }
    timeline.t.push(round(T, 2));
    timeline.postsPct.push(totP ? round(100 * haveP / totP, 2) : null);
    timeline.allEnvelopesPct.push(totA ? round(100 * haveA / totA, 2) : null);
  }

  // Cold joiners: seconds from login until the client holds everything that existed when it logged in.
  const cold = players.filter(p => p.cold);
  const catchAll = [], catchPosts = [], firstItem = [];
  let neverAll = 0, neverPosts = 0, nothingToCatch = 0;
  for (const p of cold) {
    const j = joinAt[p.idx];
    if (j > durationSec) continue;
    let worstAll = 0, worstPosts = 0, pending = 0, first = Infinity;
    for (const rec of byId.values()) {
      const t = rec.times[p.idx];
      if (t < first) first = t;
      if (rec.created > j) continue;
      pending++;
      if (t > worstAll) worstAll = t;
      if (rec.kind === 'P' && t > worstPosts) worstPosts = t;
    }
    if (!pending) { nothingToCatch++; continue; }
    if (Number.isFinite(worstAll)) catchAll.push(worstAll - j); else neverAll++;
    if (Number.isFinite(worstPosts)) catchPosts.push(Math.max(0, worstPosts - j)); else neverPosts++;
    if (Number.isFinite(first)) firstItem.push(Math.max(0, first - j));
  }
  const s = (list) => { const p = pct(list, 2); return { n: p.n, p50: p.p50, p95: p.p95, max: p.max }; };
  const coldJoiners = {
    count: cold.length,
    nothingToCatchUp: nothingToCatch,
    catchUpAllSec: s(catchAll), neverCaughtUpAll: neverAll,
    catchUpPostsSec: s(catchPosts), neverCaughtUpPosts: neverPosts,
    firstItemSec: s(firstItem),
  };

  return {
    propagation: { posts: reach(['P']), replies: reach(['R']), votes: reach(['V']), allEnvelopes: reach(['P', 'R', 'V', 'D']) },
    timeline: { sampleEverySec: sampleEvery, ...timeline },
    coldJoiners,
  };
}

// ---- steady-state window ------------------------------------------------------------------------------
function steadyState(m, n, secs, lastSec, windowSec, activityEndSec) {
  const from = Math.max(0, lastSec - windowSec + 1);
  const span = lastSec - from + 1;
  const sumRange = (arr) => { let s = 0; for (let i = from; i <= lastSec; i++) s += arr[i]; return s; };
  const byType = {};
  for (const t of Object.keys(m.secTypeTxPkts)) {
    const pk = sumRange(m.secTypeTxPkts[t]);
    if (pk > 0) byType[t] = { txPktsPerSec: round(pk / span, 3), txBytesPerSec: round(sumRange(m.secTypeTxBytes[t]) / span, 1) };
  }
  const clientBps = [], clientMps = [];
  for (let i = 0; i < n; i++) {
    let b = 0, k = 0;
    for (let s = from; s <= lastSec; s++) { b += m.nodeSecTxBytes[i * secs + s]; k += m.nodeSecTxPkts[i * secs + s]; }
    clientBps.push(b / span);
    clientMps.push(k / span);
  }
  const txBytes = sumRange(m.secTxBytes), txPkts = sumRange(m.secTxPkts);
  const strip = ({ p50, p95, max }) => ({ p50, p95, max });
  return {
    windowSec: span,
    fromSec: from,
    toSec: lastSec + 1,
    // true when scheduled user actions can still fall inside the window: it is then NOT pure idle chatter
    overlapsActivity: from < activityEndSec,
    avgClientTxBps: round(txBytes / span / n, 2),
    avgClientTxMsgsPerSec: round(txPkts / span / n, 4),
    txPktsPerSec: round(txPkts / span, 2),
    serverDeliveriesPerSec: round(sumRange(m.secDeliveries) / span, 2),
    serverDeliveredBytesPerSec: round(sumRange(m.secDeliveredBytes) / span, 1),
    perClientTxBps: strip(pct(clientBps, 1)),
    perClientTxMsgsPerSec: strip(pct(clientMps, 3)),
    byType: sortedObj(byType),
  };
}

function parseFinalState(idx, text) {
  const lines = text.split('\n');
  const st = { idx, digest: lines[0], envs: new Map(), certs: new Set() };
  for (let i = 1; i < lines.length; i++) {
    const ln = lines[i];
    if (!ln) continue;
    const f = ln.split('\t');
    if (f[0] === 'K') st.certs.add(f[1]);
    else st.envs.set(f[1], { kind: f[0], ts: Number(f[2]), author: f[3] });
  }
  return st;
}

// raw: { metrics, present, finalStates:[{idx,text}], arrivals, luaStats }
function buildResult({ cfg, opts, world, raw, publishedIds, steadyWindowSec, timelineEverySec }) {
  const m = raw.metrics;
  const n = cfg.numPlayers;
  const durationSec = cfg.durationSec;
  const secs = Math.ceil(durationSec) + 2;
  const lastSec = Math.max(0, Math.ceil(durationSec) - 1);
  const startSec = Math.floor(world.startTime);
  const onlineFrom = world.players.map(p => Math.max(0, Math.floor(p.joinAt) - startSec));

  const rate = (o) => {
    const out = {};
    for (const k of Object.keys(o)) {
      const v = o[k];
      out[k] = { txPkts: v.txPkts || 0, txBytes: v.txBytes || 0, deliveries: v.deliveries || 0, deliveredBytes: v.deliveredBytes || 0 };
    }
    return sortedObj(out);
  };
  const whisperByType = {};
  for (const k of Object.keys(m.byChanType)) {
    const [chan, type] = k.split('/');
    if (chan === 'WHISPER') whisperByType[type] = { txPkts: m.byChanType[k].txPkts, txBytes: m.byChanType[k].txBytes };
  }

  const finalStates = raw.finalStates.map(f => parseFinalState(f.idx, f.text)).sort((a, b) => a.idx - b.idx);
  const conv = convergence(finalStates);
  const prop = propagation(raw.arrivals, world.players, world.startTime, durationSec, timelineEverySec);

  let clientsThrottled = 0;
  for (let i = 0; i < n; i++) if (m.nodeThrottled[i] > 0) clientsThrottled++;

  const totalPossible = n * publishedIds.length;
  return {
    // ---- legacy headline fields (unchanged meaning) ----
    label: cfg.label,
    numPlayers: n,
    durationSec,
    avgClientTxBps: m.txBytes / durationSec / n,
    maxClientTxBps: maxOf(m.nodeSecTxBytes),
    maxClientRxBps: maxOf(m.nodeSecRxBytes),
    maxClientRxPps: maxOf(m.nodeSecRxPkts),
    avgServerDeliveriesPerSec: m.serverDeliveries / durationSec,
    peakServerDeliveriesPerSec: maxOf(m.secDeliveries),
    avgServerBytesPerSec: m.serverDeliveredBytes / durationSec,
    txPackets: m.txPackets,
    serverDeliveries: m.serverDeliveries,
    byTagTx: m.byTagTx,
    byChanDeliveries: m.byChanDeliveries,
    convergencePct: totalPossible > 0 ? (raw.present / totalPossible) * 100 : 100,

    // ---- traffic breakdown ----
    txBytes: m.txBytes,
    frames: {
      // type = first tab-separated field; envelopes split by kind (E:P post, E:R reply, E:V vote, E:D delete);
      // chunked payloads as C:first(<inner type>) / C:cont; anything unrecognised is counted under "?<byte>"
      byType: rate(m.byType),
      byChannel: rate(m.byChan),
      byChannelAndType: sortedObj(m.byChanType),
      unknownTagPackets: m.unknownTagPackets,
    },
    whisper: {
      byType: sortedObj(whisperByType),
      // sends the server would not deliver; they are still counted as TX (the client did send them)
      toOfflinePackets: m.undelivered.whisperOffline || 0,
      toOfflineBytes: m.undeliveredBytes.whisperOffline || 0,
      toOfflineByType: sortedObj(m.whisperOfflineByType),
    },
    undelivered: sortedObj(m.undelivered),

    // ---- per-client distributions (percentiles ACROSS clients) ----
    perClient: {
      txBytesPerSec: perClientDist(m.nodeSecTxBytes, n, secs, onlineFrom, lastSec, 1),
      txMsgsPerSec: perClientDist(m.nodeSecTxPkts, n, secs, onlineFrom, lastSec, 3),
      rxBytesPerSec: perClientDist(m.nodeSecRxBytes, n, secs, onlineFrom, lastSec, 1),
      rxMsgsPerSec: perClientDist(m.nodeSecRxPkts, n, secs, onlineFrom, lastSec, 3),
    },

    // ---- server-side addon message throttle (observed against a model, not enforced unless requested) ----
    throttlesHit: m.throttlesHit,
    throttle: {
      model: raw.throttleModel,
      enforced: !!opts.enforceThrottle,
      throttlesHit: m.throttlesHit,
      clientsThrottled,
      worstClientHits: maxOf(m.nodeThrottled),
      addonReportedThrottledOut: raw.luaStats.throttledOut || 0,
    },

    // ---- convergence at the end of the run ----
    convergence: conv.out,
    // ---- convergence over time ----
    propagation: prop.propagation,
    coldJoiners: prop.coldJoiners,
    timeline: prop.timeline,
    // ---- idle chatter: traffic in the last N seconds, after scheduled activity has stopped ----
    steadyState: steadyState(m, n, secs, lastSec, steadyWindowSec, Math.ceil(world.activityEndsAt - world.startTime)),

    addonStats: raw.luaStats,
  };
}

module.exports = { buildResult, pct, round };
