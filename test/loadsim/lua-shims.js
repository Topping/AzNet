'use strict';
// Lua source the harness injects into every simulated client VM (kept free of backslash escapes on purpose).

// Minimal WoW frame/event runtime + API shims for one player. Runs before the addon files are loaded.
function preamble(p, rngMode, legacyGroupRouting, api = {}) {
  const rngSetup = rngMode === 'shared'
    // Legacy: the runtime's own math.random. In fengari its state is module-global, i.e. ONE stream shared
    // by every VM of the process (re-seeded by each VM's creation; the last player's seed wins).
    ? `math.randomseed(${10000 + p.idx * 7919})`
    // Default: an independent host RNG stream per client, seeded from (--seed, player index). Identical in
    // every Lua runtime and independent of how players are partitioned across worker threads.
    : `do
        local hostRand, floor = __hostRand, math.floor
        math.random = function(m, n)
          local r = hostRand()
          if m == nil then return r end
          if n == nil then m, n = 1, m end
          return floor(r * (n - m + 1)) + m
        end
        math.randomseed = function() end
      end`;
  return `
      ${rngSetup}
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
      function UnitName(u) if u == "player" or u == nil then return ${JSON.stringify(p.name)}, "Forever" end return nil end
      function UnitFullName(u) if u == "player" or u == nil then return ${JSON.stringify(p.name)}, "Forever" end return nil end
      function GetRealmName() return "" end
      Enum = Enum or {}
      Enum.GameRule = Enum.GameRule or { PvPRuleset = 213, RPRuleset = 214, HardcoreRuleset = 10 }
      C_GameRules = { IsGameRuleActive = function(rule) return false end }
      function GetCurrentRegion() return 1 end
      function IsInGuild() return ${p.guild ? 'true' : 'false'} end
      function IsInRaid() return false end
      -- IsInGroup(LE_PARTY_CATEGORY_INSTANCE = 2) asks "in an instance (LFG/BG) group?": simulated parties are
      -- ordinary home parties, so the addon must pick PARTY, not INSTANCE_CHAT.
      function IsInGroup(category)
        ${legacyGroupRouting ? '' : 'if category == 2 then return false end'}
        return ${p.party ? 'true' : 'false'}
      end
      function IsInInstance() return false end
      function InCombatLockdown() return false end
      function issecretvalue() return false end
      function debugprofilestop() return 0 end
      C_ChatInfo = {
        RegisterAddonMessagePrefix = function() return true end,
        SendAddonMessage = function(pr, tx, ch, tg) return __hostSendAddon(pr, tx, ch or "GUILD", tg or "") end,
      }
      C_BattleNet = {
        GetFriendAccountInfo = function(i)
          local gid, name, realm = __hostBNetFriend(i)
          if not gid then return nil end
          return { gameAccountInfo = { gameAccountID = gid, characterName = name, realmName = realm, clientProgram = "WoW", isOnline = true } }
        end,
        GetFriendNumGameAccounts = function() return 0 end,
        GetGameAccountInfoByID = function(id)
          local gid, name, realm = __hostBNetById(id)
          if not gid then return nil end
          return { gameAccountID = gid, characterName = name, realmName = realm, clientProgram = "WoW", isOnline = true }
        end,
        SendGameData = BNSendGameData,
      }
      C_FriendList = {
        ShowFriends = function() end,
        GetNumFriends = __hostNumFriends,
        GetFriendInfoByIndex = function(i)
          local full, connected = __hostFriendByIdx(i)
          if not full then return nil end
          return { name = full, connected = connected, mobile = false }
        end,
      }
      ${api.systemMessages ? `
      -- CHAT_MSG_SYSTEM filters (the addon uses one to swallow "No player named ..." after its own whispers)
      __sysFilters = {}
      function ChatFrame_AddMessageEventFilter(ev, fn)
        if ev == "CHAT_MSG_SYSTEM" then __sysFilters[#__sysFilters + 1] = fn end
      end
      function __sysmsg(msg)
        local hidden = false
        for i = 1, #__sysFilters do
          if __sysFilters[i](nil, "CHAT_MSG_SYSTEM", msg) then hidden = true end
        end
        return hidden and "1" or "0"
      end
      ` : ''}
      ${api.messagingLockdownApi ? 'C_ChatInfo.InChatMessagingLockdown = __hostLockdown' : ''}
      ${api.encounters ? 'IsEncounterInProgress = __hostLockdown -- the --lockdown scenario is an encounter' : ''}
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
}

// Replacement for Crypto.lua in fast mode (default). The real file's 480-entry pure-Lua precompute and
// Schnorr math are skipped; hashes, "signatures" (keyed hashes), PoW and Bloom filters run natively in the
// host with IDENTICAL wire sizes: 32-char pubkey, 43-char sig, 8-char kid, real 6-bit PoW, 1024-bit Bloom.
const FAST_CRYPTO = `
          local A = AzNet
          local C = {}
          A.Crypto = C
          local sha, hashB64 = __hostSHA256, __hostHashB64
          C.SHA256Raw = sha
          function C.SHA256Hex(m) return __hostSHA256Hex(tostring(m or "")) end
          function C.HashId(m, n) return hashB64(tostring(m or ""), 32, n or 12) end
          function C.KeyId(pub) return hashB64("AzNet-KID-v1:" .. pub, 32, 8) end
          function C.PubFromPriv(priv)
            local pub = hashB64("SimPub:" .. priv, 24, 32)
            return pub, C.KeyId(pub)
          end
          function C.GenerateKeyPair(extra)
            local priv = hashB64("SimPriv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 16, 22)
            local pub, kid = C.PubFromPriv(priv)
            return priv, pub, kid
          end
          function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
          function C.Sign(priv, pub, msg)
            local expectedPub = C.PubFromPriv(priv)
            if expectedPub ~= pub then return nil end
            return hashB64("SimSig:" .. pub .. ":" .. tostring(msg), 32, 43)
          end
          function C.Verify(pub, msg, sig)
            if not C.ValidatePubKey(pub) or type(sig) ~= "string" or #sig ~= 43 then return false end
            return sig == hashB64("SimSig:" .. pub .. ":" .. tostring(msg), 32, 43)
          end
          function C.MintPoW(stem, bits) return __hostPowMint(stem, bits or 6) end
          function C.VerifyPoW(stem, tok, bits) return __hostPowCheck(stem, tostring(tok), bits or 6) end
          local EMPTY = string.rep(string.char(0), 128)
          function C.BloomNew(salt) return { salt = tostring(salt or "0"), raw = EMPTY } end
          function C.BloomAdd(bf, id) bf.raw = __hostBloomAdd(bf.raw, bf.salt, tostring(id)) end
          function C.BloomHas(bf, id) return __hostBloomHas(bf.raw, bf.salt, tostring(id)) end
          function C.BloomEncode(bf) return bf.salt .. ":" .. __hostB64(bf.raw) end
          function C.BloomDecode(str)
            local salt, b64 = tostring(str or ""):match("^([%w_%-]+):([%w_%-]+)$")
            -- 128 raw bytes <=> exactly 171 base64 chars (same accept/reject set as B64Decode + length check)
            if not b64 or #b64 ~= 171 then return nil end
            return { salt = salt, raw = __hostB64Dec(b64) }
          end
        `;

// Sampling profiler for the addon's own Lua: a count hook every N VM instructions records the running
// function (self) and every distinct function on the stack (inclusive). Observes only - no RNG, no state.
function luaProfiler(everyInstructions) {
  return `
        local self, incl, names = {}, {}, {}
        __luaprof = { self = self, incl = incl, names = names, n = 0 }
        local getinfo = debug.getinfo
        debug.sethook(function()
          local P = __luaprof
          P.n = P.n + 1
          local seen = {}
          for lvl = 2, 16 do
            local i = getinfo(lvl, "Sn")
            if not i then break end
            local k = i.short_src .. ":" .. i.linedefined
            if not names[k] and i.name then names[k] = i.name end
            if lvl == 2 then self[k] = (self[k] or 0) + 1 end
            if not seen[k] then seen[k] = true; incl[k] = (incl[k] or 0) + 1 end
          end
        end, "", ${Number(everyInstructions) || 1000})
        function __luaprofDump()
          local out = { tostring(__luaprof.n) }
          local TAB, NL = string.char(9), string.char(10)
          for k, v in pairs(incl) do out[#out + 1] = k .. TAB .. (names[k] or "?") .. TAB .. (self[k] or 0) .. TAB .. v end
          return table.concat(out, NL)
        end
      `;
}

// Observation hooks on the addon's public event bus (A.On): report every envelope a client accepts.
// Listeners run after the store was updated; they read fields only.
const ARRIVE_HOOKS = `
      local arrive = __hostArrive
      AzNet.On("post", function(e) arrive("P", e.id, e.ts) end)
      AzNet.On("reply", function(e) arrive("R", e.id, e.ts) end)
      AzNet.On("vote", function(e) arrive("V", e.id, e.ts) end)
      AzNet.On("delete", function(e) arrive("D", e.id, e.ts) end)
      -- Causal attribution: tell the host what was being handled whenever a payload is really queued.
      -- Same arguments in, same results out; "already queued" (deduplicated) calls are not reported.
      local W = AzNet.Wire
      local origEnqueue, hostEnq = W.Enqueue, __hostEnq
      W.Enqueue = function(payload, chatType, target, priority, dedupKey)
        local ok, why = origEnqueue(payload, chatType, target, priority, dedupKey)
        if ok and why == nil then hostEnq(chatType, tostring(target or ""), payload) end
        return ok, why
      end
    `;

// End-of-run dump of a client's store: line 1 = digest, then "kind TAB id TAB ts TAB author:kid" per envelope
// and "K TAB author:kid" per cert.
const FINAL_STATE = `
      local rdb = AzNet.RealmDB()
      local TAB, NL = string.char(9), string.char(10)
      local out = { (AzNet.Store.Digest()) }
      for id, e in pairs(rdb.envs) do
        out[#out + 1] = e.kind .. TAB .. id .. TAB .. string.format("%d", e.ts) .. TAB .. e.author .. ":" .. e.kid
      end
      for ck in pairs(rdb.certs) do out[#out + 1] = "K" .. TAB .. ck end
      return table.concat(out, NL)
    `;

// The addon's own counters (Wire.stats, Store.stats) as "name=value,..." for summing across clients.
const ADDON_STATS = `
      local out = {}
      for k, v in pairs(AzNet.Wire.stats) do if type(v) == "number" then out[#out + 1] = k .. "=" .. string.format("%d", v) end end
      for k, v in pairs(AzNet.Store.stats) do if type(v) == "number" then out[#out + 1] = "store_" .. k .. "=" .. string.format("%d", v) end end
      return table.concat(out, ",")
    `;

module.exports = { preamble, FAST_CRYPTO, luaProfiler, ARRIVE_HOOKS, FINAL_STATE, ADDON_STATS };
