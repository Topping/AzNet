'use strict';
// Human-readable rendering of summaries, sweeps and calibration comparisons.

const { getPath } = require('./scenario');

function pct(x) { return x == null ? '   n/a' : (100 * x).toFixed(1).padStart(5) + '%'; }
function num(x, d = 1) { return x == null ? 'n/a' : Number(x).toFixed(d); }

function printSummary(s, log = console.log) {
  const c = s.convergence, cl = s.client, sv = s.server;
  log(`\n=== ${s.scenario} | engine=${s.engine} | ${s.players} players, ${s.adopters} AzNet (${num(100 * s.adopters / s.players, 0)}%) | ${s.duration}s sim in ${s.wallSec}s wall ===`);
  const p = s.population;
  log(`  Population : ${p.realms} realm(s), ${p.guilds} guilds (largest ${p.largestGuild}), friends ${p.charFriendMeanDegree}/BNet ${p.bnetFriendMeanDegree} avg degree, ${p.avgAdoptersOnline} adopters online avg`);
  log(`  Content    : ${s.items.posts} posts, ${s.items.replies} replies, ${s.items.votes} votes, ${s.items.trackedCerts} author certs tracked`);
  log(`  Convergence: posts ${pct(c.final.P)}  replies ${pct(c.final.R)}  votes ${pct(c.final.V)}  certs ${pct(c.final.K)}  digest-agree ${pct(c.digestAgreement)} (${c.distinctDigests} distinct)`);
  log(`    settled (>120s old): posts ${pct(c.settled.P)} replies ${pct(c.settled.R)} votes ${pct(c.settled.V)}   converged ${c.timeToConvergeAfterLastPublish == null ? 'never (in run)' : c.timeToConvergeAfterLastPublish + 's after last publish'}`);
  const sp = c.spread.P, sv2 = c.spread.V;
  log(`    time to 90% of online adopters: posts p50 ${num(sp.to90pct.p50)}s p95 ${num(sp.to90pct.p95)}s (${pct(sp.to90pct.reached)} reached) | votes p50 ${num(sv2.to90pct.p50)}s p95 ${num(sv2.to90pct.p95)}s (${pct(sv2.to90pct.reached)} reached)`);
  if (c.timely) {
    const tp = c.timely.P, tv = c.timely.V;
    log(`    timely (<=${c.timely.windowSec}s in [0, D-${c.timely.windowSec}s]): posts ${num(tp && tp.withinTSecPct, 1)}% (p95 ${num(tp && tp.to90pct && tp.to90pct.p95)}s) | votes ${num(tv && tv.withinTSecPct, 1)}% (p95 ${num(tv && tv.to90pct && tv.to90pct.p95)}s)`);
  }
  const q = (o, d = 1) => `avg ${num(o.avg, d)} p50 ${num(o.p50, d)} p95 ${num(o.p95, d)} p99 ${num(o.p99, d)} max ${num(o.max, d)}`;
  log(`  Client TX  : ${q(cl.txBytesPerSec)} B/s | ${q(cl.txMsgsPerSec, 3)} msg/s`);
  log(`  Client RX  : ${q(cl.rxBytesPerSec)} B/s | ${q(cl.rxMsgsPerSec, 3)} msg/s`);
  log(`  Peak 1s    : TX p50 ${cl.peak1s.txBytes.p50} p99 ${cl.peak1s.txBytes.p99} max ${cl.peak1s.txBytes.max} B | RX p50 ${cl.peak1s.rxBytes.p50} p99 ${cl.peak1s.rxBytes.p99} max ${cl.peak1s.rxBytes.max} B (${cl.peak1s.rxMsgs.max} msgs)`);
  log(`  Server     : ${num(sv.deliveriesPerSec)} deliveries/s (peak ${sv.peakDeliveriesPerSec}/s, ${num(sv.deliveredBytesPerSec / 1024, 2)} KB/s), ${num(sv.framesPerSec, 2)} frames/s sent, ${num(sv.deliveriesPerAdopterOnlinePerSec, 3)} deliveries/s per online adopter`);
  log('    by channel   : ' + Object.entries(sv.byChannel).filter(([, v]) => v.frames).map(([k, v]) => `${k} ${num(v.deliveriesPerSec, 2)}/s`).join('  '));
  log('    by frame type: ' + Object.entries(sv.byFrameType).filter(([, v]) => v.frames).map(([k, v]) => `${k} ${num(v.deliveriesPerSec, 2)}/s`).join('  '));
  const w = s.whispers;
  log(`  Whispers   : ${w.sent} sent, ${w.toOffline} to offline players, ${w.toNonAdopter} to players without AzNet, ${w.unreachable} unreachable | BNet ${w.bnetSent} sent, ${w.bnetToNonAdopter} to non-AzNet`);
  const cj = s.coldJoin, rj = s.rejoin;
  log(`  Cold join  : ${cj.converged}/${cj.joins} caught up (95% of backlog) p50 ${num(cj.p50)}s p95 ${num(cj.p95)}s max ${num(cj.max)}s | returning: ${rj.converged}/${rj.joins} p50 ${num(rj.p50)}s`);
  const b = s.boundary;
  log(`  Boundaries : first copy into another guild p50 ${num(b.guild.p50)}s p95 ${num(b.guild.p95)}s (${pct(b.guild.reached)} of ${b.guild.pairs}${b.guild.reachedOfConnected != null ? `; ${pct(b.guild.reachedOfConnected).trim()} of ${b.guild.connectedPairs} statically connected` : ''}) | other faction p50 ${num(b.faction.p50)}s (${pct(b.faction.reached)}) | other realm p50 ${num(b.realm.p50)}s (${pct(b.realm.reached)})`);
  const a = s.amplification;
  if (a) {
    const k = (n) => { const v = a.byKind[n]; return v.neededDeliveries ? `${n} ${num(v.deliveriesPerNeeded, 2)}x (${pct(v.duplicateRatio).trim()} dup)` : null; };
    log(`  Redundancy : ${num(a.deliveriesPerNeeded, 2)} deliveries per recipient that needed the item | ${['P', 'R', 'V', 'K'].map(k).filter(Boolean).join('  ')}`);
    log(`    wasted (duplicate) bytes ${pct(a.wastedShareOfDeliveredBytes).trim()} of delivered | control frames (B/S/W) ${pct(a.controlFramesShare).trim()} of sent | ${num(a.protocolBytesPerContentByte, 0)} protocol bytes sent per byte of user content`);
  }
  const w6 = s.window60s;
  if (w6 && w6.samples) log(`  60 s window: client msg/s p50 ${num(w6.msgsPerSec.p50, 3)} p99 ${num(w6.msgsPerSec.p99, 3)} | B/s p99 ${num(w6.bytesPerSec.p99, 0)} | distinct whisper targets per minute p50 ${num(w6.whisperTargetsPerMin.p50, 0)} p99 ${num(w6.whisperTargetsPerMin.p99, 0)} max ${num(w6.whisperTargetsPerMin.max, 0)}`);
  if (s.limits) {
    const l = s.limits;
    log(`  Client rule: ${l.profile} - ${l.throttled} throttle results, ${l.invalidChatType} sends on an invalid chat type (YELL), ${l.lockdownBlocked} blocked by encounter lockdown, ${l.receiveOnlyBlocked} from receive-only accounts`);
    if (l.unverified && l.unverified.length) log(`    unverified assumptions in this profile: ${l.unverified.join('; ')}`);
  }
  if (s.roles) printRoles(s.roles, log);
  if (s.reachability) log(`  Reachable  : largest connected component (guild + friends + same-realm BNet) holds ${pct(s.reachability.largestComponentShare).trim()} of AzNet clients; ${s.reachability.components} components, ${s.reachability.isolatedClients} isolated`);
  if (s.budgets) {
    const failed = s.budgets.filter(b => b.pass === false);
    log(`  Budgets    : ${s.budgets.filter(b => b.pass).length}/${s.budgets.filter(b => b.pass != null).length} met (test/budgets/targets.json; ${s.budgets.filter(b => b.pass == null).length} not evaluated here)`);
    for (const b of failed) log(`    ${b.hard ? 'HARD' : 'over'}  ${b.name}: ${fmtCell(b.value)} (${b.limit})`);
  }
  if (s.timing) log(`  Runtime    : setup ${s.timing.setupSec}s + run ${s.timing.runSec}s wall (${s.timing.simSecPerWallSec}x real time), CPU ${s.timing.cpuSec}s (${num(s.timing.cpuSec / Math.max(0.01, s.wallSec), 2)} cores), RSS ${s.timing.peakRssMB} MB`);
}

// Per-role table: who pays. Window columns (busiest 60 s, whisper targets) cover the sampled clients.
const ROLE_COLS = [
  ['clients', g => g.n], ['TX B/s p50', g => g.txBytesPerSec.p50], ['p99', g => g.txBytesPerSec.p99], ['max', g => g.txBytesPerSec.max],
  ['RX B/s p99', g => g.rxBytesPerSec.p99], ['TX msg/s p99', g => g.txMsgsPerSec.p99], ['RX msg/s p99', g => g.rxMsgsPerSec.p99],
  ['1s+40B p99', g => g.peak1sBytesInclOverhead.p99], ['max', g => g.peak1sBytesInclOverhead.max],
  ['nonwh60 p99', g => (g.sampled ? g.nonWhisperMsgsPerSecOver60s.p99 : null)], ['wh60 p99', g => (g.sampled ? g.whisperMsgsPerSecOver60s.p99 : null)],
  ['wtargets p99', g => (g.sampled ? g.distinctWhisperTargetsPerMinute.p99 : null)], ['max', g => (g.sampled ? g.distinctWhisperTargetsPerMinute.max : null)],
];
function printRoles(r, log = console.log) {
  log(`  Roles      : ${r.clients} clients, ${pct(r.bridgeShare).trim()} bridges, ${num(r.meanOnlineAdopterDegree, 1)} online AzNet friends + BNet friends on average`);
  log(`    (${r.definition})`);
  const rows = Object.entries(r.groups).map(([name, g]) => [name, ...ROLE_COLS.map(([, f]) => f(g))]);
  table(['  role', ...ROLE_COLS.map(c => c[0])], rows.map(x => ['  ' + x[0], ...x.slice(1)]), log);
}

// One row per run: how the bridge clients fare against the whole population.
const ROLE_SWEEP_COLS = ['online', 'online.degree', 'bridge.share', 'tx.p99', 'bridge.tx.p99', 'max1s+40', 'bridge.max1s+40', 'nonwhisper60.p99', 'bridge.nonwh60.p99', 'whisper60.p99', 'bridge.wh60.p99', 'bridge.wtargets.p99', 'guild.reached.conn'];
function printRoleSweep(points, log = console.log) {
  if (!points.length) return;
  log('\nGraph roles (bridge = AzNet client with an AzNet friend / BNet friend in another guild or faction; p99 over clients):');
  table(['run', ...ROLE_SWEEP_COLS], points.map(p => [p.label, ...ROLE_SWEEP_COLS.map(c => metricValue(p.summary, c))]), log);
}

// Metrics shown in sweep tables / calibration: label -> path into the summary.
const KEY_METRICS = {
  'adopters': 'adopters',
  'conv.posts': 'convergence.final.P',
  'conv.replies': 'convergence.final.R',
  'conv.votes': 'convergence.final.V',
  'conv.certs': 'convergence.final.K',
  'digest.agree': 'convergence.digestAgreement',
  'post.t90.p50': 'convergence.spread.P.to90pct.p50',
  'vote.t90.p50': 'convergence.spread.V.to90pct.p50',
  'post.timely.pct': 'convergence.timely.P.withinTSecPct',
  'vote.timely.pct': 'convergence.timely.V.withinTSecPct',
  'post.t90.p95': 'convergence.timely.P.to90pct.p95',
  'vote.t90.p95': 'convergence.timely.V.to90pct.p95',
  'tx.avg': 'client.txBytesPerSec.avg',
  'tx.p95': 'client.txBytesPerSec.p95',
  'tx.p99': 'client.txBytesPerSec.p99',
  'tx.max': 'client.txBytesPerSec.max',
  'rx.avg': 'client.rxBytesPerSec.avg',
  'rx.p99': 'client.rxBytesPerSec.p99',
  'txmsg.avg': 'client.txMsgsPerSec.avg',
  'rxmsg.avg': 'client.rxMsgsPerSec.avg',
  'peak.tx1s.max': 'client.peak1s.txBytes.max',
  'peak.rx1s.p99': 'client.peak1s.rxBytes.p99',
  'srv.deliv/s': 'server.deliveriesPerSec',
  'srv.peak/s': 'server.peakDeliveriesPerSec',
  'srv.frames/s': 'server.framesPerSec',
  'srv.per-adopter': 'server.deliveriesPerAdopterOnlinePerSec',
  'GUILD/s': 'server.byChannel.GUILD.deliveriesPerSec',
  'YELL/s': 'server.byChannel.YELL.deliveriesPerSec',
  'PARTY/s': 'server.byChannel.PARTY.deliveriesPerSec',
  'RAID/s': 'server.byChannel.RAID.deliveriesPerSec',
  'WHISPER/s': 'server.byChannel.WHISPER.deliveriesPerSec',
  'BNET/s': 'server.byChannel.BNET.deliveriesPerSec',
  'B/s': 'server.byFrameType.B.deliveriesPerSec',
  'S/s': 'server.byFrameType.S.deliveriesPerSec',
  'K/s': 'server.byFrameType.K.deliveriesPerSec',
  'P/s': 'server.byFrameType.P.deliveriesPerSec',
  'V/s': 'server.byFrameType.V.deliveriesPerSec',
  'whisper.offline': 'whispers.toOffline',
  'whisper.nonAzNet': 'whispers.toNonAdopter',
  'cold.p50': 'coldJoin.p50',
  'cold.p95': 'coldJoin.p95',
  'guild.hop.p50': 'boundary.guild.p50',
  'guild.reached': 'boundary.guild.reached',
  'faction.hop.p50': 'boundary.faction.p50',
  'wall.s': 'wallSec',
  'amp.deliv/needed': 'amplification.deliveriesPerNeeded',
  'amp.dup': 'amplification.duplicateRatio',
  'amp.wasted': 'amplification.wastedShareOfDeliveredBytes',
  'amp.P': 'amplification.byKind.P.deliveriesPerNeeded',
  'amp.V': 'amplification.byKind.V.deliveriesPerNeeded',
  'amp.K': 'amplification.byKind.K.deliveriesPerNeeded',
  'bytes/content': 'amplification.protocolBytesPerContentByte',
  'msg60.p99': 'window60s.msgsPerSec.p99',
  'bytes60.p99': 'window60s.bytesPerSec.p99',
  'wtargets.p99': 'window60s.whisperTargetsPerMin.p99',
  'throttled': 'limits.throttled',
  'nonwhisper60.p99': 'clientLimits.nonWhisperMsgsPerSecOver60s.p99',
  'whisper60.p99': 'clientLimits.whisperMsgsPerSecOver60s.p99',
  'max1s+40': 'clientLimits.maxClient1sBytesInclOverhead',
  'reach.share': 'reachability.largestComponentShare',
  'guild.hop.p95': 'boundary.guild.p95',
  'online': 'population.avgAdoptersOnline',
  'budgets.failed': 'budgetsFailed',
  'guild.reached.conn': 'boundary.guild.reachedOfConnected',
  'bridge.share': 'roles.bridgeShare',
  'online.degree': 'roles.meanOnlineAdopterDegree',
  'bridge.tx.p99': 'roles.groups.bridge.txBytesPerSec.p99',
  'bridge.max1s+40': 'roles.groups.bridge.peak1sBytesInclOverhead.max',
  'bridge.nonwh60.p99': 'roles.groups.bridge.nonWhisperMsgsPerSecOver60s.p99',
  'bridge.wh60.p99': 'roles.groups.bridge.whisperMsgsPerSecOver60s.p99',
  'bridge.wtargets.p99': 'roles.groups.bridge.distinctWhisperTargetsPerMinute.p99',
};

const DEFAULT_SWEEP_COLS = ['adopters', 'conv.posts', 'conv.votes', 'post.t90.p50', 'tx.avg', 'msg60.p99', 'wtargets.p99', 'srv.deliv/s', 'srv.per-adopter', 'amp.deliv/needed', 'reach.share', 'guild.reached', 'wall.s'];

function metricValue(summary, key) {
  if (key === 'budgets.failed') return summary.budgets ? summary.budgets.filter(b => b.pass === false).length : null;
  return getPath(summary, KEY_METRICS[key] || key);
}

// Least-squares slope of log(y) against log(x): the growth exponent of y in x.
function growthExponent(xs, ys) {
  const pts = xs.map((x, i) => [x, ys[i]]).filter(([x, y]) => x > 0 && y > 0);
  if (pts.length < 3) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const [x, y] of pts) { const lx = Math.log(x), ly = Math.log(y); sx += lx; sy += ly; sxx += lx * lx; sxy += lx * ly; }
  const n = pts.length, den = n * sxx - sx * sx;
  return Math.abs(den) < 1e-12 ? null : (n * sxy - sx * sy) / den;
}

function fmtCell(v) {
  if (v == null) return 'n/a';
  if (typeof v !== 'number') return String(v);
  if (Number.isInteger(v)) return String(v);
  return Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(3);
}

function table(headers, rows, log = console.log) {
  const all = [headers, ...rows].map(r => r.map(fmtCell));
  const widths = headers.map((_, c) => Math.max(...all.map(r => r[c].length)));
  const line = (r) => r.map((cell, c) => (c === 0 ? cell.padEnd(widths[c]) : cell.padStart(widths[c]))).join('  ');
  log(line(all[0]));
  log(widths.map(w => '-'.repeat(w)).join('  '));
  for (let i = 1; i < all.length; i++) log(line(all[i]));
}

function markdownTable(headers, rows) {
  const out = ['| ' + headers.join(' | ') + ' |', '|' + headers.map(() => '---').join('|') + '|'];
  for (const r of rows) out.push('| ' + r.map(fmtCell).join(' | ') + ' |');
  return out.join('\n');
}

module.exports = { printSummary, printRoles, printRoleSweep, ROLE_SWEEP_COLS, KEY_METRICS, DEFAULT_SWEEP_COLS, metricValue, table, markdownTable, fmtCell, growthExponent };
