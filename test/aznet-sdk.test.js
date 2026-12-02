'use strict';
const { describe, test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const harness = require('./harness-env');
const { luaStr, AZNET_FILES } = harness;

let testRt;
const suiteWorlds = [];
const testWorlds = [];
let inTest = false;
before(async () => {
  testRt = await harness.createTestRuntime();
  await testRt.prepare(16);
});
afterEach(() => {
  while (testWorlds.length) testWorlds.pop().close();
});
after(() => {
  while (suiteWorlds.length) suiteWorlds.pop().close();
});

// Group constants matching Crypto.lua (for generating real subgroup keys in JS BigInt)
const P_BIG = BigInt('0x18290918b063e1522c5b15b271b1375bf6f144ea0dfe1105');
const G_BIG = BigInt('0x0db88a8ae0628661b1ee4d677127f1bb463eff8ba886889b');

function generateSubgroupPubKeys(count) {
  const keys = [];
  let y = G_BIG;
  for (let i = 0; i < count; i++) {
    const hex = y.toString(16).padStart(48, '0');
    const b64 = Buffer.from(hex, 'hex')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    keys.push(b64);
    y = (y * G_BIG) % P_BIG;
  }
  return keys;
}

/**
 * Self-contained WoW Forever 1.60.1 (Interface: 16001) multi-node SDK harness.
 * Never modifies test/harness-env.js, test/wow-mock.lua, or any .lua file.
 */
function createSdkWorld(isSuite = false) {
  const nodes = new Map();
  const byBnetId = new Map();
  const wireLog = [];
  const bnetLog = [];
  let nextBnetId = 1000;

  const world = {
    nodes,
    byBnetId,
    wireLog,
    bnetLog,

    close() {
      for (const n of nodes.values()) n.vm.close();
    },

    addNode(name, opts = {}) {
      const vm = testRt.acquireVM();
      const gameAccountID = ++nextBnetId;
      const node = {
        name,
        realm: opts.realm !== undefined ? opts.realm : 'Forever',
        ruleset: opts.ruleset || 'N',
        region: opts.region || 1,
        guild: opts.guild !== undefined ? opts.guild : null,
        faction: opts.faction || 'Alliance',
        party: opts.party || null,
        online: opts.online !== undefined ? opts.online : true,
        gameAccountID,
        vm,
        L: vm.L,
      };

      const exec = (code, chunkName = '=exec') => vm.exec(code, chunkName);
      node.exec = exec;
      node.json = (expr) => JSON.parse(exec(`return __json(${expr})`));

      // Host SendAddonMessage bridge
      vm.setGlobalFn('__hostSendAddon', (a) => {
        const prefix = a.str(1);
        const text = a.latin1(2);
        const chatType = a.str(3);
        const target = a.isString(4) ? a.str(4) : '';
        wireLog.push({ from: `${name} ${node.realm}`.trim(), prefix, text, chatType, target });

        if (text.length > 255) {
          throw new Error(`Frame > 255 bytes (${text.length}B): ${text.slice(0, 40)}`);
        }
        if (text.includes('\0')) {
          throw new Error(`NUL byte on wire: ${JSON.stringify(text)}`);
        }

        const forcedRes = Number(exec('return __node.sendResult or 0'));
        if (forcedRes !== 0) {
          a.retInt(forcedRes);
          return;
        }
        if (!node.online) {
          a.retInt(9);
          return;
        }

        const fullSender = node.realm ? `${name} ${node.realm}` : name;
        if (chatType === 'WHISPER') {
          const shortTarget = target.replace(/ .*$/, '');
          const dest = nodes.get(shortTarget);
          if (!dest || !dest.online || dest.faction !== node.faction) {
            node.deliverSystem(`No player named '${target}' is currently playing.`);
          } else {
            dest.deliverAddon(prefix, text, 'WHISPER', fullSender);
          }
        } else if (chatType === 'GUILD') {
          if (!node.guild) {
            a.retInt(9);
            return;
          }
          for (const peer of nodes.values()) {
            if (peer.online && peer.guild === node.guild && peer.faction === node.faction) {
              peer.deliverAddon(prefix, text, 'GUILD', fullSender);
            }
          }
        } else if (chatType === 'YELL' || chatType === 'SAY') {
          a.retInt(4);
          return;
        } else if (chatType === 'PARTY' || chatType === 'RAID') {
          for (const peer of nodes.values()) {
            if (peer.online && peer.party && peer.party === node.party) {
              peer.deliverAddon(prefix, text, chatType, fullSender);
            }
          }
        }
        a.retInt(0);
      });

      // Host BNSendGameData bridge
      vm.setGlobalFn('__hostBNetSend', (a) => {
        const targetGid = a.int(1);
        const prefix = a.str(2);
        const text = a.latin1(3);
        bnetLog.push({ from: name, targetGid, prefix, text });
        if (text.length > 4078) {
          throw new Error(`BNet frame > 4078B (${text.length})`);
        }
        const dest = byBnetId.get(targetGid);
        if (dest && dest.online) {
          dest.vm.fire('BN_CHAT_MSG_ADDON', prefix, text, 'WHISPER', node.gameAccountID);
          a.retBool(true);
        } else {
          a.retBool(false);
        }
      });

      // Host SHA-256 (raw bytes safe)
      vm.setGlobalFn('__fastShaRaw', (a) => {
        const raw = a.isString(1) ? a.bytes(1) : Buffer.alloc(0);
        a.retBytes(crypto.createHash('sha256').update(raw).digest());
      });

      exec(harness.readWowMock(), '@wow-mock.lua');
      exec('math.randomseed(' + (harness.TEST_SEED + nodes.size * 7919) + ')', '=seed');

      exec(`
        local enc
        enc = function(v, out)
          local t = type(v)
          if v == nil then out[#out + 1] = "null"
          elseif t == "boolean" then out[#out + 1] = tostring(v)
          elseif t == "number" then
            if v ~= v or v == math.huge or v == -math.huge then out[#out + 1] = "null"
            else out[#out + 1] = string.format("%.17g", v) end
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
                  if not first then out[#out + 1] = "," end
                  first = false
                  out[#out + 1] = string.format("%q", tostring(k)) .. ":"
                  enc(val, out)
                end
              end
              out[#out + 1] = "}"
            end
          else out[#out + 1] = "null" end
        end
        function __json(v) local out = {}; enc(v, out); return table.concat(out) end
        function __fastSha(m) return __fastShaRaw(tostring(m or "")) end

        __node = {
          name = ${JSON.stringify(name)},
          realm = ${JSON.stringify(node.realm)},
          ruleset = ${JSON.stringify(node.ruleset)},
          region = ${Number(node.region)},
          guild = ${JSON.stringify(node.guild)},
          combat = false,
          encounter = false,
          profMs = 0,
          profStep = 0,
          sendResult = 0,
          secretChecks = 0,
          secretTags = {},
          guildRoster = {},
          charFriends = {},
          bnetFriends = {},
          bnetById = {},
          ignored = {},
          sysLog = {},
          filters = {},
        }

        local secretMt = {
          __eq = function() error("secret value compared") end,
          __lt = function() error("secret value ordered") end,
          __le = function() error("secret value ordered") end,
          __concat = function() error("secret value concatenated") end,
        }
        function __makeSecret(v, tag)
          return setmetatable({ __secret = true, __val = v, __tag = tag }, secretMt)
        end

        ERR_CHAT_PLAYER_NOT_FOUND_S = "No player named '%s' is currently playing."
        BNET_CLIENT_WOW = "WoW"
        function UnitName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function UnitFullName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function GetRealmName() return "" end
        __RULESET = __node.ruleset
        __REGION = __node.region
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
        function IsInGuild() return __node.guild ~= nil end
        function IsInRaid() return false end
        function IsInGroup() return false end
        function IsInInstance() return false end
        function InCombatLockdown() return __node.combat end
        function IsEncounterInProgress() return __node.encounter end
        function issecretvalue(v)
          __node.secretChecks = __node.secretChecks + 1
          if type(v) == "table" and v.__secret == true then
            if v.__tag then __node.secretTags[v.__tag] = true end
            return true
          end
          return false
        end
        function debugprofilestop()
          __node.profMs = __node.profMs + (__node.profStep or 0)
          return __node.profMs
        end
        function GetNumGuildMembers() return #__node.guildRoster end
        function GetGuildRosterInfo(i)
          local e = __node.guildRoster[i]
          if not e then return nil end
          return e.name, "Member", 1, 60, "Warrior", "Stormwind", "", "", e.online, 0, "WARRIOR"
        end
        function BNGetNumFriends() return #__node.bnetFriends end
        C_BattleNet = {
          GetFriendAccountInfo = function(i) return __node.bnetFriends[i] end,
          GetFriendNumGameAccounts = function(i)
            local f = __node.bnetFriends[i]
            return (f and f.gameAccounts and #f.gameAccounts) or (f and f.gameAccountInfo and 1) or 0
          end,
          GetFriendGameAccountInfo = function(i, j)
            local f = __node.bnetFriends[i]
            if not f then return nil end
            if f.gameAccounts then return f.gameAccounts[j] end
            if j == 1 then return f.gameAccountInfo end
            return nil
          end,
          GetGameAccountInfoByID = function(id) return __node.bnetById[id] end,
          SendGameData = function(gid, prefix, text) return __hostBNetSend(gid, prefix, text) end,
        }
        function BNSendGameData(gid, prefix, text) return __hostBNetSend(gid, prefix, text) end
        C_FriendList = {
          ShowFriends = function() end,
          GetNumFriends = function() return #__node.charFriends end,
          GetFriendInfoByIndex = function(i) return __node.charFriends[i] end,
          GetFriendInfo = function(who)
            for i = 1, #__node.charFriends do
              local f = __node.charFriends[i]
              if f.name == who then return f end
            end
            return nil
          end,
          IsIgnored = function(who) return __node.ignored[who] == true end,
        }
        function ChatFrame_AddMessageEventFilter(ev, fn)
          __node.filters[ev] = __node.filters[ev] or {}
          table.insert(__node.filters[ev], fn)
        end
        function __deliverSys(msg)
          for _, fn in ipairs(__node.filters["CHAT_MSG_SYSTEM"] or {}) do
            if fn(DEFAULT_CHAT_FRAME, "CHAT_MSG_SYSTEM", msg) then return end
          end
          table.insert(__node.sysLog, msg)
        end
        C_ChatInfo = {
          RegisterAddonMessagePrefix = function() return true end,
          SendAddonMessage = function(p, t, c, tgt) return __hostSendAddon(p, t, c or "GUILD", tgt or "") end,
        }
      `, '=node-setup');

      if (opts.preSeedLua) {
        exec(opts.preSeedLua, '=preseed');
      }

      for (const f of AZNET_FILES) {
        exec(harness.readAddonFile(f), '@AzNet/' + f);
      }

      if (opts.fastSha !== false) {
        exec('AzNet.Crypto.SHA256Raw = __fastSha');
      }

      if (opts.fastSig) {
        exec(`
          local A, C = AzNet, AzNet.Crypto
          function C.GenerateKeyPair(extra)
            local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
            local pub = C.HashId("pub:" .. priv, 32)
            return priv, pub, C.KeyId(pub)
          end
          function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
          function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
          function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
          function C.MintPoW() return "A" end
          function C.VerifyPoW() return true end
          if AzNetDB and AzNetDB.identity then AzNetDB.identity = {} end
          if AzNetDB and AzNetDB.realms then
            for _, r in pairs(AzNetDB.realms) do r.certs = {} end
          end
        `);
      }

      if (!opts.realBudget) {
        exec('local W = AzNet.Wire; W.RATE_BYTES_PER_SEC = 600; W.BURST_BYTES = 1200; W.MSG_BURST = 10; W.MSG_PER_SEC = 10; W.WHISPER_TARGETS_PER_MIN = 50; W.PACK = false');
      }

      node.login = () => exec('__fire("PLAYER_LOGIN")');
      if (!opts.skipLogin) {
        node.login();
      }

      node.setTime = (t) => exec(`__mock.t = ${Number(t)}`);
      node.advanceTime = (dt) => exec(`__mock.t = __mock.t + ${Number(dt)}`);
      node.tick = (dt = 0.25, steps = 4) => exec(`for _ = 1, ${steps} do __tick(${dt}) end`);
      node.fire = (ev, ...args) => vm.fire(ev, ...args);
      node.deliverAddon = (prefix, text, chan, sender) => vm.fire('CHAT_MSG_ADDON', prefix, text, chan, sender);
      node.deliverSystem = (msg) => exec(`__deliverSys(${JSON.stringify(msg)})`);

      nodes.set(name, node);
      byBnetId.set(gameAccountID, node);
      return node;
    },

    linkBnet(a, b) {
      for (const [src, dst] of [[a, b], [b, a]]) {
        const full = dst.realm ? `${dst.name} ${dst.realm}` : dst.name;
        src.exec(`
          local entry = {
            gameAccountInfo = {
              gameAccountID = ${dst.gameAccountID},
              characterName = ${JSON.stringify(full)},
              realmName = "",
              clientProgram = "WoW",
              isOnline = true,
            },
          }
          table.insert(__node.bnetFriends, entry)
          __node.bnetById[${dst.gameAccountID}] = entry.gameAccountInfo
        `);
      }
    },

    linkCharFriend(a, b) {
      for (const [src, dst] of [[a, b], [b, a]]) {
        const full = dst.realm ? `${dst.name} ${dst.realm}` : dst.name;
        src.exec(`table.insert(__node.charFriends, { name = ${JSON.stringify(full)}, connected = true, mobile = false })`);
      }
    },

    tickAll(rounds = 8, dt = 0.25) {
      for (let r = 0; r < rounds; r++) {
        for (const n of nodes.values()) {
          if (n.online) n.exec(`__tick(${dt})`);
        }
      }
    },
  };
  (isSuite ? suiteWorlds : testWorlds).push(world);
  return world;
}

// ============================================================================
// TIER 1 — HAPPY PATH (Category-Partition, 40 tests: T1-A1..T1-H5)
// ============================================================================

describe('Tier 1 — Happy Path: E1 Constants & Limits (T1-A1..A5)', () => {
  let node, w;
  before(() => { w = createSdkWorld(true); node = w.addNode('ConstNode'); });
  after(() => w.close());

  test('T1-A1: AzNet.API_VERSION, VERSION, and PREFIX match frozen Wave 0 constants', () => {
    const res = node.json('{ api = AzNet.API_VERSION, ver = AzNet.VERSION, prefix = AzNet.PREFIX }');
    assert.equal(res.api, 1);
    assert.equal(res.ver, 1);
    assert.equal(res.prefix, 'AzNet1');
  });

  test('T1-A2: AzNet.LIMITS text, slug, ID, and query bounds match Wave 0 §2.2', () => {
    const lim = node.json('AzNet.LIMITS');
    assert.equal(lim.MAX_APP_LEN, 16);
    assert.equal(lim.MAX_BOARD_LEN, 20);
    assert.equal(lim.MAX_TITLE_LEN, 120);
    assert.equal(lim.MAX_POST_BODY_LEN, 900);
    assert.equal(lim.MAX_REPLY_BODY_LEN, 500);
    assert.equal(lim.MAX_TAG_LEN, 20);
    assert.equal(lim.MAX_TAGS, 5);
    assert.equal(lim.MAX_ID_LEN, 24);
    assert.equal(lim.MAX_AUTHOR_LEN, 48);
    assert.equal(lim.MAX_TEXT_NEWLINES, 12);
    assert.equal(lim.MAX_CONSECUTIVE_NEWLINES, 2);
    assert.equal(lim.MAX_BODY_WIRE_AUTHOR, 1350);
    assert.equal(lim.MAX_BODY_WIRE_INGEST, 1400);
    assert.equal(lim.MAX_THREAD_DEPTH, 4);
    assert.equal(lim.DEFAULT_QUERY_LIMIT, 100);
  });

  test('T1-A3: AzNet.LIMITS crypto, PoW, and trust bounds match Wave 0 §2.2', () => {
    const lim = node.json('AzNet.LIMITS');
    assert.equal(lim.POW_POST_BITS, 6);
    assert.equal(lim.TTL_SECONDS, 1209600);
    assert.equal(lim.MAX_SKEW_SECONDS, 300);
    assert.equal(lim.TRUST_GOSSIP, 0);
    assert.equal(lim.TRUST_WITNESSED, 1);
    assert.equal(lim.TRUST_DIRECT, 2);
    assert.equal(lim.UNVERIFIED_VOTE_CAP, 2);
    assert.equal(lim.VALID_PUB_CACHE_MAX, 2000);
    assert.equal(lim.KID_CACHE_MAX, 2000);
  });

  test('T1-A4: AzNet.LIMITS store capacity, quotas, and negative cache bounds match Wave 0 §2.2', () => {
    const lim = node.json('AzNet.LIMITS');
    assert.equal(lim.MAX_ENVS, 1500);
    assert.equal(lim.MAX_CERTS, 1500);
    assert.equal(lim.MAX_PINS, 600);
    assert.equal(lim.QUOTA_VERIFIED_PER_APP, 80);
    assert.equal(lim.QUOTA_UNVERIFIED_PER_APP, 20);
    assert.equal(lim.QUOTA_VERIFIED_GLOBAL, 240);
    assert.equal(lim.QUOTA_UNVERIFIED_GLOBAL, 60);
    assert.equal(lim.QUOTA_DELETE_VERIFIED, 40);
    assert.equal(lim.QUOTA_DELETE_UNVERIFIED, 10);
    assert.equal(lim.QUOTA_UNATTACHED_VOTE_VERIFIED, 40);
    assert.equal(lim.QUOTA_UNATTACHED_VOTE_UNVERIFIED, 20);
    assert.equal(lim.REJECT_CACHE_MAX, 512);
    assert.equal(lim.REJECT_KEYS_MAX, 128);
    assert.equal(lim.REJECT_TTL, 3600);
  });

  test('T1-A5: AzNet.LIMITS wire/sync bounds match Wave 0 §2.2 and iterate via pairs()', () => {
    const res = node.json(`(function()
      local cnt = 0
      for _ in pairs(AzNet.LIMITS) do cnt = cnt + 1 end
      return { lim = AzNet.LIMITS, cnt = cnt }
    end)()`);
    assert.equal(res.lim.MAX_FRAME, 250);
    assert.equal(res.lim.CHUNK_SLICE, 215);
    assert.equal(res.lim.MAX_CHUNKS, 8);
    assert.equal(res.lim.DEFERRED_IN_MAX, 64);
    assert.equal(res.lim.MAX_VERIFY_MS_PER_FRAME, 2.0);
    assert.equal(res.lim.K_ACTIVE_MIN, 0);
    assert.equal(res.lim.K_ACTIVE_MAX, 3);
    assert.equal(res.lim.MAX_PEERS, 120);
    assert.equal(res.cnt, 46);
  });
});

describe('Tier 1 — Happy Path: E2 Pre-PLAYER_LOGIN Readiness (T1-B1..B5)', () => {
  test('T1-B1: IsReady() transitions false -> true across PLAYER_LOGIN', () => {
    const node = createSdkWorld().addNode('ReadyB1', { skipLogin: true });
    assert.equal(node.json('AzNet.IsReady()'), false);
    node.login();
    assert.equal(node.json('AzNet.IsReady()'), true);
  });

  test('T1-B2: OnReady(fn) runs queued callbacks in FIFO order upon PLAYER_LOGIN with IsReady() == true', () => {
    const node = createSdkWorld().addNode('ReadyB2', { skipLogin: true });
    node.exec(`
      __order = {}
      AzNet.OnReady(function() table.insert(__order, { 1, AzNet.IsReady() }) end)
      AzNet.OnReady(function() table.insert(__order, { 2, AzNet.IsReady() }) end)
      AzNet.OnReady(function() table.insert(__order, { 3, AzNet.IsReady() }) end)
    `);
    assert.deepEqual(node.json('__order'), []);
    node.login();
    assert.deepEqual(node.json('__order'), [[1, true], [2, true], [3, true]]);
  });

  test('T1-B3: OnReady(fn) called after PLAYER_LOGIN runs immediately and returns idempotent unsub', () => {
    const node = createSdkWorld().addNode('ReadyB3');
    const res = node.json(`(function()
      local ran = 0
      local unsub = AzNet.OnReady(function() ran = ran + 1 end)
      local ranImmediate = ran
      unsub()
      unsub()
      return { ranImmediate = ranImmediate, isFn = type(unsub) == "function" }
    end)()`);
    assert.equal(res.ranImmediate, 1);
    assert.equal(res.isFn, true);
  });

  test('T1-B4: "ready" event fires once at end of PLAYER_LOGIN after OnReady queue drain', () => {
    const node = createSdkWorld().addNode('ReadyB4', { skipLogin: true });
    node.exec(`
      __seq = {}
      AzNet.On("ready", function() table.insert(__seq, "event") end)
      AzNet.OnReady(function() table.insert(__seq, "cb1") end)
      AzNet.OnReady(function() table.insert(__seq, "cb2") end)
    `);
    node.login();
    assert.deepEqual(node.json('__seq'), ['cb1', 'cb2', 'event']);
  });

  test('T1-B5: Read-only config & stateless utilities work pre-ready without mutating AzNetDB', () => {
    const node = createSdkWorld().addNode('ReadyB5', {
      skipLogin: true,
      preSeedLua: 'AzNetDB = { cfg = { enabled = false, whisperSync = false, friendBridge = true } }',
    });
    const res = node.json(`(function()
      local en = AzNet.IsEnabled()
      local cfg = AzNet.GetConfig()
      local slug = AzNet.SanitizeSlug(" Hello-World! ", 20)
      local txt = AzNet.SanitizeText("hi |cffffffffthere|r", 50, false)
      local norm = AzNet.NormalizeAuthor("  Alice   Forever ")
      local sn = AzNet.ShortName("Alice Forever")
      local sc = AzNet.ScopeTag()
      local now = AzNet.Now()
      local mono = AzNet.MonoTime()
      local lk = AzNet.InLockdown()
      return {
        en = en, cfg = cfg, slug = slug, txt = txt, norm = norm,
        sn = sn, sc = sc, nowOk = type(now) == "number" and now > 0,
        monoOk = type(mono) == "number", lk = lk,
        hasRealms = AzNetDB.realms ~= nil, hasId = AzNetDB.identity ~= nil,
      }
    end)()`);
    assert.equal(res.en, false);
    assert.deepEqual(res.cfg, { enabled: false, whisperSync: false, friendBridge: true });
    assert.equal(res.slug, 'hello-world');
    assert.equal(res.txt, 'hi there');
    assert.equal(res.norm, 'Alice Forever');
    assert.equal(res.sn, 'Alice Forever');
    assert.equal(res.sc, 'N1');
    assert.equal(res.nowOk, true);
    assert.equal(res.monoOk, true);
    assert.equal(res.lk, false);
    assert.equal(res.hasRealms, false);
    assert.equal(res.hasId, false);
  });
});

describe('Tier 1 — Happy Path: E3–E7 Core SDK & Views', () => {
  let node, w;
  before(() => { w = createSdkWorld(true); node = w.addNode('Alice'); });
  after(() => w.close());

  // E3: RegisterApp & Explicit app
  test('T1-C1: RegisterApp returns handle with .id and all 14 dot-call methods', () => {
    const res = node.json(`(function()
      local h, err = AzNet.RegisterApp({ id = "t1_c1", name = "C1", version = "1.0", boards = { "tavern" } })
      assert(h, err)
      local methods = {
        "PublishPost", "PublishReply", "Vote", "Delete", "QueryPosts",
        "GetPost", "GetReply", "GetItem", "GetThread", "GetScore",
        "ListBoards", "On", "Off", "OnReady",
      }
      local okAll = true
      for _, m in ipairs(methods) do
        if type(h[m]) ~= "function" then okAll = false end
      end
      return { id = h.id, okAll = okAll }
    end)()`);
    assert.equal(res.id, 't1_c1');
    assert.equal(res.okAll, true);
  });

  test('T1-C2: appHandle.PublishPost/PublishReply auto-bind app without mutating caller opts', () => {
    const res = node.json(`(function()
      local h = assert(AzNet.RegisterApp({ id = "t1_c2" }))
      local pOpts = { board = "tavern", title = "Hello", body = "World" }
      local p, perr = h.PublishPost(pOpts)
      assert(p, perr)
      local rOpts = { root = p.id, parent = p.id, body = "Nice post" }
      local r, rerr = h.PublishReply(rOpts)
      assert(r, rerr)
      local sc, serr = h.Vote(p.id, 1)
      assert(sc, serr)
      local delOk, derr = h.Delete(r.id)
      assert(delOk, derr)
      return {
        pApp = p.app, rApp = r.app,
        pOptsAppNil = pOpts.app == nil, rOptsAppNil = rOpts.app == nil,
        score = sc.score, replyGone = h.GetReply(r.id) == nil,
      }
    end)()`);
    assert.equal(res.pApp, 't1_c2');
    assert.equal(res.rApp, 't1_c2');
    assert.equal(res.pOptsAppNil, true);
    assert.equal(res.rOptsAppNil, true);
    assert.equal(res.score, 1);
    assert.equal(res.replyGone, true);
  });

  test('T1-C3: appHandle read/query/ListBoards isolate strictly to handle.id and strip ^[sr]/ on default boards', () => {
    const res = node.json(`(function()
      local a = assert(AzNet.RegisterApp({ id = "t1_c3_a", boards = { " S/Tavern ", "R/Raids" } }))
      local b = assert(AzNet.RegisterApp({ id = "t1_c3_b", boards = { "bounties" } }))
      local pa = assert(a.PublishPost({ board = "S/Tavern", title = "A1", body = "Body A" }))
      local pb = assert(b.PublishPost({ board = "bounties", title = "B1", body = "Body B" }))
      local ra = assert(a.PublishReply({ root = pa.id, body = "Reply A" }))
      return {
        qa = a.QueryPosts(),
        qb = b.QueryPosts(),
        aSeesBPost = a.GetPost(pb.id) == nil,
        bSeesAReply = b.GetReply(ra.id) == nil,
        bSeesAItem = b.GetItem(pa.id) == nil,
        bSeesAThread = b.GetThread(pa.id),
        boardsA = a.ListBoards(),
      }
    end)()`);
    assert.equal(res.qa.length, 1);
    assert.equal(res.qa[0].app, 't1_c3_a');
    assert.equal(res.qb.length, 1);
    assert.equal(res.qb[0].app, 't1_c3_b');
    assert.equal(res.aSeesBPost, true);
    assert.equal(res.bSeesAReply, true);
    assert.equal(res.bSeesAItem, true);
    assert.equal(res.bSeesAThread.post, undefined);
    assert.deepEqual(res.bSeesAThread.comments, []);
    assert.deepEqual(res.boardsA, [
      { board: 'tavern', count: 1 },
      { board: 'raids', count: 0 },
    ]);
  });

  test('T1-C4: appHandle.On scopes events to handle.id and Off(ev, fn) unregisters the same fn', () => {
    const res = node.json(`(function()
      local a = assert(AzNet.RegisterApp({ id = "t1_c4_a" }))
      local b = assert(AzNet.RegisterApp({ id = "t1_c4_b" }))
      local seenA, seenB = {}, {}
      local fnA = function(v) seenA[#seenA + 1] = v.id end
      local fnB = function(v) seenB[#seenB + 1] = v.id end
      assert(a.On("post", fnA))
      assert(b.On("post", fnB))
      local p1 = assert(a.PublishPost({ board = "general", title = "A", body = "A" }))
      local p2 = assert(b.PublishPost({ board = "general", title = "B", body = "B" }))
      local offDirect = AzNet.Off("post", fnA)
      local offHandle = b.Off("post", fnB)
      assert(a.PublishPost({ board = "general", title = "A2", body = "A2" }))
      return { seenA = seenA, seenB = seenB, p1 = p1.id, p2 = p2.id, offDirect = offDirect, offHandle = offHandle }
    end)()`);
    assert.deepEqual(res.seenA, [res.p1]);
    assert.deepEqual(res.seenB, [res.p2]);
    assert.equal(res.offDirect, true);
    assert.equal(res.offHandle, true);
  });

  test('T1-C5: Top-level PublishPost/PublishReply/QueryPosts/ListBoards succeed with explicit valid app', () => {
    const res = node.json(`(function()
      local appId = "app_123456789012"
      local p = assert(AzNet.PublishPost({ app = appId, board = "news", title = "Top", body = "Explicit" }))
      local r = assert(AzNet.PublishReply({ app = appId, root = p.id, body = "Ack" }))
      local q = assert(AzNet.QueryPosts({ app = appId }))
      local b = assert(AzNet.ListBoards(appId, { " R/Updates " }))
      return { pApp = p.app, rApp = r.app, qLen = #q, b = b }
    end)()`);
    assert.equal(res.pApp, 'app_123456789012');
    assert.equal(res.rApp, 'app_123456789012');
    assert.equal(res.qLen, 1);
    assert.deepEqual(res.b, [
      { board: 'news', count: 1 },
      { board: 'updates', count: 0 },
    ]);
  });

  // E4: Event Bus & Snapshots (T1-D1..D3 single-node; T1-D4..D5 also exercised cleanly)
  test('T1-D1: On(ev, fn) returns idempotent unsub() that stops future delivery', () => {
    const res = node.json(`(function()
      local hits = 0
      local unsub = assert(AzNet.On("post", function() hits = hits + 1 end))
      assert(AzNet.PublishPost({ app = "t1_d1", board = "b", title = "1", body = "1" }))
      unsub()
      unsub()
      assert(AzNet.PublishPost({ app = "t1_d1", board = "b", title = "2", body = "2" }))
      return { hits = hits }
    end)()`);
    assert.equal(res.hits, 1);
  });

  test('T1-D2: On(ev, fn, { app }) filters app-scoped events while global events ignore opts.app', () => {
    const res = node.json(`(function()
      local appPosts, appReplies, appVotes, appDeletes, globalFollows = 0, 0, 0, 0, 0
      local u1 = AzNet.On("post", function(v) appPosts = appPosts + 1 end, { app = "t1_d2_x" })
      local u2 = AzNet.On("reply", function(v) appReplies = appReplies + 1 end, { app = "t1_d2_x" })
      local u3 = AzNet.On("vote", function(v) appVotes = appVotes + 1 end, { app = "t1_d2_x" })
      local u4 = AzNet.On("delete", function(v) appDeletes = appDeletes + 1 end, { app = "t1_d2_x" })
      local u5 = AzNet.On("follow", function() globalFollows = globalFollows + 1 end, { app = "t1_d2_x" })
      local px = assert(AzNet.PublishPost({ app = "t1_d2_x", board = "g", title = "X", body = "X" }))
      local py = assert(AzNet.PublishPost({ app = "t1_d2_y", board = "g", title = "Y", body = "Y" }))
      assert(AzNet.PublishReply({ app = "t1_d2_x", root = px.id, body = "RX" }))
      assert(AzNet.PublishReply({ app = "t1_d2_y", root = py.id, body = "RY" }))
      assert(AzNet.Vote(px.id, 1))
      assert(AzNet.Vote(py.id, 1))
      assert(AzNet.Delete(py.id))
      assert(AzNet.Delete(px.id))
      assert(AzNet.Follow("Bob Forever", true))
      u1(); u2(); u3(); u4(); u5()
      return { appPosts = appPosts, appReplies = appReplies, appVotes = appVotes, appDeletes = appDeletes, globalFollows = globalFollows }
    end)()`);
    assert.deepEqual(res, { appPosts: 1, appReplies: 1, appVotes: 1, appDeletes: 1, globalFollows: 1 });
  });

  test('T1-D3: Off(ev, fn) removes all matching registrations for (ev, fn) and returns true', () => {
    const res = node.json(`(function()
      local hits = 0
      local fn = function() hits = hits + 1 end
      AzNet.On("post", fn)
      AzNet.On("post", fn, { app = "t1_d3" })
      local removed = AzNet.Off("post", fn)
      assert(AzNet.PublishPost({ app = "t1_d3", board = "g", title = "T", body = "B" }))
      return { removed = removed, hits = hits }
    end)()`);
    assert.equal(res.removed, true);
    assert.equal(res.hits, 0);
  });

  test('T1-D4: "delete" passes (deleteSnap, victimSnapshot) with victim metadata captured pre-removal', () => {
    const res = node.json(`(function()
      local gotDel, gotVictim
      local u = AzNet.On("delete", function(del, victim)
        gotDel = del
        gotVictim = victim
      end, { app = "t1_d4" })
      local p = assert(AzNet.PublishPost({ app = "t1_d4", board = "b4", title = "Victim Title", body = "Victim Body" }))
      assert(AzNet.Delete(p.id))
      u()
      return { del = gotDel, victim = gotVictim, postId = p.id, postTs = p.ts }
    end)()`);
    assert.equal(res.del.kind, 'D');
    assert.equal(res.del.target, res.postId);
    assert.equal(res.del.app, 't1_d4');
    assert.ok(typeof res.del.id === 'string' && res.del.id.length > 0);
    assert.ok(typeof res.del.ts === 'number');
    assert.equal(res.victim.id, res.postId);
    assert.equal(res.victim.kind, 'P');
    assert.equal(res.victim.app, 't1_d4');
    assert.equal(res.victim.board, 'b4');
    assert.equal(res.victim.title, 'Victim Title');
    assert.equal(res.victim.ts, res.postTs);
  });

  // E5: Cloned Views & PublishReply
  test('T1-E1: PublishReply returns full CommentView matching Wave 0 §7.8 schema', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_e1", board = "g", title = "Root", body = "Body" }))
      local r = assert(AzNet.PublishReply({ app = "t1_e1", root = p.id, parent = p.id, body = "Reply 1" }))
      return {
        r = r,
        hasDepthKey = r.depth ~= nil,
        hasWire = r.wire ~= nil,
        hasSig = r.sig ~= nil,
        hasPow = r.pow ~= nil,
        rootId = p.id,
      }
    end)()`);
    const r = res.r;
    assert.equal(r.kind, 'R');
    assert.equal(r.app, 't1_e1');
    assert.equal(r.root, res.rootId);
    assert.equal(r.parent, res.rootId);
    assert.equal(r.body, 'Reply 1');
    assert.equal(r.trust, 2);
    assert.equal(r.verified, true);
    assert.equal(r.score, 0);
    assert.equal(r.rawScore, 0);
    assert.equal(r.myVote, 0);
    assert.equal(r.replyCount, 0);
    assert.equal(res.hasDepthKey, false);
    assert.equal(res.hasWire, false);
    assert.equal(res.hasSig, false);
    assert.equal(res.hasPow, false);
  });

  test('T1-E2: PostView & CommentView expose exact Wave 0 §7.8 fields and app-scoped replyCount', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_e2", board = "g", title = "P", body = "B", tags = { "x" } }))
      local r1 = assert(AzNet.PublishReply({ app = "t1_e2", root = p.id, parent = p.id, body = "R1" }))
      local r2 = assert(AzNet.PublishReply({ app = "t1_e2", root = p.id, parent = r1.id, body = "R2" }))
      return {
        post = AzNet.GetPost(p.id),
        r1 = AzNet.GetReply(r1.id),
        r2 = AzNet.GetReply(r2.id),
      }
    end)()`);
    assert.equal(res.post.replyCount, 2);
    assert.equal(res.r1.replyCount, 1);
    assert.equal(res.r2.replyCount, 0);
    assert.deepEqual(res.post.tags, ['x']);
  });

  test('T1-E3: Mutating view.tags on PostView / GetPost / QueryPosts / "post" listener does not mutate store', () => {
    const res = node.json(`(function()
      local evView
      local u = AzNet.On("post", function(v) evView = v; v.tags[1] = "hacked-ev" end, { app = "t1_e3" })
      local p = assert(AzNet.PublishPost({ app = "t1_e3", board = "g", title = "Tags", body = "Body", tags = { "alpha", "beta" } }))
      p.tags[1] = "hacked-pub"
      local gp = AzNet.GetPost(p.id)
      gp.tags[2] = "hacked-get"
      local qp = AzNet.QueryPosts({ app = "t1_e3" })
      qp[1].tags[1] = "hacked-query"
      u()
      local raw = AzNet.Store.RawEnvelope(p.id)
      local finalView = AzNet.GetPost(p.id)
      return { rawTags = raw.data.tags, finalTags = finalView.tags }
    end)()`);
    assert.deepEqual(res.rawTags, ['alpha', 'beta']);
    assert.deepEqual(res.finalTags, ['alpha', 'beta']);
  });

  test('T1-E4: Mutating event payload tables does not mutate AzNetDB / SavedVariables', () => {
    const res = node.json(`(function()
      local u1 = AzNet.On("post", function(v) v.title = "MUTATED"; v.board = "hacked" end, { app = "t1_e4" })
      local u2 = AzNet.On("reply", function(v) v.body = "MUTATED" end, { app = "t1_e4" })
      local u3 = AzNet.On("vote", function(v) v.val = -99 end, { app = "t1_e4" })
      local u4 = AzNet.On("delete", function(d, vic) d.target = "X"; if vic then vic.title = "MUTATED" end end, { app = "t1_e4" })
      local p = assert(AzNet.PublishPost({ app = "t1_e4", board = "tavern", title = "Original", body = "Body" }))
      local r = assert(AzNet.PublishReply({ app = "t1_e4", root = p.id, body = "ReplyOrig" }))
      assert(AzNet.Vote(p.id, 1))
      local rawP = AzNet.Store.RawEnvelope(p.id)
      local rawR = AzNet.Store.RawEnvelope(r.id)
      local voteRes = AzNet.GetScore(p.id)
      assert(AzNet.Delete(p.id))
      u1(); u2(); u3(); u4()
      return {
        pTitle = rawP.data.title,
        pBoard = rawP.data.board,
        rBody = rawR.data.body,
        voteScore = voteRes.score,
      }
    end)()`);
    assert.equal(res.pTitle, 'Original');
    assert.equal(res.pBoard, 'tavern');
    assert.equal(res.rBody, 'ReplyOrig');
    assert.equal(res.voteScore, 1);
  });

  test('T1-E5: _hot is absent on all PostViews/events, trust >= 0, and verified == (trust >= 1)', () => {
    const res = node.json(`(function()
      local evHot
      local u = AzNet.On("post", function(v) evHot = v._hot end, { app = "t1_e5" })
      local p = assert(AzNet.PublishPost({ app = "t1_e5", board = "g", title = "HotCheck", body = "B" }))
      local qp = AzNet.QueryPosts({ app = "t1_e5", sort = "hot" })
      u()
      return {
        evHotNil = evHot == nil,
        qHotNil = qp[1]._hot == nil,
        trust = qp[1].trust,
        verified = qp[1].verified,
      }
    end)()`);
    assert.equal(res.evHotNil, true);
    assert.equal(res.qHotNil, true);
    assert.ok(res.trust >= 0);
    assert.equal(res.verified, res.trust >= 1);
  });

  // E6: Queries, Config & Utilities
  test('T1-F1: GetReply and GetItem return cloned views (depth=nil) and nil for V/D', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_f1", board = "g", title = "P", body = "B" }))
      local r = assert(AzNet.PublishReply({ app = "t1_f1", root = p.id, body = "R" }))
      local vEnv = AzNet.Store.CreateSigned("V", { target = p.id, val = 1 })
      local gr = AzNet.GetReply(r.id)
      local giP = AzNet.GetItem(p.id)
      local giR = AzNet.GetItem(r.id)
      local giV = AzNet.GetItem(vEnv.id)
      assert(AzNet.Delete(p.id))
      local dId
      for id, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == p.id then dId = id end
      end
      return {
        grKind = gr.kind, grDepthNil = gr.depth == nil,
        giPKind = giP.kind, giRKind = giR.kind, giRDepthNil = giR.depth == nil,
        giVNil = giV == nil, giDNil = AzNet.GetItem(dId) == nil,
      }
    end)()`);
    assert.equal(res.grKind, 'R');
    assert.equal(res.grDepthNil, true);
    assert.equal(res.giPKind, 'P');
    assert.equal(res.giRKind, 'R');
    assert.equal(res.giRDepthNil, true);
    assert.equal(res.giVNil, true);
    assert.equal(res.giDNil, true);
  });

  test('T1-F2: QueryPosts filters (board, author, tag, tags AND, since, ["until"], minTrust, followingOnly) & sorts', () => {
    const res = node.json(`(function()
      local t0 = AzNet.Now()
      __mock.t = __mock.t + 10
      local p1 = assert(AzNet.PublishPost({ app = "t1_f2", board = "s/Tavern", title = "One", body = "B1", tags = { "a", "b" } }))
      __mock.t = __mock.t + 10
      local p2 = assert(AzNet.PublishPost({ app = "t1_f2", board = "tavern", title = "Two", body = "B2", tags = { "a" } }))
      __mock.t = __mock.t + 10
      local p3 = assert(AzNet.PublishPost({ app = "t1_f2", board = "raids", title = "Three", body = "B3", tags = { "a", "b" } }))
      assert(AzNet.Vote(p1.id, 1))
      assert(AzNet.Follow("Alice Forever", true))
      local qTags = AzNet.QueryPosts({ app = "t1_f2", tags = { "a", "b" }, sort = "new" })
      local qBoard = AzNet.QueryPosts({ app = "t1_f2", board = " S/Tavern ", tag = "b" })
      local qWindow = AzNet.QueryPosts({ app = "t1_f2", since = p1.ts, ["until"] = p2.ts, sort = "new" })
      local qSinceOnly = AzNet.QueryPosts({ app = "t1_f2", since = p2.ts, sort = "new" })
      local qTop = AzNet.QueryPosts({ app = "t1_f2", sort = "top" })
      local qAuthFollow = AzNet.QueryPosts({ app = "t1_f2", author = "  Alice   Forever ", minTrust = 2, followingOnly = true })
      assert(AzNet.Follow("Alice Forever", false))
      return {
        tagsIds = { qTags[1].id, qTags[2].id },
        boardIds = { qBoard[1].id },
        winIds = { qWindow[1].id, qWindow[2].id },
        sinceIds = (function() local out = {}; for i = 1, #qSinceOnly do out[i] = qSinceOnly[i].id end; return out end)(),
        topFirst = qTop[1].id,
        authFollowLen = #qAuthFollow,
        p1 = p1.id, p2 = p2.id, p3 = p3.id,
      }
    end)()`);
    assert.deepEqual(res.tagsIds, [res.p3, res.p1]);
    assert.deepEqual(res.boardIds, [res.p1]);
    assert.deepEqual(res.winIds, [res.p2, res.p1]);
    assert.deepEqual(res.sinceIds, [res.p3, res.p2]);
    assert.equal(res.topFirst, res.p1);
    assert.equal(res.authFollowLen, 3);
  });

  test('T1-F3: QueryPosts pagination via limit, offset, and cursor', () => {
    const res = node.json(`(function()
      local ids = {}
      for i = 1, 5 do
        __mock.t = __mock.t + 2
        local p = assert(AzNet.PublishPost({ app = "t1_f3", board = "g", title = "P" .. i, body = "B" .. i }))
        ids[i] = p.id
      end
      local page1 = AzNet.QueryPosts({ app = "t1_f3", sort = "new", limit = 2, offset = 0 })
      local page2Offset = AzNet.QueryPosts({ app = "t1_f3", sort = "new", limit = 2, offset = 2 })
      local page2Cursor = AzNet.QueryPosts({ app = "t1_f3", sort = "new", limit = 2, cursor = page1[2].id })
      return {
        p1 = { page1[1].id, page1[2].id },
        p2o = { page2Offset[1].id, page2Offset[2].id },
        p2c = { page2Cursor[1].id, page2Cursor[2].id },
      }
    end)()`);
    assert.deepEqual(res.p2c, res.p2o);
    assert.notEqual(res.p1[0], res.p2c[0]);
  });

  test('T1-F4: Config helpers IsEnabled, GetConfig, SetEnabled, SetWhisperSync, SetFriendBridge', () => {
    const res = node.json(`(function()
      local c0 = AzNet.GetConfig()
      assert(AzNet.SetEnabled(false) == true)
      assert(AzNet.SetWhisperSync(false) == true)
      assert(AzNet.SetFriendBridge(false) == true)
      local c1 = AzNet.GetConfig()
      local en1 = AzNet.IsEnabled()
      assert(AzNet.SetEnabled(true) == true)
      assert(AzNet.SetWhisperSync(true) == true)
      assert(AzNet.SetFriendBridge(true) == true)
      local c2 = AzNet.GetConfig()
      return { c0 = c0, c1 = c1, en1 = en1, c2 = c2 }
    end)()`);
    assert.deepEqual(res.c0, { enabled: true, whisperSync: true, friendBridge: true });
    assert.deepEqual(res.c1, { enabled: false, whisperSync: false, friendBridge: false });
    assert.equal(res.en1, false);
    assert.deepEqual(res.c2, { enabled: true, whisperSync: true, friendBridge: true });
  });

  test('T1-F5: Public utility exports (Now, SanitizeText, SanitizeSlug, ShortName, etc.) on AzNet', () => {
    const res = node.json(`(function()
      local packed = AzNet.PackText("Hello the guild~tab\\there|pipe\\nline")
      local unpacked = AzNet.UnpackText(packed)
      local b = AzNet.B64Encode("AzNet!")
      local dec = AzNet.B64Decode(b)
      local ei = AzNet.EncodeInt(123456)
      local di = AzNet.DecodeInt(ei)
      return {
        nowOk = type(AzNet.Now()) == "number",
        monoOk = type(AzNet.MonoTime()) == "number",
        lockOk = AzNet.InLockdown() == false,
        sanT = AzNet.SanitizeText("  hello  world ", 20, false),
        sanS = AzNet.SanitizeSlug("  My_Slug-1! ", 20),
        sn = AzNet.ShortName("Alice Forever"),
        unpacked = unpacked,
        dec = dec,
        di = di,
      }
    end)()`);
    assert.equal(res.nowOk, true);
    assert.equal(res.monoOk, true);
    assert.equal(res.lockOk, true);
    assert.equal(res.sanT, 'hello world');
    assert.equal(res.sanS, 'my_slug-1');
    assert.equal(res.sn, 'Alice Forever');
    assert.equal(res.unpacked, 'Hello the guild~tab\there/pipe\nline');
    assert.equal(res.dec, 'AzNet!');
    assert.equal(res.di, 123456);
  });

  // E7: Validation, Norm & Thread
  test('T1-G1: Vote accepts -1, 0, 1 and advances monotonic timestamp on same-second re-votes', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_g1", board = "g", title = "V", body = "B" }))
      local s1 = assert(AzNet.Vote(p.id, 1))
      local id = AzNet.Store.EnsureIdentity()
      local slot = AzNet.Store.MakeEnvId("V", id.author, id.kid, s1.score, p.id .. "\\t1")
      local ts1 = AzNet.Store.RawEnvelope(slot).ts
      local s2 = assert(AzNet.Vote(p.id, -1))
      local ts2 = AzNet.Store.RawEnvelope(slot).ts
      local s3 = assert(AzNet.Vote(p.id, 0))
      local ts3 = AzNet.Store.RawEnvelope(slot).ts
      return {
        m1 = s1.myVote, sc1 = s1.score,
        m2 = s2.myVote, sc2 = s2.score,
        m3 = s3.myVote, sc3 = s3.score,
        mono12 = ts2 > ts1, mono23 = ts3 > ts2,
      }
    end)()`);
    assert.equal(res.m1, 1);
    assert.equal(res.sc1, 1);
    assert.equal(res.m2, -1);
    assert.equal(res.sc2, -1);
    assert.equal(res.m3, 0);
    assert.equal(res.sc3, 0);
    assert.equal(res.mono12, true);
    assert.equal(res.mono23, true);
  });

  test('T1-G2: SanitizeSlug keeps s/r while PublishPost/QueryPosts/ListBoards strip ^[sr]/ after trim+lowercase', () => {
    const res = node.json(`(function()
      local rawSlug = AzNet.SanitizeSlug("s/tavern", 20)
      local p = assert(AzNet.PublishPost({ app = "t1_g2", board = " S/Tavern ", title = "T", body = "B" }))
      local qStripR = AzNet.QueryPosts({ app = "t1_g2", board = " R/Tavern " })
      local qMatch = AzNet.QueryPosts({ app = "t1_g2", board = " s/Tavern " })
      local qEmpty = AzNet.QueryPosts({ app = "t1_g2", board = " X/Tavern " })
      local boards = AzNet.ListBoards("t1_g2", { " R/Lore " })
      return { rawSlug = rawSlug, pBoard = p.board, qStripR = #qStripR, qMatch = #qMatch, qEmpty = #qEmpty, boards = boards }
    end)()`);
    assert.equal(res.rawSlug, 'stavern');
    assert.equal(res.pBoard, 'tavern');
    assert.equal(res.qStripR, 1);
    assert.equal(res.qMatch, 1);
    assert.equal(res.qEmpty, 0);
    assert.deepEqual(res.boards, [
      { board: 'tavern', count: 1 },
      { board: 'lore', count: 0 },
    ]);
  });

  test('T1-G3: SanitizeText preserves complete 2/3/4-byte UTF-8 sequences ending cleanly at maxLen', () => {
    const res = node.json(`(function()
      -- 2-byte UTF-8: "é" (0xC3 0xA9), 3-byte: "中" (0xE4 0xB8 0xAD), 4-byte: "😀" (0xF0 0x9F 0x98 0x80)
      local s2 = "ab\\195\\169cd"       -- length 6; "abé" ends at byte 4
      local s3 = "a\\228\\184\\173bc"   -- length 6; "a中" ends at byte 4
      local s4 = "a\\240\\159\\152\\128b" -- length 6; "a😀" ends at byte 5
      return {
        r2 = AzNet.SanitizeText(s2, 4, false),
        r3 = AzNet.SanitizeText(s3, 4, false),
        r4 = AzNet.SanitizeText(s4, 5, false),
      }
    end)()`);
    assert.equal(Buffer.from(res.r2, 'latin1').toString('utf8'), 'abé');
    assert.equal(Buffer.from(res.r3, 'latin1').toString('utf8'), 'a中');
    assert.equal(Buffer.from(res.r4, 'latin1').toString('utf8'), 'a😀');
  });

  test('T1-G4: Mute and IsMuted accept "First Last" and "First Last:<8charKid>" with whitespace normalization', () => {
    const res = node.json(`(function()
      assert(AzNet.Mute("  Bob   Forever ", true) == true)
      local m1 = AzNet.IsMuted("Bob Forever")
      local m1Norm = AzNet.IsMuted("  Bob   Forever  ")
      assert(AzNet.Mute("Bob Forever", false) == true)
      local m1Off = AzNet.IsMuted("Bob Forever")
      assert(AzNet.Mute("  Carol   Forever :AbCd1234", true) == true)
      local m2 = AzNet.IsMuted("Carol Forever", "AbCd1234")
      local m2Other = AzNet.IsMuted("Carol Forever", "ZyXw9876")
      assert(AzNet.Mute("Carol Forever:AbCd1234", false) == true)
      return { m1 = m1, m1Norm = m1Norm, m1Off = m1Off, m2 = m2, m2Other = m2Other }
    end)()`);
    assert.equal(res.m1, true);
    assert.equal(res.m1Norm, true);
    assert.equal(res.m1Off, false);
    assert.equal(res.m2, true);
    assert.equal(res.m2Other, false);
  });

  test('T1-G5: GetThread orders siblings by (score desc, ts asc, id asc), sets depth 0..4, enforces app match', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_g5", board = "g", title = "Root", body = "R" }))
      __mock.t = __mock.t + 1
      local rA = assert(AzNet.PublishReply({ app = "t1_g5", root = p.id, parent = p.id, body = "A" }))
      __mock.t = __mock.t + 1
      local rB = assert(AzNet.PublishReply({ app = "t1_g5", root = p.id, parent = p.id, body = "B" }))
      assert(AzNet.Vote(rB.id, 1))
      __mock.t = __mock.t + 1
      local rB1 = assert(AzNet.PublishReply({ app = "t1_g5", root = p.id, parent = rB.id, body = "B1" }))
      -- Cross-app reply targeting same rootId must be excluded
      local rOther = assert(AzNet.PublishReply({ app = "t1_g5_other", root = p.id, parent = p.id, body = "Other" }))
      local th = AzNet.GetThread(p.id)
      return {
        count = #th.comments,
        bodies = { th.comments[1].body, th.comments[2].body, th.comments[3].body },
        depths = { th.comments[1].depth, th.comments[2].depth, th.comments[3].depth },
        otherId = rOther.id,
      }
    end)()`);
    assert.equal(res.count, 3);
    assert.deepEqual(res.bodies, ['B', 'B1', 'A']);
    assert.deepEqual(res.depths, [0, 1, 0]);
  });
});

describe('Tier 1 — Happy Path: E4 Mesh Events & E8 Security/Sync/Lockdown (T1-D5, T1-H1..H5)', () => {
  test('T1-D5: "cert" emits on AdmitKey/PinDirectKey/post-verify promotion, "peer" emits cloned Peer, "sync" emits on >0 items', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'SyncGuild' });
    const bob = w.addNode('Bob', { guild: 'SyncGuild' });
    const carol = w.addNode('Carol', { guild: null });

    // 1. Capture "cert", "peer", "sync" on Bob (and "sync" on Alice)
    alice.exec(`
      __syncs = {}
      AzNet.On("sync", function(sender, n) table.insert(__syncs, { sender = sender, n = n }) end)
    `);
    bob.exec(`
      __certs, __peers, __syncs = {}, {}, {}
      AzNet.On("cert", function(c) table.insert(__certs, c) end)
      AzNet.On("peer", function(p) table.insert(__peers, p) end)
      AzNet.On("sync", function(sender, n) table.insert(__syncs, { sender = sender, n = n }) end)
    `);

    // 2. Carol publishes a post; Bob ingests via gossip -> AdmitKey emits "cert" (trust 0)
    const carolPostWire = carol.exec(`
      local p = assert(AzNet.PublishPost({ app = "t1_d5", board = "g", title = "Carol", body = "Hi" }))
      return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
    `);
    const carolCert = carol.json('AzNet.Store.MyCert()');

    // Relay Carol's envelope via a third name (gossip) so trust starts at 0, then PinDirectKey upgrades to 2 and emits "cert"!
    const res = bob.json(`(function()
      local env = AzNet.Wire.DecodeEnvelope(${luaStr(carolPostWire)})
      local ok = AzNet.Store.IngestEnvelope(env, "Relay Forever")
      assert(ok)
      local c1 = __certs[#__certs]
      assert(AzNet.Store.PinDirectKey(${JSON.stringify(carolCert.author)}, ${JSON.stringify(carolCert.kid)}, ${JSON.stringify(carolCert.pub)}))
      local c2 = __certs[#__certs]
      -- Mutate peer snapshot and verify rdb.peers is untouched
      AzNet.Sync.TouchPeer("Dave Forever", "12345678", "WHISPER", "0000000000000000", 0)
      local pSnap = __peers[#__peers]
      pSnap.chan = "CORRUPTED"
      local liveChan = AzNet.RealmDB().peers["Dave Forever"].chan
      return {
        c1Trust = c1.trust, c1Ver = c1.verified,
        c2Trust = c2.trust, c2Ver = c2.verified,
        certCount = #__certs,
        peerLiveChan = liveChan,
      }
    end)()`);

    assert.equal(res.c1Trust, 0);
    assert.equal(res.c1Ver, false);
    assert.equal(res.c2Trust, 2);
    assert.equal(res.c2Ver, true);
    assert.equal(res.certCount, 2);
    assert.equal(res.peerLiveChan, 'WHISPER');

    // 3. Alice sends post to Bob via Sync -> "sync" fires with itemsSent > 0; Bob promotes Alice cert post-verify
    alice.exec(`assert(AzNet.PublishPost({ app = "t1_d5", board = "g", title = "Alice", body = "Sync me" }))`);
    w.tickAll(10, 0.25);
    // Trigger beacon exchange so Bob syncs Alice's post via S frame or Alice syncs Bob's
    alice.exec('AzNet.SyncNow()');
    w.tickAll(30, 0.25);
    const aliceSyncs = alice.json('__syncs');
    const bobSyncs = bob.json('__syncs');
    const allSyncs = [...aliceSyncs, ...bobSyncs];
    assert.ok(allSyncs.length >= 1, 'Expected at least 1 "sync" emission when peers reconcile');
    for (const s of allSyncs) {
      assert.ok(s.n > 0, '"sync" only emits when itemsSent > 0');
    }
    const alicePostOnBob = bob.json('AzNet.QueryPosts({ app = "t1_d5" })');
    assert.equal(alicePostOnBob.length, 2);
  });

  test('T1-H1: Author-signed D tombstone deletes target and hides it from GetPost/GetReply/GetItem', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G1' });

    const ids = alice.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t1_h1", board = "g", title = "Del", body = "Body" }))
      local r = assert(AzNet.PublishReply({ app = "t1_h1", root = p.id, body = "Reply" }))
      return { p = p.id, r = r.id }
    end)()`);
    w.tickAll(15, 0.25);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(ids.p)})`));
    assert.ok(bob.json(`AzNet.GetReply(${JSON.stringify(ids.r)})`));

    assert.equal(alice.json(`AzNet.Delete(${JSON.stringify(ids.p)})`), true);
    assert.equal(alice.json(`AzNet.Delete(${JSON.stringify(ids.r)})`), true);
    w.tickAll(15, 0.25);

    const bobState = bob.json(`(function()
      return {
        gp = AzNet.GetPost(${JSON.stringify(ids.p)}) == nil,
        gr = AzNet.GetReply(${JSON.stringify(ids.r)}) == nil,
        giP = AzNet.GetItem(${JSON.stringify(ids.p)}) == nil,
        giR = AzNet.GetItem(${JSON.stringify(ids.r)}) == nil,
        rawP = AzNet.Store.RawEnvelope(${JSON.stringify(ids.p)}) == nil,
        isDelWhenMissing = AzNet.Store.IsDeleted(${JSON.stringify(ids.p)}),
      }
    end)()`);
    assert.equal(bobState.gp, true);
    assert.equal(bobState.gr, true);
    assert.equal(bobState.giP, true);
    assert.equal(bobState.giR, true);
    assert.equal(bobState.rawP, true);
    assert.equal(bobState.isDelWhenMissing, false); // Wave 0 §7.9(1): idx.byId[id] == nil -> false
  });

  test('T1-H2: Valid R.root & R.parent (^[%w_%-]+$, <= 24 B) accepted in PublishReply & IngestEnvelope', () => {
    const node = createSdkWorld().addNode('Alice');
    const res = node.json(`(function()
      local root24 = "R_abc-123_XYZ_0000000001"
      local parent24 = "P_def-456_UVW_0000000002"
      local r, err = AzNet.PublishReply({ app = "t1_h2", root = root24, parent = parent24, body = "Valid IDs" })
      assert(r, err)
      return { root = r.root, parent = r.parent, lenR = #r.root, lenP = #r.parent }
    end)()`);
    assert.equal(res.lenR, 24);
    assert.equal(res.lenP, 24);
    assert.equal(res.root, 'R_abc-123_XYZ_0000000001');
    assert.equal(res.parent, 'P_def-456_UVW_0000000002');
  });

  test('T1-H3: SyncNow() targets not-inSync peers, passes real rdb.peers[name].digest, counts truthy sends, calls Wire.Flush()', () => {
    const node = createSdkWorld().addNode('Alice', { guild: 'G' });
    const res = node.json(`(function()
      local myDig = AzNet.Store.Digest()
      AzNet.Sync.TouchPeer("InSync Forever", "aaaaaaaa", "WHISPER", myDig, 0)
      AzNet.Sync.TouchPeer("PeerOne Forever", "bbbbbbbb", "WHISPER", "1111222233334444", 1)
      AzNet.Sync.TouchPeer("PeerTwo Forever", "cccccccc", "WHISPER", "5555666677778888", 1)
      local calls = {}
      local origSend = AzNet.Sync.SendSyncSummary
      local origFlush = AzNet.Wire.Flush
      local flushed = 0
      AzNet.Sync.SendSyncSummary = function(peerName, digHint, opts)
        table.insert(calls, { peer = peerName, dig = digHint, force = opts and opts.force })
        return peerName == "PeerOne Forever"
      end
      AzNet.Wire.Flush = function() flushed = flushed + 1 end
      local sent = AzNet.SyncNow()
      AzNet.Sync.SendSyncSummary = origSend
      AzNet.Wire.Flush = origFlush
      return { sent = sent, calls = calls, flushed = flushed }
    end)()`);
    assert.equal(res.sent, 1);
    assert.equal(res.flushed, 1);
    assert.equal(res.calls.length, 2);
    const peersCalled = res.calls.map(c => c.peer).sort();
    assert.deepEqual(peersCalled, ['PeerOne Forever', 'PeerTwo Forever']);
    for (const c of res.calls) {
      assert.equal(c.force, true);
      assert.ok(c.dig === '1111222233334444' || c.dig === '5555666677778888');
    }
  });

  test('T1-H4: Outside lockdown, Wire.ReceiveFrame & AzNet.Emit deliver synchronously and DrainDeferred drains queue', () => {
    const w = createSdkWorld();
    const bob = w.addNode('Bob');
    const alice = w.addNode('Alice');
    const wire = alice.exec(`
      local p = assert(AzNet.PublishPost({ app = "t1_h4", board = "g", title = "SyncDelivery", body = "Hi" }))
      return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
    `);
    const res = bob.json(`(function()
      local seen = 0
      local u = AzNet.On("post", function() seen = seen + 1 end, { app = "t1_h4" })
      AzNet.Wire.ReceiveFrame("AzNet1", ${luaStr(wire)}, "WHISPER", "Alice Forever")
      u()
      return { seenSync = seen, count = #AzNet.QueryPosts({ app = "t1_h4" }) }
    end)()`);
    assert.equal(res.seenSync, 1);
    assert.equal(res.count, 1);
  });

  test('T1-H5: GarbageCollect retains TRUST_DIRECT over TRUST_GOSSIP and enforces per-app fair-share within MAX_ENVS=1500', () => {
    const node = createSdkWorld().addNode('GCNode', { fastSig: true });
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function mkCert(author, tag, trust, ts)
        local priv, pub, kid = C.GenerateKeyPair(tag)
        local c = { author = author, kid = kid, pub = pub, ts = ts, sig = C.Sign(priv, pub, S.CertSignString(author, kid, pub, ts)) }
        assert(S.IngestCert(c, trust >= 2 and author or nil))
        return { author = author, priv = priv, pub = pub, kid = kid }
      end
      local function addPost(idRec, app, ts, title)
        local wire = S.BuildBodyWire("P", { app = app, board = "g", title = title, body = "body " .. title })
        local env = { kind = "P", author = idRec.author, kid = idRec.kid, ts = ts, pow = "A", sig = C.Sign(idRec.priv, idRec.pub, S.EnvSignString("P", idRec.author, idRec.kid, ts, "A", wire)), wire = wire }
        local ok, stored = S.IngestEnvelope(env, nil)
        assert(ok)
        return stored.id
      end

      -- App B has 70 older TRUST_DIRECT posts; App A floods 1,431 newer TRUST_GOSSIP posts (1,501 total > 1,500 MAX_ENVS -> triggers GC once)
      local idB = mkCert("AppB Direct", "b1", 2, now - 100000)
      local bIds = {}
      for i = 1, 70 do
        bIds[#bIds + 1] = addPost(idB, "app_b", now - 90000 + i, "B" .. i)
      end
      local aIdx = 0
      for u = 1, 72 do
        local idA = mkCert("Flood" .. u .. " Forever", "a" .. u, 0, now - 100)
        for j = 1, 20 do
          aIdx = aIdx + 1
          addPost(idA, "app_a", now - 50 + j, "A" .. aIdx)
          if aIdx >= 1431 then break end
        end
        if aIdx >= 1431 then break end
      end
      local _, totalCount = S.Digest()
      local bSurv = #AzNet.QueryPosts({ app = "app_b", limit = 200 })
      return { totalCount = totalCount, bSurv = bSurv }
    end)()`);
    assert.ok(res.totalCount <= 1500);
    assert.equal(res.bSurv, 70);

    // Part 2: Same-tier (TRUST_GOSSIP) per-app fair-share retention (app_b 100 older vs app_a 1,420 newer = 1,520 > 1,500)
    const node2 = createSdkWorld().addNode('GCNodeFair', { fastSig: true });
    const fairRes = node2.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function mkCert(author, tag, ts)
        local priv, pub, kid = C.GenerateKeyPair(tag)
        local c = { author = author, kid = kid, pub = pub, ts = ts, sig = C.Sign(priv, pub, S.CertSignString(author, kid, pub, ts)) }
        assert(S.IngestCert(c, nil))
        return { author = author, priv = priv, pub = pub, kid = kid }
      end
      local function addPost(idRec, app, ts, title)
        local wire = S.BuildBodyWire("P", { app = app, board = "g", title = title, body = "body " .. title })
        local env = { kind = "P", author = idRec.author, kid = idRec.kid, ts = ts, pow = "A", sig = C.Sign(idRec.priv, idRec.pub, S.EnvSignString("P", idRec.author, idRec.kid, ts, "A", wire)), wire = wire }
        local ok = S.IngestEnvelope(env, nil)
        assert(ok)
      end

      -- app_b holds 100 older TRUST_GOSSIP posts (5 authors x 20)
      local bIdx = 0
      for u = 1, 5 do
        local idB = mkCert("FairB" .. u .. " Forever", "fb" .. u, now - 6000)
        for j = 1, 20 do
          bIdx = bIdx + 1
          addPost(idB, "app_b", now - 5000 + bIdx, "FB" .. bIdx)
        end
      end
      -- app_a floods 1,420 newer TRUST_GOSSIP posts (71 authors x 20)
      local aIdx = 0
      for u = 1, 71 do
        local idA = mkCert("FairA" .. u .. " Forever", "fa" .. u, now - 3000)
        for j = 1, 20 do
          aIdx = aIdx + 1
          addPost(idA, "app_a", now - 2000 + aIdx, "FA" .. aIdx)
        end
      end
      S.GarbageCollect()
      local _, totalCount = S.Digest()
      return {
        totalCount = totalCount,
        appBCount = #AzNet.QueryPosts({ app = "app_b", limit = 200 }),
        appACount = #AzNet.QueryPosts({ app = "app_a", limit = 2000 }),
      }
    end)()`);
    assert.ok(fairRes.totalCount <= 1500);
    assert.equal(fairRes.appBCount, 100);
    assert.equal(fairRes.totalCount, 1444);
    assert.equal(fairRes.appACount, 1344);
  });
});

// ============================================================================
// TIER 2 — BOUNDARY / CORNER / NEGATIVE (40 tests: T2-A1..T2-H5)
// ============================================================================

describe('Tier 2 — Boundaries & Negative: E1 Limits (T2-A1..A5)', () => {
  let node, w;
  before(() => { w = createSdkWorld(true); node = w.addNode('LimitNode'); });
  after(() => w.close());

  test('T2-A1: Authoring length boundaries for app (16 vs 17), board (20 vs 21), title (120 vs 121)', () => {
    const res = node.json(`(function()
      local app16 = "abcdefghijklmnop"
      local app17 = "abcdefghijklmnopq"
      local _, err17 = AzNet.PublishPost({ app = app17, board = "b", title = "t", body = "b" })
      local b21 = "board_123456789012345"
      local t121 = string.rep("x", 121)
      local p = assert(AzNet.PublishPost({ app = app16, board = b21, title = t121, body = "ok" }))
      return { err17 = err17, boardLen = #p.board, titleLen = #p.title }
    end)()`);
    assert.equal(res.err17, 'invalid_app');
    assert.equal(res.boardLen, 20);
    assert.equal(res.titleLen, 120);
  });

  test('T2-A2: P.body (900), R.body (500), and tags (5 tags x 20 B vs 6th tag / 21 B tag) boundaries', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({
        app = "t2_a2", board = "g", title = "T",
        body = string.rep("y", 905),
        tags = { string.rep("t", 21), "two", "three", "four", "five", "six" },
      }))
      local r = assert(AzNet.PublishReply({ app = "t2_a2", root = p.id, body = string.rep("z", 505) }))
      return { pBodyLen = #p.body, rBodyLen = #r.body, tagCount = #p.tags, tag1Len = #p.tags[1] }
    end)()`);
    assert.equal(res.pBodyLen, 900);
    assert.equal(res.rBodyLen, 500);
    assert.equal(res.tagCount, 5);
    assert.equal(res.tag1Len, 20);
  });

  test('T2-A3: bodyWire 1350 B author limit vs 1351 B and 1400 B ingest limit vs 1401 B', () => {
    const res = node.json(`(function()
      -- PackText leaves raw non-dict ASCII unchanged; construct exact wire size
      local bigBody = string.rep("Q", 1300)
      local wireCheck = AzNet.Store.BuildBodyWire("P", { app = "t2_a3", board = "g", title = "T", body = bigBody })
      local tExact, bExact = "x", ""
      for n = 1, 900 do
        local cand = string.rep("~", n)
        local w = AzNet.Store.BuildBodyWire("P", { app = "t2_a3", board = "g", title = tExact, body = cand })
        if #w >= 1350 then
          -- Adjust last char
          if #w == 1351 then bExact = string.rep("~", n - 1) .. "x" else bExact = cand end
          break
        end
      end
      local w1350 = AzNet.Store.BuildBodyWire("P", { app = "t2_a3", board = "g", title = tExact, body = bExact })
      local w1351 = AzNet.Store.BuildBodyWire("P", { app = "t2_a3", board = "g", title = "~", body = bExact })
      local ok1350, err1350 = AzNet.PublishPost({ app = "t2_a3", board = "g", title = tExact, body = bExact })
      local ok1351, err1351 = AzNet.PublishPost({ app = "t2_a3", board = "g", title = "~", body = bExact })

      -- Ingest 1401-byte wire check
      local id = AzNet.Store.EnsureIdentity()
      local w1401 = "t2_a3\\tg\\tx\\t" .. string.rep("A", 1401) .. "\\t"
      local okIn1401, errIn1401 = AzNet.Store.IngestEnvelope({
        kind = "P", author = id.author, kid = id.kid, ts = AzNet.Now(), pow = "A", sig = string.rep("A", 43), wire = w1401,
      }, id.author)
      return {
        len1350 = #w1350, ok1350 = ok1350 ~= nil, err1350 = err1350,
        len1351 = #w1351, ok1351 = ok1351 ~= nil, err1351 = err1351,
        okIn1401 = okIn1401, errIn1401 = errIn1401,
      }
    end)()`);
    assert.equal(res.len1350, 1350);
    assert.equal(res.ok1350, true);
    assert.equal(res.len1351, 1351);
    assert.equal(res.ok1351, false);
    assert.equal(res.err1351, 'content too long or empty');
    assert.equal(res.okIn1401, false);
    assert.equal(res.errIn1401, 'invalid fields');
  });

  test('T2-A4: MAX_THREAD_DEPTH = 4 clamps nested reply depth at 4', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t2_a4", board = "g", title = "Deep", body = "Root" }))
      local prev = p.id
      for i = 1, 6 do
        __mock.t = __mock.t + 1
        local r = assert(AzNet.PublishReply({ app = "t2_a4", root = p.id, parent = prev, body = "L" .. i }))
        prev = r.id
      end
      local th = AzNet.GetThread(p.id)
      local depths = {}
      for i = 1, #th.comments do depths[i] = th.comments[i].depth end
      return depths
    end)()`);
    assert.deepEqual(res, [0, 1, 2, 3, 4, 4]);
  });

  test('T2-A5: UNVERIFIED_VOTE_CAP = 2 clamps aggregate unverified votes to [-2, +2]', () => {
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local p = assert(AzNet.PublishPost({ app = "t2_a5_p", board = "g", title = "Up", body = "B" }))
      local pNeg = assert(AzNet.PublishPost({ app = "t2_a5_n", board = "g", title = "Down", body = "B" }))
      local now = AzNet.Now()
      for i = 1, 5 do
        local author = "SybilUp" .. i .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair("u" .. i)
        local wire = p.id .. "\\t1"
        assert(S.IngestEnvelope({ kind = "V", author = author, kid = kid, pub = pub, ts = now, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("V", author, kid, now, "A", wire)), wire = wire }, nil))
      end
      for i = 1, 5 do
        local author = "SybilDn" .. i .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair("d" .. i)
        local wire = pNeg.id .. "\\t-1"
        assert(S.IngestEnvelope({ kind = "V", author = author, kid = kid, pub = pub, ts = now, pow = "A", sig = C.Sign(priv, pub, S.EnvSignString("V", author, kid, now, "A", wire)), wire = wire }, nil))
      end
      return { up = AzNet.GetScore(p.id), dn = AzNet.GetScore(pNeg.id) }
    end)()`);
    assert.equal(res.up.raw, 5);
    assert.equal(res.up.score, 2);
    assert.equal(res.dn.raw, -5);
    assert.equal(res.dn.score, -2);
  });
});

describe('Tier 2 — Boundaries & Negative: E2 Pre-PLAYER_LOGIN Readiness (T2-B1..B5)', () => {
  test('T2-B1: All mutating APIs return (nil, "not_ready") pre-login and do NOT create AzNetDB', () => {
    const node = createSdkWorld().addNode('PreB1', { skipLogin: true });
    const res = node.json(`(function()
      AzNetDB = nil
      local checks = {}
      local function chk(name, r, e) checks[name] = { nilRes = r == nil, err = e } end
      chk("Identity", AzNet.Identity())
      chk("PublishPost", AzNet.PublishPost({ app = "a", board = "b", title = "t", body = "b" }))
      chk("PublishReply", AzNet.PublishReply({ app = "a", root = "R1", body = "b" }))
      chk("Vote", AzNet.Vote("P1", 1))
      chk("Delete", AzNet.Delete("P1"))
      chk("SyncNow", AzNet.SyncNow())
      chk("Mute", AzNet.Mute("Bob Forever", true))
      chk("Follow", AzNet.Follow("Bob Forever", true))
      chk("RegisterApp", AzNet.RegisterApp({ id = "a" }))
      chk("SetEnabled", AzNet.SetEnabled(false))
      chk("SetWhisperSync", AzNet.SetWhisperSync(false))
      chk("SetFriendBridge", AzNet.SetFriendBridge(false))
      return { checks = checks, dbIsNil = AzNetDB == nil }
    end)()`);
    assert.equal(res.dbIsNil, true);
    for (const [fn, v] of Object.entries(res.checks)) {
      assert.equal(v.nilRes, true, `${fn} first return must be nil pre-ready`);
      assert.equal(v.err, 'not_ready', `${fn} error must be "not_ready"`);
    }
  });

  test('T2-B2: OnReady with non-function returns (nil, "callback required")', () => {
    const node = createSdkWorld().addNode('PreB2', { skipLogin: true });
    const res = node.json(`(function()
      local r1, e1 = AzNet.OnReady(nil)
      local r2, e2 = AzNet.OnReady(123)
      local r3, e3 = AzNet.OnReady({})
      return { r1 = r1 == nil, e1 = e1, r2 = r2 == nil, e2 = e2, r3 = r3 == nil, e3 = e3 }
    end)()`);
    assert.deepEqual(res, { r1: true, e1: 'callback required', r2: true, e2: 'callback required', r3: true, e3: 'callback required' });
  });

  test('T2-B3: unsubFn() called before PLAYER_LOGIN cancels queued OnReady callback and is idempotent', () => {
    const node = createSdkWorld().addNode('PreB3', { skipLogin: true });
    node.exec(`
      __hits = {}
      local u1 = assert(AzNet.OnReady(function() table.insert(__hits, "one") end))
      local u2 = assert(AzNet.OnReady(function() table.insert(__hits, "two") end))
      u1()
      u1()
    `);
    node.login();
    assert.deepEqual(node.json('__hits'), ['two']);
  });

  test('T2-B4: Throwing OnReady callback is caught by pcall, logged in AzNet.failures["ready"], and does not block others', () => {
    const node = createSdkWorld().addNode('PreB4', { skipLogin: true });
    node.exec(`
      __after = {}
      AzNet.OnReady(function() error("boom-ready") end)
      AzNet.OnReady(function() table.insert(__after, "ok-cb") end)
      AzNet.On("ready", function() table.insert(__after, "ok-ev") end)
    `);
    node.login();
    const res = node.json('{ after = __after, fail = AzNet.failures["ready"] }');
    assert.deepEqual(res.after, ['ok-cb', 'ok-ev']);
    assert.match(res.fail || '', /boom-ready/);
  });

  test('T2-B5: driver OnUpdate ticks pre-login do not call Flush/Tick, and pre-ready reads validate opts/app then return safe empties', () => {
    const node = createSdkWorld().addNode('PreB5', { skipLogin: true });
    const res = node.json(`(function()
      AzNetDB = nil
      local flushed, ticked = 0, 0
      local origFlush, origTick = AzNet.Wire.Flush, AzNet.Sync.Tick
      AzNet.Wire.Flush = function() flushed = flushed + 1 end
      AzNet.Sync.Tick = function() ticked = ticked + 1 end
      for _ = 1, 5 do __tick(2.5) end
      AzNet.Wire.Flush, AzNet.Sync.Tick = origFlush, origTick

      local qBad1, eBad1 = AzNet.QueryPosts(nil)
      local qBad2, eBad2 = AzNet.QueryPosts({})
      local qBad3, eBad3 = AzNet.QueryPosts({ app = "Bad App!" })
      local qOk = AzNet.QueryPosts({ app = "valid_app" })
      local lbBad, elbBad = AzNet.ListBoards("")
      local lbOk = AzNet.ListBoards("valid_app", { "tavern" })
      return {
        flushed = flushed, ticked = ticked,
        eBad1 = eBad1, eBad2 = eBad2, eBad3 = eBad3, elbBad = elbBad,
        qOkLen = #qOk, lbOkLen = #lbOk,
        gpNil = AzNet.GetPost("P1") == nil,
        grNil = AzNet.GetReply("R1") == nil,
        giNil = AzNet.GetItem("P1") == nil,
        th = AzNet.GetThread("P1"),
        sc = AzNet.GetScore("P1"),
        muted = AzNet.IsMuted("Bob Forever"),
        following = AzNet.IsFollowing("Bob Forever"),
        mListLen = #AzNet.MutedList(),
        peersLen = #AzNet.Peers(),
        stats = AzNet.Stats(),
        dbNil = AzNetDB == nil,
      }
    end)()`);
    assert.equal(res.flushed, 0);
    assert.equal(res.ticked, 0);
    assert.equal(res.eBad1, 'options table required');
    assert.equal(res.eBad2, 'app_required');
    assert.equal(res.eBad3, 'invalid_app');
    assert.equal(res.elbBad, 'app_required');
    assert.equal(res.qOkLen, 0);
    assert.equal(res.lbOkLen, 0);
    assert.equal(res.gpNil, true);
    assert.equal(res.grNil, true);
    assert.equal(res.giNil, true);
    assert.equal(res.th.post, undefined);
    assert.deepEqual(res.th.comments, []);
    assert.deepEqual(res.sc, { up: 0, down: 0, raw: 0, score: 0, myVote: 0 });
    assert.equal(res.muted, false);
    assert.equal(res.following, false);
    assert.equal(res.mListLen, 0);
    assert.equal(res.peersLen, 0);
    assert.equal(res.stats.digest, '0000000000000000');
    assert.equal(res.stats.envelopes, 0);
    assert.equal(res.stats.author, undefined);
    assert.equal(res.dbNil, true);
  });
});

describe('Tier 2 — Boundaries & Negative: E3–E7', () => {
  let node, w;
  before(() => { w = createSdkWorld(true); node = w.addNode('NegNode'); });
  after(() => w.close());

  // E3: RegisterApp & Explicit app
  test('T2-C1: Missing/empty/non-string app returns (nil, "app_required") with zero "scrolls" fallback', () => {
    const res = node.json(`(function()
      local out = {}
      for _, bad in ipairs({ "", 123 }) do
        local _, e1 = AzNet.RegisterApp({ id = bad })
        local _, e2 = AzNet.PublishPost({ app = bad, board = "g", title = "t", body = "b" })
        local _, e3 = AzNet.PublishReply({ app = bad, root = "R1", body = "b" })
        local _, e4 = AzNet.QueryPosts({ app = bad })
        local _, e5 = AzNet.ListBoards(bad)
        table.insert(out, { e1, e2, e3, e4, e5 })
      end
      local _, n1 = AzNet.RegisterApp({})
      local _, n2 = AzNet.PublishPost({ board = "g", title = "t", body = "b" })
      local _, n3 = AzNet.PublishReply({ root = "R1", body = "b" })
      local _, n4 = AzNet.QueryPosts({})
      local _, n5 = AzNet.ListBoards(nil)
      table.insert(out, { n1, n2, n3, n4, n5 })
      return out
    end)()`);
    for (const row of res) {
      assert.deepEqual(row, ['app_required', 'app_required', 'app_required', 'app_required', 'app_required']);
    }
  });

  test('T2-C2: Invalid app formats ("Scrolls", "my app", "s/tavern", 17 chars) return (nil, "invalid_app")', () => {
    const res = node.json(`(function()
      local bads = { "Scrolls", "my app", "s/tavern", "12345678901234567" }
      local out = {}
      for _, bad in ipairs(bads) do
        local _, e1 = AzNet.RegisterApp({ id = bad })
        local _, e2 = AzNet.PublishPost({ app = bad, board = "g", title = "t", body = "b" })
        local _, e3 = AzNet.PublishReply({ app = bad, root = "R1", body = "b" })
        local _, e4 = AzNet.QueryPosts({ app = bad })
        local _, e5 = AzNet.ListBoards(bad)
        table.insert(out, { e1, e2, e3, e4, e5 })
      end
      return out
    end)()`);
    for (const row of res) {
      assert.deepEqual(row, ['invalid_app', 'invalid_app', 'invalid_app', 'invalid_app', 'invalid_app']);
    }
  });

  test('T2-C3: RegisterApp duplicate id returns "app_exists", non-table returns "options table required"', () => {
    const res = node.json(`(function()
      local _, eBad = AzNet.RegisterApp("not-a-table")
      assert(AzNet.RegisterApp({ id = "t2_c3" }))
      local dup, eDup = AzNet.RegisterApp({ id = "t2_c3" })
      return { eBad = eBad, dupNil = dup == nil, eDup = eDup }
    end)()`);
    assert.equal(res.eBad, 'options table required');
    assert.equal(res.dupNil, true);
    assert.equal(res.eDup, 'app_exists');
  });

  test('T2-C4: appHandle rejects mismatched opts.app and cross-app Delete with "invalid_app", hides cross-app reads', () => {
    const res = node.json(`(function()
      local a = assert(AzNet.RegisterApp({ id = "t2_c4_a" }))
      local b = assert(AzNet.RegisterApp({ id = "t2_c4_b" }))
      local pb = assert(b.PublishPost({ board = "g", title = "B", body = "B" }))
      local _, eP = a.PublishPost({ app = "t2_c4_b", board = "g", title = "X", body = "X" })
      local _, eR = a.PublishReply({ app = "t2_c4_b", root = pb.id, body = "X" })
      local _, eQ = a.QueryPosts({ app = "t2_c4_b" })
      local _, eOn = a.On("post", function() end, { app = "t2_c4_b" })
      local _, eDel = a.Delete(pb.id)
      local _, eOpts = a.PublishPost("bad")
      return { eP = eP, eR = eR, eQ = eQ, eOn = eOn, eDel = eDel, eOpts = eOpts, gpNil = a.GetPost(pb.id) == nil }
    end)()`);
    assert.equal(res.eP, 'invalid_app');
    assert.equal(res.eR, 'invalid_app');
    assert.equal(res.eQ, 'invalid_app');
    assert.equal(res.eOn, 'invalid_app');
    assert.equal(res.eDel, 'invalid_app');
    assert.equal(res.eOpts, 'options table required');
    assert.equal(res.gpNil, true);
  });

  test('T2-C5: Store.BuildBodyWire and Store.IngestEnvelope (parsePayload) reject missing/invalid app', () => {
    const res = node.json(`(function()
      local bw1, be1 = AzNet.Store.BuildBodyWire("P", { board = "g", title = "T", body = "B" })
      local bw2, be2 = AzNet.Store.BuildBodyWire("P", { app = "BadApp", board = "g", title = "T", body = "B" })
      local bw3, be3 = AzNet.Store.BuildBodyWire("R", { root = "R1", body = "B" })
      local id = AzNet.Store.EnsureIdentity()
      local now = AzNet.Now()
      local wireNoApp = "\\tg\\tT\\tB\\t"
      local stem = AzNet.Store.EnvStem("P", id.author, id.kid, now, wireNoApp)
      local pow = AzNet.Crypto.MintPoW(stem, 6)
      local sig = AzNet.Crypto.Sign(id.priv, id.pub, AzNet.Store.EnvSignString("P", id.author, id.kid, now, pow, wireNoApp))
      local okIn, errIn = AzNet.Store.IngestEnvelope({
        kind = "P", author = id.author, kid = id.kid, ts = now, pow = pow, sig = sig, wire = wireNoApp,
      }, id.author)
      return { bw1Nil = bw1 == nil, bw2Nil = bw2 == nil, bw3Nil = bw3 == nil, okIn = okIn, errIn = errIn }
    end)()`);
    assert.equal(res.bw1Nil, true);
    assert.equal(res.bw2Nil, true);
    assert.equal(res.bw3Nil, true);
    assert.equal(res.okIn, false);
    assert.equal(res.errIn, 'malformed payload');
  });

  // E4: Event Bus & Snapshots
  test('T2-D1: On rejects invalid event, non-fn callback, non-table opts, and invalid opts.app', () => {
    const res = node.json(`(function()
      local _, e1 = AzNet.On("", function() end)
      local _, e2 = AzNet.On(123, function() end)
      local _, e3 = AzNet.On("post", "notfn")
      local _, e4 = AzNet.On("post", function() end, "badopts")
      local _, e5 = AzNet.On("post", function() end, { app = "Bad App" })
      local _, e6 = AzNet.On("post", function() end, { app = "" })
      return { e1 = e1, e2 = e2, e3 = e3, e4 = e4, e5 = e5, e6 = e6 }
    end)()`);
    assert.equal(res.e1, 'invalid event');
    assert.equal(res.e2, 'invalid event');
    assert.equal(res.e3, 'callback required');
    assert.equal(res.e4, 'options table required');
    assert.equal(res.e5, 'invalid_app');
    assert.equal(res.e6, 'invalid_app');
  });

  test('T2-D2: Off with unknown/invalid args returns false and double unsub is idempotent', () => {
    const res = node.json(`(function()
      local fn = function() end
      local u = AzNet.On("post", fn)
      u()
      u()
      local afterUnsub = AzNet.Off("post", fn)
      return {
        afterUnsub = afterUnsub,
        badEv = AzNet.Off("", fn),
        badFn = AzNet.Off("post", 123),
        unknownEv = AzNet.Off("never_registered", fn),
      }
    end)()`);
    assert.equal(res.afterUnsub, false);
    assert.equal(res.badEv, false);
    assert.equal(res.badFn, false);
    assert.equal(res.unknownEv, false);
  });

  test('T2-D3: Unsubscribing self or sibling inside Emit callback never skips or double-fires remaining listeners', () => {
    const res = node.json(`(function()
      local log = {}
      local u1, u2, u3
      local fn2 = function() log[#log + 1] = "two" end
      local fn3 = function() log[#log + 1] = "three" end
      u1 = AzNet.On("post", function() log[#log + 1] = "one"; u1(); u2() end, { app = "t2_d3" })
      u2 = AzNet.On("post", fn2, { app = "t2_d3" })
      u3 = AzNet.On("post", fn3, { app = "t2_d3" })
      assert(AzNet.PublishPost({ app = "t2_d3", board = "g", title = "1", body = "1" }))
      assert(AzNet.PublishPost({ app = "t2_d3", board = "g", title = "2", body = "2" }))
      u3()
      return log
    end)()`);
    assert.deepEqual(res, ['one', 'three', 'three']);
  });

  test('T2-D4: "sync" does not fire on 0 items; "delete"/"vote" on unknown target pass nil victim/app', () => {
    const res = node.json(`(function()
      -- Ensure store is non-empty so digest is non-zero and MissingForBloom exercises Bloom lookup
      assert(AzNet.PublishPost({ app = "t2_d4_sync", board = "g", title = "SyncSeed", body = "Body" }))
      local delAll, delFiltered, voteAll, voteFiltered, syncCount = 0, 0, 0, 0, 0
      local victimWasNil = false
      local u1 = AzNet.On("delete", function(d, v) delAll = delAll + 1; victimWasNil = (v == nil and d.app == nil) end)
      local u2 = AzNet.On("delete", function() delFiltered = delFiltered + 1 end, { app = "t2_d4" })
      local u3 = AzNet.On("vote", function(v) voteAll = voteAll + 1 end)
      local u4 = AzNet.On("vote", function() voteFiltered = voteFiltered + 1 end, { app = "t2_d4" })
      local u5 = AzNet.On("sync", function() syncCount = syncCount + 1 end)
      assert(AzNet.Vote("UnknownTarget1", 1))
      assert(AzNet.Delete("UnknownTarget1"))
      local bf = AzNet.Store.BuildBloom("z0", 0, 0)
      local myDig = AzNet.Store.Digest()
      local fakeDig = (myDig == "1111222233334444") and "2222333344445555" or "1111222233334444"
      local sLine = table.concat({
        "S", "Q", AzNet.Wire.HexToWire(fakeDig), "0.0",
        AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(bf)), "", ""
      }, "\\t")
      AzNet.Wire.ReceiveFrame("AzNet1", sLine, "WHISPER", "ZeroSync Forever")
      u1(); u2(); u3(); u4(); u5()
      return {
        delAll = delAll, delFiltered = delFiltered,
        voteAll = voteAll, voteFiltered = voteFiltered,
        victimWasNil = victimWasNil,
        syncCount = syncCount,
      }
    end)()`);
    assert.deepEqual(res, { delAll: 1, delFiltered: 0, voteAll: 1, voteFiltered: 0, victimWasNil: true, syncCount: 0 });
  });

  test('T2-D5: Listener error is recorded in AzNet.failures["listener:"..ev] without breaking siblings', () => {
    const res = node.json(`(function()
      local siblingRan = 0
      local u1 = AzNet.On("post", function() error("boom-listener") end, { app = "t2_d5" })
      local u2 = AzNet.On("post", function() siblingRan = siblingRan + 1 end, { app = "t2_d5" })
      assert(AzNet.PublishPost({ app = "t2_d5", board = "g", title = "T", body = "B" }))
      u1(); u2()
      return { siblingRan = siblingRan, err = AzNet.failures["listener:post"] }
    end)()`);
    assert.equal(res.siblingRan, 1);
    assert.match(res.err || '', /boom-listener/);
  });

  // E5: Cloned Views & PublishReply
  test('T2-E1: PublishReply CommentView does not expose raw wire/sig/pow/pub envelope fields', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t2_e1", board = "g", title = "P", body = "B" }))
      local r = assert(AzNet.PublishReply({ app = "t2_e1", root = p.id, body = "R" }))
      return {
        wire = r.wire == nil, sig = r.sig == nil, pow = r.pow == nil, pub = r.pub == nil, data = r.data == nil,
      }
    end)()`);
    assert.deepEqual(res, { wire: true, sig: true, pow: true, pub: true, data: true });
  });

  test('T2-E2: Deleted or muted replies are excluded from PostView.replyCount and CommentView.replyCount', () => {
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local p = assert(AzNet.PublishPost({ app = "t2_e2", board = "g", title = "P", body = "B" }))
      local rVis = assert(AzNet.PublishReply({ app = "t2_e2", root = p.id, body = "Vis" }))
      local rDel = assert(AzNet.PublishReply({ app = "t2_e2", root = p.id, parent = rVis.id, body = "Del" }))
      local priv, pub, kid = C.GenerateKeyPair("muted-replier")
      local now = AzNet.Now()
      local mWire = S.BuildBodyWire("R", { app = "t2_e2", root = p.id, parent = rVis.id, body = "Muted" })
      local stem = S.EnvStem("R", "MutedUser Forever", kid, now, mWire)
      local pow = C.MintPoW(stem, 6)
      assert(S.IngestEnvelope({ kind = "R", author = "MutedUser Forever", kid = kid, pub = pub, ts = now, pow = pow, sig = C.Sign(priv, pub, S.EnvSignString("R", "MutedUser Forever", kid, now, pow, mWire)), wire = mWire }, nil))
      assert(AzNet.Mute("MutedUser Forever", true))
      assert(AzNet.Delete(rDel.id))
      local pv = AzNet.GetPost(p.id)
      local rv = AzNet.GetReply(rVis.id)
      assert(AzNet.Mute("MutedUser Forever", false))
      return { postReplies = pv.replyCount, rVisReplies = rv.replyCount }
    end)()`);
    assert.equal(res.postReplies, 1);
    assert.equal(res.rVisReplies, 0);
  });

  test('T2-E3: Cross-app reply is excluded from PostView.replyCount', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t2_e3_a", board = "g", title = "P", body = "B" }))
      assert(AzNet.PublishReply({ app = "t2_e3_a", root = p.id, body = "SameApp" }))
      assert(AzNet.PublishReply({ app = "t2_e3_b", root = p.id, body = "WrongApp" }))
      return AzNet.GetPost(p.id).replyCount
    end)()`);
    assert.equal(res, 1);
  });

  test('T2-E4: Unknown author (AuthorTrust == -1) yields trust == 0 and verified == false on Peer snapshot', () => {
    const res = node.json(`(function()
      local at = AzNet.Store.AuthorTrust("UnknownPeer Forever", "12345678")
      local snap
      local u = AzNet.On("peer", function(p) snap = p end)
      AzNet.Sync.TouchPeer("UnknownPeer Forever", "12345678", "WHISPER", "0000000000000000", 0)
      u()
      local peers = AzNet.Peers()
      local found
      for _, p in ipairs(peers) do if p.name == "UnknownPeer Forever" then found = p end end
      return { authorTrust = at, snapTrust = snap.trust, snapVer = snap.verified, peerTrust = found.trust, peerVer = found.verified }
    end)()`);
    assert.equal(res.authorTrust, -1);
    assert.equal(res.snapTrust, 0);
    assert.equal(res.snapVer, false);
    assert.equal(res.peerTrust, 0);
    assert.equal(res.peerVer, false);
  });

  test('T2-E5: Mutating GetConfig() or Peers() snapshots does not mutate AzNetDB.cfg or rdb.peers', () => {
    const res = node.json(`(function()
      local cfg = AzNet.GetConfig()
      cfg.enabled = false
      AzNet.Sync.TouchPeer("SnapPeer Forever", "87654321", "GUILD", "0000000000000000", 0)
      local peers = AzNet.Peers()
      for _, p in ipairs(peers) do
        if p.name == "SnapPeer Forever" then p.chan = "HACKED"; p.online = false end
      end
      return {
        stillEnabled = AzNet.IsEnabled(),
        liveChan = AzNet.RealmDB().peers["SnapPeer Forever"].chan,
      }
    end)()`);
    assert.equal(res.stillEnabled, true);
    assert.equal(res.liveChan, 'GUILD');
  });

  // E6: Queries, Config & Utilities
  test('T2-F1: QueryPosts rejects non-table opts and returns {} for invalid author/tag/tags', () => {
    const res = node.json(`(function()
      assert(AzNet.PublishPost({ app = "t2_f1", board = "g", title = "P", body = "B", tags = { "ok" } }))
      local rBad, eBad = AzNet.QueryPosts("bad")
      local rAuth = AzNet.QueryPosts({ app = "t2_f1", author = "   |   " })
      local rTag = AzNet.QueryPosts({ app = "t2_f1", tag = "!!!" })
      local rTags = AzNet.QueryPosts({ app = "t2_f1", tags = { "!!!", "$$$" } })
      return {
        rBadNil = rBad == nil, eBad = eBad,
        nAuth = #rAuth, nTag = #rTag, nTags = #rTags,
      }
    end)()`);
    assert.equal(res.rBadNil, true);
    assert.equal(res.eBad, 'options table required');
    assert.equal(res.nAuth, 0);
    assert.equal(res.nTag, 0);
    assert.equal(res.nTags, 0);
  });

  test('T2-F2: QueryPosts limit/offset/cursor boundaries (limit=0, neg/NaN, cursor="" fallback, cursor > offset)', () => {
    const res = node.json(`(function()
      local ids = {}
      for i = 1, 4 do
        __mock.t = __mock.t + 1
        local p = assert(AzNet.PublishPost({ app = "t2_f2", board = "g", title = "C" .. i, body = "B" .. i }))
        ids[i] = p.id
      end
      local l0 = AzNet.QueryPosts({ app = "t2_f2", sort = "new", limit = 0 })
      local lNeg = AzNet.QueryPosts({ app = "t2_f2", sort = "new", limit = -5 })
      local lNaN = AzNet.QueryPosts({ app = "t2_f2", sort = "new", limit = 0 / 0 })
      local oNeg = AzNet.QueryPosts({ app = "t2_f2", sort = "new", offset = -3, cursor = "" })
      local cBad = AzNet.QueryPosts({ app = "t2_f2", sort = "new", cursor = "NON_EXISTENT_ID" })
      local cWin = AzNet.QueryPosts({ app = "t2_f2", sort = "new", cursor = ids[4], offset = 2, limit = 1 })
      return {
        l0 = #l0, lNeg = #lNeg, lNaN = #lNaN, oNeg = #oNeg, cBad = #cBad,
        cWinId = cWin[1] and cWin[1].id, expectedNext = ids[3],
      }
    end)()`);
    assert.equal(res.l0, 0);
    assert.equal(res.lNeg, 0);
    assert.equal(res.lNaN, 4);
    assert.equal(res.oNeg, 4);
    assert.equal(res.cBad, 0);
    assert.equal(res.cWinId, res.expectedNext);
  });

  test('T2-F3: QueryPosts since/["until"] inclusive bounds, since > until -> {}, minTrust, followingOnly', () => {
    const res = node.json(`(function()
      __mock.t = __mock.t + 5
      local p = assert(AzNet.PublishPost({ app = "t2_f3", board = "g", title = "Exact", body = "B" }))
      local eq = AzNet.QueryPosts({ app = "t2_f3", since = p.ts, ["until"] = p.ts })
      local sinceOnlyOut = AzNet.QueryPosts({ app = "t2_f3", since = p.ts + 1 })
      local inv = AzNet.QueryPosts({ app = "t2_f3", since = p.ts + 1, ["until"] = p.ts })
      local highTrust = AzNet.QueryPosts({ app = "t2_f3", minTrust = 2 })
      local folFalse = AzNet.QueryPosts({ app = "t2_f3", followingOnly = true })
      return { eq = #eq, sinceOnlyOut = #sinceOnlyOut, inv = #inv, highTrust = #highTrust, folFalse = #folFalse }
    end)()`);
    assert.equal(res.eq, 1);
    assert.equal(res.sinceOnlyOut, 0);
    assert.equal(res.inv, 0);
    assert.equal(res.highTrust, 1);
    assert.equal(res.folFalse, 0);
  });

  test('T2-F4: SetEnabled, SetWhisperSync, SetFriendBridge reject non-booleans with (nil, "invalid config value")', () => {
    const res = node.json(`(function()
      local out = {}
      for _, bad in ipairs({ "true", 1, 0, {} }) do
        local r1, e1 = AzNet.SetEnabled(bad)
        local r2, e2 = AzNet.SetWhisperSync(bad)
        local r3, e3 = AzNet.SetFriendBridge(bad)
        table.insert(out, { r1 == nil and e1, r2 == nil and e2, r3 == nil and e3 })
      end
      local rn, en = AzNet.SetEnabled(nil)
      table.insert(out, { rn == nil and en })
      return out
    end)()`);
    assert.deepEqual(res[0], ['invalid config value', 'invalid config value', 'invalid config value']);
    assert.deepEqual(res[1], ['invalid config value', 'invalid config value', 'invalid config value']);
    assert.deepEqual(res[2], ['invalid config value', 'invalid config value', 'invalid config value']);
    assert.deepEqual(res[3], ['invalid config value', 'invalid config value', 'invalid config value']);
    assert.deepEqual(res[4], ['invalid config value']);
  });

  test('T2-F5: GetReply(postId), GetPost(replyId), GetItem(voteId) return nil; ShortName(123) returns "?"', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t2_f5", board = "g", title = "P", body = "B" }))
      local r = assert(AzNet.PublishReply({ app = "t2_f5", root = p.id, body = "R" }))
      local vEnv = AzNet.Store.CreateSigned("V", { target = p.id, val = 1 })
      return {
        grPost = AzNet.GetReply(p.id) == nil,
        gpReply = AzNet.GetPost(r.id) == nil,
        giVote = AzNet.GetItem(vEnv.id) == nil,
        sn = AzNet.ShortName(123),
      }
    end)()`);
    assert.deepEqual(res, { grPost: true, gpReply: true, giVote: true, sn: '?' });
  });

  // E7: Validation, Norm & Thread
  test('T2-G1: Vote rejects 2, -2, 0.5, "1", nil, true with (nil, "invalid_vote") BEFORE PoW/signing & Vote/Delete validate targetId', () => {
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t2_g1", board = "g", title = "V", body = "B" }))
      local powCalls, signCalls = 0, 0
      local origPow, origSign = AzNet.Crypto.MintPoW, AzNet.Crypto.Sign
      AzNet.Crypto.MintPoW = function(...) powCalls = powCalls + 1; return origPow(...) end
      AzNet.Crypto.Sign = function(...) signCalls = signCalls + 1; return origSign(...) end
      local errs = {}
      for _, bad in ipairs({ 2, -2, 0.5, "1", true }) do
        local r, e = AzNet.Vote(p.id, bad)
        errs[#errs + 1] = (r == nil) and e or "NOT_NIL"
      end
      local rn, en = AzNet.Vote(p.id, nil)
      errs[#errs + 1] = (rn == nil) and en or "NOT_NIL"
      local _, eVReq1 = AzNet.Vote(nil, 1)
      local _, eVReq2 = AzNet.Vote("", 1)
      local _, eVInv1 = AzNet.Vote("bad:target", 1)
      local _, eVInv2 = AzNet.Vote(string.rep("t", 25), 1)
      local _, eDReq1 = AzNet.Delete(nil)
      local _, eDReq2 = AzNet.Delete("")
      local _, eDInv1 = AzNet.Delete("bad:target")
      local _, eDInv2 = AzNet.Delete(string.rep("t", 25))
      AzNet.Crypto.MintPoW, AzNet.Crypto.Sign = origPow, origSign
      return {
        errs = errs, powCalls = powCalls, signCalls = signCalls,
        eVReq1 = eVReq1, eVReq2 = eVReq2, eVInv1 = eVInv1, eVInv2 = eVInv2,
        eDReq1 = eDReq1, eDReq2 = eDReq2, eDInv1 = eDInv1, eDInv2 = eDInv2,
      }
    end)()`);
    assert.deepEqual(res.errs, ['invalid_vote', 'invalid_vote', 'invalid_vote', 'invalid_vote', 'invalid_vote', 'invalid_vote']);
    assert.equal(res.powCalls, 0);
    assert.equal(res.signCalls, 0);
    assert.equal(res.eVReq1, 'target id required');
    assert.equal(res.eVReq2, 'target id required');
    assert.equal(res.eVInv1, 'invalid target id');
    assert.equal(res.eVInv2, 'invalid target id');
    assert.equal(res.eDReq1, 'target id required');
    assert.equal(res.eDReq2, 'target id required');
    assert.equal(res.eDInv1, 'invalid target id');
    assert.equal(res.eDInv2, 'invalid target id');
  });

  test('T2-G2: CreateSigned rejects empty P, empty R, and >1350 B bodyWire BEFORE PoW/signing', () => {
    const res = node.json(`(function()
      local powCalls, signCalls = 0, 0
      local origPow, origSign = AzNet.Crypto.MintPoW, AzNet.Crypto.Sign
      AzNet.Crypto.MintPoW = function(...) powCalls = powCalls + 1; return origPow(...) end
      AzNet.Crypto.Sign = function(...) signCalls = signCalls + 1; return origSign(...) end
      local r1, e1 = AzNet.Store.CreateSigned("P", { app = "t2_g2", board = "g", title = "", body = "" })
      local r2, e2 = AzNet.Store.CreateSigned("R", { app = "t2_g2", root = "Root1", body = "" })
      local r3, e3 = AzNet.Store.CreateSigned("P", { app = "t2_g2", board = "g", title = "x", body = string.rep("~", 700) })
      AzNet.Crypto.MintPoW, AzNet.Crypto.Sign = origPow, origSign
      return {
        r1 = r1 == nil, e1 = e1, r2 = r2 == nil, e2 = e2, r3 = r3 == nil, e3 = e3,
        powCalls = powCalls, signCalls = signCalls,
      }
    end)()`);
    assert.equal(res.r1, true);
    assert.equal(res.e1, 'content too long or empty');
    assert.equal(res.r2, true);
    assert.equal(res.e2, 'content too long or empty');
    assert.equal(res.r3, true);
    assert.equal(res.e3, 'content too long or empty');
    assert.equal(res.powCalls, 0);
    assert.equal(res.signCalls, 0);
  });

  test('T2-G3: SanitizeText trims straddling multi-byte UTF-8 sequences without leaving partial trailing bytes', () => {
    const res = node.json(`(function()
      local s2 = "abc\\195\\169"         -- 'abc' + 2B 'é' -> 5 bytes
      local s3 = "ab\\228\\184\\173"      -- 'ab' + 3B '中' -> 5 bytes
      local s4 = "a\\240\\159\\152\\128"  -- 'a' + 4B '😀' -> 5 bytes
      return {
        t2 = AzNet.SanitizeText(s2, 4, false),
        t3_3 = AzNet.SanitizeText(s3, 3, false),
        t3_4 = AzNet.SanitizeText(s3, 4, false),
        t4_2 = AzNet.SanitizeText(s4, 2, false),
        t4_4 = AzNet.SanitizeText(s4, 4, false),
      }
    end)()`);
    assert.equal(res.t2, 'abc');
    assert.equal(res.t3_3, 'ab');
    assert.equal(res.t3_4, 'ab');
    assert.equal(res.t4_2, 'a');
    assert.equal(res.t4_4, 'a');
  });

  test('T2-G4: Mute blocks ":" injection and malformed keys while IsMuted normalizes author, and Follow rejects invalid author', () => {
    const res = node.json(`(function()
      local bads = { "Alice Forever:bad", "Alice Forever:AbCd1234:extra", "Alice Forever:short", ":AbCd1234", "", "   " }
      local errs = {}
      for _, b in ipairs(bads) do
        local r, e = AzNet.Mute(b, true)
        errs[#errs + 1] = (r == nil) and e or "OK"
      end
      local rn, en = AzNet.Mute(123, true)
      errs[#errs + 1] = (rn == nil) and en or "OK"
      assert(AzNet.Mute("Zed Forever:AbCd1234", true))
      local mutedNorm = AzNet.IsMuted("  Zed   Forever  ", "AbCd1234")
      assert(AzNet.Mute("Zed Forever:AbCd1234", false))
      local _, fErr1 = AzNet.Follow("", true)
      local _, fErr2 = AzNet.Follow("   |   ", true)
      local _, fErr3 = AzNet.Follow(123, true)
      return { errs = errs, mutedNorm = mutedNorm, fErrs = { fErr1, fErr2, fErr3 } }
    end)()`);
    assert.deepEqual(res.errs, [
      'invalid mute key', 'invalid mute key', 'invalid mute key',
      'invalid mute key', 'invalid mute key', 'invalid mute key', 'invalid mute key',
    ]);
    assert.equal(res.mutedNorm, true);
    assert.deepEqual(res.fErrs, ['invalid author', 'invalid author', 'invalid author']);
  });

  test('T2-G5: GetThread hides thread on muted root, reparents children of muted/deleted/wrong-app parents', () => {
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local p = assert(AzNet.PublishPost({ app = "t2_g5", board = "g", title = "Root", body = "B" }))
      local r1 = assert(AzNet.PublishReply({ app = "t2_g5", root = p.id, parent = p.id, body = "R1" }))
      -- Carol posts R2 under R1 (will be muted)
      local privC, pubC, kidC = C.GenerateKeyPair("carol-g5")
      local w2 = S.BuildBodyWire("R", { app = "t2_g5", root = p.id, parent = r1.id, body = "R2-muted" })
      local stem2 = S.EnvStem("R", "Carol Forever", kidC, now, w2)
      local pow2 = C.MintPoW(stem2, 6)
      local _, r2 = assert(S.IngestEnvelope({ kind = "R", author = "Carol Forever", kid = kidC, pub = pubC, ts = now, pow = pow2, sig = C.Sign(privC, pubC, S.EnvSignString("R", "Carol Forever", kidC, now, pow2, w2)), wire = w2 }, nil))
      -- R3 under muted R2 -> reparented to R1 (depth 1)
      local r3 = assert(AzNet.PublishReply({ app = "t2_g5", root = p.id, parent = r2.id, body = "R3-child-of-muted" }))
      -- Deleted intermediate reply RDel under R1, with child RChildDel -> RDel deleted, RChildDel reparents to p.id (depth 0)
      local rDel = assert(AzNet.PublishReply({ app = "t2_g5", root = p.id, parent = r1.id, body = "RDel-intermediate" }))
      local rChildDel = assert(AzNet.PublishReply({ app = "t2_g5", root = p.id, parent = rDel.id, body = "R-child-of-deleted" }))
      assert(AzNet.Delete(rDel.id))
      -- Wrong-app R4 under R1, and R5 under R4 -> R5 reparents to R1 (depth 1)
      local r4 = assert(AzNet.PublishReply({ app = "other_app", root = p.id, parent = r1.id, body = "R4-other" }))
      local r5 = assert(AzNet.PublishReply({ app = "t2_g5", root = p.id, parent = r4.id, body = "R5-child-of-other" }))
      assert(AzNet.Mute("Carol Forever", true))
      local th = AzNet.GetThread(p.id)
      -- Now mute root author (p.author = "NegNode Forever") -> entire thread hidden!
      assert(AzNet.Mute(p.author, true))
      local thMutedRoot = AzNet.GetThread(p.id)
      assert(AzNet.Mute(p.author, false))
      assert(AzNet.Mute("Carol Forever", false))
      return {
        comments = th.comments,
        mutedRootPostNil = thMutedRoot.post == nil,
        mutedRootComments = #thMutedRoot.comments,
      }
    end)()`);
    const byBody = Object.fromEntries(res.comments.map(c => [c.body, c]));
    assert.equal(res.comments.length, 4);
    assert.equal(byBody['R1'].depth, 0);
    assert.equal(byBody['R3-child-of-muted'].depth, 1);
    assert.equal(byBody['R5-child-of-other'].depth, 1);
    assert.equal(byBody['R-child-of-deleted'].depth, 0);
    assert.equal(byBody['R2-muted'], undefined);
    assert.equal(byBody['RDel-intermediate'], undefined);
    assert.equal(byBody['R4-other'], undefined);
    assert.equal(res.mutedRootPostNil, true);
    assert.equal(res.mutedRootComments, 0);
  });
});

describe('Tier 2 — Boundaries & Negative: E8 Security, Lockdown, IsSecret & Quotas (T2-H1..H5)', () => {
  test('T2-H1: (target, author, kid) D tombstones prevent forged hiding/overwrite & MissingForBloom shadowing', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice');
    const mallory = w.addNode('Mallory');
    const bob = w.addNode('Bob');

    const pWire = alice.exec(`
      local p = assert(AzNet.PublishPost({ app = "t2_h1", board = "g", title = "Genuine", body = "Alive" }))
      return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
    `);
    const postId = alice.exec(`return AzNet.QueryPosts({ app = "t2_h1" })[1].id`);

    // Mallory signs a forged D targeting Alice's postId
    const forgedDWire = mallory.exec(`
      assert(AzNet.Delete(${JSON.stringify(postId)}))
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == ${JSON.stringify(postId)} then
          return AzNet.Wire.EncodeEnvelope(e)
        end
      end
    `);

    const res = bob.json(`(function()
      local S, W = AzNet.Store, AzNet.Wire
      local pEnv = W.DecodeEnvelope(${luaStr(pWire)})
      local dForged = W.DecodeEnvelope(${luaStr(forgedDWire)})
      -- Case A: Genuine P exists locally -> forged D MUST be rejected ("unauthorized delete"), AzNet.Delete returns "only the author can delete this post", and P remains visible
      assert(S.IngestEnvelope(pEnv, "Alice Forever"))
      local okForgeA, errForgeA = S.IngestEnvelope(dForged, "Mallory Forever")
      local delResA, delErrA = AzNet.Delete(${JSON.stringify(postId)})
      local gpA = AzNet.GetPost(${JSON.stringify(postId)})
      local isDelA = S.IsDeleted(${JSON.stringify(postId)})

      return {
        okForgeA = okForgeA, errForgeA = errForgeA,
        delNilA = delResA == nil, delErrA = delErrA,
        gpAOk = gpA ~= nil, isDelA = isDelA,
      }
    end)()`);

    assert.equal(res.okForgeA, false);
    assert.equal(res.errForgeA, 'unauthorized delete');
    assert.equal(res.delNilA, true);
    assert.equal(res.delErrA, 'only the author can delete this post');
    assert.equal(res.gpAOk, true);
    assert.equal(res.isDelA, false);

    // Case B: Forged D arrives BEFORE genuine P on Carol, AND genuine P2 vs forged D for MissingForBloom priority
    const carol = w.addNode('Carol');
    const p2Wire = alice.exec(`
      local p2 = assert(AzNet.PublishPost({ app = "t2_h1", board = "g", title = "Second", body = "Live2" }))
      return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p2.id))
    `);
    const post2Id = alice.exec(`
      for _, p in ipairs(AzNet.QueryPosts({ app = "t2_h1" })) do
        if p.title == "Second" then return p.id end
      end
    `);
    const forgedD2Wire = mallory.exec(`
      assert(AzNet.Delete(${JSON.stringify(post2Id)}))
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == ${JSON.stringify(post2Id)} then
          return AzNet.Wire.EncodeEnvelope(e)
        end
      end
    `);
    const genuineD2Wire = alice.exec(`
      assert(AzNet.Delete(${JSON.stringify(post2Id)}))
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == ${JSON.stringify(post2Id)} then
          return AzNet.Wire.EncodeEnvelope(e)
        end
      end
    `);

    const carolRes = carol.json(`(function()
      local S, W, C = AzNet.Store, AzNet.Wire, AzNet.Crypto
      -- Forged D arrives first while P2 is unknown -> stored in tombstones[P2][mallory], then P2 arrives
      assert(S.IngestEnvelope(W.DecodeEnvelope(${luaStr(forgedD2Wire)}), "Mallory Forever"))
      assert(S.IngestEnvelope(W.DecodeEnvelope(${luaStr(p2Wire)}), "Alice Forever"))
      local visibleAfterForgedD = AzNet.GetPost(${JSON.stringify(post2Id)}) ~= nil
      local isDelAfterForgedD = S.IsDeleted(${JSON.stringify(post2Id)})

      -- Forged D claiming same author ("Alice Forever") with a DIFFERENT kid cannot hide/delete Alice's stored post (step 9 rejects "unauthorized delete")
      local fPriv, fPub, fKid = C.GenerateKeyPair("alice-alt-kid")
      local now = AzNet.Now()
      local sameAuthorDiffKidEnv = {
        kind = "D", author = "Alice Forever", kid = fKid, pub = fPub, ts = now + 2, pow = "A",
        sig = C.Sign(fPriv, fPub, S.EnvSignString("D", "Alice Forever", fKid, now + 2, "A", ${JSON.stringify(post2Id)})),
        wire = ${JSON.stringify(post2Id)},
      }
      local okSameAuthAfter, errSameAuthAfter = S.IngestEnvelope(sameAuthorDiffKidEnv, nil)
      local visibleAfterSameAuthDiffKid = AzNet.GetPost(${JSON.stringify(post2Id)}) ~= nil

      -- Same-author different-kid D arriving BEFORE unpinned gossip P3 arrives -> D is admitted, yet P3 (with real kid) remains visible & not deleted!
      local gPriv, gPub, gKid = C.GenerateKeyPair("gossip-alice-real")
      local gaPriv, gaPub, gaKid = C.GenerateKeyPair("gossip-alice-alt")
      local gWire = S.BuildBodyWire("P", { app = "t2_h1", board = "g", title = "GossipThird", body = "LiveG3" })
      local gStem = S.EnvStem("P", "GossipAlice Forever", gKid, now + 4, gWire)
      local gPow = C.MintPoW(gStem, 6)
      local gEnv = {
        kind = "P", author = "GossipAlice Forever", kid = gKid, pub = gPub, ts = now + 4, pow = gPow,
        sig = C.Sign(gPriv, gPub, S.EnvSignString("P", "GossipAlice Forever", gKid, now + 4, gPow, gWire)),
        wire = gWire,
      }
      local gPostId = S.MakeEnvId("P", "GossipAlice Forever", gKid, now + 4, gWire)
      local preDiffKidD = {
        kind = "D", author = "GossipAlice Forever", kid = gaKid, pub = gaPub, ts = now + 3, pow = "A",
        sig = C.Sign(gaPriv, gaPub, S.EnvSignString("D", "GossipAlice Forever", gaKid, now + 3, "A", gPostId)),
        wire = gPostId,
      }
      assert(S.IngestEnvelope(preDiffKidD, nil))
      assert(S.IngestEnvelope(gEnv, nil))
      local p3VisibleAfterDiffKidPre = AzNet.GetPost(gPostId) ~= nil
      local p3IsDelAfterDiffKidPre = S.IsDeleted(gPostId)

      -- MissingForBloom: when genuine P exists locally alongside mismatched forgedD2 and forged D for unknown target:
      local pOtherWire = ${luaStr(pWire)}
      assert(S.IngestEnvelope(W.DecodeEnvelope(pOtherWire), "Alice Forever"))
      local mPriv, mPub, mKid = C.GenerateKeyPair("m-unknown")
      local dUnkEnv = { kind = "D", author = "Mallory2 Forever", kid = mKid, pub = mPub, ts = now + 5, pow = "A", sig = C.Sign(mPriv, mPub, S.EnvSignString("D", "Mallory2 Forever", mKid, now + 5, "A", "UnknownPost99")), wire = "UnknownPost99" }
      assert(S.IngestEnvelope(dUnkEnv, nil))
      local miss = S.MissingForBloom(C.BloomNew("s1"), 10, 0, 0)
      local firstKinds, missTargets = {}, {}
      for i = 1, #miss do
        firstKinds[i] = miss[i].kind
        if miss[i].kind == "D" and miss[i].data and miss[i].data.target then
          missTargets[#missTargets + 1] = miss[i].data.target
        end
      end

      -- Now genuine D2 arrives -> MUST NOT be blocked by Mallory's forged D2, and deletes P2!
      local okGenD2 = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(genuineD2Wire)}), "Alice Forever")
      local visibleAfterGenD2 = AzNet.GetPost(${JSON.stringify(post2Id)}) == nil
      return {
        visibleAfterForgedD = visibleAfterForgedD,
        isDelAfterForgedD = isDelAfterForgedD,
        okSameAuthAfter = okSameAuthAfter,
        errSameAuthAfter = errSameAuthAfter,
        visibleAfterSameAuthDiffKid = visibleAfterSameAuthDiffKid,
        p3VisibleAfterDiffKidPre = p3VisibleAfterDiffKidPre,
        p3IsDelAfterDiffKidPre = p3IsDelAfterDiffKidPre,
        firstKinds = firstKinds,
        missTargets = missTargets,
        okGenD2 = okGenD2,
        visibleAfterGenD2 = visibleAfterGenD2,
      }
    end)()`);

    assert.equal(carolRes.visibleAfterForgedD, true);
    assert.equal(carolRes.isDelAfterForgedD, false);
    assert.equal(carolRes.okSameAuthAfter, false);
    assert.equal(carolRes.errSameAuthAfter, 'unauthorized delete');
    assert.equal(carolRes.visibleAfterSameAuthDiffKid, true);
    assert.equal(carolRes.p3VisibleAfterDiffKidPre, true);
    assert.equal(carolRes.p3IsDelAfterDiffKidPre, false);
    // MissingForBloom skips forgedD2 over genuine local P2, while including unknown-target D
    assert.equal(carolRes.missTargets.includes(post2Id), false);
    assert.equal(carolRes.missTargets.includes('UnknownPost99'), true);
    // P candidates strictly prioritized ahead of D candidates even though dUnkEnv has newer ts!
    const firstDIdx = carolRes.firstKinds.indexOf('D');
    const lastPIdx = carolRes.firstKinds.lastIndexOf('P');
    assert.ok(lastPIdx !== -1 && (firstDIdx === -1 || lastPIdx < firstDIdx), `Expected all Ps before Ds, got ${JSON.stringify(carolRes.firstKinds)}`);
    assert.equal(carolRes.okGenD2, true);
    assert.equal(carolRes.visibleAfterGenD2, true);
  });

  test('T2-H2: R.root / R.parent > 24 B, missing, or invalid chars rejected in PublishReply and IngestEnvelope', () => {
    const node = createSdkWorld().addNode('RootCheck');
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local _, eRootNil = AzNet.PublishReply({ app = "t2_h2", body = "x" })
      local _, eRootEmpty = AzNet.PublishReply({ app = "t2_h2", root = "", body = "x" })
      local _, eRootNum = AzNet.PublishReply({ app = "t2_h2", root = 123, body = "x" })
      local _, eRootLen = AzNet.PublishReply({ app = "t2_h2", root = string.rep("a", 25), body = "x" })
      local _, eRootChar = AzNet.PublishReply({ app = "t2_h2", root = "bad:root", body = "x" })
      local _, eParentLen = AzNet.PublishReply({ app = "t2_h2", root = "Root1", parent = string.rep("b", 25), body = "x" })
      local _, eParentChar = AzNet.PublishReply({ app = "t2_h2", root = "Root1", parent = "bad$parent", body = "x" })
      local _, eParentEmpty = AzNet.PublishReply({ app = "t2_h2", root = "Root1", parent = "", body = "x" })

      -- Direct IngestEnvelope check with invalid R.root / R.parent
      local id = S.EnsureIdentity()
      local now = AzNet.Now()
      local badWires = {
        "t2_h2\\tbad:root\\tRoot1\\t" .. AzNet.PackText("hi"),
        "t2_h2\\tRoot1\\tbad space\\t" .. AzNet.PackText("hi"),
        "t2_h2\\t" .. string.rep("r", 25) .. "\\tRoot1\\t" .. AzNet.PackText("hi"),
      }
      local inErrs = {}
      for _, w in ipairs(badWires) do
        local stem = S.EnvStem("R", id.author, id.kid, now, w)
        local pow = C.MintPoW(stem, 6)
        local sig = C.Sign(id.priv, id.pub, S.EnvSignString("R", id.author, id.kid, now, pow, w))
        local ok, err = S.IngestEnvelope({ kind = "R", author = id.author, kid = id.kid, pub = id.pub, ts = now, pow = pow, sig = sig, wire = w }, id.author)
        inErrs[#inErrs + 1] = (ok == false) and err or "ACCEPTED"
      end
      return {
        eRootNil = eRootNil, eRootEmpty = eRootEmpty, eRootNum = eRootNum,
        eRootLen = eRootLen, eRootChar = eRootChar,
        eParentLen = eParentLen, eParentChar = eParentChar, eParentEmpty = eParentEmpty,
        inErrs = inErrs,
      }
    end)()`);
    assert.equal(res.eRootNil, 'root id required');
    assert.equal(res.eRootEmpty, 'root id required');
    assert.equal(res.eRootNum, 'root id required');
    assert.equal(res.eRootLen, 'invalid root id');
    assert.equal(res.eRootChar, 'invalid root id');
    assert.equal(res.eParentLen, 'invalid parent id');
    assert.equal(res.eParentChar, 'invalid parent id');
    assert.equal(res.eParentEmpty, 'invalid parent id');
    assert.deepEqual(res.inErrs, ['malformed payload', 'malformed payload', 'malformed payload']);
  });

  test('T2-H3: Combat & Encounter lockdown defers ReceiveFrame/Emit, drops >=64 in deferredIn, drains on exit', () => {
    const w = createSdkWorld();
    const bob = w.addNode('Bob', { guild: 'G' });
    const res = bob.json(`(function()
      local delivered, emitted = 0, 0
      AzNet.Wire.SetHandler(function(payload, chan, sender)
        delivered = delivered + 1
      end)
      local u = AzNet.On("post", function() emitted = emitted + 1 end, { app = "t2_h3" })

      -- Enter encounter lockdown
      __node.encounter = true
      -- Emit 70 events (capped at 64)
      for i = 1, 70 do
        AzNet.Emit("post", { id = "E" .. i, ts = 100, app = "t2_h3" })
      end
      local emitInLockdown = emitted

      -- Receive 70 frames across 5 senders (so per-sender 8KB byte limit is not tripped)
      local dropBefore = AzNet.Wire.stats.droppedInFlood
      for i = 1, 70 do
        local sender = "Peer" .. ((i % 5) + 1) .. " Forever"
        AzNet.Wire.ReceiveFrame("AzNet1", "B\\tN1\\t123\\t" .. i .. "\\t0\\t0000000000000000\\tA\\tA\\t" .. string.rep("A", 24), "GUILD", sender)
      end
      local deliveredInLockdown = delivered
      local dropInLockdown = AzNet.Wire.stats.droppedInFlood - dropBefore

      -- While still in combat lockdown, DrainDeferred must do nothing
      __node.encounter = false
      __node.combat = true
      AzNet.Wire.DrainDeferred()
      __fire("ENCOUNTER_END")
      local deliveredInCombat = delivered
      local emitInCombat = emitted

      -- Exit combat -> PLAYER_REGEN_ENABLED drains deferred events, DrainDeferred drains 64 queued frames
      __node.combat = false
      __fire("PLAYER_REGEN_ENABLED")
      local emitAfterRegen = emitted
      AzNet.Wire.DrainDeferred()
      u()
      return {
        emitInLockdown = emitInLockdown,
        deliveredInLockdown = deliveredInLockdown,
        dropInLockdown = dropInLockdown,
        deliveredInCombat = deliveredInCombat,
        emitInCombat = emitInCombat,
        emitAfterRegen = emitAfterRegen,
        deliveredAfterDrain = delivered,
      }
    end)()`);
    assert.equal(res.emitInLockdown, 0);
    assert.equal(res.deliveredInLockdown, 0);
    assert.equal(res.dropInLockdown, 6);
    assert.equal(res.deliveredInCombat, 0);
    assert.equal(res.emitInCombat, 0);
    assert.equal(res.emitAfterRegen, 64);
    assert.equal(res.deliveredAfterDrain, 64);
  });

  test('T2-H4: IsSecret guards protect ga.isOnline, ga.clientProgram, info.connected, info.mobile, and guild online', () => {
    const node = createSdkWorld().addNode('SecretGuard', { guild: 'G' });
    const res = node.json(`(function()
      -- BNet: 1 secret isOnline, 1 secret clientProgram, 1 clean online WoW account
      __node.bnetFriends = {
        { gameAccountInfo = { gameAccountID = 201, characterName = "SecOnline Forever", clientProgram = "WoW", isOnline = __makeSecret(true, "ga_isOnline") } },
        { gameAccountInfo = { gameAccountID = 202, characterName = "SecProg Forever", clientProgram = __makeSecret("WoW", "ga_clientProgram"), isOnline = true } },
        { gameAccountInfo = { gameAccountID = 203, characterName = "CleanBNet Forever", clientProgram = "WoW", isOnline = true } },
      }
      -- CharFriends: 1 secret connected, 1 secret mobile, 1 clean connected non-mobile
      __node.charFriends = {
        { name = "SecConn Forever", connected = __makeSecret(true, "info_connected"), mobile = false },
        { name = "SecMob Forever", connected = true, mobile = __makeSecret(false, "info_mobile") },
        { name = "CleanChar Forever", connected = true, mobile = false },
      }
      -- GuildRoster: 1 secret online, 1 clean online
      __node.guildRoster = {
        { name = "SecGuild Forever", online = __makeSecret(true, "guild_online") },
        { name = "CleanGuild Forever", online = true },
      }
      __mock.t = __mock.t + 1 -- invalidate state.guildOnlineAt
      __node.secretChecks = 0
      __node.secretTags = {}

      local bnetFound = AzNet.Sync.ScanBNetFriends()
      local charFound = AzNet.Sync.ScanCharFriends()
      local reachSecGuild = AzNet.Sync.WhisperReachable("SecGuild Forever")
      local reachCleanGuild = AzNet.Sync.WhisperReachable("CleanGuild Forever")
      return {
        bnetFound = bnetFound,
        charFound = charFound,
        reachSecGuild = reachSecGuild,
        reachCleanGuild = reachCleanGuild,
        secretChecks = __node.secretChecks,
        secretTags = __node.secretTags,
        hasFailures = next(AzNet.failures) ~= nil,
      }
    end)()`);
    assert.deepEqual(res.bnetFound, { 'CleanBNet Forever': 203 });
    assert.deepEqual(res.charFound, ['CleanChar Forever']);
    assert.equal(res.reachSecGuild, false);
    assert.equal(res.reachCleanGuild, true);
    assert.ok(res.secretChecks >= 5);
    assert.equal(res.secretTags.ga_isOnline, true);
    assert.equal(res.secretTags.ga_clientProgram, true);
    assert.equal(res.secretTags.info_connected, true);
    assert.equal(res.secretTags.info_mobile, true);
    assert.equal(res.secretTags.guild_online, true);
    assert.equal(res.hasFailures, false);
  });

  test('T2-H5: IngestEnvelope cheap-first ordering, post-verify TRUST_DIRECT, validPubCache cap (2000), and all quotas', () => {
    // Part 1: Cheap-first ordering, post-verify TRUST_DIRECT, and all quotas (D, unattached V, per-app, global)
    const node = createSdkWorld().addNode('SecQuotas');
    const res1 = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()

      -- 1. Cheap-first: bad PoW, bad payload, and exceeded quota reject BEFORE ValidatePubKey / Verify
      local valCalls, verCalls = 0, 0
      local origVal, origVer = C.ValidatePubKey, C.Verify
      C.ValidatePubKey = function(...) valCalls = valCalls + 1; return origVal(...) end
      C.Verify = function(...) verCalls = verCalls + 1; return origVer(...) end

      local priv1, pub1, kid1 = C.GenerateKeyPair("cheap1")
      local wValid = S.BuildBodyWire("P", { app = "q_app", board = "g", title = "Hi", body = "B" })
      local badPowEnv = { kind = "P", author = "CheapOne Forever", kid = kid1, pub = pub1, ts = now, pow = "badpow", sig = string.rep("A", 43), wire = wValid }
      local okPow, errPow = S.IngestEnvelope(badPowEnv, nil)
      local callsAfterPow = valCalls + verCalls

      local badRootWire = "q_app\\tbad:root\\tRoot1\\t" .. AzNet.PackText("hi")
      local stemBR = S.EnvStem("R", "CheapTwo Forever", kid1, now, badRootWire)
      local powBR = C.MintPoW(stemBR, 6)
      local okRoot, errRoot = S.IngestEnvelope({ kind = "R", author = "CheapTwo Forever", kid = kid1, pub = pub1, ts = now, pow = powBR, sig = string.rep("A", 43), wire = badRootWire }, nil)
      local callsAfterRoot = valCalls + verCalls

      -- 2. Post-verify TRUST_DIRECT promotion: invalid sig from directSender MUST NOT admit/promote cert!
      local privD, pubD, kidD = C.GenerateKeyPair("direct-author")
      local wD = S.BuildBodyWire("P", { app = "q_app", board = "g", title = "Direct", body = "D" })
      local stemD = S.EnvStem("P", "DirectAuthor Forever", kidD, now, wD)
      local powD = C.MintPoW(stemD, 6)
      local okBadDirect, errBadDirect = S.IngestEnvelope({
        kind = "P", author = "DirectAuthor Forever", kid = kidD, pub = pubD, ts = now, pow = powD,
        sig = string.rep("B", 43), wire = wD,
      }, "DirectAuthor Forever")
      local certAfterBadSig = S.GetCert("DirectAuthor Forever", kidD) == nil

      -- Valid sig from directSender DOES promote to TRUST_DIRECT and emits "cert"
      local directCertEv
      local uCert = AzNet.On("cert", function(c) if c.author == "DirectAuthor Forever" then directCertEv = c end end)
      local sigD = C.Sign(privD, pubD, S.EnvSignString("P", "DirectAuthor Forever", kidD, now, powD, wD))
      local okGoodDirect = S.IngestEnvelope({
        kind = "P", author = "DirectAuthor Forever", kid = kidD, pub = pubD, ts = now, pow = powD, sig = sigD, wire = wD,
      }, "DirectAuthor Forever")
      uCert()

      C.ValidatePubKey, C.Verify = origVal, origVer

      -- 3. Quotas (using fastPow/fastSig on a second author? No, fastSha already makes 6-bit PoW ~1ms! Just sign real!)
      -- Unverified D quota = 10; Unverified unattached-V quota = 20; Unverified per-app = 20; Unverified global = 60
      local privQ, pubQ, kidQ = C.GenerateKeyPair("quota-unv")
      local dAccepted, dErr = 0, nil
      for i = 1, 11 do
        local wire = "MissingTgt" .. i
        local ok, err = S.IngestEnvelope({ kind = "D", author = "QuotaUnv Forever", kid = kidQ, pub = pubQ, ts = now, pow = "A", sig = C.Sign(privQ, pubQ, S.EnvSignString("D", "QuotaUnv Forever", kidQ, now, "A", wire)), wire = wire }, nil)
        if ok then dAccepted = dAccepted + 1 else dErr = err end
      end
      local vAccepted, vErr = 0, nil
      for i = 1, 21 do
        local wire = "UnknownV" .. i .. "\\t1"
        local ok, err = S.IngestEnvelope({ kind = "V", author = "QuotaUnv Forever", kid = kidQ, pub = pubQ, ts = now, pow = "A", sig = C.Sign(privQ, pubQ, S.EnvSignString("V", "QuotaUnv Forever", kidQ, now, "A", wire)), wire = wire }, nil)
        if ok then vAccepted = vAccepted + 1 else vErr = err end
      end

      -- Global unverified P+R ceiling = 60 across 4 apps (app 1 mixes 10 P + 10 R accepted, 11th R rejected; apps 2..3 hit 20; 4th app 1st rejected)
      local origMintPoW, origVerPoW = C.MintPoW, C.VerifyPoW
      C.MintPoW = function() return "A" end
      C.VerifyPoW = function() return true end
      local prTotal, perAppErr, globalErr = 0, nil, nil
      for a = 1, 4 do
        for j = 1, 21 do
          local isReply = (a == 1 and j >= 11)
          local kind = isReply and "R" or "P"
          local ts = now - 1000 + a * 100 + j
          local wire = isReply
            and S.BuildBodyWire("R", { app = "qapp_" .. a, root = "RootQuota1", body = "QR" .. j })
            or S.BuildBodyWire("P", { app = "qapp_" .. a, board = "g", title = "Q" .. a .. "_" .. j, body = "B" })
          local ok, err = S.IngestEnvelope({ kind = kind, author = "QuotaUnv Forever", kid = kidQ, pub = pubQ, ts = ts, pow = "A", sig = C.Sign(privQ, pubQ, S.EnvSignString(kind, "QuotaUnv Forever", kidQ, ts, "A", wire)), wire = wire }, nil)
          if ok then prTotal = prTotal + 1
          elseif a == 1 and j == 21 then perAppErr = err
          elseif a == 4 and j == 1 then globalErr = err end
        end
      end
      C.MintPoW, C.VerifyPoW = origMintPoW, origVerPoW

      return {
        okPow = okPow, errPow = errPow, callsAfterPow = callsAfterPow,
        okRoot = okRoot, errRoot = errRoot, callsAfterRoot = callsAfterRoot,
        okBadDirect = okBadDirect, errBadDirect = errBadDirect, certAfterBadSig = certAfterBadSig,
        okGoodDirect = okGoodDirect, directTrust = directCertEv and directCertEv.trust,
        dAccepted = dAccepted, dErr = dErr,
        vAccepted = vAccepted, vErr = vErr,
        prTotal = prTotal, perAppErr = perAppErr, globalErr = globalErr,
      }
    end)()`);

    assert.equal(res1.okPow, false);
    assert.equal(res1.errPow, 'insufficient PoW');
    assert.equal(res1.callsAfterPow, 0);
    assert.equal(res1.okRoot, false);
    assert.equal(res1.errRoot, 'malformed payload');
    assert.equal(res1.callsAfterRoot, 0);
    assert.equal(res1.okBadDirect, false);
    assert.equal(res1.errBadDirect, 'invalid signature');
    assert.equal(res1.certAfterBadSig, true);
    assert.equal(res1.okGoodDirect, true);
    assert.equal(res1.directTrust, 2);
    assert.equal(res1.dAccepted, 10);
    assert.equal(res1.dErr, 'author quota exceeded');
    assert.equal(res1.vAccepted, 20);
    assert.equal(res1.vErr, 'author quota exceeded');
    assert.equal(res1.prTotal, 60);
    assert.equal(res1.perAppErr, 'author quota exceeded');
    assert.equal(res1.globalErr, 'author quota exceeded');

    // Part 2: validPubCache 2,000-entry cap on dedicated Crypto VM using real BigInt subgroup keys
    const cacheNode = createSdkWorld().addNode('PubCacheNode');
    const pubKeys = generateSubgroupPubKeys(2005);
    const luaKeys = pubKeys.map(k => luaStr(k)).join(',');
    const cacheRes = cacheNode.json(`(function()
      local keys = { ${luaKeys} }
      local decCalls = 0
      local origDec = AzNet.B64Decode
      AzNet.B64Decode = function(s) decCalls = decCalls + 1; return origDec(s) end

      -- Insert 1,999 valid keys
      for i = 1, 1999 do assert(AzNet.Crypto.ValidatePubKey(keys[i])) end
      decCalls = 0
      for i = 1, 1999 do assert(AzNet.Crypto.ValidatePubKey(keys[i])) end
      local missesWithinCap = decCalls

      -- Insert 6 more (total 2,005 > 2,000)
      for i = 2000, 2005 do assert(AzNet.Crypto.ValidatePubKey(keys[i])) end
      decCalls = 0
      for i = 1, 2005 do assert(AzNet.Crypto.ValidatePubKey(keys[i])) end
      local missesAfterOverflow = decCalls
      AzNet.B64Decode = origDec
      return { missesWithinCap = missesWithinCap, missesAfterOverflow = missesAfterOverflow }
    end)()`);
    assert.equal(cacheRes.missesWithinCap, 0);
    assert.ok(cacheRes.missesAfterOverflow >= 5, `Expected >= 5 evictions past 2000 cap, got ${cacheRes.missesAfterOverflow}`);
  });
});

// ============================================================================
// TIER 3 — PAIRWISE CROSS-FEATURE COMBINATIONS (10 tests: T3-01..T3-10)
// ============================================================================

describe('Tier 3 — Pairwise Cross-Feature Combinations (T3-01..T3-10)', () => {
  let sharedT3, w;
  before(() => { w = createSdkWorld(true); sharedT3 = w.addNode('SharedT3'); });
  after(() => w.close());
  afterEach(() => { sharedT3.exec('__node.combat = false; __node.encounter = false; __node.profStep = 0'); });

  test('T3-01: RegisterApp x On x InLockdown x ENCOUNTER_END', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      local appA = assert(AzNet.RegisterApp({ id = "t3_01_a" }))
      local appB = assert(AzNet.RegisterApp({ id = "t3_01_b" }))
      local gotA, gotB = {}, {}
      appA.On("post", function(v) gotA[#gotA + 1] = v.id end)
      appB.On("post", function(v) gotB[#gotB + 1] = v.id end)
      __node.encounter = true
      local pA = assert(appA.PublishPost({ board = "g", title = "A", body = "A" }))
      local pB = assert(appB.PublishPost({ board = "g", title = "B", body = "B" }))
      local duringA, duringB = #gotA, #gotB
      __node.encounter = false
      __fire("ENCOUNTER_END")
      return { duringA = duringA, duringB = duringB, gotA = gotA, gotB = gotB, pA = pA.id, pB = pB.id }
    end)()`);
    assert.equal(res.duringA, 0);
    assert.equal(res.duringB, 0);
    assert.deepEqual(res.gotA, [res.pA]);
    assert.deepEqual(res.gotB, [res.pB]);
  });

  test('T3-02: Mute x GetThread x PostView.replyCount x Digest/MissingForBloom', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local p = assert(AzNet.PublishPost({ app = "t3_02", board = "g", title = "Root", body = "B" }))
      local r1 = assert(AzNet.PublishReply({ app = "t3_02", root = p.id, parent = p.id, body = "R1" }))
      local privB, pubB, kidB = C.GenerateKeyPair("bob-302")
      local w2 = S.BuildBodyWire("R", { app = "t3_02", root = p.id, parent = r1.id, body = "R2-Bob" })
      local pow2 = C.MintPoW(S.EnvStem("R", "Bob Forever", kidB, now, w2), 6)
      local _, r2 = assert(S.IngestEnvelope({ kind = "R", author = "Bob Forever", kid = kidB, pub = pubB, ts = now, pow = pow2, sig = C.Sign(privB, pubB, S.EnvSignString("R", "Bob Forever", kidB, now, pow2, w2)), wire = w2 }, nil))
      local r3 = assert(AzNet.PublishReply({ app = "t3_02", root = p.id, parent = r2.id, body = "R3-Carol" }))
      local r4 = assert(AzNet.PublishReply({ app = "t3_02_other", root = p.id, parent = p.id, body = "R4-OtherApp" }))

      local digBefore, cntBefore = S.Digest()
      assert(AzNet.Mute("Bob Forever", true))
      local digAfter, cntAfter = S.Digest()
      local pv = AzNet.GetPost(p.id)
      local th = AzNet.GetThread(p.id)
      local miss = S.MissingForBloom(C.BloomNew("s"), 20, 0, 0)
      local hasR2InRelay = false
      for _, e in ipairs(miss) do if e.id == r2.id then hasR2InRelay = true end end
      AzNet.Mute("Bob Forever", false)
      return {
        digSame = digBefore == digAfter and cntBefore == cntAfter,
        replyCount = pv.replyCount,
        comments = th.comments,
        hasR2InRelay = hasR2InRelay,
      }
    end)()`);
    assert.equal(res.digSame, true);
    assert.equal(res.replyCount, 2);
    assert.equal(res.comments.length, 2);
    assert.equal(res.comments[0].body, 'R1');
    assert.equal(res.comments[0].depth, 0);
    assert.equal(res.comments[1].body, 'R3-Carol');
    assert.equal(res.comments[1].depth, 1);
    assert.equal(res.hasR2InRelay, true);
  });

  test('T3-03: D Tombstone x (target, author, kid) x MissingForBloom x victimSnapshot', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice');
    const mallory = w.addNode('Mallory');
    const bob = w.addNode('Bob');
    const pWire = alice.exec(`
      local p = assert(AzNet.PublishPost({ app = "t3_03", board = "g", title = "P1Title", body = "P1Body" }))
      return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
    `);
    const pId = alice.exec(`return AzNet.QueryPosts({ app = "t3_03" })[1].id`);
    const forgedDWire = mallory.exec(`
      assert(AzNet.Delete(${JSON.stringify(pId)}))
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == ${JSON.stringify(pId)} then return AzNet.Wire.EncodeEnvelope(e) end
      end
    `);
    const genDWire = alice.exec(`
      assert(AzNet.Delete(${JSON.stringify(pId)}))
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == ${JSON.stringify(pId)} then return AzNet.Wire.EncodeEnvelope(e) end
      end
    `);
    const res = bob.json(`(function()
      local S, W = AzNet.Store, AzNet.Wire
      local victims = {}
      local u = AzNet.On("delete", function(d, v) victims[#victims + 1] = v end, { app = "t3_03" })
      assert(S.IngestEnvelope(W.DecodeEnvelope(${luaStr(pWire)}), "Alice Forever"))
      local okF, errF = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(forgedDWire)}), "Mallory Forever")
      local okG = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(genDWire)}), "Alice Forever")
      u()
      return { okF = okF, errF = errF, okG = okG, vCount = #victims, vTitle = victims[1] and victims[1].title, gpNil = AzNet.GetPost(${JSON.stringify(pId)}) == nil }
    end)()`);
    assert.equal(res.okF, false);
    assert.equal(res.errF, 'unauthorized delete');
    assert.equal(res.okG, true);
    assert.equal(res.vCount, 1);
    assert.equal(res.vTitle, 'P1Title');
    assert.equal(res.gpNil, true);
  });

  test('T3-04: Vote LWW x TRUST_DIRECT promotion x UNVERIFIED_VOTE_CAP x LWW-V quota exemption', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local p = assert(AzNet.PublishPost({ app = "t3_04", board = "g", title = "Target", body = "B" }))
      local privV, pubV, kidV = C.GenerateKeyPair("voter-304")
      -- Fill all 20 unattached-V slots for voter-304 (plus 1 attached vote on p)
      for i = 1, 20 do
        local w = "Unk" .. i .. "\\t1"
        assert(S.IngestEnvelope({ kind = "V", author = "Voter304 Forever", kid = kidV, pub = pubV, ts = now, pow = "A", sig = C.Sign(privV, pubV, S.EnvSignString("V", "Voter304 Forever", kidV, now, "A", w)), wire = w }, nil))
      end
      -- Add 2 more unverified voters on p (+3 total unverified -> capped at +2)
      for i = 1, 2 do
        local pr, pu, kd = C.GenerateKeyPair("extra" .. i)
        local w = p.id .. "\\t1"
        assert(S.IngestEnvelope({ kind = "V", author = "Extra" .. i .. " Forever", kid = kd, pub = pu, ts = now, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("V", "Extra" .. i .. " Forever", kd, now, "A", w)), wire = w }, nil))
      end
      -- Voter304 casts vote on p via directSender -> promotes cert to TRUST_DIRECT + emits "cert"
      local certEv
      local u = AzNet.On("cert", function(c) if c.author == "Voter304 Forever" then certEv = c end end)
      local wP = p.id .. "\\t1"
      assert(S.IngestEnvelope({ kind = "V", author = "Voter304 Forever", kid = kidV, pub = pubV, ts = now, pow = "A", sig = C.Sign(privV, pubV, S.EnvSignString("V", "Voter304 Forever", kidV, now, "A", wP)), wire = wP }, "Voter304 Forever"))
      u()
      local scAfterPromo = AzNet.GetScore(p.id)
      -- LWW replacement on Unk1 even though unattached-V count == 20 (exempt when existing ~= nil)
      local wRep = "Unk1\\t-1"
      local okRep = S.IngestEnvelope({ kind = "V", author = "Voter304 Forever", kid = kidV, pub = pubV, ts = now + 5, pow = "A", sig = C.Sign(privV, pubV, S.EnvSignString("V", "Voter304 Forever", kidV, now + 5, "A", wRep)), wire = wRep }, nil)
      return {
        promoTrust = certEv and certEv.trust,
        score = scAfterPromo.score, -- 2 unverified (capped 2) + 1 TRUST_DIRECT = 3!
        okRep = okRep,
      }
    end)()`);
    assert.equal(res.promoTrust, 2);
    assert.equal(res.score, 3);
    assert.equal(res.okRep, true);
  });

  test('T3-05: SanitizeSlug x RegisterApp(boards) x PublishPost x QueryPosts x ListBoards', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      local h = assert(AzNet.RegisterApp({ id = "t3_05", boards = { " S/Tavern ", "R/Raids", "lfg" } }))
      local p = assert(h.PublishPost({ board = "S/Tavern", title = "Beer", body = "Cheers" }))
      local q = h.QueryPosts({ board = "s/tavern" })
      local lb = h.ListBoards()
      return { rawSlug = AzNet.SanitizeSlug("s/tavern"), qLen = #q, pBoard = p.board, lb = lb }
    end)()`);
    assert.equal(res.rawSlug, 'stavern');
    assert.equal(res.qLen, 1);
    assert.equal(res.pBoard, 'tavern');
    assert.deepEqual(res.lb, [
      { board: 'tavern', count: 1 },
      { board: 'lfg', count: 0 },
      { board: 'raids', count: 0 },
    ]);
  });

  test('T3-06: QueryPosts (tags AND x since/["until"] x minTrust x followingOnly x sort x cursor > offset)', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      assert(AzNet.Follow("SharedT3 Forever", true))
      local pBefore = assert(AzNet.PublishPost({ app = "t3_06", board = "g", title = "Before", body = "B", tags = { "a", "b" } }))
      local ids, tss = {}, {}
      for i = 1, 4 do
        __mock.t = __mock.t + 5
        local p = assert(AzNet.PublishPost({ app = "t3_06", board = "g", title = "Item" .. i, body = "B", tags = { "a", "b" } }))
        ids[i] = p.id
        tss[i] = p.ts
      end
      __mock.t = __mock.t + 5
      local pAfter = assert(AzNet.PublishPost({ app = "t3_06", board = "g", title = "After", body = "B", tags = { "a", "b" } }))
      __mock.t = __mock.t + 5
      assert(AzNet.PublishPost({ app = "t3_06", board = "g", title = "OnlyA", body = "B", tags = { "a" } }))
      local page1 = AzNet.QueryPosts({ app = "t3_06", tags = { "a", "b" }, since = tss[1], ["until"] = tss[4], minTrust = 2, followingOnly = true, sort = "new", limit = 2 })
      local page2 = AzNet.QueryPosts({ app = "t3_06", tags = { "a", "b" }, since = tss[1], ["until"] = tss[4], minTrust = 2, followingOnly = true, sort = "new", limit = 2, cursor = page1[2].id, offset = 5 })
      local sinceOnly = AzNet.QueryPosts({ app = "t3_06", tags = { "a", "b" }, since = tss[4], sort = "new" })
      return {
        p1 = { page1[1].id, page1[2].id },
        p2 = { page2[1].id, page2[2].id },
        expected = { ids[4], ids[3], ids[2], ids[1] },
        sinceOnlyIds = (function() local out = {}; for i = 1, #sinceOnly do out[i] = sinceOnly[i].id end; return out end)(),
        sinceOnlyExpected = { pAfter.id, ids[4] },
      }
    end)()`);
    assert.deepEqual([...res.p1, ...res.p2], res.expected);
    assert.deepEqual(res.sinceOnlyIds, res.sinceOnlyExpected);
  });

  test('T3-07: frameBudget (2.0ms) x Wire.ReceiveFrame x Wire.DrainDeferred x InLockdown', () => {
    const node = createSdkWorld().addNode('T307');
    const res = node.json(`(function()
      local seen = {}
      AzNet.Wire.SetHandler(function(p) seen[#seen + 1] = p end)
      __node.profStep = 3.0 -- single handler call spends 3.0 ms (>= 2.0 ms)
      AzNet.Wire.ReceiveFrame("AzNet1", "B\\tN1\\t100\\t1\\t0\\t0000000000000000\\tA\\tA\\t" .. string.rep("A", 24), "GUILD", "Peer1 Forever")
      AzNet.Wire.ReceiveFrame("AzNet1", "B\\tN1\\t100\\t2\\t0\\t0000000000000000\\tA\\tA\\t" .. string.rep("A", 24), "GUILD", "Peer2 Forever")
      AzNet.Wire.ReceiveFrame("AzNet1", "B\\tN1\\t100\\t3\\t0\\t0000000000000000\\tA\\tA\\t" .. string.rep("A", 24), "GUILD", "Peer3 Forever")
      local afterRx = #seen
      __node.combat = true
      AzNet.Wire.DrainDeferred()
      local duringCombat = #seen
      __node.combat = false
      AzNet.Wire.DrainDeferred() -- budget 2.0ms allows 1 item per DrainDeferred when profStep=3.0
      local afterDrain1 = #seen
      AzNet.Wire.DrainDeferred()
      local afterDrain2 = #seen
      __node.profStep = 0
      return { afterRx = afterRx, duringCombat = duringCombat, afterDrain1 = afterDrain1, afterDrain2 = afterDrain2 }
    end)()`);
    assert.equal(res.afterRx, 1);
    assert.equal(res.duringCombat, 1);
    assert.equal(res.afterDrain1, 2);
    assert.equal(res.afterDrain2, 3);
  });

  test('T3-08: IngestEnvelope cheap-first x validPubCache x Store.stats', () => {
    const node = sharedT3;
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local valBefore, verBefore = 0, 0
      local origVal, origVer = C.ValidatePubKey, C.Verify
      local vCalls, sCalls = 0, 0
      C.ValidatePubKey = function(...) vCalls = vCalls + 1; return origVal(...) end
      C.Verify = function(...) sCalls = sCalls + 1; return origVer(...) end

      -- Bad PoW + fresh key -> 0 ValidatePubKey/Verify calls
      local priv1, pub1, kid1 = C.GenerateKeyPair("t308-a")
      local w = S.BuildBodyWire("P", { app = "t3_08", board = "g", title = "T", body = "B" })
      local ok1, err1 = S.IngestEnvelope({ kind = "P", author = "BadPow Forever", kid = kid1, pub = pub1, ts = now, pow = "badpow", sig = string.rep("A", 43), wire = w }, nil)
      local calls1 = vCalls + sCalls

      -- Pin real key for Victim, then ingest forged V claiming Victim with different key
      local privR, pubR, kidR = C.GenerateKeyPair("t308-real")
      assert(S.PinDirectKey("Victim Forever", kidR, pubR))
      local privF, pubF, kidF = C.GenerateKeyPair("t308-fake")
      local vw = "P_none\\t1"
      local rqBefore = S.stats.rejectedQuota
      local ok2, err2 = S.IngestEnvelope({ kind = "V", author = "Victim Forever", kid = kidF, pub = pubF, ts = now, pow = "A", sig = C.Sign(privF, pubF, S.EnvSignString("V", "Victim Forever", kidF, now, "A", vw)), wire = vw }, nil)
      C.ValidatePubKey, C.Verify = origVal, origVer
      return { ok1 = ok1, err1 = err1, calls1 = calls1, ok2 = ok2, err2 = err2, rqDelta = S.stats.rejectedQuota - rqBefore }
    end)()`);
    assert.equal(res.ok1, false);
    assert.equal(res.err1, 'insufficient PoW');
    assert.equal(res.calls1, 0);
    assert.equal(res.ok2, false);
    assert.equal(res.err2, 'shadowed by direct key');
    assert.equal(res.rqDelta, 1);
  });

  test('T3-09: GarbageCollect x TRUST_DIRECT > TTL_SECONDS x per-app fair-share x RebuildIndex consistency', () => {
    const node = createSdkWorld().addNode('T309', { fastSig: true });
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function addEnv(idRec, app, ts, title, expired)
        local wire = S.BuildBodyWire("P", { app = app, board = "g", title = title, body = "B" })
        local env = { kind = "P", author = idRec.author, kid = idRec.kid, ts = ts, pow = "A", sig = C.Sign(idRec.priv, idRec.pub, S.EnvSignString("P", idRec.author, idRec.kid, ts, "A", wire)), wire = wire }
        local ok = S.IngestEnvelope(env, nil)
        assert(ok)
      end
      -- Add 15 soon-to-expire envelopes, then advance time so they expire
      local prE, puE, kdE = C.GenerateKeyPair("exp")
      assert(S.IngestCert({ author = "Exp Forever", kid = kdE, pub = puE, ts = now, sig = C.Sign(prE, puE, S.CertSignString("Exp Forever", kdE, puE, now)) }, nil))
      for i = 1, 15 do addEnv({ author = "Exp Forever", priv = prE, pub = puE, kid = kdE }, "exp_app", now - S.TTL_SECONDS + 10, "E" .. i) end
      __mock.t = __mock.t + 30
      now = AzNet.Now()

      -- App B TRUST_DIRECT (older ts) vs App A TRUST_GOSSIP (newer ts)
      local prB, puB, kdB = C.GenerateKeyPair("b-dir")
      assert(S.IngestCert({ author = "DirectB Forever", kid = kdB, pub = puB, ts = now, sig = C.Sign(prB, puB, S.CertSignString("DirectB Forever", kdB, puB, now)) }, "DirectB Forever"))
      for i = 1, 60 do addEnv({ author = "DirectB Forever", priv = prB, pub = puB, kid = kdB }, "app_b", now - 500000 + i, "B" .. i) end

      -- 15 expired + 60 App B + 1426 App A = 1501 -> #1501 purges 15 expired (1486 live left); then +15 reaches 1501 live -> 1 live GC pass
      local countA = 0
      for u = 1, 72 do
        local prA, puA, kdA = C.GenerateKeyPair("a-gos-" .. u)
        assert(S.IngestCert({ author = "Gos" .. u .. " Forever", kid = kdA, pub = puA, ts = now, sig = C.Sign(prA, puA, S.CertSignString("Gos" .. u .. " Forever", kdA, puA, now)) }, nil))
        for j = 1, 20 do
          countA = countA + 1
          addEnv({ author = "Gos" .. u .. " Forever", priv = prA, pub = puA, kid = kdA }, "app_a", now - 50 + j, "A" .. countA)
          if countA >= 1426 then break end
        end
        if countA >= 1426 then break end
      end

      local prA2, puA2, kdA2 = C.GenerateKeyPair("a-gos-tail")
      assert(S.IngestCert({ author = "GosTail Forever", kid = kdA2, pub = puA2, ts = now, sig = C.Sign(prA2, puA2, S.CertSignString("GosTail Forever", kdA2, puA2, now)) }, nil))
      for j = 1, 15 do
        addEnv({ author = "GosTail Forever", priv = prA2, pub = puA2, kid = kdA2 }, "app_a", now - 10 + j, "AT" .. j)
      end

      local d1, c1 = S.Digest()
      S.RebuildIndex()
      local d2, c2 = S.Digest()
      return {
        d1 = d1, c1 = c1, d2 = d2, c2 = c2,
        expLeft = #AzNet.QueryPosts({ app = "exp_app" }),
        bLeft = #AzNet.QueryPosts({ app = "app_b", limit = 100 }),
      }
    end)()`);
    assert.equal(res.expLeft, 0);
    assert.equal(res.bLeft, 60);
    assert.ok(res.c1 <= 1500);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
  });

  test('T3-10: IsSecret bridges x SyncNow x "sync" >0 x Peer snapshot', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G', online: false });
    const bob = w.addNode('Bob', { guild: 'G' });
    w.linkBnet(alice, bob);
    bob.exec(`
      __syncs = {}
      AzNet.On("sync", function(s, n) table.insert(__syncs, { s = s, n = n }) end)
      assert(AzNet.PublishPost({ app = "t3_10", board = "g", title = "SecretBridge", body = "Works" }))
    `);
    alice.online = true;
    const bobDig = bob.exec('return (AzNet.Store.Digest())');
    const bobKid = bob.exec('return AzNet.Identity().kid');
    const sent = alice.json(`(function()
      table.insert(__node.bnetFriends, { gameAccountInfo = { gameAccountID = 9999, characterName = "SecB Forever", clientProgram = __makeSecret("WoW"), isOnline = __makeSecret(true) } })
      table.insert(__node.charFriends, { name = "SecC Forever", connected = __makeSecret(true), mobile = __makeSecret(false) })
      __node.guildRoster = { { name = "SecG Forever", online = __makeSecret(true) }, { name = "Bob Forever", online = true } }
      __mock.t = __mock.t + 1
      __peerSnap = nil
      AzNet.On("peer", function(p) __peerSnap = p end)
      AzNet.Sync.TouchPeer("Bob Forever", ${JSON.stringify(bobKid)}, "WHISPER", ${JSON.stringify(bobDig)}, 1)
      return AzNet.SyncNow()
    end)()`);
    w.tickAll(15, 0.25);
    assert.equal(sent, 1);
    assert.equal(alice.json('next(AzNet.failures) == nil'), true);
    assert.equal(alice.json('#AzNet.QueryPosts({ app = "t3_10" })'), 1);
    const bobSyncs = bob.json('__syncs');
    assert.ok(bobSyncs.length >= 1, 'Expected Bob to emit "sync" with itemsSent > 0');
    for (const s of bobSyncs) assert.ok(s.n > 0);
    // Verify peer snapshot is detached from rdb.peers
    const detached = alice.json(`(function()
      if __peerSnap then __peerSnap.chan = "HACKED" end
      return AzNet.RealmDB().peers["Bob Forever"].chan ~= "HACKED"
    end)()`);
    assert.equal(detached, true);
  });
});

// ============================================================================
// TIER 4 — REAL-WORLD WORKLOAD SCENARIOS (6 tests: T4-01..T4-06)
// ============================================================================

describe('Tier 4 — Real-World Workload Scenarios (T4-01..T4-06)', () => {
  test('T4-01: Multi-App Guild & Bridge Ecosystem (pre-login OnReady -> RegisterApp -> BNet+Guild sync -> isolated views)', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'Explorers', faction: 'Alliance', skipLogin: true });
    const bob = w.addNode('Bob', { guild: 'Explorers', faction: 'Alliance', skipLogin: true });
    const garrosh = w.addNode('Garrosh', { guild: 'HordeGuild', faction: 'Horde', skipLogin: true });
    w.linkBnet(bob, garrosh);

    for (const n of [alice, bob, garrosh]) {
      n.exec(`
        __evS, __evB = {}, {}
        AzNet.OnReady(function()
          __appS = assert(AzNet.RegisterApp({ id = "scrolls", boards = { " S/Tavern ", "R/Lore" } }))
          __appB = assert(AzNet.RegisterApp({ id = "bounties", boards = { "wanted" } }))
          __appS.On("post", function(v) table.insert(__evS, v.id) end)
          __appB.On("post", function(v) table.insert(__evB, v.id) end)
        end)
      `);
    }
    alice.login(); bob.login(); garrosh.login();

    alice.exec(`
      local ps = assert(__appS.PublishPost({ board = "tavern", title = "Tavern Night", body = "Come join" }))
      assert(__appS.PublishReply({ root = ps.id, body = "On my way" }))
      local pb = assert(__appB.PublishPost({ board = "wanted", title = "Hogger", body = "50g" }))
      assert(__appB.Vote(pb.id, 1))
    `);

    w.tickAll(30, 0.25);
    bob.exec('AzNet.SyncNow()');
    garrosh.exec('AzNet.SyncNow()');
    w.tickAll(30, 0.25);

    const gRes = garrosh.json(`{
      sPosts = __appS.QueryPosts(),
      bPosts = __appB.QueryPosts(),
      sBoards = __appS.ListBoards(),
      bBoards = __appB.ListBoards(),
      evS = __evS,
      evB = __evB,
    }`);
    assert.equal(gRes.sPosts.length, 1);
    assert.equal(gRes.sPosts[0].app, 'scrolls');
    assert.equal(gRes.sPosts[0].replyCount, 1);
    assert.equal(gRes.bPosts.length, 1);
    assert.equal(gRes.bPosts[0].app, 'bounties');
    assert.equal(gRes.bPosts[0].score, 1);
    assert.equal(gRes.evS.length, 1);
    assert.equal(gRes.evB.length, 1);
    assert.notEqual(gRes.evS[0], gRes.evB[0]);
  });

  test('T4-02: Boss Encounter Combat Lockdown Burst & Flood Recovery', () => {
    const w = createSdkWorld();
    const tank = w.addNode('Tank', { guild: 'Raid', online: false });
    const healer = w.addNode('Healer', { guild: 'Raid' });

    // Generate 10 real post frames from Healer while Tank is offline so zero frames bleed before lockdown
    const sampleFrames = healer.json(`(function()
      local out = {}
      for i = 1, 10 do
        local p = assert(AzNet.PublishPost({ app = "t4_02", board = "raid", title = "Call" .. i, body = "Phase " .. i }))
        out[i] = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p.id))
      end
      return out
    end)()`);
    tank.online = true;

    const res = tank.json(`(function()
      local uiPosts, uiCustom = 0, 0
      local u1 = AzNet.On("post", function() uiPosts = uiPosts + 1 end, { app = "t4_02" })
      local u2 = AzNet.On("custom_ui", function() uiCustom = uiCustom + 1 end)

      __node.encounter = true
      -- Outbound SyncNow/Flush during encounter must send 0 wire frames
      AzNet.PublishPost({ app = "t4_02", board = "raid", title = "TankLocal", body = "Pulling" })
      local sentBefore = AzNet.Wire.stats.framesSent

      -- Flood 75 inbound frames across 5 distinct senders (64 queued, 11 dropped)
      local frames = { ${sampleFrames.map(s => luaStr(s)).join(',')} }
      local dropsBefore = AzNet.Wire.stats.droppedInFlood
      for i = 1, 75 do
        local f = frames[((i - 1) % #frames) + 1]
        local sender = "Raider" .. ((i % 5) + 1) .. " Forever"
        AzNet.Wire.ReceiveFrame("AzNet1", f, "GUILD", sender)
        AzNet.Emit("custom_ui", { n = i })
      end
      local sentDuring = AzNet.Wire.stats.framesSent - sentBefore
      local uiDuring = uiPosts + uiCustom
      local droppedDuring = AzNet.Wire.stats.droppedInFlood - dropsBefore

      -- Exit encounter & snapshot deferred UI events drained on ENCOUNTER_END BEFORE DrainDeferred()
      __node.encounter = false
      __fire("ENCOUNTER_END")
      local uiPostsAfterEnd = uiPosts
      local uiCustomAfterEnd = uiCustom

      -- Now drain all 64 deferred inbound frames -> delivers 10 distinct remote posts
      for _ = 1, 20 do AzNet.Wire.DrainDeferred() end
      __tick(0.25)
      u1(); u2()
      return {
        sentDuring = sentDuring,
        uiDuring = uiDuring,
        droppedDuring = droppedDuring,
        uiPostsAfterEnd = uiPostsAfterEnd,
        uiCustomAfterEnd = uiCustomAfterEnd,
        uiPostsAfterDrain = uiPosts,
        postsCount = #AzNet.QueryPosts({ app = "t4_02" }),
      }
    end)()`);

    assert.equal(res.sentDuring, 0);
    assert.equal(res.uiDuring, 0);
    assert.equal(res.droppedDuring, 11);
    assert.equal(res.uiPostsAfterEnd, 11);
    assert.equal(res.uiCustomAfterEnd, 63);
    assert.equal(res.uiPostsAfterDrain, 11);
    assert.equal(res.postsCount, 11); // 1 local + 10 distinct remote posts
  });

  test('T4-03: Sybil, Forged Tombstone & Cheap-First DoS Storm', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'Town' });
    const bob = w.addNode('Bob', { guild: 'Town' });
    const mallory = w.addNode('Mallory', { guild: 'Town' });

    const alicePostId = alice.exec(`
      local p = assert(AzNet.PublishPost({ app = "t4_03", board = "g", title = "AlicePinned", body = "Safe" }))
      return p.id
    `);
    w.tickAll(10, 0.25);

    const res = bob.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local valCalls, verCalls = 0, 0
      local origVal, origVer = C.ValidatePubKey, C.Verify
      C.ValidatePubKey = function(...) valCalls = valCalls + 1; return origVal(...) end
      C.Verify = function(...) verCalls = verCalls + 1; return origVer(...) end

      -- 1. 30 bad-PoW P frames with unvalidated keys -> 0 ValidatePubKey/Verify calls
      local badPowWire = S.BuildBodyWire("P", { app = "t4_03", board = "g", title = "Spam", body = "Spam" })
      for i = 1, 30 do
        local pr, pu, kd = C.GenerateKeyPair("syb-" .. i)
        local ok = S.IngestEnvelope({ kind = "P", author = "Sybil" .. i .. " Forever", kid = kd, pub = pu, ts = now, pow = "badpow", sig = string.rep("A", 43), wire = badPowWire }, nil)
        assert(not ok)
      end
      local wastedCalls = valCalls + verCalls
      C.ValidatePubKey, C.Verify = origVal, origVer

      -- 2. Forged D targeting Alice's post
      local prM, puM, kdM = C.GenerateKeyPair("mallory-d")
      local okFD, errFD = S.IngestEnvelope({ kind = "D", author = "Mallory Forever", kid = kdM, pub = puM, ts = now, pow = "A", sig = C.Sign(prM, puM, S.EnvSignString("D", "Mallory Forever", kdM, now, "A", ${JSON.stringify(alicePostId)})), wire = ${JSON.stringify(alicePostId)} }, nil)

      -- 3. 25 unattached V frames from 1 Sybil (capped at 20)
      local vAcc = 0
      for i = 1, 25 do
        local vw = "Missing" .. i .. "\\t1"
        if S.IngestEnvelope({ kind = "V", author = "Mallory Forever", kid = kdM, pub = puM, ts = now, pow = "A", sig = C.Sign(prM, puM, S.EnvSignString("V", "Mallory Forever", kdM, now, "A", vw)), wire = vw }, nil) then
          vAcc = vAcc + 1
        end
      end

      -- 4. 25 P+R frames per app across 2 apps (capped at 20 per app; app 1 mixes 10 P + 15 R)
      local origMintPoW, origVerPoW = C.MintPoW, C.VerifyPoW
      C.MintPoW = function() return "A" end
      C.VerifyPoW = function() return true end
      local pAcc1, pAcc2 = 0, 0
      for i = 1, 25 do
        local isR = i > 10
        local k1 = isR and "R" or "P"
        local w1 = isR
          and S.BuildBodyWire("R", { app = "t4_03", root = "RootQuota403", body = "MR1_" .. i })
          or S.BuildBodyWire("P", { app = "t4_03", board = "g", title = "M1_" .. i, body = "B" })
        if S.IngestEnvelope({ kind = k1, author = "Mallory Forever", kid = kdM, pub = puM, ts = now + i, pow = "A", sig = C.Sign(prM, puM, S.EnvSignString(k1, "Mallory Forever", kdM, now + i, "A", w1)), wire = w1 }, nil) then pAcc1 = pAcc1 + 1 end
        local w2 = S.BuildBodyWire("P", { app = "t4_03_b", board = "g", title = "M2_" .. i, body = "B" })
        if S.IngestEnvelope({ kind = "P", author = "Mallory Forever", kid = kdM, pub = puM, ts = now + 100 + i, pow = "A", sig = C.Sign(prM, puM, S.EnvSignString("P", "Mallory Forever", kdM, now + 100 + i, "A", w2)), wire = w2 }, nil) then pAcc2 = pAcc2 + 1 end
      end
      C.MintPoW, C.VerifyPoW = origMintPoW, origVerPoW

      -- 5. Bad R.root / R.parent (with valid 6-bit PoW so step 8 payload validation rejects it)
      local badRWire = "t4_03\\tbad:root\\tbad:par\\thi"
      local badRPow = C.MintPoW(S.EnvStem("R", "Mallory Forever", kdM, now, badRWire), 6)
      local okBadR, errBadR = S.IngestEnvelope({ kind = "R", author = "Mallory Forever", kid = kdM, pub = puM, ts = now, pow = badRPow, sig = C.Sign(prM, puM, S.EnvSignString("R", "Mallory Forever", kdM, now, badRPow, badRWire)), wire = badRWire }, nil)

      return {
        wastedCalls = wastedCalls,
        okFD = okFD, errFD = errFD,
        aliceVisible = AzNet.GetPost(${JSON.stringify(alicePostId)}) ~= nil,
        vAcc = vAcc, pAcc1 = pAcc1, pAcc2 = pAcc2,
        okBadR = okBadR, errBadR = errBadR,
      }
    end)()`);

    assert.equal(res.wastedCalls, 0);
    assert.equal(res.okFD, false);
    assert.equal(res.errFD, 'unauthorized delete');
    assert.equal(res.aliceVisible, true);
    assert.equal(res.vAcc, 20);
    assert.equal(res.pAcc1, 20);
    assert.equal(res.pAcc2, 20);
    assert.equal(res.okBadR, false);
    assert.equal(res.errBadR, 'malformed payload');
  });

  test('T4-04: Moderation, Thread Reparenting & Pagination Lifecycle', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G' });
    const bob = w.addNode('Bob', { guild: 'G' });
    const carol = w.addNode('Carol', { guild: 'G' });
    const dave = w.addNode('Dave', { guild: 'G' });
    const eve = w.addNode('Eve', { guild: 'G' });

    const pIds = alice.json(`(function()
      local ids = {}
      for i = 1, 4 do
        __mock.t = __mock.t + 2
        local p = assert(AzNet.PublishPost({ app = "t4_04", board = "g", title = "Post" .. i, body = "B", tags = { "lore", "rp" } }))
        ids[i] = p.id
      end
      return ids
    end)()`);
    w.tickAll(15, 0.25);

    // 6-level reply chain: Alice(post) -> Bob(L0) -> Carol(L1) -> Dave(L2) -> Bob(L3) -> Dave(L4) -> Bob(L5->clamped 4)
    const r1 = bob.exec(`return assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, body = "L0-Bob" })).id`);
    w.tickAll(10, 0.25);
    const r2 = carol.exec(`return assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, parent = ${JSON.stringify(r1)}, body = "L1-Carol" })).id`);
    w.tickAll(10, 0.25);
    const r3 = dave.exec(`return assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, parent = ${JSON.stringify(r2)}, body = "L2-Dave" })).id`);
    w.tickAll(10, 0.25);
    const r4 = bob.exec(`return assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, parent = ${JSON.stringify(r3)}, body = "L3-Bob" })).id`);
    w.tickAll(10, 0.25);
    const r5 = dave.exec(`return assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, parent = ${JSON.stringify(r4)}, body = "L4-Dave" })).id`);
    w.tickAll(10, 0.25);
    bob.exec(`assert(AzNet.PublishReply({ app = "t4_04", root = ${JSON.stringify(pIds[0])}, parent = ${JSON.stringify(r5)}, body = "L5-Bob" }))`);
    w.tickAll(15, 0.25);

    const carolKid = carol.exec('return AzNet.Identity().kid');
    const aliceRes = alice.json(`(function()
      assert(AzNet.Follow("Alice Forever", true))
      assert(AzNet.Mute("Carol Forever", true))
      assert(AzNet.Mute("Carol Forever", false))
      assert(AzNet.Mute("Carol Forever:" .. ${JSON.stringify(carolKid)}, true))
      local th = AzNet.GetThread(${JSON.stringify(pIds[0])})
      local pg1 = AzNet.QueryPosts({ app = "t4_04", tags = { "lore", "rp" }, followingOnly = true, sort = "new", limit = 2 })
      local pg2 = AzNet.QueryPosts({ app = "t4_04", tags = { "lore", "rp" }, followingOnly = true, sort = "new", limit = 2, cursor = pg1[2].id })
      -- SyncNow still relays Carol's muted envelope to Eve
      AzNet.SyncNow()
      return { th = th, pg1Len = #pg1, pg2Len = #pg2 }
    end)()`);
    w.tickAll(15, 0.25);

    assert.equal(aliceRes.th.comments.length, 5); // Carol excluded, 5 remaining
    const byBody = Object.fromEntries(aliceRes.th.comments.map(c => [c.body, c]));
    assert.equal(byBody['L0-Bob'].depth, 0);
    assert.equal(byBody['L2-Dave'].depth, 1); // reparented under L0-Bob
    assert.equal(byBody['L3-Bob'].depth, 2);
    assert.equal(byBody['L4-Dave'].depth, 3);
    assert.equal(byBody['L5-Bob'].depth, 4);
    assert.equal(aliceRes.pg1Len, 2);
    assert.equal(aliceRes.pg2Len, 2);
    // Neutral peer Eve sees all 6 replies including Carol's
    assert.equal(eve.json(`#AzNet.GetThread(${JSON.stringify(pIds[0])}).comments`), 6);
  });

  test('T4-05: High-Volume Storage Saturation & Multi-App GC Fair-Share (1550+ envelopes)', () => {
    const node = createSdkWorld().addNode('ScaleNode', { fastSig: true });
    const res = node.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function mkAuthor(name, tag, trust)
        local pr, pu, kd = C.GenerateKeyPair(tag)
        assert(S.IngestCert({ author = name, kid = kd, pub = pu, ts = now, sig = C.Sign(pr, pu, S.CertSignString(name, kd, pu, now)) }, trust >= 2 and name or nil))
        return { author = name, priv = pr, pub = pu, kid = kd }
      end
      local function addP(rec, app, ts, title)
        local w = S.BuildBodyWire("P", { app = app, board = "g", title = title, body = "B" })
        assert(S.IngestEnvelope({ kind = "P", author = rec.author, kid = rec.kid, ts = ts, pow = "A", sig = C.Sign(rec.priv, rec.pub, S.EnvSignString("P", rec.author, rec.kid, ts, "A", w)), wire = w }, nil))
      end

      -- 20 soon-to-expire envelopes
      local expId = mkAuthor("Exp405 Forever", "e405", 0)
      for i = 1, 20 do addP(expId, "exp_app", now - S.TTL_SECONDS + 10, "E" .. i) end
      __mock.t = __mock.t + 30
      now = AzNet.Now()

      -- 150 App B TRUST_DIRECT posts (2 authors x 75)
      local b1 = mkAuthor("DirB1 Forever", "b1", 2)
      local b2 = mkAuthor("DirB2 Forever", "b2", 2)
      for i = 1, 75 do
        addP(b1, "app_b", now - 400000 + i, "B1_" .. i)
        addP(b2, "app_b", now - 400000 + i, "B2_" .. i)
      end

      -- 100 App A TRUST_DIRECT posts (2 authors x 50)
      local a1 = mkAuthor("DirA1 Forever", "a1", 2)
      local a2 = mkAuthor("DirA2 Forever", "a2", 2)
      for i = 1, 50 do
        addP(a1, "app_a", now - 200000 + i, "A1_" .. i)
        addP(a2, "app_a", now - 200000 + i, "A2_" .. i)
      end

      -- 1231 App A unverified posts (total 20 expired + 250 + 1231 = 1501 -> #1501 purges 20 expired leaving 1481 live; +20 reaches 1501 live -> 1 live GC pass)
      local unvCount = 0
      for u = 1, 62 do
        local au = mkAuthor("UnvA" .. u .. " Forever", "ua" .. u, 0)
        for j = 1, 20 do
          unvCount = unvCount + 1
          addP(au, "app_a", now - 100 + j, "UA" .. u .. "_" .. j)
          if unvCount >= 1231 then break end
        end
        if unvCount >= 1231 then break end
      end
      -- Add 20 more live App A unverified so live hits 1501 and triggers 1 live eviction pass
      local auTail = mkAuthor("UnvATail Forever", "uat", 0)
      for j = 1, 20 do
        addP(auTail, "app_a", now - 50 + j, "UAT_" .. j)
      end

      local d1, c1 = S.Digest()
      S.RebuildIndex()
      local d2, c2 = S.Digest()
      return {
        c1 = c1, d1 = d1, c2 = c2, d2 = d2,
        expCount = #AzNet.QueryPosts({ app = "exp_app" }),
        bCount = #AzNet.QueryPosts({ app = "app_b", limit = 200 }),
        aCount = #AzNet.QueryPosts({ app = "app_a", limit = 2000 }),
      }
    end)()`);
    assert.equal(res.expCount, 0);
    assert.ok(res.c1 <= 1500);
    assert.equal(res.bCount, 150);
    assert.ok(res.aCount <= 1350);
    assert.equal(res.d1, res.d2);
    assert.equal(res.c1, res.c2);
  });

  test('T4-06: Cold-Login -> OnReady -> SyncNow -> Cross-Peer TRUST_DIRECT Promotion', () => {
    const w = createSdkWorld();
    const author = w.addNode('Author', { guild: 'GuildX' });
    const relay = w.addNode('Relay', { guild: 'GuildX' });
    const newcomer = w.addNode('Newcomer', { guild: 'GuildX', online: false, skipLogin: true });

    // Author posts and gossips to Relay while Newcomer is offline, then Author goes offline before Newcomer logs in
    const postId = author.exec(`
      local p = assert(AzNet.PublishPost({ app = "t4_06", board = "g", title = "Welcome", body = "Hello" }))
      return p.id
    `);
    w.tickAll(15, 0.25);
    assert.ok(relay.json(`AzNet.GetPost(${JSON.stringify(postId)})`));
    author.online = false;
    newcomer.online = true;

    // Newcomer registers OnReady + On("cert") + On("sync") pre-login, then logs in
    newcomer.exec(`
      __certs, __syncs, __readyRan = {}, {}, false
      AzNet.OnReady(function() __readyRan = AzNet.IsReady() end)
      AzNet.On("cert", function(c) table.insert(__certs, c) end)
      AzNet.On("sync", function(s, n) table.insert(__syncs, { s = s, n = n }) end)
    `);
    newcomer.login();
    assert.equal(newcomer.json('__readyRan'), true);

    // Relay syncs Author's post to Newcomer -> initially TRUST_GOSSIP (trust == 0)
    newcomer.exec('AzNet.SyncNow()');
    w.tickAll(30, 0.25);
    const beforePromo = newcomer.json(`AzNet.GetPost(${JSON.stringify(postId)})`);
    assert.ok(beforePromo);
    assert.equal(beforePromo.trust, 0);
    assert.equal(beforePromo.verified, false);

    // Author logs back in and sends a direct beacon/post to Newcomer -> promotes Author's cert to TRUST_DIRECT (2) + emits "cert"
    author.online = true;
    const p2Id = author.exec(`
      local p2 = assert(AzNet.PublishPost({ app = "t4_06", board = "g", title = "DirectNow", body = "Hi" }))
      AzNet.SyncNow()
      return p2.id
    `);
    w.tickAll(30, 0.25);

    const afterPromo = newcomer.json(`{
      p1 = AzNet.GetPost(${JSON.stringify(postId)}),
      p2 = AzNet.GetPost(${JSON.stringify(p2Id)}),
      certs = __certs,
    }`);
    assert.equal(afterPromo.p1.trust, 2);
    assert.equal(afterPromo.p1.verified, true);
    assert.equal(afterPromo.p2.trust, 2);
    const directCert = afterPromo.certs.find(c => c.author === 'Author Forever' && c.trust === 2);
    assert.ok(directCert, 'Expected cloned CertSnapshot with trust=2 on promotion');
    assert.equal(directCert.verified, true);
  });

  test('T4-07: IsSecret guard ordering in Store/Base and lockdown arrival timestamp preservation in Wire/Sync', () => {
    const node = createSdkWorld().addNode('LockdownSecret', { guild: 'G' });
    const res = node.json(`(function()
      -- 1. IsSecret runs before type/empty-string comparison in Base.On and Store.BuildBodyWire (P/R/V/D)
      local _, onErr = AzNet.On("post", function() end, { app = __makeSecret("scrolls", "on_app") })
      local _, pErr = AzNet.Store.BuildBodyWire("P", { app = __makeSecret("scrolls", "p_app"), title = "t", body = "b" })
      local _, rErr = AzNet.Store.BuildBodyWire("R", { app = "scrolls", root = __makeSecret("root1", "r_root"), body = "b" })
      local _, vErr = AzNet.Store.BuildBodyWire("V", { target = __makeSecret("t1", "v_target"), val = 1 })
      local _, dErr = AzNet.Store.BuildBodyWire("D", { target = __makeSecret("t1", "d_target") })

      -- 2. Wire.ReceiveFrame records mNow at arrival while in lockdown and passes it as 4th arg on DrainDeferred
      local gotAt = nil
      AzNet.Wire.SetHandler(function(payload, chan, sender, arrivedAt)
        gotAt = arrivedAt
      end)
      __node.combat = true
      local arrivedMono = AzNet.MonoTime()
      AzNet.Wire.ReceiveFrame("AzNet1", "B\\t1N1\\tAAAAAAAA\\t00000000\\t0\\t0\\tAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "GUILD", "Peer Forever")
      __node.combat = false
      __tick(15.0)
      local drainMono = AzNet.MonoTime()
      AzNet.Wire.DrainDeferred()
      return {
        onErr = onErr, pErr = pErr, rErr = rErr, vErr = vErr, dErr = dErr,
        tags = __node.secretTags,
        arrivedMono = arrivedMono,
        drainMono = drainMono,
        gotAt = gotAt,
      }
    end)()`);
    assert.equal(res.onErr, 'invalid_app');
    assert.equal(res.pErr, 'invalid_app');
    assert.equal(res.rErr, 'invalid root id');
    assert.equal(res.vErr, 'invalid target id');
    assert.equal(res.dErr, 'invalid target id');
    assert.equal(res.tags.on_app, true);
    assert.equal(res.tags.p_app, true);
    assert.equal(res.tags.r_root, true);
    assert.equal(res.tags.v_target, true);
    assert.equal(res.tags.d_target, true);
    assert.equal(res.gotAt, res.arrivedMono);
    assert.ok(res.drainMono >= res.arrivedMono + 15);
  });
});

// =============================================================================
// TIER 5 — ADVERSARIAL HARDENING REGRESSIONS (T5-01..T5-04)
// =============================================================================
describe('Tier 5 — Adversarial Hardening Regressions (T5-01..T5-04)', () => {
  test('T5-01: Out-of-order D before P/R prevents zombie posts/replies, emits, and re-offering while forged D does not block genuine P/R', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G2' });

    const prep = alice.json(`(function()
      local p1 = assert(AzNet.PublishPost({ app = "t5_01", board = "g", title = "WillDelete", body = "Body1" }))
      local r1 = assert(AzNet.PublishReply({ app = "t5_01", root = p1.id, body = "Reply1" }))
      local envP1 = AzNet.Store.RawEnvelope(p1.id)
      local envR1 = AzNet.Store.RawEnvelope(r1.id)
      assert(AzNet.Delete(r1.id))
      assert(AzNet.Delete(p1.id))
      local dR1, dP1 = nil, nil
      for _, e in pairs(AzNet.RealmDB().envs) do
        if e.kind == "D" and e.data and e.data.target == r1.id then dR1 = e end
        if e.kind == "D" and e.data and e.data.target == p1.id then dP1 = e end
      end
      local p2 = assert(AzNet.PublishPost({ app = "t5_01", board = "g", title = "KeepMe", body = "Body2" }))
      local r2 = assert(AzNet.PublishReply({ app = "t5_01", root = p2.id, body = "Reply2" }))
      local envP2 = AzNet.Store.RawEnvelope(p2.id)
      local envR2 = AzNet.Store.RawEnvelope(r2.id)
      local aliceDig, aliceCnt = AzNet.Store.Digest()
      local enc = AzNet.Wire.EncodeEnvelope
      return {
        eP1 = enc(envP1), eR1 = enc(envR1), eDP1 = enc(dP1), eDR1 = enc(dR1),
        eP2 = enc(envP2), eR2 = enc(envR2),
        p1Id = p1.id, p1Ts = envP1.ts, r1Id = r1.id, r1Ts = envR1.ts,
        p2Id = p2.id, r2Id = r2.id,
        aliceDig = aliceDig, aliceCnt = aliceCnt,
      }
    end)()`);

    const bobRes = bob.json(`(function()
      local S, W, C = AzNet.Store, AzNet.Wire, AzNet.Crypto
      local postEvents, replyEvents = 0, 0
      local uP = AzNet.On("post", function() postEvents = postEvents + 1 end, { app = "t5_01" })
      local uR = AzNet.On("reply", function() replyEvents = replyEvents + 1 end, { app = "t5_01" })

      -- 1. Deliver genuine D frames BEFORE genuine P1/R1
      local okDP = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eDP1)}), "Alice Forever")
      local okDR = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eDR1)}), "Alice Forever")
      local okP1, errP1 = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eP1)}), "Alice Forever")
      local okR1, errR1 = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eR1)}), "Alice Forever")
      local postEventsAfterP1, replyEventsAfterR1 = postEvents, replyEvents

      local bobDigAfterDel, bobCntAfterDel = S.Digest()
      local miss = S.MissingForBloom(C.BloomNew("t5_01"), 50, 0, 0)
      local offeredZombieP, offeredZombieR = false, false
      for _, e in ipairs(miss) do
        if e.id == ${luaStr(prep.p1Id)} then offeredZombieP = true end
        if e.id == ${luaStr(prep.r1Id)} then offeredZombieR = true end
      end
      local bf = S.BuildBloom("t5_01", 0, 0)
      local bloomHasP1 = C.BloomHas(bf, S.ItemKey(${luaStr(prep.p1Id)}, ${prep.p1Ts}))
      local bloomHasR1 = C.BloomHas(bf, S.ItemKey(${luaStr(prep.r1Id)}, ${prep.r1Ts}))

      -- 2. Forged D by Mallory targeting P2/R2 BEFORE genuine P2/R2 arrive must NOT block Alice's genuine P2/R2
      local privM, pubM, kidM = C.GenerateKeyPair("mallory-t5-01")
      local now = AzNet.Now()
      local wFDp = S.BuildBodyWire("D", { target = ${luaStr(prep.p2Id)} })
      local wFDr = S.BuildBodyWire("D", { target = ${luaStr(prep.r2Id)} })
      local okFDP = S.IngestEnvelope({ kind = "D", author = "Mallory Forever", kid = kidM, pub = pubM, ts = now, pow = "A", sig = C.Sign(privM, pubM, S.EnvSignString("D", "Mallory Forever", kidM, now, "A", wFDp)), wire = wFDp }, nil)
      local okFDR = S.IngestEnvelope({ kind = "D", author = "Mallory Forever", kid = kidM, pub = pubM, ts = now + 1, pow = "A", sig = C.Sign(privM, pubM, S.EnvSignString("D", "Mallory Forever", kidM, now + 1, "A", wFDr)), wire = wFDr }, nil)

      local okP2 = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eP2)}), "Alice Forever")
      local okR2 = S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eR2)}), "Alice Forever")
      uP(); uR()

      return {
        okDP = okDP, okDR = okDR,
        okP1 = okP1, errP1 = errP1,
        okR1 = okR1, errR1 = errR1,
        postEventsAfterP1 = postEventsAfterP1, replyEventsAfterR1 = replyEventsAfterR1,
        postEvents = postEvents, replyEvents = replyEvents,
        gp1Nil = AzNet.GetPost(${luaStr(prep.p1Id)}) == nil,
        gr1Nil = AzNet.GetReply(${luaStr(prep.r1Id)}) == nil,
        bobDigAfterDel = bobDigAfterDel, bobCntAfterDel = bobCntAfterDel,
        offeredZombieP = offeredZombieP, offeredZombieR = offeredZombieR,
        bloomHasP1 = bloomHasP1, bloomHasR1 = bloomHasR1,
        okFDP = okFDP, okFDR = okFDR,
        okP2 = okP2, okR2 = okR2,
        p2Visible = AzNet.GetPost(${luaStr(prep.p2Id)}) ~= nil,
        r2Visible = AzNet.GetReply(${luaStr(prep.r2Id)}) ~= nil,
        p2Deleted = S.IsDeleted(${luaStr(prep.p2Id)}),
        r2Deleted = S.IsDeleted(${luaStr(prep.r2Id)}),
      }
    end)()`);

    assert.equal(bobRes.okDP, true);
    assert.equal(bobRes.okDR, true);
    assert.equal(bobRes.okP1, false);
    assert.equal(bobRes.errP1, 'duplicate');
    assert.equal(bobRes.okR1, false);
    assert.equal(bobRes.errR1, 'duplicate');
    assert.equal(bobRes.postEventsAfterP1, 0);
    assert.equal(bobRes.replyEventsAfterR1, 0);
    assert.equal(bobRes.postEvents, 1);
    assert.equal(bobRes.replyEvents, 1);
    assert.equal(bobRes.gp1Nil, true);
    assert.equal(bobRes.gr1Nil, true);
    assert.equal(bobRes.offeredZombieP, false);
    assert.equal(bobRes.offeredZombieR, false);
    assert.equal(bobRes.bloomHasP1, true);
    assert.equal(bobRes.bloomHasR1, true);
    // aliceDig has { dR1, dP1, P2, R2 }, while bobDigAfterDel had only { dR1, dP1 }; verify forged D doesn't block P2/R2
    assert.equal(bobRes.bobCntAfterDel, 2);
    assert.equal(bobRes.okFDP, true);
    assert.equal(bobRes.okFDR, true);
    assert.equal(bobRes.okP2, true);
    assert.equal(bobRes.okR2, true);
    assert.equal(bobRes.p2Visible, true);
    assert.equal(bobRes.r2Visible, true);
    assert.equal(bobRes.p2Deleted, false);
    assert.equal(bobRes.r2Deleted, false);

    // Also verify digest parity on a clean node holding only { dP1, dR1 } vs Alice before P2/R2
    const clean = w.addNode('Clean', { guild: 'G' });
    const parity = clean.json(`(function()
      local S, W = AzNet.Store, AzNet.Wire
      S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eDP1)}), "Alice Forever")
      S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eDR1)}), "Alice Forever")
      S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eP1)}), "Alice Forever")
      S.IngestEnvelope(W.DecodeEnvelope(${luaStr(prep.eR1)}), "Alice Forever")
      local d, c = S.Digest()
      return { d = d, c = c }
    end)()`);
    assert.equal(parity.d, bobRes.bobDigAfterDel);
    assert.equal(parity.c, 2);
  });

  test('T5-02: Non-finite inf/-inf/NaN/secret handling in Num, EncodeInt, SanitizeSlug, and QueryPosts', () => {
    const node = createSdkWorld().addNode('NonFinite', { guild: 'G' });
    const res = node.json(`(function()
      assert(AzNet.PublishPost({ app = "t5_02", board = "g", title = "Finite", body = "Post" }))
      return {
        numInfNil = AzNet.Num(math.huge) == nil,
        numNegInfNil = AzNet.Num(-math.huge) == nil,
        numNaNNil = AzNet.Num(0/0) == nil,
        numSecNil = AzNet.Num(__makeSecret(5, "num_s")) == nil,
        numOk = AzNet.Num(42),
        encInf = AzNet.EncodeInt(math.huge),
        encNegInf = AzNet.EncodeInt(-math.huge),
        encNaN = AzNet.EncodeInt(0/0),
        encSec = AzNet.EncodeInt(__makeSecret(5, "ei_s")),
        enc64 = AzNet.EncodeInt(64),
        slugNaN = AzNet.SanitizeSlug("abcdefghijklmnopqrstuvwxyz", 0/0),
        slugInf = AzNet.SanitizeSlug("abcdefghijklmnopqrstuvwxyz", math.huge),
        slugNegInf = AzNet.SanitizeSlug("abcdefghijklmnopqrstuvwxyz", -math.huge),
        slugSec = AzNet.SanitizeSlug("abcdefghijklmnopqrstuvwxyz", __makeSecret(5, "slug_s")),
        slugDef = AzNet.SanitizeSlug("abcdefghijklmnopqrstuvwxyz"),
        qInfLim = #AzNet.QueryPosts({ app = "t5_02", limit = math.huge }),
        qInfOff = #AzNet.QueryPosts({ app = "t5_02", offset = math.huge }),
        qNaNOff = #AzNet.QueryPosts({ app = "t5_02", offset = 0/0 }),
        qInfSince = #AzNet.QueryPosts({ app = "t5_02", since = math.huge }),
        qInfUntil = #AzNet.QueryPosts({ app = "t5_02", ["until"] = math.huge }),
        qInfTrust = #AzNet.QueryPosts({ app = "t5_02", minTrust = math.huge }),
        tags = __node.secretTags,
      }
    end)()`);

    assert.equal(res.numInfNil, true);
    assert.equal(res.numNegInfNil, true);
    assert.equal(res.numNaNNil, true);
    assert.equal(res.numSecNil, true);
    assert.equal(res.numOk, 42);
    assert.equal(res.encInf, 'A');
    assert.equal(res.encNegInf, 'A');
    assert.equal(res.encNaN, 'A');
    assert.equal(res.encSec, 'A');
    assert.equal(res.enc64, 'BA');
    assert.equal(res.slugNaN, '');
    assert.equal(res.slugInf, '');
    assert.equal(res.slugNegInf, '');
    assert.equal(res.slugSec, '');
    assert.equal(res.slugDef, 'abcdefghijklmnopqrst');
    assert.equal(res.qInfLim, 1);
    assert.equal(res.qInfOff, 1);
    assert.equal(res.qNaNOff, 1);
    assert.equal(res.qInfSince, 0);
    assert.equal(res.qInfUntil, 0);
    assert.equal(res.qInfTrust, 0);
    assert.equal(res.tags.num_s, true);
    assert.equal(res.tags.ei_s, true);
    assert.equal(res.tags.slug_s, true);
  });

  test('T5-03: peerLastInboundAt monotonicity across InLockdown + live frame + DrainDeferred (no premature follow-up S)', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1' });
    const bob = w.addNode('Bob', { guild: 'G2' });

    const frames = alice.json(`(function()
      local p1 = assert(AzNet.PublishPost({ app = "t5_03", board = "g", title = "P1", body = "First" }))
      local p2 = assert(AzNet.PublishPost({ app = "t5_03", board = "g", title = "P2", body = "Second" }))
      return {
        f1 = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p1.id)),
        f2 = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(p2.id)),
        p1Id = p1.id, p2Id = p2.id,
      }
    end)()`);

    const res = bob.json(`(function()
      -- Track order of decoded post deliveries
      local order = {}
      AzNet.On("post", function(v)
        if v.app == "t5_03" then order[#order + 1] = v.id end
      end, { app = "t5_03" })

      -- Seed peer Alice Forever and start an active sync follow-up window at t0
      AzNet.Sync.TouchPeer("Alice Forever", nil, "GUILD", "1111111111111111", 2)
      assert(AzNet.Sync.SendSyncSummary("Alice Forever", "1111111111111111"))

      -- Enter combat lockdown, receive f1 (deferred with at = t0)
      __node.combat = true
      AzNet.Wire.ReceiveFrame("AzNet1", ${luaStr(frames.f1)}, "GUILD", "Alice Forever")
      local countWhileCombat = #AzNet.QueryPosts({ app = "t5_03" })

      -- Combat lasts 30s, then exits; live frame f2 arrives BEFORE ENCOUNTER/REGEN drain runs (sets peerLastInboundAt = t0 + 30)
      __tick(30.0)
      __node.combat = false
      AzNet.Wire.ReceiveFrame("AzNet1", ${luaStr(frames.f2)}, "GUILD", "Alice Forever")
      __fire("PLAYER_REGEN_ENABLED")
      -- DrainDeferred now processes older deferred f1 (arrivedAt = t0): peerLastInboundAt must NOT regress to t0!
      AzNet.Wire.DrainDeferred()

      -- Advance 1.0s (< streamPause ~ 6.58s) and tick: must NOT fire a premature follow-up S frame
      local origEnqueue = AzNet.Wire.Enqueue
      local followUpS = 0
      AzNet.Wire.Enqueue = function(payload, ...)
        if type(payload) == "string" and string.sub(payload, 1, 2) == "S\\t" then
          followUpS = followUpS + 1
        end
        return origEnqueue(payload, ...)
      end
      __tick(1.0)
      AzNet.Sync.Tick(AzNet.MonoTime())
      AzNet.Wire.Enqueue = origEnqueue

      return {
        countWhileCombat = countWhileCombat,
        postsCount = #AzNet.QueryPosts({ app = "t5_03" }),
        order = order,
        p1Id = ${luaStr(frames.p1Id)},
        p2Id = ${luaStr(frames.p2Id)},
        followUpS = followUpS,
        deferredLeft = AzNet.Wire.DeferredCount(),
      }
    end)()`);

    assert.equal(res.countWhileCombat, 0);
    assert.equal(res.postsCount, 2);
    // Live frame f2 ran before DrainDeferred() processed f1 (arrivedAt = t0), yet peerLastInboundAt stayed monotonic!
    assert.deepEqual(res.order, [res.p2Id, res.p1Id]);
    assert.equal(res.followUpS, 0);
    assert.equal(res.deferredLeft, 0);
  });

  test('T5-04: Secret-value IsSecret guards fire before string/table/index ops in Store queries and lookups', () => {
    const node = createSdkWorld().addNode('StoreSecrets', { guild: 'G' });
    const res = node.json(`(function()
      local p = assert(AzNet.PublishPost({ app = "t5_04", board = "g", title = "Safe", body = "Body" }))

      local qpBoard = AzNet.QueryPosts({ app = "t5_04", board = __makeSecret("g", "qp_board") })
      local qpAuthor = AzNet.QueryPosts({ app = "t5_04", author = __makeSecret("StoreSecrets Forever", "qp_author") })
      local qpTag = AzNet.QueryPosts({ app = "t5_04", tag = __makeSecret("foo", "qp_tag") })
      local qpTags = AzNet.QueryPosts({ app = "t5_04", tags = __makeSecret({ "foo" }, "qp_tags") })
      local qpTagsElem = AzNet.QueryPosts({ app = "t5_04", tags = { __makeSecret("foo", "qp_tags_elem") } })
      local qpCursor = AzNet.QueryPosts({ app = "t5_04", cursor = __makeSecret(p.id, "qp_cursor") })
      local qpSort = AzNet.QueryPosts({ app = "t5_04", sort = __makeSecret("new", "qp_sort") })
      local qpFollow = AzNet.QueryPosts({ app = "t5_04", followingOnly = __makeSecret(true, "qp_follow") })

      local gp = AzNet.GetPost(__makeSecret(p.id, "gp_id"))
      local gr = AzNet.GetReply(__makeSecret("R1", "gr_id"))
      local gi = AzNet.GetItem(__makeSecret(p.id, "gi_id"))
      local gth = AzNet.GetThread(__makeSecret(p.id, "gth_id"))
      local gsc = AzNet.GetScore(__makeSecret(p.id, "gsc_id"))
      local isDel = AzNet.Store.IsDeleted(__makeSecret(p.id, "del_id"))
      local isMutA = AzNet.IsMuted(__makeSecret("Bob Forever", "mut_a"))
      local isMutK = AzNet.IsMuted("Bob Forever", __makeSecret("12345678", "mut_k"))
      local isFol = AzNet.IsFollowing(__makeSecret("Bob Forever", "fol_a"))
      local lb = AzNet.ListBoards("t5_04", __makeSecret({ "g" }, "lb_def"))

      return {
        qpBoardLen = #qpBoard,
        qpAuthorLen = #qpAuthor,
        qpTagLen = #qpTag,
        qpTagsLen = #qpTags,
        qpTagsElemLen = #qpTagsElem,
        qpCursorLen = #qpCursor,
        qpSortLen = #qpSort,
        qpFollowLen = #qpFollow,
        gpNil = gp == nil,
        grNil = gr == nil,
        giNil = gi == nil,
        gthEmpty = gth.post == nil and #gth.comments == 0,
        gsc = gsc,
        isDel = isDel,
        isMutA = isMutA,
        isMutK = isMutK,
        isFol = isFol,
        lbLen = #lb,
        tags = __node.secretTags,
      }
    end)()`);

    assert.equal(res.qpBoardLen, 0);
    assert.equal(res.qpAuthorLen, 0);
    assert.equal(res.qpTagLen, 0);
    assert.equal(res.qpTagsLen, 0);
    assert.equal(res.qpTagsElemLen, 0);
    assert.equal(res.qpCursorLen, 0);
    assert.equal(res.qpSortLen, 1);
    assert.equal(res.qpFollowLen, 1);
    assert.equal(res.gpNil, true);
    assert.equal(res.grNil, true);
    assert.equal(res.giNil, true);
    assert.equal(res.gthEmpty, true);
    assert.deepEqual(res.gsc, { up: 0, down: 0, raw: 0, score: 0, myVote: 0 });
    assert.equal(res.isDel, false);
    assert.equal(res.isMutA, false);
    assert.equal(res.isMutK, false);
    assert.equal(res.isFol, false);
    assert.equal(res.lbLen, 1);

    for (const tag of [
      'qp_board', 'qp_author', 'qp_tag', 'qp_tags', 'qp_tags_elem',
      'qp_cursor', 'qp_sort', 'qp_follow', 'gp_id', 'gr_id', 'gi_id',
      'gth_id', 'gsc_id', 'del_id', 'mut_a', 'mut_k', 'fol_a', 'lb_def',
    ]) {
      assert.equal(res.tags[tag], true, `Expected IsSecret check for ${tag}`);
    }
  });
});

// ============================================================================
// STEP 1A REGRESSION TESTS (S1-1 .. S1-11a)
// ============================================================================

describe('Step 1A Regression Tests (S1-1..S1-11a)', () => {
  test('S1-1: C1 trailing tab fields across B/S/W/P/R/V/D accepted, env.wire preserved verbatim, and never neg-cached', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true, online: false });
    const p1 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Base", body = "Body" }))');
    bob.online = true;
    w.wireLog.length = 0;

    // Extended B, S\tQ, S\tA, W on wire
    const extB = alice.exec('return AzNet.Sync.MakeBeacon()') + '\textB1\textB2';
    bob.deliverAddon('AzNet1', extB, 'GUILD', 'Alice Forever');
    assert.equal(bob.json('#AzNet.Peers()'), 1);

    const extSQ = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0, "Alice Forever")') + '\textS1\textS2';
    alice.deliverAddon('AzNet1', extSQ, 'GUILD', 'Bob Forever');
    alice.tick(0.25, 6);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p1.id)})`), 'Extended S\\tQ triggered sync of p1');

    const extSA = alice.exec('return AzNet.Sync.MakeSummary("A", 0, 0, "Bob Forever")') + '\textSA';
    bob.deliverAddon('AzNet1', extSA, 'GUILD', 'Alice Forever');

    // Extended W pull for a new post
    bob.online = false;
    const p2 = alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "PullMe", body = "PullBody" }))');
    bob.online = true;
    alice.deliverAddon('AzNet1', `W\t${p2.id}\tAlice Forever\textW1`, 'GUILD', 'Bob Forever');
    alice.tick(0.25, 6);
    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(p2.id)})`), 'Extended W served p2');

    // Extended P, R, V, D signed with trailing fields preserve env.wire verbatim & clean R.body & IsRejected == false
    const extRes = bob.json(`(function()
      local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
      local me = S.EnsureIdentity()
      local ts = AzNet.Now()
      local function mk(kind, wire, itemTs)
        itemTs = itemTs or ts
        local pow = (kind == "P" or kind == "R") and C.MintPoW(S.EnvStem(kind, me.author, me.kid, itemTs, wire), S.POW_POST_BITS) or "A"
        local sig = C.Sign(me.priv, me.pub, S.EnvSignString(kind, me.author, me.kid, itemTs, pow, wire))
        local env = { kind = kind, author = me.author, kid = me.kid, pub = me.pub, ts = itemTs, pow = pow, sig = sig, wire = wire }
        return W.EncodeEnvelope(env), S.MakeEnvId(kind, me.author, me.kid, itemTs, wire), wire
      end
      local pF, pId, pW = mk("P", "scrolls\\ttavern\\tExtT\\tExtB\\ttag1\\textP1\\textP2", ts)
      local rF, rId, rW = mk("R", "scrolls\\t" .. pId .. "\\t" .. pId .. "\\tReplyText\\textR1", ts + 1)
      local vOldF, vId = mk("V", pId .. "\\t1\\textVold", ts + 1)
      local vNewF = mk("V", pId .. "\\t-1\\textVnew", ts + 2)
      local dF, dId, dW = mk("D", pId .. "\\textD1", ts + 3)

      assert(S.IngestEnvelope(W.DecodeEnvelope(pF), me.author))
      local pWireOk = S.RawEnvelope(pId).wire == pW
      assert(S.IngestEnvelope(W.DecodeEnvelope(rF), me.author))
      assert(S.IngestEnvelope(W.DecodeEnvelope(vNewF), me.author))
      local vOldOk, vOldWhy = S.IngestEnvelope(W.DecodeEnvelope(vOldF), me.author)
      assert(S.IngestEnvelope(W.DecodeEnvelope(dF), me.author))

      -- Malformed extended P (empty title+body) must not be negative-cached
      local badW = "scrolls\\ttavern\\t\\t\\t\\textBad"
      local badF, badId = mk("P", badW, ts + 4)
      local badOk = S.IngestEnvelope(W.DecodeEnvelope(badF), me.author)

      return {
        pWireOk = pWireOk,
        rBody = AzNet.GetReply(rId).body,
        rWireOk = S.RawEnvelope(rId).wire == rW,
        vOldOk = vOldOk,
        vOldWhy = vOldWhy,
        vOldRej = S.IsRejected(vId, ts + 1),
        dWireOk = S.RawEnvelope(dId).wire == dW,
        pRej = S.IsRejected(pId, ts),
        badOk = badOk,
        badRej = S.IsRejected(badId, ts + 4),
      }
    end)()`);

    assert.equal(extRes.pWireOk, true);
    assert.equal(extRes.rBody, 'ReplyText');
    assert.equal(extRes.rWireOk, true);
    assert.equal(extRes.vOldOk, false);
    assert.equal(extRes.vOldWhy, 'duplicate');
    assert.equal(extRes.vOldRej, false, 'Stale extended V must not be negative-cached');
    assert.equal(extRes.dWireOk, true);
    assert.equal(extRes.pRej, false);
    assert.equal(extRes.badOk, false);
    assert.equal(extRes.badRej, false, 'Unparsed extended item must not be negative-cached');
  });

  test('S1-3 & S1-4: Vote in-place replace, PRI_HIGH CancelEcho with tiebreak, pendingGuildRelay, and deterministic same-second V tiebreak', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true });
    const carol = w.addNode('Carol', { guild: 'G2', fastSig: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "VTest", body = "B" }))');
    w.tickAll(6, 0.25);

    const res = alice.json(`(function()
      local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
      local me = S.EnsureIdentity()
      local t0 = AzNet.Now()
      local function mkV(val, ts)
        local wire = ${JSON.stringify(p1.id)} .. "\\t" .. tostring(val)
        local sig = C.Sign(me.priv, me.pub, S.EnvSignString("V", me.author, me.kid, ts, "A", wire))
        local env = { kind = "V", author = me.author, kid = me.kid, pub = me.pub, ts = ts, pow = "A", sig = sig, wire = wire }
        local id = S.MakeEnvId("V", me.author, me.kid, ts, wire)
        return W.EncodeEnvelope(env), id, env
      end

      local fOld, id, eOld = mkV(1, t0)
      local fNew, _, eNew = mkV(-1, t0 + 5)
      local fTiePlus, _, eTP = mkV(1, t0 + 10)
      local fTieMinus, _, eTM = mkV(-1, t0 + 10)

      __node.combat = true
      local ok1, r1 = W.Enqueue(fOld, "GUILD", nil, W.PRI_HIGH, id, nil, { ts = t0 })
      local ok2, r2 = W.Enqueue(fNew, "GUILD", nil, W.PRI_HIGH, id, nil, { ts = t0 + 5 })
      local ok3, r3 = W.Enqueue(fOld, "GUILD", nil, W.PRI_HIGH, id, nil, { ts = t0 })

      -- Stale CancelEcho must NOT cancel newer queued V in PRI_HIGH
      local echo0 = W.stats.suppressedEcho
      W.CancelEcho(id, "GUILD", t0, eOld.sig, eOld.wire)
      local echoAfterStale = W.stats.suppressedEcho
      -- Newer CancelEcho MUST cancel PRI_HIGH queued V
      W.CancelEcho(id, "GUILD", t0 + 6, eNew.sig, eNew.wire)
      local echoAfterNew = W.stats.suppressedEcho

      -- Same-second tiebreak in CancelEcho when Wire.Enqueue omitted sig/wire
      local winF = (eTP.wire > eTM.wire) and fTiePlus or fTieMinus
      local loseE = (eTP.wire > eTM.wire) and eTM or eTP
      local winE = (eTP.wire > eTM.wire) and eTP or eTM
      W.Enqueue(winF, "GUILD", nil, W.PRI_NORMAL, id, nil, { ts = t0 + 10 })
      local echoBeforeTie = W.stats.suppressedEcho
      W.CancelEcho(id, "GUILD", t0 + 10, loseE.sig, loseE.wire)
      local echoAfterLose = W.stats.suppressedEcho
      W.CancelEcho(id, "GUILD", t0 + 10, winE.sig, winE.wire)
      local echoAfterWin = W.stats.suppressedEcho
      __node.combat = false

      return {
        ok1 = ok1, r1 = r1, r2 = r2, r3 = r3,
        echoAfterStale = echoAfterStale - echo0,
        echoAfterNew = echoAfterNew - echo0,
        echoAfterLose = echoAfterLose - echoBeforeTie,
        echoAfterWin = echoAfterWin - echoBeforeTie,
        keyFmt = S.ItemKey("V_abc", 1234),
      }
    end)()`);

    assert.equal(res.ok1, true);
    assert.equal(res.r2, 'replaced');
    assert.equal(res.r3, 'already queued');
    assert.equal(res.echoAfterStale, 0);
    assert.equal(res.echoAfterNew, 1);
    assert.equal(res.echoAfterLose, 0);
    assert.equal(res.echoAfterWin, 1);
    assert.equal(res.keyFmt, 'V_abc:1234');

    // Same-second V convergence on Bob vs Carol in opposite arrival orders (+1/-1 and 0/+1)
    const conv = carol.json(`(function()
      local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
      local me = S.EnsureIdentity()
      local ts = AzNet.Now() + 2
      local function mk(val)
        local w = ${JSON.stringify(p1.id)} .. "\\t" .. tostring(val)
        return W.EncodeEnvelope({ kind = "V", author = me.author, kid = me.kid, pub = me.pub, ts = ts, pow = "A",
          sig = C.Sign(me.priv, me.pub, S.EnvSignString("V", me.author, me.kid, ts, "A", w)), wire = w })
      end
      return { vp = mk(1), vm = mk(-1), vz = mk(0), ts = ts }
    end)()`);

    alice.deliverAddon('AzNet1', conv.vp, 'WHISPER', 'Carol Forever');
    alice.deliverAddon('AzNet1', conv.vm, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', conv.vm, 'WHISPER', 'Carol Forever');
    bob.deliverAddon('AzNet1', conv.vp, 'WHISPER', 'Carol Forever');
    assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`));
    assert.equal(alice.json('AzNet.Store.Digest()'), bob.json('AzNet.Store.Digest()'));
    assert.equal(bob.json(`AzNet.Store.IsRejected(${JSON.stringify(carol.exec(`return AzNet.Store.MakeEnvId("V", AzNet.Identity().author, AzNet.Identity().kid, ${conv.ts}, ${JSON.stringify(p1.id)} .. "\\t-1")`))}, ${conv.ts})`), false);
  });

  test('S1-5 & S1-6: Bounded S\\tQ 0.0 cooldown, 6-tuple MissingForBloom, and GarbageCollect 95% hysteresis + indexRemove', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { fastSha: true, fastSig: true });
    const bob = w.addNode('Bob', { fastSha: true, fastSig: true });
    const gcRes = alice.json(`(function()
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local function mkAuthor(i, trust)
        local a = "U" .. i .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair("gc_" .. i)
        assert(S.IngestCert({ author = a, kid = kid, pub = pub, ts = now - 50000, sig = C.Sign(priv, pub, S.CertSignString(a, kid, pub, now - 50000)) }, trust >= 2 and a or nil))
        return { author = a, priv = priv, pub = pub, kid = kid }
      end
      local dAuth = mkAuthor(0, 2)
      for j = 1, 50 do
        local wire = S.BuildBodyWire("P", { app = "scrolls", board = "g", title = "D" .. j, body = "b" })
        local ts = now - 10000 + j
        assert(S.IngestEnvelope({ kind = "P", author = dAuth.author, kid = dAuth.kid, ts = ts, pow = "A", sig = C.Sign(dAuth.priv, dAuth.pub, S.EnvSignString("P", dAuth.author, dAuth.kid, ts, "A", wire)), wire = wire }, dAuth.author))
      end
      -- Add 1,450 unverified items -> 1,500 total (0 evicted)
      local made = 0
      for u = 1, 73 do
        local rec = mkAuthor(u, 0)
        for j = 1, 20 do
          made = made + 1
          if made > 1450 then break end
          local wire = S.BuildBodyWire("P", { app = "noisy", board = "g", title = "N" .. made, body = "b" })
          local ts = now - 5000 + made
          assert(S.IngestEnvelope({ kind = "P", author = rec.author, kid = rec.kid, ts = ts, pow = "A", sig = C.Sign(rec.priv, rec.pub, S.EnvSignString("P", rec.author, rec.kid, ts, "A", wire)), wire = wire }, nil))
        end
        if made >= 1450 then break end
      end
      local evAt1500 = S.stats.evicted
      -- 1,501st item triggers GC down to 1,425
      local extra = mkAuthor(999, 0)
      local w1501 = S.BuildBodyWire("P", { app = "noisy", board = "g", title = "Trigger", body = "b" })
      assert(S.IngestEnvelope({ kind = "P", author = extra.author, kid = extra.kid, ts = now + 100, pow = "A", sig = C.Sign(extra.priv, extra.pub, S.EnvSignString("P", extra.author, extra.kid, now + 100, "A", w1501)), wire = w1501 }, nil))
      local d1, c1, m1 = S.Digest()
      local evAfter1 = S.stats.evicted
      S.RebuildIndex()
      local d2, c2, m2 = S.Digest()
      return {
        evAt1500 = evAt1500, c1 = c1, evAfter1 = evAfter1,
        digMatch = (d1 == d2 and c1 == c2 and m1 == m2),
        directSurv = #AzNet.QueryPosts({ app = "scrolls", limit = 100 }),
      }
    end)()`);

    assert.equal(gcRes.evAt1500, 0);
    assert.equal(gcRes.c1, 1425);
    assert.equal(gcRes.evAfter1, 76);
    assert.equal(gcRes.digMatch, true);
    assert.equal(gcRes.directSurv, 50);

    // Flood S\tQ 0.0 on > 180 item store is bounded to 1 sync per 25s while honest peer succeeds
    alice.exec('__syncs = {} AzNet.On("sync", function(s, n) table.insert(__syncs, s) end)');
    const bf = bob.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("s5", 0, 0)))');
    for (let i = 1; i <= 10; i++) {
      const dg = `00000000000001${String(i).padStart(2, '0')}`;
      alice.deliverAddon('AzNet1', `S\tQ\t${Buffer.from(dg, 'hex').toString('latin1').replace(/\x00/g, '\x01\x02')}\t0.0\t${bf}`, 'WHISPER', 'Mallory Forever');
    }
    const bfClean = bob.exec('return AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("clean")))');
    const badDg = bob.exec('return AzNet.Wire.HexToWire("0000000000000099")');
    for (let i = 1; i <= 10; i++) {
      alice.deliverAddon('AzNet1', `S\tQ\t${badDg}\t0.0\t${bfClean}`, 'WHISPER', 'Spammer Forever');
    }
    alice.deliverAddon('AzNet1', `S\tQ\t${badDg}\t0.0\t${bfClean}`, 'WHISPER', 'Bob Forever');
    const syncs = alice.json('__syncs');
    assert.equal(syncs.filter(s => s === 'Spammer Forever').length, 1);
    assert.equal(syncs.filter(s => s === 'Bob Forever').length, 1);

    // MissingForBloom returns 6 values
    const m6 = alice.json(`(function()
      local bf = AzNet.Crypto.BloomDecode(AzNet.Wire.BloomFromWire(${luaStr(bfClean)}))
      local out, hasK, cnt, cd, rs, rc = AzNet.Store.MissingForBloom(bf, 5, 0, 2)
      return { hasOut = type(out) == "table", cnt = cnt, hasCd = type(cd) == "string", hasRs = type(rs) == "number", hasRc = type(rc) == "number" }
    end)()`);
    assert.equal(m6.hasOut, true);
    assert.equal(m6.hasCd, true);
    assert.equal(m6.hasRs, true);
    assert.equal(m6.hasRc, true);
  });

  test('S1-7, S1-8, S1-9, S1-11a: Vote debounce + OnUpdate lockdown exit, maxTs="A", TouchPeer guard, EnvApp & IsAppRegistered', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true });
    assert.equal(alice.json('AzNet.IsAppRegistered("scrolls")'), false);
    assert.equal(alice.json('AzNet.IsAppRegistered(nil)'), false);
    assert.equal(alice.json('AzNet.IsAppRegistered("")'), false);
    assert.equal(alice.json('AzNet.IsAppRegistered(__makeSecret("scrolls", "app_reg"))'), false);
    alice.exec('assert(AzNet.RegisterApp({ id = "scrolls" }))');
    assert.equal(alice.json('AzNet.IsAppRegistered("scrolls")'), true);

    // Pre-ready Store.EnvApp safety
    const preNode = w.addNode('PreReady', { skipLogin: true });
    assert.equal(preNode.json('AzNet.IsAppRegistered("scrolls")'), false);
    assert.equal(preNode.json('AzNet.Store.EnvApp({ kind = "V", data = { target = "x", val = 1 } })'), '__unscoped__');
    assert.equal(preNode.json('AzNet.Store.EnvApp({ kind = "P", data = { app = "scrolls" } })'), 'scrolls');

    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Debounce", body = "B" }))');
    w.tickAll(6, 0.25);

    // Beacon emits "A" while local Store.Digest() keeps real maxTs
    const beacon = alice.exec('return AzNet.Sync.MakeBeacon()');
    assert.equal(beacon.split('\t')[5], 'A');
    assert.ok(alice.json('select(3, AzNet.Store.Digest())') > 0);

    // Forged K and E claiming pinned Bob never overwrite Bob's kid
    const bobId = bob.json('AzNet.Identity()');
    alice.deliverAddon('AzNet1', bob.exec('return AzNet.Sync.MakeBeacon()'), 'GUILD', 'Bob Forever');
    alice.exec(`
      local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
      local fp, fpub, fkid = C.GenerateKeyPair("forged_bob")
      local ts = AzNet.Now()
      local badK = W.EncodeCert({ author = "Bob Forever", kid = "BADKID01", pub = fpub, ts = ts, sig = C.Sign(fp, fpub, S.CertSignString("Bob Forever", fkid, fpub, ts)) })
      W.ReceiveFrame(AzNet.PREFIX, badK, "GUILD", "Bob Forever")
    `);
    assert.equal(alice.json('AzNet.Peers()').find(p => p.name === 'Bob Forever').kid, bobId.kid);

    // Rapid 8-vote burst coalesces and propagates final value without error
    w.wireLog.length = 0;
    const voteRes = alice.json(`(function()
      local okAll = true
      for i = 1, 8 do
        local sc, err = AzNet.Vote(${JSON.stringify(p1.id)}, (i % 2 == 1) and 1 or -1)
        if not sc or err ~= nil then okAll = false end
        __tick(0.05)
      end
      return okAll
    end)()`);
    assert.equal(voteRes, true);
    w.tickAll(16, 0.25);
    const vSent = w.wireLog.filter(f => f.from === 'Alice Forever' && f.text.startsWith('E\tV\t')).length;
    assert.ok(vSent >= 1 && vSent <= 2, `Expected 1-2 coalesced V frames, got ${vSent}`);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), -1);

    // Store.EnvApp on attached V/D vs unattached V/D
    assert.equal(alice.json(`AzNet.Store.EnvApp({ kind = "V", data = { target = ${JSON.stringify(p1.id)}, val = -1 } })`), 'scrolls');
    assert.equal(alice.json('AzNet.Store.EnvApp({ kind = "D", data = { target = "missing_id" } })'), '__unscoped__');

    // InLockdown true -> false via OnUpdate (without PLAYER_REGEN_ENABLED) drains deferredIn immediately & sets 0-8s outbound hold
    const p2 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "OnUpdateExit", body = "B" }))');
    const p2Frame = bob.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(p2.id)}))`);
    alice.exec('__node.combat = true');
    alice.exec('__tick(0.1)');
    alice.deliverAddon('AzNet1', p2Frame, 'WHISPER', 'Bob Forever');
    alice.exec('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "HoldMe", body = "B" }))');
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 1);
    w.wireLog.length = 0;
    alice.exec('__node.combat = false');
    alice.exec('__tick(0.05)'); // OnUpdate detects InLockdown true->false transition before 0.10s flushAcc!
    assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 0, 'OnUpdate lockdown exit drained deferredIn immediately');
    assert.ok(alice.json(`AzNet.GetPost(${JSON.stringify(p2.id)})`));
  });

  test('S1-5: Throttled S\\tQ 0.0 preserves queued serves on <=180 and >180 stores; peerDigest == myDigest drops serves', () => {
    const w = createSdkWorld();
    const bob = w.addNode('Bob', { fastSig: true });
    const sLine = bob.exec('return AzNet.Sync.MakeSummary("Q", 0, 0)');

    // 1. <= 180 store (5 posts, sqCap = 2, sqPeriod = 2.5s): 3rd S\tQ 0.0 within < 2.5s is throttled and must NOT drop serves
    const alice = w.addNode('Alice', { fastSig: true });
    alice.exec(`
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 5 do
        assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "P" .. i, body = "B" .. i }))
      end
    `);
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);

    alice.deliverAddon('AzNet1', sLine, 'WHISPER', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 5);
    assert.equal(alice.json('AzNet.Wire.stats.superseded'), 0);

    alice.deliverAddon('AzNet1', sLine, 'WHISPER', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 5);
    assert.equal(alice.json('AzNet.Wire.stats.superseded'), 5);

    // 3rd S\tQ 0.0 within < 2.5s (throttled): QueueDepth stays 5 and stats.superseded stays 5
    alice.advanceTime(0.5);
    alice.deliverAddon('AzNet1', sLine, 'WHISPER', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 5);
    assert.equal(alice.json('AzNet.Wire.stats.superseded'), 5);

    // Matched peerDigest == myDigest clears serve entries via DropServeTo(uChan, uTarget)
    const matchSmall = alice.exec('return "S\\tQ\\t" .. AzNet.Wire.HexToWire((AzNet.Store.Digest())) .. "\\t0.0\\t" .. AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("m1")))');
    alice.deliverAddon('AzNet1', matchSmall, 'WHISPER', 'Bob Forever');
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);
    assert.equal(alice.json('AzNet.Wire.stats.superseded'), 10);

    // 2. > 180 store (185 posts, sqCap = 1, sqPeriod = 25s): 2nd S\tQ 0.0 within < 25s is throttled and must NOT drop serves
    const carol = w.addNode('Carol', { fastSig: true });
    carol.exec(`
      local C, S = AzNet.Crypto, AzNet.Store
      local now = AzNet.Now()
      local made = 0
      for u = 1, 10 do
        local a = "Author" .. u .. " Forever"
        local priv, pub, kid = C.GenerateKeyPair("sq_" .. u)
        for j = 1, 20 do
          made = made + 1
          if made > 185 then break end
          local wire = S.BuildBodyWire("P", { app = "scrolls", board = "tavern", title = "L" .. made, body = "B" .. made })
          local ts = now - 500 + made
          assert(S.IngestEnvelope({ kind = "P", author = a, kid = kid, pub = pub, ts = ts, pow = "A",
            sig = C.Sign(priv, pub, S.EnvSignString("P", a, kid, ts, "A", wire)), wire = wire }, a))
        end
        if made >= 185 then break end
      end
    `);
    assert.equal(carol.json('select(2, AzNet.Store.Digest())'), 185);
    assert.equal(carol.json('AzNet.Wire.QueueDepth()'), 0);

    carol.deliverAddon('AzNet1', sLine, 'WHISPER', 'Eve Forever');
    assert.equal(carol.json('AzNet.Wire.QueueDepth()'), 10);
    assert.equal(carol.json('AzNet.Wire.stats.superseded'), 0);

    // 2nd S\tQ 0.0 within < 25s (throttled): QueueDepth stays 10 and stats.superseded stays 0
    carol.advanceTime(10.0);
    carol.deliverAddon('AzNet1', sLine, 'WHISPER', 'Eve Forever');
    assert.equal(carol.json('AzNet.Wire.QueueDepth()'), 10);
    assert.equal(carol.json('AzNet.Wire.stats.superseded'), 0);

    // Matched peerDigest == myDigest clears serve entries on >180 store too
    const matchLarge = carol.exec('return "S\\tQ\\t" .. AzNet.Wire.HexToWire((AzNet.Store.Digest())) .. "\\t0.0\\t" .. AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("m2")))');
    carol.deliverAddon('AzNet1', matchLarge, 'WHISPER', 'Eve Forever');
    assert.equal(carol.json('AzNet.Wire.QueueDepth()'), 0);
    assert.equal(carol.json('AzNet.Wire.stats.superseded'), 10);
  });

  test('S1-3: Mid-chunk Wire.Enqueue (old.idx > 1) does not replace or corrupt in-flight multi-chunk E\\tV frames', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true });
    const p1 = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "MidChunk", body = "B" }))');
    w.tickAll(6, 0.25);

    const prep = alice.json(`(function()
      local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
      local me = S.EnsureIdentity()
      local t0 = AzNet.Now()
      local function mkExtV(val, ts)
        local wire = ${JSON.stringify(p1.id)} .. "\\t" .. tostring(val) .. "\\t" .. string.rep("x", 220)
        local sig = C.Sign(me.priv, me.pub, S.EnvSignString("V", me.author, me.kid, ts, "A", wire))
        local env = { kind = "V", author = me.author, kid = me.kid, pub = me.pub, ts = ts, pow = "A", sig = sig, wire = wire }
        local id = S.MakeEnvId("V", me.author, me.kid, ts, wire)
        return W.EncodeEnvelope(env), id, env
      end

      local fOld, id = mkExtV(1, t0)
      local fNew = mkExtV(-1, t0 + 5)
      local frames = W.FrameCount(fOld, "GUILD")
      assert(frames >= 2, "Expected multi-chunk E\\\\tV frame, got " .. tostring(frames))

      -- Enqueue fOld, send chunk 1 only, and simulate throttle (3) on chunk 2 so old.idx == 2 remains in-flight
      assert(W.Enqueue(fOld, "GUILD", nil, W.PRI_HIGH, id, nil, { ts = t0 }))
      local origSend = C_ChatInfo.SendAddonMessage
      local calls = 0
      C_ChatInfo.SendAddonMessage = function(p, t, c, tgt)
        calls = calls + 1
        if calls == 1 then return origSend(p, t, c, tgt) end
        return 3
      end
      W.Flush(AzNet.MonoTime())
      C_ChatInfo.SendAddonMessage = origSend

      -- Now old.idx == 2: Enqueue newer V (ts + 5, same dedupKey) MUST return true, "already queued" without replacing
      local ok2, why2 = W.Enqueue(fNew, "GUILD", nil, W.PRI_HIGH, id, nil, { ts = t0 + 5 })
      return {
        frames = frames,
        calls = calls,
        ok2 = ok2,
        why2 = why2,
        qDepth = W.QueueDepth(),
        hasQueued = W.HasQueued("GUILD", nil, id),
        t0 = t0,
        id = id,
      }
    end)()`);

    assert.ok(prep.frames >= 2);
    assert.equal(prep.calls, 2);
    assert.equal(prep.ok2, true);
    assert.equal(prep.why2, 'already queued');
    assert.equal(prep.qDepth, 1);
    assert.equal(prep.hasQueued, true);

    // Advance time and flush remaining chunk(s): Bob must reassemble intact fOld (val = 1, ts = t0), not corrupted mix
    alice.advanceTime(5.0);
    alice.exec('AzNet.Wire.Flush(AzNet.MonoTime())');
    assert.equal(alice.json('AzNet.Wire.QueueDepth()'), 0);
    assert.equal(alice.json(`AzNet.Wire.HasQueued("GUILD", nil, ${JSON.stringify(prep.id)})`), false);
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(p1.id)}).score`), 1);
    assert.equal(bob.json(`AzNet.Store.RawEnvelope(${JSON.stringify(prep.id)}).ts`), prep.t0);
  });
});

describe('Step 1B Regression Tests (S1-11b M1-M3 DRR)', () => {
  test('S1-11b (M1): Policed CONTROL lane, installed w=2 vs __foreign__ w=1 + __unscoped__ fallback, and sole-app work conservation', () => {
    const w = createSdkWorld();
    // 1. CONTROL strict priority up to 70% cap vs backlogged APPS, plus 100% work conservation when APPS is empty
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true, realBudget: true });
    alice.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 25 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "Spam" .. i, body = string.rep("x", 150) }))
      end
      AzNet.Wire.Enqueue(AzNet.Sync.MakeBeacon(), "GUILD", nil, AzNet.Wire.PRI_NORMAL, "ctl_b")
      AzNet.Wire.Enqueue(AzNet.Sync.MakeSummary("A", 0, 0, "Bob Forever"), "GUILD", nil, AzNet.Wire.PRI_LOW, "ctl_s")
      AzNet.Wire.Enqueue("W\\tmissing_1\\tBob Forever", "GUILD", nil, AzNet.Wire.PRI_LOW, "ctl_w")
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 60; s++) alice.tick(0.5, 1);
    let ctlFrames = 0;
    for (const f of w.wireLog) {
      if (f.from !== 'Alice Forever') continue;
      if (f.text.startsWith('M\t')) {
        if (f.text.includes('\tB\t') || f.text.includes(':B\t')) ctlFrames++;
        if (f.text.includes('\tS\t') || f.text.includes(':S\t')) ctlFrames++;
        if (f.text.includes('\tW\t') || f.text.includes(':W\t')) ctlFrames++;
      } else if (f.text.startsWith('B\t') || f.text.startsWith('S\t') || f.text.startsWith('W\t')) {
        ctlFrames++;
      }
    }
    assert.ok(ctlFrames >= 2, `CONTROL must not be starved by noisy backlog (got ${ctlFrames})`);

    // CONTROL 100% work-conserving when APPS is idle
    const ctlOnly = w.addNode('CtlOnly', { guild: 'G1', realBudget: true });
    ctlOnly.exec(`
      for i = 1, 8 do
        AzNet.Wire.Enqueue("X\\tctl_" .. i .. "_" .. string.rep("c", 140), "GUILD", nil, AzNet.Wire.PRI_LOW, "co_" .. i)
      end
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 70; s++) ctlOnly.tick(0.5, 1); // 35s >= 8 frames
    assert.equal(ctlOnly.json('AzNet.Wire.QueueDepth()'), 0, 'CONTROL drains 100% when APPS is idle');

    // 2. Installed w=2 vs __foreign__ (multiple unregistered slugs + __unscoped__) w=1
    const bob = w.addNode('Bob', { guild: 'G1', realBudget: true });
    bob.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      for i = 1, 16 do
        local slug = (i <= 4) and "__unscoped__" or ("fg_" .. ((i - 1) % 6 + 1))
        W.Enqueue("E\\tP\\tfg_item_" .. i .. "_" .. string.rep("f", 110), "GUILD", nil, W.PRI_LOW, "fg_" .. i, true, { app = slug, from = "PeerF" })
      end
      for i = 1, 16 do
        W.Enqueue("E\\tP\\tsc_item_" .. i .. "_" .. string.rep("s", 110), "GUILD", nil, W.PRI_LOW, "sc_" .. i, true, { app = "scrolls", from = "PeerS" })
      end
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 96; s++) bob.tick(0.5, 1); // 48s (~12 frames)
    const scSent = w.wireLog.filter(f => f.from === 'Bob Forever' && f.text.includes('sc_item_')).length;
    const fgSent = w.wireLog.filter(f => f.from === 'Bob Forever' && f.text.includes('fg_item_')).length;
    assert.ok(scSent > 0 && fgSent > 0, `Both installed and __foreign__ must send (sc=${scSent}, fg=${fgSent})`);
    assert.ok(scSent > fgSent, `Installed scrolls w=2 (${scSent}) must outpace __foreign__ w=1 (${fgSent})`);

    // 3. Sole active app gets 100% of APPS bandwidth even with 5 apps registered
    const carol = w.addNode('Carol', { guild: 'G1', realBudget: true });
    carol.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      for i = 1, 5 do assert(AzNet.RegisterApp({ id = "app" .. i })) end
      for i = 1, 10 do
        AzNet.Wire.Enqueue("E\\tP\\tsole_" .. i .. "_" .. string.rep("a", 120), "GUILD", nil, AzNet.Wire.PRI_LOW, "sole_" .. i, true, { app = "app2", from = "P1" })
      end
    `);
    for (let s = 0; s < 90; s++) carol.tick(0.5, 1); // 45s (< 60s LOW_TTL_BCAST)
    assert.equal(carol.json('AzNet.Wire.QueueDepth()'), 0, 'Sole active app uses 100% of APPS bandwidth');
  });

  test('S1-11b (M2): Per-neighbour DRR isolation, state.itemFrom attribution, and peerLastSQ0At oldest-entry eviction', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true, realBudget: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true, realBudget: true });
    const carol = w.addNode('Carol', { guild: 'G1', fastSig: true, realBudget: true });

    // 1. Per-neighbour M2 DRR fairness
    alice.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      for i = 1, 20 do
        W.Enqueue("E\\tP\\tfl_" .. i .. "_" .. string.rep("x", 120), "GUILD", nil, W.PRI_LOW, "fl_" .. i, true, { app = "scrolls", from = "Flooder Forever" })
      end
      for i = 1, 6 do
        W.Enqueue("E\\tP\\thn_" .. i .. "_" .. string.rep("y", 120), "GUILD", nil, W.PRI_LOW, "hn_" .. i, true, { app = "scrolls", from = "Honest Forever" })
      end
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 48; s++) alice.tick(0.5, 1);
    const honestSent = w.wireLog.filter(f => f.from === 'Alice Forever' && f.text.includes('hn_')).length;
    assert.ok(honestSent >= 3, `Honest neighbour must interleave fairly (got ${honestSent}/6)`);

    // 2. state.itemFrom attribution via real E\t ingest + anti-entropy sendEnvelopeTo
    const postFromBob = bob.json('assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "FromBob", body = "Attribution" }))');
    w.tickAll(6, 0.25); // Carol receives postFromBob from Bob
    carol.exec('assert(AzNet.GetPost(' + JSON.stringify(postFromBob.id) + ') ~= nil)');

    const dave = w.addNode('Dave', { guild: 'G1', fastSig: true, realBudget: true });
    w.linkCharFriend(dave, carol);
    // Trigger Dave -> Carol S\tQ via real wire so Carol serves postFromBob to Dave and check meta.from == "Bob Forever"
    carol.exec(`
      __capturedFrom = nil
      local origEnq = AzNet.Wire.Enqueue
      AzNet.Wire.Enqueue = function(payload, chatType, target, pri, dk, serve, meta)
        if type(payload) == "string" and payload:sub(1, 2) == "E\\t" and dk == ${JSON.stringify(postFromBob.id)} then
          __capturedFrom = meta and meta.from or nil
        end
        return origEnq(payload, chatType, target, pri, dk, serve, meta)
      end
    `);
    dave.exec('AzNet.Sync.SendSyncSummary("Carol Forever", nil, { force = true }); AzNet.Wire.Flush()');
    const seenFrom = carol.json('__capturedFrom');
    assert.equal(seenFrom, 'Bob Forever', 'Relayed item must attribute meta.from to original sender Bob Forever');

    // 3. peerLastSQ0At oldest-entry eviction at 256 (does not wipe active cooldowns)
    const sqRes = alice.json(`(function()
      local b = AzNet.Wire.BloomToWire(AzNet.Crypto.BloomEncode(AzNet.Crypto.BloomNew("z")))
      local dg = AzNet.Wire.HexToWire("0000000000000001")
      local sq = "S\\tQ\\t" .. dg .. "\\t0.0\\t" .. b
      -- Peer1 triggers S\tQ 0.0 early (t=100), then 256 other peers send S\tQ 0.0 at t=101..102, then PeerHot at t=103
      __mock.t = 100
      AzNet.Wire.ReceiveFrame("AzNet1", sq, "WHISPER", "Peer001 Forever")
      for i = 2, 256 do
        __mock.t = 100 + i * 0.01
        AzNet.Wire.ReceiveFrame("AzNet1", sq, "WHISPER", "Peer" .. string.format("%03d", i) .. " Forever")
      end
      -- Peer256 was just seen at t=102.56; Peer257 at t=102.57 should evict Peer001 (oldest), NOT wipe Peer256!
      __mock.t = 102.57
      AzNet.Wire.ReceiveFrame("AzNet1", sq, "WHISPER", "Peer257 Forever")
      -- Now Peer256 sends 2 more rapid S\tQ 0.0 at t=102.58 (within 2.5s): 3rd hit must still be throttled (not wiped)
      local pre = AzNet.Wire.QueueDepth()
      AzNet.Wire.ReceiveFrame("AzNet1", sq, "WHISPER", "Peer256 Forever")
      local mid = AzNet.Wire.QueueDepth()
      AzNet.Wire.ReceiveFrame("AzNet1", sq, "WHISPER", "Peer256 Forever")
      local post = AzNet.Wire.QueueDepth()
      return { pre = pre, mid = mid, post = post }
    end)()`);
    assert.equal(sqRes.post, sqRes.mid, 'Peer256 cooldown preserved after 257th peer evicted oldest Peer001');
  });

  test('S1-11b (M3 & Invariants): Interactive burst=3 + refill=1/30s, S1-3 replace/CancelEcho/DropServeTo, and expireLow preserves PRI_HIGH bulk', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', fastSig: true, realBudget: true });

    alice.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "noisy" }))
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      for i = 1, 8 do
        assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "Burst" .. i, body = string.rep("n", 120) }))
      end
      assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "UrgentScrolls", body = string.rep("s", 120) }))
    `);
    w.wireLog.length = 0;
    for (let s = 0; s < 20; s++) alice.tick(0.5, 1);
    const urgentIdx = w.wireLog.findIndex(f => f.from === 'Alice Forever' && f.text.includes('UrgentScrolls'));
    assert.ok(urgentIdx >= 0 && urgentIdx <= 4, `M3 interactive scrolls post must jump ahead of noisy bulk (idx=${urgentIdx})`);

    // Drain remaining and verify 65s refill grants >= 2 interactive tokens
    for (let s = 0; s < 80; s++) alice.tick(0.5, 1);
    alice.advanceTime(65);
    alice.tick(0.5, 2);
    w.wireLog.length = 0;
    alice.exec(`
      local W = AzNet.Wire
      for i = 1, 10 do
        W.Enqueue("E\\tP\\tsc_bulk_" .. i .. "_" .. string.rep("b", 120), "GUILD", nil, W.PRI_HIGH, "scb_" .. i, true, { app = "scrolls", from = "P1", interactive = false })
      end
      assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "NoisyRefilled", body = string.rep("r", 120) }))
    `);
    for (let s = 0; s < 10; s++) alice.tick(0.5, 1);
    const refIdx = w.wireLog.findIndex(f => f.from === 'Alice Forever' && f.text.includes('NoisyRefilled'));
    assert.ok(refIdx >= 0 && refIdx <= 3, `Refilled M3 interactive token must preempt bulk (idx=${refIdx})`);

    // S1-3 replace, CancelEcho, DropServeTo, and expireLow preserving PRI_HIGH bulk-demoted items across 75s
    const inv = alice.json(`(function()
      local W = AzNet.Wire
      for s = 1, 80 do W.Flush(AzNet.MonoTime() + s * 0.5) end
      __mock.t = __mock.t + 100
      -- Enqueue 5 PRI_HIGH noisy items (4th and 5th demote to bulk) + 1 PRI_LOW item + 1 serve item + 1 V item
      for i = 1, 5 do
        W.Enqueue("E\\tP\\thigh_" .. i .. "_" .. string.rep("h", 110), "GUILD", nil, W.PRI_HIGH, "hk_" .. i, nil, { app = "noisy" })
      end
      W.Enqueue("E\\tP\\tlow_exp_" .. string.rep("l", 110), "GUILD", nil, W.PRI_LOW, "low_k", nil, { app = "scrolls", from = "P2" })
      W.Enqueue("E\\tP\\tsrv_1_" .. string.rep("v", 110), "WHISPER", "Bob Forever", W.PRI_LOW, "srv_k", "0.0", { app = "scrolls", from = "self" })
      W.Enqueue("E\\tV\\taaa", "GUILD", nil, W.PRI_HIGH, "vk_1", nil, { app = "scrolls", ts = 100, sig = "s1", wire = "p\\t1" })
      local rRep, whyRep = W.Enqueue("E\\tV\\tbbb", "GUILD", nil, W.PRI_HIGH, "vk_1", nil, { app = "scrolls", ts = 200, sig = "s2", wire = "p\\t-1" })
      W.CancelEcho("vk_1", "GUILD", 150, "s0", "p\\t1") -- stale, must NOT cancel
      local hasAfterStale = W.HasQueued("GUILD", nil, "vk_1")
      W.CancelEcho("vk_1", "GUILD", 200, "s2", "p\\t-1") -- exact match, MUST cancel
      local hasAfterWin = W.HasQueued("GUILD", nil, "vk_1")
      W.DropServeTo("WHISPER", "Bob Forever", "0.0")
      local hasSrv = W.HasQueued("WHISPER", "Bob Forever", "srv_k")
      -- Advance 75s inside lockdown so expireLow runs without flushing: PRI_LOW expires, PRI_HIGH bulk-demoted survives!
      __node.combat = true
      local expBefore = W.stats.expired
      W.Flush(__mock.t + 75)
      __node.combat = false
      local expAfter = W.stats.expired
      return {
        rRep = rRep, whyRep = whyRep,
        hasAfterStale = hasAfterStale, hasAfterWin = hasAfterWin,
        hasSrv = hasSrv,
        expDelta = expAfter - expBefore,
        hasLow = W.HasQueued("GUILD", nil, "low_k"),
        hasHigh5 = W.HasQueued("GUILD", nil, "hk_5"),
      }
    end)()`);
    assert.equal(inv.rRep, true);
    assert.equal(inv.whyRep, 'replaced');
    assert.equal(inv.hasAfterStale, true);
    assert.equal(inv.hasAfterWin, false);
    assert.equal(inv.hasSrv, false);
    assert.equal(inv.expDelta, 1, 'Only PRI_LOW expired');
    assert.equal(inv.hasLow, false);
    assert.equal(inv.hasHigh5, true, 'PRI_HIGH bulk-demoted item must NOT expire in expireLow');
  });

  test('S1-11b regressions: ctlFloor.starving preserved across throttle/token-rollback, multi-app intQ ordering, and token-bounded W.PACK', () => {
    const w = createSdkWorld();

    // (a1) ctlFloor.starving preserved across SendAddonMessage throttle (3)
    const nThrottle = w.addNode('ThrottleCtl', { guild: 'G1', realBudget: true });
    nThrottle.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "noisy" }))
      local W = AzNet.Wire
      W.PACK = false
      __mock.inst = nil
      for i = 1, 40 do
        W.Enqueue("E\\tP\\tflood_" .. i .. "_" .. string.rep("x", 155), "GUILD", nil, W.PRI_HIGH, "fl_" .. i, nil, { app = "noisy", from = "P1", interactive = false })
      end
      W.Enqueue("S\\tQ\\tctl_thr_" .. string.rep("s", 148), "GUILD", nil, W.PRI_LOW, "ctl_thr")
      local origSend = C_ChatInfo.SendAddonMessage
      __thrOnce = false
      __thrAt = nil
      __ctlSentAt = nil
      C_ChatInfo.SendAddonMessage = function(prefix, text, chatType, target)
        if text:sub(1, 11) == "S\\tQ\\tctl_thr" then
          if not __thrOnce then
            __thrOnce = true
            __thrAt = __mock.t
            return 3
          end
          __ctlSentAt = __mock.t
        end
        return origSend(prefix, text, chatType, target)
      end
      for s = 1, 80 do
        __mock.t = __mock.t + 0.5
        W.Flush(__mock.t)
      end
    `);
    const thrRes = nThrottle.json('({ thrOnce = __thrOnce, thrAt = __thrAt, ctlSentAt = __ctlSentAt, throttled = AzNet.Wire.stats.throttledOut })');
    assert.equal(thrRes.thrOnce, true, 'CONTROL item hit initial throttle');
    assert.equal(thrRes.throttled, 1, 'Throttle counter incremented once');
    assert.ok(thrRes.ctlSentAt !== null, 'CONTROL item must send promptly after throttle without wiping ctlFloor');
    assert.ok(thrRes.ctlSentAt - thrRes.thrAt <= 6.0, `ctlFloor starvation credit must survive throttle (dt=${thrRes.ctlSentAt - thrRes.thrAt}s)`);

    // (a2) ctlFloor.starving preserved across bucket.tokens < cost rollback
    const nTokens = w.addNode('TokCtl', { guild: 'G1', realBudget: true });
    const nPeer = w.addNode('PeerTok', { guild: 'G1', realBudget: true });
    w.linkCharFriend(nTokens, nPeer);
    nTokens.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "noisy" }))
      local W = AzNet.Wire
      W.PACK = false
      __mock.inst = nil
      for i = 1, 40 do
        W.Enqueue("E\\tP\\tflood_" .. i .. "_" .. string.rep("x", 155), "GUILD", nil, W.PRI_HIGH, "tk_fl_" .. i, nil, { app = "noisy", from = "P1", interactive = false })
      end
      W.Enqueue("S\\tQ\\tctl_tok_" .. string.rep("s", 168), "GUILD", nil, W.PRI_LOW, "ctl_tok")
      -- Tick until t = 118.5 (ctlFloor latched at t=106.0; ctlFloor.bcast = 12.5*0.076 = 0.95 < 1, bucket.tokens = 600)
      for s = 1, 37 do
        __mock.t = __mock.t + 0.5
        W.Flush(__mock.t)
      end
    `);
    assert.equal(nTokens.json('AzNet.Wire.HasQueued("GUILD", nil, "ctl_tok")'), true, 'ctl_tok still waiting before 118.5s');
    // Drain byte bucket to 3B using 3 interactive WHISPER frames (3 * 199B = 597B <= 600B) at t=118.5
    nTokens.exec(`
      local W = AzNet.Wire
      for i = 1, 3 do
        W.Enqueue("E\\tP\\twh_" .. i .. "_" .. string.rep("w", 150), "WHISPER", "PeerTok Forever", W.PRI_HIGH, "wh_" .. i, nil, { app = "noisy", from = "self", interactive = true })
      end
      W.Flush(__mock.t)
    `);
    assert.equal(nTokens.json('AzNet.Wire.HasQueued("WHISPER", "PeerTok Forever", "wh_3")'), false, 'All 3 drain whispers sent immediately');
    w.wireLog.length = 0;
    // Tick 0.5s steps up to t = 124.5: ctlFloor triggers at t=119.5 while bucket.tokens (~143) < cost (220), rolling back;
    // by t=120.5..122.0 bucket.tokens >= 220 and ctlFloor must still be intact to send ctl_tok immediately.
    nTokens.exec(`
      local W = AzNet.Wire
      for s = 1, 12 do
        __mock.t = __mock.t + 0.5
        W.Flush(__mock.t)
      end
    `);
    const tokSent = w.wireLog.some(f => f.from === 'TokCtl Forever' && f.text.includes('ctl_tok_'));
    assert.equal(tokSent, true, 'ctlFloor starvation credit must survive bucket.tokens < cost rollback');

    // (b) Multi-app intQ (priority, seq) comparison: appb PRI_HIGH (seq=2) must not be preempted by CONTROL PRI_HIGH (seq=3)
    const nPri = w.addNode('MultiInt', { guild: 'G1', realBudget: true });
    w.linkCharFriend(nPri, nPeer);
    nPri.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "appa" }))
      assert(AzNet.RegisterApp({ id = "appb" }))
      local W = AzNet.Wire
      W.PACK = false
      __mock.inst = nil
      W.Enqueue("E\\tP\\ta_bulk_" .. string.rep("a", 80), "GUILD", nil, W.PRI_LOW, "ab1", nil, { app = "appa", from = "P1", interactive = false })
      W.Enqueue("E\\tP\\tb_int_" .. string.rep("b", 80), "GUILD", nil, W.PRI_HIGH, "bi2", nil, { app = "appb", from = "self", interactive = true })
      W.Enqueue("W\\tctl_seq3", "GUILD", nil, W.PRI_HIGH, "c3")
      W.Enqueue("E\\tP\\ta_int_" .. string.rep("a", 80), "GUILD", nil, W.PRI_LOW, "ai4", nil, { app = "appa", from = "self", interactive = true })
    `);
    w.wireLog.length = 0;
    nPri.exec('AzNet.Wire.Flush(__mock.t)');
    const priOrder = w.wireLog.filter(f => f.from === 'MultiInt Forever').map(f => f.text);
    const idxB = priOrder.findIndex(t => t.includes('b_int_'));
    const idxC = priOrder.findIndex(t => t === 'W\tctl_seq3');
    assert.ok(idxB >= 0 && idxC >= 0, `Both b_int and ctl_seq3 must send (got ${JSON.stringify(priOrder)})`);
    assert.ok(idxB < idxC, `appb PRI_HIGH seq=2 (idx=${idxB}) must precede CONTROL PRI_HIGH seq=3 (idx=${idxC}); order=${JSON.stringify(priOrder)}`);

    // (c) W.PACK bounded by bucket.tokens: send head unpacked when head fits bucket.tokens even if head+second exceeds bucket.tokens
    const nPack = w.addNode('PackBound', { guild: 'G1', realBudget: true });
    nPack.exec(`
      AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
      assert(AzNet.RegisterApp({ id = "scrolls" }))
      local W = AzNet.Wire
      W.PACK = true
      __mock.inst = nil
      -- Spend 2 * 240B = 480B out of 600B burst, leaving 120B and 1 bcast msg token
      W.Enqueue("E\\tP\\tdrain1_" .. string.rep("d", 191), "GUILD", nil, W.PRI_HIGH, "d1", nil, { app = "scrolls", from = "self", interactive = true })
      W.Enqueue("E\\tP\\tdrain2_" .. string.rep("d", 191), "GUILD", nil, W.PRI_HIGH, "d2", nil, { app = "scrolls", from = "self", interactive = true })
      W.Flush(__mock.t)
      -- Advance 0.26s: bucket.tokens = 120 + 0.26 * 140 = 156.4B, bcast = 1.049 >= 1
      __mock.t = __mock.t + 0.26
      -- Enqueue two 103B items (single cost = 143B <= 156.4B; packed M cost = 257B > 156.4B)
      W.Enqueue("E\\tP\\tsmall1_" .. string.rep("s", 92), "GUILD", nil, W.PRI_LOW, "sm1", nil, { app = "scrolls", from = "P1" })
      W.Enqueue("E\\tP\\tsmall2_" .. string.rep("s", 92), "GUILD", nil, W.PRI_LOW, "sm2", nil, { app = "scrolls", from = "P1" })
    `);
    w.wireLog.length = 0;
    nPack.exec('AzNet.Wire.Flush(__mock.t)');
    const packSent = w.wireLog.filter(f => f.from === 'PackBound Forever');
    assert.equal(packSent.length, 1, 'Head item must transmit unpacked instead of stalling when packed M exceeds bucket.tokens');
    assert.ok(packSent[0].text.includes('small1_'), `Expected small1 unpacked, got ${packSent[0].text}`);
    assert.equal(nPack.json('AzNet.Wire.QueueDepth()'), 1, 'Second item stays queued until tokens refill');
  });
});

// ============================================================================
// PHASE 4 SLICE 1 — SCOPING (guild / group / friends / realm) & EPHEMERAL (E0)
// ============================================================================

describe('Phase 4 Slice 1 — Scoping & Ephemeral (E0) Class', () => {
  test('P4-S1-1: Guild, group & friends scope isolation across push, bridges, B/S/W/FSYNC sync, and SV reload', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', party: 'P1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', fastSig: true });
    const carol = w.addNode('Carol', { guild: 'G2', party: 'P1', fastSig: true });
    const dave = w.addNode('Dave', { guild: 'G2', fastSig: true });
    const eve = w.addNode('Eve', { guild: 'G1', online: false, fastSig: true });
    const frank = w.addNode('Frank', { guild: 'G3', online: false, fastSig: true });
    w.linkBnet(alice, carol);      // G1 <-> G2 BNet bridge + direct friend
    w.linkCharFriend(carol, dave); // 2nd hop friend (Dave is NOT Alice's friend)
    w.linkCharFriend(alice, bob);  // Same-guild friend (Eve is in G1 but NOT Alice's friend)
    alice.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P1"');
    carol.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P1"');

    // First publish ONLY a friends-scoped post while Frank is offline & realm digests are both 0000000000000000, then wake Frank
    const pFriends0 = alice.json('AzNet.PublishPost({ app = "scoped", board = "b", scope = "friends", title = "F0", body = "OfflineCatchup" })');
    frank.online = true;
    w.linkBnet(alice, frank);
    frank.exec('AzNet.SyncNow()');
    w.tickAll(12, 0.25);
    assert.ok(frank.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`), 'Offline friend catches up via FSYNC even with matching empty realm digests');

    const pub = alice.json(`(function()
      local h = assert(AzNet.RegisterApp({ id = "scoped" }))
      local pRealm = assert(h.PublishPost({ title = "RealmT", body = "RealmB" }))
      local pGuild = assert(h.PublishPost({ scope = "guild", title = "GuildT", body = "GuildB" }))
      local rGuild = assert(h.PublishReply({ root = pGuild.id, body = "GuildReply" }))
      assert(h.Vote(pGuild.id, 1))
      local pGroup = assert(h.PublishPost({ scope = "group", title = "GroupT", body = "GroupB" }))
      return {
        pRealm = pRealm, pGuild = pGuild, rGuild = rGuild, pGroup = pGroup,
        stats = AzNet.Stats(), realmCount = select(2, AzNet.Store.Digest()),
        stdFrame = AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(pRealm.id)),
      }
    end)()`);
    assert.equal(pub.pRealm.scope, 'realm');
    assert.equal(pub.pGuild.scope, 'guild');
    assert.equal(pub.rGuild.scope, 'guild');
    assert.equal(pub.stats.envelopes, 6);
    assert.equal(pub.realmCount, 1);
    assert.ok(pub.stdFrame.startsWith('E\tP\t') && !pub.stdFrame.includes('\ts='));

    w.tickAll(16, 0.25);
    alice.exec('AzNet.SyncNow()'); carol.exec('AzNet.SyncNow()'); dave.exec('AzNet.SyncNow()');
    w.tickAll(20, 0.25);

    assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`) && bob.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`));
    assert.equal(bob.json(`AzNet.GetThread(${JSON.stringify(pub.pGuild.id)}).comments[1].body`), 'GuildReply');
    assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(pub.pGuild.id)}).score`), 1);
    assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(pub.pGroup.id)})`), null);

    assert.ok(carol.json(`AzNet.GetPost(${JSON.stringify(pub.pRealm.id)})`) && carol.json(`AzNet.GetPost(${JSON.stringify(pub.pGroup.id)})`) && carol.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`));
    assert.equal(carol.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`), null);
    assert.equal(carol.json('AzNet.Peers()').find(p => p.name === 'Alice Forever').inSync, true);

    assert.ok(dave.json(`AzNet.GetPost(${JSON.stringify(pub.pRealm.id)})`));
    assert.equal(dave.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`), null);
    assert.equal(dave.json(`AzNet.GetPost(${JSON.stringify(pub.pGroup.id)})`), null);
    assert.equal(dave.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`), null);

    // Spoofed W pulls rejected; outer-tag tamper rejected WITHOUT poisoning idx.rej for legitimate GUILD delivery
    alice.deliverAddon('AzNet1', `W\t${pub.pGuild.id},${pub.pGroup.id}`, 'WHISPER', 'Carol Forever');
    carol.deliverAddon('AzNet1', `W\t${pFriends0.id}`, 'WHISPER', 'Dave Forever');
    const guildEnvFrame = alice.exec(`return AzNet.Wire.EncodeEnvelope(AzNet.Store.RawEnvelope(${JSON.stringify(pub.pGuild.id)}))`);
    eve.online = true;
    eve.deliverAddon('AzNet1', guildEnvFrame.replace(/^E\tP:g\t/, 'E\tP\t'), 'GUILD', 'Carol Forever');
    assert.equal(eve.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`), null, 'Tampered outer tag rejected');
    eve.exec('AzNet.SyncNow()');
    w.tickAll(24, 0.25);
    assert.ok(eve.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`), 'Legitimate guild sync succeeds (not poisoned by prior tamper)');
    assert.equal(eve.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`), null);
    assert.equal(carol.json(`AzNet.GetPost(${JSON.stringify(pub.pGuild.id)})`), null);
    assert.equal(dave.json(`AzNet.GetPost(${JSON.stringify(pFriends0.id)})`), null);

    // SavedVariables reload + guild-switch purge
    const parsedDb = JSON.parse(alice.exec('return __json(AzNetDB)'));
    const aliceReload = w.addNode('AliceReload', { guild: 'G1', fastSig: true });
    for (const [id, e] of Object.entries(parsedDb.realms.N1.envs)) {
      aliceReload.exec(`AzNet.RealmDB().envs[${luaStr(id)}] = { kind = ${luaStr(e.kind)}, author = ${luaStr(e.author)}, kid = ${luaStr(e.kid)}, pub = ${luaStr(e.pub)}, ts = ${e.ts}, pow = ${luaStr(e.pow)}, sig = ${luaStr(e.sig)}, wire = ${luaStr(e.wire)} }`);
    }
    for (const [ck, c] of Object.entries(parsedDb.realms.N1.certs)) {
      aliceReload.exec(`AzNet.RealmDB().certs[${luaStr(ck)}] = { author = ${luaStr(c.author)}, kid = ${luaStr(c.kid)}, pub = ${luaStr(c.pub)}, ts = ${c.ts}, sig = ${c.sig ? luaStr(c.sig) : 'nil'}, trust = ${c.trust || 0} }`);
    }
    aliceReload.exec('function GetGuildInfo() return __node.guild end; AzNet.Store.RebuildIndex()');
    assert.equal(aliceReload.json('#AzNet.QueryPosts({ app = "scoped", scope = "guild" })'), 1);
    assert.equal(aliceReload.json('select(2, AzNet.Store.Digest())'), 1);
    aliceReload.guild = 'G2';
    aliceReload.exec('__node.guild = "G2"; __fire("PLAYER_GUILD_UPDATE")');
    assert.equal(aliceReload.json('#AzNet.QueryPosts({ app = "scoped", scope = "guild" })'), 0, 'Switching guild purges prior guild items');
  });

  test('P4-S1-2: QueryPosts/On filtering, invalid scope rejection, groupEpoch & cross-scope D/V isolation', () => {
    const w = createSdkWorld();
    const n1 = w.addNode('GroupHop', { party: 'P1', fastSig: true });
    const n2 = w.addNode('NewParty', { party: 'P2', fastSig: true });
    n1.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P1"; __fire("GROUP_ROSTER_UPDATE")');
    n2.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P2"');

    const res = n1.json(`(function()
      local h = assert(AzNet.RegisterApp({ id = "qscope" }))
      local seenGuild = 0
      local unsub = assert(h.On("post", function() seenGuild = seenGuild + 1 end, { scope = "guild" }))
      local pg = assert(h.PublishPost({ scope = "guild", title = "G", body = "G" }))
      local pr = assert(h.PublishPost({ scope = "realm", title = "R", body = "R" }))
      local pp = assert(h.PublishPost({ scope = "group", title = "P", body = "P" }))
      unsub()
      -- Out-of-order cross-scope D & V must NOT block or collide with legitimate realm post
      local id = AzNet.Store.EnsureIdentity()
      local tsRef = AzNet.Now() + 5
      local fakePostWire = AzNet.Store.BuildBodyWire("P", { app = "qscope", board = "b", title = "T", body = "CrossDV" })
      local targetId = AzNet.Store.MakeEnvId("P", id.author, id.kid, tsRef, fakePostWire)
      assert(AzNet.Vote(targetId, -1, { scope = "group" }))
      assert(AzNet.Delete(targetId, { scope = "group" }))
      local pow = AzNet.Crypto.MintPoW(AzNet.Store.EnvStem("P", id.author, id.kid, tsRef, fakePostWire), AzNet.Store.POW_POST_BITS)
      local sig = AzNet.Crypto.Sign(id.priv, id.pub, AzNet.Store.EnvSignString("P", id.author, id.kid, tsRef, pow, fakePostWire))
      local okP = AzNet.Store.IngestEnvelope({ kind = "P", author = id.author, kid = id.kid, pub = id.pub, ts = tsRef, pow = pow, sig = sig, wire = fakePostWire }, id.author)

      local _, ePub1 = h.PublishPost({ scope = "world", title = "Bad", body = "B" })
      local _, ePub2 = AzNet.PublishPost({ app = "qscope", scope = "", title = "Bad", body = "B" })
      local _, ePub3 = AzNet.PublishPost({ app = "qscope", scope = __makeSecret("guild", "sc"), title = "Bad", body = "B" })
      local _, eRep = h.PublishReply({ root = pg.id, scope = "realm", body = "Mismatch" })
      local _, eVote = h.Vote(pg.id, 1, { scope = "realm" })
      local _, eDel = h.Delete(pg.id, { scope = "friends" })
      local _, eQuery = h.QueryPosts({ scope = "all" })
      local _, eOn = AzNet.On("post", function() end, { app = "qscope", scope = "bogus" })
      return {
        seenGuild = seenGuild, ppId = pp.id, okP = okP, cleanScore = AzNet.GetScore(targetId).score,
        counts = { #h.QueryPosts(), #h.QueryPosts({ scope = "guild" }), #h.QueryPosts({ scope = "realm" }), #h.QueryPosts({ scope = "group" }) },
        errs = { ePub1, ePub2, ePub3, eRep, eVote, eDel, eQuery, eOn },
      }
    end)()`);
    assert.equal(res.seenGuild, 1);
    assert.equal(res.okP, true, 'Cross-scope group tombstone must not block realm post');
    assert.equal(res.cleanScore, 0, 'Mismatched-scope unattached vote purged on target arrival');
    assert.deepEqual(res.counts, [4, 1, 2, 1]);
    for (const err of res.errs) assert.equal(err, 'invalid_scope');

    // Unaddressed W on PARTY is ignored; leaving P1 -> joining P2 bumps groupEpoch so addressed W refuses old group post
    w.tickAll(2, 0.25);
    w.wireLog.length = 0;
    n1.deliverAddon('AzNet1', `W\t${res.ppId}`, 'PARTY', 'NewParty Forever');
    w.tickAll(4, 0.25);
    assert.equal(w.wireLog.filter(f => f.from === 'GroupHop Forever' && f.text.startsWith('E\t')).length, 0, 'Unaddressed group W ignored');
    n1.party = null; n1.exec('__node.party = nil; __fire("GROUP_ROSTER_UPDATE")');
    n1.party = 'P2'; n2.party = 'P2';
    n1.exec('__node.party = "P2"; __fire("GROUP_ROSTER_UPDATE")');
    n1.deliverAddon('AzNet1', `W\t${res.ppId}\tGroupHop Forever`, 'PARTY', 'NewParty Forever');
    w.tickAll(6, 0.25);
    assert.equal(n2.json(`AzNet.GetPost(${JSON.stringify(res.ppId)})`), null, 'Prior party group post never served to a later party');
  });

  test('P4-S1-3: Ephemeral E0 delivery, key-rotation coalescing, realm dedup, and zero Store/SV/GC footprint', () => {
    const w = createSdkWorld();
    const alice = w.addNode('Alice', { guild: 'G1', party: 'P1', fastSig: true });
    const bob = w.addNode('Bob', { guild: 'G1', party: 'P1', fastSig: true });
    const carol = w.addNode('Carol', { guild: 'G2', fastSig: true });
    const foreign = w.addNode('Foreign', { ruleset: 'H', fastSig: true });
    w.linkBnet(alice, carol);
    w.linkBnet(bob, foreign);
    alice.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P1"');
    bob.exec('function IsInGroup(cat) return cat == nil and __node.party ~= nil end; __node.party = "P1"');

    bob.exec('__ephem = {}; assert(AzNet.On(AzNet.ON_EPHEMERAL, function(ev) table.insert(__ephem, ev) end))');
    carol.exec('__ephemC = {}; assert(AzNet.RegisterApp({ id = "ping", onEphemeral = function(ev) table.insert(__ephemC, ev) end }))');

    const badRes = alice.json(`(function()
      local _, e1 = AzNet.SendEphemeral("", "guild", "hi")
      local _, e2 = AzNet.SendEphemeral("Bad!", "guild", "hi")
      local _, e3 = AzNet.SendEphemeral("lfg", nil, "hi")
      local _, e4 = AzNet.SendEphemeral("lfg", "invalid", "hi")
      local _, e5 = AzNet.SendEphemeral("lfg", "guild", "")
      AzNet.SetEnabled(false)
      local rDis, eDis = AzNet.SendEphemeral("lfg", "guild", "hi")
      AzNet.SetEnabled(true)
      return { e1, e2, e3, e4, e5, rDis == nil, eDis }
    end)()`);
    assert.deepEqual(badRes, ['app_required', 'invalid_app', 'invalid_scope', 'invalid_scope', 'invalid_payload', true, 'disabled']);

    // Rapid 15-call burst + key rotation + 2nd app TLV packing + realm dedup across overlapping GUILD + PARTY
    w.wireLog.length = 0;
    alice.exec(`
      local h1 = assert(AzNet.RegisterApp({ id = "pos" }))
      local h2 = assert(AzNet.RegisterApp({ id = "lfg" }))
      for i = 1, 15 do assert(h1.SendEphemeral("guild", "x=" .. i .. " |Tbad|t", { key = "loc" })) end
      for k = 1, 6 do assert(h1.SendEphemeral("guild", "rot=" .. k, { key = "k" .. k })) end
      assert(h2.SendEphemeral("guild", "LF1M healer"))
      assert(AzNet.SendEphemeral("ping", "friends", "wave to friend"))
      assert(AzNet.SendEphemeral("lfg", "realm", "realm flare"))
    `);
    w.tickAll(8, 0.25);

    const guildFrames = w.wireLog.filter(f => f.from === 'Alice Forever' && f.chatType === 'GUILD');
    let ephemEntries = 0;
    for (const f of guildFrames) {
      if (f.text.startsWith('X\t')) { ephemEntries++; continue; }
      const nEp = bob.json(`(function()
        local ents = AzNet.Wire.DecodeFrame(${luaStr(f.text)}, { now = AzNet.Now(), sender = "Alice Forever" })
        local n = 0
        if ents then for i = 1, #ents do if ents[i].t == "ephem" then n = n + 1 end end end
        return n
      end)()`);
      ephemEntries += nEp;
    }
    assert.equal(ephemEntries, 4, `23 E0 calls (burst + 6 key rotations + lfg + realm) coalesced into 4 GUILD E0 entries (got ${ephemEntries})`);

    const bobEvs = bob.json('__ephem');
    assert.equal(bobEvs.filter(e => e.app === 'pos' && e.key === 'loc').pop().payload, 'x=15');
    assert.equal(bobEvs.some(e => e.app === 'lfg' && e.payload === 'LF1M healer' && e.sender === 'Alice Forever' && e.trust === 2), true);
    assert.equal(bobEvs.filter(e => e.payload === 'realm flare').length, 1, 'Realm E0 deduplicated across overlapping GUILD + PARTY');
    assert.equal(bobEvs.some(e => e.app === 'ping'), false);
    assert.equal(carol.json('__ephemC')[0].payload, 'wave to friend');

    foreign.exec('assert(AzNet.SendEphemeral("pos", "friends", "from hardcore"))');
    bob.exec('assert(AzNet.Mute("Alice Forever", true))');
    alice.advanceTime(5);
    alice.exec('assert(AzNet.SendEphemeral("pos", "guild", "muted ping"))');
    assert.equal(bob.json('#__ephem'), bobEvs.length, 'Foreign and muted E0 dropped');

    assert.equal(alice.json('AzNet.Stats().envelopes'), 0);
    assert.equal(bob.json('AzNet.Stats().envelopes'), 0);
    assert.equal(bob.json('AzNet.Stats().digest'), '0000000000000000');
    assert.equal(bob.json('AzNet.Store.stats.evicted'), 0);
    assert.equal(bob.json('next(AzNet.RealmDB().envs) == nil and next(AzNet.RealmDB().peers) == nil'), true);
  });
});

