-------------------------------------------------------------------------------
--  AzNet Sync.lua - Peer Discovery, RFC-6206 Trickle Beacon Suppression,
--  Slotted Anti-Implosion Gossip, Battle.net / Friend Bridges, and Public SDK.
--
--  Crowd-Safety Mechanisms (prevents O(N^2) server load in Mega-Guilds & Cities):
--    1. Trickle Beacon Suppression: Hearing a matching-digest beacon on GUILD or
--       PARTY/RAID pushes our own beacon timer forward with jitter so a
--       200-player guild collectively emits ~1 beacon per interval instead of 200.
--       (There is no proximity transport: SAY/YELL addon messages return
--       InvalidChatType on the target client.)
--    2. Slotted Probabilistic Sync Election: When a broadcast beacon has a
--       digest mismatch in a crowd of M peers, each listener volunteers with
--       probability ~min(1, 2.5 / M) after a random backoff (0.8..9s), preventing
--       199 simultaneous whisper summaries from imploding onto 1 newcomer.
--    3. Cert Memoization: Tracks where our public-key CERT was already sent and
--       which certs each peer demonstrably holds, so a K frame only accompanies
--       content whose key the receiver cannot have yet. Certs are not reconciled
--       on their own and are not part of the store digest.
--    4. Terminating Anti-Entropy: an S summary is a request (Q) or a response
--       (A). A request is answered with the envelopes the requester lacks and,
--       only if the requester may hold something we lack, ONE response summary.
--       A response is never answered with another summary.
--    5. Scoped Cross-Bridge Relay: Forwards new gossip only to *other* network
--       pipes (never echoing back onto the broadcast channel it arrived from).
-------------------------------------------------------------------------------
local A = AzNet
local Crypto, Store, Wire = A.Crypto, A.Store, A.Wire
local Y = {}
A.Sync = Y

local floor, min, max, random = math.floor, math.min, math.max, math.random
local sub, find, gmatch, format = string.sub, string.find, string.gmatch, string.format
local concat, sort = table.concat, table.sort

Y.BEACON_GUILD_SEC = 120
Y.BEACON_FRIENDS_SEC = 180
Y.SYNC_BATCH_ITEMS = 10
Y.SYNC_MAX_FRAMES = 14
Y.MAX_SERVING_PEERS = 2
Y.SERVING_PEER_LEASE = 90
Y.CATCHUP_DIFF = 20
Y.CATCHUP_LEASE = 45
Y.MAX_INFLIGHT_SYNC = 2
Y.SYNC_PEER_MIN_INTERVAL = 25
Y.SYNC_PEER_FOLLOWUP_SEC = 3.0
Y.SYNC_PEER_COOLDOWN = 90
Y.SYNC_STALE_COOLDOWN = 300
Y.PEER_ONLINE_TTL = 600
Y.MAX_PEERS = 120
Y.GUILD_RELAY_MAX_AGE = 120    -- fresh unicast items relayed to GUILD when not in backlog catch-up

local state = {
    nextGuildBeacon = nil,
    nextGroupBeacon = nil,
    nextFriendsBeacon = nil,
    lastWhisperProbe = -999,
    dirtyBridgeAt = nil,
    dirtyFromChan = nil,
    lastDirtySent = -999,
    peerSyncAt = {},          -- peer -> monoTime of last S request we sent
    peerSyncDigest = {},      -- peer -> peer digest when we last sent S request
    peerStalePair = {},       -- peer -> { pair = "myDig:peerDig", tries = n, untilAt = monoTime }
    peerFollowUp = {},        -- peer -> { dueAt = monoTime, peerDigest = str }
    peerRxSinceSync = {},     -- peer -> envelopes received from peer since our last S summary
    peerRxFramesSinceSync = {}, -- peer -> estimated wire frames received from peer since our last S summary
    peerShardCursor = {},     -- peer -> next shard index when our Bloom filter is sharded
    peerLastInboundAt = {},   -- peer -> monoTime of last item/summary frame received from peer
    peerBeaconReplyAt = {},   -- peer -> monoTime of last unicast beacon reply when we held more items
    peerBuckets = {},         -- peer -> { digest = str, b = decodedBuckets } from latest B frame
    peerExactDigest = {},     -- peer -> last peerDigest we already answered with 0-RTT exact envelopes
    servingPeers = {},        -- peer -> { startedAt, untilAt }: active peers currently serving us
    catchUpChosen = {},       -- peer -> true: peers chosen during the active newcomer catch-up window
    catchUpUntil = nil,       -- monoTime until which newcomer catch-up mode stays latched (cleared on sync)
    pendingGuildRelay = {},   -- envId -> { env = stored, dueAt = monoTime }: jittered echo-cancelled guild relay
    pendingGuildRelayCount = 0,
    certSentAt = {},          -- destKey -> monoTime (avoids redundant K cert spam)
    peerCerts = {},           -- peer -> { n, kids = { [kid] = true } }: certs the peer demonstrably holds
    chanPeers = {             -- chan -> { [peer] = lastMonoAt } for live crowd-size estimation!
        GUILD = {}, PARTY = {}, RAID = {}, INSTANCE_CHAT = {},
    },
    slottedSync = {},         -- targetPeer -> { dueAt, digest, chan }
    pendingWhispers = {},     -- shortName -> monoTime (for suppressing ERR_CHAT_PLAYER_NOT_FOUND_S)
    pendingCertQueue = {},    -- author..":"..kid -> { env, ... }
    syncSaltSeq = 0,
    friendCursor = 0,
    friendBeacon = {},        -- friend -> { at = wall time of our last beacon, miss = n, nextAt = monoTime }
}

local function jitter(base, spread)
    return base + random() * (spread or (base * 0.5))
end

local function noteChanCrowd(chan, sender, mNow)
    local bucket = state.chanPeers[chan]
    if not bucket or not sender then return 1 end
    bucket[sender] = mNow
    local n = 0
    for k, at in pairs(bucket) do
        if mNow - at <= 300 then n = n + 1 else bucket[k] = nil end
    end
    return max(1, n)
end

local function crowdSize(chan, mNow)
    local bucket = state.chanPeers[chan]
    local n = 0
    if bucket then
        for k, at in pairs(bucket) do
            if mNow - at <= 300 then n = n + 1 else bucket[k] = nil end
        end
    end
    -- Trickle silences broadcast channels once converged, so recent speakers alone undercount a large guild.
    -- Cross-check against known online peers last heard on `chan` so election probabilities scale with the real crowd.
    local rdb = A.RealmDB()
    local now = A.Now()
    local knownOnChan = 0
    for _, p in pairs(rdb.peers) do
        if p.chan == chan and (not p.offlineUntil or p.offlineUntil <= now) and (now - (p.lastSeen or 0) <= Y.PEER_ONLINE_TTL) then
            knownOnChan = knownOnChan + 1
        end
    end
    return max(1, n, knownOnChan)
end

-- Active-server lease: caps how many distinct peers may serve a newcomer during its catch-up window.
local function clearCatchUp()
    state.catchUpUntil = nil
    state.servingPeers = {}
    state.catchUpChosen = {}
end

local function pruneServingPeers(mNow, myDigest)
    if state.catchUpUntil and mNow >= state.catchUpUntil then
        clearCatchUp()
        return 0, 0
    end
    local rdb = A.RealmDB()
    local now = A.Now()
    local activeN = 0
    for name, rec in pairs(state.servingPeers) do
        local p = rdb.peers[name]
        local lastIn = state.peerLastInboundAt[name] or rec.startedAt or -999
        if p and p.digest and p.digest == myDigest then
            clearCatchUp()
            return 0, 0
        elseif mNow >= rec.untilAt or (mNow - lastIn >= 25.0) or (p and p.offlineUntil and p.offlineUntil > now) then
            state.servingPeers[name] = nil
            state.catchUpChosen[name] = nil
        else
            activeN = activeN + 1
        end
    end
    local chosenN = 0
    for _ in pairs(state.catchUpChosen) do chosenN = chosenN + 1 end
    return activeN, chosenN
end

local function acquireServingSlot(peerName, mNow, myDigest, allowSecondNow)
    local activeN, chosenN = pruneServingPeers(mNow, myDigest)
    local existing = state.servingPeers[peerName]
    if existing then
        existing.untilAt = mNow + Y.SERVING_PEER_LEASE
        return true, existing, activeN
    end
    if state.catchUpChosen[peerName] then
        local rec = { startedAt = mNow, untilAt = mNow + Y.SERVING_PEER_LEASE }
        state.servingPeers[peerName] = rec
        return true, rec, activeN + 1
    end
    if chosenN >= Y.MAX_SERVING_PEERS or activeN >= Y.MAX_SERVING_PEERS then
        return false, nil, activeN
    end
    if activeN == 1 and not allowSecondNow then
        -- Give the primary server a 6 s head start so most catch-ups finish from 1 peer with zero duplicate overlap.
        for sName, rec in pairs(state.servingPeers) do
            local startedAgo = (rec.startedAt and (mNow - rec.startedAt)) or 999
            local recentRx = mNow - (state.peerLastInboundAt[sName] or -999)
            if startedAgo < 6.0 or recentRx < 4.0 then
                return false, nil, activeN, 6.0
            end
        end
    end
    local rec = { startedAt = mNow, untilAt = mNow + Y.SERVING_PEER_LEASE }
    state.servingPeers[peerName] = rec
    state.catchUpChosen[peerName] = true
    return true, rec, activeN + 1
end

local function certChanKey(chan, target, kid)
    return chan .. ":" .. tostring(target or "") .. ":" .. tostring(kid or "")
end

-- Certs a peer demonstrably holds: it announced the key itself, sent us the cert or an envelope signed by it,
-- its Bloom summary contains an envelope signed by it, or we already sent it the cert. Bounded per peer.
local PEER_CERT_CAP = 256

local function notePeerCert(peer, kid)
    if not peer or not kid then return end
    local rec = state.peerCerts[peer]
    if not rec then
        rec = { n = 0, kids = {} }
        state.peerCerts[peer] = rec
    end
    if rec.kids[kid] then return end
    if rec.n >= PEER_CERT_CAP then rec.n, rec.kids = 0, {} end
    rec.kids[kid] = true
    rec.n = rec.n + 1
end


-------------------------------------------------------------------------------
--  Battle.net (`C_BattleNet.SendGameData` / `BNSendGameData`) & `C_FriendList`
-------------------------------------------------------------------------------
local stateBNet = { byPeer = {}, byId = {} }

local function hasBNetSend()
    return (C_BattleNet and type(C_BattleNet.SendGameData) == "function") or type(BNSendGameData) == "function"
end

-- A Battle.net friend may play on another ruleset; Forever does not say which (realm fields are blank). The first
-- beacon either way tells (it carries the scope tag), and the friend is remembered as foreign: no more beacons,
-- pushes or syncs to it, and its frames are dropped. Bounded like the key pins.
Y.MAX_FOREIGN = 200
Y.FOREIGN_RETELL_SEC = 1800

local function isForeign(name)
    return name ~= nil and A.RealmDB().foreign[name] ~= nil
end

local function markForeign(name)
    local f = A.RealmDB().foreign
    if f[name] then return f[name] end
    local n, oldestK, oldestAt = 0, nil, nil
    for k, v in pairs(f) do
        n = n + 1
        if not oldestAt or (v.at or 0) < oldestAt then oldestK, oldestAt = k, v.at or 0 end
    end
    if n >= Y.MAX_FOREIGN and oldestK then f[oldestK] = nil end
    local rec = { at = A.Now() }
    f[name] = rec
    return rec
end
Y.IsForeign = isForeign

local function inspectGameAccount(ga, out)
    if type(ga) ~= "table" or A.IsSecret(ga.gameAccountID) or A.IsSecret(ga.characterName) then return end
    local wowProg = (type(BNET_CLIENT_WOW) == "string" and BNET_CLIENT_WOW) or "WoW"
    if ga.isOnline == false then return end
    if ga.clientProgram and ga.clientProgram ~= wowProg then return end
    local gId = A.Num(ga.gameAccountID)
    local charName = type(ga.characterName) == "string" and ga.characterName or nil
    if not (gId and gId > 0 and charName and charName ~= "") then return end
    local full = A.NormalizeAuthor(charName)
    if not full or full == A.PlayerFullName() then return end
    stateBNet.byPeer[full] = gId
    stateBNet.byId[gId] = full
    if out and not isForeign(full) then out[full] = gId end
end

function Y.ScanBNetFriends()
    local found = {}
    if not (A.DB().cfg.friendBridge and C_BattleNet) then return found end
    local numTotal = 0
    if type(BNGetNumFriends) == "function" then
        local okN, tot = A.Quiet("BNGetNumFriends", BNGetNumFriends)
        if okN and A.Num(tot) then numTotal = tot end
    end
    for i = 1, min(200, numTotal) do
        if type(C_BattleNet.GetFriendAccountInfo) == "function" then
            local okA, acct = A.Quiet("GetFriendAccountInfo", C_BattleNet.GetFriendAccountInfo, i)
            if okA and type(acct) == "table" and acct.gameAccountInfo then
                inspectGameAccount(acct.gameAccountInfo, found)
            end
        end
        if type(C_BattleNet.GetFriendNumGameAccounts) == "function" and type(C_BattleNet.GetFriendGameAccountInfo) == "function" then
            local okC, cnt = A.Quiet("GetFriendNumGameAccounts", C_BattleNet.GetFriendNumGameAccounts, i)
            if okC and A.Num(cnt) then
                for j = 1, min(10, cnt) do
                    local okG, ga = A.Quiet("GetFriendGameAccountInfo", C_BattleNet.GetFriendGameAccountInfo, i, j)
                    if okG and ga then inspectGameAccount(ga, found) end
                end
            end
        end
    end
    return found
end

function Y.ResolveBNetSender(gameAccountID)
    gameAccountID = A.Num(gameAccountID)
    if not gameAccountID then return nil end
    if C_BattleNet and type(C_BattleNet.GetGameAccountInfoByID) == "function" then
        local ok, ga = A.Quiet("GetGameAccountInfoByID", C_BattleNet.GetGameAccountInfoByID, gameAccountID)
        if ok and type(ga) == "table" then
            inspectGameAccount(ga, nil)
            if stateBNet.byId[gameAccountID] then return stateBNet.byId[gameAccountID] end
        end
    end
    return stateBNet.byId[gameAccountID]
end

function Y.ScanCharFriends()
    local out = {}
    if not (A.DB().cfg.friendBridge and C_FriendList) then return out end
    if type(C_FriendList.GetNumFriends) ~= "function" or type(C_FriendList.GetFriendInfoByIndex) ~= "function" then
        return out
    end
    local okN, total = A.Quiet("GetNumFriends", C_FriendList.GetNumFriends)
    total = (okN and A.Num(total)) or 0
    for i = 1, min(100, total) do
        local okF, info = A.Quiet("GetFriendInfoByIndex", C_FriendList.GetFriendInfoByIndex, i)
        if okF and type(info) == "table" and info.connected == true and not info.mobile and type(info.name) == "string" then
            local full = A.NormalizeAuthor(info.name)
            if full and full ~= A.PlayerFullName() then
                out[#out + 1] = full
            end
        end
    end
    return out
end

function Y.PeerChannel(peerName)
    local bnetId = stateBNet.byPeer[peerName]
    if bnetId and A.DB().cfg.friendBridge and hasBNetSend() then
        return "BNET", bnetId
    end
    return "WHISPER", peerName
end

-- Whisper only to a player the client can see online right now: a character friend marked connected, an online
-- guildmate on the guild roster, or a connected member of our group. Wire asks this for every whisper frame at
-- send time (H2: no whisper may reach an offline player). Without any roster API (old clients) whispers are not filtered.
local function whisperReachable(target)
    if type(target) ~= "string" or target == "" then return false end
    local p = A.RealmDB().peers[target]
    if p and p.offlineUntil and p.offlineUntil > A.Now() then return false end
    local short = A.ShortName(target)
    local checked = false
    if C_FriendList and type(C_FriendList.GetFriendInfo) == "function" then
        checked = true
        local ok, info = A.Quiet("GetFriendInfo", C_FriendList.GetFriendInfo, short)
        if not (ok and type(info) == "table") then ok, info = A.Quiet("GetFriendInfo", C_FriendList.GetFriendInfo, target) end
        if ok and type(info) == "table" and info.connected == true then return true end
    end
    if type(UnitIsConnected) == "function" and (type(UnitInParty) == "function" or type(UnitInRaid) == "function") then
        checked = true
        local okP, inP = A.Quiet("UnitInParty", UnitInParty, short)
        local okR, inR = A.Quiet("UnitInRaid", UnitInRaid, short)
        if (okP and inP) or (okR and inR) then
            local okC, c = A.Quiet("UnitIsConnected", UnitIsConnected, short)
            if okC and c then return true end
        end
    end
    if type(GetNumGuildMembers) == "function" and type(GetGuildRosterInfo) == "function" then
        checked = true
        local mNow = A.MonoTime()
        if state.guildOnlineAt ~= mNow then
            local g = {}
            local okN, total = pcall(GetNumGuildMembers)
            total = (okN and A.Num(total)) or 0
            for i = 1, min(500, total) do
                local okM, name, _, _, _, _, _, _, _, online = pcall(GetGuildRosterInfo, i)
                if okM and online and type(name) == "string" and not A.IsSecret(name) then
                    local full = A.NormalizeAuthor(name)
                    if full then
                        g[full] = true
                        g[A.ShortName(full)] = true
                    end
                end
            end
            state.guildOnline = g
            state.guildOnlineAt = mNow
        end
        if state.guildOnline and (state.guildOnline[target] or state.guildOnline[short]) then return true end
    end
    return not checked
end
Wire.SetReachable(whisperReachable)
Y.WhisperReachable = whisperReachable

function Y.EnqueueToPeer(peerName, payload, priority, dedupKey)
    local chan, target = Y.PeerChannel(peerName)
    return Wire.Enqueue(payload, chan, target, priority, dedupKey)
end

-------------------------------------------------------------------------------
--  Offline Whisper Chat-Spam Filter
-------------------------------------------------------------------------------
function Y.NoteWhisperAttempt(target)
    if type(target) ~= "string" then return end
    local mNow = A.MonoTime()
    state.pendingWhispers[string.lower(target)] = mNow
    state.pendingWhispers[string.lower(A.ShortName(target))] = mNow
end

local notFoundPattern
local function initWhisperFilter()
    if type(ERR_CHAT_PLAYER_NOT_FOUND_S) == "string" then
        local pat = string.gsub(ERR_CHAT_PLAYER_NOT_FOUND_S, "([%^%$%(%)%%%.%[%]%*%+%-%?])", "%%%1")
        notFoundPattern = "^" .. string.gsub(pat, "%%%%s", "(.+)") .. "$"
    else
        notFoundPattern = "^No player named '(.+)' is currently playing%.$"
    end
    if type(ChatFrame_AddMessageEventFilter) == "function" then
        pcall(ChatFrame_AddMessageEventFilter, "CHAT_MSG_SYSTEM", function(_, _, msg)
            if A.IsSecret(msg) or type(msg) ~= "string" then return false end
            local who = string.match(msg, notFoundPattern)
            if not who then return false end
            local key = string.lower(who)
            local at = state.pendingWhispers[key]
            if at and A.MonoTime() - at <= 5.0 then
                state.pendingWhispers[key] = nil
                Y.MarkPeerOffline(who)
                return true
            end
            return false
        end)
    end
end

-------------------------------------------------------------------------------
--  Peer Routing Table
-------------------------------------------------------------------------------
function Y.TouchPeer(fullAuthor, kid, chan, digest, count)
    local rdb = A.RealmDB()
    local p = rdb.peers[fullAuthor]
    local now = A.Now()
    local isNew = (p == nil)
    if not p then
        local n, oldestK, oldestAt = 0, nil, nil
        for k, v in pairs(rdb.peers) do
            n = n + 1
            if not oldestAt or (v.lastSeen or 0) < oldestAt then oldestK, oldestAt = k, v.lastSeen or 0 end
        end
        if n >= Y.MAX_PEERS and oldestK then rdb.peers[oldestK] = nil end
        p = { name = fullAuthor }
        rdb.peers[fullAuthor] = p
    end
    p.kid = kid or p.kid
    p.chan = chan or p.chan
    p.digest = digest or p.digest
    p.envCount = count or p.envCount
    p.lastSeen = now
    p.offlineUntil = nil
    if isNew then
        A.Emit("peer", p)
        if type(iZeroth) == "table" and type(iZeroth.SetIsland) == "function" then
            pcall(iZeroth.SetIsland, "aznet", {
                app = "scrolls",
                payload = { mode = "mesh" },
                icon = "layers",
                text = "Mesh · " .. A.ShortName(fullAuthor),
                duration = 3.0,
            })
        end
    end
    return p
end

function Y.MarkPeerOffline(who)
    local rdb = A.RealmDB()
    local full = A.NormalizeAuthor(who)
    local now = A.Now()
    for k, p in pairs(rdb.peers) do
        if k == full or string.lower(A.ShortName(k)) == string.lower(A.ShortName(who or "")) then
            p.offlineUntil = now + 1800
            state.servingPeers[k] = nil
            state.catchUpChosen[k] = nil
            state.peerFollowUp[k] = nil
            state.slottedSync[k] = nil
        end
    end
end

function Y.Peers()
    local rdb = A.RealmDB()
    local now = A.Now()
    local myDigest = Store.Digest()
    local out = {}
    for _, p in pairs(rdb.peers) do
        local online = (not p.offlineUntil or p.offlineUntil <= now) and (now - (p.lastSeen or 0) <= Y.PEER_ONLINE_TTL)
        local trust = p.kid and Store.AuthorTrust(p.name, p.kid) or 0
        out[#out + 1] = {
            name = p.name,
            shortName = A.ShortName(p.name),
            kid = p.kid,
            chan = p.chan or "?",
            lastSeen = p.lastSeen or 0,
            online = online,
            trust = max(0, trust),
            verified = trust >= Store.TRUST_WITNESSED,
            envCount = p.envCount or 0,
            inSync = (p.digest ~= nil and p.digest == myDigest),
        }
    end
    sort(out, function(a, b)
        if a.online ~= b.online then return a.online end
        if a.lastSeen ~= b.lastSeen then return a.lastSeen > b.lastSeen end
        return a.name < b.name
    end)
    return out
end

-------------------------------------------------------------------------------
--  Beacon, Bloom Sync & Crowd-Safe Gossip Broadcasts
-------------------------------------------------------------------------------
function Y.MakeBeacon()
    local id = Store.EnsureIdentity()
    local digest, count, maxTs = Store.Digest()
    -- version and scope tag share one field: "1N3" = protocol 1, Normal ruleset, region 3
    -- kid, digest, pub and 24-byte 8-bucket vector travel raw (Wire.Esc)
    return concat({ "B", tostring(A.VERSION) .. A.ScopeTag(), Wire.B64ToWire(id.kid), Wire.HexToWire(digest), tostring(count),
        A.EncodeInt(maxTs), Wire.B64ToWire(id.pub), Wire.Esc(Store.EncodeBuckets()) }, "\t")
end

local function activeGroupChannel()
    local okI, inInst = A.Quiet("IsInGroup_Inst", IsInGroup, LE_PARTY_CATEGORY_INSTANCE or 2)
    if okI and inInst then return "INSTANCE_CHAT" end
    local okR, raid = A.Quiet("IsInRaid", IsInRaid)
    if okR and raid then return "RAID" end
    local okG, grp = A.Quiet("IsInGroup", IsInGroup)
    if okG and grp then return "PARTY" end
    return nil
end

local function isInGuild()
    local ok, g = A.Quiet("IsInGuild", IsInGuild)
    return ok and g and true or false
end

-- A guildmate heard on GUILD in the last 300 s is synced unicast (BNET / WHISPER) in larger guilds so historical
-- catch-up does not duplicate-deliver to every already-synced guildmate, falling back to GUILD broadcast for tiny
-- guilds (<= 2 other adopters) or when our per-minute whisper target slots are busy (mass guild cold-join).
local function guildHeard(peer, mNow)
    local at = peer and state.chanPeers.GUILD[peer]
    return at ~= nil and (mNow - at) <= 300 and isInGuild()
end

local function guildSyncPreferred(peer, mNow)
    if not guildHeard(peer, mNow) then return false end
    local pChan = Y.PeerChannel(peer)
    if pChan == "BNET" then return false end
    if crowdSize("GUILD", mNow) <= 2 then return true end
    if not whisperReachable(peer) then return true end
    return not Wire.CanWhisperTarget(peer, mNow)
end

-- (cert is unused: an envelope carries its key, so no cert travels with it.)
function Y.BroadcastEnvelope(env, cert, priority)
    priority = priority or Wire.PRI_NORMAL
    local eLine = Wire.EncodeEnvelope(env)
    local sent = {}

    local function pushTo(chan, target, certTtl, peerName)
        local dest = chan .. ":" .. tostring(target or "")
        if sent[dest] then return end
        sent[dest] = true
        Wire.Enqueue(eLine, chan, target, priority, env.id)
    end

    if isInGuild() then pushTo("GUILD", nil, 600, nil) end
    local grp = activeGroupChannel()
    if grp then pushTo(grp, nil, 600, nil) end

    -- Bridge across factions via up to 2 online Battle.net friends
    local bnetNotified = {}
    if A.DB().cfg.friendBridge and hasBNetSend() then
        local bCount = 0
        -- ScanBNetFriends leaves out friends known to be on another ruleset. One not yet known may get this push;
        -- its signature does not verify there, and the beacons exchanged at login mark it foreign.
        for peerName, gId in pairs(Y.ScanBNetFriends()) do
            bnetNotified[peerName] = true
            pushTo("BNET", gId, 1800, peerName)
            bCount = bCount + 1
            if bCount >= 2 then break end
        end
    end

    -- Bridge across guilds/zones via up to 2 rotating Character Friends / non-guild peers
    if A.DB().cfg.whisperSync then
        local whispered = 0
        local seenPeer = {}
        local cFriends = Y.ScanCharFriends()
        if #cFriends > 0 then
            state.friendCursor = (state.friendCursor % #cFriends) + 1
            for k = 0, min(2, #cFriends) - 1 do
                local fName = cFriends[((state.friendCursor + k - 1) % #cFriends) + 1]
                if fName and not bnetNotified[fName] and not state.chanPeers.GUILD[fName] then
                    seenPeer[fName] = true
                    pushTo("WHISPER", fName, 1800, fName)
                    whispered = whispered + 1
                    if whispered >= 2 then break end
                end
            end
        end
        if whispered < 2 then
            local peers = Y.Peers()
            for i = 1, #peers do
                if whispered >= 2 then break end
                local p = peers[i]
                if p.online and p.chan ~= "GUILD" and not seenPeer[p.name] and not bnetNotified[p.name]
                    and not state.chanPeers.GUILD[p.name] then
                    if p.chan == "BNET" and stateBNet.byPeer[p.name] then
                        pushTo("BNET", stateBNet.byPeer[p.name], 1800, p.name)
                    else
                        pushTo("WHISPER", p.name, 1800, p.name)
                    end
                    whispered = whispered + 1
                end
            end
        end
    end
end

-- S \t Q|A \t digest \t shard \t salt:bloom [\t addressee]
--   Q = request ("send me what this summary lacks, then tell me what you lack"), A = the response to a Q.
--   shard = "<index>.<bits>": which 1/2^bits slice of SHA-256(id:ts) byte 9 this 1024-bit Bloom covers ("0.0" = all).
--   addressee: on GUILD, the one guildmate asked to answer (on GUILD); absent on WHISPER / BNET.
function Y.MakeSummary(kind, shardIdx, shardBits, addressee)
    state.syncSaltSeq = (state.syncSaltSeq + 1) % 4096
    local salt = A.EncodeInt((A.Now() % 4096) * 64 + (state.syncSaltSeq % 64))
    local bits = floor(shardBits ~= nil and shardBits or Store.BloomShardBits(0))
    local mod = 2 ^ bits
    local idxShard = floor((shardIdx or 0) % mod)
    local bf = Store.BuildBloom(salt, idxShard, bits)
    local digest = Store.Digest()
    local line = concat({ "S", kind == "A" and "A" or "Q", Wire.HexToWire(digest), format("%d.%d", idxShard, bits),
        Wire.BloomToWire(Crypto.BloomEncode(bf)) }, "\t")
    if addressee then line = line .. "\t" .. addressee end
    return line, idxShard, bits
end

-- Using the peer's 8-bucket beacon vector (if known for `peerDigest`), find which shards of `0..mod-1` contain at
-- least one differing bucket so sharded sync skips matching shards completely.
local function pickDiffShard(peerName, peerDigest, mod, cur, fixedIdx)
    local pb = peerName and state.peerBuckets[peerName]
    if not pb or not peerDigest or pb.digest ~= peerDigest then
        local idx0 = (fixedIdx ~= nil) and (fixedIdx % mod) or (cur % mod)
        return idx0, mod, false
    end
    local mask, canPull = Store.BucketDiffMask(pb.b)
    if mod <= 1 or mask == 0 then
        local idx0 = (fixedIdx ~= nil) and (fixedIdx % mod) or (cur % mod)
        return idx0, mod, canPull
    end
    local diffShard = {}
    local m = mask
    for b = 0, 7 do
        if m % 2 == 1 then
            diffShard[b % mod] = true
            if mod == 16 then diffShard[(b + 8) % mod] = true end
        end
        m = floor(m / 2)
    end
    local numDiff, picked = 0, nil
    local start = cur % mod
    for k = 0, mod - 1 do
        local sh = (start + k) % mod
        if diffShard[sh] then
            numDiff = numDiff + 1
            if picked == nil then picked = sh end
        end
    end
    if numDiff == 0 then
        local idx0 = (fixedIdx ~= nil) and (fixedIdx % mod) or start
        return idx0, mod, canPull
    end
    if fixedIdx ~= nil then return fixedIdx % mod, numDiff, canPull end
    return picked, numDiff, canPull
end

function Y.SendSyncSummary(targetPeer, peerDigestHint, opts)
    if not A.DB().cfg.whisperSync or not targetPeer then return false end
    local rdb = A.RealmDB()
    local p = rdb.peers[targetPeer]
    if p and p.offlineUntil and p.offlineUntil > A.Now() then
        state.peerFollowUp[targetPeer] = nil
        state.slottedSync[targetPeer] = nil
        return false
    end
    local myDigest, myCount = Store.Digest()
    local knownPeerDigest = peerDigestHint or (p and p.digest) or nil
    local knownPeerCount = (p and p.envCount) or 0
    if knownPeerDigest and knownPeerDigest == myDigest then
        if state.servingPeers[targetPeer] or state.catchUpChosen[targetPeer] then clearCatchUp() end
        state.peerFollowUp[targetPeer] = nil
        state.slottedSync[targetPeer] = nil
        return false
    end

    local mNow = A.MonoTime()
    local force = opts and opts.force or false
    local isFollowUp = opts and opts.followUp or false
    pruneServingPeers(mNow, myDigest)
    if (myCount == 0 and knownPeerCount > 0) or (knownPeerCount - myCount >= Y.CATCHUP_DIFF) then
        state.catchUpUntil = state.catchUpUntil or (mNow + Y.CATCHUP_LEASE)
    end
    if state.catchUpUntil then
        local okSlot, _, _, retrySlotWait = acquireServingSlot(targetPeer, mNow, myDigest, force)
        if not okSlot then
            state.slottedSync[targetPeer] = nil
            if knownPeerDigest and not state.peerFollowUp[targetPeer] then
                state.peerFollowUp[targetPeer] = {
                    dueAt = mNow + (retrySlotWait or 8.0),
                    peerDigest = knownPeerDigest,
                    deferred = true,
                }
            end
            return false
        end
    elseif not force and not isFollowUp then
        -- Bound concurrent steady-state Q syncs so 5 friends advertising a new digest do not all serve duplicates.
        local now = A.Now()
        local inFlight = 0
        for other, at in pairs(state.peerSyncAt) do
            if other ~= targetPeer and mNow - at < 10.0 then
                local op = rdb.peers[other]
                if not op or (op.digest ~= myDigest and not (op.offlineUntil and op.offlineUntil > now)) then
                    inFlight = inFlight + 1
                end
            end
        end
        if inFlight >= Y.MAX_INFLIGHT_SYNC then
            state.slottedSync[targetPeer] = nil
            if knownPeerDigest and not state.peerFollowUp[targetPeer] then
                state.peerFollowUp[targetPeer] = {
                    dueAt = mNow + 5.0,
                    peerDigest = knownPeerDigest,
                    deferred = true,
                }
            end
            return false
        end
    end

    local bits = Store.BloomShardBits(opts and opts.minShardBits or 0)
    local mod = 2 ^ bits
    local maxStaleTries = 2 * mod
    local pairKey = knownPeerDigest and (myDigest .. ":" .. knownPeerDigest) or nil
    local stale = state.peerStalePair[targetPeer]
    if not force and pairKey and stale and stale.pair == pairKey and stale.tries >= maxStaleTries and mNow < stale.untilAt then
        state.peerFollowUp[targetPeer] = nil
        state.slottedSync[targetPeer] = nil
        return false
    end

    local lastAt = state.peerSyncAt[targetPeer] or -999
    local elapsed = mNow - lastAt
    local minWait
    if force then
        minWait = 0
    elseif isFollowUp then
        minWait = Y.SYNC_PEER_FOLLOWUP_SEC
    elseif knownPeerDigest and knownPeerDigest ~= state.peerSyncDigest[targetPeer] then
        minWait = Y.SYNC_PEER_MIN_INTERVAL
    else
        minWait = Y.SYNC_PEER_COOLDOWN
    end
    if elapsed < minWait then
        if knownPeerDigest and knownPeerDigest ~= state.peerSyncDigest[targetPeer] and not state.peerFollowUp[targetPeer] then
            state.peerFollowUp[targetPeer] = {
                dueAt = lastAt + minWait,
                peerDigest = knownPeerDigest,
                deferred = true,
            }
        end
        return false
    end

    local cur = state.peerShardCursor[targetPeer]
    if cur == nil then
        cur = (string.byte(targetPeer, 1) or 0) * 31 + (string.byte(targetPeer, 2) or 0) * 7 + #targetPeer
    end
    local sIdx, numDiff, canPull = pickDiffShard(targetPeer, knownPeerDigest, mod, cur, opts and opts.shardIdx)
    if opts and opts.shardIdx == nil and not opts.sameShard then
        state.peerShardCursor[targetPeer] = (sIdx + 1) % mod
    elseif not opts then
        state.peerShardCursor[targetPeer] = (sIdx + 1) % mod
    end

    state.peerSyncAt[targetPeer] = mNow
    state.peerRxSinceSync[targetPeer] = 0
    state.peerRxFramesSinceSync[targetPeer] = 0
    if knownPeerDigest then state.peerSyncDigest[targetPeer] = knownPeerDigest end
    state.slottedSync[targetPeer] = nil
    local curTries = 1
    if force then
        state.peerStalePair[targetPeer] = pairKey and { pair = pairKey, tries = 1, untilAt = mNow + Y.SYNC_STALE_COOLDOWN } or nil
    elseif pairKey then
        if stale and stale.pair == pairKey then
            stale.tries = stale.tries + 1
            stale.untilAt = mNow + Y.SYNC_STALE_COOLDOWN
            curTries = stale.tries
        else
            state.peerStalePair[targetPeer] = { pair = pairKey, tries = 1, untilAt = mNow + Y.SYNC_STALE_COOLDOWN }
        end
    end
    local viaG = guildSyncPreferred(targetPeer, mNow)
    local qChan, qTarget
    if viaG then qChan, qTarget = "GUILD", nil else qChan, qTarget = Y.PeerChannel(targetPeer) end
    -- Compact B-pull: if the peer appears to hold a strict superset of 1..6 items (<=2 per bucket) and we have no
    -- refused items to advertise, send our 80-byte beacon on the first attempt so the peer pushes the exact items
    -- without spending 1..4 201-byte Bloom summaries.
    if canPull and not viaG and not force and not isFollowUp and curTries == 1 then
        state.peerFollowUp[targetPeer] = nil
        return Wire.Enqueue(Y.MakeBeacon(), qChan, qTarget, Wire.PRI_LOW, "BREP_" .. targetPeer)
    end
    local prevRem = opts and opts.shardsRemaining
    local shardsRem = (prevRem ~= nil) and min(prevRem, max(0, numDiff - 1)) or max(0, numDiff - 1)
    local qKey = "SQ_" .. targetPeer .. ":" .. tostring(sIdx)
    state.peerFollowUp[targetPeer] = {
        dueAt = mNow + Y.SYNC_PEER_FOLLOWUP_SEC,
        peerDigest = knownPeerDigest,
        lastShardIdx = sIdx,
        shardBits = bits,
        shardsRemaining = shardsRem,
        qChan = qChan,
        qTarget = qTarget,
        qKey = qKey,
    }

    if viaG then
        return Wire.Enqueue((Y.MakeSummary("Q", sIdx, bits, targetPeer)), "GUILD", nil, Wire.PRI_LOW, qKey)
    end
    local summary = Y.MakeSummary("Q", sIdx, bits)
    return Wire.Enqueue(summary, qChan, qTarget, Wire.PRI_LOW, qKey)
end

-- Queue one stored envelope for a peer (it carries its key: no cert goes with it).
-- frameCap: optional remaining wire-frame budget; returns the number of wire frames queued (0 if skipped).
-- viaGuild: answer on GUILD (the request came in there).
local function sendEnvelopeTo(peer, env, peerHasKey, allowOverflow, frameCap, viaGuild, serveTag)
    local chan, target
    if viaGuild then chan, target = "GUILD", nil else chan, target = Y.PeerChannel(peer) end
    local eLine = Wire.EncodeEnvelope(env)
    local totalFrames = Wire.FrameCount(eLine, chan)
    if frameCap and not allowOverflow and totalFrames > frameCap then
        return 0, true
    end
    Wire.Enqueue(eLine, chan, target, Wire.PRI_LOW, env.id, serveTag or true)
    return totalFrames, false
end

-- W \t id,id,... [\t addressee]: on GUILD (the item came in there) only the addressee answers, on GUILD.
function Y.RequestMissing(targetPeer, ids, viaGuild)
    if not targetPeer or type(ids) ~= "table" or #ids == 0 then return end
    local slice = {}
    for i = 1, min(10, #ids) do slice[i] = ids[i] end
    if viaGuild and isInGuild() then
        -- One request per cert / envelope on GUILD: cancelled when it, or another guildmate's request for it, is
        -- heard there (a relayed reply whose root the guild lacks made every guildmate ask at once).
        local dk = (#slice == 1) and ("W" .. slice[1]) or nil
        Wire.Enqueue("W\t" .. concat(slice, ",") .. "\t" .. targetPeer, "GUILD", nil, Wire.PRI_NORMAL, dk)
        return
    end
    Y.EnqueueToPeer(targetPeer, "W\t" .. concat(slice, ","), Wire.PRI_NORMAL)
end

-- Friend beacons back off like Trickle: a friend that announced our digest is not beaconed at all, and one that
-- never answered our last beacon (does not run AzNet, or is away) waits 180 s, 360 s, ... up to 48 min. A friend
-- that answers is beaconed again whenever our digest moves.
local function friendBeaconDue(name, myDigest, mNow)
    local p = A.RealmDB().peers[name]
    local now = A.Now()
    if p and p.digest == myDigest and now - (p.lastSeen or 0) <= Y.PEER_ONLINE_TTL then return false end
    local fb = state.friendBeacon[name]
    -- A friend that was in sync with our last beacon stays silent, like one without AzNet: the first unanswered
    -- beacon is not yet a miss, so once our digest moves it gets one more beacon right away.
    if fb and fb.miss == 0 and fb.dg ~= myDigest then return true end
    if fb and not (p and (p.lastSeen or 0) >= fb.at) and mNow < fb.nextAt then return false end
    return true
end

local function noteFriendBeacon(name, mNow, myDigest)
    local fb = state.friendBeacon[name]
    local p = A.RealmDB().peers[name]
    if not fb then
        fb = { miss = 0 }
        state.friendBeacon[name] = fb
    elseif p and (p.lastSeen or 0) >= fb.at then
        fb.miss = 0
    else
        fb.miss = fb.miss + 1
    end
    fb.at = A.Now()
    fb.dg = myDigest
    fb.nextAt = mNow + Y.BEACON_FRIENDS_SEC * 2 ^ min(fb.miss, 4)
end

-- Gently beacons at most 2 rotating BNet friends + 2 rotating Character Friends per cycle
function Y.BeaconFriends(maxPerKind)
    if not A.DB().cfg.friendBridge then return end
    maxPerKind = maxPerKind or 2
    local b = Y.MakeBeacon()
    local myDigest = Store.Digest()
    local mNow = A.MonoTime()
    local bnetSent = {}

    if hasBNetSend() then
        local bCount = 0
        for peerName, gId in pairs(Y.ScanBNetFriends()) do
            bnetSent[peerName] = true
            if friendBeaconDue(peerName, myDigest, mNow) then
                noteFriendBeacon(peerName, mNow, myDigest)
                Wire.Enqueue(b, "BNET", gId, Wire.PRI_LOW, "BEACON_BN_" .. tostring(gId))
                bCount = bCount + 1
                if bCount >= maxPerKind then break end
            end
        end
    end

    if A.DB().cfg.whisperSync then
        local cFriends = Y.ScanCharFriends()
        if #cFriends > 0 then
            state.friendCursor = (state.friendCursor % #cFriends) + 1
            local fCount = 0
            for k = 0, #cFriends - 1 do
                local fName = cFriends[((state.friendCursor + k - 1) % #cFriends) + 1]
                if fName and not bnetSent[fName] and not state.chanPeers.GUILD[fName] then
                    if friendBeaconDue(fName, myDigest, mNow) then
                        noteFriendBeacon(fName, mNow, myDigest)
                        Wire.Enqueue(b, "WHISPER", fName, Wire.PRI_LOW, "BEACON_FR_" .. fName)
                        fCount = fCount + 1
                        if fCount >= maxPerKind then break end
                    end
                end
            end
        end
    end
end

function Y.SyncNow()
    local b = Y.MakeBeacon()
    if isInGuild() then Wire.Enqueue(b, "GUILD", nil, Wire.PRI_NORMAL, "BEACON") end
    local grp = activeGroupChannel()
    if grp then Wire.Enqueue(b, grp, nil, Wire.PRI_NORMAL, "BEACON") end
    Y.BeaconFriends(3)
    local peers = Y.Peers()
    local myDigest = Store.Digest()
    local synced = 0
    for i = 1, #peers do
        if peers[i].online and peers[i].digest ~= myDigest then
            Y.SendSyncSummary(peers[i].name, peers[i].digest, { force = true })
            synced = synced + 1
            if synced >= 2 then break end
        end
    end
end

-------------------------------------------------------------------------------
--  Inbound Protocol Dispatch (with Trickle Suppression & Slotted Election)
-------------------------------------------------------------------------------
local function flushPendingForCert(author, kid)
    local ck = author .. ":" .. kid
    local q = state.pendingCertQueue[ck]
    if not q then return end
    state.pendingCertQueue[ck] = nil
    for i = 1, #q do Store.IngestEnvelope(q[i], nil) end
end

local function suppressChannelTimer(chan, mNow)
    if chan == "GUILD" then
        state.nextGuildBeacon = max(state.nextGuildBeacon or 0, mNow + jitter(Y.BEACON_GUILD_SEC * 0.85, Y.BEACON_GUILD_SEC * 0.65))
    elseif chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
        state.nextGroupBeacon = max(state.nextGroupBeacon or 0, mNow + jitter(Y.BEACON_GUILD_SEC * 0.85, Y.BEACON_GUILD_SEC * 0.65))
    end
end

-- A beacon from another ruleset: remember the sender as foreign. Over Battle.net, answer with our own beacon (at
-- most every FOREIGN_RETELL_SEC), so the friend learns it too and stops beaconing us.
local function noteForeignBeacon(chan, sender, mNow)
    local rec = markForeign(sender)
    if chan ~= "BNET" then return end
    if rec.toldAt and mNow - rec.toldAt < Y.FOREIGN_RETELL_SEC then return end
    -- Our own beacon reached it in the last 300 s (this one may be its answer): it knows our tag already.
    local fb = state.friendBeacon[sender]
    if fb and fb.at and A.Now() - fb.at < 300 then rec.toldAt = mNow; return end
    local gId = stateBNet.byPeer[sender]
    if not gId then return end
    rec.toldAt = mNow
    Wire.Enqueue(Y.MakeBeacon(), "BNET", gId, Wire.PRI_LOW, "BEACON_BN_" .. tostring(gId))
end

local function handlePayload(line, chan, sender)
    local tag = sub(line, 1, 2)
    local mNow = A.MonoTime()

    if isForeign(sender) then
        if tag == "B\t" then noteForeignBeacon(chan, sender, mNow) end
        return
    end
    local crowd = noteChanCrowd(chan, sender, mNow)

    if tag == "B\t" then
        local verS, scope, kidF, digestF, cntS, maxTs64, pubF, vecF =
            string.match(line, "^B\t(%d+)(%u%d)\t([^\t]+)\t([^\t]+)\t(%d+)\t([%w_%-]+)\t([^\t]+)\t?([^\t]*)$")
        local kid, digest = Wire.B64FromWire(kidF, Wire.KID_BYTES), Wire.HexFromWire(digestF, 8)
        local pub = Wire.B64FromWire(pubF, Wire.PUB_BYTES)
        if not kid or not digest or not pub then return end
        if scope ~= A.ScopeTag() then noteForeignBeacon(chan, sender, mNow); return end
        local peerCount = tonumber(cntS) or 0
        local peerBuckets = (vecF and vecF ~= "") and Store.DecodeBuckets(Wire.Unesc(vecF)) or nil
        if peerBuckets then state.peerBuckets[sender] = { digest = digest, b = peerBuckets } end
        -- The chat server authenticates `sender`: pin the key it announces (upgrades a held cert to DIRECT,
        -- refuses gossip certs that claim this name with another key) - no cert has to be sent for that.
        if pub and Store.PinDirectKey(sender, kid, pub) then
            notePeerCert(sender, kid)
            if chan == "GUILD" or chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
                state.certSentAt[certChanKey(chan, nil, kid)] = mNow
                Wire.CancelEcho("K_" .. kid, chan)
            end
        end
        local peer = Y.TouchPeer(sender, kid, chan, digest, peerCount)
        local myDigest, myCount = Store.Digest()

        if digest == myDigest then
            peer.inSync = true
            state.peerExactDigest[sender] = nil
            if chan == "WHISPER" or chan == "BNET" then Wire.DropServeTo(Y.PeerChannel(sender)) end
            if state.servingPeers[sender] or state.catchUpChosen[sender] then clearCatchUp() end
            state.slottedSync[sender] = nil
            state.peerFollowUp[sender] = nil
            state.peerStalePair[sender] = nil
            -- RFC-6206 Trickle Suppression: channel already has an up-to-date beacon, stay quiet!
            suppressChannelTimer(chan, mNow)
            return
        end

        -- Digest mismatch!
        local fullCrowd = max(crowd, crowdSize(chan, mNow))
        local senderIsNewcomer = (peerCount == 0) or (myCount - peerCount >= Y.CATCHUP_DIFF)
        if chan == "WHISPER" or chan == "BNET" then
            -- 0-RTT exact small-delta push: if we hold a strict superset of 1..8 items (<= 2 per bucket), verified
            -- against the peer's 64-bit store digest, serve the exact missing envelopes directly with zero S frames.
            if peerBuckets and peerCount > 0 and myCount > peerCount and (myCount - peerCount <= 8)
                and state.peerExactDigest[sender] ~= digest then
                local exact = Store.ExactMissingForBuckets(peerBuckets, digest)
                if exact and #exact > 0 then
                    state.peerExactDigest[sender] = digest
                    state.peerLastInboundAt[sender] = mNow
                    Wire.DropServeTo(chan, chan == "BNET" and stateBNet.byPeer[sender] or sender, "EXACT")
                    local used = 0
                    for i = 1, #exact do
                        local fUsed, capped = sendEnvelopeTo(sender, exact[i], nil, i == 1, Y.SYNC_MAX_FRAMES - used, false, "EXACT")
                        if capped then break end
                        used = used + fUsed
                    end
                    A.Emit("sync", sender, #exact)
                    return
                end
            end
            if senderIsNewcomer then
                -- Do not push a 201-byte Bloom summary at a cold/backlog peer: reply with our compact beacon so the
                -- newcomer itself chooses at most MAX_SERVING_PEERS (2) servers to pull from.
                if mNow - (state.peerBeaconReplyAt[sender] or -999) >= Y.SYNC_PEER_MIN_INTERVAL then
                    state.peerBeaconReplyAt[sender] = mNow
                    Y.EnqueueToPeer(sender, Y.MakeBeacon(), Wire.PRI_LOW, "BREP_" .. sender)
                end
            else
                Y.SendSyncSummary(sender, digest)
            end
        elseif myCount > peerCount then
            -- Lagging / newcomer peer on a broadcast channel: elect ~2 peers with jitter so ONE up-to-date beacon
            -- goes out on the shared channel (Trickle-suppressing the second) and the lagging peer pulls.
            local prob = min(1.0, 2.2 / max(1, fullCrowd))
            if random() <= prob then
                local replyAt = mNow + 0.35 + random() * min(4.0, 0.6 + fullCrowd * 0.08)
                if chan == "GUILD" then
                    state.nextGuildBeacon = min(state.nextGuildBeacon or replyAt, replyAt)
                else
                    state.nextGroupBeacon = min(state.nextGroupBeacon or replyAt, replyAt)
                end
            end
        else
            -- Broadcast peer holds at least as much as we do (and another digest): volunteer to pull.
            suppressChannelTimer(chan, mNow - 45)
            local activeSrv, chosenSrv = pruneServingPeers(mNow, myDigest)
            if (myCount == 0 and peerCount > 0) or (peerCount - myCount >= Y.CATCHUP_DIFF) then
                state.catchUpUntil = state.catchUpUntil or (mNow + Y.CATCHUP_LEASE)
            end
            local inCU = (state.catchUpUntil ~= nil)
            if (not inCU or (activeSrv < Y.MAX_SERVING_PEERS and chosenSrv < Y.MAX_SERVING_PEERS)) and not state.slottedSync[sender] then
                local prob = (inCU and activeSrv == 0) and 1.0 or min(1.0, 1.8 / max(1, fullCrowd))
                if random() <= prob then
                    local delay = (inCU and activeSrv == 0) and (0.2 + random() * 0.8) or (0.6 + random() * min(10.0, 1.2 + fullCrowd * 0.12))
                    state.slottedSync[sender] = { dueAt = mNow + delay, digest = digest, chan = chan }
                end
            end
        end
        return
    end

    if tag == "S\t" then
        local sKind, digestF, shard, bfF, addr = string.match(line, "^S\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)\t?([^\t]*)$")
        local peerDigest, bfEnc = Wire.HexFromWire(digestF, 8), Wire.BloomFromWire(bfF)
        if not sKind or not peerDigest or not bfEnc then return end
        local viaGuild = (chan == "GUILD")
        if chan ~= "WHISPER" and chan ~= "BNET" then
            -- On a broadcast channel only the addressee answers (and only GUILD is used for this).
            if not viaGuild or addr ~= A.PlayerFullName() then
                Y.TouchPeer(sender, nil, chan, peerDigest, nil)
                return
            end
        else
            local uChan, uTarget = Y.PeerChannel(sender)
            Wire.DropServeTo(uChan, uTarget, shard)
            if guildSyncPreferred(sender, mNow) then viaGuild = true end
        end
        local sIdxS, sBitsS = string.match(shard, "^(%d+)%.(%d+)$")
        local sIdx, sBits = tonumber(sIdxS), tonumber(sBitsS)
        if not (sIdx and sBits and sBits >= 0 and sBits <= Store.BLOOM_MAX_BITS and sIdx < (2 ^ sBits)) then return end
        state.peerLastInboundAt[sender] = mNow
        Y.TouchPeer(sender, nil, chan, peerDigest, nil)
        state.slottedSync[sender] = nil
        local myDigest, myCount = Store.Digest()
        if peerDigest == myDigest then
            if state.servingPeers[sender] or state.catchUpChosen[sender] then clearCatchUp() end
            state.peerFollowUp[sender] = nil
            state.peerStalePair[sender] = nil
            return
        end
        local bf = Crypto.BloomDecode(bfEnc)
        if not bf then return end
        local missing, peerHasKey, _, commonDigest = Store.MissingForBloom(bf, Y.SYNC_BATCH_ITEMS, sIdx, sBits)
        local wantReplyA = (sKind == "Q" and commonDigest ~= peerDigest and A.DB().cfg.whisperSync)
        local pRec = A.RealmDB().peers[sender]
        local peerCnt = (pRec and pRec.envCount) or 0
        pruneServingPeers(mNow, myDigest)
        if (myCount == 0 and peerCnt > 0) or (peerCnt - myCount >= Y.CATCHUP_DIFF) then
            state.catchUpUntil = state.catchUpUntil or (mNow + Y.CATCHUP_LEASE)
        end
        local okSlot, retrySlotWait = true, nil
        if wantReplyA and state.catchUpUntil then
            okSlot, _, _, retrySlotWait = acquireServingSlot(sender, mNow, myDigest, true)
        end
        local needReplyA = wantReplyA and okSlot
        local frameBudget = needReplyA and (Y.SYNC_MAX_FRAMES - 1) or Y.SYNC_MAX_FRAMES
        local framesUsed, sentItems = 0, 0
        for i = 1, #missing do
            local used, capped = sendEnvelopeTo(sender, missing[i], peerHasKey, sentItems == 0, frameBudget - framesUsed, viaGuild, shard)
            if capped then break end
            framesUsed = framesUsed + used
            sentItems = sentItems + 1
        end
        -- Termination: only a request is answered with a summary, exactly once, and only if the requester may
        -- hold something we lack AND we have a free serving-peer slot.
        if needReplyA then
            local myBits = Store.BloomShardBits(0)
            local myMod = 2 ^ myBits
            local aIdx, aDiff = pickDiffShard(sender, peerDigest, myMod, sIdx % myMod, nil)
            state.peerShardCursor[sender] = (aIdx + 1) % myMod
            state.peerRxSinceSync[sender] = 0
            state.peerRxFramesSinceSync[sender] = 0
            local aKey = "SA_" .. sender .. ":" .. tostring(aIdx)
            local aChan, aTarget
            if viaGuild then aChan, aTarget = "GUILD", nil else aChan, aTarget = Y.PeerChannel(sender) end
            state.peerFollowUp[sender] = {
                dueAt = mNow + Y.SYNC_PEER_FOLLOWUP_SEC,
                peerDigest = peerDigest,
                lastShardIdx = aIdx,
                shardBits = myBits,
                shardsRemaining = max(0, aDiff - 1),
                qChan = aChan,
                qTarget = aTarget,
                qKey = aKey,
            }
            if viaGuild then
                Wire.Enqueue((Y.MakeSummary("A", aIdx, myBits, sender)), "GUILD", nil, Wire.PRI_LOW, aKey)
            else
                Wire.Enqueue((Y.MakeSummary("A", aIdx, myBits)), aChan, aTarget, Wire.PRI_LOW, aKey)
            end
        elseif wantReplyA and not okSlot and not state.peerFollowUp[sender] then
            state.peerFollowUp[sender] = {
                dueAt = mNow + (retrySlotWait or 8.0),
                peerDigest = peerDigest,
                deferred = true,
            }
        end
        if sentItems > 0 and type(iZeroth) == "table" and type(iZeroth.SetIsland) == "function" then
            pcall(iZeroth.SetIsland, "aznet", {
                app = "scrolls",
                payload = { mode = "mesh" },
                icon = "layers",
                text = format("Syncing %d items → %s", sentItems, A.ShortName(sender)),
                duration = 3.0,
            })
        end
        A.Emit("sync", sender, sentItems)
        return
    end

    if tag == "W\t" then
        local list, addr = string.match(line, "^W\t([^\t]*)\t?([^\t]*)$")
        if not list then return end
        local viaGuild = (chan == "GUILD")
        if viaGuild then
            -- Someone already asked for this cert on GUILD: its answer reaches us too.
            for id in gmatch(list, "[%w_%-]+") do Wire.CancelEcho("W" .. id, "GUILD") end
        end
        if chan ~= "WHISPER" and chan ~= "BNET" and (not viaGuild or addr ~= A.PlayerFullName()) then return end
        Y.TouchPeer(sender, nil, chan, nil, nil)
        local sent = 0
        for id in gmatch(list, "[%w_%-]+") do
            if sent >= 10 then break end
            if sub(id, 1, 2) ~= "K_" then        -- (certs are no longer requested or sent)
                local env = Store.RawEnvelope(id)
                if env then
                    sendEnvelopeTo(sender, env, nil, nil, nil, viaGuild)
                    sent = sent + 1
                end
            end
        end
        return
    end

    if tag == "K\t" then
        local cert = Wire.DecodeCert(line)
        if not cert then return end
        state.peerLastInboundAt[sender] = mNow
        if chan == "WHISPER" or chan == "BNET" or (chan == "GUILD" and state.peerFollowUp[sender]) then
            state.peerRxFramesSinceSync[sender] = (state.peerRxFramesSinceSync[sender] or 0) + 1
        end
        Y.TouchPeer(sender, sender == cert.author and cert.kid or nil, chan, nil, nil)
        if chan == "GUILD" or chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
            state.certSentAt[certChanKey(chan, nil, cert.kid)] = mNow
        end
        Wire.CancelEcho("K_" .. cert.kid, chan)
        Wire.CancelEcho("WK_" .. cert.kid, chan)
        notePeerCert(sender, cert.kid)
        local ok, why = Store.IngestCert(cert, sender)
        if ok then
            flushPendingForCert(cert.author, cert.kid)
        elseif why == "shadowed by direct key" then
            -- The key is refused for good: let the store put the parked envelopes into its negative cache
            -- (it now answers "rejected key" instead of "missing cert") instead of asking for the cert again.
            flushPendingForCert(cert.author, cert.kid)
        end
        return
    end

    if tag == "E\t" then
        local env = Wire.DecodeEnvelope(line)
        if not env then return end
        state.peerLastInboundAt[sender] = mNow
        if chan == "WHISPER" or chan == "BNET" or (chan == "GUILD" and state.peerFollowUp[sender]) then
            state.peerRxSinceSync[sender] = (state.peerRxSinceSync[sender] or 0) + 1
            state.peerRxFramesSinceSync[sender] = (state.peerRxFramesSinceSync[sender] or 0) + Wire.FrameCount(line, chan)
        end
        Y.TouchPeer(sender, sender == env.author and env.kid or nil, chan, nil, nil)
        local expectedId = Store.MakeEnvId(env.kind, env.author, env.kid, env.ts, env.wire)
        if chan == "GUILD" and state.pendingGuildRelay[expectedId] then
            state.pendingGuildRelay[expectedId] = nil
            state.pendingGuildRelayCount = max(0, state.pendingGuildRelayCount - 1)
        end
        Wire.CancelEcho(expectedId, chan)
        Wire.CancelEcho("W" .. expectedId, chan)

        -- The envelope carries its author's key: there is no cert to wait for or to request.
        local ok, reason = Store.IngestEnvelope(env, sender)
        if ok and type(reason) == "table" then
            local stored = reason
            if (chan == "WHISPER" or chan == "BNET" or chan == "GUILD") and state.servingPeers[sender] then
                state.servingPeers[sender].untilAt = mNow + Y.SERVING_PEER_LEASE
                if state.catchUpUntil then state.catchUpUntil = max(state.catchUpUntil, mNow + 30) end
                local pSrv = A.RealmDB().peers[sender]
                if pSrv and pSrv.digest and pSrv.digest == (Store.Digest()) then
                    clearCatchUp()
                end
            end
            -- Echo-cancelled guild relay for fresh unicast items (when we are NOT in newcomer backlog catch-up):
            -- one broadcast frame on GUILD replaces N unicast Bloom syncs across guildmates.
            if (chan == "WHISPER" or chan == "BNET") and not state.catchUpUntil and isInGuild()
                and (A.Now() - (stored.ts or 0) <= Y.GUILD_RELAY_MAX_AGE)
                and state.pendingGuildRelayCount < 24 and not state.pendingGuildRelay[stored.id] then
                local gSpan = min(10.0, 1.5 + crowdSize("GUILD", mNow) * 0.08)
                state.pendingGuildRelay[stored.id] = {
                    env = stored,
                    dueAt = mNow + 0.25 + random() * gSpan,
                }
                state.pendingGuildRelayCount = state.pendingGuildRelayCount + 1
            end
            -- Scoped cross-bridge relay: ONLY nudge bridges OTHER than the broadcast channel it arrived on,
            -- and ONLY when we actually hold a cross-bridge link (e.g., BNet / non-guild friend / Guild)!
            local hasBridge = isInGuild() or (A.DB().cfg.friendBridge and (next(stateBNet.byPeer) ~= nil or #Y.ScanCharFriends() > 0))
            if hasBridge and not state.dirtyBridgeAt then
                local wait = (stored.kind == "V") and jitter(5.0, 4.0) or jitter(2.5, 2.5)
                state.dirtyBridgeAt = max(mNow + wait, state.lastDirtySent + 12.0)
                state.dirtyFromChan = chan
            end
            local sfu = state.peerFollowUp[sender]
            local walkingShards = sfu and not sfu.deferred and (sfu.shardsRemaining or 0) > 0
            if not walkingShards and stored.kind == "R" and stored.data and stored.data.root and not Store.RawEnvelope(stored.data.root) then
                Y.RequestMissing(sender, { stored.data.root }, chan == "GUILD")
            end
        end
        return
    end
end

Wire.SetHandler(handlePayload)

-------------------------------------------------------------------------------
--  Periodic Heartbeat (Trickle Beacons, Slotted Sync Drain, Bootstrap Probes)
-------------------------------------------------------------------------------
function Y.Tick(mNow)
    if not A.DB().cfg.enabled or A.InLockdown() then return end
    mNow = mNow or A.MonoTime()
    Wire.PruneReassembly(mNow)

    if not state.nextGuildBeacon then state.nextGuildBeacon = mNow + jitter(4.0, 18.0) end
    if not state.nextGroupBeacon then state.nextGroupBeacon = mNow + jitter(5.0, 15.0) end
    if not state.nextFriendsBeacon then state.nextFriendsBeacon = mNow + jitter(3.0, 12.0) end

    -- Drain slotted responder elections (max 2 sync initiations per tick!)
    local myDigest, myCount = Store.Digest()
    local rdb = A.RealmDB()
    local now = A.Now()
    local firedSlots = 0
    for peerName, slot in pairs(state.slottedSync) do
        if mNow >= slot.dueAt then
            state.slottedSync[peerName] = nil
            local p = rdb.peers[peerName]
            if (not p or p.digest ~= myDigest) and firedSlots < 2 then
                if Y.SendSyncSummary(peerName, slot.digest) then
                    firedSlots = firedSlots + 1
                end
            end
        end
    end

    -- Requester-driven pagination follow-up: only when the responder hit the per-S batch cap (so more pages remain
    -- in our direction) and its in-flight stream has paused. Live gossip changes are left to normal beacons + 30s floor.
    local firedFollowUps = 0
    for peerName, fu in pairs(state.peerFollowUp) do
        if mNow >= fu.dueAt then
            local p = rdb.peers[peerName]
            local rxCount = state.peerRxSinceSync[peerName] or 0
            local rxFrames = state.peerRxFramesSinceSync[peerName] or 0
            local hitBatchCap = (rxCount >= Y.SYNC_BATCH_ITEMS or rxFrames >= (Y.SYNC_MAX_FRAMES - 2))
            if not p or (p.offlineUntil and p.offlineUntil > now) or (p.digest and p.digest == myDigest) then
                state.peerFollowUp[peerName] = nil
            elseif fu.qKey and Wire.HasQueued(fu.qChan, fu.qTarget, fu.qKey) then
                -- Previous S summary has not left our outbound queue yet: wait instead of phantom-walking shards.
                fu.dueAt = mNow + 2.0
            elseif hitBatchCap then
                if firedFollowUps < 2 then
                    state.peerFollowUp[peerName] = nil
                    -- Stay on the same shard if it truncated, so we drain it before moving on.
                    if Y.SendSyncSummary(peerName, p.digest or fu.peerDigest, {
                        followUp = true,
                        shardIdx = fu.lastShardIdx,
                        minShardBits = fu.shardBits,
                        shardsRemaining = fu.shardsRemaining,
                        sameShard = true,
                    }) then
                        firedFollowUps = firedFollowUps + 1
                    end
                end
            elseif not fu.deferred and (fu.shardsRemaining or 0) > 0 and mNow - (state.peerLastInboundAt[peerName] or -999) >= 1.5 then
                if firedFollowUps < 2 then
                    state.peerFollowUp[peerName] = nil
                    if Y.SendSyncSummary(peerName, p.digest or fu.peerDigest, {
                        followUp = true,
                        minShardBits = fu.shardBits,
                        shardsRemaining = fu.shardsRemaining - 1,
                    }) then
                        firedFollowUps = firedFollowUps + 1
                    end
                end
            elseif fu.deferred and (p.envCount or 0) + 4 >= myCount then
                if firedFollowUps < 2 then
                    state.peerFollowUp[peerName] = nil
                    if Y.SendSyncSummary(peerName, p.digest or fu.peerDigest) then
                        firedFollowUps = firedFollowUps + 1
                    end
                end
            elseif not fu.deferred and mNow - (state.peerLastInboundAt[peerName] or -999) < 2.0 then
                fu.dueAt = mNow + 2.0
            else
                state.peerFollowUp[peerName] = nil
            end
        end
    end

    -- Drain jittered echo-cancelled guild relays (at most 2 envelopes per tick so GUILD never bursts).
    if isInGuild() and state.pendingGuildRelayCount > 0 then
        local relayed = 0
        for envId, item in pairs(state.pendingGuildRelay) do
            if mNow >= item.dueAt then
                state.pendingGuildRelay[envId] = nil
                state.pendingGuildRelayCount = max(0, state.pendingGuildRelayCount - 1)
                local e = item.env
                if e then
                    Wire.Enqueue(Wire.EncodeEnvelope(e), "GUILD", nil, Wire.PRI_LOW, e.id)
                end
                relayed = relayed + 1
                if relayed >= 2 then break end
            end
        end
    end

    if isInGuild() and mNow >= state.nextGuildBeacon then
        local gCrowd = crowdSize("GUILD", mNow)
        state.nextGuildBeacon = mNow + jitter(Y.BEACON_GUILD_SEC, min(180, gCrowd * 2.5))
        Wire.Enqueue(Y.MakeBeacon(), "GUILD", nil, Wire.PRI_LOW, "BEACON")
    end

    local grp = activeGroupChannel()
    if grp and mNow >= state.nextGroupBeacon then
        state.nextGroupBeacon = mNow + jitter(Y.BEACON_GUILD_SEC, 30)
        Wire.Enqueue(Y.MakeBeacon(), grp, nil, Wire.PRI_LOW, "BEACON")
    end

    if A.DB().cfg.friendBridge and mNow >= state.nextFriendsBeacon then
        state.nextFriendsBeacon = mNow + jitter(Y.BEACON_FRIENDS_SEC, 60)
        Y.BeaconFriends(2)
    end

    -- Scoped Cross-Bridge Relay: forward new state only onto OTHER pipes (with probabilistic election if arriving from a broadcast channel)
    if state.dirtyBridgeAt and mNow >= state.dirtyBridgeAt then
        local fromChan = state.dirtyFromChan
        state.dirtyBridgeAt = nil
        state.dirtyFromChan = nil
        state.lastDirtySent = mNow
        local b = Y.MakeBeacon()
        -- If envelope arrived from unicast (WHISPER / BNET), 1 player holds it -> tell GUILD (if not suppressed)!
        if (fromChan == "WHISPER" or fromChan == "BNET") and isInGuild() then
            Wire.Enqueue(b, "GUILD", nil, Wire.PRI_LOW, "BEACON")
            state.nextGuildBeacon = mNow + jitter(Y.BEACON_GUILD_SEC, 45)
        end
        -- Nudge up to 1 BNet + 1 non-guild Character Friend to bridge across guilds/factions
        if fromChan == "WHISPER" or fromChan == "BNET" or random() <= min(1.0, 3.0 / crowdSize(fromChan or "GUILD", mNow)) then
            Y.BeaconFriends(1)
        end
    end

    -- Lonely-node bootstrap probe
    if A.DB().cfg.whisperSync and mNow - state.lastWhisperProbe >= 120 then
        state.lastWhisperProbe = mNow
        local known = A.RealmDB().peers
        for name in pairs(state.peerCerts) do
            if not known[name] then state.peerCerts[name] = nil end
        end
        local peers = Y.Peers()
        local anyOnline = peers[1] and peers[1].online
        if not anyOnline then
            local now = A.Now()
            for name, p in pairs(A.RealmDB().peers) do
                if (not p.offlineUntil or p.offlineUntil <= now) and now - (p.lastSeen or 0) <= 6 * 3600 then
                    Wire.Enqueue(Y.MakeBeacon(), "WHISPER", name, Wire.PRI_LOW, "PROBE_" .. name)
                    break
                end
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Public Top-Level SDK (`AzNet.*`)
-------------------------------------------------------------------------------
function A.Identity()
    local id = Store.EnsureIdentity()
    return { author = id.author, shortAuthor = A.ShortName(id.author), kid = id.kid, pub = id.pub }
end

function A.PublishPost(opts)
    if type(opts) ~= "table" then return nil, "options table required" end
    local env, err = Store.CreateSigned("P", opts)
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH)
    Wire.Flush()
    return Store.GetPost(env.id)
end

function A.PublishReply(opts)
    if type(opts) ~= "table" or not opts.root then return nil, "root id required" end
    local env, err = Store.CreateSigned("R", opts)
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH)
    Wire.Flush()
    return env
end

function A.Vote(targetId, val)
    if type(targetId) ~= "string" or targetId == "" then return nil, "target id required" end
    local env, err = Store.CreateSigned("V", { target = targetId, val = val })
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH)
    Wire.Flush()
    return Store.GetScore(targetId)
end

function A.Delete(targetId)
    if type(targetId) ~= "string" or targetId == "" then return nil, "target id required" end
    local target = Store.RawEnvelope(targetId)
    local id = Store.EnsureIdentity()
    if target and (target.author ~= id.author or target.kid ~= id.kid) then
        return nil, "only the author can delete this post"
    end
    local env, err = Store.CreateSigned("D", { target = targetId })
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH)
    Wire.Flush()
    return true
end

A.QueryPosts = Store.QueryPosts
A.GetPost = Store.GetPost
A.GetThread = Store.GetThread
A.GetScore = Store.GetScore
A.ListBoards = Store.ListBoards
A.Mute = Store.Mute
A.IsMuted = Store.IsMuted
A.MutedList = Store.MutedList
A.Follow = Store.Follow
A.IsFollowing = Store.IsFollowing
A.Peers = Y.Peers
A.SyncNow = Y.SyncNow

function A.Stats()
    local digest, envCount = Store.Digest()
    local peers = Y.Peers()
    local online = 0
    for i = 1, #peers do if peers[i].online then online = online + 1 end end
    local certCount = 0
    for _ in pairs(A.RealmDB().certs) do certCount = certCount + 1 end
    local id = A.Identity()
    return {
        enabled = A.DB().cfg.enabled,
        author = id.author,
        kid = id.kid,
        digest = digest,
        envelopes = envCount,
        certs = certCount,
        peersKnown = #peers,
        peersOnline = online,
        queueDepth = Wire.QueueDepth(),
        framesSent = Wire.stats.framesSent,
        bytesSent = Wire.stats.bytesSent,
        framesRecv = Wire.stats.framesRecv,
        bytesRecv = Wire.stats.bytesRecv,
        rejectedSig = Store.stats.rejectedSig,
        rejectedPoW = Store.stats.rejectedPoW,
        suppressedEcho = Wire.stats.suppressedEcho,
    }
end

-------------------------------------------------------------------------------
--  Frame Driver & Slash Commands
-------------------------------------------------------------------------------
_G["SLASH_AZNET1"] = "/aznet"
SlashCmdList = SlashCmdList or {}
SlashCmdList.AZNET = function(msg)
    msg = string.lower(string.gsub(msg or "", "^%s*(.-)%s*$", "%1"))
    if msg == "sync" then
        Y.SyncNow()
        Wire.Flush()
        A.Print("mesh sync triggered.")
    elseif msg == "gc" then
        Store.GarbageCollect()
        A.Print("storage garbage collection complete.")
    elseif msg == "peers" then
        local peers = Y.Peers()
        if #peers == 0 then A.Print("no mesh peers discovered yet.") return end
        for i = 1, min(10, #peers) do
            local p = peers[i]
            A.Print(format("%s [%s] %s · %s", p.name, p.kid or "?", p.online and "|cff5dcaa5online|r" or "offline", p.chan))
        end
    elseif msg == "off" or msg == "on" then
        A.DB().cfg.enabled = (msg == "on")
        A.Print("mesh networking " .. (A.DB().cfg.enabled and "enabled." or "paused."))
    else
        local s = A.Stats()
        A.Print(format("id %s@%s · %d items (%d certs) · %d/%d peers online · tx %dB rx %dB",
            A.ShortName(s.author), s.kid, s.envelopes, s.certs, s.peersOnline, s.peersKnown, s.bytesSent, s.bytesRecv))
    end
end

local driver = CreateFrame and CreateFrame("Frame")
if driver then
    local flushAcc, tickAcc = 0, 0
    driver:SetScript("OnUpdate", function(_, dt)
        dt = type(dt) == "number" and dt or 0
        flushAcc = flushAcc + dt
        if flushAcc >= 0.10 then
            flushAcc = 0
            Wire.Flush()
        end
        tickAcc = tickAcc + dt
        if tickAcc >= 2.0 then
            tickAcc = 0
            Y.Tick()
        end
    end)
    driver:RegisterEvent("PLAYER_LOGIN")
    driver:RegisterEvent("CHAT_MSG_ADDON")
    pcall(driver.RegisterEvent, driver, "BN_CHAT_MSG_ADDON")
    pcall(driver.RegisterEvent, driver, "BN_FRIEND_ACCOUNT_ONLINE")
    pcall(driver.RegisterEvent, driver, "FRIENDLIST_UPDATE")
    pcall(driver.RegisterEvent, driver, "GROUP_ROSTER_UPDATE")
    driver:SetScript("OnEvent", function(_, event, a1, a2, a3, a4)
        if event == "PLAYER_LOGIN" then
            A.DB()
            Store.EnsureIdentity()
            Store.RebuildIndex()
            initWhisperFilter()
            if C_ChatInfo and type(C_ChatInfo.RegisterAddonMessagePrefix) == "function" then
                pcall(C_ChatInfo.RegisterAddonMessagePrefix, A.PREFIX)
            end
            if C_FriendList and type(C_FriendList.ShowFriends) == "function" then
                pcall(C_FriendList.ShowFriends)
            end
            local mNow = A.MonoTime()
            state.nextGuildBeacon = mNow + jitter(4.0, 16.0)
            state.nextFriendsBeacon = mNow + jitter(3.0, 10.0)
        elseif event == "CHAT_MSG_ADDON" then
            Wire.ReceiveFrame(a1, a2, a3, a4)
        elseif event == "BN_CHAT_MSG_ADDON" then
            if A.IsSecret(a1) or A.IsSecret(a4) then return end
            local fullSender = Y.ResolveBNetSender(a4)
            if fullSender then
                Wire.ReceiveFrame(a1, a2, "BNET", fullSender)
            end
        elseif event == "BN_FRIEND_ACCOUNT_ONLINE" or event == "FRIENDLIST_UPDATE" then
            state.nextFriendsBeacon = min(state.nextFriendsBeacon or 9e9, A.MonoTime() + jitter(2.0, 4.0))
        elseif event == "GROUP_ROSTER_UPDATE" then
            state.nextGroupBeacon = min(state.nextGroupBeacon or 9e9, A.MonoTime() + jitter(3.0, 6.0))
        end
    end)
end
