'use strict';
const { before, afterEach, test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const harness = require('./harness-env');
const { luaStr, AZNET_FILES } = harness;

let testRt;
const openBuses = [];
before(async () => {
  testRt = await harness.createTestRuntime();
  await testRt.prepare(16);
});
afterEach(() => {
  while (openBuses.length) openBuses.pop().close();
});

// Virtual multi-node WoW network bus!
function createMeshBus() {
  const nodes = new Map();
  const wireLog = [];
  const bus = {
    nodes,
    wireLog,
    close() {
      for (const n of nodes.values()) n.vm.close();
    },
    addNode(name, opts = {}) {
      const vm = testRt.acquireVM();
      const node = {
        name,
        realm: opts.realm || 'Forever',          // the surname: Forever names are "First Last"
        ruleset: opts.ruleset || 'N',
        guild: opts.guild || null,
        zone: opts.zone || 'Stormwind',
        online: true,
        combat: false,
        secretMode: false,
        systemChat: [],
        vm,
        L: vm.L,
      };

      const exec = (code, chunkName = '=exec') => vm.exec(code, chunkName);
      node.exec = exec;
      node.json = (expr) => JSON.parse(exec(`return __json(${expr})`));
      node.setHostFn = (fnName, fn) => vm.setGlobalFn(fnName, fn);

      // Install JS bridge for SendAddonMessage so packets route across virtual WoW players!
      vm.setGlobalFn('__hostSendAddon', (a) => {
        const prefix = a.str(1);
        const text = a.latin1(2);        // raw bytes, one char per byte
        const chatType = a.str(3);
        const target = a.isString(4) ? a.str(4) : '';
        wireLog.push({ from: `${name} ${node.realm}`, prefix, text, chatType, target });

        // Enforce real WoW wire invariants on EVERY transmitted packet!
        if (text.length > 255) {
          throw new Error(`Frame > 255 bytes (${text.length}B): ${text.slice(0, 40)}`);
        }
        // Addon messages carry bytes 1-255 (checked in WoW Forever); only NUL is unsafe.
        if (text.includes('\0')) {
          throw new Error(`Unsafe byte (NUL) on wire: ${JSON.stringify(text)}`);
        }

        if (!node.online) {
          a.retInt(9);
          return;
        }

        const fullSender = `${name} ${node.realm}`;
        if (chatType === 'WHISPER') {
          const shortTarget = target.replace(/ .*$/, '');
          const dest = nodes.get(shortTarget);
          if (!dest || !dest.online) {
            // Simulate WoW server's offline player system message!
            node.deliverSystem(`No player named '${target}' is currently playing.`);
          } else {
            dest.deliverAddon(prefix, text, 'WHISPER', fullSender);
          }
        } else if (chatType === 'GUILD') {
          if (!node.guild) { a.retInt(9); return; }
          for (const peer of nodes.values()) {
            if (peer.online && peer.guild === node.guild) {
              peer.deliverAddon(prefix, text, 'GUILD', fullSender);
            }
          }
        } else if (chatType === 'YELL' || chatType === 'SAY') {
          // Target client: SAY/YELL addon messages are InvalidChatType (4) and reach nobody.
          a.retInt(4);
          return;
        } else if (chatType === 'PARTY' || chatType === 'RAID') {
          for (const peer of nodes.values()) {
            if (peer.online && peer.party && peer.party === node.party) {
              peer.deliverAddon(prefix, text, chatType, fullSender);
            }
          }
        }
        a.retInt(0); // Enum.SendAddonMessageResult.Success = 0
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

        __node = { name = ${JSON.stringify(name)}, realm = ${JSON.stringify(node.realm)}, ruleset = ${JSON.stringify(node.ruleset)}, guild = ${JSON.stringify(node.guild)}, combat = false, sysLog = {}, filters = {} }
        ERR_CHAT_PLAYER_NOT_FOUND_S = "No player named '%s' is currently playing."
        function UnitName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function UnitFullName(u) if u == "player" or u == nil then return __node.name, __node.realm end return nil end
        function GetRealmName() return "" end
        __RULESET = __node.ruleset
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
        function issecretvalue(v) return type(v) == "table" and v.__secret == true end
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

      for (const f of AZNET_FILES) {
        exec(harness.readAddonFile(f), '@AzNet/' + f);
      }
      // Protocol-logic tests run with the old generous Wire budget so their tick counts stay short; the real
      // budget (Wire.lua defaults) is exercised by its own test (opts.realBudget).
      if (!opts.realBudget) exec('local W = AzNet.Wire; W.RATE_BYTES_PER_SEC = 600; W.BURST_BYTES = 1200; W.MSG_BURST = 10; W.MSG_PER_SEC = 10; W.WHISPER_TARGETS_PER_MIN = 50; W.PACK = false');
      exec(`__fire("PLAYER_LOGIN")`);

      node.deliverAddon = (prefix, text, chan, sender) => {
        vm.fire('CHAT_MSG_ADDON', prefix, text, chan, sender);
      };
      node.deliverSystem = (msg) => {
        exec(`__deliverSys(${JSON.stringify(msg)})`);
      };
      node.tick = (dt = 0.25, steps = 4) => {
        exec(`for _ = 1, ${steps} do __tick(${dt}) end`);
      };

      nodes.set(name, node);
      return node;
    },
    tickAll(rounds = 8, dt = 0.25) {
      for (let r = 0; r < rounds; r++) {
        for (const n of nodes.values()) {
          if (n.online) n.exec(`__tick(${dt})`);
        }
      }
    },
  };
  openBuses.push(bus);
  return bus;
}

test('1. SHA-256 matches Node.js OpenSSL FIPS vectors & Schnorr signs/verifies accurately', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice');

  for (const sample of ['', 'abc', 'abcdbcdeprecisely56bytes_abcdbcde_1234567890_abcdefghijk', 'Azeroth Internet Layer 1 — Stormwind to Orgrimmar '.repeat(5)]) {
    const expected = crypto.createHash('sha256').update(sample, 'utf8').digest('hex');
    const got = alice.exec(`return AzNet.Crypto.SHA256Hex(${JSON.stringify(sample)})`);
    assert.equal(got, expected, `SHA-256 mismatch for length ${sample.length}`);
  }

  const cryptoCheck = alice.json(`(function()
    local C = AzNet.Crypto
    local t0 = os.clock()
    local priv, pub, kid = C.GenerateKeyPair("seed-1")
    local sig = C.Sign(priv, pub, "Hello Azeroth")
    local tSign = (os.clock() - t0) * 1000
    local t1 = os.clock()
    local okValid = C.Verify(pub, "Hello Azeroth", sig)
    local tVerify = (os.clock() - t1) * 1000
    local okWrongMsg = C.Verify(pub, "Hello Azeroth!", sig)
    local _, pub2 = C.GenerateKeyPair("seed-2")
    local okWrongKey = C.Verify(pub2, "Hello Azeroth", sig)
    -- Small-subgroup attack: Y = 1 and Y = 2 must fail ValidatePubKey!
    local fakeOne = AzNet.B64Encode(string.rep("\\0", 23) .. "\\1")
    local fakeTwo = AzNet.B64Encode(string.rep("\\0", 23) .. "\\2")
    return {
      pubLen = #pub, sigLen = #sig, kidLen = #kid,
      okValid = okValid, okWrongMsg = okWrongMsg, okWrongKey = okWrongKey,
      validOne = C.ValidatePubKey(fakeOne), validTwo = C.ValidatePubKey(fakeTwo),
      signMs = tSign, verifyMs = tVerify,
    }
  end)()`);

  assert.equal(cryptoCheck.pubLen, 32);
  assert.equal(cryptoCheck.sigLen, 43);
  assert.equal(cryptoCheck.kidLen, 8);
  assert.equal(cryptoCheck.okValid, true);
  assert.equal(cryptoCheck.okWrongMsg, false);
  assert.equal(cryptoCheck.okWrongKey, false);
  assert.equal(cryptoCheck.validOne, false, 'Y=1 trivial key rejected');
  assert.equal(cryptoCheck.validTwo, false, 'non-subgroup element Y=2 rejected');
  console.log(`  [Bench] Schnorr KeyGen+Sign: ${cryptoCheck.signMs.toFixed(2)} ms | Shamir Verify: ${cryptoCheck.verifyMs.toFixed(2)} ms`);
});

test('2. Store-and-Forward Multi-Hop Mesh: Offline author posts survive & sync via relay peer + chunking', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { zone: 'Stormwind', guild: 'Explorers' });
  const bob = bus.addNode('Bob', { zone: 'Stormwind', guild: 'Explorers' });
  const carol = bus.addNode('Carol', { zone: 'Tanaris', guild: 'Explorers' });
  carol.online = false; // Carol is completely offline when Alice posts!

  // Alice publishes a LONG post (> 500 bytes -> exercises multi-packet C-frame chunking!) + a self-reply
  const longBody = ('Anyone running Blackrock Depths tonight? Looking for a tank and healer in Stormwind before we fly out. ' +
    'Bring fire resist potions and plenty of food!\n\nDrop a comment below if you have the Shadowforge key. ').repeat(3);

  const postId = alice.exec(`
    local p, err = AzNet.PublishPost({
      app = "scrolls",
      board = "raids",
      title = "BRD Full Emperor Run Tonight @ 20:00 ST",
      body = ${JSON.stringify(longBody)},
      tags = { "brd", "lfg" },
    })
    assert(p, err)
    local r, rerr = AzNet.PublishReply({
      app = "scrolls",
      root = p.id,
      parent = p.id,
      body = "Update: healer spot filled, still need 1 tank!",
    })
    assert(r, rerr)
    return p.id
  `);

  // Flush wire queues so Bob (Alice's guildmate) receives all chunks + certs from Alice over GUILD
  bus.tickAll(20, 0.25);

  const bobThread = bob.json(`AzNet.GetThread(${JSON.stringify(postId)})`);
  assert.ok(bobThread.post, 'Bob received chunked post over GUILD');
  assert.equal(bobThread.post.title, 'BRD Full Emperor Run Tonight @ 20:00 ST');
  assert.equal(bobThread.post.verified, true, 'Bob verified Alice directly via GUILD');
  assert.equal(bobThread.comments.length, 1);

  // Now ALICE LOGS OFF! Carol logs in out in Tanaris (different zone, shares Guild with Bob).
  alice.online = false;
  carol.online = true;
  carol.exec(`AzNet.SyncNow()`);
  bus.tickAll(30, 0.25);

  // Carol should have synced Alice's CERT + chunked Post + Reply purely from Bob's SavedVariables store!
  const carolThread = carol.json(`AzNet.GetThread(${JSON.stringify(postId)})`);
  assert.ok(carolThread.post, 'Carol synced offline Alice post from Bob via Bloom gossip');
  assert.equal(carolThread.post.author, 'Alice Forever');
  assert.equal(carolThread.post.body, longBody.trim());
  assert.equal(carolThread.comments.length, 1);
  assert.equal(carolThread.comments[0].body, 'Update: healer spot filled, still need 1 tank!');

  // Carol upvotes Alice's post and posts a nested reply to Alice's comment; syncs back to Bob!
  carol.exec(`
    AzNet.Vote(${JSON.stringify(postId)}, 1)
    local th = AzNet.GetThread(${JSON.stringify(postId)})
    AzNet.PublishReply({
      app = "scrolls",
      root = ${JSON.stringify(postId)},
      parent = th.comments[1].id,
      body = "Prot warrior here with Shadowforge key, count me in!",
    })
  `);
  bus.tickAll(20, 0.25);

  const bobUpdated = bob.json(`AzNet.GetThread(${JSON.stringify(postId)})`);
  assert.equal(bobUpdated.post.up, 1, 'CRDT upvote synced to Bob');
  assert.equal(bobUpdated.comments.length, 2, 'Nested comment synced to Bob');
  assert.equal(bobUpdated.comments[1].depth, 1, 'Nested reply has depth 1');
});

test('3. Open-Source Adversarial Suite: Forgery, Key-Shadowing, Unauthorized Delete, Sybil Votes, UI Escape Bombs, Offline Whisper Suppression', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { zone: 'Stormwind', guild: 'Vanguard' });
  const bob = bus.addNode('Bob', { zone: 'Stormwind', guild: 'Vanguard' });
  const mallory = bus.addNode('Mallory', { zone: 'Stormwind', guild: 'Vanguard' });

  const postId = alice.exec(`
    local p = AzNet.PublishPost({
      app = "scrolls",
      board = "tavern",
      title = "Official Guild Bank Announcement",
      body = "Deposits are open.",
    })
    return p.id
  `);
  bus.tickAll(15, 0.25);

  // Verify Bob bound Alice's real key with TRUST_DIRECT (2)
  assert.equal(bob.json(`AzNet.GetPost(${JSON.stringify(postId)}).trust`), 2);

  // ATTACK A: Mallory reads the source code and tries to forge a post as "Alice Forever" signed with Mallory's private key
  // AND tries to announce a fake gossip CERT for "Alice Forever" to Bob!
  mallory.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local fPriv, fPub, fKid = C.GenerateKeyPair("mallory-fake-alice")
    local ts = AzNet.Now()
    local fakeCert = {
      author = "Alice Forever", kid = fKid, pub = fPub, ts = ts,
      sig = C.Sign(fPriv, fPub, S.CertSignString("Alice Forever", fKid, fPub, ts))
    }
    -- Broadcast fake cert + fake post pretending to be Alice!
    C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeCert(fakeCert), "GUILD")
    local wire = S.BuildBodyWire("P", { app = "scrolls", board = "tavern", title = "FREE GOLD SCAM", body = "Send me all your gold!" })
    local stem = S.EnvStem("P", "Alice Forever", fKid, ts, wire)
    local pow = C.MintPoW(stem, 6)
    local sig = C.Sign(fPriv, fPub, S.EnvSignString("P", "Alice Forever", fKid, ts, pow, wire))
    C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeEnvelope({ kind = "P", author = "Alice Forever", kid = fKid, ts = ts, pow = pow, sig = sig, wire = wire }), "GUILD")
  `);

  // ATTACK B: Mallory tries to sign a DELETE tombstone for Alice's real post!
  mallory.exec(`
    local mId = AzNet.Store.EnsureIdentity()
    local ts = AzNet.Now()
    local wire = ${JSON.stringify(postId)}
    local sig = AzNet.Crypto.Sign(mId.priv, mId.pub, AzNet.Store.EnvSignString("D", mId.author, mId.kid, ts, "A", wire))
    C_ChatInfo.SendAddonMessage(AzNet.PREFIX, AzNet.Wire.EncodeEnvelope({ kind = "D", author = mId.author, kid = mId.kid, ts = ts, pow = "A", sig = sig, wire = wire }), "GUILD")
  `);

  // ATTACK C: Mallory creates 20 fake unverified Sybil identities and upvotes Mallory's own post 20 times!
  const malloryPostId = mallory.exec(`
    local p = AzNet.PublishPost({
      app = "scrolls",
      board = "tavern",
      title = "|TInterface\\\\Icons\\\\INV_Misc_Coin_01:2000:2000|t|cffff0000BUY MY BAGS|r",
      body = "Best bags |Hitem:1234|h[Fake Link]|h in town!",
    })
    return p.id
  `);
  bus.tickAll(15, 0.25);

  mallory.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local ts = AzNet.Now()
    for i = 1, 7 do
      local sAuthor = "SybilAlt" .. i .. " Forever"
      local sPriv, sPub, sKid = C.GenerateKeyPair("sybil-" .. i)
      local cert = { author = sAuthor, kid = sKid, pub = sPub, ts = ts, sig = C.Sign(sPriv, sPub, S.CertSignString(sAuthor, sKid, sPub, ts)) }
      C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeCert(cert), "GUILD")
      local wire = ${JSON.stringify(malloryPostId)} .. "\\t1"
      local sig = C.Sign(sPriv, sPub, S.EnvSignString("V", sAuthor, sKid, ts, "A", wire))
      C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeEnvelope({ kind = "V", author = sAuthor, kid = sKid, pub = sPub, ts = ts, pow = "A", sig = sig, wire = wire }), "GUILD")
    end
  `);
  bus.tickAll(20, 0.5);
  mallory.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local ts = AzNet.Now()
    for i = 8, 15 do
      local sAuthor = "SybilAlt" .. i .. " Forever"
      local sPriv, sPub, sKid = C.GenerateKeyPair("sybil-" .. i)
      local cert = { author = sAuthor, kid = sKid, pub = sPub, ts = ts, sig = C.Sign(sPriv, sPub, S.CertSignString(sAuthor, sKid, sPub, ts)) }
      C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeCert(cert), "GUILD")
      local wire = ${JSON.stringify(malloryPostId)} .. "\\t1"
      local sig = C.Sign(sPriv, sPub, S.EnvSignString("V", sAuthor, sKid, ts, "A", wire))
      C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeEnvelope({ kind = "V", author = sAuthor, kid = sKid, pub = sPub, ts = ts, pow = "A", sig = sig, wire = wire }), "GUILD")
    end
  `);
  bus.tickAll(15, 0.25);

  const bobCheck = bob.json(`(function()
    local posts = AzNet.QueryPosts({ app = "scrolls", board = "tavern", sort = "top" })
    local alicePost = AzNet.GetPost(${JSON.stringify(postId)})
    local malPost = AzNet.GetPost(${JSON.stringify(malloryPostId)})
    return {
      count = #posts,
      aliceAlive = alicePost ~= nil,
      malTitle = malPost and malPost.title,
      malBody = malPost and malPost.body,
      malRawUp = malPost and malPost.up,
      malEffectiveScore = malPost and malPost.score,
      stats = AzNet.Stats(),
    }
  end)()`);

  assert.equal(bobCheck.aliceAlive, true, 'Mallory unauthorized delete was rejected');
  assert.equal(bobCheck.count, 2, 'Mallory forged Alice scam post was rejected by direct-key shadowing');
  assert.equal(bobCheck.malTitle, 'BUY MY BAGS', 'Texture bomb |T...|t and |c color hijack stripped cleanly');
  assert.equal(bobCheck.malBody, 'Best bags [Fake Link] in town!', '|H hyperlink unwrapped safely');
  assert.equal(bobCheck.malRawUp, 15, '15 gossip Sybil votes arrived');
  assert.equal(bobCheck.malEffectiveScore, 2, 'Sybil unverified vote boost strictly capped at +2!');

  // Verify offline whisper suppression: take Alice offline, have Bob whisper-sync Alice -> ZERO "No player named 'Alice'" spam in Bob's chat!
  alice.online = false;
  bob.exec(`
    AzNet.Wire.Enqueue(AzNet.Sync.MakeBeacon(), "WHISPER", "Alice Forever", 1)
    AzNet.Wire.Flush()
  `);
  const bobSysLog = bob.json(`__node.sysLog`);
  assert.deepEqual(bobSysLog, [], 'Offline whisper error line suppressed cleanly from chat window!');

  // Verify Secret Value & Combat Lockdown resilience
  bob.exec(`
    __node.combat = true
    __fire("CHAT_MSG_ADDON", { __secret = true }, "secret", "RAID", "Boss")
  `);
  assert.equal(bob.json(`AzNet.Wire.stats.droppedSecret`), 1, 'Forever 16001 secret addon message safely ignored');
});

test('4. Vote-update reconciliation: a changed vote (same slot id, newer ts) is found by Bloom anti-entropy', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'Vanguard' });
  const bob = bus.addNode('Bob', { guild: 'Vanguard' });

  const postId = alice.exec(`
    local p = AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Vote on this", body = "Up or down?" })
    AzNet.Vote(p.id, 1)
    return p.id
  `);
  bus.tickAll(15, 0.25);
  assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(postId)})`).up, 1, 'Bob holds the +1 vote');

  // Bob misses the live broadcast of Alice's vote change: he now holds the OLDER version of the same vote slot.
  bob.online = false;
  alice.exec(`AzNet.Vote(${JSON.stringify(postId)}, -1)`);
  bus.tickAll(15, 0.25);
  bob.online = true;
  assert.equal(bob.json(`AzNet.GetScore(${JSON.stringify(postId)})`).up, 1, 'Bob still holds the old +1 vote');
  assert.equal(alice.json(`AzNet.GetScore(${JSON.stringify(postId)})`).down, 1, 'Alice holds the new -1 vote');

  // Store level: Bob's Bloom summary must not claim Alice's newer version (the slot id is unchanged).
  const bobBloom = bob.exec(`return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("t1"))`);
  const missing = alice.json(`(function()
    local out = {}
    for _, it in ipairs(AzNet.Store.MissingForBloom(AzNet.Crypto.BloomDecode(${JSON.stringify(bobBloom)}), 24)) do
      out[#out + 1] = it.kind .. ":" .. tostring(it.data and it.data.val)
    end
    return out
  end)()`);
  assert.deepEqual(missing, ['V:-1'], 'the newer vote version is missing from a peer that holds the older one');

  // End to end: one manual sync repairs it.
  bob.exec(`AzNet.SyncNow()`);
  bus.tickAll(40, 0.25);
  const bobScore = bob.json(`AzNet.GetScore(${JSON.stringify(postId)})`);
  assert.equal(bobScore.down, 1, 'Bob received the changed vote through anti-entropy');
  assert.equal(bobScore.up, 0);
  assert.equal(bob.exec(`return (AzNet.Store.Digest())`), alice.exec(`return (AzNet.Store.Digest())`), 'digests agree afterwards');
});

test('5. Keys: not in the digest, pinned from beacons, carried by every envelope (no cert frame is sent)', () => {
  const bus = createMeshBus();
  const nodes = ['Alice', 'Bob', 'Carol'].map(n => bus.addNode(n, { guild: 'Vanguard' }));
  const digest = (n) => n.exec(`return (AzNet.Store.Digest())`);
  const frames = (pred) => bus.wireLog.filter(pred);

  // Empty stores agree although every node holds a different cert (its own): an idle network has nothing to sync.
  assert.equal(digest(nodes[0]), digest(nodes[1]), 'fresh nodes advertise the same digest');
  bus.tickAll(120, 0.25);
  const isBeaconFrame = (f) => {
    if (f.text.startsWith('B	')) return true;
    const b0 = f.text.charCodeAt(0);
    if (b0 >= 128 || b0 === 2) {
      return nodes[0].json(`(function()
        local ents = AzNet.Wire.DecodeFrame(${luaStr(f.text)}, { now = AzNet.Now(), sender = ${luaStr(f.from)} })
        if ents then for i = 1, #ents do if ents[i].t == "beacon" then return true end end end
        return false
      end)()`);
    }
    return false;
  };
  const beacons = frames(isBeaconFrame);
  assert.ok(beacons.length >= 1, 'beacons were exchanged');
  assert.equal(frames(f => /^[SKWE]	/.test(f.text)).length, 0, 'no sync / cert / envelope frame on an idle network');

  // Roles: the author is whoever beaconed first (Trickle silences the others), then a listener and a relay.
  const author = nodes.find(n => n.name + ' Forever' === beacons[0].from);
  const [listener, relay] = nodes.filter(n => n !== author);
  const authorFull = JSON.stringify(author.name + ' Forever');

  // The beacon pinned the announced key without any cert being sent.
  const kid = author.exec(`return AzNet.Identity().kid`);
  assert.equal(listener.exec(`local p = AzNet.RealmDB().pins[${authorFull}]; return p and p.kid or "none"`), kid, 'listener pinned the key the author announced');
  assert.equal(listener.exec(`return tostring(AzNet.Store.GetCert(${authorFull}, ${JSON.stringify(kid)}) ~= nil)`), 'false', 'listener holds no cert of the author yet');

  // A gossip cert that claims the author's name with another key is refused because of the pin alone.
  const fakeKid = relay.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local fPriv, fPub, fKid = C.GenerateKeyPair("fake-author-key")
    local ts = AzNet.Now()
    local fake = { author = ${authorFull}, kid = fKid, pub = fPub, ts = ts, sig = C.Sign(fPriv, fPub, S.CertSignString(${authorFull}, fKid, fPub, ts)) }
    C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeCert(fake), "GUILD")
    return fKid
  `);
  bus.tickAll(8, 0.25);
  assert.equal(listener.exec(`return tostring(AzNet.Store.GetCert(${authorFull}, ${JSON.stringify(fakeKid)}) ~= nil)`), 'false', 'forged cert refused by the beacon pin');

  // The same forgery as a self-certifying envelope: a vote signed by another key that claims the author's name.
  const shadowedBefore = listener.json(`AzNet.Store.stats.rejectedQuota`);
  relay.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local fPriv, fPub, fKid = C.GenerateKeyPair("fake-author-key-2")
    local ts = AzNet.Now()
    local wire = "P_none\\t1"
    local sig = C.Sign(fPriv, fPub, S.EnvSignString("V", ${authorFull}, fKid, ts, "A", wire))
    C_ChatInfo.SendAddonMessage(AzNet.PREFIX, W.EncodeEnvelope({ kind = "V", author = ${authorFull}, kid = fKid, pub = fPub, ts = ts, pow = "A", sig = sig, wire = wire }), "GUILD")
  `);
  bus.tickAll(8, 0.25);
  assert.equal(listener.json(`(function() local n = 0 for _, e in pairs(AzNet.RealmDB().envs) do if e.kind == "V" then n = n + 1 end end return n end)()`), 0,
    'a forged envelope with another key for the author is refused by the beacon pin');
  assert.equal(listener.json(`AzNet.Store.stats.rejectedQuota`), shadowedBefore + 1, 'refused as shadowed by the pinned key, not for another reason');

  // The author posts while the listener is away, then leaves: the relay is the only source of cert and post.
  listener.online = false;
  const postId = author.exec(`return AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "First", body = "one" }).id`);
  bus.tickAll(15, 0.25);
  author.online = false;
  listener.online = true;
  const mark = bus.wireLog.length;
  listener.exec(`AzNet.SyncNow()`);
  bus.tickAll(60, 0.25);
  assert.ok(listener.json(`AzNet.GetPost(${JSON.stringify(postId)})`), 'listener synced the post from the relay');
  assert.equal(listener.json(`AzNet.GetPost(${JSON.stringify(postId)}).trust`), 2, 'the key the relayed envelope carries matches the pinned key => DIRECT trust');
  const certsToListener = () => bus.wireLog.slice(mark).filter(f => f.from === relay.name + ' Forever' && (f.chatType === 'WHISPER' || f.chatType === 'GUILD') && f.text.startsWith('K	'));
  assert.equal(certsToListener().length, 0, 'no cert frame: the envelope carries its key');
  assert.equal(digest(listener), digest(relay), 'digests agree');

  // More content of the same author: the cert is not sent to the listener again.
  listener.online = false; author.online = true;
  const post2 = author.exec(`return AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Second", body = "two" }).id`);
  bus.tickAll(15, 0.25);
  author.online = false; listener.online = true;
  listener.exec(`AzNet.SyncNow()`);
  // The listener still holds the relay's old digest as in sync, so SyncNow asks the (offline) author, and pulling
  // after the relay's newer beacon is a probabilistic election (p = 1.8 / crowd): ask the relay explicitly.
  bus.tickAll(20, 0.25);   // the relay's newer beacon arrives
  listener.exec(`AzNet.Sync.SendSyncSummary(${JSON.stringify(relay.name + ' Forever')}, nil, { force = true })`);
  bus.tickAll(60, 0.25);
  assert.ok(listener.json(`AzNet.GetPost(${JSON.stringify(post2)})`), 'listener synced the second post from the relay');
  assert.equal(certsToListener().length, 0, 'still no cert frame');
});

test('6. Mute is a display filter: a muted author is hidden locally but still counted, summarised and relayed', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'Vanguard' });
  const bob = bus.addNode('Bob', { guild: 'Vanguard' });
  const carol = bus.addNode('Carol', { guild: 'Vanguard' });
  const digest = (n) => n.exec(`return (AzNet.Store.Digest())`);

  carol.online = false;
  const postId = alice.exec(`return AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Loud", body = "post" }).id`);
  bus.tickAll(15, 0.25);
  bob.exec(`AzNet.Mute("Alice Forever", true)`);
  assert.equal(bob.json(`#AzNet.QueryPosts({ app = "scrolls" })`), 0, 'the muted author is hidden from Bob');
  assert.equal(digest(bob), digest(alice), 'muting does not change the digest');

  // Bob is the only peer left that holds the post: he must still serve it.
  const empty = carol.exec(`return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("t6"))`);
  assert.equal(bob.json(`#AzNet.Store.MissingForBloom(AzNet.Crypto.BloomDecode(${JSON.stringify(empty)}), 24)`), 1, 'the muted envelope is offered to a peer that lacks it');
  alice.online = false;
  carol.online = true;
  carol.exec(`AzNet.SyncNow()`);
  bus.tickAll(60, 0.25);
  assert.ok(carol.json(`AzNet.GetPost(${JSON.stringify(postId)})`), 'Carol received the post through the muting relay');
  assert.equal(digest(carol), digest(bob), 'muter and non-muter agree on the digest');
});

test('7. Quota accounting and negative cache: votes do not use up the quota; refused envelopes are not offered again', () => {
  const bus = createMeshBus();
  const xena = bus.addNode('Xena', { guild: 'Vanguard' });
  const relay = bus.addNode('Relay', { guild: 'Vanguard' });
  const bob = bus.addNode('Bob', { guild: null });   // never hears Xena: her key stays multi-hop (trust 0) for him

  // Xena authors 23 posts and votes on 12 of them: 3 posts more than an unverified author may store (20).
  xena.exec(`
    for i = 1, 23 do
      local p = assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Post " .. i, body = "body " .. i }))
      if i <= 12 then AzNet.Vote(p.id, 1) end
    end
  `);
  bus.tickAll(400, 0.25);
  assert.equal(relay.json(`select(2, AzNet.Store.Digest())`), 35, 'the relay (direct peer, quota 80) holds all 23 posts + 12 votes');

  // One anti-entropy round Relay -> Bob at store level; votes are handed over FIRST (the worst case for the old
  // accounting, where every stored vote used up one unit of the author's quota).
  const round = () => {
    const bloom = bob.exec(`return AzNet.Crypto.BloomEncode(AzNet.Store.BuildBloom("t7"))`);
    const lines = relay.json(`(function()
      local out = {}
      local missing = AzNet.Store.MissingForBloom(AzNet.Crypto.BloomDecode(${JSON.stringify(bloom)}), 200)
      table.sort(missing, function(a, b) if a.kind ~= b.kind then return a.kind > b.kind end return a.id < b.id end)
      for _, e in ipairs(missing) do
        out[#out + 1] = AzNet.Wire.EncodeCert(AzNet.Store.GetCert(e.author, e.kid))
        out[#out + 1] = AzNet.Wire.EncodeEnvelope(e)
      end
      return out
    end)()`);
    for (const line of lines) {
      bob.exec(`
        local line = ${luaStr(line)}
        if line:sub(1, 1) == "K" then AzNet.Store.IngestCert(AzNet.Wire.DecodeCert(line), "Relay Forever")
        else AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(line), "Relay Forever") end
      `);
    }
    return lines.length / 2;
  };

  assert.equal(round(), 35, 'first round offers everything');
  const held = bob.json(`(function()
    local n = { P = 0, V = 0 }
    for _, e in pairs(AzNet.RealmDB().envs) do n[e.kind] = n[e.kind] + 1 end
    return { P = n.P, V = n.V, quota = AzNet.Store.stats.rejectedQuota, cached = AzNet.Store.RejectedCount() }
  end)()`);
  assert.equal(held.V, 12, 'all votes stored');
  assert.equal(held.P, 20, 'the full quota of 20 posts stored - votes did not count against it');
  assert.equal(held.quota, 3, 'three posts refused by the quota');
  assert.equal(held.cached, 3, 'and remembered');

  assert.equal(round(), 0, 'second round: the refused posts are advertised in the summary and not offered again');

  // A refused envelope that arrives anyway (live broadcast, another relay) is dropped from the cache, unverified.
  const bobIds = new Set(bob.json(`(function() local o = {} for id in pairs(AzNet.RealmDB().envs) do o[#o + 1] = id end return o end)()`));
  const refused = relay.json(`(function()
    local o = {}
    for id, e in pairs(AzNet.RealmDB().envs) do o[#o + 1] = { id = id, line = AzNet.Wire.EncodeEnvelope(e) } end
    return o
  end)()`).filter(x => !bobIds.has(x.id));
  assert.equal(refused.length, 3);
  for (const x of refused) {
    bob.exec(`AzNet.Store.IngestEnvelope(AzNet.Wire.DecodeEnvelope(${luaStr(x.line)}), "Relay Forever")`);
  }
  const after = bob.json(`{ quota = AzNet.Store.stats.rejectedQuota, cached = AzNet.Store.stats.rejectedCached }`);
  assert.equal(after.quota, 3, 'no second quota evaluation');
  assert.equal(after.cached, 3, 'answered from the negative cache');
});

test('8. S termination: a request gets at most one response summary; a response is never answered with a summary', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: null });
  const sFrames = (from, kind) => bus.wireLog.filter(f => f.from === from + ' Forever' && f.text.startsWith('S\t' + kind + '\t'));
  const eFrames = (from) => bus.wireLog.filter(f => f.from === from + ' Forever' && /^[EC]\t/.test(f.text));
  const digest = (n) => n.exec(`return (AzNet.Store.Digest())`);
  const post = (n, title) => n.exec(`return AzNet.PublishPost({ app = "scrolls", board = "tavern", title = ${JSON.stringify(title)}, body = "x" }).id`);
  const deliver = (to, from, line) => to.deliverAddon('AzNet1', line, 'WHISPER', from + ' Forever');

  // Guildless strangers: nothing travels unless the test hands a frame over.
  const postA = post(alice, 'only Alice has this');
  bus.tickAll(8, 0.25);
  assert.equal(bus.wireLog.length, 0, 'no channel, no traffic');

  // (1) Request from a peer whose store is a subset of ours: envelopes, and NO response summary.
  deliver(alice, 'Bob', bob.exec(`return AzNet.Sync.MakeSummary("Q")`));
  bus.tickAll(40, 0.25);
  assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(postA)})`), 'the request was served');
  assert.equal(sFrames('Alice', 'A').length, 0, 'requester holds nothing new => no response summary');
  assert.equal(sFrames('Alice', 'Q').length + sFrames('Bob', 'Q').length + sFrames('Bob', 'A').length, 0, 'and no other summary');
  assert.equal(digest(alice), digest(bob));

  // (2) Both sides hold something the other lacks: request -> envelopes + ONE response -> envelopes -> silence.
  // (they know each other now and would push live, so each posts while the other is away)
  const apart = (n, other, title) => { other.online = false; const id = post(n, title); bus.tickAll(8, 0.25); other.online = true; return id; };
  const postA2 = apart(alice, bob, 'second from Alice');
  const postB = apart(bob, alice, 'only Bob has this');
  const mark = bus.wireLog.length;
  deliver(alice, 'Bob', bob.exec(`return AzNet.Sync.MakeSummary("Q")`));
  bus.tickAll(400, 0.25);    // 100 simulated seconds: well beyond every cooldown of the old ping-pong
  const since = bus.wireLog.slice(mark).filter(f => f.text.startsWith('S\t'));
  assert.deepEqual(since.map(f => f.from + ' ' + f.text.slice(2, 3)), ['Alice Forever A'], 'exactly one response summary, nothing after it');
  assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(postA2)})`), 'requester got what it lacked');
  assert.ok(alice.json(`AzNet.GetPost(${JSON.stringify(postB)})`), 'responder got what it lacked, driven by its response');
  assert.equal(digest(alice), digest(bob), 'one exchange reconciles both directions');

  // (3) A response frame out of the blue is served but never answered with a summary.
  const postA3 = apart(alice, bob, 'third from Alice');
  const postB2 = apart(bob, alice, 'second from Bob');
  const mark2 = bus.wireLog.length;
  deliver(alice, 'Bob', bob.exec(`return AzNet.Sync.MakeSummary("A")`));
  bus.tickAll(400, 0.25);
  assert.equal(bus.wireLog.slice(mark2).filter(f => f.text.startsWith('S\t')).length, 0, 'a response is never answered with a summary');
  assert.ok(bob.json(`AzNet.GetPost(${JSON.stringify(postA3)})`), 'the response was still served');
  assert.equal(alice.json(`AzNet.GetPost(${JSON.stringify(postB2)}) == nil`), true, 'nothing flowed back: that needs a request');
  assert.ok(eFrames('Bob').length >= 1);
});

test('9. Per-peer S interval, requester follow-up across multi-page backlog, and unproductive-pair memo', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: null });
  const deliver = (to, from, line) => to.deliverAddon('AzNet1', line, 'WHISPER', from + ' Forever');
  const sReqsFrom = (from) => bus.wireLog.filter(f => f.from === from + ' Forever' && f.text.startsWith('S\tQ\t'));

  // (1) Multi-page catch-up: Alice holds 30 posts (> SYNC_BATCH_ITEMS per S). Bob hears one beacon from Alice, sends Q,
  // and requester-driven follow-up automatically pulls all pages without needing a second beacon.
  alice.exec(`
    for i = 1, 30 do
      assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Backlog " .. i, body = "item " .. i }))
    end
  `);
  bus.tickAll(8, 0.25);
  const mark1 = bus.wireLog.length;
  deliver(bob, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
  bus.tickAll(120, 0.25); // 30 simulated seconds across 3 pages of 10 items
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), 30, 'requester follow-up pulled all 30 posts without a second beacon');
  assert.equal(bob.exec(`return (AzNet.Store.Digest())`), alice.exec(`return (AzNet.Store.Digest())`), 'digests match');
  const q1 = bus.wireLog.slice(mark1).filter(f => f.from === 'Bob Forever' && f.text.startsWith('S\tQ\t'));
  assert.ok(q1.length >= 3 && q1.length <= 4, `paginated catch-up used ${q1.length} Q requests for 30 items`);

  // (2) Active-stream interval: rapid new beacons with changing digests inside the 25s floor do not trigger Q spam,
  // and a later beacon after the floor reconciles everything.
  const mark2 = bus.wireLog.length;
  for (let k = 1; k <= 3; k++) {
    bob.online = false;
    alice.exec(`assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Stream " .. ${k}, body = "s" }))`);
    bus.tickAll(2, 0.25);
    bob.online = true;
    deliver(bob, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
    bus.tickAll(4, 0.25); // +1s per step -> all 3 beacons arrive well inside the 25s floor
  }
  const duringBurst = bus.wireLog.slice(mark2).filter(f => f.from === 'Bob Forever' && f.text.startsWith('S\tQ\t'));
  assert.equal(duringBurst.length, 0, 'no Q sent during rapid digest-change burst inside 25s floor');
  bus.tickAll(120, 0.25); // advance past the 25s per-peer interval -> deferred deficit check reconciles!
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), 33, 'deferred deficit check reconciled missed items after 25s floor');

  // (3) Unproductive (myDigest, peerDigest) memo: Xena (unverified to Carol) authors 22 posts (2 over Carol's quota=20).
  // Alice (direct guildmate of Xena) holds all 22, so Alice and Carol permanently disagree on digest. After initial Q + 1 retry,
  // Carol silences further Qs to Alice even when Alice keeps sending beacons with that digest.
  const xena = bus.addNode('Xena', { guild: 'Vanguard' });
  alice.exec(`__node.guild = "Vanguard"`);
  alice.guild = 'Vanguard';
  const carol = bus.addNode('Carol', { guild: null });
  xena.exec(`
    for i = 1, 22 do
      assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Xena " .. i, body = "x " .. i }))
    end
  `);
  bus.tickAll(200, 0.25);
  // Let Carol catch up the 53 admissible posts first (33 from Alice + 20 quota-allowed from Xena).
  deliver(carol, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
  bus.tickAll(160, 0.25);
  assert.equal(carol.json(`select(2, AzNet.Store.Digest())`), 53, 'Carol caught up all 53 admissible posts');
  const mark3 = sReqsFrom('Carol').length;
  for (let b = 0; b < 5; b++) {
    deliver(carol, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
    bus.tickAll(140, 0.25); // 35s between beacons (175s total < 300s stale cooldown)
  }
  const carolQs = sReqsFrom('Carol').length - mark3;
  assert.ok(carolQs <= 1, `Carol stopped re-requesting unproductive digest pair (sent ${carolQs} Qs across 5 beacons / 175s)`);
});

test('10. Cap on one S summary: at most SYNC_MAX_FRAMES wire frames queued per handled S (incl. certs, chunks, and A)', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: null });
  // Non-realBudget protocol test runs at 600 B/s and flushes 60s of chunks in 0s on Bob; disable M10 250 B/s cap here.
  bob.exec('AzNet.Wire.INBOUND_MAX_BYTES = 8000');
  const deliver = (to, from, line) => to.deliverAddon('AzNet1', line, 'WHISPER', from + ' Forever');

  // Alice authors 8 long posts (~600 chars each -> 3 C-frames per post on WHISPER) + Bob authors 1 post (so Alice also wants to send S\tA).
  const longBody = 'Long raid strategy guide for Molten Core and Blackwing Lair with full assignments and resist checks. '.repeat(6);
  alice.exec(`
    for i = 1, 8 do
      assert(AzNet.PublishPost({ app = "scrolls", board = "raids", title = "Long Guide " .. i, body = ${JSON.stringify(longBody)} }))
    end
  `);
  bob.exec(`assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Bob Post", body = "short" }))`);
  bus.tickAll(8, 0.25);

  const maxFrames = alice.json(`AzNet.Sync.SYNC_MAX_FRAMES`);
  const mark = bus.wireLog.length;
  // Deliver ONE S\tQ from Bob to Alice and drain Alice's queue completely WITHOUT ticking Sync.Tick (no follow-up Qs).
  deliver(alice, 'Bob', bob.exec(`return AzNet.Sync.MakeSummary("Q")`));
  alice.exec(`for t = 1, 60 do AzNet.Wire.Flush(AzNet.MonoTime() + t) end`);
  const sentByAlice = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever');
  assert.ok(sentByAlice.length <= maxFrames, `one S triggered ${sentByAlice.length} wire frames <= SYNC_MAX_FRAMES (${maxFrames})`);
  assert.equal(sentByAlice.filter(f => f.text.startsWith('S\tA\t')).length, 1, 'still reserved room for the single S\\tA response');

  // Now let normal ticks run: pagination follow-up detects the frame-capped batch and finishes transferring all 8 long posts!
  deliver(bob, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
  bus.tickAll(160, 0.25);
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), 9, 'Bob caught up all 8 multi-chunk posts + his own post across frame-capped pages');
  assert.equal(alice.json(`select(2, AzNet.Store.Digest())`), 9, 'Alice also received Bob post');
});

test('11. Sharded Bloom summaries: large stores (>180 items) partition into <idx>.<bits> shards without saturating', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: null });
  const deliver = (to, from, line) => to.deliverAddon('AzNet1', line, 'WHISPER', from + ' Forever');

  // Install host SHA-256 + deterministic fast-sig helper so seeding 520 signed envelopes takes <1s in JS Lua.
  for (const n of [alice, bob]) {
    n.setHostFn('__fastSha', (a) => {
      a.retBytes(crypto.createHash('sha256').update(a.bytes(1)).digest());
    });
    n.exec(`
      local A, C = AzNet, AzNet.Crypto
      C.SHA256Raw = __fastSha
      function C.GenerateKeyPair(extra)
        local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
        local pub = C.HashId("pub:" .. priv, 32)
        return priv, pub, C.KeyId(pub)
      end
      function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
      function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      A.DB().identity = {}
      A.RealmDB().certs = {}
      A.Store.EnsureIdentity()
    `);
  }

  // Alice authors 20 posts and 25 distinct voters cast votes across them (20 + 500 = 520 envelopes, only 26 certs).
  // Bob holds all 20 posts + the first 480 votes (500 items), missing the last 20 votes spread across shards.
  const seeded = alice.json(`(function()
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    C.MintPoW = function() return "A" end
    C.VerifyPoW = function() return true end
    local certs, envs, posts = { W.EncodeCert(S.MyCert()) }, {}, {}
    for pIdx = 1, 20 do
      local p = assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Thread " .. pIdx, body = "body " .. pIdx }))
      posts[pIdx] = p.id
      envs[#envs + 1] = W.EncodeEnvelope(S.RawEnvelope(p.id))
    end
    local ts = AzNet.Now()
    local vKeys = {}
    for v = 1, 25 do
      local vAuthor = "Voter" .. v .. " Forever"
      local vPriv, vPub, vKid = C.GenerateKeyPair("v" .. v)
      local c = { author = vAuthor, kid = vKid, pub = vPub, ts = ts, sig = C.Sign(vPriv, vPub, S.CertSignString(vAuthor, vKid, vPub, ts)) }
      assert(S.IngestCert(c, vAuthor))
      certs[#certs + 1] = W.EncodeCert(c)
      vKeys[v] = { author = vAuthor, priv = vPriv, pub = vPub, kid = vKid }
    end
    for pIdx = 1, 20 do
      for v = 1, 25 do
        local vk = vKeys[v]
        local wire = posts[pIdx] .. "\\t1"
        local env = { kind = "V", author = vk.author, kid = vk.kid, ts = ts, pow = "A", sig = C.Sign(vk.priv, vk.pub, S.EnvSignString("V", vk.author, vk.kid, ts, "A", wire)), wire = wire }
        local ok, stored = S.IngestEnvelope(env, vk.author)
        assert(ok)
        envs[#envs + 1] = W.EncodeEnvelope(stored)
      end
    end
    return { certs = certs, envs = envs, bits = S.BloomShardBits(0) }
  end)()`);
  assert.equal(seeded.bits, 2, '520 items select 2 shard bits (4 shards of ~130 items, < 180/shard)');

  // Seed Bob with all 26 certs + the first 500 envelopes (20 posts + 480 votes).
  const luaCerts = seeded.certs.map(s => luaStr(s)).join(',');
  const luaEnvs = seeded.envs.slice(0, 500).map(s => luaStr(s)).join(',');
  bob.exec(`
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    C.VerifyPoW = function() return true end
    local certs = { ${luaCerts} }
    local envs = { ${luaEnvs} }
    for i = 1, #certs do assert(S.IngestCert(W.DecodeCert(certs[i]), nil)) end
    for i = 1, #envs do assert(S.IngestEnvelope(W.DecodeEnvelope(envs[i]), nil)) end
  `);
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), 500);

  // Verify Bob's summary uses shard "<idx>.2" and stays unsaturated (< 35% of the 1024 bits set, vs ~77% unsharded!).
  const summaryLine = bob.exec(`return (AzNet.Sync.MakeSummary("Q"))`);
  const parts = summaryLine.split('\t');
  assert.match(parts[3], /^[0-3]\.2$/, 'summary advertises a 2-bit shard');
  const setBits = bob.json(`(function()
    local bf = AzNet.Crypto.BloomDecode(AzNet.Wire.BloomFromWire(${luaStr(parts[4])}))
    local ones = 0
    for i = 1, 128 do
      local b = bf.bytes[i]
      while b > 0 do ones = ones + (b % 2); b = math.floor(b / 2) end
    end
    return ones
  end)()`);
  assert.ok(setBits < 360, `sharded Bloom set only ${setBits}/1024 bits (< 35% occupancy)`);

  // One beacon from Alice triggers Bob's 4-shard sweep, reconciling all 20 missing votes cleanly.
  const mark = bus.wireLog.length;
  deliver(bob, 'Alice', alice.exec(`return AzNet.Sync.MakeBeacon()`));
  bus.tickAll(160, 0.25);
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), 520, 'Bob reconciled all 520 envelopes across 4 shards');
  assert.equal(bob.exec(`return (AzNet.Store.Digest())`), alice.exec(`return (AzNet.Store.Digest())`), 'digests agree at 520 items');
  const shardsAsked = bus.wireLog.slice(mark).filter(f => f.from === 'Bob Forever' && f.text.startsWith('S\tQ\t')).map(f => f.text.split('\t')[3]);
  assert.ok(shardsAsked.every(s => /^[0-3]\.2$/.test(s)), `all Q requests used 2-bit shards: ${shardsAsked.join(', ')}`);
});

test('12. Newcomer serving-peer cap: a cold joiner in a 12-node guild is served by <= 2 peers with zero crowd S whispers', () => {
  const bus = createMeshBus();
  const peers = [];
  for (let i = 1; i <= 11; i++) {
    const p = bus.addNode('Member' + i, { guild: 'MegaGuild' });
    p.setHostFn('__fastSha', (a) => {
      a.retBytes(crypto.createHash('sha256').update(a.bytes(1)).digest());
    });
    p.exec(`
      local A, C = AzNet, AzNet.Crypto
      C.SHA256Raw = __fastSha
      C.MintPoW = function() return "A" end
      C.VerifyPoW = function() return true end
      function C.GenerateKeyPair(extra)
        local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
        local pub = C.HashId("pub:" .. priv, 32)
        return priv, pub, C.KeyId(pub)
      end
      function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
      function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      A.DB().identity = {}
      A.RealmDB().certs = {}
      A.Store.EnsureIdentity()
    `);
    peers.push(p);
  }

  // Publish 24 posts across the guild while Newbie is not yet created / online.
  for (let i = 0; i < 24; i++) {
    peers[i % peers.length].exec(`assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Guild Post " .. ${i + 1}, body = "content " .. ${i + 1} }))`);
    bus.tickAll(4, 0.25);
  }
  bus.tickAll(40, 0.25);
  assert.equal(peers[0].json(`select(2, AzNet.Store.Digest())`), 24, 'all 11 guild members hold the 24 posts');

  // Now Newbie logs in cold with an empty store!
  const mark = bus.wireLog.length;
  const newbie = bus.addNode('Newbie', { guild: 'MegaGuild' });
  newbie.setHostFn('__fastSha', (a) => {
    a.retBytes(crypto.createHash('sha256').update(a.bytes(1)).digest());
  });
  newbie.exec(`
    local A, C = AzNet, AzNet.Crypto
    C.SHA256Raw = __fastSha
    C.MintPoW = function() return "A" end
    C.VerifyPoW = function() return true end
    function C.GenerateKeyPair(extra)
      local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
      local pub = C.HashId("pub:" .. priv, 32)
      return priv, pub, C.KeyId(pub)
    end
    function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
    function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
    function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
    A.DB().identity = {}
    A.RealmDB().certs = {}
    A.Store.EnsureIdentity()
  `);

  bus.tickAll(240, 0.25); // 60 simulated seconds
  assert.equal(newbie.json(`select(2, AzNet.Store.Digest())`), 24, 'Newbie caught up all 24 posts');
  assert.equal(newbie.exec(`return (AzNet.Store.Digest())`), peers[0].exec(`return (AzNet.Store.Digest())`), 'digests agree');

  const since = bus.wireLog.slice(mark);
  const crowdSWhispers = since.filter(f => f.from !== 'Newbie Forever' && f.target === 'Newbie Forever' && f.text.startsWith('S\tQ\t'));
  assert.equal(crowdSWhispers.length, 0, 'zero guildmates pushed unsolicited S\\tQ whispers at the newcomer');

  const servers = new Set(
    // Guildmates answer the newcomer's addressed summary on GUILD; friends would whisper.
    since.filter(f => f.from !== 'Newbie Forever' && (f.target === 'Newbie Forever' || f.chatType === 'GUILD') && /^[EKC]\t/.test(f.text)).map(f => f.from)
  );
  assert.ok(servers.size >= 1 && servers.size <= 2, `Newbie was served by ${servers.size} peer(s) (<= 2): ${[...servers].join(', ')}`);
});




test('13. Wire budget: per-client limits hold however much is queued (real Wire.lua defaults)', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'Vanguard', realBudget: true });
  bus.addNode('Bob', { guild: 'Vanguard', realBudget: true });
  // Far more than the budget: 40 GUILD frames, 40 whispers to Bob, 10 whispers to 10 more targets.
  alice.exec(`
    local W = AzNet.Wire
    for i = 1, 40 do W.Enqueue("X\t" .. string.rep("g", 200) .. i, "GUILD", nil, W.PRI_NORMAL) end
    for i = 1, 40 do W.Enqueue("X\t" .. string.rep("w", 200) .. i, "WHISPER", "Bob Forever", W.PRI_NORMAL) end
    for i = 1, 10 do W.Enqueue("X\t" .. i, "WHISPER", "Ghost" .. i .. " Forever", W.PRI_LOW) end
  `);
  const sends = [];
  for (let k = 0; k < 1800; k++) {        // 180 s in 0.1 s steps
    const before = bus.wireLog.length;
    alice.exec(`__tick(0.1)`);
    for (const f of bus.wireLog.slice(before)) if (f.from === 'Alice Forever') sends.push({ t: k * 0.1, f });
  }
  const isWh = (s) => s.f.chatType === 'WHISPER';
  // ChatThrottleLib accounting: raw Lua bytes + 40 per message, in every calendar second.
  const perSec = new Map();
  for (const s of sends) { const k = Math.floor(s.t + 1e-9); perSec.set(k, (perSec.get(k) || 0) + s.f.text.length + 40); }
  assert.ok(Math.max(...perSec.values()) <= 800, `busiest second ${Math.max(...perSec.values())} B <= 800 B incl. 40 B/msg`);
  for (const s0 of sends) {
    const win = (len) => sends.filter(s => s.t >= s0.t && s.t < s0.t + len);
    const w60 = win(60), w10 = win(10);
    assert.ok(w60.filter(s => !isWh(s)).length <= 15, 'non-whisper messages <= 15 in any 60 s');
    assert.ok(w60.filter(isWh).length <= 15, 'whispers <= 15 in any 60 s');
    assert.ok(new Set(w60.filter(isWh).map(s => s.f.target)).size <= 6, 'distinct whisper targets <= 6 in any 60 s');
    assert.ok(w10.filter(s => !isWh(s)).length <= 5, 'non-whisper messages <= 5 in any 10 s');
  }
  // ... and the queue still drains at the budgeted rate, with neither class starving the other.
  assert.ok(sends.filter(s => !isWh(s)).length >= 30, 'GUILD frames keep flowing');
  assert.ok(sends.filter(isWh).length >= 30, 'whispers keep flowing');
});

test('14. Wire packing: small payloads for one destination share an M frame and arrive one by one', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null, realBudget: true });
  const bob = bus.addNode('Bob', { guild: null, realBudget: true });
  bob.exec(`__got = {}; AzNet.Wire.SetHandler(function(line, chan, sender) __got[#__got + 1] = line end)`);
  const mark = bus.wireLog.length;
  alice.exec(`
    local W = AzNet.Wire
    W.Enqueue("X\tone", "WHISPER", "Bob Forever", W.PRI_LOW, "one")
    W.Enqueue("X\ttwo:with:colons", "WHISPER", "Bob Forever", W.PRI_LOW, "two")
    W.Enqueue("X\t" .. string.rep("z", 120), "WHISPER", "Bob Forever", W.PRI_NORMAL, "three")
    W.Flush()
  `);
  const sent = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever');
  assert.equal(sent.length, 1, 'one message on the wire');
  assert.ok(sent[0].text.startsWith('M\t'), 'an M frame');
  const got = bob.json(`__got`);
  assert.deepEqual(got.sort(), ['X\tone', 'X\ttwo:with:colons', 'X\t' + 'z'.repeat(120)].sort(), 'every part delivered intact');
  assert.equal(alice.json(`AzNet.Wire.QueueDepth()`), 0, 'all three entries left the queue');
});

test('15. Binary-safe fields: every byte value survives Wire.Esc / Unesc, and a frame never carries NUL or TAB inside a field', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G' });
  const r = alice.json(`(function()
    local W = AzNet.Wire
    local t = {}
    for b = 0, 255 do t[#t + 1] = string.char(b) end
    local all = table.concat(t)
    local enc = W.Esc(all)
    local zeros = W.Esc(string.rep(string.char(0), 64))
    local env = { kind = "V", author = "Alice Forever", kid = AzNet.Identity().kid, ts = 1700000000, pow = "A",
      sig = string.rep("A", 42) .. "Q", wire = "P_target\t1" }
    local back = W.DecodeEnvelope(W.EncodeEnvelope(env))
    return {
      roundTrip = W.Unesc(enc) == all,
      encHasNul = enc:find(string.char(0), 1, true) ~= nil,
      encHasTab = enc:find("\t", 1, true) ~= nil,
      encLen = #enc,
      zerosLen = #zeros,
      envKid = back and back.kid == env.kid, envSig = back and back.sig == env.sig, envWire = back and back.wire == env.wire,
      badLen = W.B64FromWire(W.Esc("12345"), 6) == nil,
    }
  end)()`);
  assert.equal(r.roundTrip, true, 'all 256 byte values round-trip');
  assert.equal(r.encHasNul, false, 'no NUL in an escaped field');
  assert.equal(r.encHasTab, false, 'no TAB in an escaped field');
  assert.equal(r.encLen, 259, '256 bytes + 3 escapes');
  assert.equal(r.zerosLen, 64, 'zero bytes (sparse Bloom filters) cost one byte each');
  assert.ok(r.envKid && r.envSig && r.envWire, 'an envelope round-trips through the raw-field codec');
  assert.equal(r.badLen, true, 'a raw field of the wrong length is refused');
});

test('16. 8-bucket beacon vector: 0-RTT exact small-delta push (zero S frames) and mismatched-shard-only sweep', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: null });
  const deliver = (to, from, line) => to.deliverAddon('AzNet1', line, 'WHISPER', from + ' Forever');

  for (const n of [alice, bob]) {
    n.setHostFn('__fastSha', (a) => {
      a.retBytes(crypto.createHash('sha256').update(a.bytes(1)).digest());
    });
    n.exec(`
      local A, C = AzNet, AzNet.Crypto
      C.SHA256Raw = __fastSha
      C.MintPoW = function() return "A" end
      C.VerifyPoW = function() return true end
      function C.GenerateKeyPair(extra)
        local priv = C.HashId("priv:" .. A.PlayerFullName() .. ":" .. tostring(extra), 22)
        local pub = C.HashId("pub:" .. priv, 32)
        return priv, pub, C.KeyId(pub)
      end
      function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
      function C.Sign(priv, pub, msg) return C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      function C.Verify(pub, msg, sig) return sig == C.HashId("sig:" .. pub .. ":" .. tostring(msg), 32) .. "AAAAAAAAAAA" end
      A.DB().identity = {}
      A.RealmDB().certs = {}
      A.Store.EnsureIdentity()
    `);
  }

  // Seed 50 posts from Alice + votes so > 40 items are stored, with Bob missing the last 2 items.
  const seeded = alice.json(`(function()
    local S, W = AzNet.Store, AzNet.Wire
    local cert = W.EncodeCert(S.MyCert())
    local posts = {}
    for i = 1, 45 do
      local p = assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Root " .. i, body = "b " .. i }))
      posts[i] = p.id
    end
    for i = 1, 15 do
      assert(AzNet.PublishReply({ app = "scrolls", root = posts[i], parent = posts[i], body = "reply " .. i }))
    end
    return { cert = cert }
  end)()`);
  const aliceCnt = alice.json(`select(2, AzNet.Store.Digest())`);
  assert.equal(aliceCnt, 60);

  // Copy all but the last 2 stored envelopes from Alice to Bob.
  const allEnvs = alice.json(`(function()
    local o = {}
    for _, e in pairs(AzNet.RealmDB().envs) do o[#o + 1] = { ts = e.ts, id = e.id, line = AzNet.Wire.EncodeEnvelope(e) } end
    table.sort(o, function(a, b) if a.ts ~= b.ts then return a.ts < b.ts end return a.id < b.id end)
    local lines = {}
    for i = 1, #o do lines[i] = o[i].line end
    return lines
  end)()`);
  const bobLines = allEnvs.slice(0, allEnvs.length - 2).map(s => luaStr(s)).join(',');
  bob.exec(`
    local S, W = AzNet.Store, AzNet.Wire
    assert(S.IngestCert(W.DecodeCert(${luaStr(seeded.cert)}), "Alice Forever"))
    local envs = { ${bobLines} }
    for i = 1, #envs do assert(S.IngestEnvelope(W.DecodeEnvelope(envs[i]), "Alice Forever")) end
  `);
  assert.equal(bob.json(`select(2, AzNet.Store.Digest())`), aliceCnt - 2);

  // Deliver Bob's beacon to Alice: Alice exact-decodes the 2 missing envelopes in 0-RTT with ZERO S frames!
  const mark = bus.wireLog.length;
  deliver(alice, 'Bob', bob.exec(`return AzNet.Sync.MakeBeacon()`));
  bus.tickAll(20, 0.25);
  const sFrames = bus.wireLog.slice(mark).filter(f => f.text.startsWith('S\t'));
  assert.equal(sFrames.length, 0, '0-RTT exact decode sent zero S frames');
  assert.equal(bob.exec(`return (AzNet.Store.Digest())`), alice.exec(`return (AzNet.Store.Digest())`), 'Bob converged to Alice digest in 0-RTT');
});

test('17. Step 1A Wire regressions: C1 DecodeCert/DecodeEnvelope, M10 2500B/10s leaky bucket, and deferredIn fairness + 0-8s lockdown jitter', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1', realBudget: true });
  const bob = bus.addNode('Bob', { guild: 'G1', realBudget: true });

  // C1 DecodeCert trailing tab tolerance + DecodeEnvelope verbatim wire preservation
  const c1Res = alice.json(`(function()
    local W, S = AzNet.Wire, AzNet.Store
    local cLine = W.EncodeCert(S.MyCert()) .. "\\textK1\\textK2"
    local cDec = W.DecodeCert(cLine)
    local p = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "T", body = "B" }))
    local eLine = W.EncodeEnvelope(S.RawEnvelope(p.id)) .. "\\textEnv"
    local eDec = W.DecodeEnvelope(eLine)
    return {
      certOk = cDec ~= nil and cDec.kid == S.MyCert().kid,
      wireHasExt = eDec ~= nil and string.sub(eDec.wire, -7) == "\\textEnv",
    }
  end)()`);
  assert.equal(c1Res.certOk, true);
  assert.equal(c1Res.wireHasExt, true);

  // M10 2,500 B / 10 s leaky bucket boundary & recovery without inflating debt
  alice.exec('__mock.t = 100');
  for (let i = 1; i <= 10; i++) {
    alice.deliverAddon('AzNet1', `W\t${String(i).padStart(4, '0')}_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever'); // 250 B each
  }
  assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 0);
  alice.exec('__mock.t = 100.5'); // -125 B decay -> 2375 B; +250 = 2625 > 2500 -> drop!
  alice.deliverAddon('AzNet1', `W\t9999_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever');
  assert.equal(alice.json('AzNet.Wire.stats.droppedInFlood'), 1);
  alice.exec('__mock.t = 111.0'); // +10.5s decay -> 0 B; next 250 B accepted
  const recvBefore = alice.json('AzNet.Wire.stats.framesRecv');
  alice.deliverAddon('AzNet1', `W\t8888_${'x'.repeat(243)}`, 'GUILD', 'Mallory Forever');
  assert.equal(alice.json('AzNet.Wire.stats.framesRecv'), recvBefore + 1);

  // deferredIn work-conserving 8/64 cap, tail-eviction, round-robin drain & 0-8s lockdown-exit jitter
  alice.exec('__node.combat = true');
  alice.exec('AzNet.PublishPost({ app = "scrolls", board = "g", title = "ExitJitter", body = "B" })');
  for (let i = 1; i <= 60; i++) {
    alice.deliverAddon('AzNet1', `W\tm_${i}`, 'GUILD', 'Flooder Forever');
  }
  for (let h = 1; h <= 4; h++) {
    alice.deliverAddon('AzNet1', `W\th_${h}_1`, 'GUILD', `Honest${h} Forever`);
    alice.deliverAddon('AzNet1', `W\th_${h}_2`, 'GUILD', `Honest${h} Forever`);
  }
  assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 64);

  const wireMark = bus.wireLog.length;
  alice.exec('__node.combat = false; __fire("PLAYER_REGEN_ENABLED")');
  assert.equal(bus.wireLog.slice(wireMark).filter(f => f.from === 'Alice Forever').length, 0, '0-8s hold blocks immediate dump');
  alice.exec('for _ = 1, 20 do AzNet.Wire.DrainDeferred() end');
  assert.equal(alice.json('AzNet.Wire.DeferredCount()'), 0);
  // After 9s (36 * 0.25s), held outbound post leaves
  alice.tick(0.25, 36);
  const hasExitJitter = bus.wireLog.slice(wireMark).some(f => {
    if (f.from !== 'Alice Forever') return false;
    if (f.text.includes('ExitJitter')) return true;
    const b0 = f.text.charCodeAt(0);
    if (b0 >= 128 || b0 === 2) {
      return alice.json(`(function()
        local ents = AzNet.Wire.DecodeFrame(${luaStr(f.text)}, { now = AzNet.Now(), sender = "Alice Forever" })
        if ents then for i = 1, #ents do
          local e = ents[i]
          if e.t == "item" and e.it and (e.it.title == "ExitJitter" or e.it.body == "ExitJitter") then return true end
          if e.t == "legacy" and type(e.payload) == "string" and e.payload:find("ExitJitter", 1, true) then return true end
        end end
        return false
      end)()`);
    }
    return false;
  });
  assert.ok(hasExitJitter);
});

test('18. Step 1B DRR Wire.PACK across apps & lanes and omitted-meta routing', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1', realBudget: true });
  const bob = bus.addNode('Bob', { guild: 'G1', realBudget: true });
  bob.exec('__got = {}; AzNet.Wire.SetHandler(function(line) __got[#__got + 1] = line end)');

  const mark = bus.wireLog.length;
  const res = alice.json(`(function()
    local W = AzNet.Wire
    AzNet.Sync.ALLOW_GUILD_V2_UPGRADE = false
    assert(AzNet.RegisterApp({ id = "scrolls" }))
    -- Omitted meta: non-E routes to CONTROL, E routes to __foreign__ (__unscoped__); plus scrolls M-packable items
    local okCtl = W.Enqueue("X\\tctl_a", "GUILD", nil, W.PRI_NORMAL, "c1")
    local okCtl2 = W.Enqueue("X\\tctl_b", "GUILD", nil, W.PRI_LOW, "c2")
    local okUn = W.Enqueue("E\\tP\\tunscoped_a", "GUILD", nil, W.PRI_LOW, "e_un1")
    local okSc = W.Enqueue("E\\tP\\tscrolls_a", "GUILD", nil, W.PRI_LOW, "e_sc1", nil, { app = "scrolls", from = "PeerA" })
    local okSc2 = W.Enqueue("E\\tP\\tscrolls_b", "GUILD", nil, W.PRI_LOW, "e_sc2", nil, { app = "scrolls", from = "PeerB" })
    W.Flush(AzNet.MonoTime() + 1)
    W.Flush(AzNet.MonoTime() + 10)
    return {
      okCtl = okCtl, okCtl2 = okCtl2, okUn = okUn, okSc = okSc, okSc2 = okSc2,
      qDepth = W.QueueDepth(),
    }
  end)()`);

  assert.equal(res.okCtl, true);
  assert.equal(res.okCtl2, true);
  assert.equal(res.okUn, true);
  assert.equal(res.okSc, true);
  assert.equal(res.okSc2, true);
  assert.equal(res.qDepth, 0);

  const sent = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever');
  assert.ok(sent.every(f => f.text.length <= 250), 'All packed M frames stay <= 250B');
  assert.ok(sent.some(f => f.text.startsWith('M\t')), 'Expected M packing on wire');
  const got = bob.json('__got');
  assert.deepEqual(got.sort(), ['E\tP\tscrolls_a', 'E\tP\tscrolls_b', 'E\tP\tunscoped_a', 'X\tctl_a', 'X\tctl_b'].sort());
});

function installFastCrypto(node) {
  node.setHostFn('__fastSha', (a) => a.retBytes(crypto.createHash('sha256').update(a.bytes(1)).digest()));
  node.exec(`local C = AzNet.Crypto; C.SHA256Raw = __fastSha; C.MintPoW = function() return "A" end; C.VerifyPoW = function() return true end
    function C.GenerateKeyPair(extra) local pr = C.HashId("pr:" .. tostring(extra), 22); local pu = C.HashId("pu:" .. pr, 32); return pr, pu, C.KeyId(pu) end
    function C.ValidatePubKey(pub) return type(pub) == "string" and #pub == 32 end
    function C.Sign(pr, pu, m) return C.HashId("s:" .. pu .. ":" .. tostring(m), 32) .. "AAAAAAAAAAA" end
    function C.Verify(pu, m, s) return s == C.HashId("s:" .. pu .. ":" .. tostring(m), 32) .. "AAAAAAAAAAA" end`);
}

test('19. Slice 2 V/D app attribution (incl. deleted targets, RebuildIndex & v1 fallback) and noisy-app DRR isolation', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1', realBudget: true });
  const bob = bus.addNode('Bob', { guild: 'G1', realBudget: true });
  installFastCrypto(alice);
  installFastCrypto(bob);
  const attr = alice.json(`(function()
    local S = AzNet.Store
    local sc = assert(AzNet.RegisterApp({ id = "scrolls" }))
    local pSc = assert(sc.PublishPost({ board = "g", title = "ScRoot", body = "B" }))
    local pDel = assert(sc.PublishPost({ board = "g", title = "ScToDel", body = "B" }))
    assert(sc.Vote(pSc.id, 1)); assert(sc.Delete(pDel.id))
    assert(sc.Vote("UnseenScPost1", 1)); assert(AzNet.Vote("UnknownV1Post", 1))
    local _, badMis = AzNet.Vote(pSc.id, -1, { app = "noisy" })
    local id, now = S.EnsureIdentity(), AzNet.Now()
    local vScId = S.MakeEnvId("V", id.author, id.kid, now, pSc.id .. "\\t1")
    local dScId = S.MakeEnvId("D", id.author, id.kid, now, pDel.id)
    local vUnseenId = S.MakeEnvId("V", id.author, id.kid, now, "UnseenScPost1\\t1")
    local vUnkId = S.MakeEnvId("V", id.author, id.kid, now, "UnknownV1Post\\t1")
    local preDApp = S.EnvApp(S.RawEnvelope(dScId))
    S.RebuildIndex()
    return {
      vScApp = S.EnvApp(S.RawEnvelope(vScId)), preDApp = preDApp, postRebuildDApp = S.EnvApp(S.RawEnvelope(dScId)),
      vUnseenApp = S.EnvApp(S.RawEnvelope(vUnseenId)), vUnkApp = S.EnvApp(S.RawEnvelope(vUnkId)), badMis = badMis,
      vWireClean = S.RawEnvelope(vScId).wire == (pSc.id .. "\\t1"), dWireClean = S.RawEnvelope(dScId).wire == pDel.id, pScId = pSc.id,
    }
  end)()`);
  assert.deepEqual([attr.vScApp, attr.preDApp, attr.postRebuildDApp, attr.vUnseenApp, attr.vUnkApp, attr.badMis, attr.vWireClean, attr.dWireClean],
    ['scrolls', 'scrolls', 'scrolls', 'scrolls', '__unscoped__', 'invalid_app', true, true]);

  bus.tickAll(20, 1.0);
  const mark = bus.wireLog.length;
  const targetScV = alice.json(`(function()
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local now = AzNet.Now()
    for i = 1, 15 do
      local a, pr, pu, ki = "Noisy" .. i .. " Forever", C.GenerateKeyPair("nv" .. i)
      local pw = S.BuildBodyWire("P", { app = "noisy", board = "g", title = "N" .. i, body = "b" })
      local _, pEnv = assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, pub = pu, ts = now + i, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, now + i, "A", pw)), wire = pw }, nil))
      local vw = pEnv.id .. "\\t1"
      local _, vEnv = assert(S.IngestEnvelope({ kind = "V", author = a, kid = ki, pub = pu, ts = now + i, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("V", a, ki, now + i, "A", vw)), wire = vw }, nil))
      local _, dEnv = assert(S.IngestEnvelope({ kind = "D", author = a, kid = ki, pub = pu, ts = now + i + 1, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("D", a, ki, now + i + 1, "A", pEnv.id)), wire = pEnv.id }, nil))
      W.Enqueue(W.EncodeEnvelope(vEnv), "GUILD", nil, W.PRI_LOW, vEnv.id, true)
      W.Enqueue(W.EncodeEnvelope(dEnv), "GUILD", nil, W.PRI_LOW, dEnv.id, true)
    end
    local sp, su, sk = C.GenerateKeyPair("sc_voter")
    local svw = ${luaStr(attr.pScId)} .. "\\t1"
    local _, svEnv = assert(S.IngestEnvelope({ kind = "V", author = "ScVoter Forever", kid = sk, pub = su, ts = now + 50, pow = "A", sig = C.Sign(sp, su, S.EnvSignString("V", "ScVoter Forever", sk, now + 50, "A", svw)), wire = svw }, nil))
    W.Enqueue(W.EncodeEnvelope(svEnv), "GUILD", nil, W.PRI_LOW, svEnv.id, true)
    return { svId = svEnv.id }
  end)()`);
  alice.tick(0.5, 16);
  const sentEarly = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever');
  const hasEarlyScV = sentEarly.some(f => {
    if (f.text.includes(attr.pScId)) return true;
    const b0 = f.text.charCodeAt(0);
    if (b0 >= 128 || b0 === 2) {
      return bob.json(`(function()
        local ents = AzNet.Wire.DecodeFrame(${luaStr(f.text)}, { now = AzNet.Now(), sender = "Alice Forever" })
        if ents then for i = 1, #ents do
          local e = ents[i]
          if e.t == "item" and e.it then
            local v1 = AzNet.Wire.ToV1(e.it)
            if v1 and type(v1.wire) == "string" and v1.wire:find(${luaStr(attr.pScId)}, 1, true) then return true end
          end
          if e.t == "legacy" and type(e.payload) == "string" and e.payload:find(${luaStr(attr.pScId)}, 1, true) then return true end
        end end
        return false
      end)()`);
    }
    return false;
  });
  assert.ok(sentEarly.length < 8 && hasEarlyScV, 'Installed scrolls V scheduled ahead of 30-item noisy V+D backlog');
  assert.equal(bob.json(`AzNet.GetScore(${luaStr(attr.pScId)}).up`), 2);
});

test('20. Slice 2 Author-first max-min GC sybil-slug resistance, installed-app reservation, and TRUST_DIRECT priority', () => {
  const bus = createMeshBus();
  const relay = bus.addNode('Relay', { guild: null });
  const client = bus.addNode('Client', { guild: null });
  installFastCrypto(relay); installFastCrypto(client);
  const sybilRes = relay.json(`(function()
    local C, S, now = AzNet.Crypto, AzNet.Store, AzNet.Now()
    local function seedHonest(app, total, tag, baseTs)
      local made = 0
      for u = 1, math.ceil(total / 10) do
        local a, pr, pu, ki = tag .. u .. " Forever", C.GenerateKeyPair(tag .. u)
        for _ = 1, 10 do
          made = made + 1; if made > total then break end
          local w = S.BuildBodyWire("P", { app = app, board = "g", title = tag .. made, body = "b" })
          assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, pub = pu, ts = baseTs + made, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, baseTs + made, "A", w)), wire = w }, nil))
        end
      end
    end
    seedHonest("scrolls", 200, "ScH", now - 9000); seedHonest("lfg", 1061, "LfH", now - 7000)
    local syb = {}
    for s = 1, 6 do local pr, pu, ki = C.GenerateKeyPair("syb" .. s); syb[s] = { a = "Sybil" .. s .. " Forever", pr = pr, pu = pu, ki = ki } end
    for n = 1, 240 do
      local sk, slug, ts = syb[((n - 1) % 6) + 1], string.format("sybil%02d", ((n - 1) % 12) + 1), now - 1000 + n
      local w = S.BuildBodyWire("P", { app = slug, board = "g", title = "Syb" .. n, body = "b" })
      assert(S.IngestEnvelope({ kind = "P", author = sk.a, kid = sk.ki, pub = sk.pu, ts = ts, pow = "A", sig = C.Sign(sk.pr, sk.pu, S.EnvSignString("P", sk.a, sk.ki, ts, "A", w)), wire = w }, nil))
    end
    seedHonest("lfg", 152, "LfH2", now - 500) -- 2nd GC wave (1425 -> 1501 -> 1425 -> 1501 -> 1425): sybils keep absorbing drops!
    local sybRem = 0
    for sl = 1, 12 do sybRem = sybRem + #AzNet.QueryPosts({ app = string.format("sybil%02d", sl), limit = 100 }) end
    local d1, c1, m1 = S.Digest(); S.RebuildIndex(); local d2, c2, m2 = S.Digest()
    return { scRem = #AzNet.QueryPosts({ app = "scrolls", limit = 300 }), sybRem = sybRem, c1 = c1, dMatch = (d1 == d2 and c1 == c2 and m1 == m2) }
  end)()`);
  assert.ok(sybilRes.c1 <= 1425 && sybilRes.dMatch, '95% hysteresis + RebuildIndex parity');
  assert.equal(sybilRes.scRem, 200, 'Honest single-slug scrolls retains all 200 posts');
  assert.ok(sybilRes.sybRem <= 80, `Author-first max-min trimmed multi-slug sybil flood from 240 -> ${sybilRes.sybRem}`);

  const resv = client.json(`(function()
    local C, S, now = AzNet.Crypto, AzNet.Store, AzNet.Now()
    local function seedBatch(appFn, count, tag, direct, baseTs)
      local made = 0
      for u = 1, math.ceil(count / 20) do
        local a, pr, pu, ki = tag .. u .. " Forever", C.GenerateKeyPair(tag .. u)
        assert(S.IngestCert({ author = a, kid = ki, pub = pu, ts = now - 50000, sig = C.Sign(pr, pu, S.CertSignString(a, ki, pu, now - 50000)) }, direct and a or nil))
        for _ = 1, 20 do
          made = made + 1; if made > count then break end
          local w = S.BuildBodyWire("P", { app = appFn(made), board = "g", title = tag .. made, body = "b" })
          assert(S.IngestEnvelope({ kind = "P", author = a, kid = ki, ts = baseTs + made, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, baseTs + made, "A", w)), wire = w }, direct and a or nil))
        end
      end
    end
    seedBatch(function() return "scrolls" end, 995, "InstSc", false, now - 20000)
    seedBatch(function() return "niche" end, 5, "InstNi", false, now - 15000)
    seedBatch(function() return "raidmod" end, 460, "DirFor", true, now - 30000)
    seedBatch(function(n) return string.format("for%02d", (n % 15) + 1) end, 40, "GosFor", false, now - 2000)
    local sc = assert(AzNet.RegisterApp({ id = "scrolls" }))
    assert(AzNet.RegisterApp({ id = "niche" }))
    for i = 1, 41 do assert(sc.PublishPost({ board = "g", title = "TrigGC" .. i, body = "b" })) end
    return {
      total = select(2, S.Digest()), instSc = #AzNet.QueryPosts({ app = "scrolls", limit = 1100 }),
      instNi = #AzNet.QueryPosts({ app = "niche", limit = 20 }), dirFor = #AzNet.QueryPosts({ app = "raidmod", limit = 500 }),
    }
  end)()`);
  assert.ok(resv.total <= 1425, `GC ran past soft quota at >1500 (got ${resv.total})`);
  assert.equal(resv.dirFor, 460, 'All 460 TRUST_DIRECT foreign posts retained across both soft-quota and GC');
  assert.equal(resv.instNi, 5, 'Small installed app keeps all 5 posts under floor clamping');
  assert.equal(resv.instSc, 960, 'Installed scrolls app keeps remaining reserved budget');
});

test('21. Slice 2 Receive-side soft quotas (spare vs pressured + deferredIn) and M13 interest-ordered MissingForBloom + W priority', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1', realBudget: true });
  const bob = bus.addNode('Bob', { guild: 'G1', realBudget: true });
  installFastCrypto(alice); installFastCrypto(bob);
  const sq = alice.json(`(function()
    local C, S, W, now = AzNet.Crypto, AzNet.Store, AzNet.Wire, AzNet.Now()
    assert(AzNet.RegisterApp({ id = "scrolls" }))
    local function mkEnv(app, tag, idx)
      local grp = tag .. math.ceil(idx / 20)
      local a, pr, pu, ki = grp .. " Forever", C.GenerateKeyPair(grp)
      local w = S.BuildBodyWire("P", { app = app, board = "g", title = tag .. idx, body = "b" })
      return { kind = "P", author = a, kid = ki, pub = pu, ts = now - 4000 + idx, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("P", a, ki, now - 4000 + idx, "A", w)), wire = w }
    end
    for i = 1, 500 do assert(S.IngestEnvelope(mkEnv("noisy", "NSp", i), nil)) end
    local spareRej = S.stats.rejectedSoftQuota
    for i = 1, 760 do assert(S.IngestEnvelope(mkEnv("scrolls", "ScP", i), nil)) end
    local noisyAfterTrim = #AzNet.QueryPosts({ app = "noisy", limit = 600 })
    local okMoreNoisy, errNoisy = S.IngestEnvelope(mkEnv("noisy", "NEx", 901), nil)
    local okQuiet = S.IngestEnvelope(mkEnv("quietrel", "QRel", 1), nil)
    W.INBOUND_MAX_BYTES = 50000; __node.combat = true; __mock.t = 250.5
    for i = 1, 64 do W.ReceiveFrame("AzNet1", W.EncodeEnvelope(mkEnv("noisy", "DefN", 1000 + i)), "GUILD", "DefS" .. ((i % 9) + 1) .. " Forever") end
    local scDefEnv = mkEnv("scrolls", "DefSc", 2001)
    W.ReceiveFrame("AzNet1", W.EncodeEnvelope(scDefEnv), "GUILD", "HonestSc Forever")
    __node.combat = false; W.DrainDeferred()
    return {
      spareRej = spareRej, noisyAfterTrim = noisyAfterTrim, okMoreNoisy = okMoreNoisy, errNoisy = errNoisy,
      rejSoft = S.stats.rejectedSoftQuota, okQuiet = okQuiet,
      gotDefSc = AzNet.GetPost(S.MakeEnvId("P", scDefEnv.author, scDefEnv.kid, scDefEnv.ts, scDefEnv.wire)) ~= nil,
    }
  end)()`);
  assert.deepEqual([sq.spareRej, sq.noisyAfterTrim, sq.okMoreNoisy, sq.errNoisy, sq.okQuiet, sq.gotDefSc], [0, 450, false, 'app soft quota exceeded', true, true]);
  assert.ok(sq.rejSoft >= 1);

  const m13 = bob.json(`(function()
    local C, S, Y = AzNet.Crypto, AzNet.Store, AzNet.Sync
    assert(AzNet.RegisterApp({ id = "scrolls" }))
    local noisyIds, scIds = {}, {}
    for i = 1, 12 do noisyIds[i] = assert(AzNet.PublishPost({ app = "noisy", board = "g", title = "MN" .. i, body = "b" })).id end
    for i = 1, 4 do scIds[i] = assert(AzNet.PublishPost({ app = "scrolls", board = "g", title = "MS" .. i, body = "b" })).id end
    assert(AzNet.PublishPost({ app = "quest", board = "g", title = "MQ1", body = "b" }))
    assert(AzNet.Delete("UnknownShadowTarget1"))
    local emptyBf = C.BloomNew("m1")
    local batch1 = S.MissingForBloom(emptyBf, 10, 0, 0)
    local scInB1, unkDInFirst4 = 0, false
    for i = 1, #batch1 do
      if S.EnvApp(batch1[i]) == "scrolls" then scInB1 = scInB1 + 1 end
      if i <= 4 and batch1[i].kind == "D" then unkDInFirst4 = true end
      C.BloomAdd(emptyBf, S.ItemKey(batch1[i].id, batch1[i].ts))
    end
    local batch2 = S.MissingForBloom(emptyBf, 10, 0, 0)
    local peerBf = C.BloomNew("m2")
    local peerBatch = S.MissingForBloom(peerBf, 4, 0, 0, { quest = true })
    return { scInB1 = scInB1, unkDInFirst4 = unkDInFirst4, b2Len = #batch2, peerFirstApp = S.EnvApp(peerBatch[1]), noisyIds = noisyIds, scId1 = scIds[1] }
  end)()`);
  assert.equal(m13.scInB1, 4, 'All 4 interested scrolls posts served in first MissingForBloom batch');
  assert.equal(m13.unkDInFirst4, false, 'Unknown-target D never shadows Pass-1 interested posts');
  assert.equal(m13.peerFirstApp, 'quest', 'Explicit peer interest table orders MissingForBloom Pass 1');
  assert.ok(m13.b2Len >= 7, 'Uninstalled apps served on subsequent batch without starvation');
  bob.tick(1.0, 25);
  const wMark = bus.wireLog.length;
  bob.exec(`AzNet.Sync.RequestMissing("Alice Forever", { ${m13.noisyIds.slice(0, 10).concat([m13.scId1]).map(s => luaStr(s)).join(',')} }, true)`);
  bob.tick(0.5, 6);
  const wSent = bus.wireLog.slice(wMark).filter(f => f.from === 'Bob Forever');
  const wHasSc = wSent.some(f => {
    if (f.text.includes('W\t') && f.text.includes(m13.scId1)) return true;
    const b0 = f.text.charCodeAt(0);
    if (b0 >= 128 || b0 === 2) {
      return alice.json(`(function()
        local want = AzNet.Store.EnvRawPrefix4(${luaStr(m13.scId1)})
        local ents = AzNet.Wire.DecodeFrame(${luaStr(f.text)}, { now = AzNet.Now(), sender = "Bob Forever" })
        if ents then for i = 1, #ents do
          local e = ents[i]
          if e.t == "pull" and e.p and e.p.prefixes then
            for j = 1, #e.p.prefixes do if e.p.prefixes[j] == want then return true end end
          elseif e.t == "legacy" and type(e.payload) == "string" and e.payload:find("W\\t", 1, true) and e.payload:find(${luaStr(m13.scId1)}, 1, true) then
            return true
          end
        end end
        return false
      end)()`);
    }
    return false;
  });
  assert.ok(wHasSc, 'W missing-key slice prioritizes registered app ID ahead of 10 noisy IDs');
});

test('22. Slice 3 Wire-v2 mask framing (0x00/0x01/|/\\n/\\r/high-byte safety & <=248B escape cap) and v2T P/R/V/D + E0 round-trip across scopes', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1' });
  const bob = bus.addNode('Bob', { guild: 'G1' });
  for (const n of [alice, bob]) {
    n.party = 'P1';
    const peerName = n === alice ? 'Bob Forever' : 'Alice Forever';
    n.exec(`function IsInGroup(cat) return cat ~= 2 end
      C_FriendList = { GetNumFriends = function() return 1 end,
        GetFriendInfoByIndex = function() return { name = ${JSON.stringify(peerName)}, connected = true, mobile = false } end,
        GetFriendInfo = function() return { name = ${JSON.stringify(peerName)}, connected = true, mobile = false } end }`);
  }
  const maskRes = alice.json(`(function()
    local W = AzNet.Wire
    local nasty = "\\0\\1|\\n\\r\\t~\\127\\128\\255hello\\0world|Tbad|t"
    local mf = assert(W.Mask(nasty))
    local hi = {}; for v = 128, 255 do hi[#hi + 1] = string.char(v) end; hi = table.concat(hi)
    local r249, r248 = hi .. string.rep("a", 249 - 128), hi .. string.rep("a", 248 - 128)
    local f249, why249 = W.Mask(r249)
    local f248 = assert(W.Mask(r248))
    local p1 = W.EncodeControl(W.X.GREASE, hi)
    local p2 = W.EncodeControl(W.X.GREASE, string.rep("z", 249 - #p1 - 2))
    local st = {}
    local splitFrames = assert(W.Pack({ { ctl = p1, t = 0 }, { ctl = p2, t = 0 } }, { now = AzNet.Now() }, { stats = st }))
    local lone249 = W.EncodeControl(W.X.GREASE, hi .. string.rep("q", 249 - 128 - 3))
    local chFrames = assert(W.Pack({ { ctl = lone249, t = 0 } }, { now = AzNet.Now() }, {}))
    local re, reOut = W.NewReassembly(), nil
    for _, cf in ipairs(chFrames) do
      for _, e in ipairs(assert(W.DecodeFrame(cf, { now = AzNet.Now() }))) do if e.t == "chunk" then reOut = W.Feed(re, "S", e, 10) or reOut end end
    end
    return {
      nastyOk = (W.Unmask(mf) == nasty) and not mf:find("\\0", 1, true) and mf:byte(1) >= 128 and #mf == #nasty + 1,
      f249Nil = (f249 == nil and why249 == "nomask"),
      f248Ok = (#f248 == 250 and f248:byte(1) == 2 and not f248:find("\\0", 1, true) and W.Unmask(f248) == r248),
      splitCnt = #splitFrames, maskSplit = st.maskSplit, splitMax = math.max(#splitFrames[1], #splitFrames[2]),
      chCnt = #chFrames, reMatch = (reOut == lone249),
      resDrop = (select(2, W.DecodeFrame("\\1abc", { now = AzNet.Now() })) == "reserved") and (select(2, W.DecodeFrame("\\7abc", { now = AzNet.Now() })) == "reserved") and (select(2, W.DecodeFrame("\\0abc", { now = AzNet.Now() })) == "nul"),
    }
  end)()`);
  assert.deepEqual([maskRes.nastyOk, maskRes.f249Nil, maskRes.f248Ok, maskRes.splitCnt, maskRes.maskSplit, maskRes.chCnt, maskRes.reMatch, maskRes.resDrop],
    [true, true, true, 2, 1, 2, true, true]);
  assert.ok(maskRes.splitMax <= 250);
  alice.exec('local W = AzNet.Wire; W.PACK = true; W.SetChannelV2("GUILD", true); W.SetChannelV2("PARTY", true); W.SetPeerFeatures("Bob Forever", W.FEAT_V2)');
  bob.exec('__ephem = {}; AzNet.OnEphemeral(function(e) __ephem[#__ephem + 1] = e end)');
  const mark = bus.wireLog.length;
  const rt = alice.json(`(function()
    local C, S, W = AzNet.Crypto, AzNet.Store, AzNet.Wire
    local customApp = assert(AzNet.RegisterApp({ id = "raidloot" }))
    local ids = {}
    for _, sc in ipairs({ "realm", "guild", "group", "friends" }) do
      local p = assert(customApp.PublishPost({ scope = sc, board = "raid", title = "T_" .. sc, body = "Pipe | and \\n line " .. sc, tags = { "v2" } }))
      local r = assert(customApp.PublishReply({ scope = sc, root = p.id, body = "Reply " .. sc }))
      assert(customApp.Vote(p.id, 1, { scope = sc, signApp = (sc == "guild" or sc == "friends") }))
      local pDel = assert(AzNet.PublishPost({ app = "scrolls", scope = sc, board = "tavern", title = "Del_" .. sc, body = "gone" }))
      assert(AzNet.Delete(pDel.id, { scope = sc, app = "scrolls", signApp = (sc == "group") }))
      ids[sc] = { p = p.id, r = r.id, d = pDel.id }
    end
    local ghostId = C.HashId("ghost-target-99", 12)
    assert(customApp.Vote(ghostId, -1))
    assert(AzNet.SendEphemeral("raidloot", "guild", "boss pull now", { key = "pull" }))
    local pr, pu, ki = C.GenerateKeyPair("mcd")
    local auth, ts = "McDonald2 \\195\\137lowen AbCdEfGhIjKlMnOpQrStUvWx", AzNet.Now()
    local pw = S.BuildBodyWire("P", { app = "lfg", board = "custom_bd", title = "Hook", body = "Body" })
    local pow = C.MintPoW(S.EnvStem("P", auth, ki, ts, pw), 6)
    local sig = C.Sign(pr, pu, S.EnvSignString("P", auth, ki, ts, pow, pw))
    local it = assert(W.FromV1({ kind = "P", scope = "realm", author = auth, kid = ki, pub = pu, ts = ts, pow = pow, sig = sig, wire = pw }))
    local savedAzW, savedAzA, savedM5, savedMod = W.FEAT_AZTEXT, AzNet.FEAT_AZTEXT, W.TextModels[5], AzNet.AzText
    W.FEAT_AZTEXT, AzNet.FEAT_AZTEXT = true, true; W.TextModels[5] = { mock = true }
    AzNet.AzText = { Encode = function(_, f) if f[2] == "Hook" then return nil end return "\\2\\3" end, Decode = function() return nil end }
    local bFallback, _, _, wasCoded = assert(W.EncodeItem(it, { now = ts, text = { id = 5, M = W.TextModels[5] } }, W.NewFrameState()))
    W.FEAT_AZTEXT, AzNet.FEAT_AZTEXT, W.TextModels[5], AzNet.AzText = savedAzW, savedAzA, savedM5, savedMod
    local decFallback = assert(W.DecodeFrame(assert(W.Mask(bFallback)), { now = ts }))[1].it
    return { ids = ids, ghostId = ghostId, wasCoded = wasCoded, nameRt = (decFallback.author == auth and W.ToV1(decFallback).wire == pw) }
  end)()`);
  bus.tickAll(16, 0.3);

  const v2Sent = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever');
  assert.ok(v2Sent.length > 0 && v2Sent.every(f => (f.text.charCodeAt(0) >= 128 || f.text.charCodeAt(0) === 2) && f.text.length <= 250 && !f.text.includes('\0')),
    'All frames on v2 links use mask framing <= 250B with zero NULs');
  assert.deepEqual([rt.wasCoded, rt.nameRt], [false, true]);

  const bobState = bob.json(`(function()
    local S, okScopes = AzNet.Store, {}
    local map = { realm = { ${luaStr(rt.ids.realm.p)}, ${luaStr(rt.ids.realm.r)}, ${luaStr(rt.ids.realm.d)} },
      guild = { ${luaStr(rt.ids.guild.p)}, ${luaStr(rt.ids.guild.r)}, ${luaStr(rt.ids.guild.d)} },
      group = { ${luaStr(rt.ids.group.p)}, ${luaStr(rt.ids.group.r)}, ${luaStr(rt.ids.group.d)} },
      friends = { ${luaStr(rt.ids.friends.p)}, ${luaStr(rt.ids.friends.r)}, ${luaStr(rt.ids.friends.d)} } }
    for sc, ids in pairs(map) do
      local p, r = AzNet.GetPost(ids[1]), AzNet.GetReply(ids[2])
      okScopes[sc] = (p ~= nil and p.scope == sc and r ~= nil and r.scope == sc and AzNet.GetPost(ids[3]) == nil and AzNet.GetScore(ids[1]).up == 1)
    end
    local ghostSlot = S.MakeEnvId("V", "Alice Forever", ${JSON.stringify(alice.json('AzNet.Identity().kid'))}, 0, ${luaStr(rt.ghostId + '\t-1')})
    return { okScopes = okScopes, ghostApp = S.EnvApp(S.RawEnvelope(ghostSlot)), ephemApp = __ephem[1] and __ephem[1].app, rejSig = S.stats.rejectedSig }
  end)()`);
  assert.deepEqual(bobState, { okScopes: { realm: true, guild: true, group: true, friends: true }, ghostApp: 'raidloot', ephemApp: 'raidloot', rejSig: 0 });
});

test('23. Slice 3 ts10 + deferredIn wallAt vs MonoTime skew safety, encode-at-send freshness, and 45s Feed reassembly TTL', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1' });
  const bob = bus.addNode('Bob', { guild: 'G1' });
  alice.exec('AzNet.Wire.SetChannelV2("GUILD", true); AzNet.Wire.SetPeerFeatures("Bob Forever", AzNet.Wire.FEAT_V2)');
  bob.exec('__wallOffset = 0; function GetServerTime() return math.floor(__mock.t) + 1700000000 + __wallOffset end');

  const frameInfo = alice.json(`(function()
    local S, W = AzNet.Store, AzNet.Wire
    local p = assert(S.CreateSigned("P", { app = "scrolls", board = "tavern", title = "LockdownTs10", body = "Skew safe" }))
    local b, _, T = assert(W.EncodeItem(assert(W.FromV1(p)), { now = AzNet.Now(), sender = "Alice Forever" }, W.NewFrameState()))
    return { id = p.id, ts = p.ts, T = T, frame = W.Mask(b) }
  end)()`);
  assert.equal(frameInfo.T, 3, 'Fresh post uses 10-bit ts10 encoding (T=3)');

  bob.exec('__node.combat = true');
  bob.deliverAddon('AzNet1', frameInfo.frame, 'GUILD', 'Alice Forever');
  const peeked = bob.json('AzNet.Wire.PeekDeferred()');
  assert.ok(peeked.length === 1 && peeked[0].at < 10000 && peeked[0].wallAt >= 1700000000, 'deferredIn keeps at=MonoTime() and separate wallAt=Now()');

  bob.exec('__mock.t = __mock.t + 4; __wallOffset = 1900; __node.combat = false; AzNet.Wire.DrainDeferred()');
  assert.deepEqual(bob.json(`(function() local p = AzNet.GetPost(${luaStr(frameInfo.id)}); return { got = p ~= nil, ts = p and p.ts, rej = AzNet.Store.stats.rejectedSig } end)()`),
    { got: true, ts: frameInfo.ts, rej: 0 });

  alice.exec('__node.combat = true; __postQueued = assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "Queued800", body = string.rep(" WaitInQueueChunk ", 16) })).id');
  bob.exec('__mock.t = __mock.t + 796; __wallOffset = 0');
  alice.exec('__mock.t = __mock.t + 800; __node.combat = false; AzNet.Wire.SetLockdownHold(nil); AzNet.Wire.Flush()'); bus.tickAll(4, 0.3);
  assert.equal(bob.json(`AzNet.GetPost(${luaStr(alice.json('__postQueued'))}) ~= nil`), true, 'Queued chunked item flushed 800s later encodes as ts21 at send time');

  const ttlRes = bob.json(`(function()
    local W, re = AzNet.Wire, AzNet.Wire.NewReassembly()
    assert(W.Feed(re, "PeerA", { msgId = 10, idx = 1, tot = 2, slice = "part1" }, 100, 1700000100) == nil)
    local expOut = W.Feed(re, "PeerA", { msgId = 10, idx = 2, tot = 2, slice = "part2" }, 146, 1700000146)
    for m = 1, 3 do W.Feed(re, "PeerB", { msgId = m, idx = 1, tot = 2, slice = "stale" }, 200, 1700000200) end
    local c1 = W.Feed(re, "PeerB", { msgId = 99, idx = 1, tot = 2, slice = "freshA" }, 246, 1700000246)
    local c2 = W.Feed(re, "PeerB", { msgId = 99, idx = 2, tot = 2, slice = "freshB" }, 280, 1700000280)
    return { expNil = (expOut == nil), freshOk = (c1 == nil and c2 == "freshAfreshB") }
  end)()`);
  assert.deepEqual(ttlRes, { expNil: true, freshOk: true });
});

test('24. Slice 3 Self-delimiting multi-item bundles, CHUNK+ tail packing, TEXT_CAP <= 1400, and pendingExt per-item clearing', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1' });
  const bob = bus.addNode('Bob', { guild: 'G1' });
  alice.exec('local W = AzNet.Wire; W.PACK = true; W.SetPeerFeatures("Bob Forever", W.FEAT_V2)');

  const mark = bus.wireLog.length;
  const packInfo = alice.json(`(function()
    local C, S, W, now = AzNet.Crypto, AzNet.Store, AzNet.Wire, AzNet.Now()
    local pLong = assert(S.CreateSigned("P", { app = "scrolls", board = "tavern", title = "LongChunkedPostTitle", body = string.rep(" UniqueChunkTokenX9 ", 11) }))
    local v1 = assert(S.CreateSigned("V", { target = pLong.id, val = 1, app = "scrolls" }))
    W.Enqueue(W.EncodeEnvelope(pLong), "WHISPER", "Bob Forever", W.PRI_LOW, pLong.id, true)
    W.Enqueue(W.EncodeEnvelope(v1), "WHISPER", "Bob Forever", W.PRI_LOW, v1.id, true)
    W.Flush()
    local dParts, sParts = {}, {}
    local sPr, sPu, sKi = C.GenerateKeyPair("sameV")
    for i = 1, 5 do
      local vw = C.HashId("tgt" .. i, 12) .. "\\t1"
      local sv = { kind = "V", author = "SameVoter Forever", kid = sKi, pub = sPu, ts = now, pow = "A", sig = C.Sign(sPr, sPu, S.EnvSignString("V", "SameVoter Forever", sKi, now, "A", vw)), wire = vw, app = "scrolls" }
      sParts[i] = { it = assert(W.FromV1(sv)), t = 0, now = now }
      if i <= 3 then
        local pr, pu, ki = C.GenerateKeyPair("dv" .. i)
        local a = "Voter" .. i .. " Forever"
        local dv = { kind = "V", author = a, kid = ki, pub = pu, ts = now, pow = "A", sig = C.Sign(pr, pu, S.EnvSignString("V", a, ki, now, "A", vw)), wire = vw, app = "scrolls" }
        dParts[i] = { it = assert(W.FromV1(dv)), t = 0, now = now }
      end
    end
    return { pId = pLong.id, distFrames = #assert(W.Pack(dParts, { now = now }, {})), sameFrames = #assert(W.Pack(sParts, { now = now, sender = "SameVoter Forever" }, {})) }
  end)()`);
  const whisperSent = bus.wireLog.slice(mark).filter(f => f.from === 'Alice Forever' && f.chatType === 'WHISPER');
  assert.equal(whisperSent.length, 2, '2-chunk post + companion vote packed into 2 frames (CHUNK + [CHUNK+, V]) instead of 3');
  assert.deepEqual([packInfo.distFrames, packInfo.sameFrames], [1, 1]);
  assert.equal(bob.json(`AzNet.GetPost(${luaStr(packInfo.pId)}) ~= nil and AzNet.GetScore(${luaStr(packInfo.pId)}).up == 1`), true);

  const guardRes = bob.json(`(function()
    local S, W, now = AzNet.Store, AzNet.Wire, AzNet.Now()
    local b1 = assert(W.EncodeItem(assert(W.FromV1(S.CreateSigned("P", { app = "scrolls", board = "tavern", title = "Valid1", body = "Body1" }))), { now = now }, W.NewFrameState()))
    local p2 = S.CreateSigned("P", { app = "scrolls", board = "tavern", title = "Valid2", body = "Body2" })
    local p3 = S.CreateSigned("P", { app = "scrolls", board = "tavern", title = "Valid3", body = "Body3" })
    local b2 = assert(W.EncodeItem(assert(W.FromV1(p2)), { now = now }, W.NewFrameState()))
    local b3 = assert(W.EncodeItem(assert(W.FromV1(p3)), { now = now }, W.NewFrameState()))
    local overEnts, overErr = W.DecodeRaw(b1:sub(1, #b1 - 13) .. "\\144\\003" .. string.rep("T", 400) .. "\\154\\008" .. string.rep("B", 1050), { now = now })
    local extItem, grease = W.EncodeControl(W.X.EXT, "\\001\\001x"), W.EncodeControl(W.X.GREASE, "zz")
    local entsA, entsB = assert(W.DecodeRaw(extItem .. b1 .. b2, { now = now })), assert(W.DecodeRaw(extItem .. grease .. b3, { now = now }))
    local entsC, errC = W.DecodeRaw(extItem .. extItem .. b1, { now = now })
    return {
      overRejected = (#overEnts == 0 and overErr == "textcap"), a1Invalid = (entsA[1].it.invalid == "ext on v2T"),
      a2Clean = (entsA[2].it.invalid == nil and W.ToV1(entsA[2].it).wire == p2.wire),
      b3Clean = (entsB[2].it.invalid == nil and W.ToV1(entsB[2].it).wire == p3.wire),
      dblExtRejected = (#entsC == 0 and errC == "ext"),
    }
  end)()`);
  assert.deepEqual(guardRes, { overRejected: true, a1Invalid: true, a2Clean: true, b3Clean: true, dblExtRejected: true });
});

test('25. Slice 3 Mixed v1 <-> v2 peer interoperability and deterministic malformed/fuzz sanity (zero Lua errors)', () => {
  const bus = createMeshBus();
  const v2Alice = bus.addNode('Alice', { guild: null });
  const bridgeBob = bus.addNode('Bob', { guild: 'MixedG' });
  const v1Carol = bus.addNode('Carol', { guild: 'MixedG' });
  for (const [me, fr] of [[v2Alice, 'Bob Forever'], [bridgeBob, 'Alice Forever']]) {
    me.exec(`C_FriendList = { GetNumFriends = function() return 1 end,
      GetFriendInfoByIndex = function() return { name = ${JSON.stringify(fr)}, connected = true, mobile = false } end,
      GetFriendInfo = function() return { name = ${JSON.stringify(fr)}, connected = true, mobile = false } end }`);
  }
  v2Alice.exec('AzNet.Wire.PACK = true; AzNet.Wire.SetPeerFeatures("Bob Forever", AzNet.Wire.FEAT_V2)');
  bridgeBob.exec('AzNet.Wire.PACK = true; AzNet.Wire.SetPeerFeatures("Alice Forever", AzNet.Wire.FEAT_V2)');

  const pAlice = v2Alice.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "FromV2", body = "Bridged to v1" }))');
  const pCarol = v1Carol.json('assert(AzNet.PublishPost({ app = "scrolls", board = "tavern", title = "FromV1", body = "Bridged to v2" }))');
  v2Alice.exec(`assert(AzNet.Vote(${luaStr(pAlice.id)}, 1, { app = "scrolls", signApp = true }))`);
  for (let r = 0; r < 45; r++) {
    if (r % 10 === 0) { v2Alice.exec('AzNet.SyncNow()'); bridgeBob.exec('AzNet.SyncNow()'); v1Carol.exec('AzNet.SyncNow()'); }
    bus.tickAll(4, 0.5);
    const dA = v2Alice.json('AzNet.Store.Digest()');
    if (dA === bridgeBob.json('AzNet.Store.Digest()') && dA === v1Carol.json('AzNet.Store.Digest()')) break;
  }
  const dAlice = v2Alice.json('AzNet.Store.Digest()');
  assert.equal(bridgeBob.json('AzNet.Store.Digest()'), dAlice);
  assert.equal(v1Carol.json('AzNet.Store.Digest()'), dAlice);
  assert.equal(v1Carol.json(`AzNet.GetScore(${luaStr(pAlice.id)}).up`), 1);
  assert.equal(v2Alice.json(`AzNet.GetPost(${luaStr(pCarol.id)}) ~= nil`), true);

  const fuzzRes = v2Alice.json(`(function()
    local W, S = AzNet.Wire, AzNet.Store
    local preAcc, seed = S.stats.accepted, 1337
    W.INBOUND_MAX_BYTES = 1e9
    local function rnd(n) seed = (seed * 1103515245 + 12345) % 2147483648; return (math.floor(seed / 65536) % n) + 1 end
    local baseBytes = assert(W.EncodeItem(assert(W.FromV1(S.RawEnvelope(${luaStr(pAlice.id)}))), { now = AzNet.Now() }, W.NewFrameState()))
    for _, nf in ipairs({
      W.Mask(W.EncodeLegacy(W.Mask(baseBytes))),
      W.Mask(W.EncodeChunk(7, 1, 2, W.EncodeChunk(8, 1, 2, "x", true), true)),
      W.Mask(string.char(5 * 32 + 28, 3) .. "abc" .. string.char(6 * 32 + 3, 2) .. "xy"),
      W.Mask(string.char(7 * 32 + 2, 255, 255, 127) .. "short"),
    }) do if nf then W.DecodeFrame(nf, { now = AzNet.Now() }); W.ReceiveFrame("AzNet1", nf, "WHISPER", "Fuzzer Forever") end end
    for i = 1, 600 do
      local m, raw = i % 6, nil
      if m == 0 then local t = {}; for j = 1, rnd(248) do t[j] = string.char(rnd(256) - 1) end; raw = table.concat(t)
      elseif m == 1 then raw = baseBytes:sub(1, rnd(#baseBytes))
      elseif m == 2 then local pos = rnd(#baseBytes); raw = baseBytes:sub(1, pos - 1) .. string.char((baseBytes:byte(pos) + rnd(255)) % 256) .. baseBytes:sub(pos + 1)
      elseif m == 3 then local t = {}; for j = 1, rnd(120) do t[j] = string.char(127 + rnd(128)) end; raw = table.concat(t)
      elseif m == 4 then local rf = string.char(rnd(8)) .. "res"; W.DecodeFrame(rf, { now = AzNet.Now() }); W.ReceiveFrame("AzNet1", rf, "WHISPER", "Fuzzer Forever")
      else raw = W.EncodeControl(rnd(31), string.rep("x", rnd(40))) .. baseBytes:sub(1, rnd(30)) end
      local mf = (raw and #raw > 0 and #raw <= 249) and W.Mask(raw) or nil
      if mf then W.DecodeFrame(mf, { now = AzNet.Now() }); W.ReceiveFrame("AzNet1", mf, "WHISPER", "Fuzzer Forever") end
    end
    local fails = 0; for _ in pairs(AzNet.failures) do fails = fails + 1 end
    return { acceptedDelta = S.stats.accepted - preAcc, fails = fails }
  end)()`);
  assert.deepEqual(fuzzRes, { acceptedDelta: 0, fails: 0 });
});

test('26. Slice 5 AzText + AzTextModel_o2m round-trip, zero globals, Tx=0 fallback, 0x00/0x01/high-byte safety, & <=1400B bomb cap', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1' });
  const r = alice.json(`(function()
    local A, C, S, W, T = AzNet, AzNet.Crypto, AzNet.Store, AzNet.Wire, AzNet.AzText
    local noGlobals = (rawget(_G, "AzText") == nil and rawget(_G, "AzTextModels") == nil)
    local defOn = (A.FEAT_AZTEXT == true and W.FEAT_AZTEXT == true and A.IsAzTextEnabled() and W.LocalFeatures() == 43)
    local M5 = assert(T.EnsureLoaded(5))
    local engT = A.PackText("LFG Scarlet Monastery Cathedral need tank and healer")
    local engB = A.PackText("Looking for group in Stormwind for dungeon run! Whisper for invite, selling enchant mats and portal after raid.")
    local cEng = assert(T.Encode(M5, { 1, engT, 2, engB }))
    local dEng = assert(T.Decode(M5, cEng, { 1, 2 }, { 400, 1400 }))
    local long1300 = string.rep(A.PackText("Looking for group in Orgrimmar and Stormwind for raid! "), 75):sub(1, 1300)
    local d1300 = assert(T.Decode(M5, assert(T.Encode(M5, { 3, long1300 })), { 3 }, { 1400 }))
    local utfPack = A.PackText(A.SanitizeText("WTS |cffff8000|Hitem:19019:0:0:0|h[Thunderfury]|h|r | pipe ~ \\195\\169 \\208\\191\\209\\128\\208\\184\\228\\189\\160\\240\\159\\152\\128", 500, true)) .. "|rawpipe~/~~"
    local dUtf = assert(T.Decode(M5, assert(T.Encode(M5, { 3, utfPack })), { 3 }, { 1400 }))
    local hi = {}; for b = 2, 255 do hi[#hi + 1] = string.char(b) end; hi = table.concat(hi)
    local cHi = assert(T.Encode(M5, { 3, hi }))
    local dHi = assert(T.Decode(M5, cHi, { 3 }, { 1400 }))
    local ctrlNil = (T.Encode(M5, { 3, "a\\0b" }) == nil and T.Encode(M5, { 3, "a\\1b" }) == nil and T.Decode(M5, "abc\\0def", { 3 }, { 100 }) == nil)
    local bombRaw = string.rep(A.PackText("Looking for group in Stormwind for raid! "), 90):sub(1, 1500)
    local bomb1C = assert(T.Encode(M5, { 3, bombRaw }))
    local bomb1Dec, bomb1Err = T.Decode(M5, bomb1C, { 3 }, { 5000 })
    local bombP = assert(T.Encode(M5, { 1, "bomb", 2, bombRaw }))
    local bombPDec, bombPErr = T.Decode(M5, bombP, { 1, 2 }, { 400, 1400 })
    assert(A.SetAzTextEnabled(true))
    local id, now = S.EnsureIdentity(), A.Now()
    local function mkIt(t, b)
      local w = "scrolls\\ttavern\\t" .. t .. "\\t" .. b .. "\\t"
      return assert(W.FromV1({ kind = "P", scope = "realm", author = id.author, kid = id.kid, pub = id.pub, ts = now, pow = "A", sig = C.Sign(id.priv, id.pub, S.EnvSignString("P", id.author, id.kid, now, "A", w)), wire = w })), w
    end
    local itInc = mkIt("\\250\\251\\252", "\\240\\241\\242\\243\\244\\245\\246\\247")
    local bIncLit = assert(W.EncodeItem(itInc, { now = now }, W.NewFrameState()))
    local bIncAz, _, _, incCoded = assert(W.EncodeItem(itInc, { now = now, text = { id = 5, M = M5 } }, W.NewFrameState()))
    local itOne, wOne = mkIt("Has0x01", "ctrl\\1byte|pipe\\200\\255")
    local bOne, _, _, oneCoded = assert(W.EncodeItem(itOne, { now = now, text = { id = 5, M = M5 } }, W.NewFrameState()))
    local fOne = assert(W.Mask(bOne))
    local decOne = assert(W.DecodeFrame(fOne, { now = now }))[1].it
    local bValid, _, _, vCoded = assert(W.EncodeItem(mkIt(engT, engB), { now = now, text = { id = 5, M = M5 } }, W.NewFrameState()))
    local pHdr = bValid:sub(1, #bValid - (#cEng + ((#cEng < 128) and 1 or 2)))
    local bVint = (#bombP < 128) and string.char(#bombP) or string.char(128 + (#bombP % 128), math.floor(#bombP / 128))
    local bombEnts, bombFrameErr = W.DecodeRaw(pHdr .. bVint .. bombP, { now = now })
    assert(A.SetAzTextEnabled(false))
    local offEnts, offErr = W.DecodeRaw(bValid, { now = now }) -- Tx=1 rejected when FEAT_AZTEXT is false
    local offFeat = W.LocalFeatures()
    assert(A.SetAzTextEnabled(true))
    return {
      noGlobals = noGlobals, defOn = defOn, offFeat = offFeat, modelId = M5.id,
      engOk = (dEng[1] == engT and dEng[2] == engB and not cEng:find("\\0", 1, true) and #cEng < (#engT + #engB) * 0.65),
      long1300Ok = (d1300[1] == long1300 and #long1300 == 1300), utfOk = (dUtf[1] == utfPack),
      hiOk = (dHi[1] == hi and not cHi:find("\\0", 1, true)), ctrlNil = ctrlNil,
      bombOk = (#bomb1C < 950 and #bombP < 950 and bomb1Dec == nil and bomb1Err == "decode cap" and bombPDec == nil and bombPErr == "decode cap"),
      incFallback = (incCoded == false and #bIncAz == #bIncLit),
      oneFallback = (oneCoded == false and not fOne:find("\\0", 1, true) and W.ToV1(decOne).wire == wOne),
      wireBombRej = (vCoded == true and #bombEnts == 0 and bombFrameErr == "textdecode" and #offEnts == 0 and offErr == "texttable"),
    }
  end)()`);
  assert.deepEqual(r, {
    noGlobals: true, defOn: true, offFeat: 11, modelId: 5, engOk: true, long1300Ok: true, utfOk: true,
    hiOk: true, ctrlNil: true, bombOk: true, incFallback: true, oneFallback: true, wireBombRej: true,
  });
});

test('27. Slice 5 End-to-end FEAT_AZTEXT negotiation (on default, SetAzTextEnabled(false) kill switch + mixed Tx=0 fallback, Tx=1 compression + v2->v1 bridge)', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: null });
  const bob = bus.addNode('Bob', { guild: 'RelayG' });
  const carolV1 = bus.addNode('Carol', { guild: 'RelayG' });
  for (const [me, fr] of [[alice, 'Bob Forever'], [bob, 'Alice Forever']]) {
    me.exec(`C_FriendList = { GetNumFriends = function() return 1 end, GetFriendInfoByIndex = function() return { name = ${JSON.stringify(fr)}, connected = true, mobile = false } end, GetFriendInfo = function() return { name = ${JSON.stringify(fr)}, connected = true, mobile = false } end }`);
  }
  carolV1.exec('AzNet.Sync.MakeBeacon = function() local S, W = AzNet.Store, AzNet.Wire; local id = S.EnsureIdentity(); local dg, c = S.V1Digest(); return table.concat({"B","1"..AzNet.ScopeTag(),W.B64ToWire(id.kid),W.HexToWire(dg),tostring(c),"A",W.B64ToWire(id.pub),W.Esc(S.EncodeBuckets())},"\\t") end');

  const prose = 'Looking for group in Stormwind and Ironforge for Scarlet Monastery dungeon run! Need tank and healer, whisper for invite | [Thunderfury] — café.';
  const longProse = prose + ' ' + prose;

  // 1. Default ON: Alice and Bob negotiate Tx=1 immediately; Alice's 2-chunk post fits in 1 compressed frame and bridges to v1 Carol
  alice.exec('AzNet.SyncNow()'); bob.exec('AzNet.SyncNow()'); bus.tickAll(12, 0.4);
  assert.equal(alice.json('select(2, AzNet.Wire.IsV2Dest("WHISPER", "Bob Forever")).text'), 5);
  const mOn = bus.wireLog.length;
  const pOn = alice.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "lfg", title = "AzText Default On Run", body = ${JSON.stringify(longProse)} }))`);
  const rOn = alice.json(`assert(AzNet.PublishReply({ app = "scrolls", root = ${luaStr(pOn.id)}, body = ${JSON.stringify(prose)} }))`);
  for (let i = 0; i < 40; i++) {
    if (i % 10 === 2) { alice.exec('AzNet.SyncNow()'); bob.exec('AzNet.SyncNow()'); carolV1.exec('AzNet.SyncNow()'); }
    bus.tickAll(4, 0.5);
    if (carolV1.json(`AzNet.GetReply(${luaStr(rOn.id)}) ~= nil`)) break;
  }
  const onFrames = bus.wireLog.slice(mOn).filter(f => f.from === 'Alice Forever' && f.target === 'Bob Forever');
  assert.equal(bob.json(`AzNet.Wire.DecodeFrame(${luaStr(onFrames[0].text)}, { now = AzNet.Now(), sender = "Alice Forever" })[1].it.textCoded`), true);
  assert.deepEqual(carolV1.json(`(function() local p, r = AzNet.GetPost(${luaStr(pOn.id)}), AzNet.GetReply(${luaStr(rOn.id)}); return { pBody = p and p.body, rBody = r and r.body, dig = AzNet.Store.Digest(), rej = AzNet.Store.stats.rejectedSig } end)()`),
    { pBody: pOn.body, rBody: rOn.body, dig: alice.json('AzNet.Store.Digest()'), rej: 0 });

  // 2. Kill switch on Bob (SetAzTextEnabled(false)): Alice detects mixed peer and falls back to Tx=0 literal PackText
  bob.exec('assert(AzNet.SetAzTextEnabled(false)); AzNet.SyncNow()'); alice.exec('AzNet.SyncNow()'); bus.tickAll(12, 0.4);
  assert.equal(alice.json('select(2, AzNet.Wire.IsV2Dest("WHISPER", "Bob Forever")).text'), null);
  const mMix = bus.wireLog.length;
  const pMix = alice.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "lfg", title = "Mixed Peer Fallback", body = ${JSON.stringify(prose)} }))`);
  bus.tickAll(8, 0.4);
  const mixFrame = bus.wireLog.slice(mMix).find(x => x.from === 'Alice Forever' && x.target === 'Bob Forever').text;
  assert.deepEqual(bob.json(`(function() local e = AzNet.Wire.DecodeFrame(${luaStr(mixFrame)}, { now = AzNet.Now(), sender = "Alice Forever" }); return { tc = e[1].it.textCoded, got = AzNet.GetPost(${luaStr(pMix.id)}) ~= nil } end)()`), { tc: false, got: true });

  // 3. Kill switch on both: same longProse takes 2 literal chunks, proving Tx=1 saved >28% and collapsed 2 chunks into 1 frame
  alice.exec('assert(AzNet.SetAzTextEnabled(false)); AzNet.SyncNow()'); bob.exec('AzNet.SyncNow()'); bus.tickAll(10, 0.4);
  const mOff = bus.wireLog.length;
  const pOff = alice.json(`assert(AzNet.PublishPost({ app = "scrolls", board = "lfg", title = "Kill Switch Off Run", body = ${JSON.stringify(longProse)} }))`);
  bus.tickAll(8, 0.4);
  const offFrames = bus.wireLog.slice(mOff).filter(f => f.from === 'Alice Forever' && f.target === 'Bob Forever');
  const offBytes = offFrames.reduce((s, f) => s + f.text.length, 0);
  assert.equal(bob.json(`AzNet.GetPost(${luaStr(pOff.id)}) ~= nil`), true);
  assert.ok(onFrames[0].text.length < offBytes * 0.72 && offFrames.length === 2, `Tx=1 fits 2-chunk post (${offBytes}B) into 1 frame (${onFrames[0].text.length}B)`);
});

test('28. Slice 5 /aznet probe & AzNet.RunPlatformProbe() sync/async loopback, BNet return codes, & Lua 5.1 bit/unpack checks', () => {
  const bus = createMeshBus();
  const alice = bus.addNode('Alice', { guild: 'G1' });
  const syncProbe = alice.json(`(function()
    local syncCb = false
    BNSendGameData = function() return true end; SlashCmdList.AZNET("probe")
    local r = AzNet.GetLastProbeReport()
    local warm = AzNet.RunPlatformProbe({ quiet = true, onLoopback = function() syncCb = true end }); BNSendGameData = nil
    return { ok = r.ok, azStillOn = AzNet.IsAzTextEnabled(), subOk = (r.framing.ok and r.azText.ok and r.lua.ok and r.bench.ok and r.bench.sha256Ms >= 0),
      lb = { r.loopback.sentCount, r.loopback.recvCount, r.loopback.allExact, r.loopback.pending }, bnet = r.bnet.status, fast = (warm.totalMs >= 0 and warm.totalMs < 20), syncCb = syncCb, logOk = (#__mock.log >= 2) }
  end)()`);
  assert.deepEqual(syncProbe, { ok: true, azStillOn: true, subOk: true, lb: [2, 2, true, false], bnet: 'no_bnet_peer', fast: true, syncCb: true, logOk: true });

  const asyncAndBNet = alice.json(`(function()
    local q, origSend = {}, C_ChatInfo.SendAddonMessage
    C_ChatInfo.SendAddonMessage = function(p, t, c) q[#q + 1] = { p = p, t = t, c = c }; return 0 end
    rawset(_G, "bit", {
      lshift = function(x, n) local v = (x * (2 ^ n)) % 4294967296; return v >= 2147483648 and (v - 4294967296) or v end,
      rshift = function(x, n) return math.floor((x % 4294967296) / (2 ^ n)) end,
      bxor = function(a, b) a, b = a % 4294967296, b % 4294967296; local r, p = 0, 1; for _ = 1, 32 do local x, y = a % 2, b % 2; if x ~= y then r = r + p end; a, b, p = (a - x) / 2, (b - y) / 2, p * 2 end; return r >= 2147483648 and (r - 4294967296) or r end,
      band = function(a, b) a, b = a % 4294967296, b % 4294967296; local r, p = 0, 1; for _ = 1, 32 do local x, y = a % 2, b % 2; if x == 1 and y == 1 then r = r + p end; a, b, p = (a - x) / 2, (b - y) / 2, p * 2 end; return r >= 2147483648 and (r - 4294967296) or r end,
    })
    C_BattleNet = { SendGameData = function(_, _, tx) return (#tx <= 250) and 0 or 3 end }
    local cbCalled = false
    local r = AzNet.RunPlatformProbe({ quiet = true, bnetTarget = 777, bnetSizes = { 250, 560 }, onLoopback = function() cbCalled = true end })
    local initPend = r.loopback.pending
    for i = 1, #q do __fire("CHAT_MSG_ADDON", q[i].p, q[i].t, q[i].c, "Alice Forever") end
    q = {}
    local rBad = AzNet.RunPlatformProbe({ quiet = true, probeBNet = false })
    __fire("CHAT_MSG_ADDON", q[1].p, q[1].t:sub(1, -2) .. "!", q[1].c, "Alice Forever")
    __fire("CHAT_MSG_ADDON", q[2].p, q[2].t, q[2].c, "Alice Forever")
    C_ChatInfo.SendAddonMessage = origSend; rawset(_G, "bit", nil); C_BattleNet = nil
    return { initPend = initPend, cbCalled = cbCalled, finalExact = r.loopback.allExact, corruptDetected = (rBad.loopback.allExact == false and rBad.loopback.exactCount == 1),
      bit = { r.lua.bitSigned32, r.lua.bitRshiftLogical, r.lua.bitVectorsOk }, bn = { r.bnet.status, r.bnet.maxSafeBytes, r.bnet.returnType, r.bnet.returnCode } }
  end)()`);
  assert.deepEqual(asyncAndBNet, {
    initPend: true, cbCalled: true, finalExact: true, corruptDetected: true, bit: [true, true, true], bn: ['throttled', 250, 'number', 0],
  });
});


