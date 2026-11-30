'use strict';
// Lua runtime adapter: fengari (Lua 5.3 re-implemented in JS). Reference runtime of the simulator.
//
// Adapter contract (shared with runtime-wasmoon.js):
//   rt.newVM(user, hostFns) -> vm          hostFns: { globalName: fn(user, a) }
//   vm.exec(code, chunkName) -> string|undefined   (string result of the chunk, if it returned one)
//   vm.tick(dt)                            calls global __tick(dt)
//   vm.fireAddon(prefix, text, chan, sender)   __fire("CHAT_MSG_ADDON", ...)      (all Uint8Array)
//   vm.fireBNet(prefix, text, gid)             __fire("BN_CHAT_MSG_ADDON", prefix, text, "WHISPER", gid)
//   rt.bytes(jsString) -> Uint8Array       encode an ASCII/UTF-8 JS string once, for reuse
// Host function argument/return API `a` (valid only during the call):
//   a.bytes(i) Uint8Array (do not mutate) | a.str(i) JS string (latin1) | a.int(i) | a.num(i) | a.isString(i)
//   a.retInt(v) a.retNum(v) a.retBool(v) a.retBytes(u8) a.retStr(js) a.retNil()   (each pushes one result)
// Strings cross the boundary as raw bytes: no UTF-8 decode/re-encode per message.

function latin1(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return s;
}

function create(fengari) {
  const { lua, lauxlib, lualib, to_luastring } = fengari;
  const K_TICK = to_luastring('__tick');
  const K_FIRE = to_luastring('__fire');
  const K_ADDON = to_luastring('CHAT_MSG_ADDON');
  const K_BNADDON = to_luastring('BN_CHAT_MSG_ADDON');
  const K_WHISPER = to_luastring('WHISPER');

  // One argument/return accessor object, re-pointed at the calling state for every host call.
  const a = {
    L: null, n: 0,
    bytes(i) { return lua.lua_tolstring(this.L, i); },
    bytesView(i) { return lua.lua_tolstring(this.L, i); },
    str(i) { return latin1(lua.lua_tolstring(this.L, i)); },
    int(i) { return lua.lua_tointeger(this.L, i); },
    num(i) { return lua.lua_tonumber(this.L, i); },
    isString(i) { return lua.lua_isstring(this.L, i); },
    retInt(v) { lua.lua_pushinteger(this.L, v); this.n++; },
    retNum(v) { lua.lua_pushnumber(this.L, v); this.n++; },
    retBool(v) { lua.lua_pushboolean(this.L, v ? 1 : 0); this.n++; },
    retBytes(u8) { lua.lua_pushlstring(this.L, u8, u8.length); this.n++; },
    retStr(s) { lua.lua_pushstring(this.L, to_luastring(s)); this.n++; },
    retNil() { lua.lua_pushnil(this.L); this.n++; },
  };

  function newVM(user, hostFns) {
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);
    for (const name of Object.keys(hostFns)) {
      const fn = hostFns[name];
      lua.lua_pushcfunction(L, (Ls) => {
        const prevL = a.L, prevN = a.n; // host calls can nest (exec -> host fn)
        a.L = Ls; a.n = 0;
        fn(user, a);
        const n = a.n;
        a.L = prevL; a.n = prevN;
        return n;
      });
      lua.lua_setglobal(L, to_luastring(name));
    }
    const fail = () => {
      const m = lua.lua_tojsstring(L, -1);
      lua.lua_pop(L, 1);
      throw new Error(`[${user && user.name}] ${m}`);
    };
    return {
      L,
      exec(code, chunk = '=exec') {
        if (lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunk)) !== lua.LUA_OK) fail();
        if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) fail();
        const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
        lua.lua_pop(L, 1);
        return out;
      },
      tick(dt) {
        lua.lua_getglobal(L, K_TICK);
        lua.lua_pushnumber(L, dt);
        if (lua.lua_pcall(L, 1, 0, 0) !== lua.LUA_OK) fail();
      },
      fireEvent(evBytes) {
        lua.lua_getglobal(L, K_FIRE);
        lua.lua_pushstring(L, evBytes);
        if (lua.lua_pcall(L, 1, 0, 0) !== lua.LUA_OK) fail();
      },
      notFound(nameStr) {
        const K_NF = to_luastring('__notFound');
        lua.lua_getglobal(L, K_NF);
        lua.lua_pushstring(L, to_luastring(nameStr));
        if (lua.lua_pcall(L, 1, 0, 0) !== lua.LUA_OK) fail();
      },
      digest() {
        lua.lua_getglobal(L, to_luastring('__digest'));
        if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) fail();
        const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
        lua.lua_pop(L, 1);
        return out;
      },
      statsStr() {
        lua.lua_getglobal(L, to_luastring('__stats'));
        if (lua.lua_pcall(L, 0, 1, 0) !== lua.LUA_OK) fail();
        const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
        lua.lua_pop(L, 1);
        return out;
      },
      sysmsg(msgStr) {
        lua.lua_getglobal(L, to_luastring('__sysmsg'));
        lua.lua_pushstring(L, to_luastring(msgStr));
        if (lua.lua_pcall(L, 1, 1, 0) !== lua.LUA_OK) fail();
        const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
        lua.lua_pop(L, 1);
        return out;
      },
      fireAddon(prefix, text, chan, sender) {
        lua.lua_getglobal(L, K_FIRE);
        lua.lua_pushstring(L, K_ADDON);
        lua.lua_pushstring(L, prefix);
        lua.lua_pushstring(L, text);
        lua.lua_pushstring(L, chan);
        lua.lua_pushstring(L, sender);
        if (lua.lua_pcall(L, 5, 0, 0) !== lua.LUA_OK) fail();
      },
      fireBNet(prefix, text, gid) {
        lua.lua_getglobal(L, K_FIRE);
        lua.lua_pushstring(L, K_BNADDON);
        lua.lua_pushstring(L, prefix);
        lua.lua_pushstring(L, text);
        lua.lua_pushstring(L, K_WHISPER);
        lua.lua_pushinteger(L, gid);
        if (lua.lua_pcall(L, 5, 0, 0) !== lua.LUA_OK) fail();
      },
    };
  }

  return {
    name: 'fengari',
    luaVersion: 'Lua 5.3 (fengari 0.1.5, JS)',
    sharedRngAvailable: true, // math.random state is module-global in fengari
    newVM,
    bytes: (s) => to_luastring(s),
  };
}

module.exports = { create, latin1 };
