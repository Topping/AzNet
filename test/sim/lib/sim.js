'use strict';
// Wires World + Metrics + (Lua | Abstract) engine + optional Trace and runs the clock.

const { World } = require('./world');
const { Metrics } = require('./metrics');

function pickEngine(sc, world) {
  if (sc.engine !== 'auto') return sc.engine;
  return world.nAdopters <= sc.luaMaxAdopters ? 'lua' : 'abstract';
}

function runSim(sc, opts = {}) {
  const t0 = Date.now();
  const world = new World(sc);
  const metrics = new Metrics(world, sc);
  const { ClientLimits } = require('./limits');
  const limits = new ClientLimits(world, sc);
  metrics.limits = limits;
  opts = { ...opts, limits };
  const cpu0 = process.cpuUsage();
  const engineName = pickEngine(sc, world);
  let engine;
  if (engineName === 'lua') {
    const { LuaEngine } = require('./engine-lua');
    engine = new LuaEngine(world, metrics, sc, opts);
  } else {
    const { AbstractEngine } = require('./engine-abstract');
    engine = new AbstractEngine(world, metrics, sc, opts);
  }
  let trace = null;
  if (opts.trace) {
    const { Trace } = require('./trace');
    trace = new Trace(world, metrics, sc, engineName);
    metrics.trace = trace;
  }

  world.hooks = {
    preseed: (list) => engine.preseed(list),
    login: (i, cold, t) => { metrics.onLogin(i, cold, t); if (trace) trace.onSession(i, 1, t); engine.onLogin(i, cold, t); },
    logout: (i, t) => { metrics.onLogout(i, t); if (trace) trace.onSession(i, 0, t); engine.onLogout(i, t); },
    move: trace ? (i, c, t) => trace.onMove(i, c, t) : null,
    roster: (i) => engine.onRoster(i),
    friendOnline: (i, who) => engine.onFriendOnline(i, who),
    combat: (i, on) => engine.onCombat(i, on),
    groupFormed: trace ? (g, t) => trace.onGroup(g, t, 1) : null,
    groupChanged: trace ? (g, t) => trace.onGroup(g, t, 2) : null,
    groupEnded: trace ? (g, t) => trace.onGroup(g, t, 0) : null,
    has: (i, item) => engine.has(i, item),
    publish: (a, actor, target, t) => {
      const item = engine.publish(a, actor, target, t);
      if (trace && item >= 0) trace.onPublish(actor, item, t);
      return item;
    },
  };

  const setupSec = (Date.now() - t0) / 1000;
  const t1 = Date.now();
  world.start();
  const dt = sc.step, steps = Math.round(sc.duration / dt);
  const progressEvery = opts.progress ? Math.max(1, Math.floor(steps / 20)) : 0;
  let t = 0;
  for (let k = 1; k <= steps; k++) {
    t = k * dt;
    world.advance(t);
    engine.step(t, dt);
    metrics.clock(t, engine);
    if (progressEvery && k % progressEvery === 0) {
      process.stderr.write(`\r  ${Math.round(100 * k / steps)}%  t=${t.toFixed(0)}s  wall=${((Date.now() - t1) / 1000).toFixed(1)}s   `);
    }
  }
  if (progressEvery) process.stderr.write('\r' + ' '.repeat(50) + '\r');
  const runSec = (Date.now() - t1) / 1000;
  const summary = metrics.finalize(t, engine, {
    engine: engineName,
    wallSec: Math.round((setupSec + runSec) * 100) / 100,
    engineStats: engine.stats(),
  });
  summary.timing = {
    setupSec: Math.round(setupSec * 100) / 100, runSec: Math.round(runSec * 100) / 100,
    simSecPerWallSec: Math.round(sc.duration / Math.max(1e-3, runSec)),
    peakRssMB: Math.round(process.memoryUsage().rss / 1048576),
    cpuSec: Math.round((process.cpuUsage(cpu0).user + process.cpuUsage(cpu0).system) / 1e4) / 100,
  };
  if (engineName === 'lua') summary.timing.luaWorkers = 1;
  const budgets = require('./budgets');
  summary.shared = budgets.sharedMetrics(summary);
  summary.budgets = budgets.score(summary, limits.p);
  return { summary, series: metrics.series, trace: trace ? trace.build(summary) : null, world, metrics, engine };
}

// Same as runSim, but prepares the Lua runtime first (wasmoon instances are created asynchronously).
// scenario.luaRuntime / AZNET_LUA_RUNTIME choose it: 'wasmoon' (default when installed) or 'fengari'.
// Lua runs with more than one worker (scenario.luaWorkers, opts.workers; see lib/lua-par.js) go to
// the multi-threaded engine, which gives the same summary as this in-process one.
async function runSimAsync(sc, opts = {}) {
  const nAd = Math.max(2, Math.min(sc.players, Math.round(sc.adoption.rate * sc.players)));
  const engine = sc.engine !== 'auto' ? sc.engine : (nAd <= sc.luaMaxAdopters ? 'lua' : 'abstract');
  if (engine === 'lua' && !opts.runtime) {
    const { luaWorkerCount, runSimParallel } = require('./lua-par');
    const workers = opts.workers || luaWorkerCount(sc, nAd);
    if (workers > 1 || process.env.AZNET_LUA_THREADED) return runSimParallel(sc, { ...opts, workers });
    const { createRuntime, defaultRuntimeName } = require('./lua-host');
    opts = { ...opts, runtime: await createRuntime(sc.luaRuntime || defaultRuntimeName(), nAd) };
  }
  return runSim(sc, opts);
}

module.exports = { runSim, runSimAsync, pickEngine };
