'use strict';
// Calibration: run the full-fidelity Lua engine and the abstract model on the
// same scenario and seeds (as parallel worker processes), and report the
// abstract model's error per metric. With --fit, the abstract frame-size model
// is first refitted from one in-process Lua run.
//
// Gate: metrics listed in calibration-gate.json must agree within
// max(rel * |lua|, k * lua-sd-across-seeds, abs); any miss sets a non-zero
// exit code (run.js --no-gate reports without failing).

const fs = require('node:fs');
const path = require('node:path');
const { loadScenario } = require('./scenario');
const { runSimAsync } = require('./sim');
const report = require('./report');
const { runMany, poolLine } = require('./pool');
const { DEFAULT_CAL } = require('./engine-abstract');

const CAL_FILE = path.join(__dirname, 'calibration.json');
const GATE_FILE = path.join(__dirname, 'calibration-gate.json');

const COMPARE = [
  'conv.posts', 'conv.replies', 'conv.votes', 'conv.certs', 'digest.agree',
  'post.t90.p50', 'vote.t90.p50', 'cold.p50', 'guild.hop.p50',
  'tx.avg', 'tx.p95', 'tx.p99', 'tx.max', 'rx.avg', 'rx.p99', 'txmsg.avg', 'rxmsg.avg',
  'peak.tx1s.max', 'peak.rx1s.p99',
  'srv.deliv/s', 'srv.peak/s', 'srv.frames/s',
  'GUILD/s', 'YELL/s', 'PARTY/s', 'RAID/s', 'WHISPER/s', 'BNET/s',
  'B/s', 'S/s', 'W/s', 'K/s', 'E/s', 'P/s', 'R/s', 'V/s',
  'whisper.offline', 'whisper.nonAzNet',
  'amp.deliv/needed', 'amp.dup', 'amp.wasted', 'amp.P', 'amp.V', 'amp.K', 'bytes/content',
  'msg60.p99', 'bytes60.p99', 'wtargets.p99', 'throttled',
  'size.B', 'size.S', 'size.K', 'size.V', 'size.P', 'size.R',
];

// Metrics the report has no short key for: W and R frame rates, and E = every envelope frame (P + R + V + D).
const EXTRA = {
  'W/s': (s) => frameRate(s, ['W']),
  'R/s': (s) => frameRate(s, ['R']),
  'E/s': (s) => frameRate(s, ['P', 'R', 'V', 'D']),
  // Mean bytes per frame of one type: what the abstract frame-size model (calibration.json) has to reproduce. Nearly
  // seed-independent, so a wrong size model shows here even where the traffic rates are too noisy to tell.
  'size.B': (s) => frameSize(s, 'B'), 'size.S': (s) => frameSize(s, 'S'), 'size.K': (s) => frameSize(s, 'K'),
  'size.V': (s) => frameSize(s, 'V'), 'size.P': (s) => frameSize(s, 'P'), 'size.R': (s) => frameSize(s, 'R'),
};
function frameSize(s, tag) {
  const ft = s.server && s.server.byFrameType;
  const f = ft && ft[tag];
  return f && f.frames ? f.avgBytes : null;
}
function frameRate(s, tags) {
  const ft = s.server && s.server.byFrameType;
  if (!ft) return null;
  let v = 0;
  for (const t of tags) if (ft[t]) v += ft[t].deliveriesPerSec || 0;
  return v;
}
function metricOf(summary, key) { return EXTRA[key] ? EXTRA[key](summary) : report.metricValue(summary, key); }

function loadGate() { return JSON.parse(fs.readFileSync(GATE_FILE, 'utf8')); }

// Tolerance of one gated metric in one scenario, or null if the metric is not gated.
function toleranceFor(gate, scenario, key) {
  const m = gate.metrics[key];
  if (!m) return null;
  const sc = (gate.scenarios && gate.scenarios[scenario] && gate.scenarios[scenario][key]) || {};
  return { ...gate.defaults, ...m, ...sc };
}

// Returns { tol, by, pass } for |a - l| against max(rel * |l|, k * se, abs). a and l are means over n seeds, so the
// noise term is the standard error of their difference, se = sqrt((sdLua^2 + sdAbstract^2) / n): both engines are
// stochastic, and the abstract engine's seed noise counts as much as the addon's. (It used to be k * sdLua, the
// per-run spread of one engine; a 20% frame-size error then passed on almost every metric.)
function gateCheck(t, l, a, sdL, sdA = 0, n = 1) {
  const se = Math.sqrt(((sdL || 0) * (sdL || 0) + (sdA || 0) * (sdA || 0)) / Math.max(1, n));
  const parts = [['rel', t.rel * Math.abs(l)], ['sd', t.k * se], ['abs', t.abs || 0]];
  let tol = 0, by = 'rel';
  for (const [name, v] of parts) if (v > tol) { tol = v; by = name; }
  return { tol, by, pass: Math.abs(a - l) <= tol + 1e-12 };
}

function linfit(pairs) {
  const n = pairs.length;
  if (n < 2) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of pairs) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
  const den = n * sxx - sx * sx;
  if (Math.abs(den) < 1e-9) return null;
  const b = (n * sxy - sx * sy) / den;
  return { a: (sy - b * sx) / n, b };
}

function fitSizes(luaRes) {
  const s = luaRes.summary, w = luaRes.world, eng = luaRes.engine;
  let nl = 0;
  for (let k = 0; k < w.nAdopters; k++) {
    const p = w.adPlayer[k];
    nl += (typeof eng.fullName === 'function' ? eng.fullName(p) : `P${p} Realm${w.realm[p]}`).length;
  }
  nl /= w.nAdopters;
  const ft = s.server.byFrameType;
  const sizes = { ...DEFAULT_CAL };
  if (ft.B.frames) sizes.B = Math.round(ft.B.avgBytes - 0.5);
  if (ft.S.frames) sizes.S = Math.round(ft.S.avgBytes);
  if (ft.W.frames) sizes.W = Math.round(ft.W.avgBytes);
  if (ft.K.frames) sizes.K_base = Math.round(ft.K.avgBytes - nl);
  if (ft.V.frames) sizes.V_base = Math.round(ft.V.avgBytes - nl - 0.15);
  const fp = linfit(eng.sizeSamples.P), fr = linfit(eng.sizeSamples.R);
  if (fp) { sizes.P_base = Math.round(fp.a - nl); sizes.P_ratio = Math.round(fp.b * 1000) / 1000; }
  if (fr) { sizes.R_base = Math.round(fr.a - nl); sizes.R_ratio = Math.round(fr.b * 1000) / 1000; }
  return { sizes, samples: { P: eng.sizeSamples.P.length, R: eng.sizeSamples.R.length, meanNameLen: Math.round(nl * 10) / 10 } };
}

function buildCalibrateTasks(scenario, set, seeds, addonDir, si = 0) {
  const base = loadScenario(scenario, set);
  const adopters = Math.max(2, Math.min(base.players, Math.round(base.players * base.adoption.rate)));
  const tasks = [];
  for (let k = 0; k < seeds; k++) {
    for (const engine of ['lua', 'abstract']) {
      const isLua = engine === 'lua';
      tasks.push({
        scenario, set: { ...set, seed: base.seed + k, engine }, addonDir, engine, si,
        isLua, adopters, estWork: (isLua ? 25 : 1) * adopters * base.duration,
        label: `${base.name} seed=${base.seed + k} ${engine}`,
        memMB: isLua ? Math.round(250 + adopters * 4.6) : Math.round(120 + adopters * 0.06),
      });
    }
  }
  return { base, tasks };
}

function summarizeCalibrate(base, seeds, results, pool, args) {
  const bad = results.find(r => r.error);
  if (bad) throw new Error(`calibration run failed (${bad.task.label}): ${bad.error}`);
  const lua = results.filter(r => r.task.engine === 'lua').map(r => r.summary);
  const abs = results.filter(r => r.task.engine === 'abstract').map(r => r.summary);

  const vals = (list, key) => list.map(s => metricOf(s, key)).filter(x => typeof x === 'number');
  const mean = (v) => (v.length ? v.reduce((p, c) => p + c, 0) / v.length : null);
  const sd = (v) => { if (v.length < 2) return null; const m = mean(v); return Math.sqrt(v.reduce((p, c) => p + (c - m) * (c - m), 0) / (v.length - 1)); };
  const gate = loadGate();
  const rows = [], gated = [];
  for (const key of COMPARE) {
    const l = mean(vals(lua, key)), a = mean(vals(abs, key));
    const t = toleranceFor(gate, base.name, key);
    if ((l == null || l === 0) && (a == null || a === 0)) continue;     // absent in both engines: nothing to compare
    const err = l ? (100 * (a - l) / l) : null;
    const s = seeds > 1 ? sd(vals(lua, key)) : null;
    const sA = seeds > 1 ? sd(vals(abs, key)) : null;
    let tolCell = '', gateCell = '';
    if (t && l != null && a != null) {
      const g = gateCheck(t, l, a, s, sA, seeds);
      tolCell = '±' + report.fmtCell(g.tol) + ' (' + g.by + ')';
      gateCell = g.pass ? 'pass' : 'FAIL';
      gated.push({ metric: key, lua: l, abstract: a, error: err, tolerance: g.tol, by: g.by, pass: g.pass, sdLua: s, sdAbstract: sA });
    }
    rows.push([key, l, a, err == null ? 'n/a' : (err >= 0 ? '+' : '') + err.toFixed(1) + '%', s == null ? 'n/a' : s, sA == null ? 'n/a' : sA, tolCell, gateCell]);
  }
  const headers = ['metric', 'lua (real addon)', 'abstract', 'error', 'lua sd across seeds', 'abstract sd', 'tolerance', 'gate'];
  const failed = gated.filter(g => !g.pass);
  const gateResult = { pass: failed.length === 0, gated: gated.length, passed: gated.length - failed.length, failed, metrics: gated };
  const result = {
    scenario: base.name, players: base.players, adopters: lua[0].adopters, duration: base.duration, seeds,
    limits: lua[0].limits ? lua[0].limits.profile : null,
    luaWallSec: lua.map(s => s.wallSec), abstractWallSec: abs.map(s => s.wallSec), pool, headers, rows, gate: gateResult,
  };
  if (args.json) console.log(JSON.stringify(result, null, 1));
  else if (!args.silentTable) {
    console.log(`\nCalibration: ${base.name}, ${base.players} players / ${lua[0].adopters} adopters, ${base.duration}s, ${seeds} seed(s), client rules "${result.limits}"`);
    console.log(`  per-run wall time: lua ${lua.map(s => s.wallSec + 's').join(', ')} | abstract ${abs.map(s => s.wallSec + 's').join(', ')}`);
    console.log('  ' + poolLine(pool) + '\n');
    report.table(headers, rows);
    console.log('\n  ' + gateLine(result));
  }
  if (!gateResult.pass && !args.noGate && !args.inSet) process.exitCode = 1;
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const f = path.join(args.out, `${base.name}.calibration`);
    fs.writeFileSync(f + '.json', JSON.stringify(result, null, 1));
    fs.writeFileSync(f + '.md', report.markdownTable(headers, rows) + '\n\n' + gateLine(result) + '\n');
    if (!args.json && !args.silentTable) console.log(`\n  Wrote ${f}.{json,md}`);
  }
  return result;
}

async function calibrate(args) {
  const seeds = args.seeds || 1;
  const base = loadScenario(args.scenario, args.set);
  if (args.fit) {
    if (!args.quiet) process.stderr.write('  fitting frame sizes from one Lua run ...');
    const fitSet = { ...args.set, engine: 'lua' };
    if (fitSet.versionMix === undefined && !base.versionMix) {
      fitSet.versionMix = { cohorts: [{ id: 'v1', share: 1, v1Only: true }] };
    }
    const l = await runSimAsync(loadScenario(args.scenario, fitSet), { addonDir: args.addonDir });
    fs.writeFileSync(CAL_FILE, JSON.stringify({ fittedFrom: { scenario: base.name, players: base.players, seed: base.seed }, ...fitSizes(l) }, null, 1) + '\n');
    if (!args.quiet) process.stderr.write(` saved ${path.relative(process.cwd(), CAL_FILE)}\n`);
  }
  const { tasks } = buildCalibrateTasks(args.scenario, args.set, seeds, args.addonDir, 0);
  const onDone = args.quiet || args.json ? undefined : (r, d, n) => process.stderr.write(`  [${d}/${n}] ${r.task.label}${r.error ? ' FAILED: ' + r.error : ` (${r.summary.wallSec}s)`}\n`);
  const { results, pool } = await runMany(tasks, { jobs: args.jobs, onDone });
  return summarizeCalibrate(base, seeds, results, pool, args);
}

function gateLine(r) {
  const g = r.gate;
  const fails = g.failed.map(x => `${x.metric} (${x.error == null ? 'n/a' : (x.error >= 0 ? '+' : '') + x.error.toFixed(1) + '%'}, tolerance ±${report.fmtCell(x.tolerance)})`);
  return `Gate ${g.pass ? 'PASS' : 'FAIL'}: ${g.passed}/${g.gated} gated metrics within tolerance${fails.length ? '; out: ' + fails.join(', ') : ''}`;
}

// The standing calibration set: one command re-runs all of it after a protocol change.
//   node test/sim/run.js --calibrate-all [--out test/sim/results] [--addon-dir <checkout>]
// 4 seeds each: with 2, a standard deviation estimate swings about 3x from one draw to the next, and the gate's
// noise allowance with it.
const CALIBRATION_SET = [
  { scenario: 'tiny-friends', seeds: 4 },
  { scenario: 'single-guild', seeds: 4 },
  { scenario: 'bnet-bridge', seeds: 4 },
  { scenario: 'backlog-catchup', seeds: 4 },
  { scenario: 'capital-rush', seeds: 4 },
  { scenario: 'raid-night', seeds: 4 },
  { scenario: 'launch-day', seeds: 4, set: { players: 1300, duration: 600, name: 'launch-day-390' } },
];
const SUMMARY_COLS = ['srv.deliv/s', 'tx.avg', 'tx.p99', 'msg60.p99', 'wtargets.p99', 'WHISPER/s', 'GUILD/s', 'S/s', 'amp.deliv/needed', 'amp.dup', 'bytes/content', 'conv.posts', 'conv.votes', 'post.t90.p50', 'cold.p50', 'throttled'];

async function calibrateAll(args) {
  const out = args.out || path.join(__dirname, '..', 'results');
  const t0 = Date.now();
  const specs = [];
  const allTasks = [];
  CALIBRATION_SET.forEach((spec, si) => {
    const seeds = args.seeds || spec.seeds;
    const { base, tasks } = buildCalibrateTasks(spec.scenario, { ...(spec.set || {}), ...args.set }, seeds, args.addonDir, si);
    specs.push({ spec, base, seeds, si });
    allTasks.push(...tasks);
  });
  const onDone = args.quiet ? undefined : (r, d, n) => process.stderr.write(`  [${d}/${n}] ${r.task.label}${r.error ? ' FAILED: ' + r.error : ` (${r.summary.wallSec}s)`}\n`);
  const { results: allResults, pool } = await runMany(allTasks, { jobs: args.jobs, onDone });
  const results = specs.map(({ base, seeds, si }) => summarizeCalibrate(
    base, seeds, allResults.filter(r => r.task.si === si), pool,
    { ...args, out, json: false, quiet: true, fit: false, silentTable: true, inSet: true }
  ));
  const head = ['scenario', 'AzNet clients', 'sim s', 'seeds', 'rules', 'Lua wall s', 'abstract wall s', ...SUMMARY_COLS];
  const rows = results.sort((a, b) => a.adopters - b.adopters).map((r) => {
    const m = new Map(r.rows.map(x => [x[0], x]));
    const avg = (v) => v.reduce((p, c) => p + c, 0) / v.length;
    return [r.scenario, r.adopters, r.duration, r.seeds, r.limits, Math.round(avg(r.luaWallSec) * 10) / 10, Math.round(avg(r.abstractWallSec) * 100) / 100, ...SUMMARY_COLS.map(c => (m.has(c) ? m.get(c)[3] : '–'))];
  });
  // Gate table: one row per scenario, one column per gated metric.
  const gateKeys = [...new Set(results.flatMap(r => r.gate.metrics.map(g => g.metric)))];
  const gHead = ['scenario', 'gate', 'passed', ...gateKeys];
  const gRows = results.map((r) => {
    const by = new Map(r.gate.metrics.map(g => [g.metric, g]));
    return [r.scenario, r.gate.pass ? 'PASS' : 'FAIL', `${r.gate.passed}/${r.gate.gated}`, ...gateKeys.map((k) => {
      const g = by.get(k);
      if (!g) return '–';
      const e = g.error == null ? 'n/a' : (g.error >= 0 ? '+' : '') + g.error.toFixed(1) + '%';
      return g.pass ? e : `**${e} FAIL**`;
    })];
  });
  const allPass = results.every(r => r.gate.pass);
  const nG = results.reduce((p, r) => p + r.gate.gated, 0), nP = results.reduce((p, r) => p + r.gate.passed, 0);
  const md = '| ' + head.join(' | ') + ' |\n|' + head.map(() => '---').join('|') + '|\n' + rows.map(r => '| ' + r.join(' | ') + ' |').join('\n') + '\n'
    + `\n## Calibration gate: ${allPass ? 'PASS' : 'FAIL'} (${nP}/${nG} gated metric checks within tolerance)\n\n`
    + 'Tolerances: test/sim/lib/calibration-gate.json. Cells give the abstract error relative to the real addon.\n\n'
    + '| ' + gHead.join(' | ') + ' |\n|' + gHead.map(() => '---').join('|') + '|\n' + gRows.map(r => '| ' + r.join(' | ') + ' |').join('\n') + '\n';
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'calibration-summary.md'), md);
  const wall = Math.round((Date.now() - t0) / 100) / 10;
  console.log('\nAbstract model error relative to the real addon (negative = abstract lower):\n');
  report.table(head, rows);
  console.log(`\nCalibration gate: ${allPass ? 'PASS' : 'FAIL'} - ${nP}/${nG} gated metric checks within tolerance (${path.relative(process.cwd(), GATE_FILE)})\n`);
  for (const r of results) console.log(`  ${r.scenario.padEnd(16)} ${gateLine(r)}`);
  console.log(`\n  Recalibrated ${results.length} scenarios in ${wall}s wall. Wrote ${path.join(out, 'calibration-summary.md')} and per-scenario files.`);
  if (!allPass && !args.noGate) process.exitCode = 1;
  return { results, wallSec: wall, gatePass: allPass };
}

module.exports = { calibrate, calibrateAll, fitSizes, gateCheck, toleranceFor, loadGate, COMPARE, CALIBRATION_SET };
