'use strict';
// Runs many independent simulations as parallel worker processes. Each task is one
// `run.js ... --json --quiet` child, so results are exactly what a single run would give
// (same seed => same summary), just produced concurrently.

const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const RUN_JS = path.join(__dirname, '..', 'run.js');
const LUA_WORKER_MB = 115;
const DEFAULT_MAX_COMMIT_MB = 17500;

let cachedAvailMB = null;
function availableMemMB() {
  if (cachedAvailMB !== null) return cachedAvailMB;
  const physMB = os.freemem() / 1048576;
  if (process.platform !== 'win32') { cachedAvailMB = physMB; return cachedAvailMB; }
  try {
    const out = execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      '(Get-CimInstance Win32_OperatingSystem).FreeVirtualMemory',
    ], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    const kb = Number(out);
    if (Number.isFinite(kb) && kb > 0) { cachedAvailMB = Math.min(physMB, kb / 1024); return cachedAvailMB; }
  } catch (_) { /* fall back to physical free RAM */ }
  cachedAvailMB = physMB;
  return cachedAvailMB;
}

function defaultMemBudgetMB() {
  return Math.min(DEFAULT_MAX_COMMIT_MB, Math.floor(availableMemMB() * 0.78));
}

function overridesToArgv(set) {
  const out = [];
  for (const [k, v] of Object.entries(set || {})) {
    out.push('--set', `${k}=${v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  }
  return out;
}

// Default concurrency: use all logical cores and keep estimated commit within safe budget.
function autoJobs(nTasks, memPerJobMB = 1200) {
  const byCpu = Math.max(1, os.cpus().length);
  const byMem = Math.max(1, Math.floor(defaultMemBudgetMB() / memPerJobMB));
  return Math.max(1, Math.min(nTasks, byCpu, byMem));
}

function isLuaTask(task) {
  return task.isLua != null ? Boolean(task.isLua) : Boolean(task.set && task.set.engine === 'lua');
}

// tasks: [{ scenario, set, addonDir, label, heapMB, isLua, adopters, estWork }].
// Dynamic thread + memory LPT scheduler: runs heaviest tasks first, allocates 1 thread to abstract
// tasks and scales Lua worker threads dynamically across free cores so all cores stay busy.
function runMany(tasks, opts = {}) {
  const defMem = opts.memPerJobMB || 1200;
  const totalCores = Math.max(1, opts.jobs || Number(process.env.AZNET_SIM_CORES) || os.cpus().length);
  const memBudget = opts.memBudgetMB || defaultMemBudgetMB();
  const t0 = Date.now();
  const results = new Array(tasks.length);
  if (!tasks.length) {
    return Promise.resolve({ results, pool: { jobs: 0, tasks: 0, wallSec: 0, cpuSec: 0, avgCoresBusy: 0, logicalCores: os.cpus().length } });
  }
  const waiting = tasks.map((_, i) => i).sort((a, b) => (tasks[b].estWork || 0) - (tasks[a].estWork || 0));
  let running = 0, done = 0, memInUse = 0, threadsInUse = 0, peakParallel = 0;

  const minTaskMem = (t) => (t.memMB || defMem) + (isLuaTask(t) ? LUA_WORKER_MB : 0);

  const chooseThreads = (task, baseMem, freeCores) => {
    if (!isLuaTask(task)) return 1;
    if (task.set && task.set.luaWorkers != null) return Math.max(1, Math.min(freeCores, Number(task.set.luaWorkers)));
    const adopters = task.adopters || 200;
    const maxByMem = running === 0
      ? totalCores
      : Math.max(1, Math.floor((memBudget - memInUse - baseMem) / LUA_WORKER_MB));
    const maxUseful = Math.max(1, Math.min(totalCores, maxByMem, Math.floor(adopters / 48)));
    if (maxUseful <= 1 || freeCores <= 1) return 1;
    const myWork = task.estWork || 1;
    let remLuaWork = myWork, remAbs = 0, projMem = memInUse + baseMem + LUA_WORKER_MB;
    for (const wi of waiting) {
      const wt = tasks[wi];
      const wm = minTaskMem(wt);
      if (projMem + wm > memBudget) continue;
      projMem += wm;
      if (isLuaTask(wt)) remLuaWork += (wt.estWork || 1);
      else remAbs++;
    }
    const luaCores = Math.max(1, freeCores - Math.min(remAbs, Math.max(0, freeCores - 1)));
    const target = Math.max(1, Math.round(luaCores * (myWork / remLuaWork)));
    let chosen = Math.max(1, Math.min(maxUseful, freeCores, target));
    const cap = Math.min(maxUseful, freeCores);
    if (chosen < cap) {
      const memAfter = memInUse + baseMem + chosen * LUA_WORKER_MB;
      const anotherFits = waiting.some(wi => memAfter + minTaskMem(tasks[wi]) <= memBudget);
      if (!anotherFits) chosen = cap;
    }
    return chosen;
  };

  return new Promise((resolve) => {
    const launch = () => {
      for (;;) {
        const freeCores = Math.max(0, totalCores - threadsInUse);
        if (!waiting.length || (running > 0 && freeCores < 1)) return;
        const pos = waiting.findIndex(i => running === 0 || memInUse + minTaskMem(tasks[i]) <= memBudget);
        if (pos < 0) return;
        const idx = waiting.splice(pos, 1)[0], task = tasks[idx];
        const baseMem = task.memMB || defMem;
        const isLua = isLuaTask(task);
        const needThreads = Math.max(1, chooseThreads(task, baseMem, Math.max(1, freeCores)));
        const reservedMem = baseMem + (isLua ? needThreads * LUA_WORKER_MB : 0);
        memInUse += reservedMem;
        threadsInUse += needThreads;
        const argv = [...process.execArgv];
        if (task.heapMB) argv.push(`--max-old-space-size=${task.heapMB}`);
        argv.push(RUN_JS, '--scenario', task.scenario, '--json', '--quiet', ...overridesToArgv(task.set), ...(task.extraArgs || []));
        if (task.addonDir) argv.push('--addon-dir', task.addonDir);
        const childEnv = { ...process.env, AZNET_SIM_CORES: String(needThreads) };
        if (isLua && !(task.set && task.set.luaWorkers != null)) childEnv.AZNET_LUA_WORKERS = String(needThreads);
        const child = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv, windowsHide: true });
        let out = '', err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        running++;
        if (running > peakParallel) peakParallel = running;
        child.on('close', (code) => {
          running--; done++; memInUse -= reservedMem; threadsInUse -= needThreads;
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

module.exports = { runMany, autoJobs, overridesToArgv, poolLine, LUA_WORKER_MB, defaultMemBudgetMB };
