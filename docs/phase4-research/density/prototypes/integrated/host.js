'use strict';
// wasmoon (PUC Lua 5.4 in wasm) host for the integrated v2 prototype. Loads, read-only:
//   repo-root Base.lua + Crypto.lua, control lane proto.lua, text lane AzText.lua + model o2m_pack (id 5),
//   then wire2.lua. A LuaBitOp-like `bit` shim stands in for WoW's C `bit` library (signed 32-bit results).
const fs = require('fs'), path = require('path');
const PROTOS = path.resolve(__dirname, '..');
const HEAD = path.resolve(__dirname, '..', '..', '..', '..', '..');
const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));
const STUB = `
AzNet = {}
GetServerTime = function() return __NOW or 1700000000 end
GetTime = function() return os.clock() end
UnitFullName = function() return "Proto", "Host" end
UnitName = UnitFullName
GetCurrentRegion = function() return 1 end
C_GameRules = { IsGameRuleActive = function() return false end }
Enum = { GameRule = { PvPRuleset = 1, RPRuleset = 2, HardcoreRuleset = 3 } }
InCombatLockdown = function() return false end
`;
const BIT_SHIM = `
local function s32(x) x = x & 0xffffffff; if x >= 0x80000000 then return x - 0x100000000 end; return x end
local function i(x) return math.floor(x) end
bit = {
  band = function(a, b, c, d) local r = i(a) & i(b); if c then r = r & i(c); if d then r = r & i(d) end end; return s32(r) end,
  bor  = function(a, b, c, d) local r = i(a) | i(b); if c then r = r | i(c); if d then r = r | i(d) end end; return s32(r) end,
  bxor = function(a, b, c, d) local r = i(a) ~ i(b); if c then r = r ~ i(c); if d then r = r ~ i(d) end end; return s32(r) end,
  bnot = function(a) return s32(~i(a)) end,
  lshift = function(a, n) return s32((i(a) & 0xffffffff) << (n % 32)) end,
  rshift = function(a, n) return s32((i(a) & 0xffffffff) >> (n % 32)) end,
  arshift = function(a, n) local x = s32(i(a)); return s32(x >> (n % 32) | (x < 0 and ~(0xffffffff >> (n % 32)) or 0)) end,
  tobit = function(a) return s32(i(a)) end,
}
`;
async function create(opts = {}) {
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  const mount = async (p, content) => factory.mountFile(p, content);
  await lua.doString(BIT_SHIM);
  await lua.doString(STUB);
  for (const f of ['Base.lua', 'Crypto.lua']) {
    let src = fs.readFileSync(path.join(HEAD, f));
    if (f === 'Crypto.lua' && opts.exportCrypto) {
      src = Buffer.concat([src, Buffer.from('\nC.__int = { powG = powG, powY = powY, mulModP = mulModP, mulModQ = mulModQ, hashModQ = hashModQ, subModQ = subModQ, bytes16ToQ = bytes16ToQ, qToBytes16 = qToBytes16, bytes24ToLimbs8 = bytes24ToLimbs8, limbs8ToBytes24 = limbs8ToBytes24, cmpQ = cmpQ, cmp8 = cmp8, isZeroQ = isZeroQ, isOne8 = isOne8, isZero8 = isZero8, Q = Q, Q_HI = Q_HI, Q_MINUS_1 = Q_MINUS_1, P = P, P_MINUS_1 = P_MINUS_1, G = G, cacheValidPub = cacheValidPub }\n')]);
    }
    await mount('/' + f, src);
    await lua.doFile('/' + f);
  }
  await mount('/proto.lua', fs.readFileSync(path.join(PROTOS, 'control', 'proto.lua')));
  await mount('/AzText.lua', fs.readFileSync(path.join(PROTOS, 'text', 'lua', 'AzText.lua')));
  await mount('/model.lua', fs.readFileSync(path.join(PROTOS, 'text', 'lua', 'AzTextModel_o2m_pack.lua')));
  await mount('/wire2.lua', fs.readFileSync(path.join(__dirname, 'wire2.lua')));
  await lua.doString(`
    AzNet.CtlProto = dofile("/proto.lua")
    AzNet.AzText = dofile("/AzText.lua")
    dofile("/model.lua")
    dofile("/wire2.lua")
    AzNet.Wire2.TextModels[5] = assert(AzNet.AzText.Load(AzTextModels[5]))
  `);
  if (opts.crypto3) {
    await mount('/crypto3.lua', fs.readFileSync(path.join(PROTOS, 'envelope', 'crypto3.lua')));
    await lua.doFile('/crypto3.lua');
  }
  for (const f of opts.files || []) {
    await mount('/' + path.basename(f), fs.readFileSync(path.resolve(__dirname, f)));
  }
  return { lua, factory, mount, run: (code) => lua.doString(code), close: () => lua.global.close() };
}
module.exports = { create, HEAD, PROTOS, SCR: PROTOS };
