const fs = require('fs'), path = require('path');
const { create } = require('./host');
(async () => {
  const h = await create({ exportCrypto: true, files: ['env2.lua', 'crypto3.lua'] });
  await h.mount('/v3test.lua', fs.readFileSync(path.join(__dirname, 'v3test.lua')));
  await h.run('function __J(v, ind) local t = type(v); if t == "table" then local o = {}; for k, x in pairs(v) do o[#o+1] = string.format("%q", tostring(k)) .. ":" .. __J(x) end; return "{" .. table.concat(o, ",") .. "}" elseif t == "number" then return string.format("%.5g", v) elseif t == "string" then return string.format("%q", v) else return tostring(v) end end');
  await h.mount('/main.lua', 'return __J(dofile("/v3test.lua"))');
  const out = await h.lua.doFile('/main.lua');
  const r = JSON.parse(out);
  fs.writeFileSync(path.join(__dirname, 'data', 'v3test.json'), JSON.stringify(r, null, 1));
  console.log(JSON.stringify(r, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
