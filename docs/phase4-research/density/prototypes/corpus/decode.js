'use strict';
// Decodes a frames.jsonl with the addon's own Lua decoders and writes fields.jsonl (one line per frame, same n).
//   node decode.js <in.frames.jsonl> <out.fields.jsonl>
// Decoder VM = a fully initialised AzNet client from the snapshot's sim engine (tiny single-guild run).
// Decoders used: Wire.DecodeEnvelope, Wire.Unesc/B64FromWire/HexFromWire/BloomFromWire, Store.DecodeBuckets,
// Store.MakeEnvId, A.DecodeInt, A.UnpackText, and the exact string.match patterns of Sync.lua handlePayload
// (B, S, W) and Store.lua parsePayload (P/R/V/D bodies, a local function there). C frames are reassembled per
// (sender, msgId) like Wire.ReceiveFrame and the assembled payload is decoded on the frame that completes it.
const fs = require('fs'), path = require('path'), readline = require('readline');
const HEAD = path.resolve(__dirname, '..', '..', 'aznet-head');
const LIB = path.join(HEAD, 'test', 'sim', 'lib');
const { loadScenario } = require(path.join(LIB, 'scenario'));
const { runSim } = require(path.join(LIB, 'sim'));
const { luaLit } = require(path.join(LIB, 'engine-lua'));
const { createRuntime } = require(path.join(LIB, 'lua-host'));

const DEC = String.raw`
local A = AzNet; local W, S = A.Wire, A.Store
local fmt, byte = string.format, string.byte
local function hex(s) return (string.gsub(s or "", ".", function(c) return fmt("%02x", byte(c)) end)) end
local function q(s)
  s = tostring(s)
  return '"' .. string.gsub(s, '[%c"\\\128-\255]', function(c) return fmt("\\u%04x", byte(c)) end) .. '"'
end
local function obj(t, order)
  local o = {}
  for _, k in ipairs(order) do local v = t[k]
    if v ~= nil then
      local tv = type(v)
      if tv == "number" then v = fmt("%.0f", v) == tostring(v) and fmt("%.0f", v) or tostring(v)
      elseif tv == "boolean" then v = tostring(v)
      elseif tv == "table" then v = v.__raw or "null"
      else v = q(v) end
      o[#o + 1] = q(k) .. ":" .. v
    end
  end
  return "{" .. table.concat(o, ",") .. "}"
end
local function arr(t, isStr) local o = {}; for i, v in ipairs(t) do o[i] = isStr and q(v) or tostring(v) end; return { __raw = "[" .. table.concat(o, ",") .. "]" } end
local function popcount(raw) local n = 0; for i = 1, #raw do local b = byte(raw, i); while b > 0 do n = n + (b % 2); b = math.floor(b / 2) end end; return n end

local function body(kind, bw)
  if kind == "P" then
    local app, board, tP, bP, tags = string.match(bw, "^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)$")
    if not app then return { __raw = "null" } end
    return { __raw = obj({ app = app, board = board, titlePacked = tP, bodyPacked = bP, title = A.UnpackText(tP), body = A.UnpackText(bP), tags = tags },
      { "app", "board", "title", "body", "titlePacked", "bodyPacked", "tags" }) }
  elseif kind == "R" then
    local app, root, parent, bP = string.match(bw, "^([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
    if not app then return { __raw = "null" } end
    return { __raw = obj({ app = app, root = root, parent = parent, bodyPacked = bP, body = A.UnpackText(bP) }, { "app", "root", "parent", "body", "bodyPacked" }) }
  elseif kind == "V" then
    local target, v = string.match(bw, "^([%w_%-]+)\t([%+%-]?%d)$")
    return { __raw = obj({ target = target, val = tonumber(v) }, { "target", "val" }) }
  elseif kind == "D" then
    return { __raw = obj({ target = string.match(bw, "^([%w_%-]+)$") }, { "target" }) }
  end
  return { __raw = "null" }
end

function __decE(line)
  local e = W.DecodeEnvelope(line)
  if not e then return obj({ t = "E", err = "decode" }, { "t", "err" }) end
  local id = S.MakeEnvId(e.kind, e.author, e.kid, e.ts, e.wire)
  return obj({ t = "E", kind = e.kind, author = e.author, kid = e.kid, pub = e.pub, ts = e.ts, pow = e.pow, powN = A.DecodeInt(e.pow),
    sig = e.sig, id = id, itemKey = S.ItemKey(id, e.ts), wire = e.wire, body = body(e.kind, e.wire) },
    { "t", "kind", "author", "kid", "pub", "ts", "pow", "powN", "sig", "id", "itemKey", "body", "wire" })
end

function __dec(line)
  local tag = string.sub(line, 1, 2)
  if tag == "E\t" then return __decE(line) end
  if tag == "B\t" then
    local verS, scope, kidF, digestF, cntS, maxTs64, pubF, vecF =
      string.match(line, "^B\t(%d+)(%u%d)\t([^\t]+)\t([^\t]+)\t(%d+)\t([%w_%-]+)\t([^\t]+)\t?([^\t]*)$")
    if not verS then return obj({ t = "B", err = "decode" }, { "t", "err" }) end
    local kid, digest, pub = W.B64FromWire(kidF, W.KID_BYTES), W.HexFromWire(digestF, 8), W.B64FromWire(pubF, W.PUB_BYTES)
    local b = (vecF and vecF ~= "") and S.DecodeBuckets(W.Unesc(vecF)) or nil
    return obj({ t = "B", ver = tonumber(verS), scope = scope, kid = kid, digest = digest, count = tonumber(cntS), maxTs = A.DecodeInt(maxTs64),
      pub = pub, kidMatchesPub = (pub and A.Crypto.KeyId(pub) == kid) or false,
      bSums = b and arr(b.sums) or nil, bCnts = b and arr(b.cnts) or nil },
      { "t", "ver", "scope", "kid", "digest", "count", "maxTs", "pub", "kidMatchesPub", "bSums", "bCnts" })
  end
  if tag == "S\t" then
    local sKind, digestF, shard, bfF, addr, svF =
      string.match(line, "^S\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)\t?([^\t]*)\t?([^\t]*)$")
    if not sKind then return obj({ t = "S", err = "decode" }, { "t", "err" }) end
    local dig, bfEnc = W.HexFromWire(digestF, 8), W.BloomFromWire(bfF)
    local salt = string.match(bfF, "^([%w_%-]+):")
    local raw = A.B64Decode(string.match(bfEnc or "", ":(.*)$") or "") or ""
    local sIdx, sBits = string.match(shard, "^(%d+)%.(%d+)$")
    local sv = W.Unesc(svF or "")
    local sSum, sCnt
    if #sv == 3 then sSum = byte(sv, 1) * 256 + byte(sv, 2); sCnt = byte(sv, 3) end
    return obj({ t = "S", kind = sKind, digest = dig, shardIdx = tonumber(sIdx), shardBits = tonumber(sBits), salt = salt, saltN = A.DecodeInt(salt),
      bloomHex = hex(raw), bloomOnes = popcount(raw), addressee = addr, shardSum = sSum, shardCnt = sCnt },
      { "t", "kind", "digest", "shardIdx", "shardBits", "salt", "saltN", "bloomOnes", "addressee", "shardSum", "shardCnt", "bloomHex" })
  end
  if tag == "W\t" then
    local list, addr = string.match(line, "^W\t([^\t]*)\t?([^\t]*)$")
    local ids = {}
    for id in string.gmatch(list or "", "[%w_%-]+") do ids[#ids + 1] = id end
    return obj({ t = "W", ids = arr(ids, true), addressee = addr }, { "t", "ids", "addressee" })
  end
  if tag == "K\t" then return obj({ t = "K" }, { "t" }) end
  return obj({ t = "?" }, { "t" })
end
`;

function splitM(text) {   // mirrors Wire.ReceiveFrame's M parser
  const parts = []; let pos = 1;
  while (pos < text.length && text[pos] === '\t') {
    const colon = text.indexOf(':', pos + 1); if (colon < 0) break;
    const lenStr = text.slice(pos + 1, colon); if (!/^\d+$/.test(lenStr)) break;
    const len = Number(lenStr); parts.push({ off: colon + 1, hdr: colon + 1 - pos, len, text: text.slice(colon + 1, colon + 1 + len) });
    pos = colon + 1 + len;
  }
  return parts;
}

async function main() {
  const [inF, outF] = process.argv.slice(2);
  const sc = loadScenario('single-guild', { engine: 'lua', luaWorkers: 1, duration: 1, players: 4, 'guilds.fixed': [4] });
  const rt = await createRuntime('wasmoon', 8);
  const res = runSim(sc, { runtime: rt });
  const vm = res.engine.vms.find(Boolean);
  vm.exec(DEC, '@density/decode.lua');
  const dec = (payloads) => {
    const code = 'local o = {}\n' + payloads.map((p, k) => `o[${k + 1}] = __dec(${luaLit(p)})`).join('\n') + '\nreturn table.concat(o, "\\0")';
    return vm.exec(code).split('\0').map(s => JSON.parse(s));
  };
  const out = fs.createWriteStream(outF);
  const rl = readline.createInterface({ input: fs.createReadStream(inF), crlfDelay: Infinity });
  const reasm = new Map();   // from:msgId -> {tot, parts}
  let batch = [];
  const flushBatch = () => {
    const payloads = [];
    for (const b of batch) for (const p of b.payloads) payloads.push(p);
    const decoded = payloads.length ? dec(payloads) : [];
    let k = 0;
    for (const b of batch) {
      const rec = b.rec;
      if (b.kind === 'M') rec.parts.forEach(pt => { pt.dec = decoded[k++]; });
      else if (b.kind === 'C') { if (b.payloads.length) { rec.assembled.dec = decoded[k++]; } }
      else rec.dec = decoded[k++];
      out.write(JSON.stringify(rec) + '\n');
    }
    batch = [];
  };
  for await (const line of rl) {
    if (!line) continue;
    const f = JSON.parse(line);
    const text = Buffer.from(f.b64, 'base64').toString('latin1');
    const rec = { n: f.n, t: f.t, from: f.from, chan: f.chan, to: f.to, tag: f.tag, len: f.len, now: Math.floor(f.t) + 1700000000 };
    if (text.startsWith('M\t')) {
      const parts = splitM(text);
      rec.parts = parts.map(p => ({ len: p.len, hdr: p.hdr, tag: p.text[0] === 'E' ? 'E' + p.text[2] : p.text[0] }));
      batch.push({ rec, kind: 'M', payloads: parts.map(p => p.text) });
    } else if (text.startsWith('C\t')) {
      const m = /^C\t([\w-]+)\t(\d+)\t(\d+)\t/.exec(text);
      const slice = text.slice(m[0].length);
      Object.assign(rec, { msgId: m[1], i: +m[2], tot: +m[3], hdr: m[0].length, slice: slice.length });
      // reassemble per (sender, msgId, receiver) - the sender re-sends the same chunks to many destinations
      const key = f.from + ':' + m[1] + ':' + f.chan + ':' + f.to;
      let r = reasm.get(key); if (!r) { r = { tot: +m[3], parts: [], got: 0 }; reasm.set(key, r); }
      if (!r.parts[+m[2]]) { r.parts[+m[2]] = slice; r.got++; }
      const payloads = [];
      if (r.got === r.tot) { const a = r.parts.slice(1).join(''); reasm.delete(key); rec.assembled = { len: a.length, tag: a[0] === 'E' ? 'E' + a[2] : a[0] }; payloads.push(a); }
      batch.push({ rec, kind: 'C', payloads });
    } else {
      batch.push({ rec, kind: 'X', payloads: [text] });
    }
    if (batch.length >= 300) flushBatch();
  }
  flushBatch();
  out.end();
  console.error('open reassemblies at end:', reasm.size);
}
main().catch(e => { console.error(e); process.exit(1); });
