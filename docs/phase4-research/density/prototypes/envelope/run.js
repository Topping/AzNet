'use strict';
// node run.js <run> [check=1] [skew=0]  -> data/<run>.result.json
const fs = require('fs'), path = require('path');
const { create } = require('./host');
(async () => {
  const run = process.argv[2] || 'guild', check = process.argv[3] !== '0', skew = Number(process.argv[4] || 0);
  const h = await create({ files: ['env2.lua'] });
  await h.mount('/payloads.txt', fs.readFileSync(path.join(__dirname, 'data', run + '.payloads.txt')));
  await h.mount('/corpus.lua', fs.readFileSync(path.join(__dirname, 'corpus.lua')));
  await h.run(`__CFG = { windows = { 0, 1, 5.3 }, check = ${check}, rxSkew = ${skew} }`);
  const t0 = Date.now();
  const out = await h.lua.doFile('/corpus.lua');
  const r = JSON.parse(out); r.run = run; r.wallS = (Date.now() - t0) / 1000;
  r.today = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', run + '.today.json')));
  fs.writeFileSync(path.join(__dirname, 'data', run + '.result.json'), JSON.stringify(r, null, 1));
  console.log(JSON.stringify(r, null, 1));
})().catch(e => { console.error(e); process.exit(1); });
