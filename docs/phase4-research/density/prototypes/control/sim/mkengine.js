'use strict';
// Generates engine-v2.js: a parametrised copy of the snapshot's abstract engine (the snapshot file is only read).
// Parameters come from global.__V2 (see DEFAULTS); with the defaults the copy behaves exactly like the original.
const fs = require('node:fs');
const path = require('node:path');
const LIB = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'test', 'sim', 'lib');
let src = fs.readFileSync(path.join(LIB, 'engine-abstract.js'), 'utf8').split(String.fromCharCode(13)).join('');
const rep = (a, b, all) => {
  const n = src.split(a).length - 1;
  if (n === 0) throw new Error('patch point not found: ' + a);
  if (n > 1 && !all) throw new Error('patch point not unique (' + n + '): ' + a);
  src = src.split(a).join(b);
};
rep("const path = require('node:path');", "const path = require('node:path');\nconst _SIM_LIB = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'test', 'sim', 'lib');");
rep("require('./world')", "require(path.join(_SIM_LIB, 'world'))");
rep("require('./metrics')", "require(path.join(_SIM_LIB, 'metrics'))");
rep("require('./rng')", "require(path.join(_SIM_LIB, 'rng'))");
rep("path.join(__dirname, 'calibration.json')", "path.join(_SIM_LIB, 'calibration.json')");
// parameters
rep("    this.PACK = P.pack != null ? !!P.pack : true;           // Wire.PACK",
  "    this.PACK = P.pack != null ? !!P.pack : true;           // Wire.PACK\n" +
  "    this.V2 = Object.assign({ slice: 215, chdr: 10, mhdr: 1, mpart: 5, tailM: false, bnetMax: 250, bnetSlice: 215, sortPack: false }, global.__V2 || {});");
// chunk count at enqueue
rep("    const limit = 250;                       // Wire.MAX_FRAME (Battle.net frames too)\n    e.nf = e.len <= limit ? 1 : Math.ceil(e.len / 215);",
  "    if (this.V2.onEnqueue) this.V2.onEnqueue(this, s, pri, e);\n" +
  "    const limit = e.c === CH.BNET ? this.V2.bnetMax : 250;\n    e.nf = e.len <= limit ? 1 : Math.ceil(e.len / (e.c === CH.BNET ? this.V2.bnetSlice : this.V2.slice));");
// frame length of chunk i
rep("      let flen = e.nf === 1 ? e.len : (e.sent < e.nf - 1 ? 215 : e.len - 215 * (e.nf - 1)) + this.cal.chunkHeader;",
  "      const SL = e.c === CH.BNET ? this.V2.bnetSlice : this.V2.slice, MAXF = e.c === CH.BNET ? this.V2.bnetMax : 250;\n" +
  "      let flen = e.nf === 1 ? e.len : (e.sent < e.nf - 1 ? SL : e.len - SL * (e.nf - 1)) + this.V2.chdr;");
// M packing: header / per-part cost, optional chunk tail as head or companion, optional size-sorted candidates
rep(`      if (this.PACK && e.nf === 1 && e.sent === 0) {
        let tot = 1 + e.len + 5;
        for (let pri = 0; pri <= maxPri; pri++) {
          const qq = Q[pri], lim = Math.min(qq.length, 128);
          for (let k = 0; k < lim; k++) {
            const x = qq[k];
            if (x === e || x.nf !== 1 || x.sent !== 0 || x.c !== e.c || x.to !== e.to || tot + x.len + 5 > 250) continue;
            tot += x.len + 5;
            (extras || (extras = [])).push(x);
          }
        }
        if (extras) flen = tot;
      }`,
  `      const V2 = this.V2;
      const isTail = e.nf > 1 && e.sent === e.nf - 1;
      if (this.PACK && ((e.nf === 1 && e.sent === 0) || (V2.tailM && isTail))) {
        const headLen = e.nf === 1 ? e.len : flen;
        let tot = V2.mhdr + headLen + V2.mpart;
        const tailLen = (x) => { const sl = x.c === CH.BNET ? V2.bnetSlice : V2.slice; return x.len - sl * (x.nf - 1) + V2.chdr; };
        const cands = [];
        for (let pri = 0; pri <= maxPri; pri++) {
          const qq = Q[pri], lim = Math.min(qq.length, 128);
          for (let k = 0; k < lim; k++) {
            const x = qq[k];
            if (x === e || x.c !== e.c || x.to !== e.to) continue;
            if (x.nf === 1 && x.sent === 0) cands.push([x, x.len]);
            else if (V2.tailM && x.nf > 1 && x.sent === x.nf - 1) cands.push([x, tailLen(x)]);
          }
        }
        if (V2.sortPack) cands.sort((a, b) => b[1] - a[1]);
        for (const [x, xl] of cands) {
          if (tot + xl + V2.mpart > MAXF) continue;
          tot += xl + V2.mpart;
          (extras || (extras = [])).push(x);
        }
        if (extras) flen = tot;
      }`);
// extras bookkeeping: a packed chunk tail completes its entry
rep("          x.sent = 1; this.qn[s]--; this._qDel(s, x); this._unkey(s, x);", "          x.sent = x.nf; this.qn[s]--; this._qDel(s, x); this._unkey(s, x);");
// _sendEnvelopeTo frame count (frame budget of a serve)
rep("    const len = this.itemLen[item], limit = 250;\n    const frames = len <= limit ? 1 : Math.ceil(len / 215);",
  "    const len = this.itemLen[item], limit = 250;\n    const frames = len <= limit ? 1 : Math.ceil(len / this.V2.slice);");
// Bloom false-positive rate: a summary may carry its own (GCS variants)
rep("    const fp = Math.pow(1 - Math.exp(-3 * e.n / 1024), 3);   // k=3 hashes, 1024 bits",
  "    const fp = e.fp != null ? e.fp : Math.pow(1 - Math.exp(-3 * e.n / 1024), 3);   // k=3 hashes, 1024 bits");
fs.writeFileSync(path.join(__dirname, 'engine-v2.js'), '// GENERATED by mkengine.js from the snapshot engine-abstract.js - do not edit\n' + src);
console.log('engine-v2.js written', src.length);
