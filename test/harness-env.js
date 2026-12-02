'use strict';
// Shared path resolution for the AzNet test + simulation harness.
//
//   Addon Lua   : the repo itself (parent of test/) by default, so repo edits are what gets tested.
//                 Set AZNET_ADDON_DIR to test another copy (e.g. the live Interface/AddOns/AzNet folder).
//   fengari     : repo-local devDependency (`npm install`, pinned 0.1.5), falling back to the copy that
//                 ships with the Transit addon's tools (AZNET_TRANSIT_DIR overrides that location).
//   wow-mock.lua: test/wow-mock.lua (vendored from Transit), same fallback.
const fs = require('node:fs');
const path = require('node:path');

const REPO_DIR = path.resolve(__dirname, '..');
const ADDON_DIR = process.env.AZNET_ADDON_DIR ? path.resolve(process.env.AZNET_ADDON_DIR) : REPO_DIR;
const TRANSIT_DIR = process.env.AZNET_TRANSIT_DIR
  ? path.resolve(process.env.AZNET_TRANSIT_DIR)
  : path.resolve('f:/blizzard/World of Warcraft/_forever_/Interface/AddOns/Transit');

const AZNET_FILES = ['Base.lua', 'Crypto.lua', 'AzText.lua', 'AzTextModel_o2m.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'];

function hasWasmoon() {
  try { require.resolve('wasmoon'); return true; } catch (_) { return false; }
}

function defaultTestRuntimeName() {
  if (process.env.AZNET_TEST_RUNTIME) return process.env.AZNET_TEST_RUNTIME;
  return hasWasmoon() ? 'wasmoon' : 'fengari';
}

function loadFengari() {
  try {
    return { mod: require('fengari'), from: path.dirname(require.resolve('fengari/package.json')) };
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND') throw e;
  }
  const fallback = path.join(TRANSIT_DIR, 'tools', 'node_modules', 'fengari');
  try {
    return { mod: require(fallback), from: fallback };
  } catch (e) {
    throw new Error(
      'fengari not found. Run `npm install` in ' + REPO_DIR +
      ' (or set AZNET_TRANSIT_DIR to a Transit addon checkout with tools/node_modules). Tried: ' + fallback);
  }
}

function resolveWowMock() {
  const local = path.join(__dirname, 'wow-mock.lua');
  if (fs.existsSync(local)) return local;
  return path.join(TRANSIT_DIR, 'tools', 'test', 'wow-mock.lua');
}

const { mod: fengari, from: FENGARI_DIR } = loadFengari();
const WOW_MOCK_PATH = resolveWowMock();

// Frames carry raw bytes (Wire.Esc). Tests hold them as latin1 strings: one character per byte.
const latin1 = (u8) => Buffer.from(u8).toString('latin1');
const bytesOf = (s) => (typeof s === 'string' ? Buffer.from(s, 'latin1') : s);

// A latin1 string as a Lua string literal: decimal escapes for anything outside printable ASCII.
function luaStr(s) {
  let o = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    o += (c >= 32 && c < 127 && c !== 34 && c !== 92) ? s[i] : '\\' + String(c).padStart(3, '0');
  }
  return o + '"';
}

// Calls the global __fire(event, ...) in state L; string arguments are latin1 (raw bytes), numbers integers.
function fire(L, event, ...args) {
  const { lua, to_luastring } = fengari;
  lua.lua_getglobal(L, to_luastring('__fire'));
  lua.lua_pushstring(L, to_luastring(event));
  for (const a of args) {
    if (typeof a === 'number') lua.lua_pushinteger(L, a);
    else lua.lua_pushstring(L, bytesOf(a));
  }
  if (lua.lua_pcall(L, 1 + args.length, 0, 0) !== lua.LUA_OK) {
    const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1);
    throw new Error('__fire ' + event + ': ' + m);
  }
}

function readAddonFile(name) {
  return fs.readFileSync(path.join(ADDON_DIR, name), 'utf8');
}

// Unified test VM runtime (wasmoon by default when installed, fengari fallback via AZNET_TEST_RUNTIME=fengari).
// Preserves raw latin1 binary strings (bytes 0..255) across exec(), fire(), and host function arguments/returns.
async function createTestRuntime(kind = defaultTestRuntimeName()) {
  if (kind === 'fengari') {
    const { lua, lauxlib, lualib, to_luastring } = fengari;
    return {
      name: 'fengari',
      async prepare() {},
      acquireVM() {
        const L = lauxlib.luaL_newstate();
        lualib.luaL_openlibs(L);
        const a = {
          L: null, n: 0,
          bytes(i) { return lua.lua_tolstring(this.L, i); },
          latin1(i) { const u = lua.lua_tolstring(this.L, i); return u ? latin1(u) : ''; },
          str(i) { return lua.lua_tojsstring(this.L, i); },
          int(i) { return lua.lua_tointeger(this.L, i); },
          num(i) { return lua.lua_tonumber(this.L, i); },
          isString(i) { return lua.lua_isstring(this.L, i); },
          retInt(v) { lua.lua_pushinteger(this.L, v); this.n++; },
          retNum(v) { lua.lua_pushnumber(this.L, v); this.n++; },
          retBool(v) { lua.lua_pushboolean(this.L, v ? 1 : 0); this.n++; },
          retBytes(u8) { lua.lua_pushlstring(this.L, u8, u8.length); this.n++; },
          retLatin1(s) { const b = bytesOf(s); lua.lua_pushlstring(this.L, b, b.length); this.n++; },
          retStr(s) { lua.lua_pushstring(this.L, to_luastring(s)); this.n++; },
          retNil() { lua.lua_pushnil(this.L); this.n++; },
        };
        return {
          L,
          exec(code, chunkName = '=exec') {
            const st = lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunkName));
            if (st !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error('load: ' + m); }
            const r = lua.lua_pcall(L, 0, 1, 0);
            if (r !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error('runtime: ' + m); }
            let out;
            const t = lua.lua_type(L, -1);
            if (t === lua.LUA_TSTRING) out = latin1(lua.lua_tostring(L, -1));
            else if (t === lua.LUA_TBOOLEAN) out = lua.lua_toboolean(L, -1);
            else if (t === lua.LUA_TNUMBER) out = lua.lua_tonumber(L, -1);
            lua.lua_pop(L, 1);
            return out;
          },
          fire(event, ...args) { fire(L, event, ...args); },
          setGlobalFn(name, fn) {
            lua.lua_pushcfunction(L, (Ls) => {
              const prevL = a.L, prevN = a.n;
              a.L = Ls; a.n = 0;
              fn(a);
              const n = a.n;
              a.L = prevL; a.n = prevN;
              return n;
            });
            lua.lua_setglobal(L, to_luastring(name));
          },
          close() {},
        };
      },
    };
  }
  if (kind !== 'wasmoon') throw new Error(`unknown test runtime "${kind}" (wasmoon | fengari)`);

  const { LuaFactory } = require('wasmoon');
  const { smallMemoryWasm } = require('./loadsim/runtime-wasmoon');
  const wasmPath = smallMemoryWasm(require.resolve('wasmoon'));
  const FROZEN_EPOCH_MS = 1700000000000;
  const LUA_TBOOLEAN = 1, LUA_TNUMBER = 3, LUA_TSTRING = 4;
  const enc = new TextEncoder();
  const pool = [];
  const bytecodeCache = new Map();

  async function allocModules(count) {
    const argv1 = process.argv[1];
    process.argv[1] = '/aznet/sim.js';
    let mods;
    try {
      mods = await Promise.all(Array.from({ length: count }, () => new LuaFactory(wasmPath).getLuaModule()));
    } finally {
      process.argv[1] = argv1;
    }
    for (const lw of mods) pool.push(lw.module);
  }

  function wrapModule(M) {
    const cstr = (s) => M.stringToNewUTF8(s);
    const realNow = Date.now;
    Date.now = () => FROZEN_EPOCH_MS;
    let L;
    try {
      L = M._luaL_newstate();
    } finally {
      Date.now = realNow;
    }
    M._luaL_openlibs(L);

    const lenPtr = M._malloc(8);
    const scratchStack = [];
    const fnPtrs = [];
    const cstrs = [];
    let closed = false;

    const allocCstr = (s) => { const p = cstr(s); cstrs.push(p); return p; };
    const K_FIRE = allocCstr('__fire');

    function pushRaw(u8) {
      const n = u8.length;
      const ptr = M._malloc(Math.max(1, n));
      if (n > 0) M.HEAPU8.set(u8, ptr);
      M._lua_pushlstring(L, ptr, n);
      M._free(ptr);
    }
    function readLatin1(idx) {
      const ptr = M._lua_tolstring(L, idx, lenPtr);
      if (!ptr) return null;
      const H = M.HEAPU8;
      const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
      return Buffer.from(H.buffer, H.byteOffset + ptr, n).toString('latin1');
    }
    function readBytes(idx) {
      const ptr = M._lua_tolstring(L, idx, lenPtr);
      if (!ptr) return null;
      const H = M.HEAPU8;
      const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
      return H.slice(ptr, ptr + n);
    }

    const a = {
      n: 0,
      bytes(i) { return readBytes(i); },
      latin1(i) { const s = readLatin1(i); return s === null ? '' : s; },
      str(i) {
        const ptr = M._lua_tolstring(L, i, lenPtr);
        if (!ptr) return '';
        const H = M.HEAPU8;
        const n = (H[lenPtr] | (H[lenPtr + 1] << 8) | (H[lenPtr + 2] << 16) | (H[lenPtr + 3] << 24)) >>> 0;
        return Buffer.from(H.buffer, H.byteOffset + ptr, n).toString('utf8');
      },
      int(i) { return Number(M._lua_tointegerx(L, i, 0)); },
      num(i) { return M._lua_tonumberx(L, i, 0); },
      isString(i) { return M._lua_isstring(L, i) !== 0; },
      retInt(v) { M._lua_pushinteger(L, BigInt(Math.trunc(v))); this.n++; },
      retNum(v) { M._lua_pushnumber(L, v); this.n++; },
      retBool(v) { M._lua_pushboolean(L, v ? 1 : 0); this.n++; },
      retBytes(u8) { pushRaw(u8); this.n++; },
      retLatin1(s) { pushRaw(Buffer.from(String(s), 'latin1')); this.n++; },
      retStr(s) { pushRaw(enc.encode(String(s))); this.n++; },
      retNil() { M._lua_pushnil(L); this.n++; },
    };

    const fail = (prefix) => {
      const m = readLatin1(-1) || '';
      M._lua_settop(L, -2);
      throw new Error(prefix + m);
    };

    const vm = {
      L,
      exec(code, chunkName = '=exec') {
        const cacheable = chunkName && (chunkName.startsWith('@AzNet/') || chunkName === '@wow-mock.lua');
        let bc = cacheable ? bytecodeCache.get(chunkName + '\0' + code.length) : null;
        if (cacheable && bc && bc.code !== code) bc = null;
        if (bc) {
          const ptr = M._malloc(bc.bin.length);
          M.HEAPU8.set(bc.bin, ptr);
          const namePtr = cstr(chunkName);
          const st = M._luaL_loadbufferx(L, ptr, bc.bin.length, namePtr, 0);
          M._free(ptr);
          M._free(namePtr);
          if (st !== 0) fail('load: ');
        } else {
          const src = enc.encode(code);
          const srcPtr = M._malloc(src.length + 1);
          M.HEAPU8.set(src, srcPtr);
          const namePtr = cstr(chunkName);
          const st = M._luaL_loadbufferx(L, srcPtr, src.length, namePtr, 0);
          M._free(srcPtr);
          M._free(namePtr);
          if (st !== 0) fail('load: ');
          if (cacheable) {
            const chunks = [];
            const writer = M.addFunction((Ls, p, sz, ud) => {
              const s = sz >>> 0;
              if (s > 0) chunks.push(M.HEAPU8.slice(p, p + s));
              return 0;
            }, 'iiiii');
            M._lua_dump(L, writer, 0, 0);
            M.removeFunction(writer);
            let total = 0;
            for (const c of chunks) total += c.length;
            const bin = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { bin.set(c, off); off += c.length; }
            bytecodeCache.set(chunkName + '\0' + code.length, { code, bin });
          }
        }
        if (M._lua_pcallk(L, 0, 1, 0, 0, 0) !== 0) fail('runtime: ');
        let out;
        const t = M._lua_type(L, -1);
        if (t === LUA_TSTRING) out = readLatin1(-1);
        else if (t === LUA_TBOOLEAN) out = M._lua_toboolean(L, -1) !== 0;
        else if (t === LUA_TNUMBER) out = M._lua_tonumberx(L, -1, 0);
        M._lua_settop(L, -2);
        return out;
      },
      fire(event, ...args) {
        M._lua_getglobal(L, K_FIRE);
        pushRaw(Buffer.from(event, 'latin1'));
        for (const v of args) {
          if (typeof v === 'number') M._lua_pushinteger(L, BigInt(Math.trunc(v)));
          else pushRaw(bytesOf(v));
        }
        if (M._lua_pcallk(L, 1 + args.length, 0, 0, 0, 0) !== 0) {
          const m = readLatin1(-1) || '';
          M._lua_settop(L, -2);
          throw new Error('__fire ' + event + ': ' + m);
        }
      },
      setGlobalFn(name, fn) {
        const fnPtr = M.addFunction(() => {
          const prevN = a.n;
          a.n = 0;
          fn(a);
          const n = a.n;
          a.n = prevN;
          return n;
        }, 'ii');
        fnPtrs.push(fnPtr);
        const namePtr = cstr(name);
        M._lua_pushcclosure(L, fnPtr, 0);
        M._lua_setglobal(L, namePtr);
        M._free(namePtr);
      },
      close() {
        if (closed) return;
        closed = true;
        M._lua_close(L);
        M._free(lenPtr);
        for (const p of cstrs) M._free(p);
        for (const p of scratchStack) M._free(p);
        for (const p of fnPtrs) M.removeFunction(p);
        pool.push(M);
      },
    };
    return vm;
  }

  return {
    name: 'wasmoon',
    async prepare(count) {
      if (pool.length < count) await allocModules(count - pool.length);
    },
    acquireVM() {
      if (!pool.length) {
        throw new Error('wasmoon test pool exhausted: increase prepare(N) count or close previous world');
      }
      return wrapModule(pool.pop());
    },
  };
}

module.exports = {
  REPO_DIR, ADDON_DIR, TRANSIT_DIR, AZNET_FILES,
  fengari, FENGARI_DIR, WOW_MOCK_PATH,
  TEST_SEED: Number(process.env.AZNET_TEST_SEED || 2),
  hasWasmoon, defaultTestRuntimeName, createTestRuntime,
  readAddonFile, latin1, bytesOf, luaStr, fire,
  readWowMock: () => fs.readFileSync(WOW_MOCK_PATH, 'utf8'),
};
