'use strict';
const path = require('path'), fs = require('fs');
const host = require('./host.js');
(async () => {
  const h = await host.create({ exportCrypto: true, files: ['env2.lua', 'crypto3.lua'] });
  const r = await h.run(fs.readFileSync(path.join(__dirname, process.argv[2] || 'v_env.lua'), 'utf8'));
  console.log(r);
  h.close();
})().catch((e) => { console.error(e); process.exit(1); });
