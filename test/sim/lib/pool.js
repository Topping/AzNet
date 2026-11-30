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

// Default concurrency: use all logical cores and keep estimated memory within 85% of free RAM.
function autoJobs(nTasks, memPerJobMB = 1200) {
  const byCpu = Math.max(1, os.cpus().length);
  const byMem = Math.max(1, Math.floor(os.freemem() * 0.85 / (memPerJobMB * 1048576)));
  return Math.max(1, Math.min(nTasks, byCpu, byMem));
}

// tasks: [{ scenario, set, addonDir, label, heapMB, isLua, adopters, estWork }].
// Dynamic thread + memory LPT scheduler: runs heaviest tasks first, allocates 1 thread to abstract
// tasks and scales Lua worker threads dynamically across free cores so all cores stay busy.
function runMany(tasks, opts = {}) {
  const defMem = opts.memPerJobMB || 1200;
  const totalCores = Math.max(1, opts.jobs || Number(process.env.AZNET_SIM_CORES) || os.cpus().length);
  const memBudget = opts.memBudgetMB || os.freemem() * 0.85 / 1048576;
  const t0 = Date.now();
  const results = new Array(tasks.length);
  if (!tasks.length) {
    return Promise.resolve({ results, pool: { jobs: 0, tasks: 0, wallSec: 0, cpuSec: 0, avgCoresBusy: 0, logicalCores: os.cpus().length } });
  }
  const waiting = tasks.map((_, i) => i).sort((a, b) => (tasks[b].estWork || 0) - (tasks[a].estWork || 0));
  let running = 0, done = 0, memInUse = 0, threadsInUse = 0, peakParallel = 0;

  const chooseThreads = (task, mem, freeCores) => {
    const isLua = task.isLua != null ? task.isLua : (task.set && task.set.engine === 'lua');
    if (!isLua) return 1;
    const adopters = task.adopters || 200;
    const maxUseful = Math.max(1, Math.min(totalCores, Math.floor(adopters / 48)));
    if (maxUseful <= 1 || freeCores <= 1) return 1;
    const myWork = task.estWork || 1;
    let remLuaWork = myWork, remAbs = 0, projMem = memInUse + mem;
    for (const wi of waiting) {
      const wt = tasks[wi];
      const wm = wt.memMB || defMem;
      if (projMem + wm > memBudget) continue;
      projMem += wm;
      const wLua = wt.isLua != null ? wt.isLua : (wt.set && wt.set.engine === 'lua');
      if (wLua) remLuaWork += (wt.estWork || 1);
      else remAbs++;
    }
    const luaCores = Math.max(1, freeCores - Math.min(remAbs, Math.max(0, freeCores - 1)));
    const target = Math.max(1, Math.round(luaCores * (myWork / remLuaWork)));
    return Math.max(1, Math.min(maxUseful, freeCores, target));
  };

  return new Promise((resolve) => {
    const launch = () => {
      for (;;) {
        const freeCores = Math.max(0, totalCores - threadsInUse);
        if (!waiting.length || (running > 0 && freeCores < 1)) return;
        const pos = waiting.findIndex(i => running === 0 || memInUse + (tasks[i].memMB || defMem) <= memBudget);
        if (pos < 0) return;
        const idx = waiting.splice(pos, 1)[0], task = tasks[idx];
        const mem = task.memMB || defMem;
        const needThreads = Math.max(1, chooseThreads(task, mem, Math.max(1, freeCores)));
        memInUse += mem;
        threadsInUse += needThreads;
        const argv = [...process.execArgv];
        if (task.heapMB) argv.push(`--max-old-space-size=${task.heapMB}`);
        argv.push(RUN_JS, '--scenario', task.scenario, '--json', '--quiet', ...overridesToArgv(task.set), ...(task.extraArgs || []));
        if (task.addonDir) argv.push('--addon-dir', task.addonDir);
        const childEnv = { ...process.env, AZNET_SIM_CORES: String(needThreads) };
        const isLua = task.isLua != null ? task.isLua : (task.set && task.set.engine === 'lua');
        if (isLua && !(task.set && task.set.luaWorkers != null)) childEnv.AZNET_LUA_WORKERS = String(needThreads);
        const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        running++;
        if (running > peakParallel) peakParallel = running;
        child.on('close', (code) => {
          running--; done++; memInUse -= mem; threadsInUse -= needThreads;
          try { results[idx] = { task, summary: JSON.parse(out) }; }
          catch (_) {
            const lines = (err || out || `exit ${code}`).trim().split(/\r?\n/).filter(Boolean);
            const msg = lines.length <= 4 ? lines : [...lines.slice(0, 2), '...', ...lines.slice(-2)];
            results[idx] = { task, error: msg.join(' | ') };
          }
          if (opts.onDone) opts.onDone(results[idx], done, tasks.length);
          if (done === tasks.length) {
            const wallSec = (Date.now() - t0) / 1000;
            let cpuSec = 0;
            for (const r of results) if (r.summary && r.summary.timing) cpuSec += r.summary.timing.cpuSec || 0;
            resolve({ results, pool: { jobs: peakParallel, tasks: tasks.length, wallSec: Math.round(wallSec * 10) / 10, cpuSec: Math.round(cpuSec * 10) / 10, avgCoresBusy: Math.round(cpuSec / Math.max(0.01, wallSec) * 10) / 10, logicalCores: os.cpus().length } });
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
