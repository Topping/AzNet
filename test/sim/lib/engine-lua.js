'use strict';
// Full-fidelity engine: one real Lua VM per AzNet adopter, running the unmodified addon sources
// (Base, Store, Wire, Sync) against a WoW API shim whose answers come from the live World.
//
// The Lua implementation sits behind the runtime adapter contract shared with test/load-sim.js
// (see lib/lua-host.js): wasmoon (Lua 5.4 in WebAssembly, default) or fengari (Lua 5.3 in JS).
// Crypto.lua is replaced by the shared host-backed stand-in that keeps every wire size (32-char
// pubkey, 43-char sig, 8-char kid, real 6-bit PoW, real 1024-bit Bloom).
//
// What this engine adds over test/load-sim.js is the world: dynamic guild / group / zone / combat
// state, sessions, non-adopters in channels and friend lists, scenario-driven activity.

const fs = require('node:fs');
const path = require('node:path');
const { CH } = require('./world');
const { TAG, CLS } = require('./metrics');
const { substream } = require('./rng');
const { createFengariRuntime, FAST_CRYPTO, CRYPTO_HOST_FNS } = require('./lua-host');

const REPO_ROOT = process.env.AZNET_ADDON_DIR ? path.resolve(process.env.AZNET_ADDON_DIR) : path.join(__dirname, '..', '..', '..');

// Frames carry raw bytes (Wire.Esc); JS holds them as latin1 strings. luaLit makes a Lua string literal of one
// (decimal escapes), so a frame can be embedded in exec'd code; NUL never occurs in a frame and separates two.
function luaLit(s) {
  let o = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    o += (c >= 32 && c < 127 && c !== 34 && c !== 92) ? s[i] : '\\' + String(c).padStart(3, '0');
  }
  return o + '"';
}

const CHAN_BY_NAME = { GUILD: CH.GUILD, PARTY: CH.PARTY, RAID: CH.RAID, YELL: CH.YELL, WHISPER: CH.WHISPER, BNET: CH.BNET };

const SHIM = `
do
  -- every VM gets its own seeded stream from the host (fengari shares one math.random state per process)
  local hostRand, floor = __hostRand, math.floor
  math.random = function(m, n)
    local r = hostRand()
    if m == nil then return r end
    if n == nil then m, n = 1, m end
    return floor(r * (n - m + 1)) + m
  end
  math.randomseed = function() end
end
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
function UnitName(u) if u == "player" or u == nil then return __NAME, __SURNAME end return nil end
function UnitFullName(u) if u == "player" or u == nil then return __NAME, __SURNAME end return nil end
function GetRealmName() return "" end
function GetNormalizedRealmName() return "" end
Enum = Enum or {}
Enum.GameRule = Enum.GameRule or { PvPRuleset = 213, RPRuleset = 214, HardcoreRuleset = 10 }
C_GameRules = { IsGameRuleActive = function(rule)
  local r = __RULESET or "N"
  if rule == Enum.GameRule.PvPRuleset then return r == "P" or r == "Q" end
  if rule == Enum.GameRule.RPRuleset then return r == "R" or r == "Q" end
  if rule == Enum.GameRule.HardcoreRuleset then return r == "H" end
  return false
end }
function GetCurrentRegion() return __REGION or 1 end
function IsInGuild() return __hostState(1) end
function IsInRaid() return __hostState(2) end
function IsInGroup(cat) if cat == 2 then return false end return __hostState(3) end
function IsInInstance() return __hostState(4) end
function InCombatLockdown() return __hostState(5) end
function IsEncounterInProgress() return __hostState(6) end
function issecretvalue() return false end
function debugprofilestop() return 0 end
C_ChatInfo = {
  RegisterAddonMessagePrefix = function() return true end,
  SendAddonMessage = function(pr, tx, ch, tg) return __hostSendAddon(pr, tx, ch or "GUILD", tg or "") end,
}
function BNSendGameData(gid, prefix, text) return __hostSendBNet(gid, text, 0) end
function BNGetNumFriends() local n = __hostNumBNet(); return n, n end
C_BattleNet = {
  GetFriendAccountInfo = function(i)
    local gid, name, realm = __hostBNetFriend(i)
    if not gid then return nil end
    return { gameAccountInfo = { gameAccountID = gid, characterName = name, realmName = realm, clientProgram = "WoW", isOnline = true } }
  end,
  GetFriendNumGameAccounts = function() return 0 end,
  GetGameAccountInfoByID = function(id)
    local gid, name, realm, on = __hostBNetById(id)
    if not gid then return nil end
    return { gameAccountID = gid, characterName = name, realmName = realm, clientProgram = "WoW", isOnline = on }
  end,
  SendGameData = function(gid, prefix, text) return __hostSendBNet(gid, text, 1) end,
}
C_FriendList = {
  ShowFriends = function() end,
  GetNumFriends = __hostNumFriends,
  GetFriendInfoByIndex = function(i)
    local full, connected = __hostFriendByIdx(i)
    if not full then return nil end
    return { name = full, connected = connected, mobile = false }
  end,
  GetFriendInfo = function(n)
    local full, connected = __hostFriendByName(n)
    if not full then return nil end
    return { name = full, connected = connected, mobile = false }
  end,
}
-- Group & guild roster by name (live): UnitInParty / UnitInRaid / UnitIsConnected / GetGuildRosterInfo.
function UnitInParty(n) local g = __hostGroupMember(n); return g end
function UnitInRaid(n) local g = __hostGroupMember(n); if g and __hostState(2) then return 1 end return nil end
function UnitIsConnected(n) local g, c = __hostGroupMember(n); return (g and c) and true or false end
function GetNumGuildMembers() local n = __hostNumGuild(); return n, n, n end
function GetGuildRosterInfo(i)
  local full, on = __hostGuildByIdx(i)
  if not full then return nil end
  return full, "", 1, 80, "", "", "", "", on
end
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

const WIRE_HANDLER_SHIM = `
do
  local W = AzNet.Wire
  local origSetHandler = W.SetHandler
  W.SetHandler = function(fn)
    return origSetHandler(function(payload, chan, sender, arrivedAt)
      if __cohortFilterPayload then
        payload = __cohortFilterPayload(payload, chan, sender, arrivedAt)
        if not payload then return end
      end
      return fn(payload, chan, sender, arrivedAt)
    end)
  end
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
  local S, W, Y, Crypto = A.Store, A.Wire, A.Sync, A.Crypto
  local origEnv, origCert, origRecv = S.IngestEnvelope, S.IngestCert, W.ReceiveFrame
  local origGC, origRebuild = S.GarbageCollect, S.RebuildIndex
  local function trackEvictions(fn)
    return function(...)
      local envs = A.RealmDB().envs
      local before = {}
      for id in pairs(envs) do before[id] = true end
      local r = table.pack(fn(...))
      for id in pairs(before) do
        if not envs[id] then __hostLose(id) end
      end
      return table.unpack(r, 1, r.n)
    end
  end
  S.GarbageCollect = trackEvictions(origGC)
  S.RebuildIndex = trackEvictions(origRebuild)

  local function countTabs(s)
    local n = 0
    for _ in string.gmatch(s, "\\t") do n = n + 1 end
    return n
  end
  local v1Rej, v1RejByte = {}, {}
  if __COHORT_V1_ONLY then
    W.LocalFeatures = function() return 1 end
    W.IsV2Dest = function() return false, nil end
    if S.V1Digest then S.Digest = S.V1Digest end
    if S.V1GuildDigest then S.GuildDigest = S.V1GuildDigest end
  end
  if __COHORT_STRICT ~= nil then
    __cohortFilterPayload = function(payload)
      if type(payload) == "string" and payload:sub(1, 2) == "B\\t" and countTabs(payload) >= 8 then
        if __COHORT_STRICT then return nil end
        local base = payload:match("^([^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*)\\t")
        if base then return base end
      end
      return payload
    end
    if __COHORT_EXT_BEACON then
      local origMakeBeacon = Y.MakeBeacon
      Y.MakeBeacon = function(...)
        local b = origMakeBeacon(...)
        if type(b) == "string" then return b .. "\\tv2" end
        return b
      end
    end
    if __COHORT_STRICT then
      local origBuildBloom = S.BuildBloom
      S.BuildBloom = function(salt, shardIdx, shardBits)
        local bf = origBuildBloom(salt, shardIdx, shardBits)
        local mod = 2 ^ (tonumber(shardBits) or 0)
        local si = (tonumber(shardIdx) or 0) % mod
        local mNow = A.MonoTime()
        for key, exp in pairs(v1Rej) do
          if exp > mNow then
            if mod == 1 then
              Crypto.BloomAdd(bf, key)
            else
              local b9 = v1RejByte[key]
              if not b9 then b9 = string.byte(Crypto.SHA256Raw(key), 9); v1RejByte[key] = b9 end
              if b9 % mod == si then Crypto.BloomAdd(bf, key) end
            end
          end
        end
        return bf
      end
    end
  end

  W.ReceiveFrame = function(prefix, text, chan, sender)
    if __COHORT_V1_ONLY and type(text) == "string" and #text > 0 then
      local fb = string.byte(text, 1)
      if fb >= 128 or fb < 9 then return end
    end
    local prev = __rxChan
    __rxChan = chan
    origRecv(prefix, text, chan, sender)
    __rxChan = prev
  end
  local EXT_TABS = { P = 5, R = 4, V = 2, D = 1 }
  local EXT_PAT = {
    P = "^([^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*)\\t",
    R = "^([^\\t]*\\t[^\\t]*\\t[^\\t]*\\t[^\\t]*)\\t",
    V = "^([^\\t]*\\t[^\\t]*)\\t",
    D = "^([^\\t]*)\\t",
  }
  S.IngestEnvelope = function(env, sender)
    local r1, r2, r3, r4
    local kind = type(env) == "table" and env.kind or nil
    local needTabs = kind and EXT_TABS[kind]
    if __COHORT_STRICT ~= nil and needTabs and type(env.wire) == "string" and countTabs(env.wire) >= needTabs then
      if __COHORT_STRICT then
        local author = A.NormalizeAuthor(env.author)
        local kid = type(env.kid) == "string" and env.kid or nil
        local ts = A.Num(env.ts) and math.floor(env.ts) or nil
        local eid = env.id or (author and kid and ts and S.MakeEnvId(kind, author, kid, ts, env.wire))
        if not eid then
          S.stats.rejectedSchema = S.stats.rejectedSchema + 1
          r1, r2 = false, "invalid fields"
        else
          local rk = S.ItemKey(eid, ts)
          if v1Rej[rk] and v1Rej[rk] > A.MonoTime() then
            S.stats.rejectedCached = S.stats.rejectedCached + 1
            r1, r2 = false, "rejected before"
          else
            if kind ~= "V" then v1Rej[rk] = A.MonoTime() + (S.REJECT_TTL or 3600) end
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            r1, r2 = false, "malformed payload"
          end
        end
      else
        local baseWire = env.wire:match(EXT_PAT[kind])
        if baseWire then
          local rawWire = env.wire
          local oId, oStem, oSig = S.MakeEnvId, S.EnvStem, S.EnvSignString
          S.MakeEnvId = function(k, a, kid, ts, w) return oId(k, a, kid, ts, w == baseWire and rawWire or w) end
          S.EnvStem = function(k, a, kid, ts, w) return oStem(k, a, kid, ts, w == baseWire and rawWire or w) end
          S.EnvSignString = function(k, a, kid, ts, pow, w) return oSig(k, a, kid, ts, pow, w == baseWire and rawWire or w) end
          local copy = {}
          for k, v in pairs(env) do copy[k] = v end
          copy.wire = baseWire
          r1, r2, r3, r4 = origEnv(copy, sender)
          S.MakeEnvId, S.EnvStem, S.EnvSignString = oId, oStem, oSig
          if r1 and type(r2) == "table" then
            r2.wire = rawWire
            local stored = A.RealmDB().envs[r2.id]
            if stored then stored.wire = rawWire end
          end
        else
          r1, r2, r3, r4 = origEnv(env, sender)
        end
      end
    else
      r1, r2, r3, r4 = origEnv(env, sender)
    end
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
  return A.Wire.EncodeCert(A.Store.MyCert()) .. "\\0" .. A.Wire.EncodeEnvelope(env)
end
function __seed(kline, eline)
  A.Store.IngestCert(A.Wire.DecodeCert(kline), nil)
  A.Store.IngestEnvelope(A.Wire.DecodeEnvelope(eline), nil)
end
function __net(on) A.DB().cfg.enabled = on end
-- Count Bloom-summary attempts by trigger (wraps public entry points only; addon code is untouched). The trigger
-- is the Sync.lua line that called Y.SendSyncSummary, mapped to a category by the engine (__SC_LINE, built by
-- summaryCallers below), so the counts line up with the abstract engine's sBeacon / sSlot / ... counters.
__SC_CATS = { "Beacon", "Slot", "FollowUp", "ShardWalk", "Deferred", "SyncNow", "Other" }
__SC_LINE = __SC_LINE or {}
__sc = {}
for _, c in ipairs(__SC_CATS) do __sc[c] = { 0, 0 } end
__sq = { QG = 0, QU = 0, AG = 0, AU = 0 }   -- new S summaries queued, by kind (Q / A) and GUILD / unicast
do
  local Y, W = A.Sync, A.Wire
  local origSend, origEnq = Y.SendSyncSummary, W.Enqueue
  local getinfo = debug and debug.getinfo
  -- Pass every argument through and return every result: Sync.lua calls this with an opts table
  -- (followUp, force, shard walking), and dropping it changes the protocol under test.
  Y.SendSyncSummary = function(...)
    local info = getinfo and getinfo(2, "Sl")
    local cat = info and info.source == "@AzNet/Sync.lua" and __SC_LINE[info.currentline] or "Other"
    local r = table.pack(origSend(...))
    local rec = __sc[cat] or __sc.Other
    rec[1] = rec[1] + 1
    if r[1] then rec[2] = rec[2] + 1 end
    return table.unpack(r, 1, r.n)
  end
  W.Enqueue = function(payload, chatType, ...)
    local r = table.pack(origEnq(payload, chatType, ...))
    if r[1] and r[2] ~= "already queued" and type(payload) == "string" and payload:sub(1, 2) == "S\\t" then
      local k = payload:sub(3, 3) .. (chatType == "GUILD" and "G" or "U")
      if __sq[k] then __sq[k] = __sq[k] + 1 end
    end
    return table.unpack(r, 1, r.n)
  end
end
__ans = { 0, 0, 0 }   -- summaries answered, envelopes offered, certs offered
do
  local S = A.Store
  local function wrapMissing(orig)
    return function(...)
      local r = table.pack(orig(...))
      local out = r[1]
      __ans[1] = __ans[1] + 1
      if type(out) == "table" then
        for i = 1, #out do if out[i].kind == "K" then __ans[3] = __ans[3] + 1 else __ans[2] = __ans[2] + 1 end end
      end
      return table.unpack(r, 1, r.n)
    end
  end
  S.MissingForBloom = wrapMissing(S.MissingForBloom)
  if S.MissingForGcs then S.MissingForGcs = wrapMissing(S.MissingForGcs) end
end
function __stats()
  local w, s = A.Wire.stats, A.Store.stats
  return table.concat({ w.framesSent, w.suppressedEcho, w.throttledOut, w.sendErrors, w.droppedInFlood,
    s.accepted, s.duplicate, s.rejectedSig, s.rejectedQuota, s.rejectedSchema or 0, A.Wire.QueueDepth(),
    __ans[1], __ans[2], __ans[3], __sq.QG, __sq.QU, __sq.AG, __sq.AU }, ",") .. "," .. __scStats()
end
function __scStats()
  local o = {}
  for _, c in ipairs(__SC_CATS) do o[#o + 1] = __sc[c][1]; o[#o + 1] = __sc[c][2] end
  return table.concat(o, ",")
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

// Which trigger each Y.SendSyncSummary call in Sync.lua is (the glue counts attempts per calling line), named like
// the abstract engine's counters: Beacon (unicast beacon mismatch), Slot (slotted election), FollowUp (batch-cap
// pagination), ShardWalk (next shard), Deferred (deferred request), SyncNow, Other.
const SC_CATS = ['Beacon', 'Slot', 'FollowUp', 'ShardWalk', 'Deferred', 'SyncNow', 'Other'];
function summaryCallers(code) {
  const lines = code.split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    const at = lines[i].indexOf('Y.SendSyncSummary(');
    if (at < 0 || /function Y\.SendSyncSummary/.test(lines[i])) continue;
    let call = '', depth = 0;
    for (let j = i; j < lines.length; j++) {
      const l = j === i ? lines[j].slice(at) : lines[j];
      call += l + '\n';
      for (const ch of l) { if (ch === '(') depth++; else if (ch === ')') depth--; }
      if (depth <= 0) break;
    }
    const cat = /sameShard/.test(call) ? 'FollowUp' : /followUp\s*=\s*true/.test(call) ? 'ShardWalk'
      : /slot\.digest/.test(call) ? 'Slot' : /fu\.peerDigest\)/.test(call) ? 'Deferred'
      : /force\s*=\s*true/.test(call) ? 'SyncNow' : /\(sender,\s*digest\)/.test(call) ? 'Beacon' : 'Other';
    out.push(`[${i + 1}] = "${cat}"`);
  }
  return '{ ' + out.join(', ') + ' }';
}

class LuaEngine {
  constructor(world, metrics, sc, opts = {}) {
    this.name = 'lua';
    this.world = world; this.m = metrics; this.sc = sc;
    // opts.runtime is a prepared runtime (wasmoon needs async preparation, see sim.runSimAsync);
    // without one the synchronous fengari runtime is used.
    this.rt = opts.runtime || createFengariRuntime();
    this.prefixB = this.rt.bytes('AzNet1');
    this.evBytes = {
      PLAYER_LOGIN: this.rt.bytes('PLAYER_LOGIN'),
      GROUP_ROSTER_UPDATE: this.rt.bytes('GROUP_ROSTER_UPDATE'),
      FRIENDLIST_UPDATE: this.rt.bytes('FRIENDLIST_UPDATE'),
    };
    this.chanB = new Map(); this.fromB = new Map();
    this.addonDir = opts.addonDir || REPO_ROOT;
    this.sources = ['Base.lua', 'Crypto.lua', 'AzText.lua', 'AzTextModel_o2m.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'].map(f => ({
      file: f, name: '@AzNet/' + f, code: fs.readFileSync(path.join(this.addonDir, f), 'utf8'),
    }));
    this.scLines = '__SC_LINE = ' + summaryCallers(this.sources.find(x => x.file === 'Sync.lua').code);
    this.compiled = null;
    if (this.rt.compile) {
      this.compiled = {
        shim: this.rt.compile(SHIM, '@sim/shim.lua'),
        wireHandlerShim: this.rt.compile(WIRE_HANDLER_SHIM, '@sim/wire-handler-shim.lua'),
        scLines: this.rt.compile(this.scLines, '@sim/sc-lines.lua'),
        glue: this.rt.compile(GLUE, '@sim/glue.lua'),
        sources: this.sources.map(src => this.rt.compile(src.file === 'Crypto.lua' ? FAST_CRYPTO : src.code, src.file === 'Crypto.lua' ? '@sim/FastSimCrypto.lua' : src.name)),
      };
    }
    this.t = 0;
    this.vms = new Array(world.N).fill(null);
    this.pending = [];           // frames sent this step, delivered next step
    this.idToItem = new Map();   // Lua envelope id -> item index
    this.itemId = [];            // item index -> Lua envelope id
    this.fullNames = new Array(world.N);
    this.nameToPlayer = new Map();
    for (let i = 0; i < world.N; i++) {
      this.fullNames[i] = `P${i} Realm${world.realm[i]}`;
      this.nameToPlayer.set('P' + i, i);
    }
    this.lastPublished = -1;
    this.rng = substream(sc.seed, 'lua-engine');
    this.limits = opts.limits;
    this.lineToItem = new Map();   // encoded E line -> item (to recognise item-bearing frames on the wire)
    this.chunkToItem = new Map();  // first 215 bytes of a chunked E line -> item
    this.textRng = substream(sc.seed, 'lua-text');
    this.sizeSamples = { P: [], R: [] };   // [textLen, wireBytes] pairs for calibration
    this.bootMs = 0;
    // opts.owns(player): which adopters this instance runs (one partition of a multi-threaded run,
    // see lib/lua-par.js); by default all of them.
    this.owns = opts.owns || (() => true);
    const t0 = Date.now();
    for (let s = 0; s < world.nAdopters; s++) if (this.owns(world.adPlayer[s])) this._vm(world.adPlayer[s]);
    this.bootMs = Date.now() - t0;
  }

  // Forever names: first name "P12", surname "Realm0" (the simulated realm stands for a ruleset; see rulesetOf).
  fullName(i) { return this.fullNames[i]; }
  // "P12" or "P12 Realm0" -> 12 (-1 if not a simulated player name)
  _playerOf(name) { const m = /^P(\d+)(?: Realm\d+)?$/.exec(name || ''); const f = m ? Number(m[1]) : -1; return f >= 0 && f < this.world.N ? f : -1; }
  // Each simulated realm is its own scope: ruleset N/P/R/Q/H by realm % 5, region 1 + realm / 5.
  static rulesetOf(realm) { return 'NPRQH'[realm % 5]; }
  static regionOf(realm) { return 1 + Math.floor(realm / 5); }

  _bytesOf(map, key) { let b = map.get(key); if (!b) { b = this.rt.bytes(key); map.set(key, b); } return b; }

  _vm(i) {
    if (this.vms[i]) return this.vms[i];
    const w = this.world, self = this;
    const vrng = substream(this.sc.seed, 'vm' + i);
    const fns = {
      ...CRYPTO_HOST_FNS,
      GetTime(p, a) { a.retNum(self.t + 1000); },
      GetServerTime(p, a) { a.retInt(Math.floor(self.t) + 1700000000); },
      __hostRand(p, a) { a.retNum(vrng()); },
      __hostState(p, a) {
        const k = a.int(1);
        let v = false;
        if (k === 1) v = w.guild[i] >= 0;
        else if (k === 2) v = w.groupChan(i) === CH.RAID;
        else if (k === 3) v = w.groupOf[i] >= 0;
        else if (k === 4) v = w.instance[i] === 1;
        else if (k === 5) v = w.combat[i] === 1;
        else if (k === 6) v = self.limits.inEncounter(i);
        a.retBool(v);
      },
      __hostSendAddon(p, a) {
        const tb = a.bytes(2);
        const text = Buffer.from(tb.buffer, tb.byteOffset, tb.byteLength).toString('latin1');
        a.retInt(self._send(i, text, a.str(3), a.isString(4) ? a.str(4) : '', tb));
      },
      __hostSendBNet(p, a) {
        const tb = a.bytes(2);
        const text = Buffer.from(tb.buffer, tb.byteOffset, tb.byteLength).toString('latin1');
        const res = self._sendBNet(i, a.int(1) - 1000, text, tb, a.int(3) === 1);
        if (typeof res === 'number') a.retInt(res);
        else a.retBool(!!res);
      },
      __hostNumBNet(p, a) {
        const b = w.bnetFriends[i];
        let n = 0;
        for (let k = 0; k < b.length; k++) if (w.online[b[k]]) n++;
        a.retInt(n);
      },
      __hostBNetFriend(p, a) {
        const idx = a.int(1) - 1;
        const b = w.bnetFriends[i];
        let f;
        for (let k = 0, seen = 0; k < b.length; k++) {
          if (w.online[b[k]] && seen++ === idx) { f = b[k]; break; }
        }
        if (f === undefined) return a.retNil();
        a.retInt(1000 + f); a.retStr(self.fullNames[f]); a.retStr('');
      },
      __hostBNetById(p, a) {
        const f = a.int(1) - 1000;
        if (!(f >= 0 && f < w.N)) return a.retNil();
        a.retInt(1000 + f); a.retStr(self.fullNames[f]); a.retStr(''); a.retBool(w.online[f] === 1);
      },
      __hostNumFriends(p, a) { a.retInt(w.charFriends[i].length); },
      __hostFriendByIdx(p, a) {
        const f = w.charFriends[i][a.int(1) - 1];
        if (f === undefined) return a.retNil();
        a.retStr(self.fullNames[f]); a.retBool(w.online[f] === 1);
      },
      __hostFriendByName(p, a) {
        const f = self._playerOf(a.str(1));
        if (f < 0 || !w.charFriends[i].includes(f)) return a.retNil();
        a.retStr(self.fullNames[f]); a.retBool(w.online[f] === 1);
      },
      __hostGroupMember(p, a) {
        const f = self._playerOf(a.str(1)), g = w.groupOf[i];
        const inG = f >= 0 && f !== i && g >= 0 && w.groupOf[f] === g;
        a.retBool(inG); a.retBool(inG && w.online[f] === 1);
      },
      __hostNumGuild(p, a) { const gid = w.guild[i]; a.retInt(gid >= 0 ? w.guilds[gid].members.length : 0); },
      __hostGuildByIdx(p, a) {
        const gid = w.guild[i];
        if (gid < 0) return a.retNil();
        const f = w.guilds[gid].members[a.int(1) - 1];
        if (f === undefined) return a.retNil();
        a.retStr(self.fullNames[f]); a.retBool(w.online[f] === 1);
      },
      __hostGot(p, a) { self._got(i, a.str(1), a.str(2)); },
      __hostLose(p, a) { self._lose(i, a.str(1)); },
      __hostRx(p, a) {
        const cls = CLS[a.str(1)], chan = CHAN_BY_NAME[a.str(4)];
        if (cls !== undefined && chan !== undefined) self.m.itemRx(cls, a.int(2), a.int(3), chan);
      },
    };
    const h = this.rt.newVM({ name: 'P' + i, i }, fns);
    const vm = {
      i,
      exec: (code, chunk) => h.exec(code, chunk),
      tick: (dt) => h.tick(dt),
      fire: (ev) => { const b = self.evBytes[ev]; if (b && h.fireEvent) h.fireEvent(b); else h.exec('__fire("' + ev + '")'); },
      notFound: (name) => h.notFound ? h.notFound(name) : h.exec('__notFound(' + JSON.stringify(name) + ')'),
      digest: () => h.digest ? h.digest() : h.exec('return __digest()'),
      statsStr: () => h.statsStr ? h.statsStr() : h.exec('return __stats()'),
      addon: (tb, cb, fb) => h.fireAddon(self.prefixB, tb, cb, fb),
      bnet: (tb, gid) => h.fireBNet(self.prefixB, tb, gid),
    };
    this.vms[i] = vm;

    const coh = w.versionCohort ? w.versionCohort[w.slot[i]] : null;
    const cohVars = coh ? `; __COHORT_STRICT = ${coh.strict !== undefined ? !!coh.strict : 'nil'}; __COHORT_EXT_BEACON = ${!!coh.extBeacon}; __COHORT_V1_ONLY = ${!!coh.v1Only}` : '';
    vm.exec(`__NAME = ${JSON.stringify('P' + i)}; __SURNAME = ${JSON.stringify('Realm' + w.realm[i])}; __RULESET = "${LuaEngine.rulesetOf(w.realm[i])}"; __REGION = ${LuaEngine.regionOf(w.realm[i])}${cohVars}`);
    if (this.compiled && h.execBytecode) {
      h.execBytecode(this.compiled.shim, '@sim/shim.lua');
      for (let k = 0; k < this.sources.length; k++) {
        const src = this.sources[k];
        h.execBytecode(this.compiled.sources[k], src.file === 'Crypto.lua' ? '@sim/FastSimCrypto.lua' : src.name);
        if (coh && src.file === 'Wire.lua') h.execBytecode(this.compiled.wireHandlerShim, '@sim/wire-handler-shim.lua');
      }
      h.execBytecode(this.compiled.scLines, '@sim/sc-lines.lua');
      h.execBytecode(this.compiled.glue, '@sim/glue.lua');
    } else {
      vm.exec(SHIM, '@sim/shim.lua');
      for (const src of this.sources) {
        if (src.file === 'Crypto.lua') vm.exec(FAST_CRYPTO, '@sim/FastSimCrypto.lua');
        else vm.exec(src.code, src.name);
        if (coh && src.file === 'Wire.lua') vm.exec(WIRE_HANDLER_SHIM, '@sim/wire-handler-shim.lua');
      }
      vm.exec(this.scLines, '@sim/sc-lines.lua');
      vm.exec(GLUE, '@sim/glue.lua');
    }
    const P = this.sc.protocol || {};
    const set = [];
    if (P.beaconGuildSec != null) set.push(`Y.BEACON_GUILD_SEC = ${P.beaconGuildSec}`);
    if (P.beaconYellSec != null) set.push(`if Y.BEACON_YELL_SEC then Y.BEACON_YELL_SEC = ${P.beaconYellSec} end`);
    if (P.beaconFriendsSec != null) set.push(`Y.BEACON_FRIENDS_SEC = ${P.beaconFriendsSec}`);
    if (P.syncPeerCooldown != null) set.push(`Y.SYNC_PEER_COOLDOWN = ${P.syncPeerCooldown}`);
    if (P.rateBytesPerSec != null) set.push(`W.RATE_BYTES_PER_SEC = ${P.rateBytesPerSec}`);
    if (P.burstBytes != null) set.push(`W.BURST_BYTES = ${P.burstBytes}`);
    if (P.maxEnvs != null) set.push(`AzNet.Store.MAX_ENVS = ${P.maxEnvs}`);
    if (P.ttlSeconds != null) set.push(`AzNet.Store.TTL_SECONDS = ${P.ttlSeconds}`);
    if (P.azText != null) set.push(`AzNet.SetAzTextEnabled(${!!P.azText})`);
    if (P.allowGuildV2Upgrade != null) set.push(`Y.ALLOW_GUILD_V2_UPGRADE = ${!!P.allowGuildV2Upgrade}`);
    if (w.installedApps && w.installedApps[w.slot[i]]) {
      for (const appId of w.installedApps[w.slot[i]]) {
        set.push(`AzNet.OnReady(function() AzNet.RegisterApp({ id = ${JSON.stringify(appId)} }) end)`);
      }
    }
    if (set.length) vm.exec(`local Y, W = AzNet.Sync, AzNet.Wire\n${set.join('\n')}`);
    return vm;
  }

  _lose(i, id) {
    const item = this.idToItem.get(id);
    if (item !== undefined) this.m.lose(i, item);
  }

  _got(i, kind, id) {
    if (kind === 'K') {
      const author = this.nameToPlayer.get(id.replace(/ .*$/, ''));
      if (author !== undefined) this.m.gainCert(i, author, this.t);
      return;
    }
    let item = this.idToItem.get(id);
    if (item === undefined) {
      // First time anyone stores this id: node i is the author, mid-publish.
      item = this.m.newItem(kind, i, this.seeding ? -1 : this.t, {
        app: this.currentPublishApp || 'scrolls',
        scope: this.currentPublishScope || 'realm',
      });
      this.idToItem.set(id, item);
      this.itemId[item] = id;
      this.lastPublished = item;
    }
    this.m.gain(i, item, this.t);
  }

  // Dissect a Wire-v2 masked frame into logical entries { tag, cls, legacy } without Lua FFI.
  static dissectV2(text) {
    if (!text || text.length < 2) return null;
    const b0 = text.charCodeAt(0) & 0xff;
    let mask = 0, off = 0;
    if (b0 >= 128) { mask = b0; off = 1; }
    else if (b0 === 2) { if (text.length < 3) return null; mask = text.charCodeAt(1) & 0xff; off = 2; }
    else return null;
    const lim = text.length - off;
    const raw = new Uint8Array(lim);
    for (let j = 0; j < lim; j++) raw[j] = (text.charCodeAt(off + j) & 0xff) ^ mask;
    let pos = 0, bit = 0;
    const get = (nb) => {
      let val = 0;
      while (nb > 0) {
        if (pos >= lim) return -1;
        const avail = 8 - bit, take = avail > nb ? nb : avail;
        const x = (raw[pos] >>> (avail - take)) & ((1 << take) - 1);
        val = val * (1 << take) + x;
        bit += take; nb -= take;
        if (bit === 8) { bit = 0; pos++; }
      }
      return val;
    };
    const align = () => { if (bit > 0) { bit = 0; pos++; } };
    const varint = () => {
      align();
      let val = 0, mul = 1;
      for (let q = 0; q < 3; q++) {
        if (pos >= lim) return -1;
        const b = raw[pos++];
        if (b < 128) return val + b * mul;
        val += (b - 128) * mul; mul *= 128;
      }
      return -1;
    };
    const skipBytes = (cnt) => { align(); if (cnt < 0 || pos + cnt > lim) return false; pos += cnt; return true; };
    const skipName = () => {
      for (let q = 0; q < 97; q++) {
        const s = get(5);
        if (s < 0) return false;
        if (s === 0) return true;
        if (s === 29) { if (get(4) < 0) return false; }
        else if (s === 30) { if (get(6) < 0) return false; }
        else if (s === 31) { if (get(8) < 0) return false; }
      }
      return false;
    };
    const chunkClsOf = (sStart, sLen) => {
      if (sLen < 1) return -1;
      const s0 = raw[sStart], sk = s0 >>> 5;
      if (sk <= 2) return sk;
      if (s0 === ((7 << 5) | 2) && sLen >= 4) { // X_LEGACY inside chunk
        let p = sStart + 1;
        for (let q = 0; q < 3 && p < sStart + sLen; q++) { if (raw[p++] < 128) break; }
        if (p + 2 < sStart + sLen && raw[p] === 69 && raw[p + 1] === 9) {
          const kc = String.fromCharCode(raw[p + 2]);
          return CLS[kc] !== undefined ? CLS[kc] : -1;
        }
      }
      return -1;
    };
    const out = [];
    while (pos < lim && out.length < 128) {
      const k = get(3);
      if (k < 0) break;
      if (k <= 3) {
        const I = get(2), v3 = get(1), T = get(2);
        if (T < 0 || v3 === 1) break;
        if (I === 3 && get(4) < 0) break;
        if (T === 0) { if (get(21) < 0) break; }
        else if (T === 2) { if (get(8) < 0) break; }
        else if (T === 3) { if (get(10) < 0) break; }
        if (get(2) < 0) break;
        const acode = get(3);
        if (acode < 0) break;
        if (acode !== 6 && k >= 2 && get(1) < 0) break;
        let bd = 0, tagsOn = 0, powEsc = 0, prOn = 1, tx = 0;
        if (k === 0) { bd = get(2); tagsOn = get(1); if (tagsOn < 0) break; }
        else if (k === 1) { prOn = get(1); if (prOn < 0) break; }
        else if (k === 2 && get(2) < 0) break;
        if (k <= 1) { powEsc = get(1); tx = get(1); if (tx < 0 || (tx === 1 && get(4) < 0)) break; }
        if (acode === 7) {
          const n = get(8); if (n <= 0) break;
          let ok = true; for (let q = 0; q < n; q++) if (get(8) < 0) { ok = false; break; }
          if (!ok) break;
        }
        if (k === 0) {
          if (bd === 1) { if (get(8) < 0) break; }
          else if (bd === 2) {
            const n = get(8); if (n <= 0) break;
            let ok = true; for (let q = 0; q < n; q++) if (get(8) < 0) { ok = false; break; }
            if (!ok) break;
          }
        }
        if (I === 0 && !skipName()) break;
        if (!skipBytes((I <= 1 ? 24 : 0) + 32)) break;
        if (k <= 1) { const pv = varint(); if (pv < 0 || (powEsc === 1 && !skipBytes(pv))) break; }
        if (k === 0) {
          if (tx === 1) { const cl = varint(); if (cl < 0 || !skipBytes(cl)) break; }
          else { const tl = varint(); if (tl < 0 || !skipBytes(tl)) break; const bl = varint(); if (bl < 0 || !skipBytes(bl)) break; }
          if (tagsOn === 1) { const gl = varint(); if (gl < 0 || !skipBytes(gl)) break; }
        } else if (k === 1) {
          if (!skipBytes(prOn === 1 ? 9 : 18)) break;
          const bl = varint(); if (bl < 0 || !skipBytes(bl)) break;
        } else if (!skipBytes(9)) break;
        out.push({ tag: k === 0 ? TAG.P : k === 1 ? TAG.R : k === 2 ? TAG.V : TAG.D, cls: k <= 2 ? k : -1 });
      } else if (k === 7) {
        const subt = get(5);
        if (subt < 0) break;
        if (subt === 1) { // X_CHUNK_END
          align();
          if (pos + 3 > lim) break;
          const h = (raw[pos] << 8) | raw[pos + 1], idx = ((h >>> 3) & 7) + 1;
          const cls = idx === 1 ? chunkClsOf(pos + 2, lim - (pos + 2)) : -1;
          pos = lim;
          out.push({ tag: TAG.C, cls });
        } else {
          const bodyLen = varint();
          if (bodyLen < 0 || pos + bodyLen > lim) break;
          const bStart = pos; pos += bodyLen;
          if (subt === 0) continue; // X_EXT modifier prefix
          if (subt === 5) out.push({ tag: TAG.B, cls: -1 });
          else if (subt === 6) out.push({ tag: TAG.S, cls: -1 });
          else if (subt === 7) out.push({ tag: TAG.W, cls: -1 });
          else if (subt === 4) { // X_CHUNK_LEN (CHUNKP)
            if (bodyLen < 3) break;
            const h = (raw[bStart] << 8) | raw[bStart + 1], idx = ((h >>> 3) & 7) + 1;
            const cls = idx === 1 ? chunkClsOf(bStart + 2, bodyLen - 2) : -1;
            out.push({ tag: TAG.C, cls });
          } else if (subt === 2) { // X_LEGACY
            let leg = '';
            for (let q = bStart; q < bStart + bodyLen; q++) leg += String.fromCharCode(raw[q]);
            out.push({ tag: LuaEngine.tagOf(leg), cls: -1, legacy: leg });
          } else out.push({ tag: TAG.C, cls: -1 });
        }
      } else {
        if (get(5) < 0) break;
        const bodyLen = varint();
        if (bodyLen < 0 || !skipBytes(bodyLen)) break;
        out.push({ tag: TAG.C, cls: -1 });
      }
    }
    return out;
  }

  static tagOf(text) {
    const c = text.charCodeAt(0);
    if (c >= 128 || c === 2) {
      const ents = LuaEngine.dissectV2(text);
      if (!ents || ents.length !== 1) return TAG.C;
      return ents[0].tag;
    }
    if (c === 69) { const k = text[2]; return TAG[k] !== undefined ? TAG[k] : TAG.P; }   // E
    return TAG[text[0]] !== undefined ? TAG[text[0]] : TAG.C;
  }

  // Recognise frames that carry an envelope or a cert, for transmissions-per-item accounting.
  _noteTx(text, copies) {
    const c0 = text.charCodeAt(0), m = this.m;
    if (c0 >= 128 || c0 === 2) {
      const ents = LuaEngine.dissectV2(text);
      if (!ents) return;
      for (let k = 0; k < ents.length; k++) {
        const e = ents[k];
        if (e.legacy !== undefined) this._noteTx(e.legacy, copies);
        else if (e.cls >= 0) m.itemTx(e.cls, copies);
      }
      return;
    }
    if (c0 === 77 && text[1] === '\t') {            // M: packed <len>:<payload> parts (Wire.PACK)
      let pos = 1;
      while (pos < text.length && text[pos] === '\t') {
        const colon = text.indexOf(':', pos + 1), len = Number(text.slice(pos + 1, colon));
        if (colon < 0 || !(len > 0)) break;
        this._noteTx(text.slice(colon + 1, colon + 1 + len), copies);
        pos = colon + 1 + len;
      }
      return;
    }
    if (c0 === 69) {
      const it = this.lineToItem.get(text);
      if (it !== undefined) m.itemTx(m.itemCls[it], copies);
      else { const kc = CLS[text[2]]; if (kc !== undefined) m.itemTx(kc, copies); }
    }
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
  _send(i, text, chatType, target, tb) {
    const w = this.world, m = this.m;
    if (!w.online[i]) return 9;
    const bytes = tb.length;
    const tag = LuaEngine.tagOf(text);
    if (chatType === 'WHISPER') {
      const dest = this.nameToPlayer.get(target.replace(/ .*$/, ''));
      if (dest === undefined) return 9;
      const code = this.limits.check(i, CH.WHISPER, this.t);
      if (code) return code;
      let status = 0;
      if (!w.online[dest]) status = 1;
      else if (w.faction[dest] !== w.faction[i]) status = 3;
      else if (!w.adopter[dest]) status = 2;
      m.unicast(this.t, i, CH.WHISPER, tag, bytes, dest, status);
      if (status === 0) { this._pushAddon(dest, tb, 'WHISPER', i); this._noteTx(text, 1); return 0; }
      if (status === 2) { this._noteTx(text, 0); return 0; }
      this._pushNotFound(i, target);
      return this.limits.p.offlineWhisperFails ? this.limits.p.offlineWhisperResult : 0;
    }
    const chan = CHAN_BY_NAME[chatType];
    if (chan === undefined || chan === CH.BNET) return 9;
    const aud = w.audience(i, chan);
    if (!aud) return 9;
    const code = this.limits.check(i, chan, this.t);
    if (code) return code;
    m.broadcast(this.t, i, chan, tag, bytes, aud);
    this._noteTx(text, aud.length - 1);
    this._pushBroadcast(aud, i, tb, chatType);
    return 0;
  }

  // Frame queueing: everything sent in a step is delivered next step, in send order. lib/lua-par.js
  // overrides these four to route frames to the partition that owns the recipient.
  _pushAddon(dest, tb, chatType, from) {
    this.pending.push({ dest, bnet: false, tb, cb: this._bytesOf(this.chanB, chatType), fb: this._bytesOf(this.fromB, this.fullName(from)) });
  }
  _pushBroadcast(aud, i, tb, chatType) {
    const cb = this._bytesOf(this.chanB, chatType), fb = this._bytesOf(this.fromB, this.fullName(i));
    for (let k = 0; k < aud.length; k++) {
      if (aud[k] !== i) this.pending.push({ dest: aud[k], bnet: false, tb, cb, fb });
    }
  }
  _pushNotFound(i, target) { this.pending.push({ dest: i, notFound: target }); }
  _pushBNet(dest, tb, from) { this.pending.push({ dest, bnet: true, tb, gid: 1000 + from }); }

  _sendBNet(i, dest, text, tb, isCBNet = false) {
    const w = this.world;
    if (!w.online[i] || !(dest >= 0 && dest < w.N) || !w.bnetFriends[i].includes(dest)) return false;
    const bytes = tb.length;
    const tag = LuaEngine.tagOf(text);
    if (!w.online[dest]) { this.m.bnetRefused(); return false; }
    const code = this.limits.check(i, CH.BNET, this.t);
    const wantNum = isCBNet && (this.limits.p.bnetNumericResult || this.limits.p.bnetBucket != null);
    if (code) return wantNum ? code : false;
    const status = w.adopter[dest] ? 0 : 2;
    this.m.unicast(this.t, i, CH.BNET, tag, bytes, dest, status);
    this._noteTx(text, status === 0 ? 1 : 0);
    if (status === 0) this._pushBNet(dest, tb, i);
    return wantNum ? 0 : true;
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
      const publishes = it.kind === 'P' || it.seedPost.item >= 0;
      this.currentPublishApp = it.app || 'scrolls';
      this.currentPublishScope = it.scope || 'realm';
      if (publishes) this._luaPublish(vm, it, it.kind === 'P' ? -1 : it.seedPost.item);
      this.currentPublishApp = null;
      this.currentPublishScope = null;
      const item = this.lastPublished;
      vm.exec('__net(true)');
      if (publishes && item < 0) throw new Error(`preseed failed for ${it.kind} by P${author}`);
      if (item < 0) continue;
      it.item = item;
      const lines = vm.exec(`return __lines(${JSON.stringify(this.itemId[item])})`).split('\0');
      this._rememberLine(item, lines[1]);
      const k = luaLit(lines[0]), e = luaLit(lines[1]);
      const sc = it.scope || 'realm';
      for (const p of targets) {
        if (p === author) continue;
        if (sc === 'guild' && (w.guild[p] < 0 || w.guild[p] !== w.guild[author])) continue;
        this._vm(p).exec(`__seed(${k}, ${e})`);
      }
    }
    this.seeding = false;
  }

  _luaPublish(vm, a, targetItem) { vm.exec(this._publishCode(a, targetItem)); }

  // The Lua call that publishes action `a`. Draws the filler text from textRng, so every partition
  // of a multi-threaded run calls it for every publish to keep the stream in step.
  _publishCode(a, targetItem) {
    const app = JSON.stringify(a.app || 'scrolls');
    const scOpt = a.scope && a.scope !== 'realm' ? `, scope = ${JSON.stringify(a.scope)}` : '';
    if (this.seeding) {
      if (a.kind === 'P') {
        const title = filler(this.textRng, a.titleLen), body = filler(this.textRng, a.bodyLen);
        return `assert(AzNet.Store.CreateSigned("P", { app = ${app}, board = "tavern", title = ${JSON.stringify(title)}, body = ${JSON.stringify(body)}${scOpt} }))`;
      }
      if (a.kind === 'R') {
        const root = JSON.stringify(this.itemId[targetItem]);
        return `assert(AzNet.Store.CreateSigned("R", { app = ${app}, root = ${root}, parent = ${root}, body = ${JSON.stringify(filler(this.textRng, a.bodyLen))}${scOpt} }))`;
      }
      const vSc = a.scope && a.scope !== 'realm' ? `, scope = ${JSON.stringify(a.scope)}, app = ${app}` : '';
      return `assert(AzNet.Store.CreateSigned("V", { target = ${JSON.stringify(this.itemId[targetItem])}, val = ${a.val}${vSc} }))`;
    }
    if (a.kind === 'P') {
      const title = filler(this.textRng, a.titleLen), body = filler(this.textRng, a.bodyLen);
      const call = `AzNet.PublishPost({ app = ${app}, board = "tavern", title = ${JSON.stringify(title)}, body = ${JSON.stringify(body)}${scOpt} })`;
      if (a.ext) {
        return `do local S = AzNet.Store; local ob = S.BuildBodyWire; S.BuildBodyWire = function(k, d) local w, err = ob(k, d); if w then return w .. "\\text1" end return w, err end; local ok, r1, r2 = pcall(function() return ${call} end); S.BuildBodyWire = ob; if not ok then error(r1) end end`;
      }
      return call;
    }
    if (a.kind === 'R') {
      const root = JSON.stringify(this.itemId[targetItem]);
      return `AzNet.PublishReply({ app = ${app}, root = ${root}, parent = ${root}, body = ${JSON.stringify(filler(this.textRng, a.bodyLen))}${scOpt} })`;
    }
    if (a.scope && a.scope !== 'realm') {
      return `AzNet.Vote(${JSON.stringify(this.itemId[targetItem])}, ${a.val}, { scope = ${JSON.stringify(a.scope)}, app = ${app} })`;
    }
    return `AzNet.Vote(${JSON.stringify(this.itemId[targetItem])}, ${a.val})`;
  }

  publish(a, actor, targetItem, t) {
    this.t = t;
    this.lastPublished = -1;
    this.currentPublishApp = a.app || 'scrolls';
    this.currentPublishScope = a.scope || 'realm';
    this._luaPublish(this.vms[actor], a, targetItem);
    this.currentPublishApp = null;
    this.currentPublishScope = null;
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

  sendEphemeral(actor, app, scope, payload, opts, t) {
    if (t !== undefined) this.t = t;
    const vm = this.vms[actor];
    if (!vm || !this.world.online[actor]) return false;
    const keyPart = opts && opts.key ? `, { key = ${JSON.stringify(opts.key)} }` : '';
    return !!vm.exec(`return (AzNet.SendEphemeral(${JSON.stringify(app || 'scrolls')}, ${JSON.stringify(scope || 'realm')}, ${JSON.stringify(payload || 'ping')}${keyPart}))`);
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
      else if (f.bnet) vm.bnet(f.tb, f.gid);
      else vm.addon(f.tb, f.cb, f.fb);
    }
    const on = w.onlineAd;
    for (let k = 0; k < on.length; k++) this.vms[on[k]].tick(dt);
  }

  digestStats() {
    const on = this.world.onlineAd, counts = new Map();
    let best = 0;
    for (let k = 0; k < on.length; k++) {
      const d = this.vms[on[k]].digest();
      const c = (counts.get(d) || 0) + 1;
      counts.set(d, c);
      if (c > best) best = c;
    }
    return { modalShare: on.length ? best / on.length : 1, distinct: counts.size };
  }

  stats() {
    const keys = ['framesSent', 'suppressedEcho', 'throttledOut', 'sendErrors', 'droppedInFlood', 'accepted', 'duplicate', 'rejectedSig', 'rejectedQuota', 'rejectedSchema', 'queueDepthAtEnd',
      'sAnswered', 'sAnswerEnvs', 'sAnswerCerts', 'sQueuedQG', 'sQueuedQU', 'sQueuedAG', 'sQueuedAU',
      ...SC_CATS.flatMap(c => ['s' + c + 'Tried', 's' + c + 'Sent'])];
    const out = Object.fromEntries(keys.map(k => [k, 0]));
    for (const vm of this.vms) {
      if (!vm) continue;
      vm.statsStr().split(',').forEach((v, k) => { out[keys[k]] += Number(v); });
    }
    out.bootMs = this.bootMs;
    out.luaRuntime = this.rt.luaVersion || this.rt.name;
    return out;
  }
}

module.exports = { LuaEngine, REPO_ROOT, CHAN_BY_NAME, luaLit };
