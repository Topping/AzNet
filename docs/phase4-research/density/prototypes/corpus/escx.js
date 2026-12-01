// Escape cost of W.Esc (XOR 0x80; raw bytes 0x80/0x81/0x89 escape) vs alternative XOR constants, on the binary
// fields of every frame in runs/gate (Bloom, digests, buckets, pub, sig, kid): bytes counted from the decoded values.
const fs = require('fs'), rl = require('readline');
const b64 = s => Buffer.from(s, 'base64url'); const hex = s => Buffer.from(s, 'hex');
const XS = [0x80, 0xFF, 0x7F, 0xA5, 0x00 ^ 0x80];
const cost = {}; const n = {};
const add = (field, buf) => { for (const x of [0x80, 0xFF, 0xA5]) { let c = 0; for (const b of buf) { const y = b ^ x; if (y === 0 || y === 1 || y === 9) c++; } const k = field + '@' + x.toString(16); cost[k] = (cost[k] || 0) + c; } n[field] = (n[field] || 0) + 1; };
(async () => {
  for await (const l of rl.createInterface({ input: fs.createReadStream('runs/' + (process.argv[2] || 'gate') + '.fields.jsonl') })) {
    const f = JSON.parse(l);
    const decs = f.dec ? [f.dec] : f.parts ? f.parts.map(p => p.dec) : (f.assembled ? [f.assembled.dec] : []);
    for (const d of decs) {
      if (!d) continue;
      if (d.t === 'S') { add('S.bloom', hex(d.bloomHex)); add('S.digest', hex(d.digest)); }
      if (d.t === 'B') { add('B.digest', hex(d.digest)); add('B.pub', b64(d.pub)); add('B.kid', b64(d.kid));
        const bb = Buffer.alloc(24); for (let i = 0; i < 8; i++) { bb[3 * i] = d.bSums[i] >> 8; bb[3 * i + 1] = d.bSums[i] & 255; bb[3 * i + 2] = d.bCnts[i]; } add('B.buckets', bb); }
      if (d.t === 'E') { add('E.pub', b64(d.pub)); add('E.sig', b64(d.sig)); }
    }
  }
  const out = {}; for (const k of Object.keys(cost)) { const [fl] = k.split('@'); out[k] = +(cost[k] / n[fl]).toFixed(3); }
  console.log(out);
})();
