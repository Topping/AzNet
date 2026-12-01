#!/usr/bin/env node
'use strict';
// Reproducible Step 0 K-sweep & multiapp-* baseline runner with 5-traffic-model.md §7
// per-kind x per-channel byte & +40B/msg overhead attribution.
//
// Usage:
//   node test/sim/k-sweep.js --all --out test/sim/results
//   node test/sim/k-sweep.js --k 0,1,2,3,4,5,10 --durations 900,1800 --out test/sim/results
//   node test/sim/k-sweep.js --multiapp --out test/sim/results
//   node test/sim/k-sweep.js --quick --out test/sim/results

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { loadScenario, parseValue } = require('./lib/scenario');
const { runSim } = require('./lib/sim');
const { AbstractEngine } = require('./lib/engine-abstract');
const { Metrics, TAGS, round } = require('./lib/metrics');
const { CH_NAMES } = require('./lib/world');
const { markdownTable } = require('./lib/report');

const KINDS = ['B', 'S', 'W', 'E-P', 'E-R', 'E-V', 'E-D', 'K', 'M'];
const CHANS = ['GUILD', 'PARTY', 'RAID', 'WHISPER', 'BNET'];

function parseArgs(argv) {
  const a = {
    k: [0, 1, 2, 3, 4, 5, 10],
    durations: [900, 1800],
    players: 20000,
    adoption: 1,
    seed: 1,
    out: path.join(__dirname, 'results'),
    step: 'step0',
    multiapp: false,
    all: false,
    quick: false,
    jobs: null,
    child: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--k') a.k = argv[++i].split(',').map(Number);
    else if (arg === '--durations') a.durations = argv[++i].split(',').map(Number);
    else if (arg === '--players') a.players = Number(argv[++i]);
    else if (arg === '--adoption') a.adoption = Number(argv[++i]);
    else if (arg === '--seed') a.seed = Number(argv[++i]);
    else if (arg === '--out') a.out = path.resolve(argv[++i]);
    else if (arg === '--step') a.step = argv[++i];
    else if (arg === '--jobs') a.jobs = Number(argv[++i]);
    else if (arg === '--multiapp') a.multiapp = true;
    else if (arg === '--all') { a.all = true; a.multiapp = true; }
    else if (arg === '--quick') {
      a.quick = true;
      a.players = 4000;
      a.k = [0, 1, 2, 4];
      a.durations = [600];
    } else if (arg === '--child') a.child = JSON.parse(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return a;
}

function kindLabel(e, items) {
  const t = TAGS[e.tag];
  if (t === 'P' || t === 'R' || t === 'V' || t === 'D') return `E-${t}`;
  if (t === 'B' || t === 'S' || t === 'W' || t === 'K') return t;
  if (e.item != null && items[e.item]) return `E-${items[e.item].kind}`;
  return 'M';
}

function runInstrumented(spec) {
  const sc = loadScenario(spec.scenario, { ...spec.set, engine: 'abstract' });
  let ctx = null;
  const origRaw = AbstractEngine.prototype._rawSend;
  const origTx = Metrics.prototype._tx;

  let slotData = null;
  let metricsRef = null;

  AbstractEngine.prototype._rawSend = function (s, p, e, flen, now, extras) {
    ctx = { e, extras };
    try { return origRaw.call(this, s, p, e, flen, now, extras); }
    finally { ctx = null; }
  };

  Metrics.prototype._tx = function (sender, chan, tag, bytes) {
    if (!slotData) {
      metricsRef = this;
      const nAd = this.nAd;
      slotData = {
        totalBytes: new Float64Array(nAd),
        totalMsgs: new Float64Array(nAd),
        byKind: Object.fromEntries(KINDS.map(k => [k, new Float64Array(nAd)])),
        byKindCharged: Object.fromEntries(KINDS.map(k => [k, new Float64Array(nAd)])),
        byChan: Object.fromEntries(CHANS.map(c => [c, new Float64Array(nAd)])),
        byChanCharged: Object.fromEntries(CHANS.map(c => [c, new Float64Array(nAd)])),
        byKindChan: {},
      };
      for (const k of KINDS) {
        slotData.byKindChan[k] = Object.fromEntries(CHANS.map(c => [c, new Float64Array(nAd)]));
      }
    }
    const s = this.world.slot[sender];
    const chName = CH_NAMES[chan] || 'GUILD';
    slotData.totalBytes[s] += bytes;
    slotData.totalMsgs[s] += 1;
    if (slotData.byChan[chName]) {
      slotData.byChan[chName][s] += bytes;
      slotData.byChanCharged[chName][s] += bytes + 40;
    }

    const addPart = (kName, bShare) => {
      const oh = bytes > 0 ? 40 * (bShare / bytes) : 0;
      if (!slotData.byKind[kName]) kName = 'M';
      slotData.byKind[kName][s] += bShare;
      slotData.byKindCharged[kName][s] += bShare + oh;
      if (slotData.byKindChan[kName][chName]) slotData.byKindChan[kName][chName][s] += bShare;
    };

    if (ctx && ctx.extras && ctx.extras.length) {
      const parts = [ctx.e, ...ctx.extras];
      let partBytes = 0;
      for (const x of parts) {
        partBytes += x.len;
        addPart(kindLabel(x, this.items), x.len);
      }
      const framing = Math.max(0, bytes - partBytes);
      if (framing > 0) addPart('M', framing);
    } else if (ctx && ctx.e) {
      if (ctx.e.nf > 1) {
        const hdr = Math.min(bytes, 10);
        const pay = Math.max(0, bytes - hdr);
        addPart(kindLabel(ctx.e, this.items), pay);
        if (hdr > 0) addPart('M', hdr);
      } else {
        addPart(kindLabel(ctx.e, this.items), bytes);
      }
    } else {
      addPart(TAGS[tag] || 'M', bytes);
    }
    return origTx.apply(this, arguments);
  };

  let res;
  try {
    res = runSim(sc, {});
  } finally {
    AbstractEngine.prototype._rawSend = origRaw;
    Metrics.prototype._tx = origTx;
  }

  const w = res.world;
  const s = res.summary;
  let onlineSum = 0, clientCnt = 0;
  let totB = 0, totCharged = 0, meanRateSum = 0, meanChargedSum = 0;
  const kindRawSum = Object.fromEntries(KINDS.map(k => [k, 0]));
  const kindChgSum = Object.fromEntries(KINDS.map(k => [k, 0]));
  const kindMeanSum = Object.fromEntries(KINDS.map(k => [k, 0]));
  const chanRawSum = Object.fromEntries(CHANS.map(c => [c, 0]));
  const chanChgSum = Object.fromEntries(CHANS.map(c => [c, 0]));
  const kindChanSum = Object.fromEntries(KINDS.map(k => [k, Object.fromEntries(CHANS.map(c => [c, 0]))]));

  if (slotData) {
    for (let slot = 0; slot < w.nAdopters; slot++) {
      const sec = w.onlineSec[w.adPlayer[slot]];
      if (sec < 5) continue;
      clientCnt++;
      onlineSum += sec;
      const b = slotData.totalBytes[slot], chg = b + 40 * slotData.totalMsgs[slot];
      totB += b; totCharged += chg;
      meanRateSum += b / sec; meanChargedSum += chg / sec;
      for (const k of KINDS) {
        const kb = slotData.byKind[k][slot], kc = slotData.byKindCharged[k][slot];
        kindRawSum[k] += kb; kindChgSum[k] += kc; kindMeanSum[k] += kb / sec;
        for (const c of CHANS) kindChanSum[k][c] += slotData.byKindChan[k][c][slot];
      }
      for (const c of CHANS) {
        chanRawSum[c] += slotData.byChan[c][slot];
        chanChgSum[c] += slotData.byChanCharged[c][slot];
      }
    }
  }
  const denom = Math.max(1e-9, onlineSum);
  const cDen = Math.max(1, clientCnt);
  const r2 = (v) => Math.round(v * 100) / 100;
  const r3 = (v) => Math.round(v * 1000) / 1000;

  const byKind = {};
  for (const k of KINDS) {
    byKind[k] = {
      payloadBpsTW: r3(kindRawSum[k] / denom),
      chargedBpsTW: r3(kindChgSum[k] / denom),
      payloadBpsMean: r3(kindMeanSum[k] / cDen),
    };
  }
  const byChannel = {};
  for (const c of CHANS) {
    byChannel[c] = {
      payloadBpsTW: r3(chanRawSum[c] / denom),
      chargedBpsTW: r3(chanChgSum[c] / denom),
    };
  }
  const byKindChannelTW = {};
  for (const k of KINDS) {
    byKindChannelTW[k] = {};
    for (const c of CHANS) byKindChannelTW[k][c] = r3(kindChanSum[k][c] / denom);
  }

  const tp = s.convergence.timely && s.convergence.timely.P;
  const tv = s.convergence.timely && s.convergence.timely.V;
  const es = s.engineStats || {};

  return {
    id: spec.id,
    label: spec.label,
    scenario: sc.name,
    k: spec.k != null ? spec.k : null,
    players: sc.players,
    adopters: s.adopters,
    duration: sc.duration,
    wallSec: s.wallSec,
    items: s.items,
    tx: {
      payloadBpsTW: r3(totB / denom),
      chargedBpsTW: r3(totCharged / denom),
      payloadBpsMean: r3(meanRateSum / cDen),
      chargedBpsMean: r3(meanChargedSum / cDen),
      p99Bps: s.client.txBytesPerSec.p99,
      max1sInclOverhead: s.clientLimits.maxClient1sBytesInclOverhead,
    },
    convergence: {
      postsFinal: s.convergence.final.P,
      votesFinal: s.convergence.final.V,
      postsSteady: s.convergence.steady.P,
      votesSteady: s.convergence.steady.V,
      digestAgreement: s.convergence.digestAgreement,
      distinctDigests: s.convergence.distinctDigests,
      q90PostsWithinPct: tp ? tp.withinTSecPct : null,
      q90PostsP95: tp && tp.to90pct ? tp.to90pct.p95 : null,
      q90VotesWithinPct: tv ? tv.withinTSecPct : null,
      q90VotesP95: tv && tv.to90pct ? tv.to90pct.p95 : null,
      coldJoinP95: s.coldJoin && s.coldJoin.converged ? s.coldJoin.p95 : null,
    },
    store: {
      evicted: es.evicted || 0,
      rejectedQuota: es.rejectedQuota || 0,
      rejectedSchema: es.rejectedSchema || 0,
      accepted: es.accepted || 0,
    },
    boundaryGuildPct: s.boundary && s.boundary.guild ? r2((s.boundary.guild.reachedOfConnected || 0) * 100) : null,
    byKind,
    byChannel,
    byKindChannelTW,
    ...(s.byApp ? { byApp: s.byApp } : {}),
  };
}

function runPool(tasks, jobsOpt) {
  const totalCores = Math.max(1, jobsOpt || os.cpus().length);
  const memBudget = Math.max(2500, Math.floor((os.freemem() / 1048576) * 0.85));
  const waiting = tasks.map((_, i) => i).sort((a, b) => (tasks[b].memMB || 1500) - (tasks[a].memMB || 1500));
  const results = new Array(tasks.length);
  let running = 0, memInUse = 0, done = 0;

  return new Promise((resolve, reject) => {
    if (!tasks.length) return resolve([]);
    const pump = () => {
      while (waiting.length && running < totalCores) {
        const pos = waiting.findIndex(i => running === 0 || memInUse + (tasks[i].memMB || 1500) <= memBudget);
        if (pos < 0) break;
        const idx = waiting.splice(pos, 1)[0];
        const tk = tasks[idx];
        const mem = tk.memMB || 1500;
        running++;
        memInUse += mem;
        const argv = [];
        if (tk.heapMB) argv.push(`--max-old-space-size=${tk.heapMB}`);
        argv.push(__filename, '--child', JSON.stringify(tk));
        process.stderr.write(`  [start] ${tk.label} (est ${mem} MB) ...\n`);
        const ch = spawn(process.execPath, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '', err = '';
        ch.stdout.on('data', d => { out += d; });
        ch.stderr.on('data', d => { err += d; });
        ch.on('close', (code) => {
          running--;
          memInUse -= mem;
          done++;
          if (code !== 0) {
            return reject(new Error(`${tk.label} failed (exit ${code}): ${err || out}`));
          }
          results[idx] = JSON.parse(out);
          process.stderr.write(`  [done ${done}/${tasks.length}] ${tk.label}: ${results[idx].tx.payloadBpsMean} B/s (${results[idx].wallSec}s)\n`);
          if (done === tasks.length) resolve(results);
          else pump();
        });
      }
    };
    pump();
  });
}

function buildKSweepMd(byDuration, step = 'step0') {
  const isPost = step !== 'step0';
  const title = isPost ? '# Step 1 Post-Fix: K-Sweep Per-Kind x Per-Channel Breakdown' : '# Step 0 Baseline: K-Sweep Per-Kind x Per-Channel Breakdown';
  const cmdNote = isPost
    ? `Generated by \`node test/sim/k-sweep.js --all --step ${step} --out test/sim/results\`. Post-Step-1 measurements.`
    : 'Generated by `node test/sim/k-sweep.js`.';
  const lines = [title, ''];
  lines.push(`${cmdNote} All rates in B/s per online adopter (\`TW\` = time-weighted, \`Mean\` = mean across clients online >= 5 s, \`+40B\` = ChatThrottleLib 40 B/msg charge).`, '');
  for (const [dur, rows] of Object.entries(byDuration)) {
    lines.push(`## Duration ${dur} s (${rows[0].players} players, adoption=${rows[0].adopters / rows[0].players})`, '');
    const headers = ['K', 'Posts', 'TX Mean', '+40B Mean', 'p99 B/s', 'B', 'S', 'W', 'E-P', 'E-R', 'E-V', 'M', 'GUILD', 'WHISPER', 'BNET', 'q90 P%', 'q90 V%', 'cold p95', 'Evicted'];
    const tbl = rows.map(r => [
      r.k, r.items.posts, r.tx.payloadBpsMean, r.tx.chargedBpsMean, r.tx.p99Bps,
      r.byKind.B.payloadBpsTW, r.byKind.S.payloadBpsTW, r.byKind.W.payloadBpsTW,
      r.byKind['E-P'].payloadBpsTW, r.byKind['E-R'].payloadBpsTW, r.byKind['E-V'].payloadBpsTW, r.byKind.M.payloadBpsTW,
      r.byChannel.GUILD.payloadBpsTW, r.byChannel.WHISPER.payloadBpsTW, r.byChannel.BNET.payloadBpsTW,
      r.convergence.q90PostsWithinPct, r.convergence.q90VotesWithinPct, r.convergence.coldJoinP95, r.store.evicted,
    ]);
    lines.push(markdownTable(headers, tbl), '');
  }
  return lines.join('\n');
}

function buildMultiappMd(rows, step = 'step0') {
  const isPost = step !== 'step0';
  const title = isPost ? '# Step 1 Post-Fix: Mixed-Version & Multi-App Scenarios' : '# Step 0 Baseline: Mixed-Version & Multi-App Scenarios';
  const note = isPost
    ? `Generated by \`node test/sim/k-sweep.js --all --step ${step} --out test/sim/results\`. Post-Step-1 measurements.`
    : 'Generated by `node test/sim/k-sweep.js --multiapp`. Pre-Step-1 baseline measurements.';
  const lines = [title, ''];
  lines.push(note, '');
  const headers = ['Run', 'Players', 'Posts', 'Votes', 'TX Mean', '+40B Mean', 'p99 B/s', 'B', 'S', 'E-P', 'E-V', 'Dg%', 'Evicted', 'RejSchema', 'C1%'];
  const tbl = rows.map(r => [
    r.label, r.players, r.items.posts, r.items.votes,
    r.tx.payloadBpsMean, r.tx.chargedBpsMean, r.tx.p99Bps,
    r.byKind.B.payloadBpsTW, r.byKind.S.payloadBpsTW, r.byKind['E-P'].payloadBpsTW, r.byKind['E-V'].payloadBpsTW,
    round((r.convergence.digestAgreement || 0) * 100, 1), r.store.evicted, r.store.rejectedSchema, r.boundaryGuildPct,
  ]);
  lines.push(markdownTable(headers, tbl), '');
  for (const r of rows) {
    if (!r.byApp) continue;
    lines.push(`### ${r.label} — per-app breakdown`, '');
    const ah = ['App', 'Posts', 'Replies', 'Votes', 'Final P', 'InstFinal P', 'Retained%', 'Evicted', 'C1%'];
    const at = Object.entries(r.byApp).map(([app, v]) => [
      app, v.items.P, v.items.R, v.items.V,
      v.convergence.final.P, v.convergence.installedFinal.P,
      v.retainedPct, v.evicted,
      v.boundary && v.boundary.guild && v.boundary.guild.reachedOfConnected != null ? round(v.boundary.guild.reachedOfConnected * 100, 1) : null,
    ]);
    lines.push(markdownTable(ah, at), '');
  }
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.child) {
    const out = runInstrumented(args.child);
    process.stdout.write(JSON.stringify(out));
    return;
  }

  const runK = args.all || !args.multiapp;
  const kTasks = [];
  if (runK) {
    for (const dur of args.durations) {
      const aw = dur > 900 ? [0.01, 0.35] : [0.02, 0.7];
      for (const k of args.k) {
        const memMB = args.players >= 15000 ? (k >= 5 ? 3000 : 2500) : 1200;
        kTasks.push({
          id: `k${k}_${dur}s`,
          label: `entangled-realm K=${k} (${dur}s)`,
          scenario: 'entangled-realm',
          k,
          memMB,
          heapMB: memMB >= 2500 ? 4096 : undefined,
          set: {
            players: args.players,
            'adoption.rate': args.adoption,
            duration: dur,
            seed: args.seed,
            'activity.posts': 40 * k,
            'activity.activeWindow': aw,
          },
        });
      }
    }
  }

  const mTasks = [];
  if (args.multiapp) {
    const scaleSet = args.quick ? { players: 1000, duration: 300 } : {};
    const raidSet = args.quick ? { players: 4000, duration: 300, 'groups.scheduled.0.count': 20 } : {};
    mTasks.push(
      { id: 'mixed-version', label: 'mixed-version', scenario: 'mixed-version', set: scaleSet, memMB: 1500 },
      { id: 'multiapp-noisy', label: 'multiapp-noisy', scenario: 'multiapp-noisy', set: scaleSet, memMB: 1500 },
      { id: 'multiapp-niche-d3', label: 'multiapp-niche (D3 relay-all)', scenario: 'multiapp-niche', set: scaleSet, memMB: 1500 },
      { id: 'multiapp-niche-d2', label: 'multiapp-niche (D2 installers)', scenario: 'multiapp-niche', set: { ...scaleSet, relayPolicy: 'installers' }, memMB: 1500 },
      { id: 'multiapp-raidnight-realm', label: 'multiapp-raidnight (realm)', scenario: 'multiapp-raidnight', set: raidSet, memMB: 2600, heapMB: 4096 },
      { id: 'multiapp-raidnight-group', label: 'multiapp-raidnight (group)', scenario: 'multiapp-raidnight', set: { ...raidSet, 'activity.apps.1.scope': 'group' }, memMB: 2400, heapMB: 4096 },
      { id: 'multiapp-sybil-slugs', label: 'multiapp-sybil-slugs', scenario: 'multiapp-sybil-slugs', set: scaleSet, memMB: 1800 },
      { id: 'multiapp-store-full', label: 'multiapp-store-full', scenario: 'multiapp-store-full', set: scaleSet, memMB: 1800 }
    );
  }

  const allTasks = [...kTasks, ...mTasks];
  const allRes = await runPool(allTasks, args.jobs);
  const kRes = allRes.slice(0, kTasks.length);
  const mRes = allRes.slice(kTasks.length);

  const stepDir = path.join(args.out, args.step);
  fs.mkdirSync(stepDir, { recursive: true });

  if (kRes.length) {
    const byDur = {};
    for (const r of kRes) (byDur[r.duration] || (byDur[r.duration] = [])).push(r);
    for (const [dur, rows] of Object.entries(byDur)) {
      rows.sort((a, b) => a.k - b.k);
      fs.writeFileSync(path.join(stepDir, `k-sweep-${dur}s.json`), JSON.stringify({ generatedAt: new Date().toISOString(), duration: Number(dur), results: rows }, null, 1));
    }
    fs.writeFileSync(path.join(args.out, `${args.step}-k-sweep.md`), buildKSweepMd(byDur, args.step));
  }
  if (mRes.length) {
    const multiJson = args.step === 'step0' ? 'multiapp-baseline.json' : `multiapp-post-${args.step}.json`;
    fs.writeFileSync(path.join(stepDir, multiJson), JSON.stringify({ generatedAt: new Date().toISOString(), results: mRes }, null, 1));
    fs.writeFileSync(path.join(args.out, `${args.step}-multiapp.md`), buildMultiappMd(mRes, args.step));
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e.stack || String(e)); process.exit(1); });
}

module.exports = { runInstrumented, buildKSweepMd, buildMultiappMd };
