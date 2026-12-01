// ---- integrated v2 sizes (density 5), spliced into simint.js by mkint.js -----------------------------------------
if (INT) {
  const TEXT_K = 0.421, TEXT_C = 2, PACK_RATIO = 0.932; // PackText=0.932 (text/results.json:164); coded=0.421*PackText+2
  const digits = (n) => String(n).length;
  const nameBits = (i, r) => 5 + 9 * digits(i) + 5 + 25 + 9 * digits(r) + 5;   // "P<i> Realm<r>" in the 5-bit codec
  const vlen = (n) => n < 128 ? 1 : n < 16384 ? 2 : 3;
  const pFor = (n) => Math.min(15, Math.max(6, Math.ceil(-Math.log2(Math.max(1e-12, Math.pow(1 - Math.exp(-3 * n / 1024), 3))))));
  AbstractEngine.prototype._payloadLen = function (a, author) {
    const nb = nameBits(author, this.world.realm[author]);
    const crypto = INT === 2 ? 56 : 48;               // v2T: pub + e16 + s16; v3 key-prefixed: pub + e8 + s16
    const nonce = INT === 2 ? 1 : 0.39 * 1.15;        // v2T: pow varint; v3: PoW in ts, ~39% carry a 1-2 B nonce
    const text = (packed) => { const lit = packed; const cod = Math.round(TEXT_K * packed + TEXT_C); return Math.min(lit + 1, cod); };
    if (a.kind === 'P') { const tp = Math.round(PACK_RATIO * (a.titleLen + a.bodyLen)); return Math.round(Math.ceil((30 + nb) / 8) + crypto + nonce + vlen(tp) + text(tp)); }
    if (a.kind === 'R') { const tp = Math.round(PACK_RATIO * a.bodyLen); return Math.round(Math.ceil((28 + nb) / 8) + crypto + nonce + 9 + vlen(tp) + text(tp)); }
    return Math.ceil(((INT === 2 ? 20 : 23) + nb) / 8) + crypto + 9;
  };
  global.__V2 = {
    slice: 246, chdr: 3, mpart: 0, mhdr: 1, frameHdr: 1, tailM: true, sortPack: false,
    bnetMax: has('bnet560') ? 560 : 250, bnetSlice: has('bnet560') ? 556 : 246,
    onEnqueue(eng, s, pri, e) {
      ENG = eng;
      if (e.tag === TAG.B && !e._sized) {
        e._sized = true;
        const kind = beaconKind(eng, s, e);
        e._carriedPub = (kind === 'full');
        e.len = kind === 'full' ? 61 : kind === 'nopub' ? 36 : 12;   // BEACON item: ctl+len 2, hdr 2, digest 8, sketch 24, pub 24, feat 1
        bump(sizeStats.B, kind);
      }
      if (e.tag === TAG.S && !e._sized) {
        e._sized = true;
        const P = pFor(e.n);
        const bodyLen = 16 + (e.c === CH.GUILD ? 3 : 0) + Math.ceil(e.n * (P + 1.582) / 8);
        e.len = 1 + (bodyLen >= 128 ? 2 : 1) + bodyLen; // 1 B ctlByte + 1..2 B varint(bodyLen) + bodyLen (wire2.lua:601,656)
        e.fp = 1 - Math.exp(-Math.pow(2, -P));
        sizeStats.S.cnt++; sizeStats.S.bytes += e.len; bump(sizeStats.S.nHist, Math.min(400, Math.floor(e.n / 10) * 10));
      }
      if (e.tag === TAG.W && !e._sized) { e._sized = true; e.len = 7 + (e.c === CH.GUILD ? 3 : 0); }
    },
  };
} else if (variants.has('base-real')) {
  const origPayloadLen = AbstractEngine.prototype._payloadLen;
  AbstractEngine.prototype._payloadLen = function (a, author) {
    if (!this._realCalPatched) {
      this._realCalPatched = true;
      this.cal = { ...this.cal, P_ratio: 0.932, R_ratio: 0.932 };
    }
    return origPayloadLen.call(this, a, author);
  };
}
