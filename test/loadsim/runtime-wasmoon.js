'use strict';
// Lua runtime adapter: wasmoon = the reference PUC-Rio Lua 5.4 C implementation compiled to WebAssembly.
// Same adapter contract as runtime-fengari.js (see there). Uses wasmoon only as a loader for the wasm module
// and talks to the raw exported C API (_lua_*), so no JS<->Lua value proxying is involved.
//
// Determinism: Lua 5.4 seeds its string hash per lua_State from time(NULL) and the ADDRESS of the state
// (luai_makeseed), and the hash seed decides pairs() order of string-keyed tables. To make a client's
// behaviour independent of wall-clock time and of which other clients share its thread, every VM gets its
// OWN wasm instance (identical initial memory => identical addresses) and the clock is frozen while the
// state is created. Instances must be created up front with `await rt.prepare(n)` (instantiation is async).

const LUA_TSTRING = 4;
const FROZEN_EPOCH_MS = 1700000000000;

function latin1(u8) {
  if (!u8 || !u8.length) return '';
  return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('latin1');
}

const enc = new TextEncoder();
const B_ADDON = enc.encode('CHAT_MSG_ADDON');
const B_BNADDON = enc.encode('BN_CHAT_MSG_ADDON');
const B_WHISPER = enc.encode('WHISPER');

// Compile a Lua chunk into Lua 5.4 bytecode once per runtime/worker using a scratch state.
function compileBytecode(M, code, chunkName) {
  const realNow = Date.now;
  Date.now = () => FROZEN_EPOCH_MS;
  let L;
  try { L = M._luaL_newstate(); } finally { Date.now = realNow; }
  const src = enc.encode(code);
  const srcPtr = M._malloc(src.length + 1);
  M.HEAPU8.set(src, srcPtr);
  const namePtr = M.stringToNewUTF8(chunkName);
  const st = M._luaL_loadbufferx(L, srcPtr, src.length, namePtr, 0);
  M._free(srcPtr);
  M._free(namePtr);
  if (st !== 0) {
    M._lua_close(L);
    return null;
  }
  const chunks = [];
  const writer = M.addFunction((Ls, p, sz) => {
    const s = sz >>> 0;
    if (s > 0) chunks.push(M.HEAPU8.slice(p, p + s));
    return 0;
  }, 'iiiii');
  M._lua_dump(L, writer, 0, 0);
  M.removeFunction(writer);
  M._lua_close(L);
  let total = 0;
  for (const c of chunks) total += c.length;
  const bin = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { bin.set(c, off); off += c.length; }
  return bin;
}

// One wasm instance hosting exactly one lua_State.
function makeVM(M, user, hostFns) {
  const cstr = (s) => M.stringToNewUTF8(s); // persistent NUL-terminated copy in wasm memory

  // Create the state FIRST (before any other allocation) with a frozen clock: see header.
  const realNow = Date.now;
  Date.now = () => FROZEN_EPOCH_MS;
  let L;
  try {
    L = M._luaL_newstate();
  } finally {
    Date.now = realNow;
  }
  M._luaL_openlibs(L);

  const K_TICK = cstr('__tick');
  const K_FIRE = cstr('__fire');
  const K_NOTFOUND = cstr('__notFound');
  const K_DIGEST = cstr('__digest');
  const K_STATS = cstr('__stats');
  const K_SYSMSG = cstr('__sysmsg');

  // Scratch area for passing byte strings into Lua (lua_pushlstring copies them).
  let scratchCap = 1 << 12;
  let scratch = M._malloc(scratchCap);
  const lenPtr = M._malloc(8);
  function ensureScratch(n) {
    if (n > scratchCap) {
      M._free(scratch);
      scratchCap = Math.max(n * 2, 1 << 12);
      scratch = M._malloc(scratchCap);
    }
  }
  function pushBytes(u8) {
    const n = u8.length;
    ensureScratch(n);
    if (n > 0) M.HEAPU8.set(u8, scratch);
    M._lua_pushlstring(L, scratch, n);
  }
  function pushStr(s) {
    const n = s.length;
    ensureScratch(n);
    const H = M.HEAPU8;
    for (let i = 0; i < n; i++) {
      const c = s.charCodeAt(i);
      if (c > 127) { pushBytes(enc.encode(s)); return; }
      H[scratch + i] = c;
    }
    M._lua_pushlstring(L, scratch, n);
  }
  function readBytes(idx) {
    const ptr = M._lua_tolstring(L, idx, lenPtr);
    if (!ptr) return null;
    const H = M.HEAPU8; // re-read: the view is replaced when wasm memory grows
    const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
    return H.slice(ptr, ptr + n);
  }
  function readBytesView(idx) {
    const ptr = M._lua_tolstring(L, idx, lenPtr);
    if (!ptr) return null;
    const H = M.HEAPU8;
    const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
    return H.subarray(ptr, ptr + n);
  }
  function readLatin1(idx) {
    const ptr = M._lua_tolstring(L, idx, lenPtr);
    if (!ptr) return null;
    const H = M.HEAPU8;
    const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
    return Buffer.from(H.buffer, H.byteOffset + ptr, n).toString('latin1');
  }

  const a = {
    n: 0,
    bytes(i) { return readBytes(i); },
    bytesView(i) { return readBytesView(i); },
    str(i) { return readLatin1(i); },
    int(i) { return Number(M._lua_tointegerx(L, i, 0)); },
    num(i) { return M._lua_tonumberx(L, i, 0); },
    isString(i) { return M._lua_isstring(L, i) !== 0; },
    retInt(v) { M._lua_pushinteger(L, BigInt(v)); this.n++; },
    retNum(v) { M._lua_pushnumber(L, v); this.n++; },
    retBool(v) { M._lua_pushboolean(L, v ? 1 : 0); this.n++; },
    retBytes(u8) { pushBytes(u8); this.n++; },
    retStr(s) { pushStr(s); this.n++; },
    retNil() { M._lua_pushnil(L); this.n++; },
  };

  for (const name of Object.keys(hostFns)) {
    const fn = hostFns[name];
    const fnPtr = M.addFunction(() => {
      const prevN = a.n; // host calls can nest (exec -> host fn)
      a.n = 0;
      fn(user, a);
      const n = a.n;
      a.n = prevN;
      return n;
    }, 'ii');
    const namePtr = cstr(name);
    M._lua_pushcclosure(L, fnPtr, 0);
    M._lua_setglobal(L, namePtr);
    M._free(namePtr);
  }

  const fail = () => {
    const m = readLatin1(-1) || '';
    M._lua_settop(L, -2);
    throw new Error(`[${user && user.name}] ${m}`);
  };

  return {
    L,
    heapMb: () => M.HEAPU8.length / 1048576,
    snapshot() {
      const u8 = M.HEAPU8;
      const u32 = new Uint32Array(u8.buffer, u8.byteOffset, u8.byteLength >>> 2);
      const PAGE = 4096;
      const pages = [];
      for (let p = 0; p < u8.length; p += PAGE) {
        const end = Math.min(u8.length, p + PAGE);
        const wi0 = p >>> 2, wi1 = end >>> 2;
        let nonZero = false;
        for (let w = wi0; w < wi1; w++) {
          if (u32[w] !== 0) { nonZero = true; break; }
        }
        if (!nonZero) {
          for (let b = wi1 << 2; b < end; b++) if (u8[b] !== 0) { nonZero = true; break; }
        }
        if (nonZero) pages.push(p, u8.slice(p, end));
      }
      return { len: u8.length, pages, scratch, scratchCap };
    },
    restore(snap) {
      const u8 = M.HEAPU8;
      if (u8.length < snap.len) {
        throw new Error(`wasmoon restore: heap shrunk (${u8.length} < ${snap.len})`);
      }
      u8.fill(0);
      const pages = snap.pages;
      for (let i = 0; i < pages.length; i += 2) u8.set(pages[i + 1], pages[i]);
      scratch = snap.scratch;
      scratchCap = snap.scratchCap;
    },
    exec(code, chunk = '=exec') {
      const src = enc.encode(code);
      const srcPtr = M._malloc(src.length + 1);
      M.HEAPU8.set(src, srcPtr);
      const namePtr = cstr(chunk);
      const st = M._luaL_loadbufferx(L, srcPtr, src.length, namePtr, 0);
      M._free(srcPtr);
      M._free(namePtr);
      if (st !== 0) fail();
      if (M._lua_pcallk(L, 0, 1, 0, 0, 0) !== 0) fail();
      const out = M._lua_type(L, -1) === LUA_TSTRING ? readLatin1(-1) : undefined;
      M._lua_settop(L, -2);
      return out;
    },
    execBytecode(bin, chunk = '=exec') {
      const binPtr = M._malloc(bin.length);
      M.HEAPU8.set(bin, binPtr);
      const namePtr = cstr(chunk);
      const st = M._luaL_loadbufferx(L, binPtr, bin.length, namePtr, 0);
      M._free(binPtr);
      M._free(namePtr);
      if (st !== 0) fail();
      if (M._lua_pcallk(L, 0, 1, 0, 0, 0) !== 0) fail();
      const out = M._lua_type(L, -1) === LUA_TSTRING ? readLatin1(-1) : undefined;
      M._lua_settop(L, -2);
      return out;
    },
    tick(dt) {
      M._lua_getglobal(L, K_TICK);
      M._lua_pushnumber(L, dt);
      if (M._lua_pcallk(L, 1, 0, 0, 0, 0) !== 0) fail();
    },
    fireEvent(evBytes) {
      M._lua_getglobal(L, K_FIRE);
      pushBytes(evBytes);
      if (M._lua_pcallk(L, 1, 0, 0, 0, 0) !== 0) fail();
    },
    notFound(nameStr) {
      M._lua_getglobal(L, K_NOTFOUND);
      pushStr(nameStr);
      if (M._lua_pcallk(L, 1, 0, 0, 0, 0) !== 0) fail();
    },
    digest() {
      M._lua_getglobal(L, K_DIGEST);
      if (M._lua_pcallk(L, 0, 1, 0, 0, 0) !== 0) fail();
      const out = M._lua_type(L, -1) === LUA_TSTRING ? readLatin1(-1) : undefined;
      M._lua_settop(L, -2);
      return out;
    },
    statsStr() {
      M._lua_getglobal(L, K_STATS);
      if (M._lua_pcallk(L, 0, 1, 0, 0, 0) !== 0) fail();
      const out = M._lua_type(L, -1) === LUA_TSTRING ? readLatin1(-1) : undefined;
      M._lua_settop(L, -2);
      return out;
    },
    sysmsg(msgStr) {
      M._lua_getglobal(L, K_SYSMSG);
      pushStr(msgStr);
      if (M._lua_pcallk(L, 1, 1, 0, 0, 0) !== 0) fail();
      const out = M._lua_type(L, -1) === LUA_TSTRING ? readLatin1(-1) : undefined;
      M._lua_settop(L, -2);
      return out;
    },
    fireAddon(prefix, text, chan, sender) {
      M._lua_getglobal(L, K_FIRE);
      pushBytes(B_ADDON);
      pushBytes(prefix);
      pushBytes(text);
      pushBytes(chan);
      pushBytes(sender);
      if (M._lua_pcallk(L, 5, 0, 0, 0, 0) !== 0) fail();
    },
    fireBNet(prefix, text, gid) {
      M._lua_getglobal(L, K_FIRE);
      pushBytes(B_BNADDON);
      pushBytes(prefix);
      pushBytes(text);
      pushBytes(B_WHISPER);
      M._lua_pushinteger(L, BigInt(gid));
      if (M._lua_pcallk(L, 5, 0, 0, 0, 0) !== 0) fail();
    },
  };
}

// wasmoon's glue.wasm declares 256 initial pages (16 MB) of linear memory, which the OS commits per instance:
// 500 one-VM instances would commit 8 GB. Static data + stack end at ~1.04 MB and a simulated client touches
// 2-4 MB, so we run a copy whose memory section starts at INITIAL_PAGES and grows on demand (the module is
// built with memory growth). Only the declared minimum changes - code, data and addresses are identical.
const INITIAL_PAGES = 32; // 2 MB

function smallMemoryWasm(wasmoonIndexPath) {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const nodeCrypto = require('node:crypto');
  const src = path.join(path.dirname(wasmoonIndexPath), 'glue.wasm');
  const b = Buffer.from(fs.readFileSync(src));
  let p = 8;
  const leb = () => { let r = 0, s = 0, x; do { x = b[p++]; r |= (x & 0x7f) << s; s += 7; } while (x & 0x80); return r >>> 0; };
  let patched = false;
  while (p < b.length) {
    const id = b[p++];
    const size = leb();
    const start = p;
    if (id === 5) { // memory section: count, then (flags, min, [max]) per memory
      const count = leb();
      p++; // flags
      const at = p;
      const min = leb();
      const width = p - at;
      // re-encode the new minimum as a padded LEB128 of the same width so no offsets shift
      if (count === 1 && min > INITIAL_PAGES && INITIAL_PAGES < (1 << (7 * width))) {
        let v = INITIAL_PAGES;
        for (let i = 0; i < width; i++) { b[at + i] = (v & 0x7f) | (i < width - 1 ? 0x80 : 0); v >>>= 7; }
        patched = true;
      }
      break;
    }
    p = start + size;
  }
  if (!patched) return src; // unknown layout: fall back to the stock binary (works, just commits more memory)
  const tag = nodeCrypto.createHash('sha256').update(b).digest('hex').slice(0, 16);
  const dir = path.join(os.tmpdir(), 'aznet-loadsim');
  const out = path.join(dir, `glue-${tag}.wasm`);
  if (!fs.existsSync(out)) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${out}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, b);
    try { fs.renameSync(tmp, out); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ } if (!fs.existsSync(out)) throw e; }
  }
  return out;
}

async function create() {
  let LuaWasm;
  try {
    // wasmoon's index only exports the high-level API; the factory hands out the raw LuaWasm wrapper.
    ({ LuaFactory: LuaWasm } = require('wasmoon'));
  } catch (e) {
    throw new Error('runtime "wasmoon" needs the wasmoon devDependency: run `npm install` in the repo root (' + e.code + ')');
  }
  const wasmPath = smallMemoryWasm(require.resolve('wasmoon'));
  const pool = [];
  let compilerMod = null;
  async function allocModules(count) {
    const argv1 = process.argv[1];
    process.argv[1] = '/aznet/sim.js';
    try {
      return await Promise.all(Array.from({ length: count }, () => new LuaWasm(wasmPath).getLuaModule()));
    } finally {
      process.argv[1] = argv1;
    }
  }
  return {
    wasmPath,
    name: 'wasmoon',
    luaVersion: 'Lua 5.4 (PUC-Rio C via wasmoon, WebAssembly)',
    // One wasm instance per VM, instantiated ahead of time.
    async prepare(count) {
      const needCompiler = !compilerMod ? 1 : 0;
      const fresh = await allocModules(count + needCompiler);
      if (needCompiler) compilerMod = fresh.shift().module;
      for (const lw of fresh) pool.push(lw.module);
    },
    compile(code, chunk = '=exec') {
      return compilerMod ? compileBytecode(compilerMod, code, chunk) : null;
    },
    newVM(user, hostFns) {
      const M = pool.pop();
      if (!M) throw new Error('wasmoon runtime: call await rt.prepare(n) before creating VMs');
      return makeVM(M, user, hostFns);
    },
    bytes: (s) => enc.encode(s),
  };
}

module.exports = { create, smallMemoryWasm };
