'use strict';
// Budget scorecard. The budgets are DATA shared with test/load-sim.js: test/budgets/targets.json.
// Each budget names a metric by the path it has in load-sim's result JSON; sharedMetrics() exposes
// this simulator's summary under those same names (summary.shared), so both harnesses are scored
// against one list. Budgets on micro-scenarios ("micro:...") and on scaling exponents
// ("scaling:...") are not evaluated per run here: use --probe and a size --sweep for those.

const path = require('node:path');
const TARGETS = require(path.join(__dirname, '..', '..', 'budgets', 'targets.json'));

const GROWTH_EXPONENT = (TARGETS.budgets.find(b => /^scaling:/.test(b.metric)) || { max: 0.15 }).max;

// This simulator's numbers under load-sim's metric names (see test/README.md "What each metric means").
function sharedMetrics(s) {
  const pct = (v) => (v == null ? null : Math.round(v * 10000) / 100);
  const a = s.amplification, st = s.convergence.steady || s.convergence.final, k = a.byKind;
  const dgShare = s.convergence.steadyDigestAgreement != null ? s.convergence.steadyDigestAgreement : s.convergence.digestAgreement;
  const dgDist = s.convergence.steadyDistinctDigests != null ? s.convergence.steadyDistinctDigests : s.convergence.distinctDigests;
  const red = (x) => ({ redundancyFactor: { mean: x.deliveriesPerNeeded, p95: null } });   // per-item p95 is not tracked here
  return {
    avgClientTxBps: s.client.txBytesPerSec.avg,
    perClient: { txBytesPerSec: { avg: { p50: s.client.txBytesPerSec.p50, p95: s.client.txBytesPerSec.p95, p99: s.client.txBytesPerSec.p99, max: s.client.txBytesPerSec.max } } },
    clientLimits: s.clientLimits,
    convergence: {
      postsPct: pct(st.P), repliesPct: pct(st.R), votesPct: pct(st.V), authorCertsPct: pct(st.K), certsPct: pct(s.convergence.final.K),
      digest: { largestGroupPct: pct(dgShare), distinct: dgDist },
      timely: s.convergence.timely ? {
        windowSec: s.convergence.timely.windowSec,
        posts: s.convergence.timely.P,
        replies: s.convergence.timely.R,
        votes: s.convergence.timely.V,
      } : undefined,
    },
    coldJoin: s.coldJoin ? {
      joins: s.coldJoin.joins,
      converged: s.coldJoin.converged,
      convergedPct: s.coldJoin.joins ? pct(s.coldJoin.converged / s.coldJoin.joins) : null,
      p50: s.coldJoin.converged ? s.coldJoin.p50 : null,
      p95: s.coldJoin.converged ? s.coldJoin.p95 : null,
      max: s.coldJoin.converged ? s.coldJoin.max : null,
    } : undefined,
    amplification: {
      redundancy: { posts: red(k.P), replies: red(k.R), votes: red(k.V), certs: red(k.K) },
      duplicates: { duplicateRatio: a.duplicateRatio, wastedBytes: a.wastedBytes },
      overhead: { wireBytesPerContentByte: a.protocolBytesPerContentByte },
    },
    // Cross-guild reach (sim only): share of (tracked post, other guild with AzNet members) pairs reached,
    // and the same over the guilds that are statically connected to the author (see metrics.js).
    boundary: s.boundary ? {
      guildReachedPct: pct(s.boundary.guild.reached), guildReachedOfConnectedPct: pct(s.boundary.guild.reachedOfConnected),
      guildHopP50: s.boundary.guild.p50,
    } : undefined,
    // Per-role figures under the same names as the whole-population ones (sim only):
    // roles.<group>.clientLimits.* and roles.<group>.perClient.*; groups are listed in metrics.js _roles.
    roles: s.roles ? sharedRoles(s.roles) : undefined,
  };
}

function sharedRoles(roles) {
  const out = {};
  for (const [name, g] of Object.entries(roles.groups)) {
    const has = g.sampled > 0;
    out[name] = {
      clients: g.n,
      perClient: { txBytesPerSec: { avg: g.txBytesPerSec }, rxBytesPerSec: { avg: g.rxBytesPerSec }, txMsgsPerSec: { avg: g.txMsgsPerSec } },
      clientLimits: {
        maxClient1sBytesInclOverhead: g.n ? g.peak1sBytesInclOverhead.max : null,
        nonWhisperMsgsPerSecOver60s: has ? g.nonWhisperMsgsPerSecOver60s : null,
        whisperMsgsPerSecOver60s: has ? g.whisperMsgsPerSecOver60s : null,
        distinctWhisperTargetsPerMinute: has ? g.distinctWhisperTargetsPerMinute : null,
      },
    };
  }
  return out;
}

function get(obj, dotted) { let o = obj; for (const p of dotted.split('.')) { if (o == null) return undefined; o = o[p]; } return o; }

function score(s, profile) {
  const shared = s.shared || sharedMetrics(s);
  const rows = [];
  for (const b of TARGETS.budgets) {
    if (/^(micro|scaling):/.test(b.metric)) continue;
    if (b.scenarios && !b.scenarios.includes(s.scenario)) continue;
    let limit = b.max !== undefined ? b.max : b.min, kind = b.min !== undefined ? 'min' : 'max';
    if (b.maxFromProfile && profile && profile.prefixBucket) {
      const base = b.maxFromProfile.value === 'throttleBurst' ? profile.prefixBucket.burst : profile.prefixBucket.perSec;
      limit = Math.round(base * b.maxFromProfile.factor * 1000) / 1000;
    }
    const value = get(shared, b.metric);
    const known = typeof value === 'number' && typeof limit === 'number';
    rows.push({ name: b.id, metric: b.metric, value: known ? value : null, limit: `${kind === 'min' ? '>=' : '<='} ${limit}`, hard: !!b.hard, pass: known ? (kind === 'min' ? value >= limit : value <= limit) : null });
  }
  return rows;
}

module.exports = { TARGETS, GROWTH_EXPONENT, BUDGETS: { growthExponent: GROWTH_EXPONENT }, sharedMetrics, score };
