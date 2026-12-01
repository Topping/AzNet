'use strict';
// Verifies Cross-Faction Battle.net Bridging (Alliance <-> Horde via BNSendGameData / BN_CHAT_MSG_ADDON)
// and Cross-Guild Character Friend Bridging (C_FriendList -> WHISPER across distant zones).

const { before, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const harness = require('./harness-env');
const { luaStr } = harness;
const AZNET_FILES = ['Base.lua', 'Crypto.lua', 'Store.lua', 'Wire.lua', 'Sync.lua'];

let testRt;
const openWorlds = [];
before(async () => {
  testRt = await harness.createTestRuntime();
  await testRt.prepare(8);
});
afterEach(() => {
  while (openWorlds.length) openWorlds.pop().close();
});

function createWorld() {
  const nodes = new Map();
  const byBnetId = new Map();
  const bnetLinks = new Map();  // name -> Set<otherName>
  const charFriends = new Map();// name -> Set<otherName>
  let nextGameAccountId = 100;

  const world = {
    close() {
      for (const n of nodes.values()) n.vm.close();
    },
    addPlayer(name, { faction, guild, zone, realm = 'Forever', ruleset = 'N' }) {
      const vm = testRt.acquireVM();
      const gameAccountID = ++nextGameAccountId;
      const node = { name, realm, faction, guild, zone, gameAccountID, online: true, vm, L: vm.L };
      bnetLinks.set(name, new Set());
      charFriends.set(name, new Set());

      const exec = (code, chunk = '=exec') => vm.exec(code, chunk);
      node.exec = exec;
      node.json = (expr) => JSON.parse(exec(`return __json(${expr})`));

      // Standard SendAddonMessage: strictly enforces SAME-FACTION barrier on WHISPER (YELL/SAY are refused)!
      vm.setGlobalFn('__hostSendAddon', (a) => {
        const prefix = a.str(1);
        const text = a.latin1(2);            // raw bytes
        const chatType = a.str(3);
        const target = a.isString(4) ? a.str(4) : '';
        const sender = `${name} ${realm}`;

        if (chatType === 'GUILD') {
          if (!node.guild) { a.retInt(9); return; }
          for (const p of nodes.values()) {
            if (p.online && p.faction === node.faction && p.guild === node.guild) {
              p.vm.fire('CHAT_MSG_ADDON', prefix, text, 'GUILD', sender);
            }
          }
        } else if (chatType === 'YELL' || chatType === 'SAY') {
          // Target client: SAY/YELL addon messages are InvalidChatType (4) and reach nobody.
          a.retInt(4);
          return;
        } else if (chatType === 'WHISPER') {
          const dest = nodes.get(target.replace(/ .*$/, ''));
          if (!dest || !dest.online || dest.faction !== node.faction) {
            // Cross-faction whisper is rejected by WoW server!
            a.retInt(9);
            return;
          }
          dest.vm.fire('CHAT_MSG_ADDON', prefix, text, 'WHISPER', sender);
        }
        a.retInt(0);
      });

      // Battle.net BNSendGameData: works ACROSS FACTIONS & UP TO 4078 BYTES!
      vm.setGlobalFn('BNSendGameData', (a) => {
        const targetGid = a.int(1);
        const prefix = a.str(2);
        const text = a.latin1(3);            // raw bytes
        assert.ok(text.length <= 4078, 'BNet frame within 4078B');
        const dest = byBnetId.get(targetGid);
        if (dest && dest.online && bnetLinks.get(name).has(dest.name)) {
          dest.vm.fire('BN_CHAT_MSG_ADDON', prefix, text, 'WHISPER', node.gameAccountID);
          a.retBool(true);
        } else {
          a.retBool(false);
        }
      });

      // Host helpers for C_BattleNet and C_FriendList
      vm.setGlobalFn('__hostBNetList', (a) => {
        const list = [...bnetLinks.get(name)].map(n => nodes.get(n)).filter(Boolean);
        a.retStr(JSON.stringify(list.map(p => ({
          gameAccountID: p.gameAccountID,
          characterName: `${p.name} ${p.realm}`,
          realmName: '',
          clientProgram: 'WoW',
          isOnline: p.online,
        }))));
      });

      vm.setGlobalFn('__hostBNetById', (a) => {
        const gid = a.int(1);
        const p = byBnetId.get(gid);
        if (!p) { a.retNil(); return; }
        a.retStr(JSON.stringify({
          gameAccountID: p.gameAccountID,
          characterName: `${p.name} ${p.realm}`,
          realmName: '',
          clientProgram: 'WoW',
          isOnline: p.online,
        }));
      });

      vm.setGlobalFn('__hostCharFriends', (a) => {
        const list = [...charFriends.get(name)].map(n => nodes.get(n)).filter(Boolean);
        a.retStr(JSON.stringify(list.map(p => ({
          name: `${p.name} ${p.realm}`,
          connected: p.online,
          mobile: false,
        }))));
      });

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
          elseif t == "string" then out[#out + 1] = '"' .. v:gsub('[%c"\\\\\\128-\\255]', function(c) return string.format("\\\\u%04x", c:byte()) end) .. '"'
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
  openWorlds.push(world);
  return world;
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
  assert.equal(pete.exec(`return tostring((AzNet.Store.IngestCert(AzNet.Wire.DecodeCert(${luaStr(cert)}))))`), 'false', 'cert refused across rulesets');
});

test('Step 1A BNET throttle (numeric 3/8), non-throttle error codes, and conservative BNET message bucket', () => {
  const world = createWorld();
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: 'G1', zone: 'Stormwind' });
  const bob = world.addPlayer('Bob', { faction: 'Horde', guild: 'G2', zone: 'Orgrimmar' });
  world.linkBNet('Alice', 'Bob');

  // Restore real Wire defaults on Alice so conservative BNET bucket & rate limits are exercised
  const res = alice.json(`(function()
    local W = AzNet.Wire
    W.RATE_BYTES_PER_SEC = 140
    W.BURST_BYTES = 600
    W.MSG_BURST = 3
    W.MSG_PER_SEC = 0.19
    W.PACK = false

    local queue = { 3, 8, 0, 4, false }
    local sentLog = {}
    C_BattleNet.SendGameData = function(gid, prefix, text)
      local r = table.remove(queue, 1)
      if r == nil then r = 0 end
      if r == 0 then sentLog[#sentLog + 1] = text end
      return r
    end

    W.Enqueue("B\\t1N1\\ta", "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_1")
    W.Enqueue("B\\t1N1\\tb", "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_2")
    W.Enqueue("B\\t1N1\\tc", "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_3")
    W.Enqueue("X\\tguild", "GUILD", nil, W.PRI_NORMAL, "g_1")

    -- Flush 1: hits numeric 3 -> throttledOut=1, GUILD not yet sent in same Flush, bn_1 retained
    W.Flush(AzNet.MonoTime() + 1)
    local thr1 = W.stats.throttledOut
    local err1 = W.stats.sendErrors

    -- Flush 2 (+3s so bnet bucket refills >= 1): hits numeric 8 -> throttledOut=2, err=0
    W.Flush(AzNet.MonoTime() + 4)
    local thr2 = W.stats.throttledOut
    local err2 = W.stats.sendErrors

    -- GUILD must remain unblocked even while BNET was throttled
    W.Flush(AzNet.MonoTime() + 4.1)
    local qAfterGuild = W.QueueDepth()

    -- Flush 3..5 (+3s each so conservative 0.45/s BNET bucket refills): bn_1 succeeds (0), bn_2 drops on 4, bn_3 drops on false
    W.Flush(AzNet.MonoTime() + 7.5)
    W.Flush(AzNet.MonoTime() + 10.5)
    W.Flush(AzNet.MonoTime() + 13.5)
    local qAfterAll = W.QueueDepth()

    -- Conservative BNET bucket burst <= 6 over 2s
    for i = 1, 15 do
      W.Enqueue("B\\t1N1\\ts_" .. i, "BNET", ${bob.gameAccountID}, W.PRI_LOW, "b_" .. i)
    end
    local beforeBurst = #sentLog
    for s = 0, 4 do
      W.Flush(AzNet.MonoTime() + 30 + s * 0.5)
    end
    local burstSent = #sentLog - beforeBurst

    return {
      thr1 = thr1, err1 = err1,
      thr2 = thr2, err2 = err2,
      qAfterGuild = qAfterGuild,
      qAfterAll = qAfterAll,
      finalErr = W.stats.sendErrors,
      finalThr = W.stats.throttledOut,
      burstSent = burstSent,
      bn1Sent = sentLog[1] == "B\\t1N1\\ta",
    }
  end)()`);

  assert.equal(res.thr1, 1);
  assert.equal(res.err1, 0);
  assert.equal(res.thr2, 2);
  assert.equal(res.err2, 0);
  assert.ok(res.qAfterGuild <= 3, 'GUILD frame not wedged by BNET throttle');
  assert.equal(res.qAfterAll, 0);
  assert.equal(res.finalErr, 2);
  assert.equal(res.finalThr, 2);
  assert.equal(res.bn1Sent, true);
  assert.ok(res.burstSent >= 1 && res.burstSent <= 6, `Expected conservative BNET burst <= 6, got ${res.burstSent}`);
});

test('Step 1B BNET DRR fairness across CONTROL, noisy, and scrolls with numeric throttle 3/8', () => {
  const world = createWorld();
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: 'G1', zone: 'Stormwind' });
  const bob = world.addPlayer('Bob', { faction: 'Horde', guild: 'G2', zone: 'Orgrimmar' });
  world.linkBNet('Alice', 'Bob');

  const res = alice.json(`(function()
    local W = AzNet.Wire
    W.RATE_BYTES_PER_SEC = 140
    W.BURST_BYTES = 600
    W.MSG_BURST = 3
    W.MSG_PER_SEC = 0.19
    W.BNET_MSG_BURST = 5
    W.BNET_MSG_PER_SEC = 0.50

    assert(AzNet.RegisterApp({ id = "noisy" }))
    assert(AzNet.RegisterApp({ id = "scrolls" }))

    local thrSeq = { 3, 0, 8 }
    local sentLog = {}
    C_BattleNet.SendGameData = function(gid, prefix, text)
      local code = table.remove(thrSeq, 1)
      if code == nil then code = 0 end
      if code == 0 then sentLog[#sentLog + 1] = text end
      return code
    end

    for i = 1, 20 do
      W.Enqueue("E\\tP\\tnoisy_" .. i .. "_" .. string.rep("n", 110), "BNET", ${bob.gameAccountID}, W.PRI_LOW, "bn_n_" .. i, true, { app = "noisy", from = "P1" })
    end
    for i = 1, 6 do
      W.Enqueue("E\\tP\\tscrolls_" .. i .. "_" .. string.rep("s", 110), "BNET", ${bob.gameAccountID}, W.PRI_LOW, "bn_s_" .. i, true, { app = "scrolls", from = "P2" })
    end
    W.Enqueue(AzNet.Sync.MakeBeacon(), "BNET", ${bob.gameAccountID}, W.PRI_NORMAL, "bn_ctl")

    for s = 1, 40 do
      W.Flush(AzNet.MonoTime() + s * 0.5)
    end

    local ctlCount, scCount, noCount = 0, 0, 0
    for _, line in ipairs(sentLog) do
      if line:sub(1, 2) == "B\\t" then ctlCount = ctlCount + 1
      elseif line:find("scrolls_", 1, true) then scCount = scCount + 1
      elseif line:find("noisy_", 1, true) then noCount = noCount + 1 end
    end
    return { ctlCount = ctlCount, scCount = scCount, noCount = noCount, thr = W.stats.throttledOut }
  end)()`);

  assert.equal(res.thr, 2);
  assert.ok(res.ctlCount >= 1, `CONTROL must send over BNET (got ${res.ctlCount})`);
  assert.ok(res.scCount >= 2, `scrolls must share BNET fairly (got ${res.scCount})`);
  assert.ok(res.noCount >= 2, `noisy must also make progress (got ${res.noCount})`);
});
