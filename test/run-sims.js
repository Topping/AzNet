'use strict';
// Parallel runner for test/load-sim.js: fans tiers x seeds out as separate child processes across the
// available cores, collects each child's JSON and prints one table (mean and min..max across seeds).
//
//   node test/run-sims.js                                   tiers 20,80,200,500 x seed 42
//   node test/run-sims.js --profile quick                   dev-loop smoke: tiers 20,80,200 x 3 seeds   (~15 s)
//   node test/run-sims.js --profile standard                tiers 20,80,200,500 x 5 seeds                (~1.5 min)
//   node test/run-sims.js --profile full                    tiers 20,80,200,500 x 10 seeds               (~3 min)
//                                                           (explicit --tiers/--seeds/--duration override a profile)
//   node test/run-sims.js --tiers 20,80 --seeds 42,1-4      seed lists and ranges
//   node test/run-sims.js --concurrency 12                  THREAD budget; default: logical cores - 2, also capped by memory
//   node test/run-sims.js --workers 4                       worker threads per run (default: by tier, see workersForTier)
//   node test/run-sims.js --duration 120                    forwarded to load-sim.js
//   node test/run-sims.js --out matrix.json                 write the collected results (+ summary) as JSON
//   node test/run-sims.js -- --some-load-sim-flag           everything after `--` is forwarded to every child
//
// Scheduling: biggest tiers first; every run uses `workers` threads (big tiers are partitioned across worker
// threads inside the run, see load-sim.js --workers); a job starts when enough threads are free AND its estimated memory fits in the
// budget (free RAM at start x 0.85 unless --mem-budget-mb is given). Estimates per tier are refined from
// the peak RSS that finished children report.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const LOAD_SIM = path.join(__dirname, 'load-sim.js');
const DEFAULT_TIERS = [20, 80, 200, 500];

// Wall-time targets on a 24-logical-core machine with the wasmoon runtime; all use the full 240 s scenario so
// their numbers are directly comparable with each other and with test/baselines/.
const PROFILES = {
  quick: { tiers: [20, 80, 200], seeds: [42, 1, 2] },
  standard: { tiers: [20, 80, 200, 500], seeds: [42, 1, 2, 3, 4] },
  full: { tiers: [20, 80, 200, 500], seeds: [42, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
};

// Worker threads used inside one run. Results do not depend on this (see load-sim.js), only wall time does.
function workersForTier(tier, threadBudget) {
  return Math.max(1, Math.min(8, threadBudget, Math.ceil(tier / 50)));
}

// Rough peak RSS per child (MB) before any child has reported a real figure.
function defaultMemEstimateMb(tier) {
  return Math.round(150 + tier * 5);
}

function parseList(str, what) {
  const out = [];
  for (const part of String(str).split(',')) {
    const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(part);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      if (b < a) throw new Error(`bad ${what} range: ${part}`);
      for (let v = a; v <= b; v++) out.push(v);
    } else if (/^\s*\d+\s*$/.test(part)) {
      out.push(Number(part));
    } else {
      throw new Error(`bad ${what} value: ${part}`);
    }
  }
  return [...new Set(out)];
}

function parseArgs(argv) {
  const opts = {
    tiers: null, seeds: null, profile: null, workers: null, concurrency: null, duration: null, out: null,
    memBudgetMb: null, quiet: false, passthrough: [], help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], inline = null;
    if (a === '--') { opts.passthrough = argv.slice(i + 1); break; }
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    const val = () => {
      if (inline !== null) return inline;
      if (++i >= argv.length) throw new Error(`${a} needs a value`);
      return argv[i];
    };
    if (a === '--tiers' || a === '--tier') opts.tiers = parseList(val(), 'tier');
    else if (a === '--seeds' || a === '--seed') opts.seeds = parseList(val(), 'seed');
    else if (a === '--concurrency' || a === '-j') opts.concurrency = Number(val());
    else if (a === '--profile') opts.profile = val();
    else if (a === '--workers') opts.workers = Number(val());
    else if (a === '--duration') opts.duration = Number(val());
    else if (a === '--out') opts.out = val();
    else if (a === '--mem-budget-mb') opts.memBudgetMb = Number(val());
    else if (a === '--quiet') opts.quiet = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.concurrency !== null && !(opts.concurrency >= 1)) throw new Error('--concurrency must be >= 1');
  if (opts.profile && !PROFILES[opts.profile]) throw new Error(`unknown profile ${opts.profile}; available: ${Object.keys(PROFILES).join(', ')}`);
  if (opts.workers !== null && !(Number.isInteger(opts.workers) && opts.workers >= 1)) throw new Error('--workers must be an integer >= 1');
  const prof = opts.profile ? PROFILES[opts.profile] : { tiers: DEFAULT_TIERS, seeds: [42] };
  if (!opts.tiers) opts.tiers = prof.tiers.slice();
  if (!opts.seeds) opts.seeds = prof.seeds.slice();
  if (opts.seeds.some(s => s <= 0)) throw new Error('seeds must be positive integers');
  return opts;
}

// System-wide CPU utilisation sampler (all logical cores), 0..1.
function cpuSampler(intervalMs = 500) {
  const snap = () => {
    let idle = 0, total = 0;
    for (const c of os.cpus()) {
      for (const k of Object.keys(c.times)) total += c.times[k];
      idle += c.times.idle;
    }
    return { idle, total };
  };
  let prev = snap();
  const first = prev;
  let peak = 0;
  const timer = setInterval(() => {
    const cur = snap();
    const dt = cur.total - prev.total;
    if (dt > 0) peak = Math.max(peak, 1 - (cur.idle - prev.idle) / dt);
    prev = cur;
  }, intervalMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      const cur = snap();
      const dt = cur.total - first.total;
      const mean = dt > 0 ? 1 - (cur.idle - first.idle) / dt : 0;
      return { mean, peak: Math.max(peak, mean) };
    },
  };
}

function runJob(job, opts) {
  return new Promise((resolve) => {
    const args = [LOAD_SIM, '--tier', String(job.tier), '--seed', String(job.seed), '--workers', String(job.workers), '--json'];
    if (opts.duration) args.push('--duration', String(opts.duration));
    args.push(...opts.passthrough);
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', (code) => {
      const wallSec = (Date.now() - t0) / 1000;
      if (code !== 0) return resolve({ job, ok: false, wallSec, error: `exit ${code}: ${err.trim().split('\n').slice(-5).join(' | ')}` });
      try {
        const arr = JSON.parse(out);
        resolve({ job, ok: true, wallSec, result: arr[0] });
      } catch (e) {
        resolve({ job, ok: false, wallSec, error: `bad JSON from child: ${e.message}` });
      }
    });
  });
}

async function runMatrix(opts, log = () => {}) {
  const cores = os.cpus().length;
  const concurrency = opts.concurrency || Math.max(1, cores - 2);
  const memBudgetMb = opts.memBudgetMb || Math.floor((os.freemem() / 1048576) * 0.85);
  const memEst = new Map(); // tier -> MB (max observed, else default)
  const est = (tier) => memEst.get(tier) || defaultMemEstimateMb(tier);

  const jobs = [];
  for (const tier of opts.tiers) {
    for (const seed of opts.seeds) jobs.push({ tier, seed, workers: opts.workers || workersForTier(tier, concurrency) });
  }
  jobs.sort((a, b) => b.tier - a.tier || a.seed - b.seed);

  const pending = jobs.slice();
  const running = new Set();
  const done = [];
  let memInUse = 0, threadsInUse = 0, peakParallel = 0, peakThreads = 0;
  const sampler = cpuSampler();
  const t0 = Date.now();

  log(`run-sims: ${jobs.length} job(s) = tiers [${opts.tiers.join(',')}] x seeds [${opts.seeds.join(',')}] | ` +
      `thread budget ${concurrency} of ${cores} logical cores | memory budget ${memBudgetMb} MB`);

  await new Promise((resolveAll) => {
    const pump = () => {
      while (pending.length && threadsInUse < concurrency) {
        // First pending job (largest first) that fits the thread and memory budgets; always allow one job to run.
        let pick = -1;
        for (let i = 0; i < pending.length; i++) {
          const fits = threadsInUse + pending[i].workers <= concurrency && memInUse + est(pending[i].tier) <= memBudgetMb;
          if (running.size === 0 || fits) { pick = i; break; }
        }
        if (pick < 0) break;
        const job = pending.splice(pick, 1)[0];
        const reserved = est(job.tier);
        memInUse += reserved;
        threadsInUse += job.workers;
        peakThreads = Math.max(peakThreads, threadsInUse);
        const p = runJob(job, opts).then((res) => {
          running.delete(p);
          memInUse -= reserved;
          threadsInUse -= job.workers;
          if (res.ok && res.result.peakRssMb) {
            memEst.set(job.tier, Math.max(memEst.get(job.tier) || 0, Math.round(res.result.peakRssMb * 1.1)));
          }
          done.push(res);
          log(`  [${done.length}/${jobs.length}] tier ${job.tier} seed ${job.seed}: ` +
              (res.ok ? `ok in ${res.wallSec.toFixed(1)}s (conv ${res.result.convergencePct.toFixed(1)}%)` : `FAILED ${res.error}`));
          if (!pending.length && running.size === 0) resolveAll(); else pump();
        });
        running.add(p);
        peakParallel = Math.max(peakParallel, running.size);
      }
      if (!pending.length && running.size === 0) resolveAll();
    };
    pump();
  });

  const cpu = sampler.stop();
  const wallSec = (Date.now() - t0) / 1000;
  const childCpuSec = done.reduce((s, d) => s + (d.ok ? d.result.cpuSec || 0 : 0), 0);
  done.sort((a, b) => a.job.tier - b.job.tier || a.job.seed - b.job.seed);
  return {
    meta: {
      tiers: opts.tiers, seeds: opts.seeds, durationSec: opts.duration || null, passthrough: opts.passthrough,
      profile: opts.profile || null, cores, concurrency, peakParallel, peakThreads, memBudgetMb, wallSec: Number(wallSec.toFixed(1)),
      cpuUtilMean: Number(cpu.mean.toFixed(3)), cpuUtilPeak: Number(cpu.peak.toFixed(3)),
      childCpuSec: Number(childCpuSec.toFixed(1)),
      childCpuCoresAvg: Number((childCpuSec / Math.max(wallSec, 0.001)).toFixed(2)),
      node: process.version, platform: `${os.platform()} ${os.release()}`, cpuModel: os.cpus()[0].model,
    },
    runs: done.filter(d => d.ok).map(d => d.result),
    failures: done.filter(d => !d.ok).map(d => ({ tier: d.job.tier, seed: d.job.seed, error: d.error })),
  };
}

const stat = (vals) => {
  const v = vals.filter(x => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return null;
  return { mean: v.reduce((s, x) => s + x, 0) / v.length, min: Math.min(...v), max: Math.max(...v), n: v.length };
};

// Columns of the summary table: [header, accessor, decimals]
const COLUMNS = [
  ['conv %', r => r.convergencePct, 1],
  ['avg TX B/s', r => r.avgClientTxBps, 1],
  ['peak TX B/s', r => r.maxClientTxBps, 0],
  ['peak RX B/s', r => r.maxClientRxBps, 0],
  ['deliv/s', r => r.avgServerDeliveriesPerSec, 1],
  ['TX pkts', r => r.txPackets, 0],
  ['wall s', r => Number(r.wallSec), 1],
];

function summarize(matrix, columns = COLUMNS) {
  const byTier = new Map();
  for (const r of matrix.runs) {
    if (!byTier.has(r.numPlayers)) byTier.set(r.numPlayers, []);
    byTier.get(r.numPlayers).push(r);
  }
  const rows = [];
  for (const [tier, runs] of [...byTier].sort((a, b) => a[0] - b[0])) {
    const row = { tier, seeds: runs.map(r => r.seed), stats: {} };
    for (const [name, get] of columns) row.stats[name] = stat(runs.map(get));
    rows.push(row);
  }
  return rows;
}

function fmtStat(s, dec) {
  if (!s) return '-';
  const f = (x) => x.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return s.n > 1 ? `${f(s.mean)} [${f(s.min)}..${f(s.max)}]` : f(s.mean);
}

function renderTable(rows, columns = COLUMNS) {
  const header = ['tier', 'seeds', ...columns.map(c => c[0])];
  const body = rows.map(row => [String(row.tier), String(row.seeds.length), ...columns.map(([name, , dec]) => fmtStat(row.stats[name], dec))]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map(b => b[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [line(header), widths.map(w => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

function renderFooter(meta) {
  return `wall ${meta.wallSec}s | system CPU mean ${(meta.cpuUtilMean * 100).toFixed(0)}% peak ${(meta.cpuUtilPeak * 100).toFixed(0)}% ` +
         `of ${meta.cores} logical cores | children used ${meta.childCpuSec}s CPU = ${meta.childCpuCoresAvg} cores avg | ` +
         `peak parallel jobs ${meta.peakParallel} (${meta.peakThreads} threads)`;
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
  if (opts.help) {
    console.log('usage: node test/run-sims.js [--profile quick|standard|full] [--tiers 20,80,200,500] [--seeds 42,1-4] [--concurrency N] [--workers N] [--duration S]\n' +
                '                             [--out file] [--mem-budget-mb N] [--quiet] [-- <load-sim flags>]');
    return;
  }
  const matrix = await runMatrix(opts, opts.quiet ? () => {} : (m) => console.error(m));
  const rows = summarize(matrix);
  matrix.summary = rows;
  console.log('\n' + renderTable(rows) + '\n(mean [min..max] across seeds)\n');
  console.log(renderFooter(matrix.meta));
  for (const f of matrix.failures) console.log(`FAILED tier ${f.tier} seed ${f.seed}: ${f.error}`);
  if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify(matrix, null, 2));
  if (matrix.failures.length) process.exit(1);
}

module.exports = { PROFILES, workersForTier, runMatrix, summarize, renderTable, renderFooter, parseArgs, parseList, COLUMNS };

if (require.main === module) main(process.argv.slice(2));
