'use strict';
// Calibration: run the full-fidelity Lua engine and the abstract model on the
// same scenario and seeds (as parallel worker processes), and report the
// abstract model's error per metric. With --fit, the abstract frame-size model
// is first refitted from one in-process Lua run.

const fs = require('node:fs');
const path = require('node:path');
const { loadScenario } = require('./scenario');
const { runSim } = require('./sim');
const report = require('./report');
const { runMany, poolLine } = require('./pool');
const { DEFAULT_CAL } = require('./engine-abstract');

const CAL_FILE = path.join(__dirname, 'calibration.json');

const COMPARE = [
  'conv.posts', 'conv.replies', 'conv.votes', 'conv.certs', 'digest.agree',
  'post.t90.p50', 'vote.t90.p50', 'cold.p50', 'guild.hop.p50',
  'tx.avg', 'tx.p95', 'tx.p99', 'tx.max', 'rx.avg', 'rx.p99', 'txmsg.avg', 'rxmsg.avg',
  'peak.tx1s.max', 'peak.rx1s.p99',
  'srv.deliv/s', 'srv.peak/s', 'srv.frames/s',
  'GUILD/s', 'YELL/s', 'PARTY/s', 'RAID/s', 'WHISPER/s', 'BNET/s',
  'B/s', 'S/s', 'K/s', 'P/s', 'V/s',
  'whisper.offline', 'whisper.nonAzNet',
  'amp.deliv/needed', 'amp.dup', 'amp.wasted', 'amp.P', 'amp.V', 'amp.K', 'bytes/content',
  'msg60.p99', 'bytes60.p99', 'wtargets.p99', 'throttled',
];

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
  for (let k = 0; k < w.nAdopters; k++) nl += eng.fullName(w.adPlayer[k]).length;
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

async function calibrate(args) {
  const seeds = args.seeds || 1;
  const base = loadScenario(args.scenario, args.set);
  if (args.fit) {
    if (!args.quiet) process.stderr.write('  fitting frame sizes from one Lua run ...');
    const l = runSim(loadScenario(args.scenario, { ...args.set, engine: 'lua' }), { addonDir: args.addonDir });
    fs.writeFileSync(CAL_FILE, JSON.stringify({ fittedFrom: { scenario: base.name, players: base.players, seed: base.seed }, ...fitSizes(l) }, null, 1) + '\n');
    if (!args.quiet) process.stderr.write(` saved ${path.relative(process.cwd(), CAL_FILE)}\n`);
  }
  const tasks = [];
  for (let k = 0; k < seeds; k++) {
    for (const engine of ['lua', 'abstract']) {
      tasks.push({
        scenario: args.scenario, set: { ...args.set, seed: base.seed + k, engine }, addonDir: args.addonDir, engine,
        label: `${base.name} seed=${base.seed + k} ${engine}`,
        memMB: engine === 'lua' ? Math.round(300 + base.players * base.adoption.rate * 2.5) : 300,
      });
    }
  }
  const onDone = args.quiet || args.json ? undefined : (r, d, n) => process.stderr.write(`  [${d}/${n}] ${r.task.label}${r.error ? ' FAILED: ' + r.error : ` (${r.summary.wallSec}s)`}\n`);
  const { results, pool } = await runMany(tasks, { jobs: args.jobs, onDone });
  const bad = results.find(r => r.error);
  if (bad) throw new Error(`calibration run failed (${bad.task.label}): ${bad.error}`);
  const lua = results.filter(r => r.task.engine === 'lua').map(r => r.summary);
  const abs = results.filter(r => r.task.engine === 'abstract').map(r => r.summary);

  const vals = (list, key) => list.map(s => report.metricValue(s, key)).filter(x => typeof x === 'number');
  const mean = (v) => (v.length ? v.reduce((p, c) => p + c, 0) / v.length : null);
  const sd = (v) => { if (v.length < 2) return null; const m = mean(v); return Math.sqrt(v.reduce((p, c) => p + (c - m) * (c - m), 0) / (v.length - 1)); };
  const rows = [];
  for (const key of COMPARE) {
    const l = mean(vals(lua, key)), a = mean(vals(abs, key));
    if ((l == null || l === 0) && (a == null || a === 0)) continue;
    const err = l ? (100 * (a - l) / l) : null;
    rows.push([key, l, a, err == null ? 'n/a' : (err >= 0 ? '+' : '') + err.toFixed(1) + '%', seeds > 1 ? sd(vals(lua, key)) : 'n/a']);
  }
  const headers = ['metric', 'lua (real addon)', 'abstract', 'error', 'lua sd across seeds'];
  const result = {
    scenario: base.name, players: base.players, adopters: lua[0].adopters, duration: base.duration, seeds,
    limits: lua[0].limits ? lua[0].limits.profile : null,
    luaWallSec: lua.map(s => s.wallSec), abstractWallSec: abs.map(s => s.wallSec), pool, headers, rows,
  };
  if (args.json) console.log(JSON.stringify(result, null, 1));
  else {
    console.log(`\nCalibration: ${base.name}, ${base.players} players / ${lua[0].adopters} adopters, ${base.duration}s, ${seeds} seed(s), client rules "${result.limits}"`);
    console.log(`  per-run wall time: lua ${lua.map(s => s.wallSec + 's').join(', ')} | abstract ${abs.map(s => s.wallSec + 's').join(', ')}`);
    console.log('  ' + poolLine(pool) + '\n');
    report.table(headers, rows);
  }
  if (args.out) {
    fs.mkdirSync(args.out, { recursive: true });
    const f = path.join(args.out, `${base.name}.calibration`);
    fs.writeFileSync(f + '.json', JSON.stringify(result, null, 1));
    fs.writeFileSync(f + '.md', report.markdownTable(headers, rows) + '\n');
    if (!args.json) console.log(`\n  Wrote ${f}.{json,md}`);
  }
  return result;
}

module.exports = { calibrate, fitSizes, COMPARE };
