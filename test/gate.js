'use strict';
// The phase-3 launch gate in one command, with a short fixed digest instead of the simulators' full output.
//
//   node test/gate.js            full gate (about 30 min on 24 cores): the go/no-go of docs/phase3-goal.md
//   node test/gate.js --quick    dev-loop check (about 4 min, set by the unit tests): unit + sim tests, both
//                                quick profiles
//   node test/gate.js --out DIR  where the full logs and JSON go (default test/gate-out, gitignored)
//
// Every step's complete output is written to <out>/<step>.log (and its JSON under <out>/<step>/); only the
// digest is printed. The last line is always "GATE: PASS" or "GATE: FAIL (...)" ("QUICK: ..." with --quick),
// and the exit code is 0 only on a pass. Read the logs or the JSON when the digest is not enough.

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TARGETS = 'test/budgets/targets.json';
const GUARD = 'test/budgets/regression-guard.json';
const SIM = 'test/sim/run.js';

function parseArgs(argv) {
  const a = { quick: false, out: path.join(ROOT, 'test', 'gate-out') };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--quick') a.quick = true;
    else if (argv[i] === '--out') a.out = path.resolve(argv[++i]);
    else if (argv[i] === '-h' || argv[i] === '--help') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 10).map(l => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }
    else throw new Error(`unknown argument ${argv[i]}`);
  }
  return a;
}

function steps(out, quick) {
  const o = (name) => path.join(out, name);
  const unit = { name: 'unit tests', id: 'unit', args: ['--test', 'test/aznet-sdk.test.js', 'test/aznet.test.js', 'test/aznet-bridges.test.js'], kind: 'test' };
  const simTests = { name: 'sim tests', id: 'sim-tests', args: ['--test', 'test/sim/sim.test.js'], kind: 'test' };
  if (quick) {
    return [unit, simTests,
      { name: 'realm sim quick', id: 'sim-quick', args: [SIM, '--profile', 'quick', '--check', TARGETS, '--out', o('sim-quick')], kind: 'budget', json: 'sim-quick/profile-quick.json' },
      { name: 'load-sim guard', id: 'loadsim-guard', args: ['test/run-sims.js', '--profile', 'quick', '--check', GUARD], kind: 'budget' },
    ];
  }
  const ladder = (id, name, scenario, rates, seeds, extra = []) => ({
    name, id, kind: 'budget', json: `${id}/${scenario}.sweep.adoption_rate.json`,
    args: [SIM, '-s', scenario, ...extra, '--sweep', `adoption.rate=${rates}`, '--seeds', String(seeds), '--check', TARGETS, '--out', o(id)],
  });
  return [unit, simTests,
    { name: 'calibration gate', id: 'calibration', args: [SIM, '--calibrate-all', '--out', o('calibration')], kind: 'calibration' },
    ladder('ladder-lua', 'ladder 1-15% (Lua)', 'entangled-realm', '0.01,0.05,0.1,0.15', 3, ['--set', 'engine=lua']),
    ladder('ladder-abstract', 'ladder 20-100%', 'entangled-realm', '0.2,0.5,1', 3),
    ladder('degree-low', '5 friends online', 'entangled-realm-low', '0.05,0.15,0.5,1', 2),
    ladder('degree-high', '25 friends online', 'entangled-realm-high', '0.05,0.15,0.5,1', 2),
    { name: 'standard profile', id: 'standard', args: [SIM, '--profile', 'standard', '--check', TARGETS, '--out', o('standard')], kind: 'budget' },
    // The guard is generated from the full profile (10 seeds, micro-scenarios); checking it with fewer seeds
    // moves the tier means by a few percent and fails rows that did not regress, so use the same profile.
    { name: 'load-sim guard', id: 'loadsim-guard', args: ['test/run-sims.js', '--profile', 'full', '--check', GUARD], kind: 'budget' },
  ];
}

function run(step, out) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const log = fs.createWriteStream(path.join(out, step.id + '.log'));
    let text = '';
    const child = spawn(process.execPath, step.args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (d) => { log.write(d); text += d.toString(); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('close', (code) => { log.end(); resolve({ ...step, code, sec: (Date.now() - t0) / 1000, text }); });
  });
}

// One-line result per step, read from the tool's own summary lines.
function stepResult(r) {
  const t = r.text;
  if (r.kind === 'test') {
    const n = (k) => { const m = t.match(new RegExp(`^ℹ ${k} (\\d+)`, 'm')); return m ? Number(m[1]) : null; };
    return `${n('pass')}/${n('tests')} tests pass${n('fail') ? `, ${n('fail')} FAIL` : ''}`;
  }
  if (r.kind === 'calibration') {
    const m = t.match(/Calibration gate: (PASS|FAIL) - (\d+)\/(\d+)/);
    const out = [...t.matchAll(/^\s+(\S+)\s+Gate FAIL:.*out: (.*)$/gm)].map(x => `${x[1]}: ${x[2]}`);
    return m ? `${m[2]}/${m[3]} metrics within tolerance${out.length ? ' | out: ' + out.join('; ') : ''}` : 'no gate line';
  }
  const lines = [...t.matchAll(/Budget check: .*? - (\d+) pass, (\d+) FAIL(?: \((\d+) hard\))?, (\d+) not measured/g)];
  if (!lines.length) return r.code === 0 ? 'ok' : 'no budget line (see log)';
  return lines.map(m => `${m[1]} pass, ${m[2]} FAIL${m[3] ? ` (${m[3]} hard)` : ''}, ${m[4]} n/m`).join(' | ');
}

const num = (v, d = 1) => (v == null || Number.isNaN(v) ? '-' : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en-US') : Number(v).toFixed(d));
const get = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };

// Headline numbers at the top adoption rung of a sweep (seed means) against their limits.
function plateau(sweep, label) {
  if (!sweep || !sweep.results || !sweep.results.length) return [];
  const top = sweep.results.reduce((a, b) => ((b.params['adoption.rate'] || 0) > (a.params['adoption.rate'] || 0) ? b : a));
  const s = top.summary.shared || {};
  const rows = [
    ['throttle results (H1)', get(s, 'clientLimits.throttleResults'), '0', 0],
    ['whispers to offline players (H2)', get(s, 'clientLimits.whispersToOffline'), '0', 0],
    ['busiest second incl. 40 B/msg (H7)', get(s, 'clientLimits.maxClient1sBytesInclOverhead'), '800 B', 0],
    ['whispers/s over 60 s, p99 (R5)', get(s, 'clientLimits.whisperMsgsPerSecOver60s.p99'), '0.25', 2],
    ['bridge whisper targets/min, p99 (R6b)', get(s, 'roles.bridge.clientLimits.distinctWhisperTargetsPerMinute.p99'), '6', 1],
    ['non-whisper msg/s over 60 s, p99 (R1)', get(s, 'clientLimits.nonWhisperMsgsPerSecOver60s.p99'), '0.25', 2],
    ['TX B/s per client, mean (R4)', get(s, 'avgClientTxBps'), '50', 1],
    ['TX B/s per client, p99 (R3)', get(s, 'perClient.txBytesPerSec.avg.p99'), '200', 0],
    ['posts / votes converged % (H5)', [get(s, 'convergence.postsPct'), get(s, 'convergence.votesPct')], '99', 1],
    ['one digest, largest group % (H6)', get(s, 'convergence.digest.largestGroupPct'), '100', 1],
  ];
  const out = [`  ${label} (adoption ${top.params['adoption.rate']}, mean of seeds)`.padEnd(48) + 'value'.padStart(14) + '  limit'];
  for (const [k, v, lim, d] of rows) out.push(`    ${k}`.padEnd(48) + (Array.isArray(v) ? v.map(x => num(x, d)).join(' / ') : num(v, d)).padStart(14) + `  ${lim}`);
  return out;
}

function scaling(sweep) {
  if (!sweep || !sweep.scaling) return [];
  const want = [['adoption: avg TX B/s per client', 'S8'], ['adoption: avg TX msg/s per client', 'S8b'], ['adoption: bridge p99 TX B/s per client', 'S8c']];
  return want.map(([n, id]) => { const x = sweep.scaling.find(e => e.name === n); return x ? `    ${id} ${n}`.padEnd(48) + num(x.exponent, 2).padStart(14) + `  ${x.limit}` : null; }).filter(Boolean);
}

function ladderTable(sweep, label) {
  if (!sweep || !sweep.results) return [];
  const out = [`  ${label}: adoption  posts conv.  TX B/s mean  whispers/s p99  C1 reach %`];
  for (const r of sweep.results) {
    const s = r.summary.shared || {};
    out.push(`    ${String(r.params['adoption.rate']).padStart(13)}${num(get(s, 'convergence.postsPct'), 1).padStart(13)}${num(get(s, 'avgClientTxBps'), 1).padStart(13)}${num(get(s, 'clientLimits.whisperMsgsPerSecOver60s.p99'), 2).padStart(16)}${num(get(s, 'boundary.guildReachedOfConnectedPct'), 1).padStart(12)}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  fs.rmSync(args.out, { recursive: true, force: true });
  fs.mkdirSync(args.out, { recursive: true });
  let head = '?', dirty = '';
  try { head = execSync('git rev-parse --short HEAD', { cwd: ROOT }).toString().trim(); dirty = execSync('git status --porcelain', { cwd: ROOT }).toString().trim() ? ' + uncommitted changes' : ''; } catch (e) { /* not a checkout */ }
  const mode = args.quick ? 'quick' : 'full';
  const t0 = Date.now();
  // The unit tests are single-threaded and slow (real Crypto.lua, about 4 min), so they run alongside the
  // simulator steps, which go one after another because each one already uses every core.
  const all = steps(args.out, args.quick);
  const unitStep = all.find(s => s.id === 'unit');
  process.stderr.write(`  running ${unitStep.name} (in the background) ...\n`);
  const unitDone = run(unitStep, args.out);
  const rest = [];
  for (const st of all.filter(s => s !== unitStep)) {
    process.stderr.write(`  running ${st.name} ...\n`);
    rest.push(await run(st, args.out));
  }
  const results = [await unitDone, ...rest];

  const L = [];
  L.push(`AzNet gate (${mode}) at ${head}${dirty} | ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC | ${((Date.now() - t0) / 60000).toFixed(1)} min | logs: ${path.relative(ROOT, args.out) || args.out}`);
  L.push('');
  L.push('  step'.padEnd(24) + 'exit'.padStart(5) + 'time'.padStart(8) + '  result');
  for (const r of results) L.push(`  ${r.name}`.padEnd(24) + String(r.code).padStart(5) + `${Math.round(r.sec)}s`.padStart(8) + '  ' + stepResult(r));
  L.push('');
  if (args.quick) {
    const prof = readJson(path.join(args.out, 'sim-quick', 'profile-quick.json'));
    const top = prof && prof.results && prof.results.filter(r => /entangled-realm \d+ a=1 /.test(r.label))[0];
    if (top) L.push(...plateau({ results: [{ params: { 'adoption.rate': 1 }, summary: top.summary }] }, `quick ladder top rung: ${top.label}`));
  } else {
    L.push(...plateau(readJson(path.join(args.out, 'ladder-abstract', 'entangled-realm.sweep.adoption_rate.json')), 'Plateau, entangled realm'));
    L.push('  Per-client cost exponent against adoption (20-100%)'.padEnd(48) + 'exponent'.padStart(14) + '  limit');
    L.push(...scaling(readJson(path.join(args.out, 'ladder-abstract', 'entangled-realm.sweep.adoption_rate.json'))));
    L.push('');
    L.push(...ladderTable(readJson(path.join(args.out, 'ladder-lua', 'entangled-realm.sweep.adoption_rate.json')), 'Real Lua'));
  }
  L.push('');
  const failed = results.filter(r => r.code !== 0);
  const word = args.quick ? 'QUICK' : 'GATE';
  L.push(failed.length ? `${word}: FAIL (exit 1) - ${failed.length} of ${results.length} steps failed: ${failed.map(r => r.name).join(', ')}` : `${word}: PASS (exit 0) - all ${results.length} steps passed`);
  const digest = L.join('\n');
  fs.writeFileSync(path.join(args.out, 'digest.txt'), digest + '\n');
  console.log(digest);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => { console.error(e.stack || String(e)); process.exit(2); });
