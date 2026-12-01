'use strict';
// Round-trip + byte-exactness + timing of lua/AzText.lua in wasmoon (PUC Lua 5.4) and fengari (Lua 5.3 in JS).
// usage: node lua_test.js <modelName> <json opts> <id> [engine=wasmoon|fengari]
const fs = require('fs'), path = require('path');
const HEAD = path.join(__dirname, '..', '..', 'aznet-head');
const K = require('./codecs.js'), D = require('./data.js'), G = require('./gen_lua.js');
const [name, optsJ, idS, engine = 'wasmoon'] = process.argv.slice(2);
const opts = JSON.parse(optsJ);
const { m, srcBytes, blob } = G.emit(name, opts, +idS);
const te = D.units('test', { pack: !!process.env.PACK });
const units = [...te.post, ...te.reply, ...te.chat];
const MAXL = { 1: 120, 2: 900, 3: 500 };
// JS reference outputs (hex) for byte-exactness
const ref = units.map((u) => K.ppmEncodeAC(m, u.fields).toString('hex'));
const LUA_SRC = fs.readFileSync(path.join(__dirname, 'lua', 'AzText.lua'), 'utf8');
const MODEL_SRC = fs.readFileSync(path.join(__dirname, 'lua', `AzTextModel_${name}.lua`), 'utf8');
const unitsLua = units.map((u) => u.fields.map((f) => [f.m, f.b.toString('utf8')]));
const script = `
local AzText = (function() ${LUA_SRC} end)()
MAXL = { [1] = 255, [2] = 900, [3] = 500 }  -- chat lines ride as marker 1 with the 255 B chat cap
${MODEL_SRC}
local t0 = os.clock()
local M = assert(AzText.Load(AzTextModels[${+idS}]))
local loadMs = (os.clock() - t0) * 1000
local function hex(s) return (s:gsub(".", function(c) return string.format("%02x", string.byte(c)) end)) end
local outHex, ok, nbytes, ncoded = {}, 0, 0, 0
local encMs, decMs, worstDec, worstLen = 0, 0, 0, 0
for ui = 1, #UNITS do
  local u = UNITS[ui]
  local fields, markers, caps, L = {}, {}, {}, 0
  for j = 1, #u do fields[#fields + 1] = u[j][1]; fields[#fields + 1] = u[j][2]; markers[j] = u[j][1]; caps[j] = MAXL[u[j][1]]; L = L + #u[j][2] end
  local a = os.clock()
  local e = AzText.Encode(M, fields)
  local b = os.clock()
  local d = AzText.Decode(M, e, markers, caps)
  local c = os.clock()
  encMs = encMs + (b - a); decMs = decMs + (c - b)
  if (c - b) > worstDec then worstDec = c - b; worstLen = L end
  local good = d ~= nil
  if good then for j = 1, #u do if d[j] ~= u[j][2] then good = false end end end
  if good then ok = ok + 1 end
  outHex[ui] = hex(e); nbytes = nbytes + L; ncoded = ncoded + #e
end
-- memory: a fresh model, before and after expanding every context
collectgarbage(); collectgarbage()
local m0 = collectgarbage("count")
local M2 = AzText.Load(AzTextModels[${+idS}])
collectgarbage(); collectgarbage()
local m1 = collectgarbage("count")
local nctx = 0
for k = 1, M2.K do for key in pairs(M2.raw[k]) do AzText.GetCtx(M2, k, key); nctx = nctx + 1 end end
collectgarbage(); collectgarbage()
local m2 = collectgarbage("count")
local memUsed = m2 - m0
local memLoad = m1 - m0
local usedCtx = 0
for k = 1, M.K do for _ in pairs(M.ctx[k]) do usedCtx = usedCtx + 1 end end
-- timing on a fixed 880 B post body (warm)
local body = UNITS[1][2] and UNITS[1][2][2] or ""
local big = nil
for ui = 1, #UNITS do local u = UNITS[ui]; if #u == 2 and #u[2][2] >= 850 then big = u; break end end
local f2 = { big[1][1], big[1][2], big[2][1], big[2][2] }
local e2 = AzText.Encode(M, f2)
local N = 1000
local a = os.clock(); for _ = 1, N do AzText.Encode(M, f2) end; local eMs = (os.clock() - a) * 1000 / N
a = os.clock(); for _ = 1, N do AzText.Decode(M, e2, {1, 2}, {120, 900}) end; local dMs = (os.clock() - a) * 1000 / N
RESULT = { nctx = nctx, usedCtxAfterTest = usedCtx, ok = ok, n = #UNITS, loadMs = loadMs, memLoadKB = memLoad, memAfterKB = memUsed, encMsTotal = encMs * 1000, decMsTotal = decMs * 1000,
  worstDecMs = worstDec * 1000, worstLen = worstLen, bytesIn = nbytes, bytesOut = ncoded, bigIn = #big[1][2] + #big[2][2], bigOut = #e2, bigEncMs = eMs, bigDecMs = dMs }
OUTHEX = outHex
`;
(async () => {
  let R, OH;
  if (engine === 'wasmoon') {
    const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));
    const lua = await new LuaFactory().createEngine();
    lua.global.set("UNITS", unitsLua);
    await lua.doString(script);
    R = lua.global.get('RESULT'); OH = lua.global.get('OUTHEX');
    lua.global.close();
  } else {
    const fengari = require(path.join(HEAD, 'node_modules', 'fengari'));
    const { lua, lauxlib, lualib, to_luastring, interop } = Object.assign({}, fengari, require(path.join(HEAD, 'node_modules', 'fengari-interop')));
    void interop; throw new Error('fengari path not implemented');
  }
  const exact = OH.filter((h, i) => h === ref[i]).length;
  console.log(JSON.stringify({ name, engine, model: { binary: blob.length, luaSource: srcBytes }, ...R, byteExactVsJS: exact }, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });
