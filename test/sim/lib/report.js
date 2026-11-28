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
  log(`  Boundaries : first copy into another guild p50 ${num(b.guild.p50)}s p95 ${num(b.guild.p95)}s (${pct(b.guild.reached)} of ${b.guild.pairs}) | other faction p50 ${num(b.faction.p50)}s (${pct(b.faction.reached)}) | other realm p50 ${num(b.realm.p50)}s (${pct(b.realm.reached)})`);
  if (s.timing) log(`  Runtime    : setup ${s.timing.setupSec}s + run ${s.timing.runSec}s (${s.timing.simSecPerWallSec}x real time), RSS ${s.timing.peakRssMB} MB`);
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
};

const DEFAULT_SWEEP_COLS = ['adopters', 'conv.posts', 'conv.votes', 'digest.agree', 'post.t90.p50', 'tx.avg', 'tx.p99', 'peak.tx1s.max', 'srv.deliv/s', 'srv.per-adopter', 'whisper.nonAzNet', 'cold.p50', 'wall.s'];

function metricValue(summary, key) { return getPath(summary, KEY_METRICS[key] || key); }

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

module.exports = { printSummary, KEY_METRICS, DEFAULT_SWEEP_COLS, metricValue, table, markdownTable, fmtCell };
