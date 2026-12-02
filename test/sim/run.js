#!/usr/bin/env node
'use strict';
// AzNet scenario-driven network simulator - CLI.  See test/sim/README.md.
//
//   node test/sim/run.js --profile quick
//   node test/sim/run.js --scenario single-guild
//   node test/sim/run.js --scenario large-realm --players 100000 --duration 600
//   node test/sim/run.js --scenario large-realm --sweep players=1000,3000,10000,30000
//   node test/sim/run.js --scenario single-guild --calibrate --seeds 3
//   node test/sim/run.js --scenario single-guild --probe
//   node test/sim/run.js --list

const fs = require('node:fs');
const path = require('node:path');
const { loadScenario, listPresets, parseValue, SCENARIO_DIR } = require('./lib/scenario');
const { runSimAsync } = require('./lib/sim');
const report = require('./lib/report');
const { runMany, poolLine } = require('./lib/pool');

const HELP = `AzNet network simulator

Usage: node test/sim/run.js --scenario <preset|file.json> [options]
       node test/sim/run.js --profile quick|standard|full

Scenario
  --scenario <name|file>   preset name (see --list) or path to a scenario JSON
  --players N              population size (adopters + non-adopters)
  --seed S                 RNG seed (same seed => same world and same result)
  --duration T             simulated seconds
  --adoption R             share of players running AzNet (0..1]
  --engine E               lua | abstract | auto (default auto: lua up to luaMaxAdopters)
  --limits P               client rule profile: forever (default) | retail | classic-yell | none
  --runtime R              Lua runtime for the lua engine: wasmoon (default when installed) | fengari
  --workers N              worker threads for the lua engine (default auto: one per luaMinPerWorker
                           clients, up to the cores; the summary is the same for any N)
  --set path=value         override any scenario field, repeatable (e.g. --set guilds.maxSize=200)
  --addon-dir DIR          load the addon .lua sources from another checkout (lua engine)

Output
  --out DIR                write <name>.<engine>.summary.json (summary + time series)
  --trace [FILE]           write a replay trace for tools/viz (default <out>/<name>.<engine>.trace.json + .js)
  --json                   print the summary as JSON instead of the text report
  --quiet                  no progress output

Experiments (run as parallel worker processes)
  --profile NAME           quick (dev loop, < 1 min) | standard (a few minutes) | full (large-scale confidence)
  --sweep path=v1,v2,...   run once per value and tabulate; lo:hi:step also accepted; give twice for a 2-D grid
  --cols a,b,c             table columns (see --list-metrics)
  --calibrate              run lua AND abstract on the same scenario and report the error per metric
  --calibrate-all          re-run the whole standing calibration set and write results + calibration-summary.md
                           (both exit non-zero when a gated metric is out of tolerance: lib/calibration-gate.json)
  --no-gate                with --calibrate / --calibrate-all: report the gate but always exit 0
  --probe                  measure idle traffic and the network-wide cost of single events (post, vote, login, ...);
                           noisy per run, so use --seeds 8 or more; --probe-gap S and --probe-reps N tune it
  --seeds N                with --calibrate / --sweep / --probe: repeat over N seeds (seed, seed+1, ...)
  --fit                    with --calibrate: refit the abstract frame-size model from the Lua run and save it
  --jobs N                 worker processes (default: logical cores - 2, limited by free memory)

Gate (machine-checkable pass/fail, same semantics as test/run-sims.js)
  --check FILE             score a budget file (repeatable or comma-separated), e.g. test/budgets/targets.json;
                           exit code 1 if any budget row FAILs. Per-run budgets apply to every run, micro: budgets
                           to --probe points, scaling: budgets to a 1-D sweep over players or adoption.rate (>= 3 points)
  --check-all              also list the budgets that could not be measured
  --write-budgets FILE     write "no worse than this run" regression budgets (--margin 0.3)

Info
  --list                   list presets
  --list-metrics           list metric names usable in --cols
`;

function parseArgs(argv) {
  const a = { set: {}, sweep: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    switch (k) {
      case '--scenario': case '-s': a.scenario = next(); break;
      case '--players': a.set.players = Number(next()); break;
      case '--seed': a.set.seed = Number(next()); break;
      case '--duration': a.set.duration = Number(next()); break;
      case '--adoption': a.set['adoption.rate'] = Number(next()); break;
      case '--engine': a.set.engine = next(); break;
      case '--limits': a.set['client.limits'] = next(); break;
      case '--runtime': a.set.luaRuntime = next(); break;
      case '--workers': a.set.luaWorkers = Number(next()); break;
      case '--set': { const kv = next(); const p = kv.indexOf('='); a.set[kv.slice(0, p)] = parseValue(kv.slice(p + 1)); break; }
      case '--addon-dir': a.addonDir = next(); break;
      case '--out': a.out = next(); break;
      case '--trace': a.trace = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? next() : true; break;
      case '--json': a.json = true; break;
      case '--quiet': a.quiet = true; break;
      case '--sweep': a.sweep.push(next()); break;
      case '--cols': a.cols = next().split(','); break;
      case '--calibrate': a.calibrate = true; break;
      case '--calibrate-all': a.calibrateAll = true; break;
      case '--no-gate': a.noGate = true; break;
      case '--probe': a.probe = true; break;
      case '--probe-child': a.probeChild = next(); break;
      case '--probe-gap': a.probeGap = Number(next()); break;
      case '--probe-reps': a.probeReps = Number(next()); break;
      case '--profile': a.profile = next(); break;
      case '--fit': a.fit = true; break;
      case '--seeds': a.seeds = Number(next()); break;
      case '--jobs': a.jobs = Number(next()); break;
      case '--check': a.check = (a.check || []).concat(next().split(',')); break;
      case '--check-all': a.checkAll = true; break;
      case '--write-budgets': a.writeBudgets = next(); break;
      case '--margin': a.margin = Number(next()); break;
      case '--list': a.list = true; break;
      case '--list-metrics': a.listMetrics = true; break;
      case '--help': case '-h': a.help = true; break;
      default: throw new Error(`Unknown argument ${k} (try --help)`);
    }
  }
  return a;
}

function sweepValues(spec) {
  const p = spec.indexOf('=');
  if (p < 0) throw new Error('--sweep expects path=v1,v2,... or path=lo:hi:step');
  const key = spec.slice(0, p), rhs = spec.slice(p + 1);
  const alias = { players: 'players', seed: 'seed', duration: 'duration', adoption: 'adoption.rate', limits: 'client.limits' };
  let values;
  if (/^[-\d.e]+:[-\d.e]+:[-\d.e]+$/.test(rhs)) {
    const [lo, hi, step] = rhs.split(':').map(Number);
    values = [];
    for (let v = lo; v <= hi + 1e-9; v += step) values.push(Math.round(v * 1e9) / 1e9);
  } else values = rhs.split(',').map(parseValue);
  return { key: alias[key] || key, values };
}

function writeOutputs(args, res, sc) {
  const base = `${sc.name}.${res.summary.engine}`;
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    fs.writeFileSync(path.join(args.out, base + '.summary.json'), JSON.stringify({ summary: res.summary, series: res.series, scenario: sc }, null, 1));
  }
  if (res.trace) {
    const { writeTrace } = require('./lib/trace');
    const file = typeof args.trace === 'string' ? args.trace : path.join(args.out || '.', base + '.trace.json');
    const written = writeTrace(file, res.trace);
    if (!args.json) console.log(`  Trace      : ${written.join(', ')}`);
  }
}

// Average numeric leaves across seeds.
function avgSummaries(list) {
  const walk = (objs) => {
    const first = objs.find(o => o != null);
    if (typeof first === 'number') return objs.reduce((s, v) => s + (v || 0), 0) / objs.length;
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const out = {};
      for (const k of Object.keys(first)) out[k] = walk(objs.map(o => (o == null ? null : o[k])));
      return out;
    }
    return first;
  };
  return walk(list);
}

// Rough memory & work estimate for admission control and LPT scheduling in the worker pool.
// Lua VMs commit ~4.6 MB each (WASM linear memory + 696 KB post-Slice-5 bundle); pool.js adds per-worker-thread commit.
function memEstimateMB(sc) {
  const adopters = sc.players * sc.adoption.rate;
  const lua = sc.engine === 'lua' || (sc.engine === 'auto' && adopters <= sc.luaMaxAdopters);
  return Math.round(lua ? 250 + adopters * 4.6 : 120 + adopters * 0.06);
}
function taskMeta(sc) {
  const adopters = Math.max(2, Math.min(sc.players, Math.round(sc.players * sc.adoption.rate)));
  const isLua = sc.engine === 'lua' || (sc.engine === 'auto' && adopters <= sc.luaMaxAdopters);
  const estWork = (isLua ? 25 * Math.pow(adopters, 1.5) : adopters) * sc.duration;
  return { isLua, adopters, estWork, memMB: memEstimateMB(sc) };
}

function progress(args) {
  if (args.quiet || args.json) return undefined;
  return (r, done, total) => process.stderr.write(`  [${done}/${total}] ${r.task.label}${r.error ? ' FAILED: ' + r.error : ` (${r.summary.engine}, ${r.summary.wallSec}s)`}\n`);
}

async function runSweep(args) {
  const dims = args.sweep.map(sweepValues);
  if (dims.length > 2) throw new Error('at most two --sweep dimensions');
  const cols = args.cols || report.DEFAULT_SWEEP_COLS;
  const seeds = args.seeds || 1;
  const combos = dims.length === 1 ? dims[0].values.map(v => [v]) : dims[0].values.flatMap(v => dims[1].values.map(u => [v, u]));
  const tasks = [];
  combos.forEach((combo, ci) => {
    const over = {};
    combo.forEach((v, d) => { over[dims[d].key] = v; });
    const base = loadScenario(args.scenario, { ...args.set, ...over });
    for (let k = 0; k < seeds; k++) {
      const sc = { ...base, seed: base.seed + k };
      const meta = taskMeta(sc);
      tasks.push({
        scenario: args.scenario, set: { ...args.set, ...over, seed: sc.seed }, addonDir: args.addonDir, ci,
        label: dims.map((d, i) => `${d.key}=${combo[i]}`).join(' ') + (seeds > 1 ? ` seed=${sc.seed}` : ''),
        ...meta, heapMB: !meta.isLua && meta.memMB > 3500 ? Math.round(meta.memMB * 1.4) : undefined,
      });
    }
  });
  const { results, pool } = await runMany(tasks, { jobs: args.jobs, onDone: progress(args) });
  const failed = results.filter(r => r.error);
  if (failed.length) throw new Error(`${failed.length} sweep run(s) failed: ${failed[0].error}`);
  const rows = [], out = [];
  combos.forEach((combo, ci) => {
    const sums = results.filter(r => r.task.ci === ci).map(r => r.summary);
    const s = sums.length > 1 ? avgSummaries(sums) : sums[0];
    if (sums.length > 1) s.budgets = sums[0].budgets;
    rows.push([...combo, ...cols.map(c => report.metricValue(s, c))]);
    out.push({ params: Object.fromEntries(combo.map((v, d) => [dims[d].key, v])), summary: s });
  });
  const headers = [...dims.map(d => d.key), ...cols];

  // Growth exponents: how per-client load scales with network size (1-D sweeps over size).
  let growth = null;
  if (dims.length === 1 && ['players', 'adoption.rate'].includes(dims[0].key) && combos.length >= 3) {
    const { BUDGETS } = require('./lib/budgets');
    const xs = out.map(o => report.metricValue(o.summary, 'online'));
    growth = ['tx.avg', 'rx.avg', 'txmsg.avg', 'srv.per-adopter', 'msg60.p99', 'wtargets.p99'].map((m) => {
      const e = report.growthExponent(xs, out.map(o => report.metricValue(o.summary, m)));
      return { metric: m, exponent: e == null ? null : Math.round(e * 1000) / 1000, limit: BUDGETS.growthExponent, superlinear: e != null && e > 1, overBudget: e != null && e > BUDGETS.growthExponent };
    });
  }

  const gate = require('./lib/gate');
  const points = out.map(o => ({ label: Object.entries(o.params).map(([k, v]) => `${k}=${v}`).join(' '), summary: o.summary }));
  const kind = dims.length === 1 ? gate.SWEEP_KIND[dims[0].key] : null;
  const { GROWTH_EXPONENT } = require('./lib/budgets');
  const scaling = kind && combos.length >= 3 ? gate.scalingFrom(kind, points, GROWTH_EXPONENT) : [];
  if (args.json) console.log(JSON.stringify({ results: out, growth, scaling, pool }, null, 1));
  else {
    console.log('');
    report.table(headers, rows);
    report.printRoleSweep(points);
    gate.printScaling(scaling);
    console.log('\n  ' + poolLine(pool));
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const name = `${loadScenario(args.scenario, args.set).name}.sweep.${dims.map(d => d.key.replace(/\W+/g, '_')).join('-x-')}`;
    fs.writeFileSync(path.join(args.out, name + '.json'), JSON.stringify({ headers, rows, growth, scaling, pool, results: out }, null, 1));
    fs.writeFileSync(path.join(args.out, name + '.md'), report.markdownTable(headers, rows) + (growth ? '\n\n' + report.markdownTable(['metric', 'growth exponent vs clients online'], growth.map(g => [g.metric, g.exponent])) : '') + '\n');
    if (!args.json) console.log(`  Wrote ${path.join(args.out, name)}.{json,md}`);
  }
  gate.finish(args, { runs: points, scaling, micro: [] });
}

// A profile is a list of tasks (lib/suite.js). A task is one run, unless it carries
//   scaling: 'adoption' | 'mesh'  - it is a point of a sweep group (task.group); the group's growth exponents
//                                   feed scaling: budgets
//   probe: { seeds, horizon }     - it is expanded into a lib/probe.js measurement; feeds micro: budgets
// Everything goes through one worker pool, so the whole profile runs in parallel.
async function runProfile(args) {
  const { PROFILES, COLS } = require('./lib/suite');
  const gate = require('./lib/gate');
  const probeLib = require('./lib/probe');
  const make = PROFILES[args.profile];
  if (!make) throw new Error(`Unknown profile "${args.profile}" (have: ${Object.keys(PROFILES).join(', ')})`);
  const defs = make().map(tk => ({ ...tk, set: { ...tk.set, ...args.set }, addonDir: args.addonDir }));
  const tasks = [], probes = [];
  for (const tk of defs) {
    if (tk.probe) {
      const pi = probes.length;
      probes.push(tk);
      tasks.push(...probeLib.probeTasks(tk.scenario, tk.set, { ...tk.probe, addonDir: args.addonDir, pi, labelPrefix: tk.label + ' ' }));
    } else {
      const meta = taskMeta(loadScenario(tk.scenario, tk.set));
      if (!tk.memMB) tk.memMB = meta.memMB;
      tk.isLua = meta.isLua;
      tk.adopters = meta.adopters;
      tk.estWork = meta.estWork;
      tasks.push(tk);
    }
  }
  const { results: all, pool } = await runMany(tasks, { jobs: args.jobs, onDone: progress(args) });
  const results = all.filter(r => !r.task.probe);
  const micro = probes.map((p, pi) => {
    const rs = all.filter(r => r.task.probe && r.task.pi === pi);
    if (rs.some(r => r.error)) return { label: p.label, error: rs.find(r => r.error).error, events: {} };
    return { label: p.label, events: gate.microFromProbe(probeLib.summarise(rs.map(r => r.summary), (p.probe && p.probe.horizon) || 300)) };
  });
  const { GROWTH_EXPONENT } = require('./lib/budgets');
  const scaling = [];
  for (const g of [...new Set(results.filter(r => r.task.scaling).map(r => r.task.group))]) {
    const pts = results.filter(r => r.task.group === g && r.summary).map(r => ({ label: r.task.label, summary: r.summary }));
    if (pts.length >= 3) scaling.push(...gate.scalingFrom(results.find(r => r.task.group === g).task.scaling, pts, GROWTH_EXPONENT).map(s => ({ ...s, group: g })));
  }
  const cols = args.cols || COLS;
  const rows = results.map(r => [r.task.label, ...(r.error ? cols.map(() => 'FAILED') : cols.map(c => report.metricValue(r.summary, c)))]);
  const runs = results.map(r => ({ label: r.task.label, summary: r.summary }));
  if (args.json) console.log(JSON.stringify({ profile: args.profile, pool, scaling, micro, results: results.map(r => ({ label: r.task.label, error: r.error, summary: r.summary })) }, null, 1));
  else {
    console.log(`\nProfile "${args.profile}"\n`);
    report.table(['run', ...cols], rows);
    report.printRoleSweep(runs.filter(r => r.summary && r.summary.roles && r.summary.roles.groups.bridge));
    gate.printScaling(scaling);
    gate.printMicro(micro.filter(m => !m.error));
    for (const m of micro) if (m.error) console.log(`  probe ${m.label} FAILED: ${m.error}`);
    const over = new Map();
    for (const r of results) if (r.summary) for (const b of r.summary.budgets) if (b.pass === false) over.set(b.name, (over.get(b.name) || 0) + 1);
    if (over.size) { console.log('\nBudgets exceeded (number of runs):'); for (const [k, v] of over) console.log(`  ${String(v).padStart(3)}  ${k}`); }
    console.log('\n  ' + poolLine(pool));
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const f = path.join(args.out, `profile-${args.profile}`);
    fs.writeFileSync(f + '.json', JSON.stringify({ profile: args.profile, pool, headers: ['run', ...cols], rows, scaling, micro, results: results.map(r => ({ label: r.task.label, error: r.error, summary: r.summary })) }, null, 1));
    fs.writeFileSync(f + '.md', report.markdownTable(['run', ...cols], rows) + `\n\n${poolLine(pool)}\n`);
    if (!args.json) console.log(`  Wrote ${f}.{json,md}`);
  }
  gate.finish(args, { runs: runs.filter(r => r.summary), scaling, micro: micro.filter(m => !m.error) });
  if (all.some(r => r.error)) process.exitCode = 1;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || process.argv.length <= 2) { console.log(HELP); return; }
  if (args.list) {
    for (const name of listPresets()) {
      const raw = JSON.parse(fs.readFileSync(path.join(SCENARIO_DIR, name + '.json'), 'utf8'));
      console.log(`${name.padEnd(24)} ${raw.description || ''}`);
    }
    return;
  }
  if (args.listMetrics) { for (const [k, v] of Object.entries(report.KEY_METRICS)) console.log(`${k.padEnd(18)} ${v}`); return; }
  if (args.profile) return runProfile(args);
  if (args.calibrateAll) return require('./lib/calibrate').calibrateAll(args);
  if (args.calibrate) return require('./lib/calibrate').calibrate(args);
  if (args.probe) return require('./lib/probe').probe(args);
  if (args.sweep.length) return runSweep(args);

  const sc = loadScenario(args.scenario, args.set);
  const res = await runSimAsync(sc, { addonDir: args.addonDir, trace: !!args.trace, progress: !args.quiet && !args.json });
  if (args.json) console.log(JSON.stringify(res.summary, null, 1));
  else report.printSummary(res.summary);
  writeOutputs(args, res, sc);
  require('./lib/gate').finish(args, { runs: [{ label: `${sc.name} [${res.summary.engine}]`, summary: res.summary }], scaling: [], micro: [] });
}

module.exports = { parseArgs, sweepValues, avgSummaries, memEstimateMB };

if (require.main === module) {
  main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}
