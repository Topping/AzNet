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

test('client rules: the addon has no YELL transport under any profile; the bucket throttles', () => {
  const run = (limits) => runSim(loadScenario('capital-rush', { engine: 'abstract', duration: 300, 'client.limits': limits })).summary;
  const forever = run('forever'), classic = run('classic-yell'), none = run('none');
  for (const s of [forever, classic, none]) {
    assert.equal(s.server.byChannel.YELL.frames, 0);
    assert.equal(s.limits.invalidChatType, 0);
  }
  assert.ok(forever.server.byChannel.GUILD.frames > 0);
  assert.ok(forever.limits.unverified.length > 0, 'unverified assumptions are reported');
});

test('calibration gate: tolerance is the loosest of rel, k x Lua sd and abs; the gated set is data', () => {
  const { gateCheck, toleranceFor, loadGate } = require('./lib/calibrate');
  const t = { rel: 0.1, k: 3, abs: 0 };
  assert.equal(gateCheck(t, 100, 109, 0).pass, true);
  assert.equal(gateCheck(t, 100, 111, 0).pass, false);
  const bySd = gateCheck(t, 100, 111, 5);              // 3 x 5 = 15 > 10
  assert.equal(bySd.pass, true); assert.equal(bySd.by, 'sd');
  assert.equal(gateCheck({ rel: 0.02, k: 3, abs: 0.01 }, 0, 0.005, null).pass, true);
  // means over n seeds: the noise term is the standard error of the difference, k * sqrt((sdL^2 + sdA^2) / n)
  assert.equal(gateCheck(t, 100, 114, 5, 0, 1).pass, true);       // 3 x 5 = 15
  assert.equal(gateCheck(t, 100, 114, 5, 0, 4).pass, false);      // 3 x 2.5 = 7.5 < rel 10 < 14
  assert.equal(gateCheck(t, 100, 114, 6, 8, 1).pass, true);       // 3 x 10 = 30
  const gate = loadGate();
  for (const k of ['conv.posts', 'conv.votes', 'conv.certs', 'cold.p50', 'tx.avg', 'tx.p99', 'rx.avg', 'rx.p99',
    'B/s', 'S/s', 'W/s', 'K/s', 'E/s', 'amp.deliv/needed', 'throttled']) {
    assert.ok(toleranceFor(gate, 'single-guild', k), `${k} is gated`);
  }
  assert.equal(toleranceFor(gate, 'single-guild', 'srv.peak/s'), null);
});

test('amplification accounting is consistent and budgets are scored', () => {
  const s = runSim(loadScenario('single-guild', { engine: 'abstract' })).summary;
  const a = s.amplification;
  // Self-certifying envelopes (phase 3): an author's key travels inside its envelopes, so no K (cert) frame goes out.
  assert.equal((s.server.byFrameType.K && s.server.byFrameType.K.frames) || 0, 0, 'no cert frame on the wire');
  for (const k of ['P', 'R', 'V']) {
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

test('entangled-realm presets: one realm, guilds of 10-200, friends mostly cross-guild, 5 / 14 / 25 friends online', () => {
  const want = { 'entangled-realm-low': 5, 'entangled-realm': 14, 'entangled-realm-high': 25 };
  for (const [name, online] of Object.entries(want)) {
    const sc = loadScenario(name, { players: 6000 });
    assert.equal(sc.realms.count, 1);
    const w = new World(sc);
    let edges = 0, inGuild = 0;
    for (let i = 0; i < w.N; i++) for (const j of [...w.charFriends[i], ...w.bnetFriends[i]]) { edges++; if (w.guild[i] >= 0 && w.guild[i] === w.guild[j]) inGuild++; }
    const onlineFriends = edges / w.N * sc.sessions.initialOnline;
    assert.ok(Math.abs(onlineFriends - online) / online < 0.15, `${name}: ${onlineFriends.toFixed(1)} friends online, want ~${online}`);
    assert.ok(inGuild / edges > 0.15 && inGuild / edges < 0.35, `${name}: in-guild share ${(inGuild / edges).toFixed(2)}`);
    for (const g of w.guilds) assert.ok(g.members.length <= 200);
    assert.ok(w.guilds.filter(g => g.members.length >= 10).length >= 0.95 * w.guilds.length, 'guilds of at least 10');
    // bnet.offRealm: crossRealmShare is the share of the BNet list on rulesets that are not simulated
    let bnet = 0;
    for (let i = 0; i < w.N; i++) bnet += w.bnetFriends[i].length;
    const off = w.offRealmEdges.bnet / (w.offRealmEdges.bnet + bnet);
    assert.ok(Math.abs(off - sc.bnet.crossRealmShare) < 0.05, `off-realm share ${off.toFixed(3)} vs ${sc.bnet.crossRealmShare}`);
  }
  // off by default: a single-realm preset draws the same graph as before
  assert.equal(new World(loadScenario('large-realm', { players: 2000 })).offRealmEdges.bnet, 0);
});

test('per-role metrics: roles partition the clients, quantiles are ordered, bridges are scored', () => {
  const s = runSim(loadScenario('entangled-realm', { engine: 'abstract', players: 2000, duration: 300 })).summary;
  const r = s.roles, G = r.groups;
  assert.equal(G.all.n, r.clients);
  assert.equal((G.bridge ? G.bridge.n : 0) + (G.nonBridge ? G.nonBridge.n : 0), r.clients);
  const sum = (prefix) => Object.entries(G).filter(([k]) => k.startsWith(prefix)).reduce((a, [, g]) => a + g.n, 0);
  assert.equal(sum('degree:'), r.clients);
  assert.equal(sum('channels:'), r.clients);
  assert.equal(sum('span:'), G.bridge.n);
  assert.equal(Object.values(r.byKey).reduce((a, g) => a + g.n, 0), r.clients);
  assert.ok(r.bridgeShare > 0.5, 'an entangled realm is mostly bridges');
  for (const g of Object.values(G)) {
    for (const k of ['txBytesPerSec', 'rxBytesPerSec', 'txMsgsPerSec', 'peak1sBytesInclOverhead', 'distinctWhisperTargetsPerMinute']) {
      const q = g[k];
      assert.ok(q.p50 <= q.p95 && q.p95 <= q.p99 && q.p99 <= q.max, `${k} ${JSON.stringify(q)}`);
    }
    assert.ok(g.peak1sBytesInclOverhead.max <= s.clientLimits.maxClient1sBytesInclOverhead + 1e-9);
  }
  assert.ok(G.all.txBytesPerSec.max <= s.client.txBytesPerSec.max + 0.01);
  const sh = s.shared.roles.bridge;
  assert.equal(sh.clientLimits.maxClient1sBytesInclOverhead, G.bridge.peak1sBytesInclOverhead.max);
  assert.equal(sh.clientLimits.whisperMsgsPerSecOver60s.p99, G.bridge.whisperMsgsPerSecOver60s.p99);
  assert.ok(s.budgets.some(b => b.metric === 'roles.bridge.clientLimits.maxClient1sBytesInclOverhead' && b.pass !== null), 'bridge budget scored per run');
  const b = s.boundary.guild;
  assert.ok(b.connectedPairs <= b.pairs && b.reachedOfConnected >= 0 && b.reachedOfConnected <= 1);
  assert.equal(s.shared.boundary.guildReachedOfConnectedPct, Math.round(b.reachedOfConnected * 10000) / 100);
});

test('gate: scaling exponents, budget verdicts, micro and tier budgets', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const gate = require('./lib/gate');
  const mk = (n, tx) => ({ population: { avgAdoptersOnline: n }, client: { txBytesPerSec: { avg: tx, p99: tx }, txMsgsPerSec: { avg: 1 }, rxBytesPerSec: { avg: 1 } },
    server: { deliveriesPerAdopterOnlinePerSec: 1 }, roles: { groups: { bridge: { txBytesPerSec: { p99: tx }, distinctWhisperTargetsPerMinute: { p99: 3 } } } } });
  const pts = [100, 1000, 10000].map(n => ({ label: String(n), summary: mk(n, n / 10) }));
  const sc = gate.scalingFrom('adoption', pts);
  assert.equal(sc.find(x => x.name === 'adoption: avg TX B/s per client').exponent, 1);
  assert.equal(sc.find(x => x.name === 'adoption: avg TX msg/s per client').exponent, 0);
  assert.ok(gate.scalingFrom('mesh', pts).some(x => x.name === 'avg TX B/s per client'), 'mesh names match run-sims S1');
  const file = path.join(os.tmpdir(), `aznet-gate-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ budgets: [
    { id: 'tx', metric: 'avgClientTxBps', max: 50 },
    { id: 'floor', metric: 'convergence.postsPct', min: 99 },
    { id: 'missing', metric: 'no.such.metric', max: 1 },
    { id: 'exp', metric: 'scaling:adoption: avg TX B/s per client', max: 0.15 },
    { id: 'micro', metric: 'micro:post.framesPerOnlineNode', max: 2 },
    { id: 'tier', metric: 'avgClientTxBps', tiers: [20], max: 1 },
  ] }));
  const run = (tx, posts) => ({ label: `r${tx}`, summary: { shared: { avgClientTxBps: tx, convergence: { postsPct: posts } } } });
  const chk = gate.checkBudgets(file, { runs: [run(10, 100), run(80, 50)], scaling: sc, micro: [{ label: 'p', events: { post: { framesPerOnlineNode: 1.5 } } }] });
  fs.unlinkSync(file);
  const v = (id, tier) => chk.rows.find(r => r.id === id && r.tier === tier).verdict;
  assert.equal(v('tx', 'r10'), 'pass'); assert.equal(v('tx', 'r80'), 'FAIL');
  assert.equal(v('floor', 'r10'), 'pass'); assert.equal(v('floor', 'r80'), 'FAIL');
  assert.equal(v('missing', 'r10'), 'SKIP');
  assert.equal(v('exp', 'sweep'), 'FAIL');
  assert.equal(v('micro', 'p'), 'pass');
  assert.equal(chk.ignored, 1);
  assert.equal(chk.failed, 3);
});

test('run.js --check exits 1 on a failing budget, 0 when all pass; --write-budgets output passes', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aznet-check-'));
  const failing = path.join(dir, 'fail.json'), passing = path.join(dir, 'pass.json'), guard = path.join(dir, 'guard.json');
  fs.writeFileSync(failing, JSON.stringify({ budgets: [{ id: 'impossible', metric: 'avgClientTxBps', max: -1 }] }));
  fs.writeFileSync(passing, JSON.stringify({ budgets: [{ id: 'easy', metric: 'avgClientTxBps', max: 1e9 }, { id: 'roles', metric: 'roles.all.clients', min: 1 }] }));
  const run = (...extra) => spawnSync(process.execPath, [path.join(__dirname, 'run.js'), '-s', 'single-guild', '--engine', 'abstract', '--duration', '120', '--quiet', ...extra], { encoding: 'utf8' });
  const bad = run('--check', failing);
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  assert.match(bad.stdout, /BUDGET CHECK FAILED/);
  const good = run('--check', passing, '--write-budgets', guard);
  assert.equal(good.status, 0, good.stdout + good.stderr);
  const spec = JSON.parse(fs.readFileSync(guard, 'utf8'));
  assert.ok(spec.budgets.length > 5 && spec.budgets.every(b => b.runs && b.runs.length === 1));
  const again = run('--check', guard);
  assert.equal(again.status, 0, again.stdout);
  fs.rmSync(dir, { recursive: true, force: true });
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
  assert.ok(one.world.preseed.length > 0, 'scenario schedules preseed items');
  assert.equal(one.metrics.items.filter(x => x.t < 0).length, one.world.preseed.length, 'all preseeded items created');
  assert.equal(strip(four.summary), strip(one.summary));
  assert.deepEqual(four.engine.sizeSamples, one.engine.sizeSamples);
});

test('steady-state scoping respects realm isolation and post-percolation scaling plateau', () => {
  const gate = require('./lib/gate');
  const s = runSim(loadScenario('multi-realm', { engine: 'abstract', players: 1500, duration: 600 })).summary;
  assert.equal(s.boundary.realm.reached, 0, 'separate rulesets/realms never exchange envelopes');
  assert.ok(s.convergence.steady.P >= 0.99, `multi-realm steady P ${s.convergence.steady.P}`);
  assert.equal(s.convergence.steadyDigestAgreement, 1);

  const mk = (n, rate, deg, tx) => ({
    players: 20000, adopters: Math.round(rate * 20000),
    population: { avgAdoptersOnline: n },
    roles: { meanOnlineAdopterDegree: deg, groups: { bridge: { txBytesPerSec: { p99: tx }, distinctWhisperTargetsPerMinute: { p99: 4 } } } },
    client: { txBytesPerSec: { avg: tx, p99: tx }, txMsgsPerSec: { avg: 0.2 }, rxBytesPerSec: { avg: tx } },
    server: { deliveriesPerAdopterOnlinePerSec: 0.5 },
  });
  const pts = [
    { label: '0.01', summary: mk(100, 0.01, 0.14, 5) },
    { label: '0.2', summary: mk(2000, 0.2, 3.1, 35) },
    { label: '0.5', summary: mk(5000, 0.5, 7.4, 36) },
    { label: '1.0', summary: mk(10000, 1.0, 14.0, 35) },
  ];
  const sc = gate.scalingFrom('adoption', pts);
  assert.ok(Math.abs(sc.find(x => x.name === 'adoption: avg TX B/s per client').exponent) < 0.05);
});
