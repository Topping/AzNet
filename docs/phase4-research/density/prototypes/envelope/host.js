'use strict';
// Minimal wasmoon (PUC Lua 5.4 in wasm) host: loads the snapshot's Base.lua + Crypto.lua (unmodified) plus the
// prototype Lua files of this folder, with data passed through the emscripten FS.
const fs = require('fs'), path = require('path');
const HEAD = path.resolve(__dirname, '..', '..', 'aznet-head');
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
async function create(opts = {}) {
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  const mount = async (p, content) => factory.mountFile(p, content);
  await mount('/stub.lua', STUB);
  await lua.doFile('/stub.lua');
  for (const f of ['Base.lua', 'Crypto.lua']) {
    let src = fs.readFileSync(path.join(HEAD, f));
    if (f === 'Crypto.lua' && opts.exportCrypto) {
      // Append (in a COPY, never the snapshot file) an export of Crypto.lua's file-level locals for the v3 prototype.
      src = Buffer.concat([src, Buffer.from('\nC.__int = { powG = powG, powY = powY, mulModP = mulModP, mulModQ = mulModQ, hashModQ = hashModQ, subModQ = subModQ, bytes16ToQ = bytes16ToQ, qToBytes16 = qToBytes16, bytes24ToLimbs8 = bytes24ToLimbs8, limbs8ToBytes24 = limbs8ToBytes24, cmpQ = cmpQ, cmp8 = cmp8, isZeroQ = isZeroQ, isOne8 = isOne8, isZero8 = isZero8, Q = Q, Q_HI = Q_HI, Q_MINUS_1 = Q_MINUS_1, P = P, P_MINUS_1 = P_MINUS_1, G = G, cacheValidPub = cacheValidPub }\n')]);
    }
    await mount('/' + f, src);
    await lua.doFile('/' + f);
  }
  for (const f of opts.files || []) {
    await mount('/' + path.basename(f), fs.readFileSync(path.resolve(__dirname, f)));
    await lua.doFile('/' + path.basename(f));
  }
  return { lua, factory, mount, run: (code) => lua.doString(code) };
}
module.exports = { create, HEAD };
