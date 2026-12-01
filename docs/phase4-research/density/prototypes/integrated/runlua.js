// node runlua.js <script.lua> [--crypto3] : runs a Lua file in the integrated host, prints its return value
const { create } = require('./host');
const fs = require('fs'), path = require('path');
(async () => {
  const f = process.argv[2];
  const h = await create({ crypto3: process.argv.includes('--crypto3'), exportCrypto: process.argv.includes('--crypto3') });
  for (const a of process.argv.slice(3).filter(x => x.startsWith('--mount='))) { const p = a.slice(8); await h.mount('/' + path.basename(p), fs.readFileSync(p)); }
  await h.mount('/main.lua', fs.readFileSync(f));
  const out = await h.lua.doFile('/main.lua');
  console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
