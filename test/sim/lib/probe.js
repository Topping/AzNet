'use strict';
// --probe: what does ONE event cost the whole network, and what does an idle network cost?
//
// Counterfactual measurement. For each seed the same world is simulated several times:
//   base     a short burst of activity, then silence (a converged, inactive mesh)
//   variant  identical, plus exactly one event at time T
// Cost of the event = (frames, bytes, server deliveries sent in [T, T + horizon]) in the variant
// minus the same quantity in the base run. Every client has its own random stream in both
// engines, so clients the event never reaches behave identically in both runs and cancel out.
// What is left is still bursty, so costs are averaged over seeds and reported with a standard
// error. Idle traffic is read from the base run. With --sweep players=a,b,c it also fits how each
// cost grows with network size. All runs go through the worker pool.

const fs = require('node:fs');
const path = require('node:path');
const { loadScenario } = require('./scenario');
const { runSimAsync } = require('./sim');
const report = require('./report');
const { runMany, poolLine } = require('./pool');
const { BUDGETS } = require('./budgets');

const EVENTS = [
  ['P', 'one post'], ['R', 'one reply'], ['V', 'one vote'], ['VC', 'one vote change'],
  ['cold-login', 'one cold login (empty store)'], ['logout', 'one logout'], ['login', 'one synced login (client returns)'],
  ['party', 'one 5-player party formed'],
];
const WARM = 420, IDLE = 240, T_EVENT = WARM + IDLE;

function probeScenario(name, set, variant, horizon) {
  const duration = T_EVENT + horizon;
  // Someone always leaves during warm-up so that the "synced login" variant has a client to bring back.
  const script = [{ t: WARM - 120, kind: 'logout' }];
  script.push(variant === 'cold-login' ? { t: T_EVENT, kind: 'cold-login' } : { t: 0, kind: 'cold-reserve' });
  if (variant !== 'base' && variant !== 'cold-login') script.push({ t: T_EVENT, kind: variant });
  return loadScenario(name, {
    ...set, duration,
    'sessions.meanSessionMin': 0, 'sessions.coldJoin.share': 0, 'sessions.afkShare': 0,
    'groups.partyRatePerPlayerHour': 0, 'groups.raidRatePerPlayerHour': 0, 'groups.scheduled': [], 'groups.inInstanceShare': 0,
    'behaviour.combat.soloDuty': 0, 'behaviour.combat.groupDuty': 0,
    'activity.posts': 5, 'activity.repliesPerPost': 1, 'activity.votesPerPost': 3, 'activity.replyTauSec': 30, 'activity.voteTauSec': 30,
    'activity.activeWindow': [0.005, 120 / duration], 'activity.preseed': { posts: 0, votesPerPost: 0 }, 'activity.script': script,
    'metrics.sampleSec': 5,
  });
}

function windowSum(series, values, from, to) {
  let s = 0;
  for (let k = 0; k < series.t.length; k++) { const tt = series.t[k]; if (tt > from && tt <= to) s += values[k]; }
  return s;
}

// One simulation of one variant; prints / returns the totals the parent needs.
async function runVariant(args) {
  const horizon = args.probeGap || 300;
  const variant = args.probeChild;
  const sc = probeScenario(args.scenario, args.set, variant, horizon);
  const res = await runSimAsync(sc, { addonDir: args.addonDir });
  const S = res.series, dt = sc.metrics.sampleSec;
  const deliv = S.t.map((_, k) => S.deliv.reduce((a, row) => a + row[k], 0) * dt);
  const tot = (v, a, b) => windowSum(S, v, a, b);
  const clients = res.summary.population.avgAdoptersOnline;
  let k = 0; while (k < S.t.length - 1 && S.t[k] < WARM) k++;
  const it = res.summary.items, half = T_EVENT + horizon / 2;
  return {
    variant, seed: sc.seed, engine: res.summary.engine, players: sc.players, clients, wallSec: res.summary.wallSec, timing: res.summary.timing,
    items: it.posts + it.replies + it.votes,
    afterHalves: { head: tot(S.frames, T_EVENT, half), tail: tot(S.frames, half, T_EVENT + horizon) },
    happened: variant === 'base' || res.world.scriptLog.some(e => e.kind === variant && e.t >= T_EVENT - 1),
    after: { frames: tot(S.frames, T_EVENT, T_EVENT + horizon), bytes: tot(S.bytes, T_EVENT, T_EVENT + horizon), deliveries: tot(deliv, T_EVENT, T_EVENT + horizon) },
    idle: { framesPerSec: tot(S.frames, WARM, T_EVENT + horizon) / (IDLE + horizon), bytesPerSec: tot(S.bytes, WARM, T_EVENT + horizon) / (IDLE + horizon), deliveriesPerSec: tot(deliv, WARM, T_EVENT + horizon) / (IDLE + horizon) },
    settled: { posts: S.covP[k], votes: S.covV[k], certs: S.covK[k], digestAgreement: S.digest[k] },
  };
}

function stats(v) {
  const n = v.length;
  if (!n) return { mean: null, se: null, n: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)) : 0;
  return { mean, se: n > 1 ? sd / Math.sqrt(n) : null, n };
}

function summarise(runs, horizon) {
  const bySeed = new Map();
  for (const r of runs) { if (!bySeed.has(r.seed)) bySeed.set(r.seed, {}); bySeed.get(r.seed)[r.variant] = r; }
  const bases = [...bySeed.values()].map(v => v.base).filter(Boolean);
  const m = (f) => stats(bases.map(f)).mean;
  const clients = m(r => r.clients);
  const out = {
    scenario: runs[0] && loadName(runs[0]), engine: bases[0].engine, players: bases[0].players, clients: Math.round(clients), seeds: bases.length, horizonSec: horizon,
    idle: {
      framesPerSec: m(r => r.idle.framesPerSec), bytesPerSec: m(r => r.idle.bytesPerSec), deliveriesPerSec: m(r => r.idle.deliveriesPerSec),
      bytesPerClientPerSec: m(r => r.idle.bytesPerSec) / Math.max(1, clients), framesPerClientPerMin: 60 * m(r => r.idle.framesPerSec) / Math.max(1, clients),
      deliveriesPerClientPerSec: m(r => r.idle.deliveriesPerSec) / Math.max(1, clients),
    },
    settledBeforeIdle: { posts: m(r => r.settled.posts), votes: m(r => r.settled.votes), certs: m(r => r.settled.certs), digestAgreement: m(r => r.settled.digestAgreement) },
    // Items a cold joiner is missing (everything published before the event) and the idle network
    // from T_EVENT (11 min) on, under load-sim's micro names (lib/gate.js microFromProbe).
    itemsBeforeEvent: m(r => r.items),
    idleAfter10Min: (() => {
      const mHead = m(r => r.afterHalves.head), mTail = m(r => r.afterHalves.tail);
      const noiseFloor = Math.max(1, clients * 0.05 * (horizon / 300));
      return {
        after10MinFramesPerClientPer5Min: m(r => r.after.frames) / Math.max(1, clients) * (300 / horizon),
        after10MinTrend: (mHead == null || mTail == null) ? null : (mHead <= noiseFloor && mTail <= noiseFloor ? (mTail <= mHead ? 0 : round4(Math.max(mTail, noiseFloor) / Math.max(mHead, noiseFloor))) : round4(mTail / Math.max(1e-9, mHead))),
      };
    })(),
    events: {},
  };
  for (const [kind, label] of EVENTS) {
    const diffs = { frames: [], bytes: [], deliveries: [] };
    for (const v of bySeed.values()) {
      if (!v.base || !v[kind] || !v[kind].happened) continue;
      for (const k of Object.keys(diffs)) diffs[k].push(v[kind].after[k] - v.base.after[k]);
    }
    out.events[kind] = { label, frames: stats(diffs.frames), bytes: stats(diffs.bytes), deliveries: stats(diffs.deliveries) };
  }
  return out;
}
function round4(x) { return Math.round(x * 10000) / 10000; }
function loadName(r) { return r.scenarioName; }

function printPoint(r) {
  const f = (v, d = 0) => (v == null ? 'n/a' : v.toFixed(d));
  console.log(`\nProbe: ${r.scenario}, ${r.players} players, ${r.clients} AzNet clients online, engine ${r.engine}, ${r.seeds} seed(s)`);
  console.log(`  Idle network (converged to posts ${f(100 * r.settledBeforeIdle.posts, 1)}% / votes ${f(100 * r.settledBeforeIdle.votes, 1)}%, digest agreement ${f(100 * r.settledBeforeIdle.digestAgreement, 1)}%, nobody posting):`);
  console.log(`    ${f(r.idle.framesPerSec, 2)} frames/s, ${f(r.idle.bytesPerSec, 0)} B/s, ${f(r.idle.deliveriesPerSec, 1)} server deliveries/s network-wide`);
  console.log(`    per client: ${f(r.idle.bytesPerClientPerSec, 1)} B/s sent, ${f(r.idle.framesPerClientPerMin, 2)} frames/min, ${f(r.idle.deliveriesPerClientPerSec, 3)} server deliveries/s`);
  console.log(`  Extra network-wide traffic caused by one event, over the next ${r.horizonSec} s (mean ± standard error across seeds):\n`);
  const pm = (s, d = 0) => (s.mean == null ? 'n/a' : `${s.mean.toFixed(d)} ± ${s.se == null ? '?' : s.se.toFixed(d)}`);
  report.table(['event', 'frames', 'bytes', 'server deliveries', 'bytes per client', 'seeds'],
    EVENTS.map(([kind, label]) => { const e = r.events[kind]; return [label, pm(e.frames), pm(e.bytes), pm(e.deliveries), e.bytes.mean == null ? 'n/a' : (e.bytes.mean / Math.max(1, r.clients)).toFixed(1), e.bytes.n]; }));
}

// Worker-pool tasks for one probe point (every variant x every seed). Shared with --profile.
function probeTasks(scenario, set, { seeds = 8, horizon = 300, addonDir, pi = 0, labelPrefix = 'probe ' } = {}) {
  const base = loadScenario(scenario, set);
  const tasks = [];
  for (let k = 0; k < seeds; k++) {
    const s = { ...set, seed: base.seed + k };
    const sc = loadScenario(scenario, s);
    const adopters = Math.max(2, Math.min(sc.players, Math.round(sc.players * sc.adoption.rate)));
    const lua = sc.engine === 'lua' || (sc.engine === 'auto' && adopters <= sc.luaMaxAdopters);
    const estWork = (lua ? 25 : 1) * adopters * sc.duration;
    for (const variant of ['base', ...EVENTS.map(e => e[0])]) {
      tasks.push({
        scenario, set: s, addonDir, pi, probe: true,
        isLua: lua, adopters, estWork,
        extraArgs: ['--probe', '--probe-child', variant, '--probe-gap', String(horizon)],
        label: `${labelPrefix}seed=${s.seed} ${variant}`,
        memMB: Math.round(lua ? 250 + adopters * 1.0 : 120 + adopters * 0.06),
      });
    }
  }
  return tasks;
}

async function probe(args) {
  if (args.probeChild) { const r = await runVariant(args); r.scenarioName = loadScenario(args.scenario, args.set).name; console.log(JSON.stringify(r)); return; }
  const horizon = args.probeGap || 300;
  const { sweepValues } = require('../run');
  const dim = args.sweep.length ? sweepValues(args.sweep[0]) : null;
  const points = dim ? dim.values : [null];
  const base = loadScenario(args.scenario, args.set);
  const seeds = args.seeds || 8;
  const tasks = [];
  points.forEach((v, pi) => {
    const set = { ...args.set };
    if (dim) set[dim.key] = v;
    tasks.push(...probeTasks(args.scenario, set, { seeds, horizon, addonDir: args.addonDir, pi, labelPrefix: `probe ${dim ? dim.key + '=' + v + ' ' : ''}` }));
  });
  let lastPct = -1;
  const onDone = args.quiet || args.json ? undefined : (r, d, n) => {
    if (r.error) process.stderr.write(`  FAILED ${r.task.label}: ${r.error}\n`);
    const pct = Math.floor(10 * d / n);
    if (pct !== lastPct) { lastPct = pct; process.stderr.write(`  ${d}/${n} probe runs done\n`); }
  };
  const { results, pool } = await runMany(tasks, { jobs: args.jobs, onDone });
  const bad = results.find(r => r.error);
  if (bad) throw new Error(`probe run failed (${bad.task.label}): ${bad.error}`);
  const perPoint = points.map((_, pi) => summarise(results.filter(r => r.task.pi === pi).map(r => r.summary), horizon));
  let growth = null;
  if (perPoint.length >= 3) {
    const xs = perPoint.map(r => r.clients);
    growth = [['idle: bytes sent per client per second', perPoint.map(r => r.idle.bytesPerClientPerSec), BUDGETS.growthExponent],
      ['idle: server deliveries per client per second', perPoint.map(r => r.idle.deliveriesPerClientPerSec), BUDGETS.growthExponent]]
      .concat(EVENTS.map(([kind, label]) => [`${label}: network-wide bytes`, perPoint.map(r => r.events[kind].bytes.mean), 1]))
      .map(([name, ys, limit]) => {
        const e = report.growthExponent(xs, ys);
        return { name, exponent: e == null ? null : Math.round(e * 100) / 100, flag: e == null ? 'n/a (non-positive or missing values)' : e > 1.05 ? 'SUPERLINEAR' : (limit < 1 && e > limit ? 'over budget' : 'ok') };
      });
  }
  const gate = require('./gate');
  const micro = perPoint.map((r, pi) => ({ label: `${base.name}${dim ? ' ' + dim.key + '=' + points[pi] : ''} [${r.engine}]`, events: gate.microFromProbe(r) }));
  const out = { points: perPoint, growth, micro, pool };
  if (args.json) console.log(JSON.stringify(out, null, 1));
  else {
    for (const r of perPoint) printPoint(r);
    gate.printMicro(micro);
    if (growth) {
      console.log(`\nGrowth with network size (exponent b in quantity ~ clients^b). Per-client idle load should stay flat (budget b <= ${BUDGETS.growthExponent});`);
      console.log('a network-wide per-event cost with b > 1 means every client pays more per event as the network grows.\n');
      report.table(['quantity', 'exponent', ''], growth.map(g => [g.name, g.exponent, g.flag]));
    }
    console.log('\n  ' + poolLine(pool));
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const f = path.join(args.out, `${base.name}.probe${dim ? '.' + dim.key.replace(/\W+/g, '_') : ''}.${perPoint[0].engine}.json`);
    fs.writeFileSync(f, JSON.stringify(out, null, 1));
    if (!args.json) console.log(`  Wrote ${f}`);
  }
  gate.finish(args, { runs: [], scaling: [], micro });
}

module.exports = { probe, probeScenario, probeTasks, summarise, EVENTS };
