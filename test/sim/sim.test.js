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
