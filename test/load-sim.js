'use strict';
// Discrete-Event Load & Server-Capacity Simulator for AzNet
// Runs the REAL unmodified AzNet Lua modules (Base, Store, Wire, Sync; Crypto is stubbed with host-native
// primitives of identical wire size unless real crypto is requested) for N concurrent simulated players:
// N = 20 (Small), 80 (Medium), 200 (Large), 500 (Huge).
//
// Measures BOTH client safety AND Blizzard server impact:
//   1. Peak single-client TX bytes/sec (must stay well below WoW's ~2,000-4,000 B/s disconnect kick)
//   2. Peak single-client RX bytes/sec & packets/sec (detects "thundering herd" whisper implosions)
//   3. Total server packet deliveries/sec (1 GUILD msg to 150 members = 150 server deliveries)
//   4. Convergence % (how completely posts propagate across guilds & factions)
//
// Layout: test/loadsim/world.js (topology + activity schedule), partition.js (VMs, step phases, metrics),
// runtime-*.js (Lua runtime adapters), lua-shims.js (WoW API shims injected into each VM).

const fs = require('node:fs');
const path = require('node:path');

const harness = require('./harness-env');
const { SCENARIOS } = require('./loadsim/scenarios');
const { buildWorld, isOnlineAt, MICRO, microVariantConfig } = require('./loadsim/world');
const { Partition, DT } = require('./loadsim/partition');
const { buildResult } = require('./loadsim/report');
const LIMIT_PROFILES = require('./loadsim/client-limits.json');

const LUA_SOURCES = harness.AZNET_FILES.map(f => ({ name: '@AzNet/' + f, code: harness.readAddonFile(f) }));

// 'auto' = wasmoon (real Lua 5.4 in WebAssembly, ~5x faster) when the devDependency is installed, else fengari.
function resolveRuntime(kind) {
  if (kind && kind !== 'auto') return kind;
  try {
    require.resolve('wasmoon');
    return 'wasmoon';
  } catch (e) {
    if (!resolveRuntime.warned) {
      resolveRuntime.warned = true;
      console.error('load-sim: wasmoon is not installed (run `npm install`); falling back to the slower fengari runtime. ' +
                    'Results of the two runtimes are statistically equivalent but not identical.');
    }
    return 'fengari';
  }
}

async function createRuntime(kind) {
  if (kind === 'fengari') return require('./loadsim/runtime-fengari').create(harness.fengari);
  if (kind === 'wasmoon') return require('./loadsim/runtime-wasmoon').create();
  throw new Error(`unknown runtime: ${kind}`);
}

// In-process partition (default, --workers 1): same interface as workerPart, no threads.
function localPart(part) {
  const snaps = new Map();
  return {
    step(inbound, end) { part.beginStep(inbound); return end ? part.endStep() : null; },
    exec(idx, code, ord, cause) { return part.exec(idx, code, ord, cause); },
    end() { return part.endStep(); },
    finish(publishedIds) { return part.finish(publishedIds); },
    snap(id) { snaps.set(id, part.snapshot()); },
    restore(id) { part.restore(snaps.get(id)); },
    dropSnap(id) { snaps.delete(id); },
    setTimes(idx, joinAt, leaveAt, rejoinAt) { const p = part.players[idx]; p.joinAt = joinAt; p.leaveAt = leaveAt; p.rejoinAt = rejoinAt; },
    close() {},
  };
}

// Partition hosted in a worker thread (see loadsim/worker.js for the protocol).
function workerPart(cfg, opts, partIndex, partCount) {
  const { Worker } = require('node:worker_threads');
  return new Promise((resolveReady, rejectReady) => {
    const w = new Worker(path.join(__dirname, 'loadsim', 'worker.js'), { workerData: { cfg, opts, partIndex, partCount } });
    let pending = { resolve: () => resolveReady(api), reject: rejectReady };
    const settle = (err, msg) => {
      const p = pending;
      pending = null;
      if (!p) { if (err) throw err; return; }
      if (err) p.reject(err); else p.resolve(msg);
    };
    w.on('message', (msg) => settle(msg.error ? new Error(`worker ${partIndex}: ${msg.error}`) : null, msg));
    w.on('error', (e) => settle(e));
    const call = (msg) => new Promise((resolve, reject) => { pending = { resolve, reject }; w.postMessage(msg); });
    const api = {
      step: (inbound, end) => call({ cmd: 'step', inbound, end }).then(m => m.out),
      exec: (idx, code, ord, cause) => call({ cmd: 'exec', idx, code, ord, cause }).then(m => m.result),
      end: () => call({ cmd: 'end' }).then(m => m.out),
      finish: (publishedIds) => call({ cmd: 'finish', finishArgs: publishedIds }).then(m => m.fin),
      snap: (id) => call({ cmd: 'snap', id }),
      restore: (id) => call({ cmd: 'restore', id }),
      dropSnap: (id) => call({ cmd: 'dropSnap', id }),
      setTimes: (idx, joinAt, leaveAt, rejoinAt) => call({ cmd: 'setTimes', idx, joinAt, leaveAt, rejoinAt }),
      close: () => w.terminate(),
    };
  });
}

// Sum `src` into `dst`: numbers add, typed arrays add element-wise, plain arrays concatenate, objects recurse.
// Every metric a partition produces is additive, so partitions merge by summation.
function mergeAdditive(dst, src) {
  for (const k of Object.keys(src)) {
    const v = src[k];
    if (typeof v === 'number') dst[k] = (dst[k] || 0) + v;
    else if (ArrayBuffer.isView(v)) {
      if (!dst[k]) dst[k] = new v.constructor(v.length);
      const d = dst[k];
      for (let i = 0; i < v.length; i++) d[i] += v[i];
    }
    else if (Array.isArray(v)) { if (!dst[k]) dst[k] = []; for (let i = 0; i < v.length; i++) dst[k].push(v[i]); }
    else if (v && typeof v === 'object') { if (!dst[k]) dst[k] = {}; mergeAdditive(dst[k], v); }
  }
  return dst;
}

// The Lua code of one scheduled user action. Returns '' when the action cannot run (nothing to reply to).
// Micro-scenario events name their target explicitly and draw nothing from the rng.
function eventCode(ev, actor, rng, publishedIds) {
  if (ev.micro && ev.kind !== 'post') {
    const targetId = publishedIds[ev.target];
    if (!targetId) return '';
    if (ev.kind === 'reply') {
      return `AzNet.PublishReply({ app = "scrolls", root = ${JSON.stringify(targetId)}, parent = ${JSON.stringify(targetId)},
                body = ${JSON.stringify(`Reply from ${actor.name}: count me in!`)} })`;
    }
    if (ev.kind === 'vote') return `AzNet.Vote(${JSON.stringify(targetId)}, ${ev.val})`;
    return '';
  }
  if (ev.kind === 'post') {
    const boards = ['tavern', 'drama', 'market', 'raids', 'lore'];
    const board = boards[ev.idx % boards.length];
    return `
          local post = AzNet.PublishPost({
            app = "scrolls",
            board = ${JSON.stringify(board)},
            title = ${JSON.stringify(`Scroll #${ev.idx + 1} from ${actor.name} in ${actor.zone}`)},
            body = ${JSON.stringify(`Looking for group or trading crafted gear in ${actor.zone}! Drop a comment below if interested.`)},
          })
          return post and post.id or ""
        `;
  }
  if (ev.kind === 'reply' && publishedIds.length > 0) {
    const rootId = publishedIds[Math.floor(rng() * publishedIds.length)];
    return `
          AzNet.PublishReply({
            app = "scrolls",
            root = ${JSON.stringify(rootId)},
            parent = ${JSON.stringify(rootId)},
            body = ${JSON.stringify(`Reply #${ev.idx + 1} from ${actor.name}: count me in!`)},
          })
        `;
  }
  if (ev.kind === 'vote' && publishedIds.length > 0) {
    const targetId = publishedIds[Math.floor(rng() * publishedIds.length)];
    const val = rng() < 0.85 ? 1 : -1;
    return `AzNet.Vote(${JSON.stringify(targetId)}, ${val})`;
  }
  return '';
}

function aggregateLuaProfile(dumps, everyInstructions) {
  const agg = new Map();
  let samples = 0;
  for (const dump of dumps) {
    const lines = dump.split('\n');
    samples += Number(lines[0]);
    for (const ln of lines.slice(1)) {
      const [k, name, self, incl] = ln.split('\t');
      const a = agg.get(k) || { fn: k, name, self: 0, incl: 0 };
      a.self += Number(self); a.incl += Number(incl);
      if (a.name === '?' && name !== '?') a.name = name;
      agg.set(k, a);
    }
  }
  return {
    everyInstructions,
    samples,
    functions: [...agg.values()].sort((a, b) => b.incl - a.incl).slice(0, 60)
      .map(a => ({ fn: a.fn, name: a.name, selfPct: +(100 * a.self / samples).toFixed(2), inclPct: +(100 * a.incl / samples).toFixed(2) })),
  };
}

// Micro-scenarios: network-wide traffic from the injection on, in MICRO_BIN_SEC bins, so run-sims.js can take the
// test-minus-control difference over a window (T, T + horizon] instead of over the whole run. Bin k covers the
// per-second slots [T + k*bin, T + (k+1)*bin) (slot s = traffic sent in simulated second [s, s+1) of the run; the
// event fires in slot T, so nothing it causes lands earlier). `before` is the traffic in slots [0, T): a test run
// and its control must agree on it exactly, since they are bit-identical until the injection.
const MICRO_BIN_SEC = 5;
function microSeries(m, micro, durationSec) {
  const from = Math.floor(micro.injectAtSec);
  const end = Math.ceil(durationSec);
  const sum = (arr, a, b) => { let s = 0; for (let i = a; i < b; i++) s += arr[i]; return s; };
  const pick = (a, b) => ({ frames: sum(m.secTxPkts, a, b), bytes: sum(m.secTxBytes, a, b),
                            deliveries: sum(m.secDeliveries, a, b), deliveredBytes: sum(m.secDeliveredBytes, a, b) });
  const after = { binSec: MICRO_BIN_SEC, fromSec: from, frames: [], bytes: [], deliveries: [], deliveredBytes: [] };
  for (let a = from; a < end; a += MICRO_BIN_SEC) {
    const v = pick(a, Math.min(end, a + MICRO_BIN_SEC));
    for (const k of Object.keys(v)) after[k].push(v[k]);
  }
  return { before: pick(0, from), after };
}

async function runMicroGroup(cfg, variants, runOpts = {}) {
  const { numPlayers, durationSec } = cfg;
  const opts = {
    runtime: resolveRuntime(runOpts.runtime),
    rng: 'per-vm',
    crypto: runOpts.crypto || 'fast',
    clientLimits: runOpts.clientLimits || LIMIT_PROFILES.default,
    lockdownShare: Number(runOpts.lockdownShare) || 0,
    sendRestrictedShare: Number(runOpts.sendRestrictedShare) || 0,
    crossFactionWhispers: !!runOpts.crossFactionWhispers,
    legacyGroupRouting: !!runOpts.legacyGroupRouting,
    luaProfile: runOpts.luaProfile || 0,
  };
  if (opts.runtime !== 'wasmoon') {
    const out = [];
    for (const v of variants) {
      const t0 = Date.now(), cpu0 = process.cpuUsage();
      const r = await runScenario({ ...cfg, micro: v }, { ...runOpts, workers: 1 });
      r.wallSec = ((Date.now() - t0) / 1000).toFixed(1);
      const cpu = process.cpuUsage(cpu0);
      r.seed = cfg.seed || 42;
      r.cpuSec = Number(((cpu.user + cpu.system) / 1e6).toFixed(1));
      r.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
      out.push(r);
    }
    return out;
  }

  const baseVariant = variants.some(v => v === 'control-absent' || v === 'coldlogin' || v === 'offline') ? 'control-absent' : 'control';
  const baseCfg = { ...cfg, micro: baseVariant };
  const partCount = Math.max(1, Math.min(Number(runOpts.workers) || 1, numPlayers));
  const world = buildWorld(baseCfg);
  const rng = world.rng;
  let parts;
  if (partCount === 1) {
    const rt = await createRuntime(opts.runtime);
    if (rt.prepare) await rt.prepare(numPlayers);
    parts = [localPart(new Partition(baseCfg, { ...opts, rt, sources: LUA_SOURCES, world, partIndex: 0, partCount: 1 }))];
  } else {
    parts = await Promise.all(Array.from({ length: partCount }, (_, i) => workerPart(baseCfg, opts, i, partCount)));
  }

  const steps = Math.floor(durationSec / DT);
  const baseEvents = world.events.slice();
  const X = world.players[world.players.length - 1];
  const origJoinAt = X.joinAt;
  let inbound = parts.map(() => null);
  const cloneInbound = (inb) => inb.map(a => (a ? a.slice() : null));
  const route = (outs) => {
    if (partCount === 1) return inbound;
    const next = parts.map(() => []);
    for (const out of outs) {
      for (let j = 0; j < partCount; j++) {
        const src = out[j];
        for (let k = 0; k < src.length; k++) next[j].push(src[k]);
      }
    }
    return next;
  };
  const syncX = () => Promise.all(parts.map(p => p.setTimes(X.idx, X.joinAt, X.leaveAt, X.rejoinAt)));
  const snapAll = (id) => Promise.all(parts.map(p => p.snap(id)));
  const restoreAll = (id) => Promise.all(parts.map(p => p.restore(id)));
  const dropAll = (id) => Promise.all(parts.map(p => p.dropSnap(id)));

  // Helper to run steps [fromStep, toStep) with a given extra events list and current world/part state.
  async function runSteps(fromStep, toStep, events, publishedIds, evPtrStart) {
    let simTime = world.startTime + fromStep * DT;
    let evPtr = evPtrStart;
    for (let step = fromStep; step < toStep; step++) {
      simTime += DT;
      const due = evPtr < events.length && events[evPtr].at <= simTime;
      let outs;
      if (!due) {
        outs = await Promise.all(parts.map((p, i) => p.step(inbound[i], true)));
      } else {
        await Promise.all(parts.map((p, i) => p.step(inbound[i], false)));
        let ord = 0;
        while (evPtr < events.length && events[evPtr].at <= simTime) {
          const ev = events[evPtr++];
          const label = ev.label || ev.kind;
          const cause = { rclass: 'action:' + label, root: `action:${label}:${evPtr}` };
          if (ev.kind === 'roster') {
            const members = (world.parties.values().next().value || []).filter(x => isOnlineAt(x, simTime));
            for (const mbr of members) await parts[mbr.idx % partCount].exec(mbr.idx, '__fire("GROUP_ROSTER_UPDATE")', ord++, cause);
            continue;
          }
          let actor;
          if (ev.micro) actor = world.players[ev.actor];
          else {
            const onlinePlayers = world.players.filter(x => isOnlineAt(x, simTime));
            actor = onlinePlayers[Math.floor(rng() * onlinePlayers.length)];
          }
          if (!actor) continue;
          const code = eventCode(ev, actor, rng, publishedIds);
          if (!code) continue;
          const out = await parts[actor.idx % partCount].exec(actor.idx, code, ord++, cause);
          if (ev.kind === 'post' && out) publishedIds.push(out);
        }
        outs = await Promise.all(parts.map(p => p.end()));
      }
      inbound = route(outs);
    }
    return evPtr;
  }

  async function finishVariant(variant, publishedIds) {
    const mc = microVariantConfig(world, baseCfg, variant);
    world.micro = mc.micro;
    const fins = await Promise.all(parts.map(p => p.finish(publishedIds)));
    const fin = fins[0];
    for (let i = 1; i < fins.length; i++) mergeAdditive(fin, fins[i]);
    const result = buildResult({
      cfg: { ...cfg, micro: variant }, opts, world, raw: fin, publishedIds,
      steadyWindowSec: Math.min(Number(runOpts.steadyWindow) || 30, Math.ceil(durationSec)),
      timelineEverySec: Number(runOpts.timelineEvery) || 5,
    });
    return {
      runtime: opts.runtime,
      workers: partCount,
      rng: opts.rng,
      crypto: opts.crypto,
      clientLimitsMode: opts.clientLimits,
      micro: world.micro ? { ...world.micro, servedByPeers: fin.metrics.microServedByPeers, ...microSeries(fin.metrics, world.micro, durationSec) } : null,
      ...result,
    };
  }

  const outByVariant = new Map();
  const tStart = Date.now();
  const cpuStart = process.cpuUsage();

  try {
    if (baseVariant === 'control-absent') {
      const t60 = world.startTime + 0.6 * durationSec;
      const step60 = Math.max(0, Math.floor((t60 - world.startTime) / DT) - 1);
      const pubIds = [];
      const evPtr60 = await runSteps(0, step60, baseEvents, pubIds, 0);
      if (variants.length > 1) await snapAll('s60');
      const inb60 = cloneInbound(inbound);
      const rngState60 = rng.getState();

      for (let vIdx = 0; vIdx < variants.length; vIdx++) {
        const v = variants[vIdx];
        const vt0 = Date.now(), vcpu0 = process.cpuUsage();
        if (vIdx > 0) {
          await restoreAll('s60');
          inbound = cloneInbound(inb60);
          rng.setState(rngState60);
        }
        if (vIdx === variants.length - 1 && variants.length > 1) await dropAll('s60');
        const vp = pubIds.slice();
        const mc = microVariantConfig(world, baseCfg, v);
        X.joinAt = mc.joinAt;
        X.leaveAt = mc.leaveAt;
        X.rejoinAt = mc.rejoinAt;
        await syncX();
        await runSteps(step60, steps, baseEvents, vp, evPtr60);
        const r = await finishVariant(v, vp);
        r.wallSec = ((Date.now() - vt0) / 1000).toFixed(1);
        r.seed = cfg.seed || 42;
        const vcpu = process.cpuUsage(vcpu0);
        r.cpuSec = Number(((vcpu.user + vcpu.system) / 1e6).toFixed(1));
        r.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
        outByVariant.set(v, r);
      }
    } else {
      const subDefs = [
        { vars: ['control', 'post', 'reply', 'vote', 'roster'].filter(v => variants.includes(v)), pre: null },
        {
          vars: ['control-voted', 'votechange'].filter(v => variants.includes(v)),
          pre: (evs) => { const mc = microVariantConfig(world, baseCfg, 'control-voted'); evs.push(mc.extraEvent); },
        },
        {
          vars: ['control-leave', 'syncedlogin'].filter(v => variants.includes(v)),
          pre: () => { const mc = microVariantConfig(world, baseCfg, 'control-leave'); X.leaveAt = mc.leaveAt; },
        },
      ].filter(s => s.vars.length > 0);

      const tBranch1 = Math.min(world.startTime + 0.45 * durationSec, world.startTime + 0.6 * durationSec - 30);
      const stepB1 = Math.max(0, Math.floor((tBranch1 - world.startTime) / DT) - 1);
      const step60 = Math.max(stepB1, Math.floor((0.6 * durationSec) / DT) - 1);
      const onlyFirstNoPre = subDefs.length === 1 && !subDefs[0].pre;
      const pubIdsB1 = [];
      const evPtrB1 = onlyFirstNoPre ? 0 : await runSteps(0, stepB1, baseEvents, pubIdsB1, 0);
      if (subDefs.length > 1) await snapAll('sb1');
      const inbB1 = subDefs.length > 1 ? cloneInbound(inbound) : null;
      const rngB1 = rng.getState();

      for (let gIdx = 0; gIdx < subDefs.length; gIdx++) {
        const { vars: activeVars, pre: preSetupFn } = subDefs[gIdx];
        if (gIdx > 0) {
          await restoreAll('sb1');
          inbound = cloneInbound(inbB1);
          rng.setState(rngB1);
        }
        if (gIdx === subDefs.length - 1 && subDefs.length > 1) await dropAll('sb1');
        X.joinAt = origJoinAt; X.leaveAt = undefined; X.rejoinAt = undefined;
        const evs = baseEvents.slice();
        const vp = onlyFirstNoPre ? [] : pubIdsB1.slice();
        if (preSetupFn) preSetupFn(evs);
        await syncX();
        evs.sort((a, b) => a.at - b.at);
        const evPtr60 = onlyFirstNoPre ? await runSteps(0, step60, evs, vp, 0) : await runSteps(stepB1, step60, evs, vp, evPtrB1);
        if (activeVars.length > 1) await snapAll('s60');
        const inb60 = activeVars.length > 1 ? cloneInbound(inbound) : null;
        const rng60 = rng.getState();
        for (let vIdx = 0; vIdx < activeVars.length; vIdx++) {
          const v = activeVars[vIdx];
          const vt0 = Date.now(), vcpu0 = process.cpuUsage();
          if (vIdx > 0) {
            await restoreAll('s60');
            inbound = cloneInbound(inb60);
            rng.setState(rng60);
          }
          if (vIdx === activeVars.length - 1 && activeVars.length > 1) await dropAll('s60');
          const vp2 = vp.slice();
          const evs2 = evs.slice();
          const mc = microVariantConfig(world, baseCfg, v);
          if (v === 'syncedlogin') { X.leaveAt = mc.leaveAt; X.rejoinAt = mc.rejoinAt; }
          else if (v !== 'control' && v !== 'control-voted' && v !== 'control-leave' && mc.extraEvent) {
            evs2.push(mc.extraEvent);
            evs2.sort((a, b) => a.at - b.at);
          }
          await syncX();
          await runSteps(step60, steps, evs2, vp2, evPtr60);
          const r = await finishVariant(v, vp2);
          r.wallSec = ((Date.now() - vt0) / 1000).toFixed(1);
          r.seed = cfg.seed || 42;
          const vcpu = process.cpuUsage(vcpu0);
          r.cpuSec = Number(((vcpu.user + vcpu.system) / 1e6).toFixed(1));
          r.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
          outByVariant.set(v, r);
        }
      }
    }
  } finally {
    await Promise.all(parts.map(p => p.close()));
  }

  // Attribute shared warm-up CPU/wall time proportionally so childCpuSec sums accurately
  const totalWall = (Date.now() - tStart) / 1000;
  const totalCpu = (process.cpuUsage(cpuStart).user + process.cpuUsage(cpuStart).system) / 1e6;
  const resList = variants.map(v => outByVariant.get(v));
  if (resList.length) {
    resList[0].groupWallSec = Number(totalWall.toFixed(1));
    resList[0].groupCpuSec = Number(totalCpu.toFixed(1));
  }
  return resList;
}

async function runScenario(cfg, runOpts = {}) {
  const { label, numPlayers, durationSec } = cfg;
  const opts = {
    // the legacy shared RNG stream only exists in fengari, so `--rng shared` alone selects it
    runtime: resolveRuntime(runOpts.rng === 'shared' && (!runOpts.runtime || runOpts.runtime === 'auto') ? 'fengari' : runOpts.runtime),
    rng: runOpts.rng || 'per-vm',
    crypto: runOpts.crypto || 'fast',
    clientLimits: runOpts.clientLimits || LIMIT_PROFILES.default,
    lockdownShare: Number(runOpts.lockdownShare) || 0,
    sendRestrictedShare: Number(runOpts.sendRestrictedShare) || 0,
    crossFactionWhispers: !!runOpts.crossFactionWhispers,
    legacyGroupRouting: !!runOpts.legacyGroupRouting,
    luaProfile: runOpts.luaProfile || 0,
  };

  const partCount = Math.max(1, Math.min(Number(runOpts.workers) || 1, numPlayers));
  if (opts.rng === 'shared' && opts.runtime !== 'fengari') {
    throw new Error('--rng shared is only meaningful with the fengari runtime (other runtimes have per-state RNGs)');
  }
  if (opts.rng === 'shared' && partCount > 1) {
    throw new Error('--rng shared needs --workers 1 (one process-global RNG stream cannot be partitioned)');
  }

  // The coordinator owns the activity schedule and the JS rng; partitions own the Lua VMs.
  const world = buildWorld(cfg);
  const rng = world.rng;
  let parts;
  if (partCount === 1) {
    const rt = await createRuntime(opts.runtime);
    if (rt.prepare) await rt.prepare(numPlayers);
    parts = [localPart(new Partition(cfg, { ...opts, rt, sources: LUA_SOURCES, world, partIndex: 0, partCount: 1 }))];
  } else {
    parts = await Promise.all(Array.from({ length: partCount }, (_, i) => workerPart(cfg, opts, i, partCount)));
  }

  const events = world.events;
  let evPtr = 0;
  const publishedIds = [];
  let simTime = world.startTime;
  let inbound = parts.map(() => null);
  const route = (outs) => {
    if (partCount === 1) return inbound;
    const next = parts.map(() => []);
    for (const out of outs) {
      for (let j = 0; j < partCount; j++) {
        const src = out[j];
        for (let k = 0; k < src.length; k++) next[j].push(src[k]);
      }
    }
    return next;
  };

  let fin;
  try {
    // Discrete-event simulation loop: 0.25 s steps. Frames sent in step k are delivered in step k+1, so
    // partitions run each step in parallel and exchange cross-partition frames only at step boundaries.
    const steps = Math.floor(durationSec / DT);
    for (let step = 0; step < steps; step++) {
      simTime += DT;
      const due = evPtr < events.length && events[evPtr].at <= simTime;
      let outs;
      if (!due) {
        outs = await Promise.all(parts.map((p, i) => p.step(inbound[i], true)));
      } else {
        await Promise.all(parts.map((p, i) => p.step(inbound[i], false)));
        // Fire scheduled user social actions (sequential: later actions depend on earlier results)
        let ord = 0;
        while (evPtr < events.length && events[evPtr].at <= simTime) {
          const ev = events[evPtr++];
          const label = ev.label || ev.kind;
          const cause = { rclass: 'action:' + label, root: `action:${label}:${evPtr}` };
          if (ev.kind === 'roster') {
            // GROUP_ROSTER_UPDATE for every online member of the first party (no-op in tiers without parties)
            const members = (world.parties.values().next().value || []).filter(x => isOnlineAt(x, simTime));
            for (const mbr of members) {
              await parts[mbr.idx % partCount].exec(mbr.idx, '__fire("GROUP_ROSTER_UPDATE")', ord++, cause);
            }
            continue;
          }
          let actor;
          if (ev.micro) {
            actor = world.players[ev.actor];
          } else {
            const onlinePlayers = world.players.filter(x => isOnlineAt(x, simTime));
            actor = onlinePlayers[Math.floor(rng() * onlinePlayers.length)];
          }
          if (!actor) continue;
          const code = eventCode(ev, actor, rng, publishedIds);
          if (!code) continue;
          const out = await parts[actor.idx % partCount].exec(actor.idx, code, ord++, cause);
          if (ev.kind === 'post' && out) publishedIds.push(out);
        }
        // Advance all online client frame drivers
        outs = await Promise.all(parts.map(p => p.end()));
      }
      inbound = route(outs);
    }
    const fins = await Promise.all(parts.map(p => p.finish(publishedIds)));
    fin = fins[0];
    for (let i = 1; i < fins.length; i++) mergeAdditive(fin, fins[i]);
  } finally {
    await Promise.all(parts.map(p => p.close()));
  }
  const result = buildResult({
    cfg, opts, world, raw: fin, publishedIds,
    steadyWindowSec: Math.min(Number(runOpts.steadyWindow) || 30, Math.ceil(durationSec)),
    timelineEverySec: Number(runOpts.timelineEvery) || 5,
  });
  return {
    runtime: opts.runtime,
    workers: partCount,
    rng: opts.rng,
    crypto: opts.crypto,
    clientLimitsMode: opts.clientLimits,
    micro: world.micro ? { ...world.micro, servedByPeers: fin.metrics.microServedByPeers, ...microSeries(fin.metrics, world.micro, durationSec) } : null,
    luaProfile: fin.luaProfile ? aggregateLuaProfile(fin.luaProfile, Number(opts.luaProfile) || 1000) : undefined,
    ...result,
  };
}

// ---------------------------------------------------------------------------------------------
// CLI
//   node test/load-sim.js                      all tiers, seed 42, writes test/sim_results.json (legacy default)
//   node test/load-sim.js --tier 20,80         only these tiers (by player count)
//   node test/load-sim.js --seed 7             JS topology/activity seed (default 42)
//   node test/load-sim.js --duration 120       simulated seconds per tier (default 240)
//   node test/load-sim.js --out results.json   write the JSON result array there instead
//   node test/load-sim.js --json               print the JSON result array on stdout (human log goes to stderr;
//                                              no file is written unless --out is also given)
//   node test/load-sim.js --micro <variant>    micro-scenario: one injected event (post, reply, vote, votechange,
//                                              roster, coldlogin, offline, syncedlogin), its control run, or idle;
//                                              normally driven by `run-sims.js --micro` which pairs test and control
//   node test/load-sim.js --steady-window S    length of the steady-state window at the end of the run (default 30)
//   node test/load-sim.js --crypto real        load the real Crypto.lua (pure-Lua SHA-256 + Schnorr) instead of the
//                                              host-native stub; same as --real-crypto. Slow: meant for tiers 20/80.
//   node test/load-sim.js --client-limits forever|retail|classic-yell|none
//                                              named profiles from loadsim/client-limits.json. forever (default) =
//                                              the target client: YELL/SAY return 4 (YELL verified in game), per-
//                                              prefix throttle on non-whisper chat types; retail = documented 12.x
//                                              rules; classic-yell = study variant where YELL delivers; none = the
//                                              simulator before limits existed. Unverified values are listed at
//                                              the end of every run.
//   node test/load-sim.js --send-restricted 0.1   10% of the players are trial/veteran accounts: they receive but cannot send
//   node test/load-sim.js --lockdown 0.2       20% of the players spend one 60 s window in encounter lockdown
//   node test/load-sim.js --cross-faction-whispers   let addon whispers cross factions (unverified in game; default off)
//   node test/load-sim.js --legacy-group-routing   pre-fix behaviour: party members pick INSTANCE_CHAT, which reaches nobody
//   node test/load-sim.js --lua-profile[=N]    sample the addon's Lua every N VM instructions (default 1000)
//   node test/load-sim.js --rng per-vm|shared  per-vm (default): every client has its own math.random stream seeded
//                                              from (--seed, player index). shared: the pre-phase-2 behaviour -
//                                              fengari's single module-global RNG stream shared by all clients.
//   node test/load-sim.js --runtime auto|wasmoon|fengari   Lua runtime; auto (default) = wasmoon if installed
//                                              (see test/README.md for the differences)
//   node test/load-sim.js --workers N          partition the players of ONE run across N worker threads
//                                              (needs --rng per-vm; results do not depend on N)
// ---------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = { tiers: null, seed: null, duration: null, out: null, json: false, help: false, luaProfile: 0,
                 runtime: 'auto', rng: 'per-vm', workers: 1, steadyWindow: 30,
                 crypto: 'fast', clientLimits: LIMIT_PROFILES.default, lockdownShare: 0, crossFactionWhispers: false,
                 legacyGroupRouting: false, micro: null, microGroup: null };
  const need = (i, flag) => {
    if (i >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i], inline = null;
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq > 0) { inline = a.slice(eq + 1); a = a.slice(0, eq); }
    const val = () => (inline !== null ? inline : need(++i, a));
    if (a === '--tier' || a === '--tiers') {
      opts.tiers = val().split(',').map(x => Number(x.trim()));
      if (opts.tiers.some(n => !Number.isFinite(n))) throw new Error('--tier expects player counts, e.g. --tier 20,80');
    } else if (a === '--seed') {
      opts.seed = Number(val());
      if (!Number.isInteger(opts.seed) || opts.seed <= 0) throw new Error('--seed expects a positive integer');
    } else if (a === '--duration') {
      opts.duration = Number(val());
      if (!(opts.duration > 0)) throw new Error('--duration expects seconds > 0');
    } else if (a === '--out') {
      opts.out = val();
    } else if (a === '--runtime') {
      opts.runtime = val();
      if (!['auto', 'fengari', 'wasmoon'].includes(opts.runtime)) throw new Error('--runtime expects auto, fengari or wasmoon');
    } else if (a === '--workers') {
      opts.workers = Number(val());
      if (!Number.isInteger(opts.workers) || opts.workers < 1) throw new Error('--workers expects an integer >= 1');
    } else if (a === '--micro') {
      opts.micro = val();
      if (!(opts.micro in MICRO)) throw new Error(`--micro expects one of: ${Object.keys(MICRO).join(', ')}`);
    } else if (a === '--micro-group') {
      opts.microGroup = val().split(',').map(s => s.trim()).filter(Boolean);
      for (const v of opts.microGroup) if (!(v in MICRO)) throw new Error(`--micro-group unknown variant ${v}`);
    } else if (a === '--crypto') {
      opts.crypto = val();
      if (!['fast', 'real'].includes(opts.crypto)) throw new Error('--crypto expects fast or real');
    } else if (a === '--real-crypto') {
      opts.crypto = 'real';
    } else if (a === '--client-limits') {
      opts.clientLimits = val();
      if (!LIMIT_PROFILES.profiles[opts.clientLimits]) throw new Error(`--client-limits expects one of: ${Object.keys(LIMIT_PROFILES.profiles).join(', ')}`);
    } else if (a === '--lockdown') {
      opts.lockdownShare = Number(val());
      if (!(opts.lockdownShare >= 0 && opts.lockdownShare <= 1)) throw new Error('--lockdown expects a share between 0 and 1');
    } else if (a === '--send-restricted') {
      opts.sendRestrictedShare = Number(val());
      if (!(opts.sendRestrictedShare >= 0 && opts.sendRestrictedShare <= 1)) throw new Error('--send-restricted expects a share between 0 and 1');
    } else if (a === '--cross-faction-whispers') {
      opts.crossFactionWhispers = true;
    } else if (a === '--legacy-group-routing') {
      opts.legacyGroupRouting = true;
    } else if (a === '--steady-window') {
      opts.steadyWindow = Number(val());
      if (!(opts.steadyWindow > 0)) throw new Error('--steady-window expects seconds > 0');
    } else if (a === '--rng') {
      opts.rng = val();
      if (!['per-vm', 'shared'].includes(opts.rng)) throw new Error('--rng expects per-vm or shared');
    } else if (a === '--lua-profile') {
      opts.luaProfile = inline !== null ? Number(inline) : 1000;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return opts;
}

const USAGE = 'usage: node test/load-sim.js [--tier 20,80,200,500] [--seed N] [--duration S] [--out file] [--json]\n' +
              '                             [--rng per-vm|shared] [--runtime auto|wasmoon|fengari] [--workers N] [--steady-window S] [--micro <variant>]\n' +
              '                             [--crypto fast|real] [--client-limits forever|retail|classic-yell|none] [--lockdown F] [--send-restricted F] [--cross-faction-whispers]\n' +
              '                             [--legacy-group-routing] [--lua-profile[=N]]';

function selectScenarios(opts) {
  let list = SCENARIOS;
  if (opts.tiers) {
    const known = new Set(SCENARIOS.map(s => s.numPlayers));
    const bad = opts.tiers.filter(t => !known.has(t));
    if (bad.length) throw new Error(`unknown tier(s) ${bad.join(',')}; available: ${[...known].join(',')}`);
    list = SCENARIOS.filter(s => opts.tiers.includes(s.numPlayers));
  }
  return list.map(s => {
    const sc = { ...s };
    if (opts.seed !== null) sc.seed = opts.seed;
    if (opts.duration !== null) sc.durationSec = opts.duration;
    if (opts.micro) sc.micro = opts.micro;
    return sc;
  });
}

function printDetails(r, log) {
  const c = r.convergence, f = r.frames, pc = r.perClient, ss = r.steadyState, cj = r.coldJoiners;
  const n = (x, d = 1) => (x === null || x === undefined ? 'n/a' : Number(x).toFixed(d));
  log(`  Converged   : posts ${n(c.postsPct)}% | replies ${n(c.repliesPct)}% | votes ${n(c.votesPct)}% | certs ${n(c.certsPct)}% (authors' certs ${n(c.authorCertsPct)}%) | all envelopes ${n(c.allEnvelopesPct)}%`);
  log(`                items: ${c.items.posts} posts, ${c.items.replies} replies, ${c.items.votes} votes, ${c.items.certs} certs | players holding everything: ${n(c.playersWithEverythingPct)}%`);
  log(`  Digest      : ${c.digest.allEqual ? 'ALL online peers share one digest' : `${c.digest.distinct} distinct digests, largest group ${n(c.digest.largestGroupPct)}% of peers`}`);
  const types = Object.keys(f.byType).sort((a, b) => f.byType[b].txBytes - f.byType[a].txBytes);
  log('  By type     : type            txPkts     txBytes  deliveries  delivBytes');
  for (const t of types) {
    const v = f.byType[t];
    log(`                ${t.padEnd(12)} ${String(v.txPkts).padStart(9)} ${String(v.txBytes).padStart(11)} ${String(v.deliveries).padStart(11)} ${String(v.deliveredBytes).padStart(11)}`);
  }
  log('  By channel  : ' + Object.keys(f.byChannel).map(k => `${k} tx ${f.byChannel[k].txPkts} pkts/${f.byChannel[k].txBytes} B -> ${f.byChannel[k].deliveries} deliveries`).join(' | '));
  log('  Whisper mix : ' + (Object.keys(r.whisper.byType).map(k => `${k}=${r.whisper.byType[k].txPkts}`).join(' ') || 'none') +
      ` | to offline players: ${r.whisper.toOfflinePackets} pkts (${r.whisper.toOfflineBytes} B)`);
  const und = Object.keys(r.undelivered).map(k => `${k}=${r.undelivered[k]}`).join(' ');
  log(`  Undelivered : ${und || 'none'} | unknown frame tags: ${f.unknownTagPackets}`);
  const d = (x, unit) => `avg p50 ${x.avg.p50} p95 ${x.avg.p95} p99 ${x.avg.p99} max ${x.avg.max} | busiest second p50 ${x.peak1s.p50} p95 ${x.peak1s.p95} p99 ${x.peak1s.p99} max ${x.peak1s.max} ${unit}`;
  log(`  Per client  : TX ${d(pc.txBytesPerSec, 'B/s')}`);
  log(`                TX ${d(pc.txMsgsPerSec, 'msg/s')}`);
  log(`                RX ${d(pc.rxBytesPerSec, 'B/s')}`);
  log(`                RX ${d(pc.rxMsgsPerSec, 'msg/s')}`);
  const cl = r.clientLimits;
  log(`  Limits      : profile ${cl.profile} | throttle results ${cl.throttleResults}${r.throttle.enforced ? '' : ' (counted only)'} on ${r.throttle.clientsThrottled} clients (worst ${r.throttle.worstClientHits}) | refused sends: ${Object.keys(cl.rejected).map(k => `${k}=${cl.rejected[k]}`).join(' ') || 'none'}`);
  log(`                whispers to offline ${cl.whispersToOffline} (visible errors ${cl.visibleErrors}) | lockdown sends ${cl.lockdownSends} | frames > 255 B: ${cl.framesOver255} | busiest client second incl. 40 B/msg: ${cl.maxClient1sBytesInclOverhead} B`);
  log(`                non-whisper msg/s over 60 s: p99 ${cl.nonWhisperMsgsPerSecOver60s.p99} max ${cl.nonWhisperMsgsPerSecOver60s.max}; in 10 s: p99 ${cl.nonWhisperMsgsIn10s.p99} max ${cl.nonWhisperMsgsIn10s.max} | whisper msg/s over 60 s: p99 ${cl.whisperMsgsPerSecOver60s.p99} | whisper targets/min: p99 ${cl.distinctWhisperTargetsPerMinute.p99} max ${cl.distinctWhisperTargetsPerMinute.max}`);
  const reach = (x) => `50% in p50 ${n(x.to50pct.p50)}s | 90% in p50 ${n(x.to90pct.p50)}s (${x.to90pct.reached}/${x.total}) | 100% in p50 ${n(x.to100pct.p50)}s max ${n(x.to100pct.max)}s (${x.to100pct.reached}/${x.total} reached everyone)`;
  log(`  Propagation : posts reach ${reach(r.propagation.posts)}`);
  log(`  Cold joiners: ${cj.count} (${cj.nothingToCatchUp} joined before anything existed) | caught up with everything in p50 ${n(cj.catchUpAllSec.p50)}s p95 ${n(cj.catchUpAllSec.p95)}s max ${n(cj.catchUpAllSec.max)}s (${cj.catchUpAllSec.n} did, ${cj.neverCaughtUpAll} never) | posts only p50 ${n(cj.catchUpPostsSec.p50)}s (${cj.neverCaughtUpPosts} never)`);
  if (cl.unverified.length) {
    log(`  WARNING     : client-limits profile "${cl.profile}" has ${cl.unverified.length} value(s) not verified in game:`);
    for (const u of cl.unverified) log(`                  ${u}`);
  }
  const am = r.amplification;
  const rk = (k) => (am.redundancy[k] ? `${k} x${n(am.redundancy[k].redundancyFactor.mean, 2)} (p95 ${n(am.redundancy[k].redundancyFactor.p95, 2)}, max ${n(am.redundancy[k].redundancyFactor.max, 2)}; ${n(am.redundancy[k].transmissionsPerItem.mean, 0)} tx/item)` : null);
  log(`  Redundancy  : deliveries per needed recipient: ${['posts', 'replies', 'votes', 'certs'].map(rk).filter(Boolean).join(' | ')}`);
  log(`  Duplicates  : ${n(100 * am.duplicates.duplicateRatio)}% of received E/K frames carried something the receiver already had (${am.duplicates.duplicateFrames}/${am.duplicates.itemFramesReceived}, ${am.duplicates.wastedBytes} B wasted) | ` +
      Object.keys(am.duplicates.byChannel).map(k => `${k} ${n(100 * am.duplicates.byChannel[k].dupRatio)}%`).join(' '));
  const topPairs = Object.keys(am.fanOut.framesSentPerFrameReceived).filter(k => am.fanOut.framesSentPerFrameReceived[k].perReceived !== undefined)
    .sort((a, b) => am.fanOut.framesSentPerFrameReceived[b].frames - am.fanOut.framesSentPerFrameReceived[a].frames).slice(0, 8);
  log(`  Fan-out     : frames sent per frame received: ${topPairs.map(k => `${k} ${n(am.fanOut.framesSentPerFrameReceived[k].perReceived, 3)}`).join(' | ')} | max direct fan-out ${am.fanOut.maxDirectFanOut}`);
  const cas = Object.keys(am.fanOut.cascades).filter(k => k.startsWith('action')).map(k => { const c = am.fanOut.cascades[k]; return `${k.slice(7)}: ${n(c.framesPerRoot.mean, 0)} frames / ${n(c.bytesPerRoot.mean, 0)} B per action (max ${n(c.framesPerRoot.max, 0)}, depth ${c.maxDepth})`; });
  log(`  Cascades    : ${cas.join(' | ') || 'none'} [lower bounds; ${n(100 * am.fanOut.timerRootedFrameShare)}% of frames start at timers]`);
  log(`  Overhead    : ${n(am.overhead.wireBytesPerContentByte)} wire bytes (${n(am.overhead.deliveredBytesPerContentByte)} delivered) per byte of user content | ${n(am.overhead.certFramesPerEnvelopeFrame, 2)} K per E frame | control B/S/W ${n(100 * am.overhead.controlShareOfBytes)}% of bytes`);
  log(`  Trend       : ${n(am.trafficOverTime.firstThirdFramesPerSec)} frames/s in the first third -> ${n(am.trafficOverTime.lastThirdFramesPerSec)} in the last (x${n(am.trafficOverTime.lastOverFirst, 2)})`);
  log(`  Steady state: last ${ss.windowSec}s${ss.overlapsActivity ? ' (OVERLAPS scheduled activity)' : ''}: ${n(ss.avgClientTxBps, 2)} B/s and ${n(ss.avgClientTxMsgsPerSec, 3)} msg/s per client (p95 ${ss.perClientTxBps.p95} B/s) | ${n(ss.serverDeliveriesPerSec)} deliveries/s | ` +
      Object.keys(ss.byType).map(k => `${k} ${ss.byType[k].txBytesPerSec} B/s`).join(', '));
}

function printHuman(r, log) {
  log(`\n=== ${r.label} [sim=${r.durationSec}s in ${r.wallSec}s wall] ===`);
  log(`  Client TX   : avg ${r.avgClientTxBps.toFixed(1)} B/s | PEAK single-client ${r.maxClientTxBps.toFixed(0)} B/s`);
  log(`  Client RX   : PEAK single-client ${r.maxClientRxBps.toFixed(0)} B/s (${r.maxClientRxPps} pkts/s)`);
  log(`  Server Load : avg ${r.avgServerDeliveriesPerSec.toFixed(1)} deliveries/s (${(r.avgServerBytesPerSec / 1024).toFixed(1)} KB/s) | PEAK ${r.peakServerDeliveriesPerSec} deliveries/s`);
  log(`  Frame Mix   : B=${r.byTagTx.B} S=${r.byTagTx.S} W=${r.byTagTx.W} K=${r.byTagTx.K} E=${r.byTagTx.E} C=${r.byTagTx.C}`);
  log(`  Fanout Chans: GUILD=${r.byChanDeliveries.GUILD} YELL=${r.byChanDeliveries.YELL} WHISPER=${r.byChanDeliveries.WHISPER} BNET=${r.byChanDeliveries.BNET}`);
  log(`  Convergence : ${r.convergencePct.toFixed(1)}% of all posts reached all ${r.numPlayers} players across both factions`);
  printDetails(r, log);
  if (r.luaProfile) {
    log(`  Lua profile : ${r.luaProfile.samples} samples (1 per ${r.luaProfile.everyInstructions} VM instructions; C-function time is not counted)`);
    log('      incl%   self%  function');
    for (const f of r.luaProfile.functions.slice(0, 30)) log(`    ${f.inclPct.toFixed(1).padStart(7)} ${f.selfPct.toFixed(1).padStart(7)}  ${f.fn} (${f.name})`);
  }
}

async function main(argv) {
  let opts, scenarios;
  try {
    opts = parseArgs(argv);
    if (opts.help) { console.log(USAGE); return; }
    scenarios = selectScenarios(opts);
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  const log = opts.json ? (...a) => console.error(...a) : (...a) => console.log(...a);
  log('Running AzNet Multi-Scale Network Simulation...');
  const results = [];
  for (const sc of scenarios) {
    if (opts.microGroup) {
      const grp = await runMicroGroup(sc, opts.microGroup, { runtime: opts.runtime, steadyWindow: opts.steadyWindow, crypto: opts.crypto, clientLimits: opts.clientLimits, lockdownShare: opts.lockdownShare, sendRestrictedShare: opts.sendRestrictedShare, crossFactionWhispers: opts.crossFactionWhispers, legacyGroupRouting: opts.legacyGroupRouting, luaProfile: opts.luaProfile });
      for (const r of grp) { results.push(r); printHuman(r, log); }
      continue;
    }
    const t0 = Date.now();
    const cpu0 = process.cpuUsage();
    const r = await runScenario(sc, { luaProfile: opts.luaProfile, runtime: opts.runtime, rng: opts.rng, workers: opts.workers,
                                         steadyWindow: opts.steadyWindow, crypto: opts.crypto,
                                         clientLimits: opts.clientLimits, lockdownShare: opts.lockdownShare,
                                         sendRestrictedShare: opts.sendRestrictedShare,
                                         crossFactionWhispers: opts.crossFactionWhispers, legacyGroupRouting: opts.legacyGroupRouting });
    r.wallSec = ((Date.now() - t0) / 1000).toFixed(1);
    const cpu = process.cpuUsage(cpu0);
    r.seed = sc.seed || 42;
    r.cpuSec = Number(((cpu.user + cpu.system) / 1e6).toFixed(1));
    r.peakRssMb = Math.round(process.resourceUsage().maxRSS / 1024);
    results.push(r);
    printHuman(r, log);
  }
  const text = JSON.stringify(results, null, 2);
  if (opts.out) fs.writeFileSync(path.resolve(opts.out), text);
  else if (!opts.json) fs.writeFileSync(path.join(__dirname, 'sim_results.json'), text);
  if (opts.json) process.stdout.write(text + '\n');
}

module.exports = { runScenario, SCENARIOS, parseArgs };

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => { console.error(e); process.exit(1); });
}
