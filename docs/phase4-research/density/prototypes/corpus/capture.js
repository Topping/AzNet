'use strict';
// Frame-corpus capture: runs the snapshot's real-Lua sim engine (unmodified Base/Store/Wire/Sync, host-backed
// fast crypto with identical wire sizes) in-process and records every frame that leaves a client.
//
//   node capture.js <outPrefix> <scenario> [key=value ...]
//   e.g. node capture.js runs/guild entangled-realm players=1200 adoption.rate=0.5 duration=900 seed=1
//
// Writes <outPrefix>.frames.jsonl (one JSON object per frame sent) and <outPrefix>.meta.json.
// Instrumentation lives only here: LuaEngine.prototype._send/_sendBNet are wrapped (host side of
// SendAddonMessage / BNSendGameData), and AzNet.Wire.Enqueue is wrapped inside every VM to record which
// Sync.lua/Store.lua line queued each payload (the "cause").
const fs = require('fs'), path = require('path');
const HEAD = path.resolve(__dirname, '..', '..', 'aznet-head');
const LIB = path.join(HEAD, 'test', 'sim', 'lib');
const { loadScenario, parseValue } = require(path.join(LIB, 'scenario'));
const { runSim } = require(path.join(LIB, 'sim'));
const { LuaEngine } = require(path.join(LIB, 'engine-lua'));
const { createRuntime } = require(path.join(LIB, 'lua-host'));

const [outPrefix, scenName, ...kv] = process.argv.slice(2);
const over = {};
for (const a of kv) { const i = a.indexOf('='); over[a.slice(0, i)] = parseValue(a.slice(i + 1)); }
over.engine = 'lua';
over.luaWorkers = 1;
const sc = loadScenario(scenName, over);

// Sync.lua / Store.lua line -> enclosing function name
const fnAt = {};
for (const f of ['Sync.lua', 'Store.lua', 'Base.lua', 'Wire.lua']) {
  const lines = fs.readFileSync(path.join(HEAD, f), 'utf8').split('\n');
  const arr = []; let cur = '?';
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:local\s+)?function\s+([\w.:]+)/.exec(lines[i]);
    if (m && /^(local )?function/.test(lines[i])) cur = m[1];
    arr[i + 1] = cur;
  }
  fnAt[f] = arr;
}
function causeName(s) {   // "Sync.lua:1145|Sync.lua:1700" -> "forwardDirtyBridges@1145<Y.Tick@1700"
  if (!s) return null;
  return s.split('|').filter(Boolean).map(x => { const [f, l] = x.split(':'); return `${(fnAt[f] || [])[+l] || f}@${f.replace('.lua', '')}:${l}`; }).join('<');
}

// per-sender payload -> cause; chunk slice -> cause
const causeOf = new Map();   // key sender + '\0' + payload (or 'C' slice) -> {c, pri, serve, dk}
let causeN = 0;
function note(i, payload, c, pri, serve, dk) {
  const rec = { c, pri, serve, dk };
  causeOf.set(i + '\0' + payload, rec);
  if (payload.length > 250) for (let s = 0; s < payload.length; s += 215) causeOf.set(i + '\0C' + payload.slice(s, s + 215), rec);
  if (++causeN > 400000) { causeOf.clear(); causeN = 0; }
}
function lookup(i, payload) { return causeOf.get(i + '\0' + payload) || null; }

const WRAP = `
local W = AzNet.Wire
local orig = W.Enqueue
W.Enqueue = function(payload, chatType, target, priority, dedupKey, serve)
  local c = {}
  for lvl = 2, 12 do
    local inf = debug.getinfo(lvl, "Sl")
    if not inf then break end
    local src = inf.source or ""
    local f = string.match(src, "^@AzNet/(%w+%.lua)$")
    if f and f ~= "Wire.lua" then c[#c + 1] = f .. ":" .. tostring(inf.currentline); if #c >= 3 then break end end
  end
  if type(payload) == "string" then
    __hostNote(payload, table.concat(c, "|"), priority or 2, serve and 1 or 0, tostring(dedupKey or ""))
  end
  return orig(payload, chatType, target, priority, dedupKey, serve)
end
`;

const out = fs.openSync(outPrefix + '.frames.jsonl', 'w');
let buf = [], nFrames = 0, nBytes = 0;
function flush() { if (buf.length) { fs.writeSync(out, buf.join('')); buf = []; } }
let engineRef = null;

function partsOf(text) {
  // mirrors Wire.ReceiveFrame's M parser
  const parts = []; let pos = 1;
  while (pos < text.length && text[pos] === '\t') {
    const colon = text.indexOf(':', pos + 1); if (colon < 0) break;
    const len = Number(text.slice(pos + 1, colon)); if (!(len > 0)) break;
    parts.push(text.slice(colon + 1, colon + 1 + len)); pos = colon + 1 + len;
  }
  return parts;
}
function causesFor(i, text) {
  if (text.startsWith('M\t')) return partsOf(text).map(p => { const r = lookup(i, p); return r ? { cause: causeName(r.c), pri: r.pri, serve: r.serve, dk: r.dk } : null; });
  if (text.startsWith('C\t')) {
    const t = text.split('\t'); const slice = t.slice(4).join('\t');
    const r = causeOf.get(i + '\0C' + slice); return r ? [{ cause: causeName(r.c), pri: r.pri, serve: r.serve, dk: r.dk }] : [null];
  }
  const r = lookup(i, text); return [r ? { cause: causeName(r.c), pri: r.pri, serve: r.serve, dk: r.dk } : null];
}

function record(i, chan, dest, status, tb, text, aud) {
  const w = engineRef.world;
  const rec = {
    n: nFrames, t: +engineRef.t.toFixed(2), from: i, fromName: engineRef.fullName(i), chan,
    to: dest, toName: dest >= 0 ? engineRef.fullName(dest) : null, aud: aud || undefined, status,
    len: tb.length, tag: text[0] === 'E' ? 'E' + text[2] : text[0], b64: Buffer.from(tb).toString('base64'),
    why: causesFor(i, text),
    guild: w.guild[i],
  };
  buf.push(JSON.stringify(rec) + '\n'); nFrames++; nBytes += tb.length;
  if (buf.length >= 2000) flush();
}

const origSend = LuaEngine.prototype._send;
LuaEngine.prototype._send = function (i, text, chatType, target, tb) {
  const r = origSend.call(this, i, text, chatType, target, tb);
  if (r === 0) {
    if (chatType === 'WHISPER') {
      const dest = this.nameToPlayer.get(target.replace(/ .*$/, ''));
      const w = this.world;
      const status = !w.online[dest] ? 'offline' : (!w.adopter[dest] ? 'nonAdopter' : 'ok');
      record(i, 'WHISPER', dest, status, tb, text);
    } else {
      const aud = this.world.audience(i, { GUILD: 0 }[chatType] !== undefined ? require(path.join(LIB, 'world')).CH.GUILD : require(path.join(LIB, 'engine-lua')).CHAN_BY_NAME[chatType]);
      let nAd = 0; if (aud) for (const p of aud) if (p !== i && this.world.adopter[p] && this.world.online[p]) nAd++;
      record(i, chatType, -1, 'ok', tb, text, nAd);
    }
  }
  return r;
};
const origBN = LuaEngine.prototype._sendBNet;
LuaEngine.prototype._sendBNet = function (i, dest, text, tb) {
  const r = origBN.call(this, i, dest, text, tb);
  if (r) record(i, 'BNET', dest, this.world.adopter[dest] ? 'ok' : 'nonAdopter', tb, text);
  return r;
};
const origVm = LuaEngine.prototype._vm;
LuaEngine.prototype._vm = function (i) {
  const had = this.vms[i];
  engineRef = this;
  const vm = origVm.call(this, i);
  if (!had) vm.exec(WRAP, '@density/wrap.lua');
  return vm;
};

(async () => {
  const nAd = Math.max(2, Math.min(sc.players, Math.round(sc.adoption.rate * sc.players)));
  const rt = await createRuntime('wasmoon', nAd + 8);
  const origNew = rt.newVM.bind(rt);
  rt.newVM = (user, fns) => origNew(user, { ...fns, __hostNote(p, a) { note(user.i, a.str(1), a.str(2), a.int(3), a.int(4), a.str(5)); } });
  const t0 = Date.now();
  const res = runSim(sc, { runtime: rt, progress: true });
  flush(); fs.closeSync(out);
  const s = res.summary;
  const meta = {
    scenario: scenName, overrides: over, seed: sc.seed, players: sc.players, duration: sc.duration,
    adopters: res.world.nAdopters, wallSec: (Date.now() - t0) / 1000, frames: nFrames, bytes: nBytes,
    engineStats: s.engineStats, luaRuntime: s.engineStats && s.engineStats.luaRuntime,
    meanOnlineAdopters: s.population && s.population, items: res.metrics.itemCls ? res.metrics.itemCls.length : undefined,
  };
  fs.writeFileSync(outPrefix + '.meta.json', JSON.stringify(meta, null, 1));
  fs.writeFileSync(outPrefix + '.summary.json', JSON.stringify(s, null, 1));
  console.log(JSON.stringify({ frames: nFrames, bytes: nBytes, adopters: res.world.nAdopters, wall: meta.wallSec }));
})().catch(e => { console.error(e); process.exit(1); });
