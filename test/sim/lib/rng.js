'use strict';
// Deterministic PRNG helpers. Every stochastic process in the simulator draws
// from a named sub-stream derived from the scenario seed, so the world timeline
// is identical for both engines and independent of engine-internal randomness.

function mulberry32(seed) {
  let s = seed >>> 0;
  return function () {
    let t = (s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashStr(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function substream(seed, label) {
  return mulberry32((Math.imul(seed >>> 0, 0x9e3779b1) ^ hashStr(label)) >>> 0);
}

// Standard normal via Box-Muller.
function gauss(rng) {
  let u = 0;
  while (u === 0) u = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rng());
}

function expo(rng, mean) {
  let u = 0;
  while (u === 0) u = rng();
  return -Math.log(u) * mean;
}

// Lognormal with a given *mean* (not median) and log-space sigma.
function lognormal(rng, mean, sigma) {
  return mean * Math.exp(sigma * gauss(rng) - 0.5 * sigma * sigma);
}

function poisson(rng, lambda) {
  if (lambda <= 0) return 0;
  if (lambda > 60) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss(rng)));
  const L = Math.exp(-lambda);
  let k = 0, p = 1;
  do { k++; p *= rng(); } while (p > L);
  return k - 1;
}

// Discrete power law on [lo, hi] with exponent alpha (P(s) ~ s^-alpha).
function powerLawInt(rng, lo, hi, alpha) {
  if (hi <= lo) return lo;
  const u = rng();
  if (Math.abs(alpha - 1) < 1e-9) return Math.min(hi, Math.floor(lo * Math.pow((hi + 1) / lo, u)));
  const a = Math.pow(lo, 1 - alpha), b = Math.pow(hi + 1, 1 - alpha);
  return Math.min(hi, Math.max(lo, Math.floor(Math.pow(a + u * (b - a), 1 / (1 - alpha)))));
}

// Cumulative-weight sampler (binary search).
function makeSampler(weights) {
  const n = weights.length;
  const cum = new Float64Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) { s += weights[i]; cum[i] = s; }
  return {
    total: s,
    pick(rng) {
      if (s <= 0) return -1;
      const x = rng() * s;
      let lo = 0, hi = n - 1;
      while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] > x) hi = m; else lo = m + 1; }
      return lo;
    },
  };
}

// Min-heap of timed events stored in parallel arrays (no per-event objects).
class EventHeap {
  constructor(cap = 1024) {
    this.n = 0;
    this.t = new Float64Array(cap);
    this.k = new Int32Array(cap);
    this.a = new Int32Array(cap);
  }
  _grow() {
    const cap = this.t.length * 2;
    const t = new Float64Array(cap); t.set(this.t); this.t = t;
    const k = new Int32Array(cap); k.set(this.k); this.k = k;
    const a = new Int32Array(cap); a.set(this.a); this.a = a;
  }
  push(time, kind, arg) {
    if (this.n === this.t.length) this._grow();
    let i = this.n++;
    const T = this.t, K = this.k, A = this.a;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (T[p] <= time) break;
      T[i] = T[p]; K[i] = K[p]; A[i] = A[p];
      i = p;
    }
    T[i] = time; K[i] = kind; A[i] = arg;
  }
  peekTime() { return this.n ? this.t[0] : Infinity; }
  // Pops the head into this.outT / outK / outA.
  pop() {
    const T = this.t, K = this.k, A = this.a;
    this.outT = T[0]; this.outK = K[0]; this.outA = A[0];
    const n = --this.n;
    if (n > 0) {
      const time = T[n], kind = K[n], arg = A[n];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && T[c + 1] < T[c]) c++;
        if (T[c] >= time) break;
        T[i] = T[c]; K[i] = K[c]; A[i] = A[c];
        i = c;
      }
      T[i] = time; K[i] = kind; A[i] = arg;
    }
  }
}

module.exports = { mulberry32, hashStr, substream, gauss, expo, lognormal, poisson, powerLawInt, makeSampler, EventHeap };
