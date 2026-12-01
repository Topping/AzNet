'use strict';
// Add PackText output (AzNet Base.lua, run in wasmoon) to every corpus item and check Unpack(Pack(t)) == t.
const fs = require('fs'), path = require('path');
const HEAD = path.join(__dirname, '..', '..', 'aznet-head');
const { LuaFactory } = require(path.join(HEAD, 'node_modules', 'wasmoon'));
(async () => {
  const C = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus.json'), 'utf8'));
  const lua = await new LuaFactory().createEngine();
  await lua.doString(fs.readFileSync(path.join(HEAD, 'Base.lua'), 'utf8'));
  lua.global.set('IN', C.map((x) => x.text));
  const res = await lua.doString(`local o, bad = {}, 0 for i = 1, #IN do local p = AzNet.PackText(IN[i]); o[i] = p; if AzNet.UnpackText(p) ~= IN[i] then bad = bad + 1 end end BAD = bad return o`);
  const bad = lua.global.get("BAD"); if (!Array.isArray(res) || res.length !== C.length) throw new Error("align"); C.forEach((x, i) => { x.pack = res[i]; });
  lua.global.close();
  fs.writeFileSync(path.join(__dirname, 'corpus.json'), JSON.stringify(C));
  console.log('items', C.length, 'roundtrip failures', bad);
})();
