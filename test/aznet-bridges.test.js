'use strict';
// Verifies Cross-Faction Battle.net Bridging (Alliance <-> Horde via BNSendGameData / BN_CHAT_MSG_ADDON)
// and Cross-Guild Character Friend Bridging (C_FriendList -> WHISPER across distant zones).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const harness = require('./harness-env');
const { lua, lauxlib, lualib, to_luastring } = harness.fengari;
const AZNET_FILES = ['Base.lua', 'Crypto.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'];

function createWorld() {
  const nodes = new Map();
  const byBnetId = new Map();
  const bnetLinks = new Map();  // name -> Set<otherName>
  const charFriends = new Map();// name -> Set<otherName>
  let nextGameAccountId = 100;

  return {
    addPlayer(name, { faction, guild, zone, realm = 'Forever', ruleset = 'N' }) {
      const L = lauxlib.luaL_newstate();
      lualib.luaL_openlibs(L);
      const gameAccountID = ++nextGameAccountId;
      const node = { name, realm, faction, guild, zone, gameAccountID, online: true, L };
      bnetLinks.set(name, new Set());
      charFriends.set(name, new Set());

      const exec = (code, chunk = '=exec') => {
        const st = lauxlib.luaL_loadbuffer(L, to_luastring(code), null, to_luastring(chunk));
        if (st !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error(m); }
        const r = lua.lua_pcall(L, 0, 1, 0);
        if (r !== lua.LUA_OK) { const m = lua.lua_tojsstring(L, -1); lua.lua_pop(L, 1); throw new Error(`[${name}] ${m}`); }
        const out = lua.lua_type(L, -1) === lua.LUA_TSTRING ? lua.lua_tojsstring(L, -1) : undefined;
        lua.lua_pop(L, 1);
        return out;
      };
      node.exec = exec;
      node.json = (expr) => JSON.parse(exec(`return __json(${expr})`));

      // Standard SendAddonMessage: strictly enforces SAME-FACTION barrier on WHISPER (YELL/SAY are refused)!
      lua.lua_pushcfunction(L, (Ls) => {
        const prefix = lua.lua_tojsstring(Ls, 1);
        const text = lua.lua_tojsstring(Ls, 2);
        const chatType = lua.lua_tojsstring(Ls, 3);
        const target = lua.lua_isstring(Ls, 4) ? lua.lua_tojsstring(Ls, 4) : '';
        const sender = `${name} ${realm}`;

        if (chatType === 'GUILD') {
          if (!node.guild) { lua.lua_pushinteger(Ls, 9); return 1; }
          for (const p of nodes.values()) {
            if (p.online && p.faction === node.faction && p.guild === node.guild) {
              p.exec(`__fire("CHAT_MSG_ADDON", ${JSON.stringify(prefix)}, ${JSON.stringify(text)}, "GUILD", ${JSON.stringify(sender)})`);
            }
          }
        } else if (chatType === 'YELL' || chatType === 'SAY') {
          // Target client: SAY/YELL addon messages are InvalidChatType (4) and reach nobody.
          lua.lua_pushinteger(Ls, 4);
          return 1;
        } else if (chatType === 'WHISPER') {
          const dest = nodes.get(target.replace(/ .*$/, ''));
          if (!dest || !dest.online || dest.faction !== node.faction) {
            // Cross-faction whisper is rejected by WoW server!
            lua.lua_pushinteger(Ls, 9);
            return 1;
          }
          dest.exec(`__fire("CHAT_MSG_ADDON", ${JSON.stringify(prefix)}, ${JSON.stringify(text)}, "WHISPER", ${JSON.stringify(sender)})`);
        }
        lua.lua_pushinteger(Ls, 0);
        return 1;
      });
      lua.lua_setglobal(L, '__hostSendAddon');

      // Battle.net BNSendGameData: works ACROSS FACTIONS & UP TO 4078 BYTES!
      lua.lua_pushcfunction(L, (Ls) => {
        const targetGid = lua.lua_tointeger(Ls, 1);
        const prefix = lua.lua_tojsstring(Ls, 2);
        const text = lua.lua_tojsstring(Ls, 3);
        assert.ok(Buffer.byteLength(text, 'utf8') <= 4078, 'BNet frame within 4078B');
        const dest = byBnetId.get(targetGid);
        if (dest && dest.online && bnetLinks.get(name).has(dest.name)) {
          dest.exec(`__fire("BN_CHAT_MSG_ADDON", ${JSON.stringify(prefix)}, ${JSON.stringify(text)}, "WHISPER", ${node.gameAccountID})`);
          lua.lua_pushboolean(Ls, 1);
        } else {
          lua.lua_pushboolean(Ls, 0);
        }
        return 1;
      });
      lua.lua_setglobal(L, 'BNSendGameData');

      // Host helpers for C_BattleNet and C_FriendList
      lua.lua_pushcfunction(L, (Ls) => {
        const list = [...bnetLinks.get(name)].map(n => nodes.get(n)).filter(Boolean);
        lua.lua_pushstring(Ls, to_luastring(JSON.stringify(list.map(p => ({
          gameAccountID: p.gameAccountID,
          characterName: `${p.name} ${p.realm}`,
          realmName: '',
          clientProgram: 'WoW',
          isOnline: p.online,
        })))));
        return 1;
      });
      lua.lua_setglobal(L, '__hostBNetList');

      lua.lua_pushcfunction(L, (Ls) => {
        const gid = lua.lua_tointeger(Ls, 1);
        const p = byBnetId.get(gid);
        if (!p) { lua.lua_pushnil(Ls); return 1; }
        lua.lua_pushstring(Ls, to_luastring(JSON.stringify({
          gameAccountID: p.gameAccountID,
          characterName: `${p.name} ${p.realm}`,
          realmName: '',
          clientProgram: 'WoW',
          isOnline: p.online,
        })));
        return 1;
      });
      lua.lua_setglobal(L, '__hostBNetById');

      lua.lua_pushcfunction(L, (Ls) => {
        const list = [...charFriends.get(name)].map(n => nodes.get(n)).filter(Boolean);
        lua.lua_pushstring(Ls, to_luastring(JSON.stringify(list.map(p => ({
          name: `${p.name} ${p.realm}`,
          connected: p.online,
          mobile: false,
        })))));
        return 1;
      });
      lua.lua_setglobal(L, '__hostCharFriends');

      exec(harness.readWowMock(), '@wow-mock.lua');
      // Deterministic Lua RNG (fengari falls back to Math.random until seeded; its RNG state is module-global,
      // so all nodes of one process share one stream). AZNET_TEST_SEED overrides for seed sweeps.
      exec('math.randomseed(' + (harness.TEST_SEED + nodes.size * 7919) + ')', '=seed');
      exec(`
        local enc
        enc = function(v, out)
          local t = type(v)
          if v == nil then out[#out + 1] = "null"
          elseif t == "boolean" then out[#out + 1] = tostring(v)
          elseif t == "number" then out[#out + 1] = string.format("%.17g", v)
          elseif t == "string" then out[#out + 1] = '"' .. v:gsub('[%c"\\\\]', function(c) return string.format("\\\\u%04x", c:byte()) end) .. '"'
          elseif t == "table" then
            local n = #v
            local isArr = n > 0 or next(v) == nil
            if isArr then for k in pairs(v) do if type(k) ~= "number" or k < 1 or k > n or k % 1 ~= 0 then isArr = false break end end end
            if isArr then
              out[#out + 1] = "["
              for i = 1, n do if i > 1 then out[#out + 1] = "," end enc(v[i], out) end
              out[#out + 1] = "]"
            else
              out[#out + 1] = "{"
              local first = true
              for k, val in pairs(v) do
                if (type(k) == "string" or type(k) == "number") and type(val) ~= "function" then
                  if not first then out[#out + 1] = "," end; first = false
                  out[#out + 1] = string.format("%q", tostring(k)) .. ":"; enc(val, out)
                end
              end
              out[#out + 1] = "}"
            end
          else out[#out + 1] = "null" end
        end
        function __json(v) local out = {}; enc(v, out); return table.concat(out) end

        -- Tiny JSON decoder in Lua for mock friend structures
        local function parseList(js)
          local out = {}
          for obj in js:gmatch("%b{}") do
            local t = {}
            for k, v in obj:gmatch('"([^"]+)":([^,}]+)') do
              if v == "true" then t[k] = true
              elseif v == "false" then t[k] = false
              elseif v:sub(1,1) == '"' then t[k] = v:sub(2, -2)
              else t[k] = tonumber(v) end
            end
            out[#out + 1] = t
          end
          return out
        end

        BNET_CLIENT_WOW = "WoW"
        function UnitName(u) if u == "player" or u == nil then return ${JSON.stringify(name)}, ${JSON.stringify(realm)} end return nil end
        function UnitFullName(u) if u == "player" or u == nil then return ${JSON.stringify(name)}, ${JSON.stringify(realm)} end return nil end
        function GetRealmName() return "" end
        __RULESET = ${JSON.stringify(ruleset)}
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
        function IsInGuild() return ${guild ? 'true' : 'false'} end
        function IsInRaid() return false end
        function IsInGroup() return false end
        function IsInInstance() return false end
        function InCombatLockdown() return false end
        function issecretvalue() return false end

        function BNGetNumFriends()
          local l = parseList(__hostBNetList())
          return #l, #l
        end
        C_BattleNet = {
          GetFriendAccountInfo = function(i)
            local l = parseList(__hostBNetList())
            return l[i] and { gameAccountInfo = l[i] } or nil
          end,
          GetFriendNumGameAccounts = function() return 0 end,
          GetGameAccountInfoByID = function(gid)
            local s = __hostBNetById(gid)
            if not s then return nil end
            return parseList("[" .. s .. "]")[1]
          end,
        }
        C_FriendList = {
          ShowFriends = function() end,
          GetNumFriends = function() return #parseList(__hostCharFriends()) end,
          GetFriendInfoByIndex = function(i) return parseList(__hostCharFriends())[i] end,
        }
        C_ChatInfo = {
          RegisterAddonMessagePrefix = function() return true end,
          SendAddonMessage = function(p, t, c, tgt) return __hostSendAddon(p, t, c or "GUILD", tgt or "") end,
        }
      `);

      for (const f of AZNET_FILES) {
        exec(harness.readAddonFile(f), '@AzNet/' + f);
      }
      // Protocol-logic tests run with the old generous Wire budget so their tick counts stay short; the real
      // budget (Wire.lua defaults) is exercised by its own test.
      exec('local W = AzNet.Wire; W.RATE_BYTES_PER_SEC = 600; W.BURST_BYTES = 1200; W.MSG_BURST = 10; W.MSG_PER_SEC = 10; W.WHISPER_TARGETS_PER_MIN = 50; W.PACK = false');
      exec(`__fire("PLAYER_LOGIN")`);

      nodes.set(name, node);
      byBnetId.set(gameAccountID, node);
      return node;
    },
    linkBNet(a, b) { bnetLinks.get(a).add(b); bnetLinks.get(b).add(a); },
    linkCharFriends(a, b) { charFriends.get(a).add(b); charFriends.get(b).add(a); },
    tickAll(rounds = 15, dt = 0.5) {
      for (let r = 0; r < rounds; r++) {
        for (const p of nodes.values()) if (p.online) p.exec(`__tick(${dt})`);
      }
    },
  };
}

test('Battle.net cross-faction bridge (Alliance <-> Horde) + Character Friends cross-guild bridge', () => {
  const world = createWorld();

  // Alliance cluster: Guild A ("SilverHand") in Stormwind, Guild B ("Explorers") in Winterspring
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: 'SilverHand', zone: 'Stormwind' });
  const bob   = world.addPlayer('Bob',   { faction: 'Alliance', guild: 'SilverHand', zone: 'Ironforge' });
  const brann = world.addPlayer('Brann', { faction: 'Alliance', guild: 'Explorers',  zone: 'Winterspring' });

  // Horde cluster: Guild C ("Warsong") in Orgrimmar (strictly air-gapped from Alliance WHISPER!)
  const thrall  = world.addPlayer('Thrall',  { faction: 'Horde', guild: 'Warsong', zone: 'Orgrimmar' });
  const garrosh = world.addPlayer('Garrosh', { faction: 'Horde', guild: 'Warsong', zone: 'ThunderBluff' });

  // Bridge 1: Alice <-> Brann are same-faction Character Friends (bridges Guild "SilverHand" <-> Guild "Explorers" across zones!)
  world.linkCharFriends('Alice', 'Brann');
  // Bridge 2: Bob (Alliance) <-> Thrall (Horde) are Battle.net Friends (bridges Alliance <-> Horde across factions!)
  world.linkBNet('Bob', 'Thrall');

  // Let initial login beacons & Bloom sync discover the topology
  world.tickAll(20, 0.5);

  // Brann (out alone in Winterspring, Guild "Explorers") publishes a 600-byte Scroll!
  const postId = brann.exec(`
    local p, err = AzNet.PublishPost({
      app = "scrolls",
      board = "lore",
      title = "Titans Ruin Discovered Deep in Winterspring!",
      body = ${JSON.stringify('Found strange glowing runes behind Frostwhisper Gorge. Anyone from either faction seen this before? '.repeat(5))},
    })
    assert(p, err)
    return p.id
  `);

  // Propagate: Brann -(Friend WHISPER)-> Alice -(Alliance GUILD)-> Bob -(Cross-Faction BNET)-> Thrall -(Horde GUILD)-> Garrosh!
  world.tickAll(35, 0.5);
  thrall.exec(`AzNet.SyncNow()`);
  bob.exec(`AzNet.SyncNow()`);
  world.tickAll(35, 0.5);
  garrosh.exec(`AzNet.SyncNow()`);
  world.tickAll(25, 0.5);

  // Check that Garrosh (Horde, Thunder Bluff, 4 hops away across 3 guilds AND the faction barrier!) received Brann's post!
  const garroshPost = garrosh.json(`AzNet.GetPost(${JSON.stringify(postId)})`);
  assert.ok(garroshPost, 'Garrosh (Horde) synced Brann (Alliance) post across Character Friend + Guild + BNet + Horde Guild!');
  assert.equal(garroshPost.title, 'Titans Ruin Discovered Deep in Winterspring!');

  // Now Garrosh (Horde) replies & upvotes -> propagates back across BNet to Brann (Alliance)!
  garrosh.exec(`
    AzNet.Vote(${JSON.stringify(postId)}, 1)
    AzNet.PublishReply({
      app = "scrolls",
      root = ${JSON.stringify(postId)},
      parent = ${JSON.stringify(postId)},
      body = "Reporting from Thunder Bluff: our shamans saw the same runes in Silithus!",
    })
  `);
  world.tickAll(35, 0.5);
  thrall.exec(`AzNet.SyncNow()`);
  bob.exec(`AzNet.SyncNow()`);
  alice.exec(`AzNet.SyncNow()`);
  world.tickAll(35, 0.5);

  const brannThread = brann.json(`AzNet.GetThread(${JSON.stringify(postId)})`);
  assert.equal(brannThread.comments.length, 1, 'Horde reply crossed back over BNet to Brann in Winterspring!');
  assert.match(brannThread.comments[0].body, /Thunder Bluff/);
  assert.ok(brannThread.post.up >= 1, 'Horde upvote synced to Alliance author!');
});

test('Rulesets: a Battle.net friend on another ruleset is learned as foreign from one beacon, and nothing crosses', () => {
  const world = createWorld();
  // Forever: Battle.net friends carry no realm, so the addon cannot tell a friend's ruleset before its beacon.
  const nina = world.addPlayer('Nina', { faction: 'Alliance', guild: 'Dawn', zone: 'Stormwind', ruleset: 'N' });
  const pete = world.addPlayer('Pete', { faction: 'Alliance', guild: 'Dusk', zone: 'Stormwind', ruleset: 'P' });
  const nora = world.addPlayer('Nora', { faction: 'Alliance', guild: 'Dune', zone: 'Stormwind', ruleset: 'N' });
  world.linkBNet('Nina', 'Pete');
  world.linkBNet('Nina', 'Nora');
  world.tickAll(40, 0.5);

  assert.equal(nina.exec('return tostring(AzNet.Sync.IsForeign("Pete Forever"))'), 'true', 'Nina learned Pete is on another ruleset');
  assert.equal(pete.exec('return tostring(AzNet.Sync.IsForeign("Nina Forever"))'), 'true', 'Pete learned Nina is on another ruleset');
  assert.equal(nina.exec('return tostring(AzNet.Sync.IsForeign("Nora Forever"))'), 'false', 'a same-ruleset friend is not foreign');
  assert.equal(nina.exec('return AzNet.ScopeTag()'), 'N1');
  assert.equal(pete.exec('return AzNet.ScopeTag()'), 'P1');

  const postId = nina.exec(`
    local p, err = AzNet.PublishPost({ app = "scrolls", board = "lore", title = "Normal ruleset only", body = "hello" })
    assert(p, err)
    return p.id
  `);
  world.tickAll(40, 0.5);
  nina.exec('AzNet.SyncNow()');
  world.tickAll(40, 0.5);
  assert.ok(nora.json(`AzNet.GetPost(${JSON.stringify(postId)})`), 'the same-ruleset friend got the post');
  assert.equal(pete.exec(`return tostring(AzNet.GetPost(${JSON.stringify(postId)}) ~= nil)`), 'false', 'the other ruleset never stores it');

  // A post signed on one ruleset does not verify on another, even if a frame is handed over directly.
  const line = nina.exec(`
    for id, e in pairs(AzNet.RealmDB().envs) do if id == ${JSON.stringify(postId)} then return AzNet.Wire.EncodeEnvelope(e) end end
  `);
  assert.ok(line, 'Nina holds her post');
  const cert = nina.exec('return AzNet.Wire.EncodeCert(AzNet.Store.MyCert())');
  assert.equal(pete.exec(`return tostring((AzNet.Store.IngestCert(AzNet.Wire.DecodeCert(${JSON.stringify(cert)}))))`), 'false', 'cert refused across rulesets');
});
