'use strict';
// Concatenates runs/<run>.{frames,fields}.jsonl into frames.jsonl / fields.jsonl, adding "run" as the first key.
const fs = require('fs'), path = require('path'), readline = require('readline');
const RUNS = ['guild', 'bnet', 'gate'];
(async () => {
  for (const kind of ['frames', 'fields']) {
    const out = fs.createWriteStream(path.join(__dirname, kind + '.jsonl'));
    for (const r of RUNS) {
      const rl = readline.createInterface({ input: fs.createReadStream(path.join(__dirname, 'runs', `${r}.${kind}.jsonl`)), crlfDelay: Infinity });
      for await (const l of rl) if (l) { if (!out.write('{"run":"' + r + '",' + l.slice(1) + '\n')) await new Promise(res => out.once('drain', res)); }
    }
    await new Promise(res => out.end(res));
  }
})();
