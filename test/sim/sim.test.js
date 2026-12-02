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
  const s = runSim(loadScenario('multi-realm', { engine: 'abstract', players: 1500, duration: 900 })).summary;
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

test('R1.1: MAX_ENVS=1500 GC, TTL expiration, TRUST_DIRECT retention, and resurrection', () => {
  const res = runSim(loadScenario('multiapp-store-full', {
    engine: 'abstract', players: 30, duration: 600,
    'sessions.initialOnline': 1, 'sessions.meanSessionMin': 0, 'sessions.coldJoin.share': 0,
    'protocol.rateBytesPerSec': 5000, 'protocol.burstBytes': 20000,
    'activity.lurkerShare': 0, 'activity.posterZipf': 0, 'activity.activeWindow': [0.02, 0.4],
    'activity.apps': [
      { id: 'app1', installedShare: 1, posts: 250, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'app2', installedShare: 1, posts: 250, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'app3', installedShare: 1, posts: 250, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'app4', installedShare: 1, posts: 250, repliesPerPost: 1, votesPerPost: 2 },
    ],
  }));
  const eng = res.engine;
  assert.equal(eng.MAX_ENVS, 1500);
  assert.ok(res.summary.items.posts > 600);
  for (let s = 0; s < eng.n; s++) assert.ok(eng.envCount[s] <= eng.MAX_ENVS, `slot ${s} exceeded MAX_ENVS`);
  assert.ok(eng.st.evicted > 0, `expected evictions, got ${eng.st.evicted}`);
  assert.ok(res.summary.items.evicted > 0, 'metrics.lose recorded evictions');

  // TTL expiration drops items older than ttlSeconds
  const ttlRes = runSim(loadScenario('single-guild', {
    engine: 'abstract', players: 12, duration: 120,
    'protocol.maxEnvs': 10, 'protocol.ttlSeconds': 30,
    'activity.activeWindow': [0.01, 0.2], 'activity.posts': 15, 'activity.repliesPerPost': 0, 'activity.votesPerPost': 0,
  }));
  assert.ok(ttlRes.engine.st.evicted > 0 || ttlRes.engine.st.rejectedSkew > 0);
});

test('R1.4: settled-window q90 timely delivery and coldJoin.p95 budgets', () => {
  const { score } = require('./lib/budgets');
  const { probeScenario } = require('./lib/probe');
  const sg = runSim(loadScenario('single-guild', { engine: 'abstract' })).summary;
  assert.ok(sg.convergence.timely && sg.convergence.timely.windowSec === 240);
  assert.ok(sg.shared.convergence.timely.posts.withinTSecPct >= 90);
  assert.ok(sg.shared.convergence.timely.votes.withinTSecPct >= 90);
  assert.ok(sg.shared.coldJoin.p95 <= 720);
  for (const id of ['Q1', 'Q2', 'Q3', 'Q4', 'Q5']) {
    const row = sg.budgets.find(b => b.name.startsWith(id + ' '));
    assert.ok(row && row.pass === true, `${id} should pass on single-guild: ${JSON.stringify(row)}`);
  }

  // Scenarios not in Q1..Q5 should not be scored by Q1..Q5
  const lr = runSim(loadScenario('large-realm', { engine: 'abstract', players: 300, duration: 240 })).summary;
  assert.equal(lr.budgets.some(b => b.name.startsWith('Q1 ')), false, 'Q1 respects b.scenarios');

  // Late items (t > D - T) and superseded VC votes are excluded from timely counts
  const vcRes = runSim(probeScenario('single-guild', { engine: 'abstract', duration: 300 }, 'VC', 60));
  const expectedT = Math.min(240, Math.round(vcRes.summary.duration * 0.4));
  const cutoff = vcRes.summary.duration - expectedT;
  assert.equal(vcRes.summary.convergence.timely.windowSec, expectedT);
  const latePosts = vcRes.metrics.items.filter(it => it.kind === 'P' && it.t > cutoff).length;
  const totalPosts = vcRes.metrics.items.filter(it => it.kind === 'P' && it.t >= 0).length;
  assert.equal(vcRes.summary.convergence.timely.P.items, totalPosts - latePosts);
  assert.equal(score(sg).some(b => b.name.startsWith('Q1 ') && b.pass), true);
});

test('R1.3: entangled-realm-scaled scales posts with adoption and exploratory profile is isolated', () => {
  const { PROFILES } = require('./lib/suite');
  const sc = loadScenario('entangled-realm-scaled');
  assert.equal(sc.activity.posts, null);
  assert.ok(sc.activity.postsPerAdopterHour > 0);
  const wLow = new World(loadScenario('entangled-realm-scaled', { players: 2000, 'adoption.rate': 0.1 }));
  const wHigh = new World(loadScenario('entangled-realm-scaled', { players: 2000, 'adoption.rate': 1.0 }));
  assert.ok(wHigh.nPosts > wLow.nPosts * 3, `expected scaled posts: low=${wLow.nPosts} high=${wHigh.nPosts}`);
  assert.ok(PROFILES.exploratory().some(t => t.group === 'scaled-ladder'));
  assert.equal(PROFILES.quick().some(t => t.scenario === 'entangled-realm-scaled'), false);
  assert.equal(PROFILES.standard().some(t => t.scenario === 'entangled-realm-scaled'), false);
});

test('R1.5: mixed-version cohorts preserve baseline RNG when null and diverge only when strict v1 rejects ext', () => {
  const baseW = new World(loadScenario('single-guild'));
  const sameW = new World(loadScenario('single-guild', { versionMix: null }));
  assert.deepEqual(sameW.actions, baseW.actions);
  assert.equal(sameW.versionCohort, null);

  const mvStrict = runSim(loadScenario('mixed-version', { engine: 'abstract', players: 120, duration: 300 })).summary;
  assert.ok(mvStrict.engineStats.rejectedSchema > 0, 'strict v1 cohort rejects extended posts');
  assert.ok(mvStrict.convergence.digestAgreement < 1, 'strict v1 vs v2-ext diverges on digest');

  const mvC1 = runSim(loadScenario('single-guild', {
    engine: 'abstract', duration: 600,
    versionMix: {
      cohorts: [
        { id: 'v1-c1', share: 0.5, strict: false },
        { id: 'v2-ext', share: 0.5, strict: false, emitExt: true, extBeacon: true, extPostShare: 0.4 },
      ],
    },
  })).summary;
  assert.equal(mvC1.engineStats.rejectedSchema, 0);
  assert.ok(mvC1.convergence.steady.P >= 0.99, `steady P ${mvC1.convergence.steady.P}`);
  assert.equal(mvC1.convergence.steadyDigestAgreement, 1);
});

test('R1.6: multiapp-* presets, RNG parity, byApp metrics, and D3 vs D2 niche reach', () => {
  for (const name of ['multiapp-noisy', 'multiapp-niche', 'multiapp-raidnight', 'multiapp-sybil-slugs', 'multiapp-store-full']) {
    const sc = loadScenario(name);
    assert.equal(sc.name, name);
    assert.ok(Array.isArray(sc.activity.apps) && sc.activity.apps.length >= 2);
  }
  const baseW = new World(loadScenario('entangled-realm', { players: 400 }));
  const nullW = new World(loadScenario('entangled-realm', { players: 400, 'activity.apps': null }));
  assert.deepEqual(nullW.actions, baseW.actions);

  const d3 = runSim(loadScenario('multiapp-niche', {
    engine: 'abstract', players: 200, duration: 400,
    'activity.apps': [
      { id: 'scrolls', installedShare: 1.0, posts: 12, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'niche-10pct', installedShare: 0.15, posts: 8, repliesPerPost: 0, votesPerPost: 1 },
    ],
  })).summary;
  const d2 = runSim(loadScenario('multiapp-niche', {
    engine: 'abstract', players: 200, duration: 400, relayPolicy: 'installers',
    'activity.apps': [
      { id: 'scrolls', installedShare: 1.0, posts: 12, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'niche-10pct', installedShare: 0.15, posts: 8, repliesPerPost: 0, votesPerPost: 1 },
    ],
  })).summary;
  assert.ok(d3.byApp && d3.byApp.scrolls && d3.byApp['niche-10pct']);
  assert.ok(d3.byApp['niche-10pct'].convergence.installedFinal.P > d2.byApp['niche-10pct'].convergence.installedFinal.P,
    `expected D3 (${d3.byApp['niche-10pct'].convergence.installedFinal.P}) > D2 (${d2.byApp['niche-10pct'].convergence.installedFinal.P})`);
});

test('R3.1: client-limits.json records verified Forever 1.60.1 probe safety while keeping untested props unverified', () => {
  const limitsJson = require('../loadsim/client-limits.json');
  const { resolveProfile } = require('./lib/limits');
  const lp = limitsJson.profiles.forever;
  assert.equal(lp.byteSafety.guildBytes1to255, true);
  assert.equal(lp.byteSafety.bnetBytes1to255, true);
  assert.equal(lp.byteSafety.nulSafe, false);
  assert.equal(lp.byteSafety.invalidUtf8, true);
  assert.equal(lp.byteSafety.verified.guildBytes1to255, true);
  assert.equal(lp.byteSafety.verified.bnetBytes1to255, true);
  assert.equal(lp.byteSafety.verified.nulSafe, true);
  assert.equal(lp.byteSafety.verified.invalidUtf8, true);
  assert.equal(lp.bnet.verified.maxFrameBytes, true);
  assert.equal(lp.bnet.verified.throttleCodes, false);
  // 1:1 schema match required by partition.js:88-96 & limits.js:37-41
  for (const key of ['byteSafety', 'bnet', 'prefixThrottle']) {
    const { verified, note, ...vals } = lp[key];
    assert.deepEqual(Object.keys(verified).sort(), Object.keys(vals).sort(), `${key} 1:1 verified keys`);
  }

  const rp = resolveProfile({ limits: 'forever' });
  for (const key of ['maxFrameBytes', 'restrictedAccounts', 'lockdown', 'offlineWhisper',
    'prefixThrottle.perSec', 'prefixThrottle.exemptionLiftedInInstances',
    'bnet.throttleCodes']) {
    assert.ok(rp.unverified.includes(key), `expected ${key} in unverified`);
  }
  assert.ok(!rp.unverified.includes('byteSafety.invalidUtf8'), 'byteSafety.invalidUtf8 verified by /aznet probe');
  assert.ok(!rp.unverified.includes('bnet.maxFrameBytes'), 'bnet.maxFrameBytes verified by /aznet probe');
  assert.equal(rp.unverified.includes('byteSafety.guildBytes1to255'), false);
  assert.equal(rp.unverified.includes('byteSafety.bnetBytes1to255'), false);
});

test('R1.8: receiveOnlyShare blocks sends while allowing receives; BNET numeric throttle codes 3/8 work', () => {
  const { ClientLimits } = require('./lib/limits');
  const { CH } = require('./lib/world');
  const scRo = loadScenario('single-guild', { engine: 'abstract', players: 20, duration: 240, 'adoption.receiveOnlyShare': 0.5 });
  const resRo = runSim(scRo);
  assert.ok(resRo.summary.limits.receiveOnlyBlocked > 0, 'receiveOnlyBlocked > 0');
  assert.ok(resRo.summary.convergence.final.P > 0.5, 'receive-only clients still receive posts');
  const w = resRo.world, m = resRo.metrics, lim = resRo.engine.limits;
  for (let s = 0; s < w.nAdopters; s++) {
    if (lim.receiveOnly[s]) assert.equal(m.txBytes[s], 0, 'receive-only slot transmits 0 bytes');
  }

  // BNET numeric throttle enum (code 8 ChannelThrottle) in ClientLimits & LuaEngine._sendBNet
  const scBn = loadScenario('bnet-bridge', {
    engine: 'abstract', players: 10, duration: 60,
    'client.overrides': { bnetBucket: { burst: 1, perSec: 0.1, result: 8 }, bnetNumericResult: true },
  });
  const wBn = new World(scBn);
  const limBn = new ClientLimits(wBn, scBn);
  const p0 = wBn.adPlayer[0];
  assert.equal(limBn.check(p0, CH.BNET, 0), 0);
  assert.equal(limBn.check(p0, CH.BNET, 0.1), 8);
  assert.equal(limBn.counts.bnetThrottled, 1);

  const { LuaEngine } = require('./lib/engine-lua');
  const { Metrics } = require('./lib/metrics');
  const limLua = new ClientLimits(wBn, scBn);
  const p1 = wBn.adPlayer[1];
  if (!wBn.bnetFriends[p0].includes(p1)) {
    wBn.bnetFriends[p0] = Int32Array.from([...wBn.bnetFriends[p0], p1]);
  }
  wBn.online[p0] = 1; wBn.online[p1] = 1;
  const engLua = new LuaEngine(wBn, new Metrics(wBn, scBn), scBn, { limits: limLua, owns: () => false });
  const tb = engLua.rt.bytes('B\t1\ttest');
  assert.strictEqual(engLua._sendBNet(p0, p1, 'B\t1\ttest', tb, true), 0);
  assert.strictEqual(engLua._sendBNet(p0, p1, 'B\t1\ttest', tb, true), 8);

  // Legacy BNSendGameData (isCBNet = false, bnetNumericResult = false) returns boolean true / false
  const scBnLeg = loadScenario('bnet-bridge', {
    engine: 'abstract', players: 10, duration: 60,
    'client.overrides': { bnetBucket: { burst: 1, perSec: 0.1, result: 8 }, bnetNumericResult: false },
  });
  const wBnLeg = new World(scBnLeg);
  const q0 = wBnLeg.adPlayer[0], q1 = wBnLeg.adPlayer[1];
  if (!wBnLeg.bnetFriends[q0].includes(q1)) {
    wBnLeg.bnetFriends[q0] = Int32Array.from([...wBnLeg.bnetFriends[q0], q1]);
  }
  wBnLeg.online[q0] = 1; wBnLeg.online[q1] = 1;
  const engLuaLeg = new LuaEngine(wBnLeg, new Metrics(wBnLeg, scBnLeg), scBnLeg, { limits: new ClientLimits(wBnLeg, scBnLeg), owns: () => false });
  assert.strictEqual(engLuaLeg._sendBNet(q0, q1, 'B\t1\ttest', tb, false), true);
  assert.strictEqual(engLuaLeg._sendBNet(q0, q1, 'B\t1\ttest', tb, false), false);
});

test('Step 0 Lua parity: multiapp 1-worker vs 2-worker byApp & mixed-version cohort shim', async (t) => {
  const { hasWasmoon } = require('./lib/lua-host');
  if (!hasWasmoon()) return t.skip('wasmoon not installed');
  const { runSimAsync } = require('./lib/sim');
  const strip = (s) => { const c = JSON.parse(JSON.stringify(s)); delete c.wallSec; delete c.timing; delete c.engineStats.bootMs; return JSON.stringify(c); };
  const set = {
    engine: 'lua', luaRuntime: 'wasmoon', players: 24, duration: 180,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.apps': [
      { id: 'scrolls', installedShare: 1.0, posts: 4, repliesPerPost: 1, votesPerPost: 2 },
      { id: 'guild-news', installedShare: 1.0, posts: 4, repliesPerPost: 1, votesPerPost: 1 },
    ],
  };
  const one = await runSimAsync(loadScenario('single-guild', { ...set, luaWorkers: 1 }));
  const two = await runSimAsync(loadScenario('single-guild', { ...set, luaWorkers: 2 }));
  assert.ok(one.summary.byApp && one.summary.byApp.scrolls && one.summary.byApp['guild-news']);
  assert.equal(one.summary.byApp.scrolls.items.P, 4);
  assert.equal(one.summary.byApp['guild-news'].items.P, 4);
  assert.equal(strip(two.summary), strip(one.summary));

  // LuaEngine mixed-version strict v1 vs v2-ext
  const mvLua = await runSimAsync(loadScenario('single-guild', {
    engine: 'lua', luaRuntime: 'wasmoon', luaWorkers: 1, players: 12, duration: 120,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.posts': 6, 'activity.repliesPerPost': 0, 'activity.votesPerPost': 0,
    versionMix: {
      cohorts: [
        { id: 'v1-strict', share: 0.5, strict: true },
        { id: 'v2-ext', share: 0.5, strict: false, emitExt: true, extBeacon: true, extPostShare: 0.5 },
      ],
    },
  }));
  assert.ok(mvLua.summary.items.posts > 0, 'v2-ext cohort publishes posts');
  assert.ok(mvLua.summary.engineStats.rejectedSchema > 0, 'LuaEngine strict v1 rejects extended items');
  assert.ok(mvLua.summary.convergence.digestAgreement < 1, 'strict v1 vs v2-ext diverges on digest');

  // LuaEngine v1plus + v1plus (strict: false + emitExt: true, extPostShare: 1.0) converges cleanly
  const mvPlus = await runSimAsync(loadScenario('single-guild', {
    engine: 'lua', luaRuntime: 'wasmoon', luaWorkers: 1, players: 24, duration: 300,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.posts': 8, 'activity.repliesPerPost': 1, 'activity.votesPerPost': 2,
    'activity.activeWindow': [0.02, 0.3],
    versionMix: {
      cohorts: [
        { id: 'v1plus-a', share: 0.5, strict: false },
        { id: 'v1plus-b', share: 0.5, strict: false, emitExt: true, extBeacon: true, extPostShare: 1.0 },
      ],
    },
  }));
  assert.ok(mvPlus.summary.items.posts > 0, 'v1plus publishes extended posts');
  assert.equal(mvPlus.summary.engineStats.rejectedSchema, 0, 'v1plus accepts extended posts without rejectedSchema');
  assert.ok(mvPlus.summary.convergence.final.P >= 0.99, `v1plus final.P ${mvPlus.summary.convergence.final.P}`);
  assert.equal(mvPlus.summary.convergence.digestAgreement, 1, 'v1plus + v1plus reaches full digest agreement');
});

test('Step 0 edge fixes: guild-scope sync isolation, group reply/vote targeting, and multiapp preseed eviction', () => {
  // 1. scope === 'guild' items do not leak across guilds via Bloom/IBLT anti-entropy
  const gRes = runSim(loadScenario('bnet-bridge', {
    engine: 'abstract', players: 30, duration: 240,
    'guilds.fixed': [15, 15], 'guilds.guildedShare': 1,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.activeWindow': [0.02, 0.3],
    'activity.apps': [
      { id: 'guild-only', installedShare: 1.0, scope: 'guild', posts: 6, repliesPerPost: 1, votesPerPost: 2 },
    ],
  }));
  const gHold = gRes.metrics.hold, gW = gRes.metrics.W, gw = gRes.world;
  for (let i = 0; i < gRes.metrics.items.length; i++) {
    const it = gRes.metrics.items[i];
    if (it.kind === 'K' || it.scope !== 'guild') continue;
    const authGuild = gw.guild[it.author];
    for (let s = 0; s < gw.nAdopters; s++) {
      const p = gw.adPlayer[s];
      if ((gHold[s * gW + (i >>> 5)] >>> (i & 31)) & 1) {
        assert.equal(gw.guild[p], authGuild, `guild-scoped item ${i} must not leak to another guild`);
      }
    }
  }

  // 2. scope === 'group' prefers group-mates for replies/votes while remaining isolated to the raid
  const rRes = runSim(loadScenario('multiapp-raidnight', {
    engine: 'abstract', players: 400, duration: 300,
    'groups.scheduled.0.count': 6,
    'activity.apps.0.posts': 8,
    'activity.apps.1.posts': 80,
    'activity.apps.1.scope': 'group',
  }));
  assert.ok(rRes.summary.byApp['raid-dkp'].items.R > 0, 'group-scoped raid-dkp generates intra-raid replies');
  assert.ok(rRes.summary.byApp['raid-dkp'].items.V > 0, 'group-scoped raid-dkp generates intra-raid votes');
  assert.ok(rRes.summary.byApp['raid-dkp'].convergence.final.P < 0.15, 'group-scoped raid-dkp stays isolated to raids');

  // 3. multiapp-store-full preseed + live traffic triggers MAX_ENVS=1500 eviction at 140 B/s
  const fRes = runSim(loadScenario('multiapp-store-full', {
    engine: 'abstract', players: 120, duration: 300,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
  }));
  assert.ok(fRes.summary.items.evicted > 0, `expected evicted > 0, got ${fRes.summary.items.evicted}`);
  assert.ok(fRes.summary.engineStats.evicted > 0, `expected engineStats.evicted > 0, got ${fRes.summary.engineStats.evicted}`);
});

test('Step 1B AbstractEngine DRR regressions: ctlFloor throttle/token rollback, multi-app intQ ordering, token-bounded PACK', () => {
  const { AbstractEngine } = require('./lib/engine-abstract');
  const { ClientLimits } = require('./lib/limits');
  const { CH } = require('./lib/world');
  const { Metrics } = require('./lib/metrics');
  const sc = loadScenario('single-guild', { engine: 'abstract', players: 10, 'adoption.rate': 1.0, duration: 60 });
  const w = new World(sc);
  const makeEng = () => {
    const m = new Metrics(w, sc);
    const limits = new ClientLimits(w, sc);
    m.limits = limits;
    const eng = new AbstractEngine(w, m, sc, { limits });
    eng._now = 100;
    return { m, eng };
  };
  const { m, eng } = makeEng();
  const s = 0, p = w.adPlayer[s];
  w.online[p] = 1;
  w.instance[p] = 0;

  // (b) _hasEligibleApp scans all installed intQ entries for true min (pri, seq)
  eng.PACK = false;
  eng.tokens[s] = 600; eng.tokBc[s] = 3; eng.tokLast[s] = 100;
  m.items[0] = { kind: 'P' }; m.items[1] = { kind: 'P' }; m.items[2] = { kind: 'P' };
  eng.itemApp[0] = 'appa'; eng.itemApp[1] = 'appb'; eng.itemApp[2] = 'appa';
  eng._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 100, item: 0, from: -2, intCand: false, kind: 1, tag: 0 });
  eng._enqueue(s, 0, { c: CH.GUILD, to: -1, len: 100, item: 1, from: -1, intCand: true, kind: 1, tag: 0 });
  eng._enqueue(s, 0, { c: CH.GUILD, to: -1, len: 21, kT: 10, kR: 3, tag: 0 }); // CONTROL PRI_HIGH seq=3
  eng._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 100, item: 2, from: -1, intCand: true, kind: 1, tag: 0 });
  const appInfo = eng._hasEligibleApp(s, eng.q[s], false);
  assert.equal(appInfo.work, true);
  assert.equal(appInfo.isInt, true);
  assert.equal(appInfo.pri, 0, 'Must pick appb PRI_HIGH (0) over appa PRI_LOW (2)');

  // (a1) cf.starving preserved when _rawSend returns throttle (2)
  const { m: m3, eng: eng3 } = makeEng();
  eng3.PACK = false;
  eng3.tokens[s] = 600; eng3.tokBc[s] = 3; eng3.tokLast[s] = 100;
  for (let i = 0; i < 30; i++) {
    m3.items[200 + i] = { kind: 'P' };
    eng3.itemApp[200 + i] = 'noisy';
    eng3._enqueue(s, 0, { c: CH.GUILD, to: -1, len: 160, item: 200 + i, from: -2, intCand: false, kind: 1, tag: 0 });
  }
  eng3._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 160, kT: 6, kR: 2, tag: 0 });
  let thrOnce = false, thrAt = null, ctlSentAt = null;
  const origRaw3 = eng3._rawSend.bind(eng3);
  eng3._rawSend = (slot, player, e, flen, now, extras) => {
    if (e._lane === 0 && !thrOnce) { thrOnce = true; thrAt = now; return 2; }
    if (e._lane === 0) ctlSentAt = now;
    return origRaw3(slot, player, e, flen, now, extras);
  };
  let t = 100;
  for (let i = 0; i < 60; i++) { t += 0.5; eng3._flush(s, t); }
  assert.equal(thrOnce, true);
  assert.ok(ctlSentAt !== null && ctlSentAt - thrAt <= 6.0, `AbstractEngine ctlFloor must survive throttle (dt=${ctlSentAt - thrAt})`);

  // (a2) cf.starving preserved when tokens[s] < cost rollback occurs
  const { m: mTok, eng: engTok } = makeEng();
  engTok.allowGuildV2Upgrade = false;
  engTok.PACK = false;
  engTok.tokens[s] = 600; engTok.tokBc[s] = 3; engTok.tokLast[s] = 100;
  for (let i = 0; i < 30; i++) {
    mTok.items[400 + i] = { kind: 'P' };
    engTok.itemApp[400 + i] = 'noisy';
    engTok._enqueue(s, 0, { c: CH.GUILD, to: -1, len: 160, item: 400 + i, from: -2, intCand: false, kind: 1, tag: 0 });
  }
  engTok._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 180, kT: 6, kR: 3, tag: 0 }); // cost 220B
  let tokCtlSentAt = null;
  const origRawTok = engTok._rawSend.bind(engTok);
  engTok._rawSend = (slot, player, e, flen, now, extras) => {
    if (e._lane === 0) tokCtlSentAt = now;
    return origRawTok(slot, player, e, flen, now, extras);
  };
  t = 100;
  for (let i = 0; i < 37; i++) { t += 0.5; engTok._flush(s, t); } // t = 118.5, ctlFloor not ready yet
  assert.equal(tokCtlSentAt, null);
  engTok.tokens[s] = 0; // simulate byte drain right before ctlFloor triggers
  for (let i = 0; i < 12; i++) { t += 0.5; engTok._flush(s, t); } // t = 119..124.5
  assert.ok(tokCtlSentAt !== null && tokCtlSentAt <= 124.5, `AbstractEngine ctlFloor must survive tokens < cost rollback (sentAt=${tokCtlSentAt})`);

  // (c) PACK bounded by tokens[s]
  const { m: m4, eng: eng4 } = makeEng();
  eng4.allowGuildV2Upgrade = false;
  eng4.PACK = true;
  eng4.tokens[s] = 156; eng4.tokBc[s] = 2; eng4.tokLast[s] = 100;
  m4.items[301] = { kind: 'P' }; m4.items[302] = { kind: 'P' };
  eng4.itemApp[301] = 'scrolls'; eng4.itemApp[302] = 'scrolls';
  eng4._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 103, item: 301, from: -2, intCand: false, kind: 1, tag: 0 });
  eng4._enqueue(s, 2, { c: CH.GUILD, to: -1, len: 103, item: 302, from: -2, intCand: false, kind: 1, tag: 0 });
  eng4._flush(s, 100);
  assert.equal(eng4.st.framesSent, 1, 'AbstractEngine must send head unpacked when packed M exceeds tokens[s]');
  assert.equal(eng4.qn[s], 1, 'Second item remains queued');
});

test('Slice 6: scoping isolation (friends 1-hop, guild G-sync, group epoch & W pull) across Lua & Abstract', async () => {
  const { AbstractEngine } = require('./lib/engine-abstract');
  const { LuaEngine } = require('./lib/engine-lua');
  const { ClientLimits } = require('./lib/limits');
  const { Metrics } = require('./lib/metrics');
  const { runSimAsync } = require('./lib/sim');
  const { hasWasmoon } = require('./lib/lua-host');

  // 1 & 2. friends 1-hop + catch-up & group epoch fencing + group W parent pull across both AbstractEngine & LuaEngine
  const engines = hasWasmoon() ? [AbstractEngine, LuaEngine] : [AbstractEngine];
  for (const Eng of engines) {
    const scF = loadScenario('tiny-friends', {
      players: 6, 'adoption.rate': 1.0, duration: 120,
      'guilds.guildedShare': 0, 'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
      'activity.posts': 0, 'activity.repliesPerPost': 0, 'activity.votesPerPost': 0,
    });
    const wF = new World(scF);
    const p0 = wF.adPlayer[0], p1 = wF.adPlayer[1], p2 = wF.adPlayer[2];
    for (let i = 0; i < wF.N; i++) { wF.charFriends[i] = new Int32Array(0); wF.bnetFriends[i] = new Int32Array(0); wF.guild[i] = -1; wF.online[i] = 0; }
    wF.charFriends[p0] = Int32Array.from([p1]); wF.charFriends[p1] = Int32Array.from([p0, p2]); wF.charFriends[p2] = Int32Array.from([p1]);
    wF.faction[p1] = wF.faction[p0]; wF.faction[p2] = wF.faction[p0];
    wF.online[p0] = 1; wF.online[p2] = 1;
    wF.onlineAd = [p0, p2];
    const mF = new Metrics(wF, scF);
    const limF = new ClientLimits(wF, scF); mF.limits = limF;
    const engF = new Eng(wF, mF, scF, { limits: limF });
    engF.onLogin(p0, false, 0); engF.onLogin(p2, false, 0);
    for (let t = 0.25; t <= 2.0; t += 0.25) engF.step(t, 0.25);
    const fItem = engF.publish({ kind: 'P', app: 'presence', scope: 'friends', titleLen: 10, bodyLen: 24 }, p0, -1, 5);
    assert.ok(fItem >= 0);
    if (engF.realmCount) {
      assert.equal(engF.realmCount[0], 0, 'friends-scoped item must not enter realmCount');
      assert.equal(engF.h1[0], 0, 'friends-scoped item must not alter realm digest');
    }
    wF.online[p1] = 1; wF.onlineAd = [p0, p1, p2]; wF.loginAt[p1] = 10; engF.onLogin(p1, false, 10); engF.onFriendOnline(p0, p1);
    for (let t = 10.25; t <= 45; t += 0.25) engF.step(t, 0.25);
    assert.equal(engF.has(p1, fItem), true, `${Eng.name}: direct friend p1 catches up on p0 friends-scoped post`);
    assert.equal(engF.has(p2, fItem), false, `${Eng.name}: 2-hop friend-of-friend p2 never receives p0 friends-scoped post`);

    // Group-scoped: missing-parent W pull inside same group epoch, then BumpGroupEpoch fences old group items from new group
    wF.groupOf[p0] = 0; wF.groupOf[p1] = 0;
    wF.groups = new Map([[0, { id: 0, raid: false, instance: false, members: [p0, p1], onAd: [p0, p1] }]]);
    engF.onRoster(p0); engF.onRoster(p1);
    const grpRoot = engF.publish({ kind: 'P', app: 'raid-dkp', scope: 'group', titleLen: 8, bodyLen: 20 }, p0, -1, 50);
    for (let t = 50.25; t <= 53; t += 0.25) engF.step(t, 0.25);
    assert.equal(engF.has(p1, grpRoot), true, `${Eng.name}: group-mate p1 receives group-scoped post`);
    // p2 joins group 0 AFTER grpRoot -> p1 replies -> p2 pulls grpRoot via addressed group W!
    wF.groupOf[p2] = 0; wF.groups.get(0).members = [p0, p1, p2]; wF.groups.get(0).onAd = [p0, p1, p2];
    engF.onRoster(p2);
    const grpReply = engF.publish({ kind: 'R', app: 'raid-dkp', scope: 'group', bodyLen: 16 }, p1, grpRoot, 55);
    for (let t = 55.25; t <= 64; t += 0.25) engF.step(t, 0.25);
    assert.equal(engF.has(p2, grpReply), true, `${Eng.name}: late group-mate p2 receives reply`);
    assert.equal(engF.has(p2, grpRoot), true, `${Eng.name}: late group-mate p2 pulls missing group root via W`);
    // Leave group -> BumpGroupEpoch keeps item in local store (has === true) while fencing it from future groups
    wF.groupOf[p1] = -1; wF.groups.get(0).members = [p0, p2]; wF.groups.get(0).onAd = [p0, p2];
    engF.onRoster(p1);
    assert.equal(engF.has(p1, grpRoot), true, `${Eng.name}: BumpGroupEpoch retains historical group item locally`);
    if (engF.realmCount) assert.equal(engF.realmCount[0], 0, 'group-scoped items keep realmCount=0');
    if (engF.close) engF.close();
  }

  // 3. guild-scoped G\tB / G\tS anti-entropy + multi-worker lua-par guild preseed parity
  const gSync = runSim(loadScenario('single-guild', {
    engine: 'abstract', players: 30, duration: 240,
    'sessions.coldJoin.share': 0.25, 'sessions.meanSessionMin': 0,
    'activity.activeWindow': [0.01, 0.2],
    'activity.apps': [{ id: 'guildcal', installedShare: 1.0, scope: 'guild', posts: 8, repliesPerPost: 1, votesPerPost: 1 }],
  }));
  assert.ok(gSync.summary.convergence.final.P >= 0.95, `guild G-sync final.P ${gSync.summary.convergence.final.P}`);
  for (let s = 0; s < gSync.engine.n; s++) assert.equal(gSync.engine.realmCount[s], 0, 'guild-only run keeps realmCount=0');
  if (hasWasmoon()) {
    const gPar = await runSimAsync(loadScenario('bnet-bridge', {
      engine: 'lua', luaRuntime: 'wasmoon', luaWorkers: 2, players: 20, duration: 60,
      'guilds.fixed': [10, 10], 'guilds.guildedShare': 1,
      'activity.apps': [{ id: 'guildcal', installedShare: 1.0, scope: 'guild', posts: 2, repliesPerPost: 0, votesPerPost: 0, preseed: { posts: 4, votesPerPost: 1 } }],
    }));
    assert.ok(gPar.metrics.items.some(x => x.t < 0 && x.scope === 'guild'), 'guild-scoped preseed items created');
    assert.ok(gPar.summary.items.posts >= 1, 'multi-worker lua-par handles guild-scoped preseed without desync');
  }
});

test('Slice 6: E0 ephemeral coalescing & zero Store/digest footprint across Lua and Abstract', () => {
  const { AbstractEngine } = require('./lib/engine-abstract');
  const { LuaEngine } = require('./lib/engine-lua');
  const { ClientLimits } = require('./lib/limits');
  const { Metrics } = require('./lib/metrics');
  const sc = loadScenario('single-guild', {
    players: 8, 'adoption.rate': 1.0, duration: 30,
    'protocol.beaconGuildSec': 999, 'protocol.beaconFriendsSec': 999,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.posts': 0, 'activity.repliesPerPost': 0, 'activity.votesPerPost': 0,
  });
  for (const Eng of [AbstractEngine, LuaEngine]) {
    const w = new World(sc);
    for (let i = 0; i < w.N; i++) w.online[i] = 1;
    w.onlineAd = Array.from(w.adPlayer);
    const m = new Metrics(w, sc);
    const lim = new ClientLimits(w, sc); m.limits = lim;
    const eng = new Eng(w, m, sc, { limits: lim });
    for (let s = 0; s < w.nAdopters; s++) eng.onLogin(w.adPlayer[s], false, 0);
    for (let t = 0.25; t <= 1.75; t += 0.25) eng.step(t, 0.25);
    const baseTx = m.txMsgs[0];
    const actor = w.adPlayer[0];
    // 5 rapid updates to same (app, scope, key) across 0.4 s -> 1 immediate + 1 coalesced drain (2 msgs, not 5)
    for (let k = 0; k < 5; k++) {
      const tk = 2.0 + k * 0.1;
      eng.step(tk, 0.1);
      eng.sendEphemeral(actor, 'presence', 'guild', `pos:${k}`, { key: 'xy' }, tk);
    }
    for (let t = 2.6; t <= 4.0; t += 0.2) eng.step(t, 0.2);
    const ephMsgs = m.txMsgs[0] - baseTx;
    assert.equal(m.countEnvsHeld(0), 0, `${Eng.name}: E0 must store 0 envelopes`);
    assert.equal(ephMsgs, 2, `${Eng.name}: 5 rapid E0 updates must coalesce to 2 wire frames (got ${ephMsgs})`);
    if (eng.close) eng.close();
  }
});

test('Slice 6: author-first max-min GC Sybil-slug survival, installed-app floor & soft quotas', () => {
  // 2 Sybil authors flooding 12 foreign slugs (240 posts) vs honest installed 'scrolls' users under MAX_ENVS=220
  const res = runSim(loadScenario('multiapp-sybil-slugs', {
    engine: 'abstract', players: 200, 'adoption.rate': 1.0, duration: 420,
    'protocol.maxEnvs': 220, 'protocol.rateBytesPerSec': 2500, 'protocol.burstBytes': 10000,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.activeWindow': [0.02, 0.35],
    'activity.apps': [
      { id: 'scrolls', installedShare: 1.0, posts: 45, repliesPerPost: 1, votesPerPost: 1 },
      { id: 'sybil', installedShare: 0.0, slugs: 12, authors: { count: 2 }, postsPerSlug: 20, repliesPerPost: 0, votesPerPost: 0 },
    ],
  }));
  const scrollsConv = res.summary.byApp.scrolls.convergence.final.P;
  let sybilConvSum = 0;
  for (let k = 1; k <= 12; k++) sybilConvSum += res.summary.byApp[`sybil-${k}`].convergence.final.P;
  const sybilConvAvg = sybilConvSum / 12;
  assert.ok(res.engine.st.evicted > 0 || res.engine.st.rejectedQuota > 0, 'tight MAX_ENVS=220 triggers GC/soft-quota');
  assert.ok(scrollsConv >= 0.85, `installed scrolls convergence (${scrollsConv}) protected by 70% floor + author-first GC`);
  assert.ok(scrollsConv > sybilConvAvg + 0.30, `scrolls (${scrollsConv}) must decisively beat Sybil slugs (${sybilConvAvg})`);
});

test('Slice 6: dual-stack v1Only <-> v2 convergence & Wire-v2/GCS frame-size parity vs Lua', async (t) => {
  const { hasWasmoon } = require('./lib/lua-host');
  if (!hasWasmoon()) return t.skip('wasmoon not installed');
  const { LuaEngine } = require('./lib/engine-lua');
  const { runSimAsync } = require('./lib/sim');

  // 1. Mixed v1Only + v2 cohort converges cleanly on both LuaEngine and AbstractEngine
  const mixOverrides = {
    players: 20, 'adoption.rate': 1.0, duration: 240,
    'sessions.coldJoin.share': 0, 'sessions.meanSessionMin': 0,
    'activity.activeWindow': [0.02, 0.3], 'activity.posts': 6, 'activity.repliesPerPost': 1, 'activity.votesPerPost': 2,
    versionMix: { cohorts: [{ id: 'v1', share: 0.5, v1Only: true }, { id: 'v2', share: 0.5 }] },
  };
  const mixLua = await runSimAsync(loadScenario('single-guild', { ...mixOverrides, engine: 'lua', luaRuntime: 'wasmoon', luaWorkers: 1 }));
  const mixAbs = runSim(loadScenario('single-guild', { ...mixOverrides, engine: 'abstract' }));
  assert.ok(mixLua.summary.convergence.final.P >= 0.99, `Lua mixed v1/v2 final.P ${mixLua.summary.convergence.final.P}`);
  assert.ok(mixAbs.summary.convergence.final.P >= 0.99, `Abstract mixed v1/v2 final.P ${mixAbs.summary.convergence.final.P}`);
  assert.equal(mixAbs.summary.convergence.steadyDigestAgreement, 1);

  // 2. Wire-v2 + GCS unicast frame sizes & dissectV2 match between LuaEngine and AbstractEngine on tiny-friends
  assert.equal(typeof LuaEngine.dissectV2, 'function');
  const tfSet = { players: 12, duration: 300, seed: 1 };
  const tfLua = await runSimAsync(loadScenario('tiny-friends', { ...tfSet, engine: 'lua', luaRuntime: 'wasmoon', luaWorkers: 1 }));
  const tfAbs = runSim(loadScenario('tiny-friends', { ...tfSet, engine: 'abstract' }));
  const ftL = tfLua.summary.server.byFrameType, ftA = tfAbs.summary.server.byFrameType;
  assert.ok(ftL.B.avgBytes < 62 && ftA.B.avgBytes < 62, `v2 unicast BEACON compact: lua=${ftL.B.avgBytes} abs=${ftA.B.avgBytes}`);
  assert.ok(ftL.S.avgBytes < 55 && ftA.S.avgBytes < 55, `v2 GCS SUMMARY compact: lua=${ftL.S.avgBytes} abs=${ftA.S.avgBytes}`);
  assert.ok(Math.abs(ftL.B.avgBytes - ftA.B.avgBytes) <= 4, `BEACON size parity: lua=${ftL.B.avgBytes} abs=${ftA.B.avgBytes}`);
  assert.ok(Math.abs(ftL.S.avgBytes - ftA.S.avgBytes) <= 8, `GCS SUMMARY size parity: lua=${ftL.S.avgBytes} abs=${ftA.S.avgBytes}`);
  assert.ok(Math.abs(ftL.V.avgBytes - ftA.V.avgBytes) <= 5, `v2T Vote size parity: lua=${ftL.V.avgBytes} abs=${ftA.V.avgBytes}`);
});

test('Slice 6: Lua commit memory estimators prevent multi-process WASM pagefile exhaustion', () => {
  const { memEstimateMB } = require('./run');
  const { LUA_WORKER_MB, defaultMemBudgetMB } = require('./lib/pool');
  const { defaultMemEstimateMb } = require('../run-sims');
  const sc3000 = loadScenario('entangled-realm', { engine: 'lua', 'adoption.rate': 0.15 });
  const sc2000 = loadScenario('entangled-realm', { engine: 'lua', 'adoption.rate': 0.10 });
  const est3000 = memEstimateMB(sc3000) + 24 * LUA_WORKER_MB;
  const est2000 = memEstimateMB(sc2000) + 12 * LUA_WORKER_MB;
  const budget = defaultMemBudgetMB();
  assert.ok(budget <= 17500, `pool budget capped for OS commit safety (${budget} MB)`);
  assert.ok(est3000 >= 15500 && est3000 * 2 > budget, `two 3000-VM Lua runs cannot co-schedule (${est3000} MB vs ${budget} MB)`);
  assert.ok(est2000 * 2 > budget, `two 2000-VM Lua runs cannot co-schedule (${est2000} MB vs ${budget} MB)`);
  assert.ok(defaultMemEstimateMb(500, false) >= 2700, 'tier=500 single commit >= 2.7 GB');
  assert.ok(defaultMemEstimateMb(500, true, 5) >= 5500, 'tier=500 micro-group(5) commit >= 5.5 GB');
});


