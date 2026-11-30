'use strict';
// Lua host for the full-fidelity engine. The engine talks only to the small runtime adapter
// contract defined in test/loadsim/runtime-fengari.js (newVM / exec / tick / fireAddon / fireBNet,
// host functions receiving an accessor `a`), so the Lua implementation can be swapped:
//
//   wasmoon  PUC-Rio Lua 5.4 compiled to WebAssembly (test/loadsim/runtime-wasmoon.js), one wasm
//            instance per client; several times faster than fengari. Default when installed.
//   fengari  Lua 5.3 in JavaScript (test/loadsim/runtime-fengari.js). Synchronous to create.
//
// The runtime adapters, the fast-crypto Lua stub and the semantics of its native primitives are the
// ones shared with test/load-sim.js; nothing here re-implements them differently.

const path = require('node:path');
const nodeCrypto = require('node:crypto');

const LOADSIM = path.join(__dirname, '..', '..', 'loadsim');
const { FAST_CRYPTO } = require(path.join(LOADSIM, 'lua-shims.js'));

function loadFengariModule() {
  const candidates = [process.env.AZNET_FENGARI, 'fengari', path.join(__dirname, '..', '..', '..', 'node_modules', 'fengari'),
    'f:\\blizzard\\World of Warcraft\\_forever_\\Interface\\AddOns\\Transit\\tools\\node_modules\\fengari'].filter(Boolean);
  for (const c of candidates) { try { return require(c); } catch (_) { /* next */ } }
  throw new Error('fengari not found: run `npm install` in the repo root, or set AZNET_FENGARI');
}

function hasWasmoon() { try { require.resolve('wasmoon'); return true; } catch (_) { return false; } }
function defaultRuntimeName() { return process.env.AZNET_LUA_RUNTIME || (hasWasmoon() ? 'wasmoon' : 'fengari'); }

function createFengariRuntime() {
  return require(path.join(LOADSIM, 'runtime-fengari.js')).create(loadFengariModule());
}

// wasmoon instances are created asynchronously, so the caller prepares `count` of them up front.
async function createRuntime(name, count) {
  if (name === 'wasmoon') {
    const rt = await require(path.join(LOADSIM, 'runtime-wasmoon.js')).create();
    await rt.prepare(count);
    return rt;
  }
  if (name === 'fengari') return createFengariRuntime();
  throw new Error(`unknown Lua runtime "${name}" (wasmoon | fengari)`);
}

// ---- native primitives behind the shared FAST_CRYPTO stub (same outputs as test/loadsim/partition.js)
const sha256 = typeof nodeCrypto.hash === 'function'
  ? (buf) => nodeCrypto.hash('sha256', buf, 'buffer')
  : (buf) => nodeCrypto.createHash('sha256').update(buf).digest();
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const ascii = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 0xff; return u; };
const cat = (...parts) => { let n = 0; for (const p of parts) n += p.length; const out = Buffer.allocUnsafe(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const C_POW = ascii('AzNet-PoW:'), C_BF = ascii('AzNet-BF:'), C_COLON = ascii(':');
function encodeInt(n) { if (n === 0) return 'A'; let s = ''; while (n > 0) { s = B64URL[n % 64] + s; n = Math.floor(n / 64); } return s; }
function hasZeroBits(hash, bits) {
  if (!(bits > 0)) return true;
  const fb = Math.floor(bits / 8);
  for (let i = 0; i < fb; i++) if (hash[i] !== 0) return false;
  const rem = bits % 8;
  return !(rem > 0 && (hash[fb] >> (8 - rem)) !== 0);
}

const CRYPTO_HOST_FNS = {
  __hostSHA256(p, a) { a.retBytes(sha256(a.bytesView ? a.bytesView(1) : a.bytes(1))); },
  __hostSHA256Hex(p, a) { a.retStr(sha256(a.bytesView ? a.bytesView(1) : a.bytes(1)).toString('hex')); },
  __hostHashB64(p, a) {
    const h = sha256(a.bytesView ? a.bytesView(1) : a.bytes(1)), nb = a.int(2), nc = a.int(3);
    const s = (nb >= 32 ? h : h.subarray(0, nb)).toString('base64url');
    a.retStr(nc < s.length ? s.slice(0, nc) : s);
  },
  __hostPowMint(p, a) {
    const stem = a.bytes(1), bits = a.int(2);
    for (let n = 0; n <= 65535; n++) {
      const tok = encodeInt(n);
      if (hasZeroBits(sha256(cat(C_POW, stem, C_COLON, ascii(tok))), bits)) return a.retStr(tok);
    }
    a.retStr('A');
  },
  __hostPowCheck(p, a) { a.retBool(hasZeroBits(sha256(cat(C_POW, a.bytesView ? a.bytesView(1) : a.bytes(1), C_COLON, a.bytesView ? a.bytesView(2) : a.bytes(2))), a.int(3))); },
  __hostBloomAdd(p, a) {
    const out = Buffer.from(a.bytesView ? a.bytesView(1) : a.bytes(1));
    const r = sha256(cat(C_BF, a.bytesView ? a.bytesView(2) : a.bytes(2), C_COLON, a.bytesView ? a.bytesView(3) : a.bytes(3)));
    for (let k = 0; k < 6; k += 2) { const pos = (r[k] * 256 + r[k + 1]) % 1024; out[pos >> 3] |= 1 << (pos & 7); }
    a.retBytes(out);
  },
  __hostBloomHas(p, a) {
    const raw = a.bytesView ? a.bytesView(1) : a.bytes(1);
    const r = sha256(cat(C_BF, a.bytesView ? a.bytesView(2) : a.bytes(2), C_COLON, a.bytesView ? a.bytesView(3) : a.bytes(3)));
    for (let k = 0; k < 6; k += 2) { const pos = (r[k] * 256 + r[k + 1]) % 1024; if (!(raw[pos >> 3] & (1 << (pos & 7)))) return a.retBool(false); }
    a.retBool(true);
  },
  __hostB64(p, a) { a.retStr(Buffer.from(a.bytesView ? a.bytesView(1) : a.bytes(1)).toString('base64url')); },
  __hostB64Dec(p, a) { a.retBytes(Buffer.from(a.str(1), 'base64url')); },
};

module.exports = { createRuntime, createFengariRuntime, defaultRuntimeName, hasWasmoon, FAST_CRYPTO, CRYPTO_HOST_FNS };
