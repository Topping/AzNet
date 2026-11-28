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
  const a = s.amplification, c = s.convergence.final, k = a.byKind;
  const red = (x) => ({ redundancyFactor: { mean: x.deliveriesPerNeeded, p95: null } });   // per-item p95 is not tracked here
  return {
    avgClientTxBps: s.client.txBytesPerSec.avg,
    perClient: { txBytesPerSec: { avg: { p50: s.client.txBytesPerSec.p50, p95: s.client.txBytesPerSec.p95, p99: s.client.txBytesPerSec.p99, max: s.client.txBytesPerSec.max } } },
    clientLimits: s.clientLimits,
    convergence: { postsPct: pct(c.P), repliesPct: pct(c.R), votesPct: pct(c.V), authorCertsPct: pct(c.K), certsPct: pct(c.K), digest: { largestGroupPct: pct(s.convergence.digestAgreement), distinct: s.convergence.distinctDigests } },
    amplification: {
      redundancy: { posts: red(k.P), replies: red(k.R), votes: red(k.V), certs: red(k.K) },
      duplicates: { duplicateRatio: a.duplicateRatio, wastedBytes: a.wastedBytes },
      overhead: { wireBytesPerContentByte: a.protocolBytesPerContentByte },
    },
  };
}

function get(obj, dotted) { let o = obj; for (const p of dotted.split('.')) { if (o == null) return undefined; o = o[p]; } return o; }

function score(s, profile) {
  const shared = s.shared || sharedMetrics(s);
  const rows = [];
  for (const b of TARGETS.budgets) {
    if (/^(micro|scaling):/.test(b.metric)) continue;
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
