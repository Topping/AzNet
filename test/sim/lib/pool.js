'use strict';
// Runs many independent simulations as parallel worker processes. Each task is one
// `run.js ... --json --quiet` child, so results are exactly what a single run would give
// (same seed => same summary), just produced concurrently.

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const RUN_JS = path.join(__dirname, '..', 'run.js');

function overridesToArgv(set) {
  const out = [];
  for (const [k, v] of Object.entries(set || {})) {
    out.push('--set', `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return out;
}

// Default concurrency: leave two cores for the OS and keep the estimated memory within 80% of free RAM.
function autoJobs(nTasks, memPerJobMB = 1200) {
  const byCpu = Math.max(1, os.cpus().length - 2);
  const byMem = Math.max(1, Math.floor(os.freemem() * 0.8 / (memPerJobMB * 1048576)));
  return Math.max(1, Math.min(nTasks, byCpu, byMem));
}

// tasks: [{ scenario, set, addonDir, label, heapMB }]. Resolves to [{ task, summary | error }] in task order.
function runMany(tasks, opts = {}) {
  const defMem = opts.memPerJobMB || 1200;
  const jobs = Math.max(1, Math.min(tasks.length, opts.jobs || Math.max(1, os.cpus().length - 2)));
  // Memory-aware admission: a task starts only if its estimated footprint fits in what is left of
  // 80% of the RAM that was free at the start (a single oversized task still runs, alone).
  const memBudget = opts.memBudgetMB || os.freemem() * 0.8 / 1048576;
  // Core budget per child: a real-Lua run spreads over worker threads (lib/lua-par.js), so concurrent
  // children share the cores instead of each sizing itself for the whole machine.
  const cores = Number(process.env.AZNET_SIM_CORES) || os.cpus().length;
  const coresPerJob = Math.max(1, Math.floor(cores / jobs));
  const t0 = Date.now();
  const results = new Array(tasks.length);
  const waiting = tasks.map((_, i) => i);
  let running = 0, done = 0, memInUse = 0;
  return new Promise((resolve) => {
    const launch = () => {
      for (;;) {
        if (running >= jobs || !waiting.length) return;
        const pos = waiting.findIndex(i => running === 0 || memInUse + (tasks[i].memMB || defMem) <= memBudget);
        if (pos < 0) return;
        const idx = waiting.splice(pos, 1)[0], task = tasks[idx];
        const mem = task.memMB || defMem;
        memInUse += mem;
        const argv = [...process.execArgv];
        if (task.heapMB) argv.push(`--max-old-space-size=${task.heapMB}`);
        argv.push(RUN_JS, '--scenario', task.scenario, '--json', '--quiet', ...overridesToArgv(task.set), ...(task.extraArgs || []));
        if (task.addonDir) argv.push('--addon-dir', task.addonDir);
        const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AZNET_SIM_CORES: String(coresPerJob) } });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        running++;
        child.on('close', (code) => {
          running--; done++; memInUse -= mem;
          try { results[idx] = { task, summary: JSON.parse(out) }; }
          catch (_) { results[idx] = { task, error: (err || out || `exit ${code}`).trim().split('\n').slice(-3).join(' | ') }; }
          if (opts.onDone) opts.onDone(results[idx], done, tasks.length);
          if (done === tasks.length) {
            const wallSec = (Date.now() - t0) / 1000;
            let cpuSec = 0;
            for (const r of results) if (r.summary && r.summary.timing) cpuSec += r.summary.timing.cpuSec || 0;
            resolve({ results, pool: { jobs, tasks: tasks.length, wallSec: Math.round(wallSec * 10) / 10, cpuSec: Math.round(cpuSec * 10) / 10, avgCoresBusy: Math.round(cpuSec / Math.max(0.01, wallSec) * 10) / 10, logicalCores: os.cpus().length } });
          } else launch();
        });
      }
    };
    launch();
  });
}

function poolLine(p) {
  return `${p.tasks} run(s) on ${p.jobs} worker process(es): ${p.wallSec}s wall, ${p.cpuSec}s CPU, ${p.avgCoresBusy} of ${p.logicalCores} logical cores busy on average`;
}

module.exports = { runMany, autoJobs, overridesToArgv, poolLine };
