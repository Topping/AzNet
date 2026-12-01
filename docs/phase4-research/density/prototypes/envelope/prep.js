'use strict';
// Splits the corpus frames (frames.jsonl, raw bytes) into payloads per destination stream for the Lua packer.
//   node prep.js <run>   ->  data/<run>.payloads.txt  +  data/<run>.today.json
// A payload = one v1 single frame, one M part, or one reassembled C sequence. Stream = (sender, chan, receiver).
const fs = require('fs'), path = require('path'), readline = require('readline');
const C = path.resolve(__dirname, '..', 'corpus', 'runs');
const run = process.argv[2] || 'guild';
(async () => {
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(C, run + '.frames.jsonl')), crlfDelay: Infinity });
  const recs = []; const asm = new Map();
  const today = { frames: 0, bytes: 0, byTag: {}, eFrames: 0, eBytes: 0 };
  const streams = new Map(); let sid = 0;
  for await (const l of rl) {
    if (!l) continue;
    const f = JSON.parse(l);
    const buf = Buffer.from(f.b64, 'base64'); const s = buf.toString('latin1');
    const key = f.from + '|' + f.chan + '|' + (f.chan === 'WHISPER' || f.chan === 'BNET' ? f.to : 'b');
    if (!streams.has(key)) streams.set(key, { id: sid++, frames: 0, bytes: 0 });
    const S = streams.get(key); S.frames++; S.bytes += buf.length;
    today.frames++; today.bytes += buf.length;
    const tg = s[0] === 'E' ? 'E' + s[2] : s[0]; today.byTag[tg] = (today.byTag[tg] || 0) + 1;
    const push = (p, kind) => recs.push({ sid: S.id, t: f.t, now: Math.floor(f.t) + 1700000000, chan: f.chan, from: f.fromName, n: f.n, kind, hex: Buffer.from(p, 'latin1').toString('hex') });
    if (s.startsWith('M\t')) {
      let pos = 1;
      while (pos < s.length && s[pos] === '\t') {
        const colon = s.indexOf(':', pos + 1); const len = Number(s.slice(pos + 1, colon));
        push(s.substr(colon + 1, len), 'M'); pos = colon + 1 + len;
      }
    } else if (s.startsWith('C\t')) {
      const m = /^C\t([\w-]+)\t(\d+)\t(\d+)\t/.exec(s); const hdr = m[0].length;
      const ak = key + ':' + m[1];
      let a = asm.get(ak); if (!a) { a = { tot: +m[3], parts: [], got: 0, t: f.t, n: f.n }; asm.set(ak, a); }
      if (!a.parts[+m[2]]) { a.parts[+m[2]] = s.slice(hdr); a.got++; }
      if (a.got === a.tot) { asm.delete(ak); recs.push({ sid: S.id, t: a.t, now: Math.floor(a.t) + 1700000000, chan: f.chan, from: f.fromName, n: a.n, kind: 'C', hex: Buffer.from(a.parts.slice(1).join(''), 'latin1').toString('hex') }); }
    } else push(s, 'S');
  }
  recs.sort((a, b) => a.sid - b.sid || a.t - b.t || a.n - b.n);
  const out = fs.createWriteStream(path.join(__dirname, 'data', run + '.payloads.txt'));
  for (const r of recs) out.write([r.sid, r.t, r.now, r.chan, r.from, r.n, r.kind, r.hex].join('\t') + '\n');
  out.end();
  today.streams = streams.size; today.payloads = recs.length;
  fs.writeFileSync(path.join(__dirname, 'data', run + '.today.json'), JSON.stringify(today, null, 1));
  console.log(run, JSON.stringify(today));
})();
