'use strict';
// Adversarial round-trip / bound tests for the text lane's Lua AzText codec (read-only use of the prototype files).
const fs = require('fs'), path = require('path');
const HEAD = path.resolve(__dirname, '..', '..', '..', '..', '..');
const TL = path.resolve(__dirname, '..', 'text', 'lua');
const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));
const model = process.argv[2] || 'o2m';
(async () => {
  const lua = await new LuaFactory().createEngine();
  await lua.doString('AzText = (function() ' + fs.readFileSync(path.join(TL, 'AzText.lua'), 'utf8') + ' end)()');
  await lua.doString(fs.readFileSync(path.join(TL, 'AzTextModel_' + model + '.lua'), 'utf8'));
  const r = await lua.doString(fs.readFileSync(path.join(__dirname, 'v_text2.lua'), 'utf8'));
  console.log(r);
  lua.global.close();
})().catch((e) => { console.error(e); process.exit(1); });
