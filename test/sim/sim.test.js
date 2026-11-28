'use strict';
// Smoke tests for the scenario simulator (abstract engine only: no Lua runtime needed).
//   node --test test/sim/sim.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScenario, listPresets } = require('./lib/scenario');
const { runSim } = require('./lib/sim');
const { World } = require('./lib/world');

test('ships at least eight presets and all of them load', () => {
  const names = listPresets();
  assert.ok(names.length >= 8, `only ${names.length} presets`);
  for (const n of names) assert.equal(loadScenario(n).name, n);
});

test('same seed gives an identical summary, different seed does not', () => {
  const run = (seed) => {
    const s = runSim(loadScenario('single-guild', { engine: 'abstract', seed, duration: 240 })).summary;
    delete s.wallSec; delete s.timing;
    return JSON.stringify(s);
  };
  assert.equal(run(7), run(7));
  assert.notEqual(run(7), run(8));
});

test('topology honours the scenario: guild confinement, adoption count, friend rules', () => {
  const w = new World(loadScenario('multi-realm', { players: 4000 }));
  for (const g of w.guilds) for (const i of g.members) { assert.equal(w.realm[i], g.realm); assert.equal(w.faction[i], g.faction); }
  assert.equal(w.nAdopters, Math.round(0.15 * 4000));
  for (let i = 0; i < w.N; i++) for (const j of w.charFriends[i]) assert.equal(w.faction[i], w.faction[j], 'character friends are same-faction');
  const sizes = w.guilds.map(g => g.members.length).sort((a, b) => a - b);
  assert.ok(sizes[sizes.length - 1] > 8 * sizes[Math.floor(sizes.length / 2)], 'guild sizes are heavy-tailed');
});

test('a single guild converges posts, votes and certs; traffic stays under the client budget', () => {
  const s = runSim(loadScenario('single-guild', { engine: 'abstract' })).summary;
  assert.ok(s.items.posts > 0 && s.items.votes > 0);
  assert.ok(s.convergence.settled.P > 0.97, `posts ${s.convergence.settled.P}`);
  assert.ok(s.convergence.settled.V > 0.95, `votes ${s.convergence.settled.V}`);
  assert.ok(s.convergence.final.K > 0.9, `certs ${s.convergence.final.K}`);
  assert.ok(s.client.txBytesPerSec.max <= 650, 'sustained TX is capped by the 600 B/s token bucket');
  assert.ok(s.server.deliveriesPerSec > 0);
});

test('two factions with no BNet bridge never exchange posts; with a bridge they do', () => {
  const base = { engine: 'abstract' };
  const cut = runSim(loadScenario('bnet-bridge', { ...base, 'bnet.meanDegree': 0 })).summary;
  const joined = runSim(loadScenario('bnet-bridge', base)).summary;
  assert.equal(cut.boundary.faction.reached, 0);
  assert.ok(joined.boundary.faction.reached > 0.5, `reached ${joined.boundary.faction.reached}`);
});

test('trace export: node mode for small runs, cluster mode above trace.maxNodes', () => {
  const small = runSim(loadScenario('single-guild', { engine: 'abstract', duration: 200 }), { trace: true }).trace;
  assert.equal(small.mode, 'node');
  assert.equal(small.nodes.count, 60);
  assert.equal(small.ev.msg.length % 9, 0);
  const big = runSim(loadScenario('large-realm', { players: 3000, duration: 200, 'trace.maxNodes': 1000, 'trace.maxClusters': 200 }), { trace: true }).trace;
  assert.equal(big.mode, 'cluster');
  assert.ok(big.nodes.count <= 200);
  assert.equal(big.nodes.size.reduce((a, b) => a + b, 0), big.meta.adopters);
});

test('client rules: YELL fails under forever, delivers under classic-yell; the bucket throttles', () => {
  const run = (limits) => runSim(loadScenario('capital-rush', { engine: 'abstract', duration: 300, 'client.limits': limits })).summary;
  const forever = run('forever'), classic = run('classic-yell'), none = run('none');
  assert.equal(forever.server.byChannel.YELL.frames, 0);
  assert.ok(forever.limits.invalidChatType > 0);
  assert.ok(classic.server.byChannel.YELL.frames > 0);
  assert.ok(none.server.byChannel.YELL.frames > 0 && none.limits.invalidChatType === 0, 'profile none refuses nothing');
  assert.ok(forever.limits.unverified.length > 0, 'unverified assumptions are reported');
});

test('amplification accounting is consistent and budgets are scored', () => {
  const s = runSim(loadScenario('single-guild', { engine: 'abstract' })).summary;
  const a = s.amplification;
  for (const k of ['P', 'R', 'V', 'K']) {
    const v = a.byKind[k];
    assert.ok(v.neededDeliveries > 0, k);
    assert.ok(v.deliveriesPerNeeded >= 1, `${k} ${v.deliveriesPerNeeded}`);
    assert.ok(v.duplicateRatio >= 0 && v.duplicateRatio < 1);
  }
  assert.ok(a.protocolBytesPerContentByte > 1);
  assert.equal(s.reachability.largestComponentShare, 1);
  assert.ok(s.budgets.length >= 8 && s.budgets.every(b => 'pass' in b));
  assert.equal(s.shared.clientLimits.throttleResults, s.limits.throttled);
  assert.ok(s.budgets.some(b => b.metric === 'clientLimits.throttleResults' && b.pass !== null), 'scored against test/budgets/targets.json');
  assert.ok(s.window60s.samples > 0);
});

test('worker pool returns the same summary as an in-process run', async () => {
  const { runMany } = require('./lib/pool');
  const set = { engine: 'abstract', duration: 200, seed: 5 };
  const strip = (s) => { const c = JSON.parse(JSON.stringify(s)); delete c.wallSec; delete c.timing; return JSON.stringify(c); };
  const local = runSim(loadScenario('single-guild', set)).summary;
  const { results, pool } = await runMany([{ scenario: 'single-guild', set, label: 'a' }, { scenario: 'tiny-friends', set, label: 'b' }], { jobs: 2 });
  assert.equal(results[0].error, undefined);
  assert.equal(strip(results[0].summary), strip(local));
  assert.equal(results[1].summary.scenario, 'tiny-friends');
  assert.equal(pool.tasks, 2);
});

test('probe scenario: one scripted event happens exactly once at the chosen time', () => {
  const { probeScenario } = require('./lib/probe');
  const base = runSim(probeScenario('single-guild', { engine: 'abstract' }, 'base', 120));
  const post = runSim(probeScenario('single-guild', { engine: 'abstract' }, 'P', 120));
  assert.equal(post.summary.items.posts, base.summary.items.posts + 1);
  assert.ok(post.world.scriptLog.some(e => e.kind === 'P' && e.t >= 660));
});

test('real addon Lua runs on the shared wasmoon runtime and converges a friend group', async (t) => {
  const { hasWasmoon } = require('./lib/lua-host');
  if (!hasWasmoon()) return t.skip('wasmoon not installed (npm install)');
  const { runSimAsync } = require('./lib/sim');
  const s = (await runSimAsync(loadScenario('tiny-friends', { engine: 'lua', luaRuntime: 'wasmoon', duration: 300 }))).summary;
  assert.equal(s.engine, 'lua');
  assert.match(s.engineStats.luaRuntime, /wasmoon/);
  assert.ok(s.convergence.settled.P >= 0.99, `posts ${s.convergence.settled.P}`);
  assert.ok(s.amplification.byKind.V.neededDeliveries > 0);
});

test('multi-threaded Lua engine: 4 workers give the same summary as the in-process engine', async (t) => {
  const { hasWasmoon } = require('./lib/lua-host');
  if (!hasWasmoon()) return t.skip('wasmoon not installed (npm install)');
  const { runSimAsync } = require('./lib/sim');
  const strip = (s) => { const c = JSON.parse(JSON.stringify(s)); delete c.wallSec; delete c.timing; delete c.engineStats.bootMs; return JSON.stringify(c); };
  // Preseeded history, cold joiners, churn and a party: exercises publish / preseed sync and every channel.
  const set = { engine: 'lua', luaRuntime: 'wasmoon', duration: 240, players: 90, 'sessions.meanSessionMin': 4, 'activity.preseed': { posts: 6, votesPerPost: 2 } };
  const one = await runSimAsync(loadScenario('backlog-catchup', { ...set, luaWorkers: 1 }));
  const four = await runSimAsync(loadScenario('backlog-catchup', { ...set, luaWorkers: 4 }));
  assert.equal(one.summary.timing.luaWorkers, 1);
  assert.equal(four.summary.timing.luaWorkers, 4);
  assert.ok(one.summary.items.posts > 0 && one.summary.world.logouts > 0, 'scenario exercises publishes and churn');
  assert.equal(strip(four.summary), strip(one.summary));
  assert.deepEqual(four.engine.sizeSamples, one.engine.sizeSamples);
});
