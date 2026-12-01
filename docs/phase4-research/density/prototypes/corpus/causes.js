// Bytes and messages by Wire.Enqueue call site (cause), pooled over the three runs. Frame bytes are split evenly over M parts.
const fs = require('fs'), rl = require('readline');
const tot = {}; let all = 0, msgs = 0;
(async () => {
  for (const r of ['guild', 'bnet', 'gate']) {
    for await (const l of rl.createInterface({ input: fs.createReadStream('runs/' + r + '.frames.jsonl') })) {
      const f = JSON.parse(l); all += f.len; msgs++;
      const w = f.why.length;
      for (const y of f.why) {
        const site = (y && y.cause ? y.cause.split('<')[0] : '?') + (y && y.serve ? ' [serve]' : '');
        const k = site; const t = tot[k] = tot[k] || { b: 0, m: 0 }; t.b += f.len / w; t.m += 1 / w;
      }
    }
  }
  const rows = Object.entries(tot).sort((a, b) => b[1].b - a[1].b).slice(0, 18).map(([k, v]) => ({ site: k, bytesShare: +(v.b / all).toFixed(3), msgShare: +(v.m / msgs).toFixed(3) }));
  console.table(rows);
})();
