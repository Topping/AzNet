'use strict';
// Runs Lua 5.1-style prototype scripts under the snapshot's wasmoon (PUC Lua 5.4 -> wasm) with a LuaBitOp-like
// `bit` shim (signed 32-bit results, like WoW's C library). Optionally loads the snapshot's Base.lua + Crypto.lua
// (read only) so today's Bloom / SHA-256 can be timed in the same VM.
// Usage: node run.js <script.lua> [--crypto] [--nobit]
const fs = require('node:fs');
const path = require('node:path');
const HEAD = path.resolve(__dirname, '..', '..', '..', '..', '..');
const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));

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

(async () => {
  const scriptPath = path.resolve(process.argv[2]);
  const withCrypto = process.argv.includes('--crypto');
  const noBit = process.argv.includes('--nobit');
  const factory = new LuaFactory();
  const lua = await factory.createEngine();
  if (!noBit) await lua.doString(BIT_SHIM);
  for (const f of fs.readdirSync(path.dirname(scriptPath))) if (f.endsWith('.lua')) { lua.global.set('__SRC_' + f.slice(0, -4), fs.readFileSync(path.join(path.dirname(scriptPath), f), 'utf8')); await lua.doString('package.preload["' + f.slice(0, -4) + '"] = function() return load(__SRC_' + f.slice(0, -4) + ', "=' + f + '")() end'); }
  if (withCrypto) {
    await lua.doString(fs.readFileSync(path.join(HEAD, 'test', 'wow-mock.lua'), 'utf8'));
    await lua.doString(fs.readFileSync(path.join(HEAD, 'Base.lua'), 'utf8'));
    await lua.doString(fs.readFileSync(path.join(HEAD, 'Crypto.lua'), 'utf8'));
  }
  const res = await lua.doString(fs.readFileSync(scriptPath, 'utf8'));
  if (typeof res === 'string') console.log(res); else console.log(JSON.stringify(res, null, 1));
  lua.global.close();
})().catch((e) => { console.error(e); process.exit(1); });
