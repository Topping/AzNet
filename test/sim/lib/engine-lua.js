'use strict';
// Full-fidelity engine: one real Lua 5.1 VM (fengari) per AzNet adopter, running
// the unmodified addon sources (Base, Store, Wire, Sync) against a WoW API shim
// whose answers come from the live World. Crypto.lua is replaced by a
// host-backed stand-in that keeps every wire size (32-char pubkey, 43-char sig,
// 8-char kid, real 6-bit PoW search, real 1024-bit Bloom) - the same trick
// test/load-sim.js uses - so hundreds of VMs boot in seconds.
//
// Differences from test/load-sim.js: dynamic guild/group/zone/combat state,
// whispers to offline players succeed at the API and raise the system-chat
// "No player named" line (driving Sync's offline filter), non-adopters occupy
// channels and friend lists, and every stored item is reported through the
// addon's own event bus instead of being polled.

const fs = require('node:fs');
const path = require('node:path');
const nodeCrypto = require('node:crypto');
const { CH } = require('./world');
const { TAG, CLS } = require('./metrics');
const { substream } = require('./rng');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const LIVE_ADDONS = 'f:\\blizzard\\World of Warcraft\\_forever_\\Interface\\AddOns';

function loadFengari() {
  const candidates = [
    process.env.AZNET_FENGARI,
    'fengari',
    path.join(REPO_ROOT, 'node_modules', 'fengari'),
    path.join(LIVE_ADDONS, 'Transit', 'tools', 'node_modules', 'fengari'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (_) { /* try next */ }
  }
  throw new Error('fengari not found. Set AZNET_FENGARI to its module path or `npm i fengari`.');
}

const CHAN_BY_NAME = { GUILD: CH.GUILD, PARTY: CH.PARTY, RAID: CH.RAID, YELL: CH.YELL, WHISPER: CH.WHISPER, BNET: CH.BNET };

const SHIM = `
__frames = {}
function CreateFrame()
  local f = { __events = {}, __scripts = {} }
  function f:SetScript(k, fn) self.__scripts[k] = fn end
  function f:RegisterEvent(e) self.__events[e] = true end
  __frames[#__frames + 1] = f
  return f
end
DEFAULT_CHAT_FRAME = { AddMessage = function() end }
SlashCmdList = {}
BNET_CLIENT_WOW = "WoW"
ERR_CHAT_PLAYER_NOT_FOUND_S = "No player named '%s' is currently playing."
function ChatFrame_AddMessageEventFilter(ev, fn) __sysFilter = fn end
function __notFound(name)
  if __sysFilter then __sysFilter(nil, "CHAT_MSG_SYSTEM", "No player named '" .. name .. "' is currently playing.") end
end
function UnitName(u) if u == "player" or u == nil then return __NAME end return nil end
function GetRealmName() return __REALM end
function IsInGuild() return __hostState(1) end
function IsInRaid() return __hostState(2) end
function IsInGroup(cat) if cat == 2 then return false end return __hostState(3) end
function IsInInstance() return __hostState(4) end
function IsEncounterInProgress() return __hostState(6) end
-- fengari keeps one math.random state for the whole process; give every VM its own seeded stream.
math.random = __hostRandom
math.randomseed = function() end
function InCombatLockdown() return __hostState(5) end
function issecretvalue() return false end
function debugprofilestop() return 0 end
C_ChatInfo = {
  RegisterAddonMessagePrefix = function() return true end,
  SendAddonMessage = function(pr, tx, ch, tg) return __hostSendAddon(pr, tx, ch or "GUILD", tg or "") end,
}
C_BattleNet = {
  GetFriendAccountInfo = __hostGetBNetAcct,
  GetFriendNumGameAccounts = function() return 0 end,
  GetGameAccountInfoByID = __hostGetBNetById,
  SendGameData = BNSendGameData,
}
C_FriendList = {
  ShowFriends = function() end,
  GetNumFriends = __hostNumFriends,
  GetFriendInfoByIndex = __hostFriendByIdx,
}
function __fire(ev, a1, a2, a3, a4)
  for i = 1, #__frames do
    local f = __frames[i]
    if f.__events[ev] and f.__scripts.OnEvent then f.__scripts.OnEvent(f, ev, a1, a2, a3, a4) end
  end
end
function __tick(dt)
  for i = 1, #__frames do
    local fn = __frames[i].__scripts.OnUpdate
    if fn then fn(__frames[i], dt) end
  end
end
`;

// Host-backed stand-in for Crypto.lua (see header). Same shape as load-sim.js.
const FAST_CRYPTO = `
local A = AzNet
local C = {}
A.Crypto = C
C.SHA256Raw = __hostSHA256
function C.SHA256Hex(m)
  local r = __hostSHA256(tostring(m or ""))
  local o = {}
  for i = 1, 32 do o[i] = string.format("%02x", r:byte(i)) end
  return table.concat(o)
end
function C.HashId(m, n) return A.B64Encode(__hostSHA256(tostring(m or ""))):sub(1, n or 12) end
function C.KeyId(pub) return A.B64Encode(__hostSHA256("AzNet-KID-v1:" .. pub)):sub(1, 8) end
function C.PubFromPriv(priv)
  local pub = A.B64Encode(__hostSHA256("SimPub:" .. priv):sub(1, 24))
  return pub, C.KeyId(pub)
end
function C.GenerateKeyPair(extra)
  local priv = A.B64Encode(__hostSHA256("SimPriv:" .. A.PlayerFullName() .. ":" .. tostring(extra)):sub(1, 16))
  local pub, kid = C.PubFromPriv(priv)
  return priv, pub, kid
end
function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
function C.Sign(priv, pub, msg)
  local expectedPub = C.PubFromPriv(priv)
  if expectedPub ~= pub then return nil end
  return A.B64Encode(__hostSHA256("SimSig:" .. pub .. ":" .. tostring(msg)))
end
function C.Verify(pub, msg, sig)
  if not C.ValidatePubKey(pub) or type(sig) ~= "string" or #sig ~= 43 then return false end
  return sig == A.B64Encode(__hostSHA256("SimSig:" .. pub .. ":" .. tostring(msg)))
end
local function checkZeroBits(rawHash, bits)
  if not bits or bits <= 0 then return true end
  local fb = math.floor(bits / 8)
  for i = 1, fb do if rawHash:byte(i) ~= 0 then return false end end
  local rem = bits % 8
  if rem > 0 and math.floor(rawHash:byte(fb + 1) / (2 ^ (8 - rem))) ~= 0 then return false end
  return true
end
function C.MintPoW(stem, bits)
  bits = bits or 6
  for n = 0, 65535 do
    local tok = A.EncodeInt(n)
    if checkZeroBits(__hostSHA256("AzNet-PoW:" .. stem .. ":" .. tok), bits) then return tok end
  end
  return "A"
end
function C.VerifyPoW(stem, tok, bits)
  bits = bits or 6
  return checkZeroBits(__hostSHA256("AzNet-PoW:" .. stem .. ":" .. tostring(tok)), bits)
end
function C.BloomNew(salt) local b = { salt = tostring(salt or "0"), bytes = {} }; for i = 1, 128 do b.bytes[i] = 0 end; return b end
local function bpos(salt, id)
  local r = __hostSHA256("AzNet-BF:" .. salt .. ":" .. tostring(id))
  local b1, b2, b3, b4, b5, b6 = r:byte(1, 6)
  return (b1 * 256 + b2) % 1024, (b3 * 256 + b4) % 1024, (b5 * 256 + b6) % 1024
end
local function sbit(arr, pos) local i = math.floor(pos / 8) + 1; local m = 2 ^ (pos % 8); if math.floor(arr[i] / m) % 2 == 0 then arr[i] = arr[i] + m end end
local function tbit(arr, pos) local i = math.floor(pos / 8) + 1; local m = 2 ^ (pos % 8); return math.floor((arr[i] or 0) / m) % 2 == 1 end
function C.BloomAdd(bf, id) local p1, p2, p3 = bpos(bf.salt, id); sbit(bf.bytes, p1); sbit(bf.bytes, p2); sbit(bf.bytes, p3) end
function C.BloomHas(bf, id) local p1, p2, p3 = bpos(bf.salt, id); return tbit(bf.bytes, p1) and tbit(bf.bytes, p2) and tbit(bf.bytes, p3) end
function C.BloomEncode(bf) local t = {}; for i = 1, 128 do t[i] = string.char(bf.bytes[i] or 0) end; return bf.salt .. ":" .. A.B64Encode(table.concat(t)) end
function C.BloomDecode(str)
  local salt, b64 = tostring(str or ""):match("^([%w_%-]+):([%w_%-]+)$")
  local raw = b64 and A.B64Decode(b64)
  if not raw or #raw ~= 128 then return nil end
  local bf = { salt = salt, bytes = {} }; for i = 1, 128 do bf.bytes[i] = raw:byte(i) end; return bf
end
`;

// Glue loaded after the addon: event taps, seeding helpers, probes.
const GLUE = `
local A = AzNet
A.DB(); A.Store.EnsureIdentity()
A.On("post", function(e) __hostGot("P", e.id) end)
A.On("reply", function(e) __hostGot("R", e.id) end)
A.On("vote", function(e) __hostGot("V", e.id) end)
A.On("cert", function(c) __hostGot("K", c.author) end)
-- Classify every received envelope / cert as needed (1), duplicate (0) or rejected/parked (2).
__rxChan = nil
do
  local S, W = A.Store, A.Wire
  local origEnv, origCert, origRecv = S.IngestEnvelope, S.IngestCert, W.ReceiveFrame
  W.ReceiveFrame = function(prefix, text, chan, sender)
    local prev = __rxChan
    __rxChan = chan
    origRecv(prefix, text, chan, sender)
    __rxChan = prev
  end
  S.IngestEnvelope = function(env, sender)
    local r1, r2, r3, r4 = origEnv(env, sender)
    if __rxChan and type(env) == "table" then
      local code = 2
      if r1 then code = 1 elseif r2 == "duplicate" then code = 0 end
      __hostRx(env.kind or "P", code, #W.EncodeEnvelope(env), __rxChan)
    end
    return r1, r2, r3, r4
  end
  S.IngestCert = function(cert, sender)
    local r1, r2 = origCert(cert, sender)
    if __rxChan and type(cert) == "table" then
      local code = 2
      if r1 and r2 == "added" then code = 1 elseif r2 == "known" or r2 == "upgraded" then code = 0 end
      __hostRx("K", code, #W.EncodeCert(cert), __rxChan)
    end
    return r1, r2
  end
end
function __digest() return (A.Store.Digest()) end
function __lines(id)
  local env = A.Store.RawEnvelope(id)
  return A.Wire.EncodeCert(A.Store.MyCert()) .. "\\n" .. A.Wire.EncodeEnvelope(env)
end
function __seed(kline, eline)
  A.Store.IngestCert(A.Wire.DecodeCert(kline), nil)
  A.Store.IngestEnvelope(A.Wire.DecodeEnvelope(eline), nil)
end
function __net(on) A.DB().cfg.enabled = on end
-- Count Bloom-summary attempts by trigger (wraps public entry points only; addon code is untouched).
__sc = { beacon = { 0, 0 }, slot = { 0, 0 }, reciprocal = { 0, 0 }, other = { 0, 0 } }
do
  local Y, W = A.Sync, A.Wire
  local ctx = "other"
  local origTick, origRecv, origSend = Y.Tick, W.ReceiveFrame, Y.SendSyncSummary
  Y.Tick = function(...) local prev = ctx; ctx = "slot"; origTick(...); ctx = prev end
  W.ReceiveFrame = function(prefix, text, chan, sender)
    local prev = ctx
    local c = type(text) == "string" and text:sub(1, 1) or ""
    ctx = (c == "B" and "beacon") or (c == "S" and "reciprocal") or "other"
    origRecv(prefix, text, chan, sender)
    ctx = prev
  end
  Y.SendSyncSummary = function(target, hint)
    local ok = origSend(target, hint)
    local rec = __sc[ctx]
    rec[1] = rec[1] + 1
    if ok then rec[2] = rec[2] + 1 end
    return ok
  end
end
__ans = { 0, 0, 0 }   -- summaries answered, envelopes offered, certs offered
do
  local S = A.Store
  local orig = S.MissingForBloom
  S.MissingForBloom = function(bf, maxItems)
    local out = orig(bf, maxItems)
    __ans[1] = __ans[1] + 1
    for i = 1, #out do if out[i].kind == "K" then __ans[3] = __ans[3] + 1 else __ans[2] = __ans[2] + 1 end end
    return out
  end
end
function __stats()
  local w, s = A.Wire.stats, A.Store.stats
  return table.concat({ w.framesSent, w.suppressedEcho, w.throttledOut, w.sendErrors, w.droppedInFlood,
    s.accepted, s.duplicate, s.rejectedSig, s.rejectedQuota, A.Wire.QueueDepth(),
    __sc.beacon[1], __sc.beacon[2], __sc.slot[1], __sc.slot[2], __sc.reciprocal[1], __sc.reciprocal[2], __ans[1], __ans[2], __ans[3] }, ",")
end
`;

const WORDS = ('looking for more guild raid tonight selling crafted gear cheap anyone need a tank healer dps ' +
  'Stormwind Orgrimmar auction house mythic keystone dungeon run invite whisper me price check enchant ' +
  'the of and to in is it that was for on are as with they at be this have from or one had by word but not what all were').split(' ');

function filler(rng, len) {
  let s = '';
  while (s.length < len) s += (s ? ' ' : '') + WORDS[Math.floor(rng() * WORDS.length)];
  return s.slice(0, len).replace(/\s+$/, 'x');
}

class LuaEngine {
  constructor(world, metrics, sc, opts = {}) {
    this.name = 'lua';
    this.world = world; this.m = metrics; this.sc = sc;
    this.fengari = loadFengari();
    this.addonDir = opts.addonDir || REPO_ROOT;
    this.sources = ['Base.lua', 'Crypto.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'].map(f => ({
      file: f, name: '@AzNet/' + f, code: fs.readFileSync(path.join(this.addonDir, f), 'utf8'),
    }));
    this.t = 0;
    this.vms = new Array(world.N).fill(null);
    this.pending = [];           // frames sent this step, delivered next step
    this.idToItem = new Map();   // Lua envelope id -> item index
    this.itemId = [];            // item index -> Lua envelope id
    this.nameToPlayer = new Map();
    for (let i = 0; i < world.N; i++) this.nameToPlayer.set('P' + i, i);
    this.lastPublished = -1;
    this.rng = substream(sc.seed, 'lua-engine');
    this.limits = opts.limits;
    this.lineToItem = new Map();   // encoded E line -> item (to recognise item-bearing frames on the wire)
    this.chunkToItem = new Map();  // first 215 bytes of a chunked E line -> item
    this.textRng = substream(sc.seed, 'lua-text');
    this.sizeSamples = { P: [], R: [] };   // [textLen, wireBytes] pairs for calibration
    this.bootMs = 0;
    const t0 = Date.now();
    for (let s = 0; s < world.nAdopters; s++) this._vm(world.adPlayer[s]);
    this.bootMs = Date.now() - t0;
  }

  fullName(i) { return `P${i}-Realm${this.world.realm[i]}`; }

  _vm(i) {
    if (this.vms[i]) return this.vms[i];
    const { lua, lauxlib, lualib, to_luastring } = this.fengari;
    const w = this.world, self = this;
    const L = lauxlib.luaL_newstate();
    lualib.luaL_openlibs(L);
    const vm = { L, i };
    this.vms[i] = vm;

    const exec = (code, chunk = '=exec') => {
      const st = lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunk));
      if (st !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error(m); }
      const r = lua.lua_pcall(L, 0, 1, 0);
      if (r !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error(`[P${i}] ${m}`); }
      const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
      lua.lua_pop(L, 1);
      return out;
    };
    vm.exec = exec;
    const reg = (name, fn) => { lua.lua_pushcfunction(L, fn); lua.lua_setglobal(L, to_luastring(name)); };
    const setField = (Ls, k, push) => { push(); lua.lua_setfield(Ls, -2, to_luastring(k)); };

    reg('GetTime', (Ls) => { lua.lua_pushnumber(Ls, self.t + 1000); return 1; });
    reg('GetServerTime', (Ls) => { lua.lua_pushinteger(Ls, Math.floor(self.t) + 1700000000); return 1; });
    reg('__hostSHA256', (Ls) => {
      const dig = nodeCrypto.createHash('sha256').update(lua.lua_tostring(Ls, 1)).digest();
      lua.lua_pushlstring(Ls, dig, dig.length);
      return 1;
    });
    reg('__hostState', (Ls) => {
      const k = lua.lua_tointeger(Ls, 1);
      let v = false;
      if (k === 1) v = w.guild[i] >= 0;
      else if (k === 2) v = w.groupChan(i) === CH.RAID;
      else if (k === 3) v = w.groupOf[i] >= 0;
      else if (k === 4) v = w.instance[i] === 1;
      else if (k === 5) v = w.combat[i] === 1;
      else if (k === 6) v = self.limits.inEncounter(i);
      lua.lua_pushboolean(Ls, v ? 1 : 0);
      return 1;
    });
    reg('__hostSendAddon', (Ls) => {
      const text = lua.lua_tojsstring(Ls, 2);
      const chatType = lua.lua_tojsstring(Ls, 3);
      const target = lua.lua_isstring(Ls, 4) ? lua.lua_tojsstring(Ls, 4) : '';
      lua.lua_pushinteger(Ls, self._send(i, text, chatType, target));
      return 1;
    });
    reg('BNSendGameData', (Ls) => {
      const gid = lua.lua_tointeger(Ls, 1);
      const text = lua.lua_tojsstring(Ls, 3);
      lua.lua_pushboolean(Ls, self._sendBNet(i, gid - 1000, text) ? 1 : 0);
      return 1;
    });
    const onlineBnet = () => { const out = []; const b = w.bnetFriends[i]; for (let k = 0; k < b.length; k++) if (w.online[b[k]]) out.push(b[k]); return out; };
    const pushAcct = (Ls, f) => {
      lua.lua_newtable(Ls);
      setField(Ls, 'gameAccountID', () => lua.lua_pushinteger(Ls, 1000 + f));
      setField(Ls, 'characterName', () => lua.lua_pushstring(Ls, to_luastring('P' + f)));
      setField(Ls, 'realmName', () => lua.lua_pushstring(Ls, to_luastring('Realm' + w.realm[f])));
      setField(Ls, 'clientProgram', () => lua.lua_pushstring(Ls, to_luastring('WoW')));
      setField(Ls, 'isOnline', () => lua.lua_pushboolean(Ls, w.online[f] ? 1 : 0));
    };
    reg('BNGetNumFriends', (Ls) => { const n = onlineBnet().length; lua.lua_pushinteger(Ls, n); lua.lua_pushinteger(Ls, n); return 2; });
    reg('__hostGetBNetAcct', (Ls) => {
      const f = onlineBnet()[lua.lua_tointeger(Ls, 1) - 1];
      if (f === undefined) { lua.lua_pushnil(Ls); return 1; }
      lua.lua_newtable(Ls);
      pushAcct(Ls, f);
      lua.lua_setfield(Ls, -2, to_luastring('gameAccountInfo'));
      return 1;
    });
    reg('__hostGetBNetById', (Ls) => {
      const f = lua.lua_tointeger(Ls, 1) - 1000;
      if (!(f >= 0 && f < w.N)) { lua.lua_pushnil(Ls); return 1; }
      pushAcct(Ls, f);
      return 1;
    });
    reg('__hostNumFriends', (Ls) => { lua.lua_pushinteger(Ls, w.charFriends[i].length); return 1; });
    reg('__hostFriendByIdx', (Ls) => {
      const f = w.charFriends[i][lua.lua_tointeger(Ls, 1) - 1];
      if (f === undefined) { lua.lua_pushnil(Ls); return 1; }
      lua.lua_newtable(Ls);
      setField(Ls, 'name', () => lua.lua_pushstring(Ls, to_luastring(self.fullName(f))));
      setField(Ls, 'connected', () => lua.lua_pushboolean(Ls, w.online[f] ? 1 : 0));
      setField(Ls, 'mobile', () => lua.lua_pushboolean(Ls, 0));
      return 1;
    });
    const vrng = substream(this.sc.seed, 'vm' + i);
    reg('__hostRandom', (Ls) => {
      const n = lua.lua_gettop(Ls), u = vrng();
      if (n === 0) { lua.lua_pushnumber(Ls, u); return 1; }
      const lo = n >= 2 ? lua.lua_tonumber(Ls, 1) : 1, hi = lua.lua_tonumber(Ls, n >= 2 ? 2 : 1);
      lua.lua_pushnumber(Ls, lo + Math.floor(u * (hi - lo + 1)));
      return 1;
    });
    reg('__hostRx', (Ls) => {
      const cls = CLS[lua.lua_tojsstring(Ls, 1)], chan = CHAN_BY_NAME[lua.lua_tojsstring(Ls, 4)];
      if (cls !== undefined && chan !== undefined) self.m.itemRx(cls, lua.lua_tointeger(Ls, 2), lua.lua_tointeger(Ls, 3), chan);
      return 0;
    });
    reg('__hostGot', (Ls) => {
      const kind = lua.lua_tojsstring(Ls, 1), id = lua.lua_tojsstring(Ls, 2);
      self._got(i, kind, id);
      return 0;
    });

    exec(`__NAME = ${JSON.stringify('P' + i)}; __REALM = ${JSON.stringify('Realm' + w.realm[i])}`);
    exec(SHIM, '@sim/shim.lua');
    for (const src of this.sources) {
      if (src.file === 'Crypto.lua') exec(FAST_CRYPTO, '@sim/FastSimCrypto.lua');
      else exec(src.code, src.name);
    }
    exec(GLUE, '@sim/glue.lua');
    const P = this.sc.protocol || {};
    const set = [];
    if (P.beaconGuildSec != null) set.push(`Y.BEACON_GUILD_SEC = ${P.beaconGuildSec}`);
    if (P.beaconYellSec != null) set.push(`Y.BEACON_YELL_SEC = ${P.beaconYellSec}`);
    if (P.beaconFriendsSec != null) set.push(`Y.BEACON_FRIENDS_SEC = ${P.beaconFriendsSec}`);
    if (P.syncPeerCooldown != null) set.push(`Y.SYNC_PEER_COOLDOWN = ${P.syncPeerCooldown}`);
    if (P.rateBytesPerSec != null) set.push(`W.RATE_BYTES_PER_SEC = ${P.rateBytesPerSec}`);
    if (P.burstBytes != null) set.push(`W.BURST_BYTES = ${P.burstBytes}`);
    if (set.length) exec(`local Y, W = AzNet.Sync, AzNet.Wire\n${set.join('\n')}`);

    const call = (fn, nargs, push) => {
      lua.lua_getglobal(L, to_luastring(fn));
      push();
      if (lua.lua_pcall(L, nargs, 0, 0) !== lua.LUA_OK) {
        const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error(`[P${i}] ${m}`);
      }
    };
    const ps = (s) => lua.lua_pushstring(L, to_luastring(s));
    vm.tick = (dt) => call('__tick', 1, () => lua.lua_pushnumber(L, dt));
    vm.addon = (text, chan, sender) => call('__fire', 5, () => { ps('CHAT_MSG_ADDON'); ps('AzNet1'); ps(text); ps(chan); ps(sender); });
    vm.bnet = (text, gid) => call('__fire', 5, () => { ps('BN_CHAT_MSG_ADDON'); ps('AzNet1'); ps(text); ps('WHISPER'); lua.lua_pushinteger(L, gid); });
    vm.fire = (ev) => call('__fire', 1, () => ps(ev));
    vm.notFound = (name) => call('__notFound', 1, () => ps(name));
    return vm;
  }

  _got(i, kind, id) {
    if (kind === 'K') {
      const author = this.nameToPlayer.get(id.replace(/-.*$/, ''));
      if (author !== undefined) this.m.gainCert(i, author, this.t);
      return;
    }
    let item = this.idToItem.get(id);
    if (item === undefined) {
      // First time anyone stores this id: node i is the author, mid-publish.
      item = this.m.newItem(kind, i, this.seeding ? -1 : this.t);
      this.idToItem.set(id, item);
      this.itemId[item] = id;
      this.lastPublished = item;
    }
    this.m.gain(i, item, this.t);
  }

  static tagOf(text) {
    const c = text.charCodeAt(0);
    if (c === 69) { const k = text[2]; return TAG[k] !== undefined ? TAG[k] : TAG.P; }   // E
    return TAG[text[0]] !== undefined ? TAG[text[0]] : TAG.C;
  }

  // Recognise frames that carry an envelope or a cert, for transmissions-per-item accounting.
  _noteTx(text, copies) {
    const c0 = text.charCodeAt(0), m = this.m;
    if (c0 === 69) { const it = this.lineToItem.get(text); if (it !== undefined) m.itemTx(m.itemCls[it], copies); }
    else if (c0 === 75) m.itemTx(3, copies);
    else if (c0 === 67) {
      const parts = text.split('\t');
      if (parts[2] === '1') { const it = this.chunkToItem.get(parts.slice(4).join('\t')); if (it !== undefined) m.itemTx(m.itemCls[it], copies); }
    }
  }

  _rememberLine(item, line) {
    this.lineToItem.set(line, item);
    if (line.length > 250) this.chunkToItem.set(line.slice(0, 215), item);
  }

  // Host side of C_ChatInfo.SendAddonMessage. Returns an Enum.SendAddonMessageResult value.
  _send(i, text, chatType, target) {
    const w = this.world, m = this.m;
    if (!w.online[i]) return 9;
    const bytes = Buffer.byteLength(text, 'utf8');
    const tag = LuaEngine.tagOf(text);
    if (chatType === 'WHISPER') {
      const dest = this.nameToPlayer.get(target.replace(/-.*$/, ''));
      if (dest === undefined) return 9;
      const code = this.limits.check(i, CH.WHISPER, this.t);
      if (code) return code;
      let status = 0;
      if (!w.online[dest]) status = 1;
      else if (w.faction[dest] !== w.faction[i]) status = 3;
      else if (!w.adopter[dest]) status = 2;
      m.unicast(this.t, i, CH.WHISPER, tag, bytes, dest, status);
      if (status === 0) { this.pending.push({ dest, bnet: false, text, chan: 'WHISPER', from: this.fullName(i) }); this._noteTx(text, 1); return 0; }
      if (status === 2) { this._noteTx(text, 0); return 0; }
      this.pending.push({ dest: i, notFound: target });
      return this.limits.p.offlineWhisperFails ? 9 : 0;
    }
    const chan = CHAN_BY_NAME[chatType];
    if (chan === undefined || chan === CH.BNET) return 9;
    const aud = w.audience(i, chan);
    if (!aud) return 9;
    const code = this.limits.check(i, chan, this.t);
    if (code) return code;
    m.broadcast(this.t, i, chan, tag, bytes, aud);
    this._noteTx(text, aud.length - 1);
    const from = this.fullName(i);
    for (let k = 0; k < aud.length; k++) {
      if (aud[k] !== i) this.pending.push({ dest: aud[k], bnet: false, text, chan: chatType, from });
    }
    return 0;
  }

  _sendBNet(i, dest, text) {
    const w = this.world;
    if (!w.online[i] || !(dest >= 0 && dest < w.N) || !w.bnetFriends[i].includes(dest)) return false;
    const bytes = Buffer.byteLength(text, 'utf8');
    const tag = LuaEngine.tagOf(text);
    if (!w.online[dest]) { this.m.bnetRefused(); return false; }
    if (this.limits.check(i, CH.BNET, this.t)) return false;
    const status = w.adopter[dest] ? 0 : 2;
    this.m.unicast(this.t, i, CH.BNET, tag, bytes, dest, status);
    this._noteTx(text, status === 0 ? 1 : 0);
    if (status === 0) this.pending.push({ dest, bnet: true, text, gid: 1000 + i });
    return true;
  }

  // --------------------------------------------------------- world callbacks
  has(player, item) { return this.m.has(player, item) === 1; }

  preseed(list) {
    if (!list.length) return;
    const w = this.world;
    this.seeding = true;
    const targets = [];
    for (let s = 0; s < w.nAdopters; s++) { const p = w.adPlayer[s]; if (!w.cold[p]) targets.push(p); }
    for (const it of list) {
      let author = it.author;
      if (w.cold[author]) author = targets[0];
      const vm = this._vm(author);
      vm.exec('__net(false)');
      this.lastPublished = -1;
      if (it.kind === 'P') this._luaPublish(vm, it, -1);
      else if (it.seedPost.item >= 0) this._luaPublish(vm, it, it.seedPost.item);
      const item = this.lastPublished;
      vm.exec('__net(true)');
      if (item < 0) continue;
      it.item = item;
      const lines = vm.exec(`return __lines(${JSON.stringify(this.itemId[item])})`).split('\n');
      this._rememberLine(item, lines[1]);
      const k = JSON.stringify(lines[0]), e = JSON.stringify(lines[1]);
      for (const p of targets) if (p !== author) this._vm(p).exec(`__seed(${k}, ${e})`);
    }
    this.seeding = false;
  }

  _luaPublish(vm, a, targetItem) {
    if (a.kind === 'P') {
      const title = filler(this.textRng, a.titleLen), body = filler(this.textRng, a.bodyLen);
      vm.exec(`AzNet.PublishPost({ app = "scrolls", board = "tavern", title = ${JSON.stringify(title)}, body = ${JSON.stringify(body)} })`);
    } else if (a.kind === 'R') {
      const root = JSON.stringify(this.itemId[targetItem]);
      vm.exec(`AzNet.PublishReply({ app = "scrolls", root = ${root}, parent = ${root}, body = ${JSON.stringify(filler(this.textRng, a.bodyLen))} })`);
    } else {
      vm.exec(`AzNet.Vote(${JSON.stringify(this.itemId[targetItem])}, ${a.val})`);
    }
  }

  publish(a, actor, targetItem, t) {
    this.t = t;
    this.lastPublished = -1;
    this._luaPublish(this.vms[actor], a, targetItem);
    if (a.change) return targetItem;          // LWW vote slot replaced in place: no new item
    const item = this.lastPublished;
    if (item >= 0) {
      this.m.trackCert(actor, t);
      const line = this.vms[actor].exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(this.itemId[item])}))`);
      this._rememberLine(item, line);
      if (a.kind !== 'V') this.sizeSamples[a.kind].push([(a.titleLen || 0) + a.bodyLen, line.length]);
      this.m.content(a.kind === 'V' ? 1 : (a.titleLen || 0) + a.bodyLen);
    }
    return item;
  }

  onLogin(i, cold, t) {
    this.t = t;
    const vm = this._vm(i);
    vm.fire('PLAYER_LOGIN');
    vm.tick(this.rng() * 2);        // real clients are not tick-synchronised
  }
  onLogout() {}
  onRoster(i) { if (this.world.online[i]) this.vms[i].fire('GROUP_ROSTER_UPDATE'); }
  onFriendOnline(i) { this.vms[i].fire('FRIENDLIST_UPDATE'); }
  onCombat() {}

  step(t, dt) {
    this.t = t;
    const w = this.world;
    const batch = this.pending;
    this.pending = [];
    for (let k = 0; k < batch.length; k++) {
      const f = batch[k];
      if (!w.online[f.dest]) continue;
      const vm = this.vms[f.dest];
      if (f.notFound !== undefined) vm.notFound(f.notFound);
      else if (f.bnet) vm.bnet(f.text, f.gid);
      else vm.addon(f.text, f.chan, f.from);
    }
    const on = w.onlineAd;
    for (let k = 0; k < on.length; k++) this.vms[on[k]].tick(dt);
  }

  digestStats() {
    const on = this.world.onlineAd, counts = new Map();
    let best = 0;
    for (let k = 0; k < on.length; k++) {
      const d = this.vms[on[k]].exec('return __digest()');
      const c = (counts.get(d) || 0) + 1;
      counts.set(d, c);
      if (c > best) best = c;
    }
    return { modalShare: on.length ? best / on.length : 1, distinct: counts.size };
  }

  stats() {
    const keys = ['framesSent', 'suppressedEcho', 'throttledOut', 'sendErrors', 'droppedInFlood', 'accepted', 'duplicate', 'rejectedSig', 'rejectedQuota', 'queueDepthAtEnd',
      'sBeaconTried', 'sBeaconSent', 'sSlotTried', 'sSlotSent', 'sReciprocalTried', 'sReciprocalSent', 'sAnswered', 'sAnswerEnvs', 'sAnswerCerts'];
    const out = Object.fromEntries(keys.map(k => [k, 0]));
    for (const vm of this.vms) {
      if (!vm) continue;
      vm.exec('return __stats()').split(',').forEach((v, k) => { out[keys[k]] += Number(v); });
    }
    out.bootMs = this.bootMs;
    return out;
  }
}

module.exports = { LuaEngine, REPO_ROOT };
