'use strict';
// Parallel runner for test/load-sim.js: fans tiers x seeds (x micro-scenario variants) out as separate child
// processes across the available cores, collects each child's JSON and prints summary tables
// (mean and min..max across seeds), scaling exponents and, on request, a budget check.
//
//   node test/run-sims.js                                   tiers 20,80,200,500 x seed 42
//   node test/run-sims.js --profile quick                   dev-loop smoke: tiers 20,80,200 x 3 seeds
//   node test/run-sims.js --profile standard                tiers 20,80,200,500 x 5 seeds
//   node test/run-sims.js --profile full                    tiers 20,80,200,500 x 10 seeds + micro-scenarios
//                                                           (explicit --tiers/--seeds/--duration override a profile)
//   node test/run-sims.js --tiers 20,80 --seeds 42,1-4      seed lists and ranges
//   node test/run-sims.js --micro                           also run the micro-scenarios (one injected event each,
//                                                           paired with a control run) -> per-event network cost
//   node test/run-sims.js --micro post,vote --micro-only    only these events, no ordinary runs
//   node test/run-sims.js --micro-seeds 3                   use only the first N seeds for micro-scenarios
//   node test/run-sims.js --idle-seeds 3                    ... and only the first N of those for the 15-minute idle run
//   node test/run-sims.js --micro-horizon 60                measure every micro event over (T, T+60 s] (default: per event)
//   node test/run-sims.js --check test/budgets/x.json       compare against budgets; exit 1 if any is exceeded
//   node test/run-sims.js --write-budgets f.json            write "no worse than this run" budgets (--margin 0.3)
//   node test/run-sims.js --concurrency 12                  THREAD budget; default: logical cores - 2, also capped by memory
//   node test/run-sims.js --workers 4                       worker threads per run (default: by tier, see workersForTier)
//   node test/run-sims.js --duration 120                    forwarded to load-sim.js
//   node test/run-sims.js --out matrix.json                 write the collected results (+ summaries) as JSON
//   node test/run-sims.js --md table.md                     write the summary tables as markdown
//   node test/run-sims.js -- --some-load-sim-flag           everything after `--` is forwarded to every child
//
// Scheduling: biggest tiers first; every run uses `workers` threads (big tiers are partitioned across worker
// threads inside the run, see load-sim.js --workers); a job starts when enough threads are free AND its
// estimated memory fits in the budget (free RAM at start x 0.85 unless --mem-budget-mb is given). Estimates
// per tier are refined from the peak RSS that finished children report.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const LOAD_SIM = path.join(__dirname, 'load-sim.js');
const DEFAULT_TIERS = [20, 80, 200, 500];

// Wall-time targets on a 24-logical-core machine with the wasmoon runtime; all use the full 240 s scenario so
// their numbers are directly comparable with each other and with test/baselines/.
const PROFILES = {
  quick: { tiers: [20, 80, 200], seeds: [42, 1, 2] },
  standard: { tiers: [20, 80, 200, 500], seeds: [42, 1, 2, 3, 4] },
  // full: micro-scenario events get 5 seeds (their standard error at tiers 200/500 needs it), the 15-minute idle
  // run (the most expensive job) keeps 3
  full: { tiers: [20, 80, 200, 500], seeds: [42, 1, 2, 3, 4, 5, 6, 7, 8, 9], micro: true, microSeeds: 5, idleSeeds: 3 },
};

// Micro-scenario events and the control run each is compared against (mirrors loadsim/world.js MICRO).
const MICRO_EVENTS = {
  post: 'control', reply: 'control', vote: 'control', votechange: 'control-voted', roster: 'control',
  coldlogin: 'control-absent', offline: 'control-absent', syncedlogin: 'control-leave',
};
const MICRO_STANDALONE = ['idle'];
const MICRO_GROUP_MAIN = ['control', 'post', 'reply', 'vote', 'roster', 'control-voted', 'votechange', 'control-leave', 'syncedlogin'];
const MICRO_GROUP_MAIN_A = ['control', 'post', 'reply', 'vote', 'roster'];
const MICRO_GROUP_MAIN_B = ['control-voted', 'votechange', 'control-leave', 'syncedlogin'];
const MICRO_GROUP_ABSENT = ['control-absent', 'coldlogin', 'offline'];
const IDLE_DURATION_SEC = 900;

// Worker threads used inside one run. Results do not depend on this (see load-sim.js), only wall time does.
function workersForTier(tier, threadBudget) {
  return Math.max(1, Math.min(8, threadBudget, Math.ceil(tier / 50)));
}

// Rough commit/peak memory per child (MB) before any child has reported a real figure.
// Accounts for post-Slice-5 696 KB Lua bundle + WASM linear-memory commit (~1.35x RSS on single runs).
function defaultMemEstimateMb(tier, isGroup = false, groupSize = 5) {
  return Math.round(isGroup ? (300 + tier * (3.2 + 1.55 * groupSize)) : (280 + tier * 5.0));
}

function availableMemMb() {
  const physMb = os.freemem() / 1048576;
  if (process.platform !== 'win32') return physMb;
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory',
    ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    const kb = Number(out);
    if (Number.isFinite(kb) && kb > 0) return Math.min(physMb, kb / 1024);
  } catch (_) { /* fall back to physical free RAM */ }
  return physMb;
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
    tiers: null, seeds: null, profile: null, workers: null, concurrency: null, duration: null, out: null, md: null,
    memBudgetMb: null, quiet: false, passthrough: [], help: false,
    micro: null, microOnly: false, microSeeds: null, microHorizon: null, idleSeeds: null, check: [], writeBudgets: null, margin: 0.3,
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
    const optVal = () => { // optional value: only consumed when it does not look like another flag
      if (inline !== null) return inline;
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) return argv[++i];
      return null;
    };
    if (a === '--tiers' || a === '--tier') opts.tiers = parseList(val(), 'tier');
    else if (a === '--seeds' || a === '--seed') opts.seeds = parseList(val(), 'seed');
    else if (a === '--concurrency' || a === '-j') opts.concurrency = Number(val());
    else if (a === '--profile') opts.profile = val();
    else if (a === '--workers') opts.workers = Number(val());
    else if (a === '--duration') opts.duration = Number(val());
    else if (a === '--out') opts.out = val();
    else if (a === '--md') opts.md = val();
    else if (a === '--mem-budget-mb') opts.memBudgetMb = Number(val());
    else if (a === '--micro') { const v = optVal(); opts.micro = v ? v.split(',').map(s => s.trim()) : Object.keys(MICRO_EVENTS).concat(MICRO_STANDALONE); }
    else if (a === '--micro-only') opts.microOnly = true;
    else if (a === '--micro-seeds') opts.microSeeds = Number(val());
    else if (a === '--micro-horizon') opts.microHorizon = Number(val());
    else if (a === '--idle-seeds') opts.idleSeeds = Number(val());
    else if (a === '--check') opts.check.push(...val().split(','));
    else if (a === '--write-budgets') opts.writeBudgets = val();
    else if (a === '--margin') opts.margin = Number(val());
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
  if (!opts.micro && prof.micro) opts.micro = Object.keys(MICRO_EVENTS).concat(MICRO_STANDALONE);
  if (opts.microSeeds === null && prof.microSeeds) opts.microSeeds = prof.microSeeds;
  if (opts.idleSeeds === null && prof.idleSeeds) opts.idleSeeds = prof.idleSeeds;
  if (opts.microOnly && !opts.micro) opts.micro = Object.keys(MICRO_EVENTS).concat(MICRO_STANDALONE);
  if (opts.micro) {
    for (const v of opts.micro) {
      if (!(v in MICRO_EVENTS) && !MICRO_STANDALONE.includes(v)) throw new Error(`unknown micro-scenario ${v}; available: ${Object.keys(MICRO_EVENTS).concat(MICRO_STANDALONE).join(', ')}`);
    }
  }
  if (opts.microHorizon !== null && !(opts.microHorizon > 0)) throw new Error('--micro-horizon must be > 0 seconds');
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
    if (job.microGroup) args.push('--micro-group', job.microGroup.join(','));
    else if (job.micro) args.push('--micro', job.micro);
    const duration = job.duration || opts.duration;
    if (duration) args.push('--duration', String(duration));
    args.push(...opts.passthrough);
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = [];
    let err = '';
    child.stdout.on('data', d => { out.push(d); });
    child.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-10000); });
    child.on('close', (code) => {
      const wallSec = (Date.now() - t0) / 1000;
      if (code !== 0) return resolve({ job, ok: false, wallSec, error: `exit ${code}: ${err.trim().split('\n').slice(-5).join(' | ')}` });
      try {
        const arr = JSON.parse(Buffer.concat(out).toString('utf8'));
        if (job.microGroup) resolve({ job, ok: true, wallSec, results: arr });
        else resolve({ job, ok: true, wallSec, result: arr[0] });
      } catch (e) {
        resolve({ job, ok: false, wallSec, error: `bad JSON from child: ${e.message}` });
      }
    });
  });
}

async function runMatrix(opts, log = () => {}) {
  const cores = os.cpus().length;
  const concurrency = opts.concurrency || cores;
  const memBudgetMb = opts.memBudgetMb || Math.min(17500, Math.floor(availableMemMb() * 0.78));
  const memEst = new Map(); // `${tier}:${g<k>|s}` -> MB (max of observed commit and default)
  const estJob = (job) => {
    const isGroup = !!job.microGroup;
    const key = `${job.tier}:${isGroup ? 'g' + job.microGroup.length : 's'}`;
    return memEst.get(key) || defaultMemEstimateMb(job.tier, isGroup, isGroup ? job.microGroup.length : undefined);
  };

  const rtIdx = opts.passthrough.findIndex(x => x === '--runtime' || x.startsWith('--runtime='));
  const passRt = rtIdx >= 0 ? (opts.passthrough[rtIdx].includes('=') ? opts.passthrough[rtIdx].split('=')[1] : opts.passthrough[rtIdx + 1]) : null;
  const canGroupMicro = passRt !== 'fengari';

  const jobs = [];
  for (const tier of opts.tiers) {
    const workers = opts.workers || workersForTier(tier, concurrency);
    if (!opts.microOnly) for (const seed of opts.seeds) jobs.push({ tier, seed, workers, micro: null });
    if (opts.micro) {
      const variants = new Set();
      for (const v of opts.micro) { variants.add(v); if (MICRO_EVENTS[v]) variants.add(MICRO_EVENTS[v]); }
      const seeds = opts.microSeeds ? opts.seeds.slice(0, opts.microSeeds) : opts.seeds;
      // the idle network is observed for 15 minutes so that "after a 10-minute settle" can be measured
      const idleSeeds = opts.idleSeeds ? seeds.slice(0, opts.idleSeeds) : seeds;
      const groupedSet = new Set();
      const candidateGroups = canGroupMicro
        ? (tier >= 500 ? [MICRO_GROUP_MAIN_A, MICRO_GROUP_MAIN_B, MICRO_GROUP_ABSENT] : [MICRO_GROUP_MAIN, MICRO_GROUP_ABSENT])
        : [];
      const activeGroups = candidateGroups.map(g => g.filter(v => variants.has(v))).filter(g => g.length >= 2);
      for (const g of activeGroups) for (const v of g) groupedSet.add(v);
      for (const seed of seeds) {
        for (const g of activeGroups) jobs.push({ tier, seed, workers: 1, micro: null, microGroup: g });
        for (const v of variants) {
          if (groupedSet.has(v)) continue;
          if (v === 'idle' && !idleSeeds.includes(seed)) continue;
          jobs.push({ tier, seed, workers, micro: v, duration: v === 'idle' ? IDLE_DURATION_SEC : undefined });
        }
      }
    }
  }
  const jobWork = (j) => j.tier * (j.microGroup ? (2.0 + 0.6 * j.microGroup.length) : j.micro === 'idle' ? 2.5 : 1.0);
  jobs.sort((a, b) => jobWork(b) - jobWork(a) || b.tier - a.tier || a.seed - b.seed);

  const pending = jobs.slice();
  const running = new Set();
  const done = [];
  let memInUse = 0, threadsInUse = 0, peakParallel = 0, peakThreads = 0;
  const sampler = cpuSampler();
  const t0 = Date.now();

  log(`run-sims: ${jobs.length} job(s) = tiers [${opts.tiers.join(',')}] x seeds [${opts.seeds.join(',')}]` +
      (opts.micro ? ` + micro-scenarios [${opts.micro.join(',')}]` : '') +
      ` | thread budget ${concurrency} of ${cores} logical cores | memory budget ${memBudgetMb} MB`);

  await new Promise((resolveAll) => {
    const pump = () => {
      while (pending.length && threadsInUse < concurrency) {
        // First pending job (heaviest first) that fits the thread and memory budgets; always allow one job to run.
        const freeThreads = Math.max(1, concurrency - threadsInUse);
        const headLocked = pending[0].tier >= 500 && !!pending[0].microGroup && (memInUse + estJob(pending[0]) > memBudgetMb);
        let pick = -1;
        for (let i = 0; i < pending.length; i++) {
          const pj = pending[i];
          if (headLocked && estJob(pj) > 800) continue;
          const minThreads = opts.workers || 1;
          const fits = threadsInUse + minThreads <= concurrency && memInUse + estJob(pj) <= memBudgetMb;
          if (running.size === 0 || fits) { pick = i; break; }
        }
        if (pick < 0) break;
        const job = pending.splice(pick, 1)[0];
        if (!opts.workers) {
          const maxByMem = Math.max(1, Math.floor(memBudgetMb / Math.max(200, estJob(job))));
          const activeSlots = Math.max(1, Math.min(maxByMem, pending.length + 1));
          const maxW = workersForTier(job.tier, freeThreads);
          if (job.microGroup) {
            job.workers = 1;
          } else if (job.micro === 'idle' && job.tier >= 200) {
            job.workers = Math.max(1, Math.min(4, maxW, Math.floor(freeThreads / Math.min(4, activeSlots)) || 1));
          } else if (job.tier >= 500 || pending.length < freeThreads) {
            job.workers = Math.max(1, Math.min(4, maxW, freeThreads, Math.round(concurrency / activeSlots)));
          } else {
            job.workers = 1;
          }
        }
        const reserved = estJob(job);
        memInUse += reserved;
        threadsInUse += job.workers;
        peakThreads = Math.max(peakThreads, threadsInUse);
        const p = runJob(job, opts).then((res) => {
          running.delete(p);
          memInUse -= reserved;
          threadsInUse -= job.workers;
          if (res.ok) {
            const list = res.results || [res.result];
            const maxRss = list.reduce((mx, r) => Math.max(mx, r.peakRssMb || 0), 0);
            if (maxRss) {
              const isGroup = !!job.microGroup;
              const key = `${job.tier}:${isGroup ? 'g' + job.microGroup.length : 's'}`;
              const floorEst = defaultMemEstimateMb(job.tier, isGroup, isGroup ? job.microGroup.length : undefined);
              const commitEst = Math.round(maxRss * (isGroup ? 1.08 : 1.35));
              memEst.set(key, Math.max(floorEst, memEst.get(key) || 0, commitEst));
            }
          }
          done.push(res);
          const tag = job.microGroup ? ` micro-group(${job.microGroup.length})` : (job.micro ? ` micro ${job.micro}` : '');
          const conv = res.ok ? (res.results ? `conv ${res.results[0].convergencePct.toFixed(1)}%` : `conv ${res.result.convergencePct.toFixed(1)}%`) : '';
          log(`  [${done.length}/${jobs.length}] tier ${job.tier} seed ${job.seed}${tag}: ` +
              (res.ok ? `ok in ${res.wallSec.toFixed(1)}s (${conv})` : `FAILED ${res.error}`));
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
  const childCpuSec = done.reduce((s, d) => {
    if (!d.ok) return s;
    if (d.results) return s + (d.results[0] && d.results[0].groupCpuSec != null ? d.results[0].groupCpuSec : d.results.reduce((a, r) => a + (r.cpuSec || 0), 0));
    return s + (d.result.cpuSec || 0);
  }, 0);
  done.sort((a, b) => a.job.tier - b.job.tier || a.job.seed - b.job.seed);
  const ok = done.filter(d => d.ok);
  return {
    meta: {
      profile: opts.profile || null, tiers: opts.tiers, seeds: opts.seeds, durationSec: opts.duration || null,
      passthrough: opts.passthrough, micro: opts.micro || null,
      microSeeds: opts.micro ? (opts.microSeeds ? opts.seeds.slice(0, opts.microSeeds) : opts.seeds) : null,
      microHorizonSec: opts.micro ? (opts.microHorizon || MICRO_HORIZON_SEC) : null,
      cores, concurrency, peakParallel, peakThreads, memBudgetMb, wallSec: Number(wallSec.toFixed(1)),
      cpuUtilMean: Number(cpu.mean.toFixed(3)), cpuUtilPeak: Number(cpu.peak.toFixed(3)),
      childCpuSec: Number(childCpuSec.toFixed(1)),
      childCpuCoresAvg: Number((childCpuSec / Math.max(wallSec, 0.001)).toFixed(2)),
      node: process.version, platform: `${os.platform()} ${os.release()}`, cpuModel: os.cpus()[0].model,
    },
    runs: ok.filter(d => !d.job.micro && !d.job.microGroup).map(d => d.result),
    microRuns: ok.filter(d => d.job.micro || d.job.microGroup).flatMap(d => d.results || [d.result]),
    failures: done.filter(d => !d.ok).flatMap(d => d.job.microGroup
      ? d.job.microGroup.map(v => ({ tier: d.job.tier, seed: d.job.seed, micro: v, error: d.error }))
      : [{ tier: d.job.tier, seed: d.job.seed, micro: d.job.micro, error: d.error }]),
  };
}

const stat = (vals) => {
  const v = vals.filter(x => typeof x === 'number' && Number.isFinite(x));
  if (!v.length) return null;
  const n = v.length, mean = v.reduce((s, x) => s + x, 0) / n;
  // se = standard error of the mean (sample standard deviation / sqrt(n)); null for a single sample
  const se = n > 1 ? Math.sqrt(v.reduce((s, x) => s + (x - mean) * (x - mean), 0) / (n - 1) / n) : null;
  return { mean, min: Math.min(...v), max: Math.max(...v), n, se };
};

// One-sided 95% Student-t quantile by degrees of freedom: a mean is "above noise" when mean > t * se.
const T95 = [null, 6.314, 2.920, 2.353, 2.132, 2.015, 1.943, 1.895, 1.860, 1.833, 1.812, 1.796, 1.782, 1.771, 1.761, 1.753];
const t95 = (n) => (n < 2 ? null : (T95[n - 1] || 1.645 + 2.4 / (n - 1)));
// 'positive' | 'negative' (below 0 beyond noise) | 'noise' (indistinguishable from 0) | 'unknown' (one seed)
function significance(s) {
  if (!s) return 'unknown';
  if (s.n < 2 || s.se === null) return 'unknown';
  if (s.se === 0) return s.mean > 0 ? 'positive' : s.mean < 0 ? 'negative' : 'noise';
  const t = t95(s.n);
  return s.mean > t * s.se ? 'positive' : s.mean < -t * s.se ? 'negative' : 'noise';
}

function getPath(obj, p) {
  let cur = obj;
  for (const key of p.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

// Columns of the summary tables: [header, accessor, decimals]
const COLUMNS = [
  ['posts %', r => r.convergencePct, 1],
  ['avg TX B/s', r => r.avgClientTxBps, 1],
  ['peak TX B/s', r => r.maxClientTxBps, 0],
  ['peak RX B/s', r => r.maxClientRxBps, 0],
  ['deliv/s', r => r.avgServerDeliveriesPerSec, 1],
  ['TX pkts', r => r.txPackets, 0],
  ['wall s', r => Number(r.wallSec), 1],
];
const COLUMNS_CONV = [
  ['posts %', r => r.convergence.postsPct, 1],
  ['replies %', r => r.convergence.repliesPct, 1],
  ['votes %', r => r.convergence.votesPct, 1],
  ['author certs %', r => r.convergence.authorCertsPct, 1],
  ['all certs %', r => r.convergence.certsPct, 1],
  ['has all %', r => r.convergence.playersWithEverythingPct, 1],
  ['digests', r => r.convergence.digest.distinct, 0],
  ['largest digest grp %', r => r.convergence.digest.largestGroupPct, 1],
  ['post->90% s (p50)', r => r.propagation.posts.to90pct.p50, 1],
  ['cold catch-up s (p50)', r => r.coldJoiners.catchUpAllSec.p50, 1],
];
const COLUMNS_LOAD = [
  ['TX B/s p50', r => r.perClient.txBytesPerSec.avg.p50, 1],
  ['TX B/s p99', r => r.perClient.txBytesPerSec.avg.p99, 1],
  ['TX msg/s p99', r => r.perClient.txMsgsPerSec.avg.p99, 2],
  ['RX B/s p99', r => r.perClient.rxBytesPerSec.avg.p99, 0],
  ['RX msg/s p99', r => r.perClient.rxMsgsPerSec.avg.p99, 2],
  ['steady B/s/client', r => r.steadyState.avgClientTxBps, 1],
  ['steady msg/s/client', r => r.steadyState.avgClientTxMsgsPerSec, 3],
  ['throttle hits', r => r.throttlesHit, 0],
  ['whisper->offline', r => r.whisper.toOfflinePackets, 0],
];
const COLUMNS_AMP = [
  ['post redund.', r => getPath(r, 'amplification.redundancy.posts.redundancyFactor.mean'), 2],
  ['reply redund.', r => getPath(r, 'amplification.redundancy.replies.redundancyFactor.mean'), 2],
  ['vote redund.', r => getPath(r, 'amplification.redundancy.votes.redundancyFactor.mean'), 2],
  ['cert redund.', r => getPath(r, 'amplification.redundancy.certs.redundancyFactor.mean'), 2],
  ['max redund.', r => Math.max(...['posts', 'replies', 'votes', 'certs'].map(k => getPath(r, `amplification.redundancy.${k}.redundancyFactor.max`) || 0)), 2],
  ['tx per post', r => getPath(r, 'amplification.redundancy.posts.transmissionsPerItem.mean'), 0],
  ['dup rx %', r => 100 * r.amplification.duplicates.duplicateRatio, 1],
  ['wire B / content B', r => r.amplification.overhead.wireBytesPerContentByte, 0],
  ['K per E', r => r.amplification.overhead.certFramesPerEnvelopeFrame, 2],
  ['control bytes %', r => 100 * r.amplification.overhead.controlShareOfBytes, 1],
  ['max fan-out', r => r.amplification.fanOut.maxDirectFanOut, 0],
];

function summarize(runs, columns = COLUMNS) {
  const byTier = new Map();
  for (const r of runs) {
    if (!byTier.has(r.numPlayers)) byTier.set(r.numPlayers, []);
    byTier.get(r.numPlayers).push(r);
  }
  const rows = [];
  for (const [tier, list] of [...byTier].sort((a, b) => a[0] - b[0])) {
    const row = { tier, seeds: list.map(r => r.seed), stats: {} };
    for (const [name, get] of columns) row.stats[name] = stat(list.map(r => { try { return get(r); } catch (e) { return undefined; } }));
    rows.push(row);
  }
  return rows;
}

function fmtStat(s, dec) {
  if (!s) return '-';
  const f = (x) => x.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return s.n > 1 ? `${f(s.mean)} [${f(s.min)}..${f(s.max)}]` : f(s.mean);
}

function tableCells(rows, columns) {
  const header = ['tier', 'seeds', ...columns.map(c => c[0])];
  const body = rows.map(row => [String(row.tier), String(row.seeds.length), ...columns.map(([name, , dec]) => fmtStat(row.stats[name], dec))]);
  return { header, body };
}

function renderCells({ header, body }, markdown) {
  if (markdown) {
    return [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...body.map(b => `| ${b.join(' | ')} |`)].join('\n');
  }
  const widths = header.map((h, i) => Math.max(h.length, ...body.map(b => b[i].length)));
  const line = (cells) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ');
  return [line(header), widths.map(w => '-'.repeat(w)).join('  '), ...body.map(line)].join('\n');
}

function renderTable(rows, columns = COLUMNS, markdown = false) {
  return renderCells(tableCells(rows, columns), markdown);
}

// ---- micro-scenarios: per-event network cost = test run minus its control run (same tier and seed) --------
// The difference is taken over the window (T, T + horizon] after the injection at T, not over the whole run:
// the twins are bit-identical before T (checked), but after T the event changes the random draws of every client
// it reaches, and that background divergence grows with time and network size. A window that ends once the
// event's own traffic has died down keeps the event and drops most of the drift. Default horizons (measured from
// the 5 s series at tiers 200/500, see test/README.md): 30 s for events that propagate one item or one handshake
// (a post reaches everybody within ~25 s at tier 500, after that only drift accumulates), 75 s for the events that
// catch a cold client up (its catch-up runs ~70 s at tiers 200 and 500; `offline` drops at T + 12 s but the peers
// keep serving it). Both fit in the 96 s left after T = 0.6 x 240 s. --micro-horizon S sets one horizon for all.
// Seeds are combined as mean +- standard error.
const MICRO_HORIZON_SEC = {
  post: 30, reply: 30, vote: 30, votechange: 30, roster: 30, syncedlogin: 30,
  coldlogin: 75, offline: 75,
};
const microHorizonFor = (event, override) => (override ? override : MICRO_HORIZON_SEC[event]);
const MICRO_FIELDS = ['frames', 'bytes', 'deliveries', 'deliveredBytes'];
const MICRO_WHOLE_RUN = {
  frames: r => r.txPackets, bytes: r => r.txBytes, deliveries: r => r.serverDeliveries,
  deliveredBytes: r => r.avgServerBytesPerSec * r.durationSec,
};

// Traffic of one run in the window (T, T + horizon]; null when the run has no post-injection series (old JSON).
function microWindow(r, horizon) {
  const a = r.micro && r.micro.after;
  if (!a) return null;
  const bins = Math.min(a.frames.length, Math.ceil(horizon / a.binSec - 1e-9));
  const out = { horizonSec: bins * a.binSec };
  for (const f of MICRO_FIELDS) { let s = 0; for (let k = 0; k < bins; k++) s += a[f][k]; out[f] = s; }
  return out;
}

// Idle traffic after a 10-minute settle: frames per client per 5 minutes in [600 s, end) and its trend
// (last 150 s over the first 150 s after the settle; <= 1 means non-increasing).
function idleSettled(tr, n) {
  const from = Math.floor(600 / tr.binSec);
  const bins = tr.framesPerSec.slice(from);
  if (bins.length < 2) return {};
  const avg = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const half = Math.max(1, Math.floor(bins.length / 2));
  const head = avg(bins.slice(0, half)), tail = avg(bins.slice(bins.length - half));
  return {
    after10MinFramesPerClientPer5Min: 300 * avg(bins) / n,
    after10MinTrend: head > 0 ? tail / head : (tail > 0 ? Infinity : 0),
  };
}

function microSummary(microRuns, horizonOverride = null) {
  const key = (r) => `${r.numPlayers}:${r.seed}:${r.micro.variant}`;
  const byKey = new Map(microRuns.map(r => [key(r), r]));
  const out = {}; // tier -> event -> { field: stat, ..., samples, signal: { field: significance } }
  for (const r of microRuns) {
    const v = r.micro.variant;
    const tier = r.numPlayers;
    const t = out[tier] || (out[tier] = {});
    if (MICRO_STANDALONE.includes(v)) {
      const e = t[v] || (t[v] = { samples: [] });
      const tr = r.amplification.trafficOverTime;
      e.samples.push({
        seed: r.seed,
        framesPerSec: r.txPackets / r.durationSec,
        framesPerClientPerSec: r.txPackets / r.durationSec / tier,
        framesPerClientPer5Min: 300 * r.txPackets / r.durationSec / tier,
        bytesPerClientPerSec: r.avgClientTxBps,
        lastThirdFramesPerClientPer5Min: 300 * tr.lastThirdFramesPerClientPerSec,
        lastOverFirst: tr.lastOverFirst,
        ...idleSettled(tr, tier),
        digestsDistinct: r.convergence.digest.distinct,
      });
      continue;
    }
    const ctlName = MICRO_EVENTS[v];
    if (!ctlName) continue;
    const ctl = byKey.get(`${tier}:${r.seed}:${ctlName}`);
    if (!ctl) continue;
    const e = t[v] || (t[v] = { control: ctlName, samples: [], warnings: [] });
    const s = { seed: r.seed };
    const horizon = microHorizonFor(v, horizonOverride);
    const wr = microWindow(r, horizon), wc = microWindow(ctl, horizon);
    if (wr && wc) {
      e.horizonSec = wr.horizonSec;
      for (const f of MICRO_FIELDS) s[f] = wr[f] - wc[f];
      const b = r.micro.before, bc = ctl.micro.before;
      if (b && bc && MICRO_FIELDS.some(f => b[f] !== bc[f])) {
        e.warnings.push(`seed ${r.seed}: test and control differ BEFORE the injection (frames ${b.frames} vs ${bc.frames}) - the twins are not identical`);
      }
    } else {
      e.horizonSec = null; // no series: fall back to whole-run totals
      for (const f of MICRO_FIELDS) s[f] = MICRO_WHOLE_RUN[f](r) - MICRO_WHOLE_RUN[f](ctl);
    }
    // whole-run difference, kept for comparison with older baselines
    s.framesWholeRun = MICRO_WHOLE_RUN.frames(r) - MICRO_WHOLE_RUN.frames(ctl);
    const online = r.convergence.players;
    s.framesPerOnlineNode = s.frames / Math.max(1, online - 1);
    s.bytesPerOnlineNode = s.bytes / Math.max(1, online - 1);
    if (v === 'coldlogin' || v === 'offline') {
      const items = ctl.convergence.items.posts + ctl.convergence.items.replies + ctl.convergence.items.votes;
      s.missingItems = items;
      s.framesPerMissingItem = items ? s.frames / items : null;
      s.servedByPeers = getPath(r, 'micro.servedByPeers');
      s.whispersToOffline = r.whisper.toOfflinePackets - ctl.whisper.toOfflinePackets;
    }
    e.samples.push(s);
  }
  for (const tier of Object.keys(out)) {
    for (const ev of Object.keys(out[tier])) {
      const e = out[tier][ev];
      const fields = new Set();
      for (const s of e.samples) for (const k of Object.keys(s)) if (k !== 'seed') fields.add(k);
      for (const f of fields) e[f] = stat(e.samples.map(s => s[f]));
      e.seeds = e.samples.length;
      if (e.control) {
        e.signal = {};
        // derived per-node / per-item fields are the windowed frames or bytes scaled by a positive count
        for (const f of MICRO_FIELDS) e.signal[f] = significance(e[f]);
        e.signal.framesPerOnlineNode = e.signal.framesPerMissingItem = e.signal.frames;
        e.signal.bytesPerOnlineNode = e.signal.bytes;
        if (e.signal.frames === 'negative') e.warnings.push(`frames induced ${fmtPm(e.frames, 0)} is negative beyond noise`);
      }
    }
  }
  return out;
}

// Warnings for micro deltas: twins that differ before the injection, deltas negative beyond noise.
function microWarnings(micro) {
  const out = [];
  for (const tier of Object.keys(micro).map(Number).sort((a, b) => a - b)) {
    for (const ev of Object.keys(micro[tier])) for (const w of micro[tier][ev].warnings || []) out.push(`micro ${ev} @${tier}: ${w}`);
  }
  return out;
}

// mean +- standard error [min..max]
function fmtPm(s, dec) {
  if (!s) return '-';
  const f = (x) => x.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return s.n > 1 ? `${f(s.mean)} ± ${f(s.se)} [${f(s.min)}..${f(s.max)}]` : f(s.mean);
}
const SIGNAL_MARK = { positive: '', noise: ' (noise)', negative: ' (NEGATIVE)', unknown: ' (1 seed)' };

function renderMicro(micro, markdown) {
  const lines = [];
  const events = Object.keys(MICRO_EVENTS);
  const header = ['tier', 'event', 'seeds', 'window', 'frames induced', 'bytes induced', 'deliveries induced', 'frames / online node', 'whole-run frames', 'notes'];
  const body = [];
  const mark = (e, f) => SIGNAL_MARK[(e.signal && e.signal[f]) || 'unknown'];
  for (const tier of Object.keys(micro).map(Number).sort((a, b) => a - b)) {
    for (const ev of events) {
      const e = micro[tier][ev];
      if (!e) continue;
      let notes = '';
      if (e.framesPerMissingItem) {
        notes = `${fmtStat(e.framesPerMissingItem, 1)} frames/missing item, served by ${fmtStat(e.servedByPeers, 1)} peers` +
          (e.whispersToOffline && e.whispersToOffline.max > 0 ? `, ${fmtStat(e.whispersToOffline, 0)} whispers to the offline player` : '');
      }
      body.push([String(tier), ev, String(e.seeds), e.horizonSec ? `${e.horizonSec} s` : 'whole run',
        fmtPm(e.frames, 0) + mark(e, 'frames'), fmtPm(e.bytes, 0) + mark(e, 'bytes'), fmtPm(e.deliveries, 0) + mark(e, 'deliveries'),
        fmtStat(e.framesPerOnlineNode, 2), fmtPm(e.framesWholeRun, 0), notes]);
    }
  }
  if (body.length) {
    lines.push(renderCells({ header, body }, markdown));
    lines.push((markdown ? '\n' : '') + 'mean ± standard error [min..max] across seeds, test minus control over (T, T + window]; ' +
      '(noise) = not distinguishable from 0 (one-sided 95% t-test), (NEGATIVE) = below 0 beyond noise; whole-run frames = the old whole-run difference');
  }
  const idleBody = [];
  for (const tier of Object.keys(micro).map(Number).sort((a, b) => a - b)) {
    const e = micro[tier].idle;
    if (!e) continue;
    idleBody.push([String(tier), String(e.seeds), fmtStat(e.framesPerSec, 2), fmtStat(e.framesPerClientPer5Min, 1), fmtStat(e.after10MinFramesPerClientPer5Min, 1), fmtStat(e.after10MinTrend, 2),
                   fmtStat(e.bytesPerClientPerSec, 1), fmtStat(e.lastOverFirst, 2), fmtStat(e.digestsDistinct, 0)]);
  }
  if (idleBody.length) {
    lines.push('');
    lines.push(renderCells({ header: ['tier', 'seeds', 'idle frames/s (network)', 'frames/client/5 min', '... after 10 min settle', 'trend after settle', 'B/s/client', 'last third / first third', 'distinct digests at end'], body: idleBody }, markdown));
  }
  return lines.join('\n');
}

// ---- scaling: least-squares exponent of metric ~ N^k across tiers ---------------------------------------
const SCALING = [
  // [name, kind, accessor]   kind: perClient (should be ~flat) | perEvent (should be <= ~linear) | network
  ['avg TX B/s per client', 'perClient', (t) => t.run('avgClientTxBps')],
  ['avg TX msg/s per client', 'perClient', (t) => t.runFn(r => r.txPackets / r.durationSec / r.numPlayers)],
  ['p99 RX B/s per client', 'perClient', (t) => t.run('perClient.rxBytesPerSec.avg.p99')],
  ['steady-state TX B/s per client', 'perClient', (t) => t.run('steadyState.avgClientTxBps')],
  ['idle frames per client per second', 'perClient', (t) => t.micro('idle', 'framesPerClientPerSec')],
  ['server deliveries/s (network)', 'network', (t) => t.run('avgServerDeliveriesPerSec')],
  ['frames per post (redundancy tx/item)', 'perEvent', (t) => t.run('amplification.redundancy.posts.transmissionsPerItem.mean')],
  ['frames induced by one post', 'perEvent', (t) => t.micro('post', 'frames')],
  ['frames induced by one reply', 'perEvent', (t) => t.micro('reply', 'frames')],
  ['frames induced by one vote', 'perEvent', (t) => t.micro('vote', 'frames')],
  ['frames induced by one cold login', 'perEvent', (t) => t.micro('coldlogin', 'frames')],
  ['frames induced by one synced login', 'perEvent', (t) => t.micro('syncedlogin', 'frames')],
];
// perClient load should be ~flat in N, the cost of one event at most ~linear in the number of interested
// nodes, network totals at most ~quadratic (N senders x N receivers).
const SCALING_LIMIT = { perClient: 0.15, perEvent: 1.15, network: 2.15 };

function scalingSummary(runs, micro) {
  const tiers = [...new Set(runs.map(r => r.numPlayers).concat(Object.keys(micro).map(Number)))].sort((a, b) => a - b);
  const out = [];
  for (const [name, kind, get] of SCALING) {
    const pts = [];
    for (const tier of tiers) {
      const list = runs.filter(r => r.numPlayers === tier);
      const src = {
        run: (p) => { const s = stat(list.map(r => getPath(r, p))); return s ? s.mean : undefined; },
        runFn: (fn) => { const s = stat(list.map(fn)); return s ? s.mean : undefined; },
        micro: (ev, field) => { const e = micro[tier] && micro[tier][ev]; return e && e[field] ? e[field].mean : undefined; },
      };
      const y = get(src);
      if (typeof y === 'number' && y > 0) pts.push([tier, y]);
    }
    if (pts.length < 3) { out.push({ name, kind, points: pts, exponent: null, limit: SCALING_LIMIT[kind], flagged: false, note: 'needs >= 3 tiers with positive values' }); continue; }
    const xs = pts.map(p => Math.log(p[0])), ys = pts.map(p => Math.log(p[1]));
    const mx = xs.reduce((s, x) => s + x, 0) / xs.length, my = ys.reduce((s, y) => s + y, 0) / ys.length;
    let sxy = 0, sxx = 0;
    for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
    const k = sxy / sxx;
    out.push({ name, kind, points: pts, exponent: Number(k.toFixed(3)), limit: SCALING_LIMIT[kind], flagged: k > SCALING_LIMIT[kind] });
  }
  return out;
}

function renderScaling(scaling, markdown) {
  const header = ['metric ~ N^k', 'kind', 'k', 'limit', 'verdict', 'tier means'];
  const body = scaling.map(s => [s.name, s.kind, s.exponent === null ? '-' : s.exponent.toFixed(2), s.limit === undefined ? '-' : String(s.limit),
    s.exponent === null ? 'n/a' : (s.flagged ? 'SUPERLINEAR' : 'ok'), s.points.map(p => `${p[0]}: ${p[1] >= 100 ? p[1].toFixed(0) : p[1].toFixed(2)}`).join(', ')]);
  return renderCells({ header, body }, markdown);
}

// ---- budgets ----------------------------------------------------------------------------------------------
// File: { name, kind, description, budgets: [ { id, metric, tiers?: [..]|"all", max?|min?, agg?: "mean"|"max"|"min",
//                                               hard?: bool, rationale?: string, source?: string } ] }
// metric: a dot path into a run result ("convergence.postsPct"), "micro:<event>.<field>" for a micro-scenario
// statistic, or "scaling:<name>" for a scaling exponent. agg says how the seeds of a tier are combined before the
// comparison (default mean; hard gates use the worst seed).
function measureBudget(b, matrix, tier) {
  if (b.metric.startsWith('scaling:')) {
    const s = matrix.scaling.find(x => x.name === b.metric.slice(8));
    return s && s.exponent !== null ? s.exponent : undefined;
  }
  const agg = b.agg || (b.hard ? (b.max !== undefined ? 'max' : 'min') : 'mean');
  let s;
  if (b.metric.startsWith('micro:')) {
    const [ev, field] = b.metric.slice(6).split('.');
    const e = matrix.micro[tier] && matrix.micro[tier][ev];
    s = e && e[field];
  } else {
    s = stat(matrix.runs.filter(r => r.numPlayers === tier).map(r => getPath(r, b.metric)));
  }
  return s ? s[agg] : undefined;
}

function checkBudgets(file, matrix) {
  const spec = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  const tiersHave = [...new Set(matrix.runs.map(r => r.numPlayers).concat(Object.keys(matrix.micro).map(Number)))].sort((a, b) => a - b);
  const rows = [];
  // Limits derived from the active client-limits profile: { "maxFromProfile": { "value": "throttlePerSec", "factor": 0.25 } }
  const any = matrix.runs[0] || matrix.microRuns[0];
  const profileValues = any ? any.clientLimits.profileValues : {};
  for (const raw of spec.budgets) {
    const b = { ...raw };
    if (b.maxFromProfile) {
      const base = profileValues[b.maxFromProfile.value];
      if (typeof base !== 'number') continue;
      b.max = Number((base * b.maxFromProfile.factor).toPrecision(6));
    }
    const tiers = b.metric.startsWith('scaling:') ? [null] : (!b.tiers || b.tiers === 'all' ? tiersHave : b.tiers.filter(t => tiersHave.includes(t)));
    for (const tier of tiers) {
      const value = measureBudget(b, matrix, tier);
      let verdict;
      if (value === undefined || value === null || Number.isNaN(value)) verdict = 'SKIP';
      else if (b.max !== undefined && value > b.max) verdict = 'FAIL';
      else if (b.min !== undefined && value < b.min) verdict = 'FAIL';
      else verdict = 'pass';
      // a micro-scenario delta that is not statistically above 0 passes a max budget vacuously: say so
      let noise = false;
      if (isMicroDelta(b.metric) && tier !== null) {
        const [ev, field] = b.metric.slice(6).split('.');
        const e = matrix.micro[tier] && matrix.micro[tier][ev];
        noise = !!(e && e.signal && e.signal[field] && e.signal[field] !== 'positive');
      }
      rows.push({ id: b.id || b.metric, metric: b.metric, tier, limit: b.max !== undefined ? `<= ${b.max}` : `>= ${b.min}`, value, verdict, hard: !!b.hard, noise, rationale: b.rationale || '' });
    }
  }
  return { file, name: spec.name || path.basename(file), kind: spec.kind || 'budget', rows,
           failed: rows.filter(r => r.verdict === 'FAIL').length, skipped: rows.filter(r => r.verdict === 'SKIP').length };
}

function renderCheck(chk, markdown) {
  const header = ['verdict', 'budget', 'tier', 'limit', 'measured', 'gate'];
  const f = (v) => (v === undefined || v === null || Number.isNaN(v) ? 'not measured' : (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(3)));
  const body = chk.rows.map(r => [r.verdict, r.id, r.tier === null ? 'all' : String(r.tier), r.limit, f(r.value) + (r.noise ? ' (noise)' : ''), r.hard ? 'hard' : '']);
  const passed = chk.rows.length - chk.failed - chk.skipped;
  return `Budget check: ${chk.name} [${chk.kind}] - ${passed} pass, ${chk.failed} FAIL, ${chk.skipped} not measured\n` + (markdown ? '\n' : '') + renderCells({ header, body }, markdown);
}

// "No worse than this run": every guarded metric may degrade by `margin` (relative) plus a small absolute slack.
const GUARDED = [
  // [metric, direction, absolute slack]
  ['convergence.postsPct', 'min', 1], ['convergence.repliesPct', 'min', 1], ['convergence.votesPct', 'min', 1],
  ['convergence.authorCertsPct', 'min', 1], ['convergence.digest.largestGroupPct', 'min', 1],
  ['avgClientTxBps', 'max', 2], ['maxClientTxBps', 'max', 50], ['maxClientRxBps', 'max', 200],
  ['perClient.txBytesPerSec.avg.p99', 'max', 5], ['perClient.txMsgsPerSec.avg.p99', 'max', 0.05],
  ['perClient.rxBytesPerSec.avg.p99', 'max', 20], ['avgServerDeliveriesPerSec', 'max', 2], ['txPackets', 'max', 50],
  ['steadyState.avgClientTxBps', 'max', 2], ['throttlesHit', 'max', 20], ['whisper.toOfflinePackets', 'max', 5],
  ['amplification.redundancy.posts.redundancyFactor.mean', 'max', 0.1], ['amplification.redundancy.replies.redundancyFactor.mean', 'max', 0.1],
  ['amplification.redundancy.votes.redundancyFactor.mean', 'max', 0.1], ['amplification.redundancy.certs.redundancyFactor.mean', 'max', 0.1],
  ['amplification.redundancy.posts.transmissionsPerItem.mean', 'max', 5],
  ['amplification.duplicates.duplicateRatio', 'max', 0.03], ['amplification.overhead.wireBytesPerContentByte', 'max', 20],
  ['amplification.fanOut.maxDirectFanOut', 'max', 5], ['propagation.posts.to90pct.p50', 'max', 5],
  ['coldJoiners.catchUpAllSec.p50', 'max', 5],
  // micro-scenario deltas (windowed, see MICRO_HORIZON_SEC); their noise is handled with the standard error
  ['micro:post.frames', 'max', 10], ['micro:reply.frames', 'max', 10], ['micro:vote.frames', 'max', 10],
  ['micro:votechange.frames', 'max', 10], ['micro:coldlogin.frames', 'max', 10], ['micro:offline.frames', 'max', 10],
  ['micro:syncedlogin.frames', 'max', 10], ['micro:idle.framesPerClientPer5Min', 'max', 2],
];

// Micro-scenario deltas: limit = mean + max(MICRO_REL x mean, MICRO_SE_K x se) + slack. A later check compares a
// new mean (same seeds) against this, so the difference of the two means has a standard error of about
// sqrt(2) x se; 4 se is ~2.8 of those. Deltas not statistically above 0 get no limit at all (see notGuarded).
const MICRO_REL = 0.5, MICRO_SE_K = 4;
const isMicroDelta = (metric) => metric.startsWith('micro:') && !metric.startsWith('micro:idle');

function regressionBudgets(matrix, margin, warn = () => {}) {
  const tiers = [...new Set(matrix.runs.map(r => r.numPlayers).concat(Object.keys(matrix.micro).map(Number)))].sort((a, b) => a - b);
  const budgets = [], notGuarded = [];
  for (const [metric, dir, slack] of GUARDED) {
    for (const tier of tiers) {
      const value = measureBudget({ metric, agg: 'mean' }, matrix, tier);
      if (value === undefined || value === null || Number.isNaN(value)) continue;
      const id = `${metric} @${tier}`;
      let lim;
      if (isMicroDelta(metric)) {
        const [ev, field] = metric.slice(6).split('.');
        const e = matrix.micro[tier][ev], st = e[field];
        const signal = (e.signal && e.signal[field]) || significance(st);
        if (signal !== 'positive') {
          // never derive a limit from a value that is not statistically above 0: it would collapse to the slack
          const why = `${signal === 'negative' ? 'negative beyond noise' : signal === 'unknown' ? 'one seed, no standard error' : 'not distinguishable from 0'}: ${fmtPm(st, 1)} over ${st.n} seeds`;
          notGuarded.push({ id, metric, tier, reason: why, mean: Number(st.mean.toPrecision(5)), se: st.se === null ? null : Number(st.se.toPrecision(3)), seeds: st.n });
          warn(`regression guard: ${id} not guarded (${why})`);
          continue;
        }
        lim = st.mean + Math.max(MICRO_REL * st.mean, MICRO_SE_K * st.se) + slack;
        budgets.push({ id, metric, tiers: [tier], max: Number(lim.toPrecision(4)), agg: 'mean', measured: Number(value.toPrecision(5)),
                       se: Number(st.se.toPrecision(3)), seeds: st.n, horizonSec: e.horizonSec });
        continue;
      }
      if (dir === 'max' && value < 0) {
        notGuarded.push({ id, metric, tier, reason: `negative mean ${value}`, mean: value });
        warn(`regression guard: ${id} not guarded (negative mean ${value})`);
        continue;
      }
      // the steady-state window is too noisy for a 30% guard (+-70% between seeds at tier 20): it gets 150%
      const rel = metric.startsWith('steadyState.') ? Math.max(margin, 1.5) : margin;
      lim = dir === 'max' ? value * (1 + rel) + slack : Math.max(0, value * (1 - rel) - slack);
      budgets.push({ id, metric, tiers: [tier], [dir]: Number(lim.toPrecision(4)), agg: 'mean', measured: Number(value.toPrecision(5)) });
    }
  }
  return {
    name: 'regression guard',
    kind: 'regression-guard',
    description: `"No worse than today": generated by run-sims.js --write-budgets from a measured matrix (mean across seeds) with a ` +
      `${Math.round(margin * 100)}% relative margin plus a small absolute slack per metric to stay above the seed noise ` +
      '(the noisy steady-state window gets 150%). Micro-scenario costs (test minus control over a window after the injection) get ' +
      `mean + max(${MICRO_REL * 100}% of the mean, ${MICRO_SE_K} standard errors) + slack, and no limit at all where the cost is not statistically ` +
      'above 0 (listed under notGuarded). These are NOT targets - they record current behaviour, including its weaknesses, and only catch regressions. ' +
      'Tighten or replace them as the protocol improves.',
    generatedFrom: { tiers: matrix.meta.tiers, seeds: matrix.meta.seeds, microSeeds: matrix.meta.microSeeds || null,
                     microHorizonSec: matrix.meta.microHorizonSec || null, passthrough: matrix.meta.passthrough, margin },
    budgets,
    notGuarded,
  };
}

function renderFooter(meta) {
  return `wall ${meta.wallSec}s | system CPU mean ${(meta.cpuUtilMean * 100).toFixed(0)}% peak ${(meta.cpuUtilPeak * 100).toFixed(0)}% ` +
         `of ${meta.cores} logical cores | children used ${meta.childCpuSec}s CPU = ${meta.childCpuCoresAvg} cores avg | ` +
         `peak parallel jobs ${meta.peakParallel} (${meta.peakThreads} threads)`;
}

function renderAll(matrix, markdown) {
  const out = [];
  const h = (t) => out.push(markdown ? `\n### ${t}\n` : `\n== ${t} ==`);
  if (matrix.runs.length) {
    const sets = [['Headline (legacy fields)', COLUMNS], ['Convergence at end of run', COLUMNS_CONV], ['Per-client load', COLUMNS_LOAD], ['Amplification', COLUMNS_AMP]];
    for (const [title, cols] of sets) { h(title); out.push(renderTable(summarize(matrix.runs, cols), cols, markdown)); }
    out.push(markdown ? '\nmean [min..max] across seeds' : '(mean [min..max] across seeds)');
  }
  if (Object.keys(matrix.micro).length) { h('Per-event network cost (micro-scenarios: run with the event minus its control run)'); out.push(renderMicro(matrix.micro, markdown)); }
  if (matrix.scaling.some(s => s.exponent !== null)) { h('Scaling with the number of players N'); out.push(renderScaling(matrix.scaling, markdown)); }
  return out.join('\n');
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
    console.log('usage: node test/run-sims.js [--profile quick|standard|full] [--tiers 20,80,200,500] [--seeds 42,1-4]\n' +
                '                             [--micro [events]] [--micro-only] [--micro-seeds N] [--idle-seeds N] [--micro-horizon S] [--check budgets.json] [--write-budgets file] [--margin 0.3]\n' +
                '                             [--concurrency N] [--workers N] [--duration S] [--out file] [--md file] [--mem-budget-mb N] [--quiet] [-- <load-sim flags>]');
    return;
  }
  const matrix = await runMatrix(opts, opts.quiet ? () => {} : (m) => console.error(m));
  matrix.micro = microSummary(matrix.microRuns, opts.microHorizon);
  matrix.scaling = scalingSummary(matrix.runs, matrix.micro);
  matrix.summary = summarize(matrix.runs);
  console.log(renderAll(matrix, false));
  console.log('\n' + renderFooter(matrix.meta));
  const anyRun = matrix.runs[0] || matrix.microRuns[0];
  if (anyRun && anyRun.clientLimits.unverified.length) {
    console.log(`\nWARNING: client-limits profile "${anyRun.clientLimits.profile}" has ${anyRun.clientLimits.unverified.length} value(s) not verified in game:`);
    for (const u of anyRun.clientLimits.unverified) console.log(`  ${u}`);
  }
  const microWarn = microWarnings(matrix.micro);
  if (microWarn.length) { console.log(''); for (const w of microWarn) console.log(`WARNING: ${w}`); }
  for (const f of matrix.failures) console.log(`FAILED tier ${f.tier} seed ${f.seed}${f.micro ? ' micro ' + f.micro : ''}: ${f.error}`);

  let budgetFailures = 0;
  matrix.checks = [];
  for (const file of opts.check) {
    const chk = checkBudgets(file, matrix);
    matrix.checks.push(chk);
    budgetFailures += chk.failed;
    console.log('\n' + renderCheck(chk, false));
  }
  if (opts.writeBudgets) {
    fs.writeFileSync(path.resolve(opts.writeBudgets), JSON.stringify(regressionBudgets(matrix, opts.margin, (m) => console.log('WARNING: ' + m)), null, 2) + '\n');
    console.log(`\nwrote regression-guard budgets to ${opts.writeBudgets}`);
  }
  if (opts.out) fs.writeFileSync(path.resolve(opts.out), JSON.stringify(matrix, null, 2));
  if (opts.md) {
    const md = [renderAll(matrix, true), '', renderFooter(matrix.meta), ...matrix.checks.map(c => '\n' + renderCheck(c, true))].join('\n');
    fs.writeFileSync(path.resolve(opts.md), md + '\n');
  }
  if (matrix.failures.length || budgetFailures) process.exit(1);
}

module.exports = {
  PROFILES, MICRO_EVENTS, MICRO_HORIZON_SEC, workersForTier, defaultMemEstimateMb, microWarnings, significance, runMatrix, summarize, microSummary, scalingSummary, checkBudgets, regressionBudgets,
  renderTable, renderAll, renderFooter, renderCheck, parseArgs, parseList, COLUMNS,
};

if (require.main === module) main(process.argv.slice(2));
