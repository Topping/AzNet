'use strict';
// node fuzz.js [n] [nCrypto] [seed] -> data/fuzz.json
const fs = require('fs'), path = require('path');
const { create } = require('./host');
(async () => {
  const n = Number(process.argv[2] || 20000), nc = Number(process.argv[3] || 300), seed = Number(process.argv[4] || 11);
  const h = await create({ crypto3: true, exportCrypto: true });
  h.lua.global.set('__hr', () => performance.now());
  await h.run(`__FUZZ = { n = ${n}, nCrypto = ${nc}, seed = ${seed} }`);
  await h.mount('/fuzz.lua', fs.readFileSync(path.join(__dirname, 'fuzz.lua')));
  const t0 = Date.now();
  const out = await h.lua.doFile('/fuzz.lua');
  const r = JSON.parse(out); r.wallS = (Date.now() - t0) / 1000; r.n = n; r.seed = seed;
  const dataDir = path.join(__dirname, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'fuzz' + (process.argv[5] || '') + '.json'), JSON.stringify(r, null, 1));
  console.log(JSON.stringify(r, null, 1));
  h.close();
})().catch(e => { console.error(e); process.exit(1); });
