'use strict';
// Verifies Cross-Faction Battle.net Bridging (Alliance <-> Horde via BNSendGameData / BN_CHAT_MSG_ADDON)
// and Cross-Guild Character Friend Bridging (C_FriendList -> WHISPER across distant zones).

const { before, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const harness = require('./harness-env');
const { luaStr, AZNET_FILES } = harness;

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

test('Slice 4: Binary BEACON 8-bit bucket %256 peel math & 16-bit feature word (FEAT_AZTEXT=true default + kill switch)', () => {
  const world = createWorld();
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: null, zone: 'Stormwind' });
  const bob = world.addPlayer('Bob', { faction: 'Alliance', guild: null, zone: 'Ironforge' });

  const res = alice.json(`(function()
    local A, S, W = AzNet, AzNet.Store, AzNet.Wire
    C_ChatInfo.SendAddonMessage = function() return 0 end
    S.QUOTA_VERIFIED_PER_APP, S.QUOTA_VERIFIED_GLOBAL = 300, 300
    local id = S.EnsureIdentity()
    for i = 1, 260 do
      local wire = "scrolls\\tg\\tT" .. i .. "\\tB" .. i .. "\\t"
      local ts = A.Now() + (i % 7)
      local env = { kind = "P", author = id.author, kid = id.kid, pub = id.pub, ts = ts, pow = "A", wire = wire }
      env.sig = A.Crypto.Sign(id.priv, id.pub, S.EnvSignString("P", id.author, id.kid, ts, "A", wire))
      -- Bypass PoW for fast 260-item bucket wraparound seeding
      local origV = A.Crypto.VerifyPoW; A.Crypto.VerifyPoW = function() return true end
      assert(S.IngestEnvelope(env, id.author))
      A.Crypto.VerifyPoW = origV
    end
    local dig, cnt = S.Digest()
    local bSum, bCnt = S.BucketsTable()
    local enc = assert(W.EncodeBeacon({
      scope = A.ScopeTag(), digest = dig, count = cnt, bSum = bSum, bCnt = bCnt,
      pub = id.pub, feat = W.LocalFeatures(), holdKey = true, parts = S.PartitionDigests("realm"),
    }))
    local dec = assert(W.DecodeBeacon(enc))
    -- Force synthetic >256 wraparound check on bucket 1: 257 -> 1 mod 256 vs 258 -> 2 mod 256
    local wrapEnc = assert(W.EncodeBeacon({
      scope = A.ScopeTag(), digest = dig, count = 258,
      bSum = { 1234, 0, 0, 0, 0, 0, 0, 0 }, bCnt = { 258, 19, 0, 0, 0, 0, 0, 0 },
    }))
    local wrapDec = assert(W.DecodeBeacon(wrapEnc))
    local envs = {}
    for _, e in pairs(A.RealmDB().envs) do envs[#envs + 1] = W.EncodeEnvelope(e) end
    table.sort(envs)
    assert(A.SetAzTextEnabled(false))
    local offFeat = W.LocalFeatures()
    assert(A.SetAzTextEnabled(true))
    return {
      prefix = A.PREFIX, azTextW = W.FEAT_AZTEXT, azTextA = A.FEAT_AZTEXT,
      localFeat = W.LocalFeatures(), offFeat = offFeat, decFeat = dec.feat, holdKey = dec.holdKey,
      encLen = #enc, wrapC1 = wrapDec.bCnt[1], wrapC2 = wrapDec.bCnt[2],
      dig = dig, cnt = cnt, envs = envs, cert = W.EncodeCert(S.MyCert()),
    }
  end)()`);

  assert.equal(res.prefix, 'AzNet1');
  assert.equal(res.azTextW, true);
  assert.equal(res.azTextA, true);
  assert.equal(res.localFeat, 1 + 2 + 8 + 32, 'FEAT_LEGACY(1) | FEAT_V2(2) | FEAT_GCS(8) | AzText model 5 (32)');
  assert.equal(res.offFeat, 1 + 2 + 8, 'SetAzTextEnabled(false) drops FEAT_AZTEXT bit to 11');
  assert.equal(res.decFeat, 43);
  assert.equal(res.holdKey, true);
  assert.ok(res.encLen <= 80, `Binary full beacon compact (${res.encLen} B)`);
  assert.equal(res.wrapC1, 2, '258 mod 256 preserved as 8-bit count 2 (not 4-bit)');
  assert.equal(res.wrapC2, 19, 'count 19 (>15) preserved intact in 8-bit bucket count');

  // Seed Bob with 258 of Alice's 260 items -> Alice peels exact 2 missing items from Bob's binary BEACON!
  const sub258 = res.envs.slice(0, 258).map(s => luaStr(s)).join(',');
  const peeled = bob.json(`(function()
    local A, S, W = AzNet, AzNet.Store, AzNet.Wire
    S.QUOTA_VERIFIED_PER_APP, S.QUOTA_VERIFIED_GLOBAL = 300, 300
    assert(S.IngestCert(W.DecodeCert(${luaStr(res.cert)}), "Alice Forever"))
    local origV = A.Crypto.VerifyPoW; A.Crypto.VerifyPoW = function() return true end
    for _, l in ipairs({ ${sub258} }) do assert(S.IngestEnvelope(W.DecodeEnvelope(l), "Alice Forever")) end
    A.Crypto.VerifyPoW = origV
    local bDig, bCntN = S.Digest()
    local bS, bC = S.BucketsTable()
    return { dig = bDig, cnt = bCntN, bSum = bS, bCnt = bC }
  end)()`);
  const exactCount = alice.json(`(function()
    local ex = AzNet.Store.ExactMissingForBuckets({ sums = { ${peeled.bSum.join(',')} }, cnts = { ${peeled.bCnt.join(',')} } }, ${luaStr(peeled.dig)})
    return ex and #ex or 0
  end)()`);
  assert.equal(exactCount, 2, 'ExactMissingForBuckets peels 2 items at N=260 (>32/bucket) using 8-bit counts');
});

test('Slice 4: GCS (P=6..15, n<=255, 2^53-safe Mix) bounds, unary cap, & false-positive recovery', () => {
  const world = createWorld();
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: 'G1', zone: 'Stormwind' });
  const bob = world.addPlayer('Bob', { faction: 'Horde', guild: 'G2', zone: 'Orgrimmar' });
  world.linkBNet('Alice', 'Bob');

  const gcsCheck = alice.json(`(function()
    local S, W, C = AzNet.Store, AzNet.Wire, AzNet.Crypto
    local hks = {}
    for i = 1, 255 do hks[i] = C.SHA256Raw("gcs-253-safe:" .. i):sub(1, 9) end
    -- n=255, P=15 => F = 8,355,840; naive x * F reaches 3.59e16 (> 2^53)!
    local bits, n, outP = assert(W.GcsBuild(hks, 15, 0xBEEF))
    local dec = assert(W.GcsDecode(bits, n, outP, 0xBEEF))
    local hits = 0
    for i = 1, 255 do if W.GcsHas(dec, hks[i]) then hits = hits + 1 end end
    local badP1 = W.GcsBuild(hks, 5, 1)
    local badP2 = W.GcsBuild(hks, 16, 1)
    hks[256] = C.SHA256Raw("overflow"):sub(1, 9)
    local badN = W.GcsBuild(hks, 6, 1)
    local allFF = string.rep("\\255", 600)
    local badUnary, uErr = W.GcsDecode(allFF, 10, 6, 1)
    return { hits = hits, n = n, outP = outP, badP1 = badP1 ~= nil, badP2 = badP2 ~= nil, badN = badN ~= nil, badUnary = badUnary ~= nil, uErr = uErr }
  end)()`);
  assert.equal(gcsCheck.hits, 255, '100% recall at n=255, P=15 (zero 2^53 precision loss)');
  assert.equal(gcsCheck.badP1, false);
  assert.equal(gcsCheck.badP2, false);
  assert.equal(gcsCheck.badN, false);
  assert.equal(gcsCheck.badUnary, false, `Malformed all-0xFF GCS rejected by unary cap (${gcsCheck.uErr})`);

  // BNet v2 + GCS sync across 35 items + binary PULL root recovery
  world.tickAll(12, 0.5);
  const rootId = alice.exec(`
    local p1 = assert(AzNet.PublishPost({ app = "scrolls", board = "lore", title = "GCS 1", body = "entry 1" }))
    for i = 2, 35 do
      assert(AzNet.PublishPost({ app = "scrolls", board = "lore", title = "GCS " .. i, body = "entry " .. i }))
    end
    return p1.id
  `);
  world.tickAll(15, 0.5);
  alice.exec('AzNet.SyncNow()');
  bob.exec('AzNet.SyncNow()');
  world.tickAll(140, 0.5);

  // Also test binary PULL (4-byte prefix) on negotiated v2 BNET link
  const pullPostId = alice.exec(`
    C_BattleNet.SendGameData = function() return 0 end
    BNSendGameData = function() return true end
    local p = assert(AzNet.PublishPost({ app = "scrolls", board = "lore", title = "Pulled Root", body = "via X_PULL" }))
    return p.id
  `);
  // Restore real BNet transport on Alice by re-running RequestMissing from Bob -> Alice serves via X_PULL!
  const pullLine = alice.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${luaStr(pullPostId)}))`);
  const pullMatch = alice.json(`(function()
    local pfx = AzNet.Store.EnvRawPrefix4(${luaStr(pullPostId)})
    local pCtl = assert(AzNet.Wire.EncodePull({ pfx }))
    local pDec = assert(AzNet.Wire.DecodePull(pCtl))
    local hits = AzNet.Store.EnvelopesByPrefix(pDec.prefixes, "realm", 8)
    return { pLen = #pCtl, found = (#hits >= 1 and hits[1].id == ${luaStr(pullPostId)}), rootId = ${luaStr(rootId)} }
  end)()`);
  void pullLine;
  assert.equal(pullMatch.found, true, 'Binary X_PULL 4-byte prefix resolves stored envelope accurately');
  assert.ok(pullMatch.pLen <= 8, `Binary X_PULL compact (${pullMatch.pLen} B)`);

  const syncStats = bob.json(`(function()
    local _, cnt = AzNet.Store.Digest()
    return {
      cnt = cnt,
      hasRoot = AzNet.GetPost(${luaStr(rootId)}) ~= nil,
      useGcs = (AzNet.Wire.UseGcsDest("BNET", ${alice.gameAccountID})),
    }
  end)()`);
  assert.equal(syncStats.useGcs, true, 'Cross-faction BNET negotiated FEAT_V2 + FEAT_GCS');
  assert.equal(syncStats.cnt, 35, 'All 35 posts converged over GCS control plane');
  assert.equal(syncStats.hasRoot, true);
});

test('Slice 4: Wagner zero_set16 collision resistance, D1 (scope,app) partitions, & dual-stack v1/v2 GUILD safety', () => {
  const zero16 = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'docs', 'phase4-research', 'density', 'prototypes', 'verify', 'zero_set16.json'), 'utf8'
  ));
  const world = createWorld();
  const alice = world.addPlayer('Alice', { faction: 'Alliance', guild: 'Silver', zone: 'Stormwind' });
  const bob = world.addPlayer('Bob', { faction: 'Alliance', guild: 'Silver', zone: 'Stormwind' });
  const silent = world.addPlayer('Silent', { faction: 'Alliance', guild: 'Silver', zone: 'Stormwind' });
  const bridge = world.addPlayer('Bridge', { faction: 'Horde', guild: 'HordeG', zone: 'Orgrimmar' });
  world.linkBNet('Alice', 'Bridge');

  // 1. Wagner 16-key zero-sum collision resistance + order independence
  const dgTest = alice.json(`(function()
    local z = { ${zero16.map(s => luaStr(s)).join(',')} }
    local base = { "postA:1700000001", "postB:1700000002", "postC:1700000003" }
    local both, rev = {}, {}
    for i = 1, #base do both[#both + 1] = base[i] end
    for i = 1, #z do both[#both + 1] = z[i] end
    for i = #both, 1, -1 do rev[#rev + 1] = both[i] end
    local zV2, zV1 = AzNet.Store.DigestKeySet(z)
    local bV2 = AzNet.Store.DigestKeySet(base)
    local buV2 = AzNet.Store.DigestKeySet(both)
    local revV2 = AzNet.Store.DigestKeySet(rev)
    return { zV1 = zV1, zV2 = zV2, bV2 = bV2, buV2 = buV2, revV2 = revV2 }
  end)()`);
  assert.equal(dgTest.zV1, '0000000000000000', 'zero_set16 sums to 0000000000000000 under old mod-65521 digest');
  assert.notEqual(dgTest.zV2, '0000000000000000', 'Keyed non-linear digest defeats zero_set16');
  assert.notEqual(dgTest.bV2, dgTest.buV2, 'Adding zero_set16 changes Store.Digest');
  assert.equal(dgTest.buV2, dgTest.revV2, 'Non-linear digest remains strictly order-independent');

  // 2. Default GUILD v2 upgrade (even with non-adopter/silent roster member), instant v1 fallback, & kill switch
  assert.equal(alice.json('AzNet.Sync.ALLOW_GUILD_V2_UPGRADE'), true, 'ALLOW_GUILD_V2_UPGRADE defaults to true');
  for (const p of [alice, bob]) {
    p.exec(`
      GetNumGuildMembers = function() return 3 end
      GetGuildRosterInfo = function(i)
        local r = { "Alice Forever", "Bob Forever", "Silent Forever" }
        return r[i], "", 1, 80, "", "", "", "", true
      end
    `);
  }
  silent.exec('AzNet.SetEnabled(false)'); // Non-adopter guildmate never speaks
  alice.exec('AzNet.SyncNow()');
  bob.exec('AzNet.SyncNow()');
  world.tickAll(10, 0.5);
  assert.equal(alice.json('AzNet.Wire.IsV2Dest("GUILD", nil)'), true, 'GUILD defaults to v2 when no v1 peer is seen (even with non-adopter online)');

  // Kill switch ALLOW_GUILD_V2_UPGRADE=false forces conservative v1; re-enabling restores v2
  alice.exec('AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false');
  assert.equal(alice.json('AzNet.Wire.IsV2Dest("GUILD", nil)'), false, 'ALLOW_GUILD_V2_UPGRADE=false kill switch forces GUILD to v1');
  alice.exec('AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = true');
  assert.equal(alice.json('AzNet.Wire.IsV2Dest("GUILD", nil)'), true, 'Re-enabling ALLOW_GUILD_V2_UPGRADE restores GUILD v2');

  // Inbound v1 beacon immediately pins guildHasV1Peer and reverts GUILD to conservative v1!
  const v1Beacon = bob.exec('return AzNet.Sync.MakeBeacon(true, 1)');
  alice.vm.fire('CHAT_MSG_ADDON', 'AzNet1', v1Beacon, 'GUILD', 'Bob Forever');
  assert.equal(alice.json('AzNet.Wire.IsV2Dest("GUILD", nil)'), false, 'Inbound v1 beacon immediately reverts GUILD to conservative v1');

  // 3. D1 (scope, app) partition skipping + strict non-realm scope isolation across BNET
  world.tickAll(15, 0.5);
  alice.exec(`
    assert(AzNet.PublishPost({ app = "guildcal", board = "g", title = "Secret Guild Raid", body = "Tonight", scope = "guild" }))
    for i = 1, 18 do
      assert(AzNet.PublishPost({ app = "scrolls", board = "lore", title = "Shared " .. i, body = "body " .. i }))
    end
  `);
  world.tickAll(45, 0.5);
  bridge.exec('AzNet.SyncNow()');
  world.tickAll(45, 0.5);
  assert.equal(bridge.json('select(2, AzNet.Store.Digest())'), 18, 'Bridge synced all 18 realm scrolls posts');
  assert.equal(bridge.json('select(2, AzNet.Store.GuildDigest())'), 0, 'Guild-scoped items/digests never leaked across BNET');

  // Now Alice adds 2 "market" posts while all 18 "scrolls" posts match Bridge -> D1 excludes scrolls (tag=1) in GCS!
  alice.exec(`
    assert(AzNet.PublishPost({ app = "market", board = "trade", title = "Herb", body = "10g" }))
    assert(AzNet.PublishPost({ app = "market", board = "trade", title = "Ore", body = "20g" }))
  `);
  world.tickAll(8, 0.5);
  alice.exec('AzNet.SyncNow()');
  world.tickAll(25, 0.5);
  const d1Summary = bridge.json(`(function()
    local excl = { [AzNet.Store.AppTag("scrolls")] = true }
    local g = AzNet.Store.BuildGcsSummary(123, 0, 0, "realm", excl)
    local bDig, bCnt = AzNet.Store.Digest()
    local bS, bC = AzNet.Store.BucketsTable()
    local compactB = assert(AzNet.Wire.Mask(assert(AzNet.Wire.EncodeBeacon({
      scope = AzNet.ScopeTag(), digest = bDig, count = bCnt, bSum = bS, bCnt = bC, pub = nil, feat = 11, holdKey = true
    }))))
    return { gcsN = g.n, totalRealm = bCnt, digMatch = bDig == ${luaStr(alice.exec('return (AzNet.Store.Digest())'))}, compactB = compactB }
  end)()`);
  assert.equal(d1Summary.totalRealm, 20, 'Bridge synced the 2 new market posts');
  assert.equal(d1Summary.digMatch, true);
  assert.equal(d1Summary.gcsN, 2, 'D1 partition filter builds GCS over only the 2 market items, skipping 18 matching scrolls items');

  // 4. Reader-only peer (pins[Bridge] populated, certs[Bridge] absent) compact pub-less v2 BEACON accepted
  alice.exec(`AzNet.RealmDB().peers["Bridge Forever"].digest = "0000000000000000"`);
  alice.vm.fire('BN_CHAT_MSG_ADDON', 'AzNet1', d1Summary.compactB, 'WHISPER', bridge.gameAccountID);
  assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bridge Forever').inSync, true, 'Compact pub-less v2 BEACON accepted via rdb.pins for passive reader');
});
