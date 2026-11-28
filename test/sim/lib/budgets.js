'use strict';
// Target budgets for "polite" behaviour (the ones being committed on perf/polite-gossip-phase2).
// score() turns a run summary into pass/fail rows; the growth-exponent budget is checked by
// size sweeps (see run.js).

const BUDGETS = {
  throttleResults: 0,
  offlineWhispers: 0,
  minConvergence: 0.99,          // posts, replies, votes, certs (items older than 120 s)
  p99MsgsPerSec60s: 0.25,
  p99BytesPerSec60s: 200,
  meanBytesPerSec: 50,
  whisperTargetsPerMin: 6,       // p99 over client-minutes
  deliveriesPerNeeded: 2,
  growthExponent: 0.15,          // per-client load vs network size
};

function score(s) {
  const rows = [];
  const add = (name, value, limit, pass) => rows.push({ name, value, limit, pass: value == null ? null : pass });
  const le = (name, value, limit) => add(name, value, '<= ' + limit, value <= limit);
  le('throttle results', s.limits ? s.limits.throttled : null, BUDGETS.throttleResults);
  le('whispers to offline players', s.whispers.toOffline, BUDGETS.offlineWhispers);
  const c = s.convergence.settled;
  const vals = [c.P, c.R, c.V, c.K].filter(v => v != null);
  const worst = vals.length ? Math.min(...vals) : null;
  add('convergence, worst of posts/replies/votes/certs (settled)', worst, '>= ' + BUDGETS.minConvergence, worst >= BUDGETS.minConvergence);
  const w = s.window60s;
  const has = w && w.samples > 0;
  le('client p99 msg/s over 60 s', has ? w.msgsPerSec.p99 : null, BUDGETS.p99MsgsPerSec60s);
  le('client p99 B/s over 60 s', has ? w.bytesPerSec.p99 : null, BUDGETS.p99BytesPerSec60s);
  le('client mean TX B/s', s.client.txBytesPerSec.avg, BUDGETS.meanBytesPerSec);
  le('distinct whisper targets per client-minute (p99)', has ? w.whisperTargetsPerMin.p99 : null, BUDGETS.whisperTargetsPerMin);
  le('deliveries per needed recipient', s.amplification.deliveriesPerNeeded, BUDGETS.deliveriesPerNeeded);
  return rows;
}

module.exports = { BUDGETS, score };
