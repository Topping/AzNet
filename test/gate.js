'use strict';
// The phase-3 launch gate in one command, with a short fixed digest instead of the simulators' full output.
//
//   node test/gate.js            full gate (~8.6 min on 24 cores): the go/no-go of docs/phase3-goal.md
//   node test/gate.js --quick    dev-loop check (~0.4 min on 24 cores): unit + sim tests, both quick
//                                profiles run concurrently
//   node test/gate.js --out DIR  where the full logs and JSON go (default test/gate-out, gitignored)
//
// Every step's complete output is written to <out>/<step>.log (and its JSON under <out>/<step>/); only the
// digest is printed. The last line is always "GATE: PASS" or "GATE: FAIL (...)" ("QUICK: ..." with --quick),
// and the exit code is 0 only on a pass. Read the logs or the JSON when the digest is not enough.

const fs = require('node:fs');
const os = require('node:os');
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
  const cores = os.cpus().length;
  const scale = (c) => Math.max(1, Math.round((c / 24) * cores));
  const unit = { name: 'unit tests', id: 'unit', args: ['--test', 'test/aznet-sdk.test.js', 'test/aznet.test.js', 'test/aznet-bridges.test.js'], kind: 'test', cores: Math.min(3, cores), memMB: 1200, priority: 2 };
  const simTests = { name: 'sim tests', id: 'sim-tests', args: ['--test', 'test/sim/sim.test.js'], kind: 'test', cores: 1, memMB: 600, priority: 2 };
  if (quick) {
    return [unit, simTests,
      { name: 'realm sim quick', id: 'sim-quick', args: [SIM, '--profile', 'quick', '--check', TARGETS, '--out', o('sim-quick')], kind: 'budget', json: 'sim-quick/profile-quick.json', cores: Math.max(2, Math.floor(cores * 0.45)), memMB: 3000, jobFlag: '--jobs', priority: 0 },
      { name: 'load-sim guard', id: 'loadsim-guard', args: ['test/run-sims.js', '--profile', 'quick', '--check', GUARD], kind: 'budget', cores: Math.max(2, Math.floor(cores * 0.35)), memMB: 2500, jobFlag: '--concurrency', priority: 0 },
    ];
  }
  const ladder = (id, name, scenario, rates, seeds, extra = [], meta = {}) => ({
    name, id, kind: 'budget', json: `${id}/${scenario}.sweep.adoption_rate.json`,
    args: [SIM, '-s', scenario, ...extra, '--sweep', `adoption.rate=${rates}`, '--seeds', String(seeds), '--check', TARGETS, '--out', o(id)],
    ...meta,
  });
  return [unit, simTests,
    { name: 'calibration gate', id: 'calibration', args: [SIM, '--calibrate-all', '--out', o('calibration')], kind: 'calibration', cores: Math.min(cores, scale(16)), memMB: 11500, jobFlag: '--jobs', priority: 2 },
    ladder('ladder-lua', 'ladder 1-15% (Lua)', 'entangled-realm', '0.01,0.05,0.1,0.15', 3, ['--set', 'engine=lua'], { cores, memMB: 17000, jobFlag: '--jobs', priority: 3 }),
    ladder('ladder-abstract', 'ladder 20-100%', 'entangled-realm', '0.2,0.5,1', 3, [], { cores: scale(6), memMB: 4500, jobFlag: '--jobs', priority: 1 }),
    ladder('degree-low', '5 friends online', 'entangled-realm-low', '0.05,0.15,0.5,1', 2, [], { cores: scale(4), memMB: 2000, jobFlag: '--jobs', priority: 1 }),
    ladder('degree-high', '25 friends online', 'entangled-realm-high', '0.05,0.15,0.5,1', 2, [], { cores: scale(6), memMB: 5500, jobFlag: '--jobs', priority: 1 }),
    { name: 'standard profile', id: 'standard', args: [SIM, '--profile', 'standard', '--check', TARGETS, '--out', o('standard')], kind: 'budget', cores: Math.min(cores, scale(8)), memMB: 5500, jobFlag: '--jobs', priority: 1 },
    { name: 'exploratory (Step 0)', id: 'exploratory', args: [SIM, '--profile', 'exploratory', '--out', o('exploratory')], kind: 'info', cores: Math.min(cores, scale(8)), memMB: 6000, jobFlag: '--jobs', priority: 1 },
    // The guard is generated from the full profile (10 seeds, micro-scenarios); checking it with fewer seeds
    // moves the tier means by a few percent and fails rows that did not regress, so use the same profile.
    { name: 'load-sim guard', id: 'loadsim-guard', args: ['test/run-sims.js', '--profile', 'full', '--check', GUARD], kind: 'budget', cores, memMB: 17000, jobFlag: '--concurrency', priority: 4 },
  ];
}

function availableMemMB() {
  const physMB = os.freemem() / 1048576;
  if (process.platform !== 'win32') return physMB;
  try {
    const out = execSync('powershell.exe -NoProfile -NonInteractive -Command "(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory"', { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    const kb = Number(out);
    if (Number.isFinite(kb) && kb > 0) return Math.min(physMB, kb / 1024);
  } catch (_) { /* fall back to physical free RAM */ }
  return physMB;
}

function run(step, out, grantedCores) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const logPath = path.join(out, step.id + '.log');
    let text = '';
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      try { fs.writeFileSync(logPath, text); } catch (e) { text += `\n[gate log write error: ${e.message}]\n`; }
      resolve({ ...step, code: code == null ? 1 : code, sec: (Date.now() - t0) / 1000, text });
    };
    const argv = step.jobFlag && grantedCores ? [...step.args, step.jobFlag, String(grantedCores)] : step.args;
    const child = spawn(process.execPath, argv, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const take = (d) => { text += d.toString(); };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (err) => { text += `\n[spawn error: ${err.message}]\n`; finish(1); });
    child.on('close', finish);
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
  if (r.kind === 'info') {
    const m = t.match(/(\d+)\s+run\(s\)/);
    return `${m ? m[1] + ' exploratory runs' : 'info'} (non-gating)`;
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
    ['posts / votes q90 <= T % (Q1/Q2)', [get(s, 'convergence.timely.posts.withinTSecPct'), get(s, 'convergence.timely.votes.withinTSecPct')], '90 (info)', 1],
    ['posts / votes q90 p95 (Q3/Q4)', [get(s, 'convergence.timely.posts.to90pct.p95'), get(s, 'convergence.timely.votes.to90pct.p95')], '180s (info)', 1],
    ['cold-join p95 (Q5)', get(s, 'coldJoin.p95'), '720s (info)', 1],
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
  const out = [`  ${label}: adoption  posts conv.  q90<=T%  cold.p95  TX B/s mean  whispers/s p99  C1 reach %`];
  for (const r of sweep.results) {
    const s = r.summary.shared || {};
    out.push(`    ${String(r.params['adoption.rate']).padStart(13)}${num(get(s, 'convergence.postsPct'), 1).padStart(13)}${num(get(s, 'convergence.timely.posts.withinTSecPct'), 1).padStart(9)}${num(get(s, 'coldJoin.p95'), 1).padStart(10)}${num(get(s, 'avgClientTxBps'), 1).padStart(13)}${num(get(s, 'clientLimits.whisperMsgsPerSecOver60s.p99'), 2).padStart(16)}${num(get(s, 'boundary.guildReachedOfConnectedPct'), 1).padStart(12)}`);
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
  const cores = os.cpus().length;
  const memBudgetMB = Math.min(18000, Math.floor(availableMemMB() * 0.80));
  const all = steps(args.out, args.quick);
  const results = new Array(all.length);
  if (args.quick) {
    process.stderr.write(`  running ${all.length} quick steps concurrently across ${cores} cores ...\n`);
    const out = await Promise.all(all.map((st) => run(st, args.out, st.jobFlag ? st.cores : null)));
    for (let i = 0; i < out.length; i++) results[i] = out[i];
  } else {
    const order = all.map((st, idx) => ({ st, idx })).sort((a, b) => a.st.priority - b.st.priority || b.st.memMB - a.st.memMB);
    const pending = order.slice();
    let running = 0, coresInUse = 0, memInUse = 0;
    await new Promise((resolveAll) => {
      const pump = () => {
        while (pending.length) {
          const freeCores = Math.max(0, cores - coresInUse);
          const pos = pending.findIndex(({ st }) => running === 0 || (coresInUse + st.cores <= cores && memInUse + st.memMB <= memBudgetMB));
          if (pos < 0) break;
          const { st, idx } = pending.splice(pos, 1)[0];
          const canFitAnother = pending.some(({ st: n }) => (coresInUse + st.cores + n.cores <= cores) && (memInUse + st.memMB + n.memMB <= memBudgetMB));
          const grant = st.jobFlag ? (canFitAnother ? st.cores : Math.max(st.cores, freeCores)) : st.cores;
          const actualCores = Math.min(cores, grant);
          running++;
          coresInUse += actualCores;
          memInUse += st.memMB;
          process.stderr.write(`  running ${st.name} (${actualCores} cores) ...\n`);
          run(st, args.out, st.jobFlag ? actualCores : null).then((r) => {
            running--;
            coresInUse -= actualCores;
            memInUse -= st.memMB;
            results[idx] = r;
            process.stderr.write(`  done ${st.name}: exit ${r.code} in ${Math.round(r.sec)}s\n`);
            if (running === 0 && pending.length === 0) resolveAll(); else pump();
          });
        }
        if (running === 0 && pending.length === 0) resolveAll();
      };
      pump();
    });
  }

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
    const exp = readJson(path.join(args.out, 'exploratory', 'profile-exploratory.json'));
    if (exp && exp.results) {
      L.push('');
      L.push('  Exploratory (Step 0, pre-Step-1, non-gating):');
      const s8 = (exp.scaling || []).find(x => x.name === 'adoption: avg TX B/s per client');
      if (s8) L.push(`    scaled-ladder S8 exponent (target <= 0.15): ${num(s8.exponent, 3)}`);
      for (const r of exp.results) {
        if (!r.summary) continue;
        if (/^entangled-realm-scaled/.test(r.label)) continue;
        const s = r.summary;
        const dg = num((s.convergence && s.convergence.digestAgreement) * 100, 1);
        const tx = num(s.client && s.client.txBytesPerSec && s.client.txBytesPerSec.avg, 1);
        const ev = (s.items && s.items.evicted) || 0;
        L.push(`    ${r.label.padEnd(40)} TX=${tx} B/s  dg=${dg}%  evicted=${ev}`);
      }
    }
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
