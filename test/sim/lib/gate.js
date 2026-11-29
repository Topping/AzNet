'use strict';
// Machine-checkable pass/fail for the realm simulator, mirroring test/run-sims.js:
//   --check <budgets.json>   (repeatable) score a budget file; any FAIL makes run.js exit 1
//   --write-budgets <file>   write "no worse than this run" regression budgets
//
// Everything a run.js invocation measured is collected into one matrix:
//   runs     [{ label, summary }]           single runs, sweep points, profile runs
//   scaling  [{ name, kind, exponent, ...}] growth exponents from a sweep (adoption ladder, mesh size)
//   micro    [{ label, events }]            single-event costs from lib/probe.js, under load-sim's names
// Budget metric names (test/budgets/targets.json):
//   "<dot.path>"          looked up in each run's summary.shared (load-sim names), then in the summary itself
//   "micro:<event>.<f>"   looked up in each probe point
//   "scaling:<name>"      a growth exponent by name (see SCALING below)
// Optional budget fields: "runs": [labels] / "scenarios": [names] restrict a per-run budget. Budgets
// bound to load-sim tiers ("tiers": [...], as in regression-guard.json) do not apply here and are
// listed as ignored.

const fs = require('node:fs');
const path = require('node:path');
const { getPath } = require('./scenario');
const { resolveProfile } = require('./limits');
const report = require('./report');

// Per-client cost metrics whose growth exponent is reported. `kind` says what was varied:
//   mesh      players at fixed adoption: mesh size grows, local (per-player) degree stays fixed
//   adoption  adoption.rate at a fixed realm: the share of each player's friends running AzNet grows
// The mesh names are the ones test/run-sims.js uses for its player tiers (budgets S1 / S1b).
const SCALING = [
  ['avg TX B/s per client', 'client.txBytesPerSec.avg'],
  ['avg TX msg/s per client', 'client.txMsgsPerSec.avg'],
  ['avg RX B/s per client', 'client.rxBytesPerSec.avg'],
  ['p99 TX B/s per client', 'client.txBytesPerSec.p99'],
  ['bridge p99 TX B/s per client', 'roles.groups.bridge.txBytesPerSec.p99'],
  ['bridge p99 whisper targets per minute', 'roles.groups.bridge.distinctWhisperTargetsPerMinute.p99'],
  ['server deliveries per online client', 'server.deliveriesPerAdopterOnlinePerSec'],
];
const SCALING_PREFIX = { mesh: '', adoption: 'adoption: ' };
const SWEEP_KIND = { players: 'mesh', 'adoption.rate': 'adoption' };

// points: [{ label, summary }] in sweep order. x = AzNet clients online on average.
// For adoption sweeps on real scenarios, fit the growth exponent over the post-percolation plateau
// (adoption.rate >= 0.15 and mean online AzNet friend degree >= 1.8, docs/phase3-goal.md): below percolation,
// most nodes sit in disconnected fragments so crossing percolation measures mesh activation rather than
// superlinear protocol cost.
function scalingFrom(kind, points, limit = 0.15) {
  let fitPts = points;
  if (kind === 'adoption' && points.length > 0 && points.every(p => p.summary && p.summary.players > 0 && p.summary.adopters > 0)) {
    fitPts = points.filter((p) => {
      const rate = p.summary.adopters / p.summary.players;
      const deg = p.summary.roles && p.summary.roles.meanOnlineAdopterDegree;
      return rate >= 0.15 - 1e-9 && (deg == null || deg >= 1.8);
    });
  }
  const xs = fitPts.map(p => p.summary.population.avgAdoptersOnline);
  return SCALING.map(([name, metric]) => {
    const ys = fitPts.map(p => getPath(p.summary, metric));
    const e = fitPts.length >= 3 ? report.growthExponent(xs, ys) : null;
    return {
      name: SCALING_PREFIX[kind] + name, kind, metric, exponent: e == null ? null : Math.round(e * 1000) / 1000, limit,
      flagged: e != null && e > limit,
      points: points.map(p => [p.summary.population.avgAdoptersOnline, getPath(p.summary, metric)]),
      labels: points.map(p => p.label),
    };
  });
}

function printScaling(scaling, log = console.log) {
  if (!scaling.length) return;
  log('\nPer-client cost against AzNet clients online (exponent b in cost ~ N^b):');
  report.table(['metric ~ N^b', 'varied', 'b', 'limit', 'verdict', 'points (clients online: value)'],
    scaling.map(s => [s.name, s.kind === 'mesh' ? 'mesh size' : 'adoption', s.exponent, s.limit, s.exponent == null ? 'n/a' : s.exponent > 1 ? 'SUPERLINEAR' : s.flagged ? 'over' : 'ok',
      s.points.map(([x, y]) => `${Math.round(x)}: ${report.fmtCell(y)}`).join(', ')]), log);
}

// lib/probe.js point -> load-sim's micro-scenario names (test/run-sims.js microSummary).
// Not measured here: coldlogin.servedByPeers, offline.* (no such probe event).
function microFromProbe(point) {
  const ev = point.events, n = Math.max(1, point.clients - 1);
  const per = (k) => (ev[k] && ev[k].frames.mean != null ? ev[k].frames.mean / n : null);
  const missing = point.itemsBeforeEvent;
  const cold = ev['cold-login'];
  return {
    post: { framesPerOnlineNode: per('P'), frames: ev.P.frames.mean },
    reply: { framesPerOnlineNode: per('R'), frames: ev.R.frames.mean },
    vote: { framesPerOnlineNode: per('V'), frames: ev.V.frames.mean },
    votechange: { framesPerOnlineNode: per('VC'), frames: ev.VC.frames.mean },
    coldlogin: { frames: cold.frames.mean, missingItems: missing, framesPerMissingItem: missing && cold.frames.mean != null ? cold.frames.mean / missing : null },
    syncedlogin: { frames: ev.login.frames.mean },
    idle: point.idleAfter10Min ? { ...point.idleAfter10Min, framesPerClientPer5Min: 5 * point.idle.framesPerClientPerMin } : {},
  };
}

function printMicro(micro, log = console.log) {
  if (!micro.length) return;
  log('\nSingle-event cost under load-sim\'s micro-scenario names (lib/probe.js, mean across seeds):');
  const f = (v) => (v == null ? 'n/a' : report.fmtCell(v));
  report.table(['probe', 'post fr/node', 'reply fr/node', 'vote fr/node', 'cold fr/missing item', 'idle fr/client/5min (after 10 min)', 'idle trend'],
    micro.map(m => [m.label, f(m.events.post.framesPerOnlineNode), f(m.events.reply.framesPerOnlineNode), f(m.events.vote.framesPerOnlineNode),
      f(m.events.coldlogin.framesPerMissingItem), f(m.events.idle.after10MinFramesPerClientPer5Min), f(m.events.idle.after10MinTrend)]), log);
}

function profileLimit(b, summary) {
  if (!b.maxFromProfile) return b.max;
  const name = summary && summary.limits ? summary.limits.profile : undefined;
  const p = resolveProfile({ limits: name });
  if (!p.prefixBucket) return undefined;
  const base = b.maxFromProfile.value === 'throttleBurst' ? p.prefixBucket.burst : p.prefixBucket.perSec;
  return Math.round(base * b.maxFromProfile.factor * 1000) / 1000;
}

function runValue(summary, metric) {
  let v = getPath(summary.shared || {}, metric);
  if (v === undefined) v = getPath(summary, metric);
  return v;
}

function verdictOf(value, b, max) {
  if (typeof value !== 'number' || Number.isNaN(value)) return 'SKIP';
  if (max !== undefined && value > max) return 'FAIL';
  if (b.min !== undefined && value < b.min) return 'FAIL';
  return 'pass';
}

function checkBudgets(file, matrix) {
  const spec = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const rows = [];
  let ignored = 0;
  for (const b of spec.budgets) {
    const push = (tier, value, max) => rows.push({
      id: b.id || b.metric, metric: b.metric, tier, value: typeof value === 'number' ? value : null,
      limit: max !== undefined ? `<= ${max}` : `>= ${b.min}`, verdict: verdictOf(value, b, max), hard: !!b.hard,
    });
    if (b.tiers && !b.runs) { ignored++; continue; }
    if (b.metric.startsWith('scaling:')) {
      const s = matrix.scaling.find(x => x.name === b.metric.slice(8));
      push('sweep', s ? s.exponent : null, b.max);
      continue;
    }
    if (b.metric.startsWith('micro:')) {
      const [ev, field] = b.metric.slice(6).split('.');
      if (!matrix.micro.length) push('probe', null, b.max);
      for (const m of matrix.micro) push(m.label, m.events[ev] ? m.events[ev][field] : null, b.max);
      continue;
    }
    const runs = matrix.runs.filter(r => r.summary && (!b.runs || b.runs.includes(r.label)) && (!b.scenarios || b.scenarios.includes(r.summary.scenario)));
    for (const r of runs) push(r.label, runValue(r.summary, b.metric), profileLimit(b, r.summary));
  }
  return {
    file, name: spec.name || path.basename(file), kind: spec.kind || 'budget', rows, ignored,
    failed: rows.filter(r => r.verdict === 'FAIL').length, skipped: rows.filter(r => r.verdict === 'SKIP').length,
    hardFailed: rows.filter(r => r.verdict === 'FAIL' && r.hard).length,
  };
}

function printCheck(chk, opts = {}, log = console.log) {
  const passed = chk.rows.length - chk.failed - chk.skipped;
  log(`\nBudget check: ${chk.name} [${chk.kind}] - ${passed} pass, ${chk.failed} FAIL (${chk.hardFailed} hard), ${chk.skipped} not measured` +
    (chk.ignored ? `, ${chk.ignored} load-sim tier budget(s) ignored` : ''));
  const shown = opts.all ? chk.rows : chk.rows.filter(r => r.verdict !== 'SKIP');
  if (!shown.length) return;
  report.table(['budget', 'run', 'verdict', 'limit', 'measured', 'gate'],
    shown.map(r => [r.id, r.tier, r.verdict, r.limit, r.value == null ? 'not measured' : r.value, r.hard ? 'hard' : '']), log);
}

// "No worse than this run": per run label, each guarded metric may degrade by `margin` plus a slack.
const GUARDED = [
  ['convergence.postsPct', 'min', 1], ['convergence.votesPct', 'min', 1], ['convergence.authorCertsPct', 'min', 1],
  ['avgClientTxBps', 'max', 2], ['perClient.txBytesPerSec.avg.p99', 'max', 5],
  ['clientLimits.throttleResults', 'max', 20], ['clientLimits.whispersToOffline', 'max', 5],
  ['clientLimits.maxClient1sBytesInclOverhead', 'max', 50], ['clientLimits.nonWhisperMsgsPerSecOver60s.p99', 'max', 0.02],
  ['clientLimits.whisperMsgsPerSecOver60s.p99', 'max', 0.02], ['clientLimits.distinctWhisperTargetsPerMinute.p99', 'max', 1],
  ['roles.bridge.perClient.txBytesPerSec.avg.p99', 'max', 5], ['roles.bridge.clientLimits.maxClient1sBytesInclOverhead', 'max', 50],
  ['roles.bridge.clientLimits.whisperMsgsPerSecOver60s.p99', 'max', 0.02], ['roles.bridge.clientLimits.distinctWhisperTargetsPerMinute.p99', 'max', 1],
  ['boundary.guildReachedOfConnectedPct', 'min', 2],
  ['amplification.redundancy.posts.redundancyFactor.mean', 'max', 0.1], ['amplification.duplicates.duplicateRatio', 'max', 0.03],
];

function regressionBudgets(matrix, margin = 0.3) {
  const budgets = [];
  const lim = (v, dir, rel, slack) => Number((dir === 'max' ? Math.max(v, 0) * (1 + rel) + slack : Math.max(0, v * (1 - rel) - slack)).toPrecision(4));
  for (const r of matrix.runs) {
    if (!r.summary) continue;
    for (const [metric, dir, slack] of GUARDED) {
      const v = runValue(r.summary, metric);
      if (typeof v !== 'number' || Number.isNaN(v)) continue;
      budgets.push({ id: `${metric} @${r.label}`, metric, runs: [r.label], [dir]: lim(v, dir, margin, slack), measured: v });
    }
  }
  for (const s of matrix.scaling) {
    if (s.exponent == null) continue;
    budgets.push({ id: `scaling:${s.name}`, metric: `scaling:${s.name}`, max: lim(s.exponent, 'max', margin, 0.05), measured: s.exponent });
  }
  for (const m of matrix.micro) {
    for (const [ev, fields] of Object.entries(m.events)) {
      for (const [field, v] of Object.entries(fields)) {
        if (typeof v !== 'number' || !Number.isFinite(v) || field === 'missingItems') continue;
        budgets.push({ id: `micro:${ev}.${field} @${m.label}`, metric: `micro:${ev}.${field}`, max: lim(v, 'max', Math.max(margin, 1), 1), measured: v });
      }
    }
  }
  return {
    name: 'sim regression guard', kind: 'regression-guard',
    description: `"No worse than today": generated by test/sim/run.js --write-budgets with a ${Math.round(margin * 100)}% relative margin plus a small ` +
      'absolute slack per metric (single-event costs, being differences of two runs, get 100%). NOT targets - they only catch regressions. ' +
      'Per-run budgets are bound to the run label they were measured on ("runs"); check them with the same run.js command.',
    budgets,
  };
}

// Shared tail of every run.js mode: score --check files, write --write-budgets, set the exit code.
function finish(args, matrix, log = console.log) {
  let failed = 0;
  const checks = [];
  for (const file of args.check || []) {
    const chk = checkBudgets(file, matrix);
    checks.push(chk);
    failed += chk.failed;
    if (!args.json) printCheck(chk, { all: args.checkAll }, log);
  }
  if (args.writeBudgets) {
    fs.mkdirSync(path.dirname(path.resolve(args.writeBudgets)), { recursive: true });
    fs.writeFileSync(path.resolve(args.writeBudgets), JSON.stringify(regressionBudgets(matrix, args.margin), null, 2) + '\n');
    if (!args.json) log(`\nwrote regression budgets to ${args.writeBudgets}`);
  }
  if (failed) {
    if (!args.json) log(`\nBUDGET CHECK FAILED: ${failed} budget row(s) over the limit`);
    process.exitCode = 1;
  }
  return checks;
}

module.exports = { SCALING, SWEEP_KIND, scalingFrom, printScaling, microFromProbe, printMicro, checkBudgets, printCheck, regressionBudgets, finish, GUARDED };
