#!/usr/bin/env node
'use strict';
// AzNet scenario-driven network simulator - CLI.  See test/sim/README.md.
//
//   node test/sim/run.js --scenario single-guild
//   node test/sim/run.js --scenario large-realm --players 100000 --engine abstract --duration 600
//   node test/sim/run.js --scenario low-adoption --sweep adoption.rate=0.02,0.05,0.1,0.2,0.5
//   node test/sim/run.js --scenario single-guild --calibrate --seeds 3
//   node test/sim/run.js --list

const fs = require('node:fs');
const path = require('node:path');
const { loadScenario, listPresets, parseValue, SCENARIO_DIR } = require('./lib/scenario');
const { runSim } = require('./lib/sim');
const report = require('./lib/report');

const HELP = `AzNet network simulator

Usage: node test/sim/run.js --scenario <preset|file.json> [options]

Scenario
  --scenario <name|file>   preset name (see --list) or path to a scenario JSON
  --players N              population size (adopters + non-adopters)
  --seed S                 RNG seed (same seed => same world and same result)
  --duration T             simulated seconds
  --adoption R             share of players running AzNet (0..1]
  --engine E               lua | abstract | auto (default auto: lua up to luaMaxAdopters)
  --set path=value         override any scenario field, repeatable (e.g. --set guilds.maxSize=200)
  --addon-dir DIR          load the addon .lua sources from another checkout (lua engine)

Output
  --out DIR                write <name>.<engine>.summary.json (summary + time series)
  --trace [FILE]           write a replay trace for tools/viz (default <out>/<name>.<engine>.trace.json + .js)
  --json                   print the summary as JSON instead of the text report
  --quiet                  no progress output

Experiments
  --sweep path=v1,v2,...   run once per value and tabulate; lo:hi:step also accepted; give twice for a 2-D grid
  --cols a,b,c             sweep table columns (see --list-metrics)
  --calibrate              run lua AND abstract on the same scenario and report the error per metric
  --seeds N                with --calibrate / --sweep: average over N seeds (seed, seed+1, ...)
  --fit                    with --calibrate: refit the abstract frame-size model from the Lua run and save it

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
      case '--set': { const kv = next(); const p = kv.indexOf('='); a.set[kv.slice(0, p)] = parseValue(kv.slice(p + 1)); break; }
      case '--addon-dir': a.addonDir = next(); break;
      case '--out': a.out = next(); break;
      case '--trace': a.trace = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? next() : true; break;
      case '--json': a.json = true; break;
      case '--quiet': a.quiet = true; break;
      case '--sweep': a.sweep.push(next()); break;
      case '--cols': a.cols = next().split(','); break;
      case '--calibrate': a.calibrate = true; break;
      case '--fit': a.fit = true; break;
      case '--seeds': a.seeds = Number(next()); break;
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
  const alias = { players: 'players', seed: 'seed', duration: 'duration', adoption: 'adoption.rate' };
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

function runOne(args, overrides) {
  const sc = loadScenario(args.scenario, { ...args.set, ...overrides });
  const res = runSim(sc, { addonDir: args.addonDir, trace: !!args.trace, progress: !args.quiet && !args.json });
  return { sc, res };
}

function avgSummaries(list) {
  // Average numeric leaves across seeds.
  const walk = (objs) => {
    const first = objs[0];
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

function main() {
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

  if (args.calibrate) {
    const { calibrate } = require('./lib/calibrate');
    calibrate(args);
    return;
  }

  if (args.sweep.length) {
    const dims = args.sweep.map(sweepValues);
    if (dims.length > 2) throw new Error('at most two --sweep dimensions');
    const cols = args.cols || report.DEFAULT_SWEEP_COLS;
    const seeds = args.seeds || 1;
    const rows = [], results = [];
    const combos = dims.length === 1 ? dims[0].values.map(v => [v]) : dims[0].values.flatMap(v => dims[1].values.map(u => [v, u]));
    for (const combo of combos) {
      const over = {};
      combo.forEach((v, d) => { over[dims[d].key] = v; });
      const sums = [];
      for (let k = 0; k < seeds; k++) {
        const base = loadScenario(args.scenario, { ...args.set, ...over });
        const { res } = runOne(args, { ...over, seed: base.seed + k });
        sums.push(res.summary);
      }
      const s = seeds > 1 ? avgSummaries(sums) : sums[0];
      if (!args.quiet) process.stderr.write(`  ${dims.map((d, i) => `${d.key}=${combo[i]}`).join(' ')} done (${sums[0].engine}, ${sums.map(x => x.wallSec).join('+')}s)\n`);
      rows.push([...combo, ...cols.map(c => report.metricValue(s, c))]);
      results.push({ params: over, summary: s });
    }
    const headers = [...dims.map(d => d.key), ...cols];
    if (args.json) console.log(JSON.stringify(results, null, 1));
    else { console.log(''); report.table(headers, rows); }
    if (args.out) {
      fs.mkdirSync(args.out, { recursive: true });
      const name = `${loadScenario(args.scenario, args.set).name}.sweep.${dims.map(d => d.key.replace(/\W+/g, '_')).join('-x-')}`;
      fs.writeFileSync(path.join(args.out, name + '.json'), JSON.stringify({ headers, rows, results }, null, 1));
      fs.writeFileSync(path.join(args.out, name + '.md'), report.markdownTable(headers, rows) + '\n');
      if (!args.json) console.log(`\n  Wrote ${path.join(args.out, name)}.{json,md}`);
    }
    return;
  }

  const { sc, res } = runOne(args, {});
  if (args.json) console.log(JSON.stringify(res.summary, null, 1));
  else report.printSummary(res.summary);
  writeOutputs(args, res, sc);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(e.stack || String(e)); process.exit(1); }
}

module.exports = { parseArgs, sweepValues, avgSummaries };
