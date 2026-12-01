'use strict';
// node run2.js <run> [maxLines] [rxSkew]  -> data/<run>.int.json
const fs = require('fs'), path = require('path');
const { create } = require('./host');
(async () => {
  const run = process.argv[2] || 'guild', maxLines = Number(process.argv[3] || 0), skew = Number(process.argv[4] || 0), wf = process.argv[5] === 'wf';
  const D = path.join(__dirname, 'data');
  let pay = fs.readFileSync(path.join(D, run + '.payloads.txt'));
  if (maxLines) pay = Buffer.from(pay.toString('latin1').split('\n').slice(0, maxLines).join('\n') + '\n', 'latin1');
  const h = await create();
  await h.mount('/payloads.txt', pay);
  await h.mount('/keys.txt', fs.readFileSync(path.join(D, run + '.keys.txt')));
  await h.mount('/realpool.txt', fs.readFileSync(path.join(D, 'realpool.txt')));
  await h.mount('/corpus2.lua', fs.readFileSync(path.join(__dirname, 'corpus2.lua')));
  await h.run(`__CFG = { windows = { 0, 5.3 }, texts = { "synth", "real" }, rxSkew = ${skew}, waterfall = ${wf} }`);
  const t0 = Date.now();
  const out = await h.lua.doFile('/corpus2.lua');
  const r = JSON.parse(out); r.run = run; r.wallS = (Date.now() - t0) / 1000; r.maxLines = maxLines; r.rxSkew = skew;
  const name = run + (maxLines ? '.mini' : '') + (skew ? '.skew' + skew : '') + (wf ? '.wf' : '') + '.int.json';
  fs.writeFileSync(path.join(D, name), JSON.stringify(r, null, 1));
  console.log(name, 'wall', r.wallS, 'fail', r.failN, JSON.stringify(r.fail), 'check', JSON.stringify(r.check), 'gcs', JSON.stringify(r.gcs));
})().catch(e => { console.error(e); process.exit(1); });
