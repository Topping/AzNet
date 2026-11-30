'use strict';
// worker_threads entry: hosts one Partition (a subset of the players' Lua VMs) and executes step phases on
// request of the coordinator in load-sim.js. Protocol (request -> reply, strictly one at a time):
//   { cmd: 'step', inbound, end }  -> { out }      beginStep(inbound); if end: endStep() and return outbound
//   { cmd: 'exec', idx, code, ord } -> { result }  run a scheduled user action on an owned player
//   { cmd: 'end' }                  -> { out }      endStep()
//   { cmd: 'finish', publishedIds } -> { fin }      final metrics / state of the owned players

const { parentPort, workerData } = require('node:worker_threads');
const harness = require('../harness-env');
const { Partition } = require('./partition');

async function createRuntime(kind) {
  if (kind === 'fengari') return require('./runtime-fengari').create(harness.fengari);
  if (kind === 'wasmoon') return require('./runtime-wasmoon').create();
  throw new Error(`unknown runtime: ${kind}`);
}

(async () => {
  const { cfg, opts, partIndex, partCount } = workerData;
  const rt = await createRuntime(opts.runtime);
  if (rt.prepare) {
    let owned = 0;
    for (let i = 0; i < cfg.numPlayers; i++) if (i % partCount === partIndex) owned++;
    await rt.prepare(owned);
  }
  const sources = harness.AZNET_FILES.map(f => ({ name: '@AzNet/' + f, code: harness.readAddonFile(f) }));
  const part = new Partition(cfg, { ...opts, rt, sources, partIndex, partCount });
  const snaps = new Map();

  parentPort.on('message', (msg) => {
    try {
      switch (msg.cmd) {
        case 'step': {
          part.beginStep(msg.inbound);
          parentPort.postMessage({ out: msg.end ? part.endStep() : null });
          break;
        }
        case 'exec':
          parentPort.postMessage({ result: part.exec(msg.idx, msg.code, msg.ord, msg.cause) });
          break;
        case 'end':
          parentPort.postMessage({ out: part.endStep() });
          break;
        case 'finish':
          parentPort.postMessage({ fin: part.finish(msg.finishArgs) });
          break;
        case 'snap':
          snaps.set(msg.id, part.snapshot());
          parentPort.postMessage({ ok: true });
          break;
        case 'restore':
          part.restore(snaps.get(msg.id));
          parentPort.postMessage({ ok: true });
          break;
        case 'dropSnap':
          snaps.delete(msg.id);
          parentPort.postMessage({ ok: true });
          break;
        case 'setTimes': {
          const p = part.players[msg.idx];
          p.joinAt = msg.joinAt; p.leaveAt = msg.leaveAt; p.rejoinAt = msg.rejoinAt;
          parentPort.postMessage({ ok: true });
          break;
        }
        default:
          throw new Error(`unknown worker command: ${msg.cmd}`);
      }
    } catch (e) {
      parentPort.postMessage({ error: e && e.stack ? e.stack : String(e) });
    }
  });
  parentPort.postMessage({ ready: true });
})().catch((e) => {
  parentPort.postMessage({ error: e && e.stack ? e.stack : String(e) });
});
