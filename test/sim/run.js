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
  --probe                  measure idle traffic and the network-wide cost of single events (post, vote, login, ...);
                           noisy per run, so use --seeds 8 or more; --probe-gap S and --probe-reps N tune it
  --seeds N                with --calibrate / --sweep / --probe: repeat over N seeds (seed, seed+1, ...)
  --fit                    with --calibrate: refit the abstract frame-size model from the Lua run and save it
  --jobs N                 worker processes (default: logical cores - 2, limited by free memory)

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
      case '--probe': a.probe = true; break;
      case '--probe-child': a.probeChild = next(); break;
      case '--probe-gap': a.probeGap = Number(next()); break;
      case '--probe-reps': a.probeReps = Number(next()); break;
      case '--profile': a.profile = next(); break;
      case '--fit': a.fit = true; break;
      case '--seeds': a.seeds = Number(next()); break;
      case '--jobs': a.jobs = Number(next()); break;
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

// Rough memory estimate for admission control in the worker pool.
function memEstimateMB(sc) {
  const adopters = sc.players * sc.adoption.rate;
  const lua = sc.engine === 'lua' || (sc.engine === 'auto' && adopters <= sc.luaMaxAdopters);
  // Lua: measured 0.5 GB at 400 clients, 2.3 GB at 2,000 and 2.8 GB at 3,000 (wasm heaps, threaded engine).
  return Math.round(lua ? 400 + adopters * 1.2 : 100 + adopters * 0.17);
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
      tasks.push({
        scenario: args.scenario, set: { ...args.set, ...over, seed: sc.seed }, addonDir: args.addonDir, ci,
        label: dims.map((d, i) => `${d.key}=${combo[i]}`).join(' ') + (seeds > 1 ? ` seed=${sc.seed}` : ''),
        memMB: memEstimateMB(sc), heapMB: memEstimateMB(sc) > 3500 ? Math.round(memEstimateMB(sc) * 1.4) : undefined,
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

  if (args.json) console.log(JSON.stringify({ results: out, growth, pool }, null, 1));
  else {
    console.log('');
    report.table(headers, rows);
    if (growth) {
      console.log('\nGrowth of per-client load with AzNet clients online (exponent b in load ~ N^b; budget <= ' + growth[0].limit + '):');
      for (const g of growth) console.log(`  ${g.metric.padEnd(16)} ${g.exponent == null ? 'n/a' : g.exponent.toFixed(3).padStart(7)}  ${g.exponent == null ? '' : g.superlinear ? 'SUPERLINEAR' : g.overBudget ? 'over budget' : 'ok'}`);
    }
    console.log('\n  ' + poolLine(pool));
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const name = `${loadScenario(args.scenario, args.set).name}.sweep.${dims.map(d => d.key.replace(/\W+/g, '_')).join('-x-')}`;
    fs.writeFileSync(path.join(args.out, name + '.json'), JSON.stringify({ headers, rows, growth, pool, results: out }, null, 1));
    fs.writeFileSync(path.join(args.out, name + '.md'), report.markdownTable(headers, rows) + (growth ? '\n\n' + report.markdownTable(['metric', 'growth exponent vs clients online'], growth.map(g => [g.metric, g.exponent])) : '') + '\n');
    if (!args.json) console.log(`  Wrote ${path.join(args.out, name)}.{json,md}`);
  }
}

async function runProfile(args) {
  const { PROFILES, COLS } = require('./lib/suite');
  const make = PROFILES[args.profile];
  if (!make) throw new Error(`Unknown profile "${args.profile}" (have: ${Object.keys(PROFILES).join(', ')})`);
  const tasks = make().map(tk => ({ ...tk, set: { ...tk.set, ...args.set }, addonDir: args.addonDir }));
  for (const tk of tasks) if (!tk.memMB) tk.memMB = memEstimateMB(loadScenario(tk.scenario, tk.set));
  const { results, pool } = await runMany(tasks, { jobs: args.jobs, onDone: progress(args) });
  const cols = args.cols || COLS;
  const rows = results.map(r => [r.task.label, ...(r.error ? cols.map(() => 'FAILED') : cols.map(c => report.metricValue(r.summary, c)))]);
  if (args.json) console.log(JSON.stringify({ profile: args.profile, pool, results: results.map(r => ({ label: r.task.label, error: r.error, summary: r.summary })) }, null, 1));
  else {
    console.log(`\nProfile "${args.profile}"\n`);
    report.table(['run', ...cols], rows);
    const over = new Map();
    for (const r of results) if (r.summary) for (const b of r.summary.budgets) if (b.pass === false) over.set(b.name, (over.get(b.name) || 0) + 1);
    if (over.size) { console.log('\nBudgets exceeded (number of runs):'); for (const [k, v] of over) console.log(`  ${String(v).padStart(3)}  ${k}`); }
    console.log('\n  ' + poolLine(pool));
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const f = path.join(args.out, `profile-${args.profile}`);
    fs.writeFileSync(f + '.json', JSON.stringify({ profile: args.profile, pool, headers: ['run', ...cols], rows, results: results.map(r => ({ label: r.task.label, error: r.error, summary: r.summary })) }, null, 1));
    fs.writeFileSync(f + '.md', report.markdownTable(['run', ...cols], rows) + `\n\n${poolLine(pool)}\n`);
    if (!args.json) console.log(`  Wrote ${f}.{json,md}`);
  }
  if (results.some(r => r.error)) process.exitCode = 1;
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
}

module.exports = { parseArgs, sweepValues, avgSummaries, memEstimateMB };

if (require.main === module) {
  main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}
