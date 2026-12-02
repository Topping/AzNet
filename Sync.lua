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
Y.PEER_ONLINE_TTL = 1800
Y.MAX_PEERS = (A.LIMITS and A.LIMITS.MAX_PEERS) or 120
Y.GUILD_RELAY_MAX_AGE = 480    -- off-guild unicast items relayed onto GUILD up to 8 min so multi-hop bridges propagate
Y.VOTE_DEBOUNCE_SEC = 1.5
Y.EPHEMERAL_COALESCE_SEC = 1.0
Y.MAX_EPHEMERAL_LEN = 180
Y.MAX_EPHEMERAL_PENDING = 32
Y.MAX_EPHEMERAL_CACHE = 128

local ready = false
local readyQueue = {}

local state = {
    nextGuildBeacon = nil,
    nextGroupBeacon = nil,
    nextFriendsBeacon = nil,
    guildBeaconInt = nil,
    guildIntAt = 0,
    groupBeaconInt = nil,
    groupIntAt = 0,
    loginWallAt = 0,
    peerSeenMono = {},
    lastRxAt = nil,
    lastWhisperProbe = -999,
    probeInt = nil,
    dirtyBridgeAt = nil,
    dirtyFromChan = nil,
    dirtyFromPeer = nil,
    dirtyGuildRelayed = false,
    dirtyNeedsGuild = false,
    dirtyHasUni = false,
    dirtySingleEnv = nil,
    dirtyPrevDigest = nil,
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
    peerBeaconSentAt = {},    -- peer -> monoTime of last unicast beacon sent to peer
    peerBuckets = {},         -- peer -> { digest = str, b = decodedBuckets } from latest B frame
    peerExactDigest = {},     -- peer -> last peerDigest we already answered with 0-RTT exact envelopes
    servingPeers = {},        -- peer -> { startedAt, untilAt }: active peers currently serving us
    catchUpChosen = {},       -- peer -> true: peers chosen during the active newcomer catch-up window
    catchUpUntil = nil,       -- monoTime until which newcomer catch-up mode stays latched (cleared on sync)
    catchUpMax = nil,         -- hard ceiling (90s from start) so a slow/combat server cannot lock out fresh peers forever
    pendingGuildRelay = {},   -- envId -> { env = stored, dueAt = monoTime }: jittered echo-cancelled guild relay
    pendingGuildRelayCount = 0,
    certSentAt = {},          -- destKey -> monoTime (avoids redundant K cert spam)
    peerCerts = {},           -- peer -> { n, kids = { [kid] = true } }: certs the peer demonstrably holds
    chanPeers = {             -- chan -> { [peer] = lastMonoAt } for live crowd-size estimation!
        GUILD = {}, PARTY = {}, RAID = {}, INSTANCE_CHAT = {},
    },
    guildSessionPeers = {},   -- peer -> true once heard on GUILD during this login session (never expires at 300s!)
    unpProbesSent = 0,        -- unconfirmed friend probes sent while already guild-connected / bridged this session
    slottedSync = {},         -- targetPeer -> { dueAt, digest, chan }
    pendingWhispers = {},     -- shortName -> monoTime (for suppressing ERR_CHAT_PLAYER_NOT_FOUND_S)
    pendingCertQueue = {},    -- author..":"..kid -> { env, ... }
    syncSaltSeq = 0,
    friendCursor = 0,
    overflowCursor = 0,
    friendBeacon = {},        -- friend -> { at = wall time of our last beacon, miss = n, nextAt = monoTime }
    peerLastSQ0At = {},       -- peer -> monoTime of last S\tQ 0.0 handled
    pendingVoteOut = {},      -- slotId -> { env = env, prevDigest = str, dueAt = monoTime }
    lastVoteSentAt = {},      -- slotId -> monoTime of last vote outbound enqueue
    itemFrom = {},            -- envId -> sender who delivered it ("self" for own broadcasts)
    itemFromRing = {},        -- bounded FIFO ring of envIds for itemFrom eviction
    itemFromRingPos = 0,
    ephemPending = {},        -- scope -> { [app.."\t"..key] = { app, key, entry, dueAt } }
    ephemPendingCount = 0,
    ephemLastSentAt = {},     -- scope.."\t"..app -> { at = monoTime, piggyAt = monoTime }
    ephemLastSentCount = 0,
    ephemSeq = 0,
    ephemSeenSeq = {},        -- sender.."\t"..seq -> monoTime
    ephemSeenSeqCount = 0,
    ephemIn = {},             -- sender.."\t"..app.."\t"..key -> { at, tokens, exp, senderApp }
    ephemInCount = 0,
    ephemInAppKeys = {},      -- sender.."\t"..app -> active live key count (<= 8)
    peerGuildDigest = {},     -- guildPeer -> latest guild-scope digest heard on GUILD
    peerGuildSyncAt = {},     -- guildPeer -> monoTime of last guild-scope S\tQ sent
    peerLastGSQAt = {},       -- guildPeer -> { at, tokens } rate limit on inbound G\tS\tQ
    peerInterest = {},        -- peer -> { [app] = true } advertised app interest set
    peerInterestCount = 0,
    peerIsV1 = {},            -- peer -> true when peer announced legacy v1 beacon (ver == 1)
    guildPeerFeat = {},       -- guildPeer -> feature word announced on GUILD
    peerHoldsMyKey = {},      -- peer -> true when peer confirmed holdKey in v2 BEACON
    peerSentFeat = {},        -- peer -> feature word last sent in full v2 BEACON
    peerParts = {},           -- peer -> { digest, parts } D1 realm (scope, app) partition digests
    peerPartsCount = 0,
    peerGuildParts = {},      -- guildPeer -> { digest, parts } D1 guild (scope, app) partition digests
    pendingSummaryMeta = {},  -- dedupKey -> { targetPeer, peerDigest, allowExcl, salt, guildEpoch }
    pendingSummaryMetaCount = 0,
    guildHasV1Peer = false,
    guildEpoch = 0,
    guildGsqTries = {},       -- target..":"..gDig -> count
    guildV2BeaconSeq = 0,
    guildLastOnlineCnt = 0,
    guildOnlineFull = nil,
    guildOnlineCount = 0,
    slottedGuildSync = nil,   -- { target, gDig, sIdx, sBits, dueAt }
    nextGuildScopeBeacon = nil,
    lastGuildScopeAnnounceAt = -999,
    guildAnnouncedPeers = {}, -- sender -> true once G\tB was triggered for them this guild session
    friendEnvSent = {},       -- friendName -> { n = 0, ids = { [itemKey] = true } }
    hadGroup = false,
    lastGroupChan = nil,
}

local ITEM_FROM_CAP = (A.LIMITS and A.LIMITS.KID_CACHE_MAX) or 2000
local function noteItemFrom(envId, sender)
    if not envId or not sender then return end
    if state.itemFrom[envId] == nil then
        state.itemFromRingPos = (state.itemFromRingPos % ITEM_FROM_CAP) + 1
        local evicted = state.itemFromRing[state.itemFromRingPos]
        if evicted then state.itemFrom[evicted] = nil end
        state.itemFromRing[state.itemFromRingPos] = envId
    end
    state.itemFrom[envId] = sender
end

local function jitter(base, spread)
    return base + random() * (spread or (base * 0.5))
end

local function noteChanCrowd(chan, sender, mNow)
    local bucket = state.chanPeers[chan]
    if not bucket or not sender then return 1 end
    bucket[sender] = mNow
    if chan == "GUILD" then state.guildSessionPeers[sender] = true end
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
    for k, p in pairs(rdb.peers) do
        local onThisChan = (p.chan == chan) or (chan == "GUILD" and state.guildSessionPeers[k])
        if onThisChan and (not p.offlineUntil or p.offlineUntil <= now) and (now - (p.lastSeen or 0) <= Y.PEER_ONLINE_TTL) then
            knownOnChan = knownOnChan + 1
        end
    end
    return max(1, n, knownOnChan)
end

-- Active-server lease: caps how many distinct peers may serve a newcomer during its catch-up window.
local function clearCatchUp()
    state.catchUpUntil = nil
    state.catchUpMax = nil
    state.servingPeers = {}
    state.catchUpChosen = {}
end

local function latchCatchUp(mNow)
    if not state.catchUpUntil then
        state.catchUpUntil = mNow + Y.CATCHUP_LEASE
        state.catchUpMax = mNow + 90
    end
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
        local lastIn = max(state.peerLastInboundAt[name] or -1e9, rec.startedAt or -1e9, rec.lastHandledAt or -1e9)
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
        -- Give the primary server a 6 s head start on modest catch-ups so small backlogs finish from 1 peer; for
        -- deep backlogs (>= 40 missing items), allow both servers to stream disjoint shards in parallel immediately.
        local myCnt = select(2, Store.Digest())
        local p = A.RealmDB().peers[peerName]
        local pCnt = (p and p.envCount) or 0
        if pCnt - myCnt < 40 then
            for sName, rec in pairs(state.servingPeers) do
                local startedAgo = (rec.startedAt and (mNow - rec.startedAt)) or 999
                local recentRx = mNow - (state.peerLastInboundAt[sName] or -999)
                if startedAgo < 6.0 or recentRx < 4.0 then
                    return false, nil, activeN, 6.0
                end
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

local function noteInboundAt(sender, at, handledAt)
    if at > (state.peerLastInboundAt[sender] or -1e9) then
        state.peerLastInboundAt[sender] = at
    end
    local rec = state.servingPeers[sender]
    if rec and handledAt and handledAt > (rec.lastHandledAt or -1e9) then
        rec.lastHandledAt = handledAt
    end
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
    if A.IsSecret(ga) or type(ga) ~= "table" then return end
    if A.IsSecret(ga.gameAccountID) or A.IsSecret(ga.characterName)
        or A.IsSecret(ga.isOnline) or A.IsSecret(ga.clientProgram) then
        return
    end
    local wowProg = (not A.IsSecret(BNET_CLIENT_WOW) and type(BNET_CLIENT_WOW) == "string" and BNET_CLIENT_WOW) or "WoW"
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
        if okF and type(info) == "table"
            and not A.IsSecret(info.connected) and not A.IsSecret(info.mobile) and not A.IsSecret(info.name)
            and info.connected == true and not info.mobile and type(info.name) == "string" then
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
local function refreshGuildOnline(mNow)
    if type(GetNumGuildMembers) ~= "function" or type(GetGuildRosterInfo) ~= "function" then
        state.guildOnlineFull = nil
        state.guildOnlineCount = 0
        return nil
    end
    mNow = mNow or A.MonoTime()
    if state.guildOnlineAt ~= mNow then
        local g, fullSet, cnt = {}, {}, 0
        local me = A.PlayerFullName()
        local okN, total = pcall(GetNumGuildMembers)
        total = (okN and A.Num(total)) or 0
        for i = 1, min(500, total) do
            local okM, name, _, _, _, _, _, _, _, online = pcall(GetGuildRosterInfo, i)
            if okM and not A.IsSecret(online) and online and not A.IsSecret(name) and type(name) == "string" then
                local full = A.NormalizeAuthor(name)
                if full then
                    g[full] = true
                    g[A.ShortName(full)] = true
                    if full ~= me and not fullSet[full] then
                        fullSet[full] = true
                        cnt = cnt + 1
                    end
                end
            end
        end
        state.guildOnline = g
        state.guildOnlineFull = fullSet
        state.guildOnlineCount = cnt
        state.guildOnlineAt = mNow
    end
    return state.guildOnline
end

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
        if ok and type(info) == "table"
            and not A.IsSecret(info.connected) and not A.IsSecret(info.mobile) and not A.IsSecret(info.name)
            and info.connected == true and not info.mobile then
            return true
        end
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
    local gOn = refreshGuildOnline()
    if gOn then
        checked = true
        if gOn[target] or gOn[short] then return true end
    end
    return not checked
end
Wire.SetReachable(whisperReachable)
Y.WhisperReachable = whisperReachable

function Y.EnqueueToPeer(peerName, payload, priority, dedupKey, serve, meta)
    local chan, target = Y.PeerChannel(peerName)
    return Wire.Enqueue(payload, chan, target, priority, dedupKey, serve, meta)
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
    if not A.IsSecret(ERR_CHAT_PLAYER_NOT_FOUND_S) and type(ERR_CHAT_PLAYER_NOT_FOUND_S) == "string" then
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
local function peerSnapshot(p, now, myDigest)
    local online = (not p.offlineUntil or p.offlineUntil <= now) and (now - (p.lastSeen or 0) <= Y.PEER_ONLINE_TTL)
    local rawTrust = p.kid and Store.AuthorTrust(p.name, p.kid) or -1
    local trust = max(0, rawTrust)
    return {
        name = p.name,
        shortName = A.ShortName(p.name),
        kid = p.kid,
        chan = p.chan or "?",
        lastSeen = p.lastSeen or 0,
        online = online,
        trust = trust,
        verified = trust >= Store.TRUST_WITNESSED,
        envCount = p.envCount or 0,
        inSync = (p.digest ~= nil and p.digest == myDigest),
    }
end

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
    if digest and p.digest ~= digest and count == nil and p.envCount == 0 and digest ~= "0000000000000000" then
        p.envCount = nil
    end
    p.kid = kid or p.kid
    p.chan = chan or p.chan
    p.digest = digest or p.digest
    p.envCount = count or p.envCount
    p.lastSeen = now
    p.offlineUntil = nil
    state.peerSeenMono[fullAuthor] = A.MonoTime()
    if isNew then
        A.Emit("peer", peerSnapshot(p, now, Store.Digest()))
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
            state.friendEnvSent[k] = nil
        end
    end
end

function Y.Peers()
    if not ready then return {} end
    local rdb = A.RealmDB()
    local now = A.Now()
    local myDigest = Store.Digest()
    local out = {}
    for _, p in pairs(rdb.peers) do
        out[#out + 1] = peerSnapshot(p, now, myDigest)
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
Y.ALLOW_GUILD_V2_UPGRADE = true

function Y.MakeBeacon(forLegacyV1, featWord)
    local id = Store.EnsureIdentity()
    local digest, count
    if forLegacyV1 == true and Store.V1Digest then
        digest, count = Store.V1Digest()
    else
        digest, count = Store.Digest()
    end
    local verPrefix = (A.Num(featWord) and featWord >= 1) and tostring(floor(featWord)) or tostring(A.VERSION)
    -- Protocol/feature word and scope tag share one field ("1N1" or "11N1")
    -- kid, digest, pub and 24-byte 8-bucket vector travel raw (Wire.Esc)
    return concat({ "B", verPrefix .. A.ScopeTag(), Wire.B64ToWire(id.kid), Wire.HexToWire(digest), tostring(count),
        "A", Wire.B64ToWire(id.pub), Wire.Esc(Store.EncodeBuckets()) }, "\t")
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

local function isGroupChan(chan)
    return chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT"
end

-- Dual-stack link capability resolver:
--   * Explicit SetChannelV2 override wins (for direct Wire tests).
--   * Point-to-point (WHISPER / BNET): uses target peer's negotiated feature word (conservative v1 until heard).
--   * Broadcast GUILD: when ALLOW_GUILD_V2_UPGRADE is enabled (pre-release default), uses v2 by default unless a v1
--     peer has spoken or is known on the guild roster (in which case guildHasV1Peer / peerIsV1 immediately falls back
--     to conservative v1); when active guild peers have spoken, intersects their advertised features via FeatOfAudience.
local function resolveLinkFeat(chatType, target)
    local explicit = Wire.GetChannelV2(chatType)
    if explicit and explicit ~= Wire.FEAT_LEGACY then
        return explicit
    end
    if chatType == "WHISPER" or chatType == "BNET" then
        local peerName = (chatType == "BNET") and Y.ResolveBNetSender(target)
            or (type(target) == "string" and A.NormalizeAuthor(target) or nil)
        if not peerName or state.peerIsV1[peerName] then
            return Wire.FEAT_LEGACY
        end
        return Wire.GetPeerFeatures(peerName)
    end
    if chatType == "GUILD" and Y.ALLOW_GUILD_V2_UPGRADE == true and isInGuild() then
        if state.guildHasV1Peer == true then
            return Wire.FEAT_LEGACY
        end
        refreshGuildOnline()
        local fullSet = state.guildOnlineFull
        for p in pairs(state.peerIsV1) do
            if state.guildSessionPeers[p] or (fullSet and fullSet[p]) then
                return Wire.FEAT_LEGACY
            end
        end
        local feats = {}
        for member, fw in pairs(state.guildPeerFeat) do
            if state.peerIsV1[member] or not Wire.HasFeat(fw, Wire.FEAT_V2) then
                return Wire.FEAT_LEGACY
            end
            feats[#feats + 1] = fw
        end
        if #feats == 0 then return Wire.LocalFeatures() end
        return Wire.FeatOfAudience(feats)
    end
    return Wire.FEAT_LEGACY
end
Wire.SetLinkResolver(resolveLinkFeat)
Y.ResolveLinkFeatures = resolveLinkFeat

local function rememberSummaryMeta(qKey, info)
    if type(qKey) ~= "string" or qKey == "" then return end
    if info == nil then
        if state.pendingSummaryMeta[qKey] ~= nil then
            state.pendingSummaryMeta[qKey] = nil
            state.pendingSummaryMetaCount = max(0, (state.pendingSummaryMetaCount or 1) - 1)
        end
        return
    end
    if state.pendingSummaryMeta[qKey] == nil then
        if (state.pendingSummaryMetaCount or 0) >= 256 then
            local dropK = next(state.pendingSummaryMeta)
            if dropK ~= nil then
                state.pendingSummaryMeta[dropK] = nil
                state.pendingSummaryMetaCount = max(0, state.pendingSummaryMetaCount - 1)
            end
        end
        state.pendingSummaryMetaCount = (state.pendingSummaryMetaCount or 0) + 1
    end
    state.pendingSummaryMeta[qKey] = info
end

local function rememberPeerParts(tbl, countField, peer, digest, parts)
    if not peer then return end
    if not parts or not digest then
        if tbl[peer] ~= nil then
            tbl[peer] = nil
            if countField then state[countField] = max(0, (state[countField] or 1) - 1) end
        end
        return
    end
    if tbl[peer] == nil and countField then
        if (state[countField] or 0) >= 256 then
            local dropK = next(tbl)
            if dropK ~= nil then
                tbl[dropK] = nil
                state[countField] = max(0, state[countField] - 1)
            end
        end
        state[countField] = (state[countField] or 0) + 1
    end
    tbl[peer] = { digest = digest, parts = parts }
end

local function matchingExclParts(peerName, scope, peerDigest)
    if not peerName or not peerDigest or not Store.PartitionDigests then return nil end
    local src = (scope == "guild") and state.peerGuildParts[peerName] or state.peerParts[peerName]
    if not src or src.digest ~= peerDigest or type(src.parts) ~= "table" or type(src.parts.byTag) ~= "table" then
        return nil
    end
    local myP = Store.PartitionDigests(scope)
    if (src.parts.restFp or 0) ~= 0 or (myP.restFp or 0) ~= 0 then return nil end
    local hasDiff = false
    for tag, myEntry in pairs(myP.byTag) do
        if src.parts.byTag[tag] ~= myEntry.fp then hasDiff = true; break end
    end
    if not hasDiff then
        for tag, peerFp in pairs(src.parts.byTag) do
            local myEntry = myP.byTag[tag]
            if not myEntry or myEntry.fp ~= peerFp then hasDiff = true; break end
        end
    end
    if not hasDiff then return nil end
    local excl, nExcl = {}, 0
    for tag, myEntry in pairs(myP.byTag) do
        if tag >= 1 and myEntry.apps and #myEntry.apps == 1 and (myEntry.cnt or 0) >= 3 and myEntry.fp and myEntry.fp > 0 then
            if src.parts.byTag[tag] == myEntry.fp then
                excl[tag] = myEntry.fp
                nExcl = nExcl + 1
                if nExcl >= 8 then break end
            end
        end
    end
    return nExcl > 0 and excl or nil
end

local function verifySummaryExcl(scope, s)
    if not s or type(s.exclParts) ~= "table" then
        if s and type(s.excludeTags) == "table" then return s.excludeTags, false end
        return nil, false
    end
    local myP = Store.PartitionDigests and Store.PartitionDigests(scope) or nil
    local byTag = myP and myP.byTag or nil
    local myRest = myP and (myP.restFp or 0) or 0
    local skipTags, staleExcl = {}, false
    for tag, reqFp in pairs(s.exclParts) do
        skipTags[tag] = true
        local myE = (myRest == 0 and byTag) and byTag[tag] or nil
        if not (myE and myE.apps and #myE.apps == 1 and reqFp > 0 and myE.fp == reqFp) then
            staleExcl = true
        end
    end
    return skipTags, staleExcl
end

local function buildV2BeaconForCtx(ctx, peerHint)
    local chatType = ctx and ctx.chatType or nil
    local target = ctx and ctx.target or nil
    local id = Store.EnsureIdentity()
    local digest, count = Store.Digest()
    local bSum, bCnt = Store.BucketsTable()
    local rParts = Store.PartitionDigests("realm")
    local localFeat = Wire.LocalFeatures()

    if chatType == "GUILD" then
        if not isInGuild() then return nil end
        -- Always include pub on GUILD broadcast beacons so cold-joining guildmates can pin the sender's key
        -- immediately on the first beacon (matches engine-abstract.js needFull = true on CH.GUILD).
        local needFull = true
        local gDig, gCnt = Store.GuildDigest()
        local gParts = (gCnt > 0) and Store.PartitionDigests("guild") or nil
        return Wire.EncodeBeacon({
            scope = A.ScopeTag(),
            digest = digest,
            count = count,
            bSum = bSum,
            bCnt = bCnt,
            pub = needFull and id.pub or nil,
            feat = localFeat,
            holdKey = false,
            parts = rParts,
            allowGuild = true,
            guildDigest = (gCnt > 0) and gDig or nil,
            guildCount = gCnt,
            guildParts = gParts,
        })
    end

    local peerName = peerHint
        or ((chatType == "BNET") and Y.ResolveBNetSender(target))
        or ((chatType == "WHISPER" and type(target) == "string") and A.NormalizeAuthor(target))
        or nil
    local pin = peerName and A.RealmDB().pins[peerName] or nil
    local holdKey = (type(pin) == "table" and type(pin.pub) == "string" and pin.pub ~= "") or false
    local needFull = not (peerName and state.peerHoldsMyKey[peerName] == true)
    return Wire.EncodeBeacon({
        scope = A.ScopeTag(),
        digest = digest,
        count = count,
        bSum = bSum,
        bCnt = bCnt,
        pub = needFull and id.pub or nil,
        feat = localFeat,
        holdKey = holdKey,
        parts = rParts,
        allowGuild = false,
    })
end

local function encodeV2ControlFromEntry(p, entry, ctx)
    if type(p) ~= "string" or not ctx then return nil end
    local pfx2 = sub(p, 1, 2)
    if pfx2 == "B\t" then
        local scope = string.match(p, "^B\t%d+(%u%d)\t")
        if scope ~= A.ScopeTag() then return nil end
        return buildV2BeaconForCtx(ctx, nil)
    end
    if pfx2 == "S\t" then
        if not (ctx.choice and ctx.choice.gcs) then return nil end
        local sKind, _, shard, _, rest = string.match(p, "^S\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)(.*)$")
        if not sKind or not shard then return nil end
        local sIdxS, sBitsS = string.match(shard, "^(%d+)%.(%d+)$")
        local sIdx, sBits = tonumber(sIdxS), tonumber(sBitsS)
        if not sIdx or not sBits then return nil end
        local addrName = (rest and rest ~= "") and (string.match(rest, "^\t([^\t]*)") or "") or ""
        local meta = entry and entry.dedupKey and state.pendingSummaryMeta[entry.dedupKey] or nil
        local targetPeer = (ctx.chatType == "GUILD") and ((addrName ~= "" and addrName) or (meta and meta.targetPeer) or nil)
            or (meta and meta.targetPeer)
            or ((ctx.chatType == "BNET") and Y.ResolveBNetSender(ctx.target))
            or ((ctx.chatType == "WHISPER" and type(ctx.target) == "string") and A.NormalizeAuthor(ctx.target))
            or nil
        local saltNum = (meta and meta.salt) or (((entry and entry.seq or 1) * 40503) % 65536)
        local excl = (meta and meta.allowExcl and sKind == "Q") and matchingExclParts(targetPeer, "realm", meta.peerDigest) or nil
        local g = Store.BuildGcsSummary(saltNum, sIdx, sBits, "realm", excl)
        return Wire.EncodeSummary({
            kind = sKind == "A" and "A" or "Q",
            scope = "realm",
            shardBits = sBits,
            shardIdx = sIdx,
            P = g.P,
            n = g.n,
            salt = saltNum,
            digest = (Store.Digest()),
            shardSum = g.shardSum,
            shardCnt = g.shardCnt,
            addr = (ctx.chatType == "GUILD") and Wire.AddrHash(targetPeer) or nil,
            exclParts = excl,
            bits = g.bits,
        })
    end
    if pfx2 == "G\t" and sub(p, 3, 4) == "S\t" then
        if not (ctx.chatType == "GUILD" and ctx.choice and ctx.choice.gcs and isInGuild()) then return nil end
        local meta = entry and entry.dedupKey and state.pendingSummaryMeta[entry.dedupKey] or nil
        if meta and meta.guildEpoch and meta.guildEpoch ~= state.guildEpoch then return nil end
        local sKind, _, shard, _, addrName = string.match(p, "^G\tS\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)\t?([^\t]*)")
        if not sKind or not shard then return nil end
        local sIdxS, sBitsS = string.match(shard, "^(%d+)%.(%d+)$")
        local sIdx, sBits = tonumber(sIdxS), tonumber(sBitsS)
        if not sIdx or not sBits then return nil end
        local targetPeer = (addrName and addrName ~= "" and addrName) or (meta and meta.targetPeer) or nil
        local saltNum = (meta and meta.salt) or (((entry and entry.seq or 1) * 40503) % 65536)
        local excl = (meta and meta.allowExcl and sKind == "Q") and matchingExclParts(targetPeer, "guild", meta.peerDigest) or nil
        local g = Store.BuildGcsSummary(saltNum, sIdx, sBits, "guild", excl)
        return Wire.EncodeSummary({
            kind = sKind == "A" and "A" or "Q",
            scope = "guild",
            allowGuild = true,
            shardBits = sBits,
            shardIdx = sIdx,
            P = g.P,
            n = g.n,
            salt = saltNum,
            digest = (Store.GuildDigest()),
            addr = Wire.AddrHash(targetPeer),
            exclParts = excl,
            bits = g.bits,
        })
    end
    if pfx2 == "W\t" then
        local list, rest = string.match(p, "^W\t([^\t]*)(.*)$")
        if not list or list == "" then return nil end
        local addrName = (rest and rest ~= "") and (string.match(rest, "^\t([^\t]*)") or "") or ""
        if ctx.chatType ~= "GUILD" and ctx.chatType ~= "WHISPER" and ctx.chatType ~= "BNET" then return nil end
        local pfx4, cnt = {}, 0
        for id in gmatch(list, "[%w_%-]+") do
            cnt = cnt + 1
            if cnt > 8 or sub(id, 1, 2) == "K_" then return nil end
            local p4 = Store.EnvRawPrefix4 and Store.EnvRawPrefix4(id) or nil
            if not p4 then return nil end
            pfx4[cnt] = p4
        end
        if cnt < 1 then return nil end
        local addrRaw = (ctx.chatType == "GUILD" and addrName ~= "") and Wire.AddrHash(addrName) or nil
        return Wire.EncodePull(pfx4, addrRaw)
    end
    return nil
end
if Wire.SetV2ControlEncoder then Wire.SetV2ControlEncoder(encodeV2ControlFromEntry) end

local function enqueueBeacon(chatType, target, priority, dedupKey, peerHint, prebuiltV1)
    if chatType == "GUILD" then
        refreshGuildOnline()
        state.guildV2BeaconSeq = (state.guildV2BeaconSeq or 0) + 1
        state.guildLastOnlineCnt = state.guildOnlineCount or 0
    end
    local peerName = peerHint
        or ((chatType == "BNET") and Y.ResolveBNetSender(target))
        or ((chatType == "WHISPER" and type(target) == "string") and A.NormalizeAuthor(target))
        or nil
    local useV1Dig = (chatType == "GUILD" and state.guildHasV1Peer == true)
        or (peerName ~= nil and state.peerUsesV1Digest and state.peerUsesV1Digest[peerName] == true)
    local v1Line = useV1Dig and Y.MakeBeacon(true, Wire.LocalFeatures())
        or (prebuiltV1 or Y.MakeBeacon(false, Wire.LocalFeatures()))
    return Wire.Enqueue(v1Line, chatType, target, priority, dedupKey, nil, dedupKey and { replaceInPlace = true } or nil)
end

function Y.OnFeaturesChanged()
    if not ready then return end
    local mNow = A.MonoTime()
    state.peerSentFeat = {}
    for peerName in pairs(A.RealmDB().peers) do
        local fb = state.friendBeacon[peerName]
        if not fb then
            state.friendBeacon[peerName] = { miss = 0, featDirty = true }
        elseif (fb.miss or 0) == 0 then
            fb.featDirty = true
            fb.idleDg = nil
            fb.at = nil
            fb.nextAt = 0
        end
    end
    if state.nextGuildBeacon then state.nextGuildBeacon = min(state.nextGuildBeacon, mNow + 0.5) end
    if state.nextGroupBeacon then state.nextGroupBeacon = min(state.nextGroupBeacon, mNow + 0.5) end
    if state.nextFriendsBeacon then state.nextFriendsBeacon = min(state.nextFriendsBeacon, mNow + 0.5) end
end

local function isCharFriend(peerName)
    if type(peerName) ~= "string" or peerName == "" or not C_FriendList then return false end
    local short = A.ShortName(peerName)
    if type(C_FriendList.GetFriendInfo) == "function" then
        local ok, info = A.Quiet("GetFriendInfo", C_FriendList.GetFriendInfo, short)
        if not (ok and type(info) == "table") then ok, info = A.Quiet("GetFriendInfo", C_FriendList.GetFriendInfo, peerName) end
        if ok and type(info) == "table"
            and not A.IsSecret(info.connected) and not A.IsSecret(info.mobile) and not A.IsSecret(info.name)
            and info.connected == true and not info.mobile then
            return true
        end
    end
    local cFriends = Y.ScanCharFriends()
    for i = 1, #cFriends do
        if cFriends[i] == peerName then return true end
    end
    return false
end

local function isFriendPeer(peerName)
    if type(peerName) ~= "string" or peerName == "" or isForeign(peerName) then return false end
    if not A.DB().cfg.friendBridge then return false end
    local bFriends = Y.ScanBNetFriends()
    if bFriends[peerName] ~= nil then return true end
    return isCharFriend(peerName)
end

local function collectOnlineFriends(maxCount)
    maxCount = maxCount or 25
    local out, seen = {}, {}
    if not A.DB().cfg.friendBridge then return out end
    if hasBNetSend() then
        for peerName, gId in pairs(Y.ScanBNetFriends()) do
            if not seen[peerName] and not isForeign(peerName) then
                seen[peerName] = true
                out[#out + 1] = { name = peerName, chan = "BNET", target = gId }
                if #out >= maxCount then return out end
            end
        end
    end
    if A.DB().cfg.whisperSync then
        local cFriends = Y.ScanCharFriends()
        for i = 1, #cFriends do
            local fName = cFriends[i]
            if fName and not seen[fName] and not isForeign(fName) and whisperReachable(fName) then
                seen[fName] = true
                out[#out + 1] = { name = fName, chan = "WHISPER", target = fName }
                if #out >= maxCount then return out end
            end
        end
    end
    return out
end

local function markFriendEnvSent(friendName, envId)
    if not friendName or not envId then return end
    local rec = state.friendEnvSent[friendName]
    if not rec then
        rec = { n = 0, ids = {} }
        state.friendEnvSent[friendName] = rec
    end
    if rec.ids[envId] then return end
    if rec.n >= 256 then rec.n, rec.ids = 0, {} end
    rec.ids[envId] = true
    rec.n = rec.n + 1
end

local function scopeAllowedIn(scope, chan, sender, author)
    if scope == "realm" then return true end
    if scope == "guild" then return chan == "GUILD" and isInGuild() end
    if scope == "group" then return isGroupChan(chan) end
    if scope == "friends" then
        return (chan == "WHISPER" or chan == "BNET")
            and isFriendPeer(sender)
            and (author == nil or A.NormalizeAuthor(sender) == A.NormalizeAuthor(author))
    end
    return false
end

local function scopeAllowedOut(scope, chan, targetPeer, author)
    if scope == "realm" then return true end
    if scope == "guild" then return chan == "GUILD" and isInGuild() end
    if scope == "group" then return isGroupChan(chan) end
    if scope == "friends" then
        return (chan == "WHISPER" or chan == "BNET")
            and isFriendPeer(targetPeer)
            and (author == nil or A.NormalizeAuthor(author) == A.PlayerFullName())
    end
    return false
end

local function nextSyncSalt()
    state.syncSaltSeq = (state.syncSaltSeq + 1) % 4096
    local num = ((A.Now() % 1024) * 64 + (state.syncSaltSeq % 64)) % 65536
    local str = A.EncodeInt((A.Now() % 4096) * 64 + (state.syncSaltSeq % 64))
    return num, str
end

local function makeGuildBeacon()
    local gDig, gCnt
    if state.guildHasV1Peer == true and Store.V1GuildDigest then
        gDig, gCnt = Store.V1GuildDigest()
    else
        gDig, gCnt = Store.GuildDigest()
    end
    return concat({ "G", "B", Wire.HexToWire(gDig), tostring(gCnt) }, "\t")
end

local function makeGuildSummary(sKind, sIdx, sBits, addressee, saltOpt, forLegacyV1)
    local _, salt = nextSyncSalt()
    if saltOpt then salt = saltOpt end
    sBits = sBits or (Store.GuildBloomShardBits and Store.GuildBloomShardBits(0)) or 0
    sIdx = (sIdx or 0) % (2 ^ sBits)
    local bf = Store.BuildGuildBloom(salt, sIdx, sBits)
    local gDig = (forLegacyV1 == true and Store.V1GuildDigest) and Store.V1GuildDigest() or Store.GuildDigest()
    return concat({ "G", "S", sKind == "A" and "A" or "Q", Wire.HexToWire(gDig),
        format("%d.%d", sIdx, sBits), Wire.BloomToWire(Crypto.BloomEncode(bf)), addressee or "" }, "\t")
end

local function enqueueGuildSummary(sKind, sIdx, sBits, targetPeer, peerGDigHint, pri, qKey)
    local saltNum, saltStr = nextSyncSalt()
    sBits = sBits or (Store.GuildBloomShardBits and Store.GuildBloomShardBits(0)) or 0
    sIdx = (sIdx or 0) % (2 ^ sBits)
    local allowExcl = false
    if sKind == "Q" and targetPeer and peerGDigHint then
        local gk = targetPeer .. ":" .. peerGDigHint
        local prevTries = (state.guildGsqTries and state.guildGsqTries[gk]) or 0
        state.guildGsqTries = state.guildGsqTries or {}
        state.guildGsqTries[gk] = prevTries + 1
        allowExcl = (prevTries == 0)
    end
    rememberSummaryMeta(qKey, {
        targetPeer = targetPeer,
        peerDigest = peerGDigHint,
        allowExcl = allowExcl,
        salt = saltNum,
        guildEpoch = state.guildEpoch,
    })
    local forV1 = (state.guildHasV1Peer == true)
        or (targetPeer ~= nil and state.peerUsesV1Digest and state.peerUsesV1Digest[targetPeer] == true)
    return Wire.Enqueue(makeGuildSummary(sKind, sIdx, sBits, targetPeer, saltStr, forV1), "GUILD", nil, pri, qKey)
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
    if not whisperReachable(peer) then return true end
    local gCrowd = crowdSize("GUILD", mNow)
    if gCrowd > 4 then return false end
    return not Wire.CanWhisperTarget(peer, mNow)
end

-- Symmetric deterministic link score so two peers rank their shared edge consistently without coordination.
local function pairScore(a, b)
    local x, y = a, b
    if y < x then x, y = y, x end
    local s = x .. "|" .. y
    local h = 5381
    for i = 1, #s do
        h = (h * 33 + (string.byte(s, i) or 0)) % 1048573
    end
    return h
end

local function isSameGuildPeer(peer, mNow)
    if not peer or not isInGuild() then return false end
    if state.guildSessionPeers[peer] or state.chanPeers.GUILD[peer] then return true end
    local gOn = refreshGuildOnline(mNow)
    if gOn and (gOn[peer] or gOn[A.ShortName(peer)]) then return true end
    return false
end

local function inInstance()
    if type(IsInInstance) ~= "function" then return false end
    local ok, inst = A.Quiet("IsInInstance", IsInInstance)
    return ok and inst and true or false
end

-- Selects up to `kActive` (0..1 in guilds >= 15 adopters, 1 in guilds >= 10, 2 in guilds >= 5, 3 in smaller guilds / unguilded) deterministic
-- confirmed online non-guild AzNet bridges (guaranteeing both BNET and WHISPER representation outside instances, and
-- preferring throttle-exempt BNET inside instances), plus unprobed online friends for fast initial discovery.
local function selectBridges(mNow)
    local me = A.PlayerFullName()
    local rdb = A.RealmDB()
    local now = A.Now()
    local gCrowd = isInGuild() and crowdSize("GUILD", mNow) or 0
    local kActive = (gCrowd >= 15) and (((pairScore(me, "GBR") % 100) < floor(1050 / gCrowd)) and 1 or 0)
        or ((gCrowd >= 10) and 1 or ((gCrowd >= 5) and 2 or 3))
    if kActive == 0 then
        return {}, {}, {}, 0, false, {}
    end
    local confBNet, confWh, unpBNet, unpWh = {}, {}, {}, {}
    local seen = {}

    if A.DB().cfg.friendBridge and hasBNetSend() then
        for peerName, gId in pairs(Y.ScanBNetFriends()) do
            seen[peerName] = true
            if not isSameGuildPeer(peerName, mNow) then
                local p = rdb.peers[peerName]
                local sc = pairScore(me, peerName)
                if p and not (p.offlineUntil and p.offlineUntil > now) then
                    confBNet[#confBNet + 1] = { name = peerName, chan = "BNET", target = gId, sc = sc, cnt = p.envCount or 0 }
                elseif not p then
                    unpBNet[#unpBNet + 1] = { name = peerName, chan = "BNET", target = gId, sc = sc }
                end
            end
        end
    end

    if A.DB().cfg.whisperSync then
        local cFriends = Y.ScanCharFriends()
        if #cFriends > 0 then
            state.friendCursor = (state.friendCursor % #cFriends) + 1
            for k = 0, #cFriends - 1 do
                local fName = cFriends[((state.friendCursor + k - 1) % #cFriends) + 1]
                if fName and not seen[fName] and not isForeign(fName) and not isSameGuildPeer(fName, mNow) then
                    seen[fName] = true
                    local p = rdb.peers[fName]
                    local sc = pairScore(me, fName)
                    if p and not (p.offlineUntil and p.offlineUntil > now) then
                        confWh[#confWh + 1] = { name = fName, chan = "WHISPER", target = fName, sc = sc, cnt = p.envCount or 0 }
                    elseif not p then
                        unpWh[#unpWh + 1] = { name = fName, chan = "WHISPER", target = fName, sc = sc }
                    end
                end
            end
        end
    end

    local myCnt = select(2, Store.Digest())
    local function byScore(a, b)
        local aCold = (myCnt >= 20 and (a.cnt or 0) == 0) and 1 or 0
        local bCold = (myCnt >= 20 and (b.cnt or 0) == 0) and 1 or 0
        if aCold ~= bCold then return aCold < bCold end
        if a.sc ~= b.sc then return a.sc < b.sc end
        return a.name < b.name
    end
    if #confBNet > 1 then sort(confBNet, byScore) end
    if #confWh > 1 then sort(confWh, byScore) end
    if #unpBNet > 1 then sort(unpBNet, byScore) end
    if #unpWh > 1 then sort(unpWh, byScore) end

    local active, picked, overflow = {}, {}, {}
    if confBNet[1] then active[#active + 1] = confBNet[1]; picked[confBNet[1].name] = true end
    if confWh[1] and #active < kActive then active[#active + 1] = confWh[1]; picked[confWh[1].name] = true end
    local rest = {}
    for i = 2, #confBNet do if not picked[confBNet[i].name] then rest[#rest + 1] = confBNet[i] end end
    for i = 1, #confWh do if not picked[confWh[i].name] then rest[#rest + 1] = confWh[i] end end
    if #rest > 1 then sort(rest, byScore) end
    for i = 1, #rest do
        if not picked[rest[i].name] then
            if #active < kActive then
                active[#active + 1] = rest[i]
                picked[rest[i].name] = true
            else
                overflow[#overflow + 1] = rest[i]
            end
        end
    end
    return active, unpBNet, unpWh, kActive, (#confBNet > 0), overflow
end

local function voteBeatsEnv(newEnv, oldEnv)
    if not oldEnv then return true end
    local nTs = floor(A.Num(newEnv.ts) or 0)
    local oTs = floor(A.Num(oldEnv.ts) or 0)
    if nTs ~= oTs then return nTs > oTs end
    local nWire, oWire = newEnv.wire or "", oldEnv.wire or ""
    if nWire ~= oWire then return nWire > oWire end
    return (newEnv.sig or "") > (oldEnv.sig or "")
end

-- (cert is unused: an envelope carries its key, so no cert travels with it.)
function Y.BroadcastEnvelope(env, cert, priority, prevDigest)
    priority = priority or Wire.PRI_NORMAL
    noteItemFrom(env.id, "self")
    local envScope = (Store.EnvScope and Store.EnvScope(env)) or "realm"
    local eLine = Wire.EncodeEnvelope(env)
    local sent = {}
    local meta = {
        app = Store.EnvApp and Store.EnvApp(env) or "__unscoped__",
        from = "self",
        ts = env.ts,
        sig = env.sig,
        wire = env.wire,
        interactive = (priority == Wire.PRI_HIGH),
    }

    local function pushTo(chan, target)
        local dest = chan .. ":" .. tostring(target or "")
        if sent[dest] then return end
        sent[dest] = true
        Wire.Enqueue(eLine, chan, target, priority, env.id, nil, meta)
    end

    if envScope == "guild" then
        if isInGuild() and (not Store.IsCurrentGuildEnv or Store.IsCurrentGuildEnv(env)) then
            pushTo("GUILD", nil)
        end
        return
    elseif envScope == "group" then
        local grp = activeGroupChannel()
        if grp and (not Store.IsCurrentGroupEnv or Store.IsCurrentGroupEnv(env)) then
            pushTo(grp, nil)
        end
        return
    elseif envScope == "friends" then
        local friends = collectOnlineFriends(25)
        local fk = (Store.ItemKey and Store.ItemKey(env.id, env.ts)) or env.id
        for i = 1, #friends do
            markFriendEnvSent(friends[i].name, fk)
            pushTo(friends[i].chan, friends[i].target)
        end
        return
    end

    if isInGuild() then pushTo("GUILD", nil) end
    local grp = activeGroupChannel()
    if grp then pushTo(grp, nil) end

    -- Push live envelopes ONLY to our bounded set of confirmed AzNet bridges (never burning PRI_HIGH whispers on
    -- non-adopters, except at most 1 unprobed friend during the first seconds of login before BeaconFriends ran).
    local mNow = A.MonoTime()
    local myDigest, myCount = Store.Digest()
    local rdb = A.RealmDB()
    local active, unpBNet, unpWh, kActive = selectBridges(mNow)
    local pushCap = isInGuild() and 1 or kActive
    local pushed = 0
    for i = 1, min(#active, pushCap) do
        pushTo(active[i].chan, active[i].target)
        pushed = pushed + 1
        local p = rdb.peers[active[i].name]
        if p and prevDigest and p.digest == prevDigest and (p.lastSeen or 0) >= state.loginWallAt then
            p.digest = myDigest
            p.envCount = myCount
        end
    end
    if pushed < pushCap and A.DB().cfg.whisperSync then
        local peers = Y.Peers()
        for i = 1, #peers do
            if pushed >= pushCap then break end
            local pr = peers[i]
            if pr.online and pr.chan ~= "GUILD" and not isSameGuildPeer(pr.name, mNow) then
                local c, t = Y.PeerChannel(pr.name)
                if c == "BNET" or whisperReachable(t) then
                    pushTo(c, t)
                    pushed = pushed + 1
                    local p = rdb.peers[pr.name]
                    if p and prevDigest and p.digest == prevDigest and (p.lastSeen or 0) >= state.loginWallAt then
                        p.digest = myDigest
                        p.envCount = myCount
                    end
                end
            end
        end
    end
    if pushed == 0 then
        local u = unpBNet[1] or unpWh[1]
        if u and not state.friendBeacon[u.name] then
            pushTo(u.chan, u.target)
        end
    end
end

-- S \t Q|A \t digest \t shard \t salt:bloom \t addressee \t shardVec
--   Q = request ("send me what this summary lacks, then tell me what you lack"), A = the response to a Q.
--   shard = "<index>.<bits>": which 1/2^bits slice of SHA-256(id:ts) byte 9 this 1024-bit Bloom covers ("0.0" = all).
--   addressee: on GUILD, the one guildmate asked to answer (on GUILD); empty string "" on WHISPER / BNET.
--   shardVec: 3-byte shard digest verification vector (Wire.Esc).
function Y.MakeSummary(kind, shardIdx, shardBits, addressee, forLegacyV1, saltOpt)
    local _, salt = nextSyncSalt()
    if saltOpt then salt = saltOpt end
    local bits = floor(shardBits ~= nil and shardBits or Store.BloomShardBits(0))
    local mod = 2 ^ bits
    local idxShard = floor((shardIdx or 0) % mod)
    local bf = Store.BuildBloom(salt, idxShard, bits)
    local digest = (forLegacyV1 == true and Store.V1Digest) and (Store.V1Digest()) or (Store.Digest())
    local sSum, sCnt = Store.ShardDigest(idxShard, bits)
    local svRaw = string.char(floor(sSum / 256), sSum % 256, sCnt % 256)
    local line = concat({ "S", kind == "A" and "A" or "Q", Wire.HexToWire(digest), format("%d.%d", idxShard, bits),
        Wire.BloomToWire(Crypto.BloomEncode(bf)), addressee or "", Wire.Esc(svRaw) }, "\t")
    return line, idxShard, bits
end

local function enqueueSyncSummary(sKind, sIdx, bits, qChan, qTarget, targetPeer, knownPeerDigest, qKey, allowExcl)
    local saltNum, saltStr = nextSyncSalt()
    local forV1 = (qChan == "GUILD" and state.guildHasV1Peer == true)
        or (targetPeer ~= nil and state.peerUsesV1Digest and state.peerUsesV1Digest[targetPeer] == true)
    local addrV1 = (qChan == "GUILD") and targetPeer or nil
    rememberSummaryMeta(qKey, {
        targetPeer = targetPeer,
        peerDigest = knownPeerDigest,
        allowExcl = (allowExcl == true and sKind == "Q"),
        salt = saltNum,
    })
    return Wire.Enqueue((Y.MakeSummary(sKind, sIdx, bits, addrV1, forV1, saltStr)), qChan, qTarget, Wire.PRI_LOW, qKey)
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
        latchCatchUp(mNow)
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

    local minBits = opts and opts.minShardBits or 0
    if state.catchUpUntil and knownPeerCount >= 36 and minBits < 1 then
        minBits = 1
    end
    local bits = Store.BloomShardBits(minBits)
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
        if state.catchUpUntil then
            local ord = 0
            for k in pairs(state.catchUpChosen) do
                if k < targetPeer then ord = ord + 1 end
            end
            cur = floor(ord * mod / 2) % mod
        else
            cur = (string.byte(targetPeer, 1) or 0) * 31 + (string.byte(targetPeer, 2) or 0) * 7 + #targetPeer
        end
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
    local sKind = (opts and opts.sKind == "A") and "A" or "Q"
    local viaG = guildSyncPreferred(targetPeer, mNow)
    local qChan, qTarget
    if viaG then qChan, qTarget = "GUILD", nil else qChan, qTarget = Y.PeerChannel(targetPeer) end
    -- Compact B-pull: if the peer appears to hold a strict superset of 1..6 items (<=2 per bucket) and we have no
    -- refused items to advertise, send our ~80-byte beacon on the first attempt so the peer pushes the exact items
    -- without spending 1..4 ~154-165 B Bloom summaries.
    if sKind == "Q" and canPull and not viaG and not force and not isFollowUp and curTries == 1 then
        state.peerFollowUp[targetPeer] = nil
        state.peerBeaconSentAt[targetPeer] = mNow
        return enqueueBeacon(qChan, qTarget, Wire.PRI_LOW, "BREP_" .. targetPeer, targetPeer)
    end
    local prevRem = opts and opts.shardsRemaining
    local shardsRem = (prevRem ~= nil) and min(prevRem, max(0, numDiff - 1)) or (sKind == "A" and 0 or max(0, numDiff - 1))
    local qKey = (sKind == "A" and "SA_" or "SQ_") .. targetPeer .. ":" .. tostring(sIdx)
    state.peerFollowUp[targetPeer] = {
        dueAt = mNow + Y.SYNC_PEER_FOLLOWUP_SEC,
        peerDigest = knownPeerDigest,
        lastShardIdx = sIdx,
        shardBits = bits,
        shardsRemaining = shardsRem,
        sKind = sKind,
        qChan = qChan,
        qTarget = qTarget,
        qKey = qKey,
    }

    local sameShard = (opts and opts.sameShard == true) or false
    local allowExcl = (sKind == "Q" and curTries <= 1 and not sameShard and not force)
    return enqueueSyncSummary(sKind, sIdx, bits, viaG and "GUILD" or qChan, viaG and nil or qTarget, targetPeer, knownPeerDigest, qKey, allowExcl)
end

-- Queue one stored envelope for a peer (it carries its key: no cert goes with it).
-- frameCap: optional remaining wire-frame budget; returns the number of wire frames queued (0 if skipped).
-- viaGuild: answer on GUILD (the request came in there).
local function sendEnvelopeTo(peer, env, peerHasKey, allowOverflow, frameCap, viaGuild, serveTag)
    local envScope = (Store.EnvScope and Store.EnvScope(env)) or "realm"
    if envScope == "guild" then
        if not isInGuild() or (Store.IsCurrentGuildEnv and not Store.IsCurrentGuildEnv(env)) then
            return 0, false
        end
        viaGuild = true
    end
    local chan, target
    if viaGuild then chan, target = "GUILD", nil else chan, target = Y.PeerChannel(peer) end
    if not scopeAllowedOut(envScope, chan, peer, env.author) then
        return 0, false
    end
    local eLine = Wire.EncodeEnvelope(env)
    local totalFrames = Wire.FrameCount(eLine, chan, target)
    if frameCap and not allowOverflow and totalFrames > frameCap then
        return 0, true
    end
    Wire.Enqueue(eLine, chan, target, Wire.PRI_LOW, env.id, serveTag or true, {
        app = Store.EnvApp and Store.EnvApp(env) or "__unscoped__",
        from = (state.itemFrom and state.itemFrom[env.id]) or ((env.author == A.PlayerFullName()) and "self" or peer),
        ts = env.ts,
        sig = env.sig,
        wire = env.wire,
        interactive = false,
    })
    return totalFrames, false
end

local function setPeerInterest(peerName, apps)
    local norm = A.NormalizeAuthor(peerName)
    if not norm then return false end
    if apps == nil then
        if state.peerInterest[norm] then
            state.peerInterest[norm] = nil
            state.peerInterestCount = max(0, state.peerInterestCount - 1)
        end
        return true
    end
    if type(apps) ~= "table" then return false end
    local maxLen = (A.LIMITS and A.LIMITS.MAX_APP_LEN) or 16
    local set, count = {}, 0
    if #apps > 0 then
        for i = 1, #apps do
            if count >= 32 then break end
            local raw = apps[i]
            if not A.IsSecret(raw) and type(raw) == "string" and raw ~= "" and raw ~= "__unscoped__" then
                local clean = A.SanitizeSlug(raw, maxLen)
                if clean ~= "" and clean == raw and #raw <= maxLen and not set[raw] then
                    set[raw] = true
                    count = count + 1
                end
            end
        end
    else
        for k, v in pairs(apps) do
            if count >= 32 then break end
            if v and not A.IsSecret(k) and type(k) == "string" and k ~= "" and k ~= "__unscoped__" then
                local clean = A.SanitizeSlug(k, maxLen)
                if clean ~= "" and clean == k and #k <= maxLen and not set[k] then
                    set[k] = true
                    count = count + 1
                end
            end
        end
    end
    if count == 0 then
        if state.peerInterest[norm] then
            state.peerInterest[norm] = nil
            state.peerInterestCount = max(0, state.peerInterestCount - 1)
        end
        return true
    end
    if not state.peerInterest[norm] then
        if state.peerInterestCount >= 256 then
            local dropK = next(state.peerInterest)
            if dropK then
                state.peerInterest[dropK] = nil
                state.peerInterestCount = max(0, state.peerInterestCount - 1)
            end
        end
        state.peerInterestCount = state.peerInterestCount + 1
    end
    state.peerInterest[norm] = set
    return true
end
Y.SetPeerInterest = setPeerInterest

function Y.GetPeerInterest(peerName)
    local norm = A.NormalizeAuthor(peerName)
    return norm and state.peerInterest[norm] or nil
end

local function parseTrailingInterest(sender, tail)
    if not tail or tail == "" or not find(tail, "\ti=", 1, true) then return end
    for tok in gmatch(tail, "[^\t]+") do
        if sub(tok, 1, 2) == "i=" then
            local csv = sub(tok, 3)
            local list = {}
            for slug in gmatch(csv, "[^,]+") do
                list[#list + 1] = slug
                if #list >= 32 then break end
            end
            setPeerInterest(sender, list)
            return
        end
    end
end

local function isPeerInterestedEnv(peerName, env)
    local app = (Store.EnvApp and Store.EnvApp(env)) or "__unscoped__"
    if app == "__unscoped__" then return false end
    if env and env.kind == "D" then
        local target = env.data and env.data.target or nil
        local rdb = A.RealmDB()
        local known = (target and rdb and rdb.envs and rdb.envs[target] ~= nil)
            or (target and Store.TargetApp and Store.TargetApp(target) ~= nil)
        if not known then return false end
    end
    local pInt = peerName and state.peerInterest[peerName] or nil
    if pInt then return pInt[app] == true end
    if type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true then
        return type(A.IsAppRegistered) == "function" and A.IsAppRegistered(app) == true
    end
    return true
end

-- W \t id,id,... [\t addressee]: on GUILD (the item came in there) only the addressee answers, on GUILD.
function Y.RequestMissing(targetPeer, ids, viaGuild)
    if not targetPeer or type(ids) ~= "table" or #ids == 0 then return end
    local hasInst = type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true
    local ordered = ids
    if hasInst and #ids > 1 then
        local fav, oth = {}, {}
        for i = 1, #ids do
            local id = ids[i]
            local ta = (Store.TargetApp and Store.TargetApp(id)) or nil
            if ta and type(A.IsAppRegistered) == "function" and A.IsAppRegistered(ta) == true then
                fav[#fav + 1] = id
            else
                oth[#oth + 1] = id
            end
        end
        if #fav > 0 and #oth > 0 then
            ordered = {}
            for i = 1, #fav do ordered[#ordered + 1] = fav[i] end
            for i = 1, #oth do ordered[#ordered + 1] = oth[i] end
        end
    end
    local slice, pfx4 = {}, {}
    local allKnownForeign = hasInst
    for i = 1, min(8, #ordered) do
        local id = ordered[i]
        slice[i] = id
        local p4 = Store.EnvRawPrefix4 and Store.EnvRawPrefix4(id) or nil
        if p4 then pfx4[#pfx4 + 1] = p4 end
        if allKnownForeign then
            local ta = (Store.TargetApp and Store.TargetApp(id)) or nil
            if not ta or (type(A.IsAppRegistered) == "function" and A.IsAppRegistered(ta) == true) then
                allKnownForeign = false
            end
        end
    end
    for i = 9, min(10, #ordered) do
        local id = ordered[i]
        slice[i] = id
        if allKnownForeign then
            local ta = (Store.TargetApp and Store.TargetApp(id)) or nil
            if not ta or (type(A.IsAppRegistered) == "function" and A.IsAppRegistered(ta) == true) then
                allKnownForeign = false
            end
        end
    end
    local pri = allKnownForeign and Wire.PRI_LOW or Wire.PRI_NORMAL
    if viaGuild and isInGuild() then
        -- One request per cert / envelope on GUILD: cancelled when it, or another guildmate's request for it, is
        -- heard there (a relayed reply whose root the guild lacks made every guildmate ask at once).
        local dk = (#slice == 1) and ("W" .. slice[1]) or nil
        Wire.Enqueue("W\t" .. concat(slice, ",") .. "\t" .. targetPeer, "GUILD", nil, pri, dk)
        return
    end
    Y.EnqueueToPeer(targetPeer, "W\t" .. concat(slice, ","), pri)
end

-- Friend beacons back off like Trickle: active bridges re-verify at 90 s -> 220 s -> 1200 s -> 2400 s (breaking any
-- one-way bridge asymmetry while decaying to zero when idle), passive synced peers stay silent, and non-adopters
-- back off 30 min -> 60 min -> 120 min.
local IDLE_BRIDGE_STEPS = { 90, 220, 1200, 2400 }

local function noteFriendIdleMatch(name, myDigest, mNow)
    local fb = state.friendBeacon[name]
    if not fb then
        fb = { miss = 0, dg = myDigest, nextAt = mNow + Y.BEACON_FRIENDS_SEC }
        state.friendBeacon[name] = fb
    end
    if fb.idleDg == myDigest then
        fb.idleStep = min(4, (fb.idleStep or 0) + 1)
    else
        fb.idleDg = myDigest
        fb.idleStep = 1
    end
    fb.idleAt = mNow
end

local function friendBeaconDue(name, myDigest, mNow, isActive)
    local p = A.RealmDB().peers[name]
    local now = A.Now()
    if p and p.offlineUntil and p.offlineUntil > now then return false end
    local fb = state.friendBeacon[name]
    if fb and fb.featDirty then return true end
    if p and p.digest == myDigest and (p.lastSeen or 0) >= state.loginWallAt then
        if not isActive then return false end
        local step = (fb and fb.idleDg == myDigest) and (fb.idleStep or 0) or 0
        local wait = IDLE_BRIDGE_STEPS[min(step + 1, 4)]
        local ref = max(state.peerSeenMono[name] or 0, (fb and fb.idleDg == myDigest and fb.idleAt) or 0)
        return (mNow - ref) >= wait
    end
    if fb and fb.miss == 0 and fb.dg ~= myDigest then return true end
    if fb and fb.at and not (p and (p.lastSeen or 0) >= fb.at) and mNow < fb.nextAt then return false end
    return true
end

local function noteFriendBeacon(name, mNow, myDigest, isActive)
    state.peerBeaconSentAt[name] = mNow
    local fb = state.friendBeacon[name]
    local p = A.RealmDB().peers[name]
    local isSessionPeer = p and (p.lastSeen or 0) >= state.loginWallAt
    local isIdleMatch = isActive and isSessionPeer and p.digest == myDigest
    if not fb then
        fb = { miss = 0 }
        state.friendBeacon[name] = fb
    end
    fb.featDirty = nil
    if isIdleMatch then
        if fb.idleDg == myDigest then
            fb.idleStep = min(4, (fb.idleStep or 0) + 1)
        else
            fb.idleDg = myDigest
            fb.idleStep = 1
        end
        fb.idleAt = mNow
        fb.miss = 0
        fb.at = nil
        fb.dg = myDigest
        fb.nextAt = mNow + Y.BEACON_FRIENDS_SEC
        return
    end
    if fb.at == nil then
        fb.miss = 0
    elseif p and (p.lastSeen or 0) >= fb.at then
        fb.miss = 0
    else
        fb.miss = fb.miss + 1
    end
    fb.idleDg = myDigest
    fb.idleStep = 0
    fb.idleAt = mNow
    fb.at = A.Now()
    fb.dg = myDigest
    if fb.miss >= 1 then
        if isSessionPeer then
            fb.nextAt = mNow + 240 * 3 ^ min(fb.miss - 1, 2)
        else
            fb.nextAt = mNow + max(Y.BEACON_FRIENDS_SEC * 10, 1800) * 2 ^ min(fb.miss - 1, 2)
        end
    else
        fb.nextAt = mNow + Y.BEACON_FRIENDS_SEC
    end
end

-- Beacons our bounded Active Bridge set first; only probes unprobed friends while filling active bridge slots (and
-- never on dirty-bridge relays), keeping per-client unicast cost O(1) across adoption rates and friend degrees.
function Y.BeaconFriends(maxPerKind, confirmedOnly, excludePeer)
    if not A.DB().cfg.friendBridge then return end
    maxPerKind = maxPerKind or 2
    local b = Y.MakeBeacon(false, Wire.LocalFeatures())
    local myDigest = Store.Digest()
    local mNow = A.MonoTime()
    local active, unpBNet, unpWh, kActive, hasConfBNet = selectBridges(mNow)

    local sent = 0
    for i = 1, #active do
        local br = active[i]
        if br.name ~= excludePeer then
            local due = confirmedOnly and (not (A.RealmDB().peers[br.name] and A.RealmDB().peers[br.name].digest == myDigest and (A.RealmDB().peers[br.name].lastSeen or 0) >= state.loginWallAt) and friendBeaconDue(br.name, myDigest, mNow, false))
                or (not confirmedOnly and friendBeaconDue(br.name, myDigest, mNow, true))
            if due then
                noteFriendBeacon(br.name, mNow, myDigest, true)
                local dk = br.chan == "BNET" and ("BEACON_BN_" .. tostring(br.target)) or ("BEACON_FR_" .. br.target)
                enqueueBeacon(br.chan, br.target, Wire.PRI_LOW, dk, br.name, b)
                sent = sent + 1
                if sent >= maxPerKind then return end
            end
        end
    end

    if confirmedOnly then return end

    -- Discovery probes for unprobed friends: probe up to `maxPerKind` BNet + 3 whisper candidates per cycle while
    -- `< kActive` bridges are confirmed so low-adoption meshes discover all live bridges quickly, dropping to 0 once
    -- `kActive` bridges (incl. BNet if available) are confirmed!
    local gCrowd = isInGuild() and crowdSize("GUILD", mNow) or 0
    local maxUnp = (gCrowd <= 6 and #active < kActive) and 32 or 5
    local lonely = (kActive > 0) and (#active == 0)
    local remUnp = lonely and 999 or max(0, maxUnp - (state.unpProbesSent or 0))
    local bCap = (lonely or maxUnp > 5) and max(maxPerKind, 4) or ((#active < kActive) and min(remUnp, 3) or ((not hasConfBNet) and min(remUnp, 1) or 0))
    if not lonely then bCap = min(bCap, remUnp) end
    local bSent = 0
    for i = 1, #unpBNet do
        if bSent >= bCap then break end
        local u = unpBNet[i]
        if friendBeaconDue(u.name, myDigest, mNow, false) then
            noteFriendBeacon(u.name, mNow, myDigest, false)
            enqueueBeacon("BNET", u.target, Wire.PRI_LOW, "BEACON_BN_" .. tostring(u.target), u.name, b)
            bSent = bSent + 1
            if not lonely then state.unpProbesSent = (state.unpProbesSent or 0) + 1 end
        end
    end

    remUnp = lonely and 999 or max(0, maxUnp - (state.unpProbesSent or 0))
    local wCap = (lonely or maxUnp > 5) and min(remUnp, max(maxPerKind, 3)) or ((#active < kActive) and min(remUnp, 2) or 0)
    local wSent = 0
    for i = 1, #unpWh do
        if wSent >= wCap then break end
        local u = unpWh[i]
        if friendBeaconDue(u.name, myDigest, mNow, false) then
            noteFriendBeacon(u.name, mNow, myDigest, false)
            enqueueBeacon("WHISPER", u.target, Wire.PRI_LOW, "BEACON_FR_" .. u.target, u.name, b)
            wSent = wSent + 1
            if not lonely then state.unpProbesSent = (state.unpProbesSent or 0) + 1 end
        end
    end
end

function Y.SyncNow()
    if not ready then return nil, "not_ready" end
    local b = Y.MakeBeacon(false, Wire.LocalFeatures())
    if isInGuild() then
        enqueueBeacon("GUILD", nil, Wire.PRI_NORMAL, "BEACON", nil, b)
        if not Wire.IsV2Dest("GUILD", nil) and Store.GuildDigest and select(2, Store.GuildDigest()) > 0 then
            state.lastGuildScopeAnnounceAt = A.MonoTime()
            Wire.Enqueue(makeGuildBeacon(), "GUILD", nil, Wire.PRI_NORMAL, "GBEACON")
        end
    end
    local grp = activeGroupChannel()
    if grp then enqueueBeacon(grp, nil, Wire.PRI_NORMAL, "BEACON", nil, b) end
    Y.BeaconFriends(3)
    local rdb = A.RealmDB()
    local peers = Y.Peers()
    local synced = 0
    for i = 1, #peers do
        local pr = peers[i]
        if pr.online and not pr.inSync then
            local rawPeer = rdb.peers[pr.name]
            if Y.SendSyncSummary(pr.name, rawPeer and rawPeer.digest or nil, { force = true }) then
                synced = synced + 1
                if synced >= 2 then break end
            end
        end
    end
    Wire.Flush()
    return synced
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

local function forwardDirtyBridges(maxForward, excludePeer, allowOverflow)
    if not A.DB().cfg.friendBridge then return end
    local mNow = A.MonoTime()
    local active, _, _, _, _, overflow = selectBridges(mNow)
    if #active == 0 then return end
    local myDigest = Store.Digest()
    local rdb = A.RealmDB()
    local b = nil
    local sent = 0
    for i = 1, #active do
        local br = active[i]
        if br.name ~= excludePeer then
            local p = rdb.peers[br.name]
            local alreadySynced = p and p.digest == myDigest and (p.lastSeen or 0) >= state.loginWallAt
            if not alreadySynced and friendBeaconDue(br.name, myDigest, mNow, false) then
                b = b or Y.MakeBeacon(false, Wire.LocalFeatures())
                noteFriendBeacon(br.name, mNow, myDigest, true)
                local dk = br.chan == "BNET" and ("BEACON_BN_" .. tostring(br.target)) or ("BEACON_FR_" .. br.target)
                enqueueBeacon(br.chan, br.target, Wire.PRI_LOW, dk, br.name, b)
                sent = sent + 1
                if sent >= maxForward then return end
            end
        end
    end
    if allowOverflow and sent == 0 and overflow and #overflow > 0 then
        state.overflowCursor = (state.overflowCursor % #overflow) + 1
        for k = 0, #overflow - 1 do
            local ov = overflow[((state.overflowCursor + k - 1) % #overflow) + 1]
            if ov.name ~= excludePeer then
                local p = rdb.peers[ov.name]
                local alreadySynced = p and p.digest == myDigest and (p.lastSeen or 0) >= state.loginWallAt
                if not alreadySynced and friendBeaconDue(ov.name, myDigest, mNow, false) then
                    b = b or Y.MakeBeacon(false, Wire.LocalFeatures())
                    noteFriendBeacon(ov.name, mNow, myDigest, false)
                    local dk = ov.chan == "BNET" and ("BEACON_BN_" .. tostring(ov.target)) or ("BEACON_FR_" .. ov.target)
                    enqueueBeacon(ov.chan, ov.target, Wire.PRI_LOW, dk, ov.name, b)
                    return
                end
            end
        end
    end
end

local function suppressChannelTimer(chan, mNow, matched)
    if chan == "GUILD" then
        local base = state.guildBeaconInt or Y.BEACON_GUILD_SEC
        if matched and (mNow - (state.guildIntAt or 0)) >= base then
            base = min(1800, base * 3)
            state.guildBeaconInt = base
            state.guildIntAt = mNow
        end
        state.nextGuildBeacon = max(state.nextGuildBeacon or 0, mNow + jitter(base * 0.85, base * 0.65))
    elseif chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
        local base = state.groupBeaconInt or Y.BEACON_GUILD_SEC
        if matched and (mNow - (state.groupIntAt or 0)) >= base then
            base = min(1800, base * 3)
            state.groupBeaconInt = base
            state.groupIntAt = mNow
        end
        state.nextGroupBeacon = max(state.nextGroupBeacon or 0, mNow + jitter(base * 0.85, base * 0.65))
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

local function processGuildBeaconState(sender, peerGDig, peerGCnt, peerGParts, crowd, mNow, fromLegacyV1)
    if not peerGDig or not isInGuild() then return end
    local myGDig, myGCnt = Store.GuildDigest()
    local effGDig = peerGDig
    if Store.V1GuildDigest and peerGDig ~= myGDig and peerGDig == (Store.V1GuildDigest()) then
        state.peerUsesV1Digest = state.peerUsesV1Digest or {}
        state.peerUsesV1Digest[sender] = true
        state.guildHasV1Peer = true
        effGDig = myGDig
    elseif fromLegacyV1 then
        state.peerUsesV1Digest = state.peerUsesV1Digest or {}
        state.peerUsesV1Digest[sender] = true
        state.guildHasV1Peer = true
    end
    state.peerGuildDigest[sender] = effGDig
    state.guildAnnouncedPeers[sender] = true
    if peerGParts then
        state.peerGuildParts[sender] = { digest = effGDig, parts = peerGParts }
    end
    if effGDig == myGDig then
        state.nextGuildScopeBeacon = nil
        if state.slottedGuildSync and state.slottedGuildSync.gDig == effGDig then
            state.slottedGuildSync = nil
        end
        return
    end
    local gCrowd = max(crowd, crowdSize("GUILD", mNow))
    if peerGCnt >= myGCnt then
        local lastG = state.peerGuildSyncAt[sender] or -999
        if not state.slottedGuildSync and mNow - lastG >= 5.0 then
            local prob = min(1.0, 2.2 / max(1, gCrowd))
            if random() <= prob then
                local sBits = (Store.GuildBloomShardBits and Store.GuildBloomShardBits(0)) or 0
                local sIdx = (sBits > 0) and random(0, (2 ^ sBits) - 1) or 0
                state.slottedGuildSync = {
                    target = sender,
                    gDig = effGDig,
                    sIdx = sIdx,
                    sBits = sBits,
                    dueAt = mNow + 0.25 + random() * min(3.0, 0.4 + gCrowd * 0.08),
                }
            end
        end
    elseif myGCnt > peerGCnt then
        local prob = min(1.0, 2.2 / max(1, gCrowd))
        if random() <= prob then
            local gAt = mNow + 0.35 + random() * min(3.0, 0.6 + gCrowd * 0.08)
            if Wire.IsV2Dest("GUILD", nil) then
                state.nextGuildBeacon = min(state.nextGuildBeacon or gAt, gAt)
                return true
            else
                state.nextGuildScopeBeacon = min(state.nextGuildScopeBeacon or gAt, gAt)
            end
        end
    end
end

local function processAuthenticatedBeacon(chan, sender, kid, rawDigest, peerCount, peerBuckets, isLegacyV1, crowd, mNow, arrivedAt, needGuildV2Reply)
    local myDigest, myCount = Store.Digest()
    local digest = rawDigest
    if isLegacyV1 then
        state.peerUsesV1Digest = state.peerUsesV1Digest or {}
        state.peerUsesV1Digest[sender] = true
        if chan == "GUILD" then state.guildHasV1Peer = true end
        if Store.V1Digest and rawDigest == (Store.V1Digest()) then
            digest = myDigest
        end
    elseif state.peerUsesV1Digest and rawDigest == myDigest and rawDigest ~= "0000000000000000" then
        state.peerUsesV1Digest[sender] = nil
    end
    if peerBuckets then state.peerBuckets[sender] = { digest = digest, b = peerBuckets } end
    notePeerCert(sender, kid)
    if chan == "GUILD" or chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
        state.certSentAt[certChanKey(chan, nil, kid)] = mNow
        Wire.CancelEcho("K_" .. kid, chan)
    end
    local prevSeen = state.peerSeenMono[sender]
    local fb = state.friendBeacon[sender]
    local weSentRecently = fb and fb.at and (A.Now() - fb.at < 300)
    local peer = Y.TouchPeer(sender, kid, chan, digest, peerCount)

    -- Intra-guild scoped sync trigger: when hearing a guildmate's B on GUILD while we hold guild-scoped items,
    -- schedule a Trickle-suppressed G\tB (or v2 GUILD beacon) on GUILD.
    if chan == "GUILD" and isInGuild() and Store.GuildDigest then
        local myGDig, myGCnt = Store.GuildDigest()
        if myGCnt > 0 and state.peerGuildDigest[sender] ~= myGDig then
            if not state.guildAnnouncedPeers[sender]
                or (mNow - (state.lastGuildScopeAnnounceAt or -999)) >= Y.BEACON_GUILD_SEC then
                state.guildAnnouncedPeers[sender] = true
                local gAt = mNow + 0.35 + random() * 1.2
                if Wire.IsV2Dest("GUILD", nil) then
                    state.nextGuildBeacon = min(state.nextGuildBeacon or gAt, gAt)
                    needGuildV2Reply = true
                else
                    state.nextGuildScopeBeacon = min(state.nextGuildScopeBeacon or gAt, gAt)
                end
            end
        end
    end
    if digest == myDigest and (chan == "WHISPER" or chan == "BNET") then
        Wire.DropServeTo(Y.PeerChannel(sender))
    end
    -- Direct-friend catch-up for our OWN "friends"-scoped envelopes (1-hop, never relayed to third parties):
    if (chan == "WHISPER" or chan == "BNET") and isFriendPeer(sender) and Store.OwnFriendsEnvelopes then
        local pChan = Y.PeerChannel(sender)
        if pChan ~= "WHISPER" or A.DB().cfg.whisperSync then
            local ownFriends = Store.OwnFriendsEnvelopes(Y.SYNC_BATCH_ITEMS)
            if ownFriends then
                local sentRec = state.friendEnvSent[sender]
                local fBudget = Y.SYNC_MAX_FRAMES
                for i = 1, #ownFriends do
                    if fBudget <= 0 then break end
                    local fe = ownFriends[i]
                    local fk = (Store.ItemKey and Store.ItemKey(fe.id, fe.ts)) or fe.id
                    if not (sentRec and sentRec.ids and sentRec.ids[fk]) then
                        local fUsed, capped = sendEnvelopeTo(sender, fe, nil, false, fBudget, false, "FSYNC")
                        if capped then break end
                        if fUsed > 0 then
                            markFriendEnvSent(sender, fk)
                            fBudget = fBudget - fUsed
                        end
                    end
                end
            end
        end
    end

    if digest == myDigest then
        peer.inSync = true
        state.peerExactDigest[sender] = nil
        if chan == "WHISPER" or chan == "BNET" then
            noteFriendIdleMatch(sender, myDigest, mNow)
            -- 2-way discovery ACK: when an unseen friend probes us while both stores match (e.g. empty at login),
            -- reply once so the prober confirms us as an AzNet bridge instead of backing off as a non-adopter.
            if not prevSeen and not weSentRecently then
                noteFriendBeacon(sender, mNow, myDigest, true)
                local uChan, uTarget = Y.PeerChannel(sender)
                enqueueBeacon(uChan, uTarget, Wire.PRI_LOW, "BREP_" .. sender, sender)
            end
        end
        if state.servingPeers[sender] or state.catchUpChosen[sender] then clearCatchUp() end
        state.slottedSync[sender] = nil
        state.peerFollowUp[sender] = nil
        state.peerStalePair[sender] = nil
        if not (chan == "GUILD" and needGuildV2Reply) then
            suppressChannelTimer(chan, mNow, true)
        end
        return
    end

    if peerCount >= myCount then
        if chan == "GUILD" then state.guildBeaconInt = Y.BEACON_GUILD_SEC; state.guildIntAt = mNow
        elseif chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then state.groupBeaconInt = Y.BEACON_GUILD_SEC; state.groupIntAt = mNow end
    end

    local fullCrowd = max(crowd, crowdSize(chan, mNow))
    local senderIsNewcomer = (peerCount == 0) or (myCount - peerCount >= Y.CATCHUP_DIFF)
    if chan == "WHISPER" or chan == "BNET" then
        if peerBuckets and peerCount > 0 and myCount > 0 and math.abs(myCount - peerCount) <= 8
            and state.peerExactDigest[sender] ~= digest then
            local exact, peerHasExtra = Store.ExactMissingForBuckets(peerBuckets, rawDigest, isLegacyV1)
            if exact and #exact > 0 then
                if #exact > 1 and (state.peerInterest[sender] ~= nil or (type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true)) then
                    local fav, oth = {}, {}
                    for i = 1, #exact do
                        if isPeerInterestedEnv(sender, exact[i]) then fav[#fav + 1] = exact[i] else oth[#oth + 1] = exact[i] end
                    end
                    if #fav > 0 and #oth > 0 then
                        exact = {}
                        for i = 1, #fav do exact[#exact + 1] = fav[i] end
                        for i = 1, #oth do exact[#exact + 1] = oth[i] end
                    end
                end
                state.peerExactDigest[sender] = digest
                noteInboundAt(sender, arrivedAt or mNow, mNow)
                Wire.DropServeTo(chan, chan == "BNET" and stateBNet.byPeer[sender] or sender, "EXACT")
                local sendBrep = peerHasExtra
                    and mNow - (state.peerBeaconReplyAt[sender] or -999) >= 8.0
                    and mNow - (state.peerBeaconSentAt[sender] or -999) >= 8.0
                local budget = sendBrep and (Y.SYNC_MAX_FRAMES - 1) or Y.SYNC_MAX_FRAMES
                if sendBrep then
                    state.peerBeaconReplyAt[sender] = mNow
                    state.peerBeaconSentAt[sender] = mNow
                    local uChan, uTarget = Y.PeerChannel(sender)
                    enqueueBeacon(uChan, uTarget, Wire.PRI_LOW, "BREP_" .. sender, sender)
                end
                local used, sentExact = 0, 0
                for i = 1, #exact do
                    local fUsed, capped = sendEnvelopeTo(sender, exact[i], nil, i == 1, budget - used, false, "EXACT")
                    if capped then break end
                    used = used + fUsed
                    sentExact = sentExact + 1
                end
                if sentExact > 0 then
                    A.Emit("sync", sender, sentExact)
                end
                return
            end
        end
        if senderIsNewcomer then
            if mNow - (state.peerBeaconReplyAt[sender] or -999) >= Y.SYNC_PEER_MIN_INTERVAL then
                state.peerBeaconReplyAt[sender] = mNow
                state.peerBeaconSentAt[sender] = mNow
                local uChan, uTarget = Y.PeerChannel(sender)
                enqueueBeacon(uChan, uTarget, Wire.PRI_LOW, "BREP_" .. sender, sender)
            end
        else
            Y.SendSyncSummary(sender, digest)
        end
    elseif myCount > peerCount then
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
        suppressChannelTimer(chan, mNow - 45)
        local activeSrv, chosenSrv = pruneServingPeers(mNow, myDigest)
        if (myCount == 0 and peerCount > 0) or (peerCount - myCount >= Y.CATCHUP_DIFF) then
            latchCatchUp(mNow)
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
end

local function sq0Allowed(sender, myCount, mNow)
    local isLarge = myCount > Store.BLOOM_MAX_PER_SHARD
    local sqCap = isLarge and 1 or 2
    local sqPeriod = isLarge and Y.SYNC_PEER_MIN_INTERVAL or 2.5
    local rec = state.peerLastSQ0At[sender]
    if not rec then
        local nSQ, oldestK, oldestAt = 0, nil, nil
        for k, v in pairs(state.peerLastSQ0At) do
            nSQ = nSQ + 1
            if not oldestAt or (v.at or 0) < oldestAt then oldestK, oldestAt = k, v.at or 0 end
        end
        if nSQ >= 256 and oldestK then state.peerLastSQ0At[oldestK] = nil end
        rec = { at = mNow, tokens = sqCap }
        state.peerLastSQ0At[sender] = rec
    else
        local dt = max(0, mNow - rec.at)
        rec.at = mNow
        rec.tokens = min(sqCap, rec.tokens + dt / sqPeriod)
    end
    if rec.tokens < 1 then return false end
    rec.tokens = rec.tokens - 1
    return true
end

local function gsqAllowed(sender, mNow)
    local rec = state.peerLastGSQAt[sender]
    if not rec then
        local nGSQ, oldestK, oldestAt = 0, nil, nil
        for k, v in pairs(state.peerLastGSQAt) do
            nGSQ = nGSQ + 1
            if not oldestAt or (v.at or 0) < oldestAt then oldestK, oldestAt = k, v.at or 0 end
        end
        if nGSQ >= 256 and oldestK then state.peerLastGSQAt[oldestK] = nil end
        rec = { at = mNow, tokens = 2 }
        state.peerLastGSQAt[sender] = rec
    else
        local dt = max(0, mNow - rec.at)
        rec.at = mNow
        rec.tokens = min(2, rec.tokens + dt / 5.0)
    end
    if rec.tokens < 1 then return false end
    rec.tokens = rec.tokens - 1
    return true
end

local function finishRealmSummaryServe(sender, sKind, sIdx, sBits, shardTag, rawPeerDigest, effPeerDigest, missing, peerHasKey, commonDigest, commonV1Digest, remShardSum, remShardCnt, peerShardSum, peerShardCnt, viaGuild, isLegacyV1, mNow)
    local myDigest, myCount = Store.Digest()
    local pRec = A.RealmDB().peers[sender]
    local peerCnt = (pRec and pRec.envCount) or nil
    local shardSubset = (commonDigest == rawPeerDigest)
        or (commonV1Digest ~= nil and commonV1Digest == rawPeerDigest and rawPeerDigest ~= "0000000000000000")
        or (rawPeerDigest == "0000000000000000")
        or (peerCnt == 0)
    if not shardSubset and peerShardSum ~= nil and peerShardCnt ~= nil then
        if peerShardSum == remShardSum and peerShardCnt == remShardCnt then shardSubset = true end
    end
    if not shardSubset and sBits > 0 and sBits <= 3 then
        local pb = state.peerBuckets[sender]
        if pb and pb.digest == effPeerDigest then
            local pMod = 2 ^ sBits
            local pSum, pCnt = 0, 0
            for b = 1, 8 do
                if (b - 1) % pMod == sIdx then
                    pSum = (pSum + pb.b.sums[b]) % 65521
                    pCnt = (pCnt + pb.b.cnts[b]) % 256
                end
            end
            if pSum == remShardSum and pCnt == remShardCnt then shardSubset = true end
        end
    end
    local wantReplyA = (sKind == "Q" and not shardSubset and A.DB().cfg.whisperSync)
    peerCnt = peerCnt or 0
    pruneServingPeers(mNow, myDigest)
    if (myCount == 0 and peerCnt > 0) or (peerCnt - myCount >= Y.CATCHUP_DIFF) then
        latchCatchUp(mNow)
    end
    local okSlot, retrySlotWait = true, nil
    if wantReplyA and state.catchUpUntil then
        local ok, _, _, wait = acquireServingSlot(sender, mNow, myDigest, true)
        okSlot, retrySlotWait = ok, wait
    end
    local needReplyA = wantReplyA and okSlot
    local frameBudget = needReplyA and (Y.SYNC_MAX_FRAMES - 1) or Y.SYNC_MAX_FRAMES
    local framesUsed, sentItems = 0, 0
    for i = 1, #missing do
        if framesUsed >= frameBudget then break end
        local used, capped = sendEnvelopeTo(sender, missing[i], peerHasKey, sentItems == 0, frameBudget - framesUsed, viaGuild, shardTag)
        if not capped then
            framesUsed = framesUsed + used
            sentItems = sentItems + 1
        end
    end
    if needReplyA then
        local myBits = Store.BloomShardBits(0)
        local myMod = 2 ^ myBits
        local aIdx = sIdx % myMod
        state.peerShardCursor[sender] = (aIdx + 1) % myMod
        state.peerRxSinceSync[sender] = 0
        state.peerRxFramesSinceSync[sender] = 0
        local aKey = "SA_" .. sender .. ":" .. tostring(aIdx)
        local aChan, aTarget
        if viaGuild then aChan, aTarget = "GUILD", nil else aChan, aTarget = Y.PeerChannel(sender) end
        state.peerFollowUp[sender] = {
            dueAt = mNow + Y.SYNC_PEER_FOLLOWUP_SEC,
            peerDigest = effPeerDigest,
            lastShardIdx = aIdx,
            shardBits = myBits,
            shardsRemaining = 0,
            sKind = "A",
            qChan = aChan,
            qTarget = aTarget,
            qKey = aKey,
        }
        enqueueSyncSummary("A", aIdx, myBits, aChan, aTarget, sender, effPeerDigest, aKey, false)
    elseif wantReplyA and not okSlot and not state.peerFollowUp[sender] then
        state.peerFollowUp[sender] = {
            dueAt = mNow + (retrySlotWait or 8.0),
            peerDigest = effPeerDigest,
            deferred = true,
        }
    end
    if sentItems > 0 then
        A.Emit("sync", sender, sentItems)
    end
end

local function handleV2Control(ent, chan, sender, arrivedAt)
    local mNow = A.MonoTime()
    if isForeign(sender) then
        if ent.t == "beacon" then noteForeignBeacon(chan, sender, mNow) end
        return
    end
    state.lastRxAt = mNow
    local crowd = noteChanCrowd(chan, sender, mNow)

    if ent.t == "beacon" then
        local b = ent.b
        if not b or b.scope ~= A.ScopeTag() then
            noteForeignBeacon(chan, sender, mNow)
            return
        end
        local kid = nil
        if b.pub and b.kid then
            if not Store.PinDirectKey(sender, b.kid, b.pub) then return end
            kid = b.kid
        else
            local pin = A.RealmDB().pins[sender]
            local pinnedKid = (type(pin) == "table" and type(pin.pub) == "string" and pin.pub ~= "" and type(pin.kid) == "string") and pin.kid or nil
            if not pinnedKid then
                state.peerHoldsMyKey[sender] = nil
                if (chan == "WHISPER" or chan == "BNET") and (mNow - (state.peerBeaconReplyAt[sender] or -999) >= 8.0) then
                    state.peerBeaconReplyAt[sender] = mNow
                    state.peerBeaconSentAt[sender] = mNow
                    local uChan, uTarget = Y.PeerChannel(sender)
                    enqueueBeacon(uChan, uTarget, Wire.PRI_LOW, "BREP_" .. sender, sender)
                end
                return
            end
            kid = pinnedKid
        end
        state.peerIsV1[sender] = nil
        if state.peerUsesV1Digest then state.peerUsesV1Digest[sender] = nil end
        state.peerHoldsMyKey[sender] = (b.holdKey == true)
        local learnedFeat = (b.feat and b.feat > 1 and Wire.HasFeat(b.feat, Wire.FEAT_LEGACY)) and b.feat or nil
        if chan == "GUILD" then
            state.guildPeerFeat[sender] = learnedFeat or state.guildPeerFeat[sender] or (Wire.FEAT_LEGACY + Wire.FEAT_V2)
            if learnedFeat and Wire.GetPeerFeatures(sender) ~= Wire.FEAT_LEGACY then
                Wire.SetPeerFeatures(sender, learnedFeat)
            end
        elseif chan == "WHISPER" or chan == "BNET" then
            if learnedFeat then
                Wire.SetPeerFeatures(sender, learnedFeat)
            elseif Wire.GetPeerFeatures(sender) == Wire.FEAT_LEGACY then
                Wire.SetPeerFeatures(sender, Wire.FEAT_LEGACY + Wire.FEAT_V2)
            end
        elseif isGroupChan(chan) and learnedFeat and Wire.GetPeerFeatures(sender) ~= Wire.FEAT_LEGACY then
            Wire.SetPeerFeatures(sender, learnedFeat)
        end
        rememberPeerParts(state.peerParts, "peerPartsCount", sender, b.digest, b.parts)
        local peerBuckets = (b.count > 0 and b.bSum and b.bCnt) and { sums = b.bSum, cnts = b.bCnt } or nil
        -- HARD SCOPE INVARIANT: guild digests & guild D1 partitions ONLY accepted on GUILD!
        local needGuildV2Reply = false
        if chan == "GUILD" and isInGuild() and b.guildDigest then
            needGuildV2Reply = processGuildBeaconState(sender, b.guildDigest, b.guildCount or 0, b.guildParts, crowd, mNow, false) == true
        end
        processAuthenticatedBeacon(chan, sender, kid, b.digest, b.count or 0, peerBuckets, false, crowd, mNow, arrivedAt, needGuildV2Reply)
        return
    end

    if ent.t == "summary" then
        local s = ent.s
        if not s or not s.gcs then return end
        if s.scope == "guild" then
            -- HARD SCOPE INVARIANT: guild GCS summaries NEVER accepted or answered off GUILD!
            if chan ~= "GUILD" or not isInGuild() then return end
            state.peerGuildDigest[sender] = s.digest
            state.guildAnnouncedPeers[sender] = true
            local myAddr = Wire.AddrHash(A.PlayerFullName())
            if not s.addr or s.addr ~= myAddr then
                if s.kind == "Q" and state.slottedGuildSync then
                    local tgtAddr = Wire.AddrHash(state.slottedGuildSync.target)
                    if tgtAddr and s.addr == tgtAddr then
                        state.slottedGuildSync.dueAt = max(state.slottedGuildSync.dueAt, mNow + 3.5)
                    end
                end
                return
            end
            local myGDig = Store.GuildDigest()
            if s.digest == myGDig then return end
            if s.kind == "Q" and not gsqAllowed(sender, mNow) then return end
            local skipTags, staleExcl = verifySummaryExcl("guild", s)
            local missing, _, commonGDig = Store.MissingGuildForGcs(s.gcs, Y.SYNC_BATCH_ITEMS, s.shardIdx, s.shardBits, state.peerInterest[sender], skipTags)
            local wantA = (s.kind == "Q" and (staleExcl or s.shardBits > 0 or commonGDig ~= s.digest) and s.digest ~= "0000000000000000")
            local budget = wantA and (Y.SYNC_MAX_FRAMES - 1) or Y.SYNC_MAX_FRAMES
            local used, sentN = 0, 0
            for i = 1, #missing do
                if used >= budget then break end
                local fUsed, capped = sendEnvelopeTo(sender, missing[i], nil, sentN == 0, budget - used, true, "GSYNC")
                if not capped and fUsed > 0 then
                    used = used + fUsed
                    sentN = sentN + 1
                end
            end
            if wantA then
                local myGBits = (Store.GuildBloomShardBits and Store.GuildBloomShardBits(0)) or 0
                enqueueGuildSummary("A", s.shardIdx % (2 ^ myGBits), myGBits, sender, s.digest, Wire.PRI_LOW, "GSA_" .. sender)
            end
            if staleExcl then
                local gAt = mNow + 0.5
                state.nextGuildBeacon = min(state.nextGuildBeacon or gAt, gAt)
            end
            if sentN > 0 then A.Emit("sync", sender, sentN) end
            return
        end

        local viaGuild = (chan == "GUILD")
        local isUnicast = (chan == "WHISPER" or chan == "BNET")
        if isUnicast and not state.peerIsV1[sender] and not Wire.HasFeat(Wire.GetPeerFeatures(sender), Wire.FEAT_GCS) then
            Wire.SetPeerFeatures(sender, Wire.FEAT_LEGACY + Wire.FEAT_V2 + Wire.FEAT_GCS)
        end
        if not isUnicast then
            local myAddr = Wire.AddrHash(A.PlayerFullName())
            if not viaGuild or not s.addr or s.addr ~= myAddr then
                Y.TouchPeer(sender, nil, chan, s.digest, nil)
                return
            end
        else
            if guildSyncPreferred(sender, mNow) then viaGuild = true end
        end
        noteInboundAt(sender, arrivedAt or mNow, mNow)
        Y.TouchPeer(sender, nil, chan, s.digest, nil)
        state.slottedSync[sender] = nil
        local myDigest, myCount = Store.Digest()
        if s.digest == myDigest then
            if isUnicast then
                local uChan, uTarget = Y.PeerChannel(sender)
                Wire.DropServeTo(uChan, uTarget)
            end
            if state.servingPeers[sender] or state.catchUpChosen[sender] then clearCatchUp() end
            state.peerFollowUp[sender] = nil
            state.peerStalePair[sender] = nil
            return
        end
        if s.kind == "Q" and s.shardBits == 0 and not sq0Allowed(sender, myCount, mNow) then return end
        local shardTag = format("%d.%d", s.shardIdx, s.shardBits)
        if isUnicast then
            local uChan, uTarget = Y.PeerChannel(sender)
            Wire.DropServeTo(uChan, uTarget, shardTag)
        end
        local skipTags, staleExcl = verifySummaryExcl("realm", s)
        local missing, peerHasKey, _, commonDigest, remShardSum, remShardCnt, commonV1Digest =
            Store.MissingForGcs(s.gcs, Y.SYNC_BATCH_ITEMS, s.shardIdx, s.shardBits, state.peerInterest[sender], skipTags)
        finishRealmSummaryServe(sender, s.kind, s.shardIdx, s.shardBits, shardTag, s.digest, s.digest,
            missing, peerHasKey, commonDigest, commonV1Digest, remShardSum, remShardCnt, s.shardSum, s.shardCnt, viaGuild, false, mNow)
        if staleExcl and isUnicast and (mNow - (state.peerBeaconReplyAt[sender] or -999) >= 5.0) then
            state.peerBeaconReplyAt[sender] = mNow
            state.peerBeaconSentAt[sender] = mNow
            local uChan, uTarget = Y.PeerChannel(sender)
            enqueueBeacon(uChan, uTarget, Wire.PRI_LOW, "BREP_" .. sender, sender)
        end
        return
    end

    if ent.t == "pull" then
        local p = ent.p
        if not p or type(p.prefixes) ~= "table" then return end
        local viaGuild = (chan == "GUILD")
        local isUnicast = (chan == "WHISPER" or chan == "BNET")
        if isUnicast and not state.peerIsV1[sender] and Wire.GetPeerFeatures(sender) == Wire.FEAT_LEGACY then
            Wire.SetPeerFeatures(sender, Wire.FEAT_LEGACY + Wire.FEAT_V2)
        end
        if p.scope == "guild" then
            if not viaGuild or not isInGuild() then return end
            if not p.addr or p.addr ~= Wire.AddrHash(A.PlayerFullName()) then return end
        else
            if not isUnicast then
                if not viaGuild or not p.addr or p.addr ~= Wire.AddrHash(A.PlayerFullName()) then return end
            end
        end
        Y.TouchPeer(sender, nil, chan, nil, nil)
        local lookupScope = (p.scope == "guild") and "guild"
            or ((viaGuild and isInGuild()) and "guild_or_realm" or "realm")
        local ansViaGuild = (p.scope == "guild") or (viaGuild and guildSyncPreferred(sender, mNow))
        local envs = Store.EnvelopesByPrefix(p.prefixes, lookupScope, 8)
        if #envs > 1 and (state.peerInterest[sender] ~= nil or (type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true)) then
            local fav, oth = {}, {}
            for i = 1, #envs do
                if isPeerInterestedEnv(sender, envs[i]) then fav[#fav + 1] = envs[i] else oth[#oth + 1] = envs[i] end
            end
            if #fav > 0 and #oth > 0 then
                envs = {}
                for i = 1, #fav do envs[#envs + 1] = fav[i] end
                for i = 1, #oth do envs[#envs + 1] = oth[i] end
            end
        end
        for i = 1, min(8, #envs) do
            local env = envs[i]
            local es = (Store.EnvScope and Store.EnvScope(env)) or "realm"
            sendEnvelopeTo(sender, env, nil, nil, nil, (es == "guild") or ansViaGuild)
        end
        return
    end
end
Wire.SetV2ControlHandler(handleV2Control)

local function handlePayload(line, chan, sender, arrivedAt)
    local tag = sub(line, 1, 2)
    local mNow = A.MonoTime()

    if isForeign(sender) then
        if tag == "B\t" then noteForeignBeacon(chan, sender, mNow) end
        return
    end
    state.lastRxAt = mNow
    local crowd = noteChanCrowd(chan, sender, mNow)

    if tag == "B\t" then
        local verS, scope, kidF, digestF, cntS, maxTs64, pubF, rest =
            string.match(line, "^B\t(%d+)(%u%d)\t([^\t]+)\t([^\t]+)\t(%d+)\t([%w_%-]+)\t([^\t]+)(.*)$")
        if not verS or (rest ~= "" and sub(rest, 1, 1) ~= "\t") then return end
        local vecF, bTail = "", ""
        if rest ~= "" then
            vecF, bTail = string.match(rest, "^\t([^\t]*)(.*)$")
            vecF, bTail = vecF or "", bTail or ""
        end
        local kid, digest = Wire.B64FromWire(kidF, Wire.KID_BYTES), Wire.HexFromWire(digestF, 8)
        local pub = Wire.B64FromWire(pubF, Wire.PUB_BYTES)
        if not kid or not digest or not pub then return end
        if scope ~= A.ScopeTag() then noteForeignBeacon(chan, sender, mNow); return end
        -- The chat server authenticates `sender`: pin the key it announces before updating capability or peer state!
        local pinned = pub and Store.PinDirectKey(sender, kid, pub)
        if not pinned then return end
        local verN = tonumber(verS) or 1
        local isLegacyV1 = false
        state.peerHoldsMyKey[sender] = nil
        if verN <= 1 or verN > 65535 or not Wire.HasFeat(verN, Wire.FEAT_LEGACY) then
            Wire.SetPeerFeatures(sender, Wire.FEAT_LEGACY)
            state.guildPeerFeat[sender] = nil
            state.peerIsV1[sender] = true
            state.peerSentFeat[sender] = nil
            rememberPeerParts(state.peerParts, "peerPartsCount", sender, nil, nil)
            isLegacyV1 = true
        else
            state.peerIsV1[sender] = nil
            if chan == "GUILD" then
                state.guildPeerFeat[sender] = verN
                if Wire.GetPeerFeatures(sender) ~= Wire.FEAT_LEGACY then
                    Wire.SetPeerFeatures(sender, verN)
                end
            elseif chan == "WHISPER" or chan == "BNET" then
                Wire.SetPeerFeatures(sender, verN)
            elseif isGroupChan(chan) and Wire.GetPeerFeatures(sender) ~= Wire.FEAT_LEGACY then
                Wire.SetPeerFeatures(sender, verN)
            end
        end
        local peerCount = tonumber(cntS) or 0
        local peerBuckets = (vecF and vecF ~= "") and Store.DecodeBuckets(Wire.Unesc(vecF)) or nil
        parseTrailingInterest(sender, bTail)
        processAuthenticatedBeacon(chan, sender, kid, digest, peerCount, peerBuckets, isLegacyV1, crowd, mNow, arrivedAt)
        return
    end

    if tag == "S\t" then
        local sKind, digestF, shard, bfF, rest =
            string.match(line, "^S\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)(.*)$")
        if not sKind or (rest ~= "" and sub(rest, 1, 1) ~= "\t") then return end
        local addr, svF, sTail = "", "", ""
        if rest ~= "" then
            addr, svF, sTail = string.match(rest, "^\t([^\t]*)\t?([^\t]*)(.*)$")
            addr, svF, sTail = addr or "", svF or "", sTail or ""
        end
        local rawPeerDigest, bfEnc = Wire.HexFromWire(digestF, 8), Wire.BloomFromWire(bfF)
        if not sKind or not rawPeerDigest or not bfEnc then return end
        local isLegacyV1 = (state.peerIsV1[sender] == true)
        local myDigest, myCount = Store.Digest()
        local effPeerDigest = rawPeerDigest
        if Store.V1Digest and rawPeerDigest ~= myDigest and rawPeerDigest == (Store.V1Digest()) then
            state.peerUsesV1Digest = state.peerUsesV1Digest or {}
            state.peerUsesV1Digest[sender] = true
            if chan == "GUILD" then state.guildHasV1Peer = true end
            effPeerDigest = myDigest
        end
        local viaGuild = (chan == "GUILD")
        local isUnicast = (chan == "WHISPER" or chan == "BNET")
        if not isUnicast then
            if not viaGuild or addr ~= A.PlayerFullName() then
                Y.TouchPeer(sender, nil, chan, effPeerDigest, nil)
                return
            end
        else
            if guildSyncPreferred(sender, mNow) then viaGuild = true end
        end
        local sIdxS, sBitsS = string.match(shard, "^(%d+)%.(%d+)$")
        local sIdx, sBits = tonumber(sIdxS), tonumber(sBitsS)
        if not (sIdx and sBits and sBits >= 0 and sBits <= Store.BLOOM_MAX_BITS and sIdx < (2 ^ sBits)) then return end
        noteInboundAt(sender, arrivedAt or mNow, mNow)
        Y.TouchPeer(sender, nil, chan, effPeerDigest, nil)
        parseTrailingInterest(sender, sTail)
        state.slottedSync[sender] = nil
        if effPeerDigest == myDigest then
            if isUnicast then
                local uChan, uTarget = Y.PeerChannel(sender)
                Wire.DropServeTo(uChan, uTarget)
            end
            if state.servingPeers[sender] or state.catchUpChosen[sender] then clearCatchUp() end
            state.peerFollowUp[sender] = nil
            state.peerStalePair[sender] = nil
            return
        end
        if sKind == "Q" and sBits == 0 and not sq0Allowed(sender, myCount, mNow) then return end
        local bf = Crypto.BloomDecode(bfEnc)
        if not bf then return end
        if isUnicast then
            local uChan, uTarget = Y.PeerChannel(sender)
            Wire.DropServeTo(uChan, uTarget, shard)
        end
        local missing, peerHasKey, _, commonDigest, remShardSum, remShardCnt, commonV1Digest =
            Store.MissingForBloom(bf, Y.SYNC_BATCH_ITEMS, sIdx, sBits, state.peerInterest[sender])
        local pShardSum, pShardCnt = nil, nil
        if svF and svF ~= "" then
            local svRaw = Wire.Unesc(svF)
            if #svRaw == 3 then
                local hi, lo, rc = string.byte(svRaw, 1, 3)
                pShardSum, pShardCnt = hi * 256 + lo, rc
            end
        end
        finishRealmSummaryServe(sender, sKind, sIdx, sBits, shard, rawPeerDigest, effPeerDigest,
            missing, peerHasKey, commonDigest, commonV1Digest, remShardSum, remShardCnt, pShardSum, pShardCnt, viaGuild, isLegacyV1, mNow)
        return
    end

    if tag == "G\t" then
        -- Guild-scoped anti-entropy: strictly GUILD channel only (never accepted or answered off GUILD).
        if chan ~= "GUILD" or not isInGuild() then return end
        local gSub = sub(line, 3, 4)
        local isLegacyV1 = (state.peerIsV1[sender] == true)
        if gSub == "B\t" then
            local dgF, cntS = string.match(line, "^G\tB\t([^\t]+)\t(%d+)")
            local peerGDig = dgF and Wire.HexFromWire(dgF, 8) or nil
            local peerGCnt = tonumber(cntS) or 0
            if not peerGDig then return end
            processGuildBeaconState(sender, peerGDig, peerGCnt, nil, crowd, mNow, isLegacyV1)
            return
        elseif gSub == "S\t" then
            local sKind, dgF, shard, bfF, addr = string.match(line, "^G\tS\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)\t?([^\t]*)")
            local peerGDig = dgF and Wire.HexFromWire(dgF, 8) or nil
            local bfEnc = bfF and Wire.BloomFromWire(bfF) or nil
            if not (sKind and peerGDig and shard and bfEnc) then return end
            local sIdxS, sBitsS = string.match(shard, "^(%d+)%.(%d+)$")
            local sIdx, sBits = tonumber(sIdxS), tonumber(sBitsS)
            if not (sIdx and sBits and sBits >= 0 and sBits <= Store.BLOOM_MAX_BITS and sIdx < (2 ^ sBits)) then return end
            local myGDig = Store.GuildDigest()
            local effGDig = peerGDig
            if Store.V1GuildDigest and peerGDig ~= myGDig and peerGDig == (Store.V1GuildDigest()) then
                state.peerUsesV1Digest = state.peerUsesV1Digest or {}
                state.peerUsesV1Digest[sender] = true
                state.guildHasV1Peer = true
                effGDig = myGDig
            end
            state.peerGuildDigest[sender] = effGDig
            state.guildAnnouncedPeers[sender] = true
            if addr ~= A.PlayerFullName() then
                if sKind == "Q" and state.slottedGuildSync and state.slottedGuildSync.target == addr then
                    state.slottedGuildSync.dueAt = max(state.slottedGuildSync.dueAt, mNow + 3.5)
                end
                return
            end
            if effGDig == myGDig then return end
            if sKind == "Q" and not gsqAllowed(sender, mNow) then return end
            local bf = Crypto.BloomDecode(bfEnc)
            if not bf then return end
            local missing, _, commonGDig, commonV1GDig = Store.MissingGuildForBloom(bf, Y.SYNC_BATCH_ITEMS, sIdx, sBits, state.peerInterest[sender])
            local subsetMatch = (commonGDig == peerGDig) or (commonV1GDig ~= nil and commonV1GDig == peerGDig and peerGDig ~= "0000000000000000")
            local wantA = (sKind == "Q" and (sBits > 0 or not subsetMatch) and peerGDig ~= "0000000000000000")
            local budget = wantA and (Y.SYNC_MAX_FRAMES - 1) or Y.SYNC_MAX_FRAMES
            local used, sentN = 0, 0
            for i = 1, #missing do
                if used >= budget then break end
                local fUsed, capped = sendEnvelopeTo(sender, missing[i], nil, sentN == 0, budget - used, true, "GSYNC")
                if not capped and fUsed > 0 then
                    used = used + fUsed
                    sentN = sentN + 1
                end
            end
            if wantA then
                local myGBits = (Store.GuildBloomShardBits and Store.GuildBloomShardBits(0)) or 0
                enqueueGuildSummary("A", sIdx % (2 ^ myGBits), myGBits, sender, effGDig, Wire.PRI_LOW, "GSA_" .. sender)
            end
            if sentN > 0 then A.Emit("sync", sender, sentN) end
            return
        end
        return
    end

    if tag == "X\t" then
        -- Unstored E0 ephemeral class: direct server-authenticated sender, scope-checked, zero Store/SV/digest/GC cost.
        local verS, rScope, scCode, seq, rest = string.match(line, "^X\t(%d+)(%u%d)\t([gpfr])\t([%w_%-]+)\t(.+)$")
        if not verS then return end
        if rScope ~= A.ScopeTag() then noteForeignBeacon(chan, sender, mNow); return end
        local ephemScope = (scCode == "g" and "guild") or (scCode == "p" and "group")
            or (scCode == "f" and "friends") or (scCode == "r" and "realm") or nil
        if not ephemScope then return end
        if ephemScope == "guild" then
            if chan ~= "GUILD" or not isInGuild() then return end
        elseif ephemScope == "group" then
            if not isGroupChan(chan) then return end
        elseif ephemScope == "friends" then
            if (chan ~= "WHISPER" and chan ~= "BNET") or not isFriendPeer(sender) then return end
        else
            if (chan == "WHISPER" or chan == "BNET") and not isFriendPeer(sender) then return end
            if chan ~= "GUILD" and not isGroupChan(chan) and chan ~= "WHISPER" and chan ~= "BNET" then return end
        end
        if Store.IsMuted(sender, nil) then return end
        local seqKey = sender .. "\t" .. seq
        local prevSeqAt = state.ephemSeenSeq[seqKey]
        if prevSeqAt and (mNow - prevSeqAt) <= 60 then return end
        if not prevSeqAt then
            if state.ephemSeenSeqCount >= Y.MAX_EPHEMERAL_CACHE then
                local oldestSK, oldestSAt = nil, nil
                for k, at in pairs(state.ephemSeenSeq) do
                    if mNow - at > 60 then
                        state.ephemSeenSeq[k] = nil
                        state.ephemSeenSeqCount = max(0, state.ephemSeenSeqCount - 1)
                    elseif not oldestSAt or at < oldestSAt then
                        oldestSK, oldestSAt = k, at
                    end
                end
                if state.ephemSeenSeqCount >= Y.MAX_EPHEMERAL_CACHE and oldestSK then
                    state.ephemSeenSeq[oldestSK] = nil
                    state.ephemSeenSeqCount = max(0, state.ephemSeenSeqCount - 1)
                end
            end
            state.ephemSeenSeqCount = state.ephemSeenSeqCount + 1
        end
        state.ephemSeenSeq[seqKey] = mNow
        local pos, n, count = 1, #rest, 0
        while pos <= n and count < 8 do
            if count > 0 then
                if sub(rest, pos, pos) ~= "\t" then break end
                pos = pos + 1
            end
            local colon = find(rest, ":", pos, true)
            if not colon then break end
            local lenStr = sub(rest, pos, colon - 1)
            if not find(lenStr, "^%d+$") then break end
            local eLen = tonumber(lenStr)
            if not eLen or eLen < 2 or eLen > 245 or colon + eLen > n then break end
            local entryStr = sub(rest, colon + 1, colon + eLen)
            pos = colon + eLen + 1
            count = count + 1
            local rawApp, rawKey, pPack = string.match(entryStr, "^([^\t]+)\t([^\t]*)\t(.*)$")
            if rawApp and rawKey ~= nil and pPack ~= nil then
                local cleanApp = A.SanitizeSlug(rawApp, (A.LIMITS and A.LIMITS.MAX_APP_LEN) or 16)
                local cleanKey = A.SanitizeSlug(rawKey, 16)
                if cleanApp ~= "" and cleanApp == rawApp and cleanKey == rawKey then
                    local cleanPayload = A.SanitizeText(A.UnpackText(pPack), Y.MAX_EPHEMERAL_LEN, true)
                    if cleanPayload ~= "" then
                        -- Bounded per-(sender, app) live key cap (<= 8) + per-slot flood guard (in-memory only)
                        local saKey = sender .. "\t" .. cleanApp
                        local fullKey = saKey .. "\t" .. cleanKey
                        local rec = state.ephemIn[fullKey]
                        local allow = true
                        if not rec then
                            -- Prune expired entries before checking caps
                            if state.ephemInCount > 0 then
                                for k, v in pairs(state.ephemIn) do
                                    if v.exp <= mNow then
                                        state.ephemIn[k] = nil
                                        state.ephemInCount = max(0, state.ephemInCount - 1)
                                        local sak = v.senderApp
                                        if sak and state.ephemInAppKeys[sak] then
                                            local c = state.ephemInAppKeys[sak] - 1
                                            state.ephemInAppKeys[sak] = c > 0 and c or nil
                                        end
                                    end
                                end
                            end
                            local appKeys = state.ephemInAppKeys[saKey] or 0
                            if appKeys >= 8 then
                                allow = false
                            else
                                if state.ephemInCount >= Y.MAX_EPHEMERAL_CACHE then
                                    local oldestK, oldestAt = nil, nil
                                    for k, v in pairs(state.ephemIn) do
                                        if not oldestAt or v.at < oldestAt then oldestK, oldestAt = k, v.at end
                                    end
                                    if oldestK then
                                        local oldV = state.ephemIn[oldestK]
                                        state.ephemIn[oldestK] = nil
                                        state.ephemInCount = max(0, state.ephemInCount - 1)
                                        if oldV and oldV.senderApp and state.ephemInAppKeys[oldV.senderApp] then
                                            local c = state.ephemInAppKeys[oldV.senderApp] - 1
                                            state.ephemInAppKeys[oldV.senderApp] = c > 0 and c or nil
                                        end
                                    end
                                end
                                rec = { at = mNow, tokens = 1, exp = mNow + 300, senderApp = saKey }
                                state.ephemIn[fullKey] = rec
                                state.ephemInCount = state.ephemInCount + 1
                                state.ephemInAppKeys[saKey] = appKeys + 1
                            end
                        else
                            local dt = max(0, mNow - rec.at)
                            rec.at = mNow
                            rec.exp = mNow + 300
                            rec.tokens = min(2, rec.tokens + dt * 2.0)
                            if rec.tokens < 1 then
                                allow = false
                            else
                                rec.tokens = rec.tokens - 1
                            end
                        end
                        if allow then
                            A.Emit("ephemeral", {
                                app = cleanApp,
                                scope = ephemScope,
                                payload = cleanPayload,
                                body = cleanPayload,
                                key = cleanKey,
                                sender = sender,
                                author = sender,
                                shortAuthor = A.ShortName(sender),
                                chan = chan,
                                ts = A.Now(),
                                trust = Store.TRUST_DIRECT,
                                verified = true,
                            })
                        end
                    end
                end
            end
        end
        return
    end

    if tag == "W\t" then
        local list, rest = string.match(line, "^W\t([^\t]*)(.*)$")
        if not list or (rest ~= "" and sub(rest, 1, 1) ~= "\t") then return end
        local addr = (rest ~= "") and string.match(rest, "^\t([^\t]*)") or ""
        local viaGuild = (chan == "GUILD")
        local viaGroup = isGroupChan(chan)
        if viaGuild or viaGroup then
            -- Someone already asked for this item on the shared broadcast channel: its answer reaches us too.
            for id in gmatch(list, "[%w_%-]+") do Wire.CancelEcho("W" .. id, chan) end
        end
        if chan ~= "WHISPER" and chan ~= "BNET" and ((not viaGuild and not viaGroup) or addr ~= A.PlayerFullName()) then return end
        if not viaGroup then
            Y.TouchPeer(sender, nil, chan, nil, nil)
        end
        local ansViaGuild = viaGuild and guildSyncPreferred(sender, mNow)
        local envs = {}
        local scanned = 0
        for id in gmatch(list, "[%w_%-]+") do
            scanned = scanned + 1
            if scanned > 32 then break end
            if sub(id, 1, 2) ~= "K_" then        -- (certs are no longer requested or sent)
                local env = Store.RawEnvelope(id)
                if env then envs[#envs + 1] = env end
            end
        end
        if #envs > 1 and (state.peerInterest[sender] ~= nil or (type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true)) then
            local fav, oth = {}, {}
            for i = 1, #envs do
                if isPeerInterestedEnv(sender, envs[i]) then fav[#fav + 1] = envs[i] else oth[#oth + 1] = envs[i] end
            end
            if #fav > 0 and #oth > 0 then
                envs = {}
                for i = 1, #fav do envs[#envs + 1] = fav[i] end
                for i = 1, #oth do envs[#envs + 1] = oth[i] end
            end
        end
        local sent = 0
        for i = 1, #envs do
            if sent >= 10 then break end
            local env = envs[i]
            local envScope = (Store.EnvScope and Store.EnvScope(env)) or "realm"
            if envScope == "realm" and not viaGroup then
                sendEnvelopeTo(sender, env, nil, nil, nil, ansViaGuild)
                sent = sent + 1
            elseif envScope == "guild" and viaGuild and isInGuild() and (not Store.IsCurrentGuildEnv or Store.IsCurrentGuildEnv(env)) then
                sendEnvelopeTo(sender, env, nil, nil, nil, true)
                sent = sent + 1
            elseif envScope == "group" and viaGroup and activeGroupChannel() == chan and Store.IsCurrentGroupEnv(env) then
                Wire.Enqueue(Wire.EncodeEnvelope(env), chan, nil, Wire.PRI_LOW, env.id, true, {
                    app = Store.EnvApp and Store.EnvApp(env) or "__unscoped__",
                    from = (state.itemFrom and state.itemFrom[env.id]) or ((env.author == A.PlayerFullName()) and "self" or sender),
                    ts = env.ts, sig = env.sig, wire = env.wire, interactive = false,
                })
                sent = sent + 1
            elseif envScope == "friends" and (chan == "WHISPER" or chan == "BNET") and scopeAllowedOut("friends", chan, sender, env.author) then
                sendEnvelopeTo(sender, env, nil, nil, nil, false)
                sent = sent + 1
            end
        end
        return
    end

    if tag == "K\t" then
        local cert = Wire.DecodeCert(line)
        if not cert then return end
        noteInboundAt(sender, arrivedAt or mNow, mNow)
        if chan == "WHISPER" or chan == "BNET" or (chan == "GUILD" and state.peerFollowUp[sender]) then
            state.peerRxFramesSinceSync[sender] = (state.peerRxFramesSinceSync[sender] or 0) + 1
        end
        local ok, why = Store.IngestCert(cert, sender)
        local verifiedKid = (ok or why == "known") and (sender == cert.author) and cert.kid or nil
        Y.TouchPeer(sender, verifiedKid, chan, nil, nil)
        if ok or why == "known" then
            if chan == "GUILD" or chan == "PARTY" or chan == "RAID" or chan == "INSTANCE_CHAT" then
                state.certSentAt[certChanKey(chan, nil, cert.kid)] = mNow
            end
            Wire.CancelEcho("K_" .. cert.kid, chan)
            Wire.CancelEcho("WK_" .. cert.kid, chan)
            notePeerCert(sender, cert.kid)
        end
        if ok or why == "shadowed by direct key" then
            -- The key is refused for good (or admitted): let the store put the parked envelopes into its negative cache
            -- (it now answers "rejected key" instead of "missing cert") instead of asking for the cert again.
            flushPendingForCert(cert.author, cert.kid)
        end
        return
    end

    if tag == "E\t" then
        local env = Wire.DecodeEnvelope(line)
        if not env then return end
        local envScope = (Store.EnvScope and Store.EnvScope(env)) or env.scope or "realm"
        if not scopeAllowedIn(envScope, chan, sender, env.author) then
            return
        end
        noteInboundAt(sender, arrivedAt or mNow, mNow)
        if envScope == "realm" and (chan == "WHISPER" or chan == "BNET" or (chan == "GUILD" and state.peerFollowUp[sender])) then
            state.peerRxSinceSync[sender] = (state.peerRxSinceSync[sender] or 0) + 1
            local fcTarget = (chan == "BNET") and stateBNet.byPeer[sender] or ((chan == "WHISPER") and sender or nil)
            state.peerRxFramesSinceSync[sender] = (state.peerRxFramesSinceSync[sender] or 0) + Wire.FrameCount(line, chan, fcTarget)
        end
        local expectedId = Store.MakeEnvId(env.kind, env.author, env.kid, env.ts, env.wire)

        -- The envelope carries its author's key: there is no cert to wait for or to request.
        local preDigest = Store.Digest()
        local ok, reason = Store.IngestEnvelope(env, sender)
        local verifiedKid = (ok and sender == env.author) and env.kid or nil
        Y.TouchPeer(sender, verifiedKid, chan, nil, nil)
        if ok or reason == "duplicate" then
            if chan == "GUILD" and state.pendingGuildRelay[expectedId] then
                local pRec = state.pendingGuildRelay[expectedId]
                local shouldClear = true
                if env.kind == "V" and pRec.env then
                    local exactSame = (env.ts == pRec.env.ts) and (env.wire == pRec.env.wire) and (env.sig == pRec.env.sig)
                    shouldClear = exactSame or voteBeatsEnv(env, pRec.env)
                end
                if shouldClear then
                    state.pendingGuildRelay[expectedId] = nil
                    state.pendingGuildRelayCount = max(0, state.pendingGuildRelayCount - 1)
                end
            end
            if env.kind == "V" then
                Wire.CancelEcho(expectedId, chan, env.ts, env.sig, env.wire)
            else
                Wire.CancelEcho(expectedId, chan)
            end
            Wire.CancelEcho("W" .. expectedId, chan)
        end
        if ok and type(reason) == "table" then
            local stored = reason
            local storedScope = (Store.EnvScope and Store.EnvScope(stored)) or "realm"
            noteItemFrom(stored.id, sender)
            if storedScope ~= "realm" then
                -- Non-realm scopes ("guild", "group", "friends") NEVER relay to bridges or other channels and never alter realm digests.
                if stored.kind == "R" and stored.data and stored.data.root and not Store.RawEnvelope(stored.data.root) then
                    if storedScope == "guild" and chan == "GUILD" then
                        Y.RequestMissing(sender, { stored.data.root }, true)
                    elseif storedScope == "group" and isGroupChan(chan) and activeGroupChannel() == chan then
                        Wire.Enqueue("W\t" .. stored.data.root .. "\t" .. sender, chan, nil, Wire.PRI_NORMAL, "W" .. stored.data.root)
                    end
                end
                return
            end
            local postDigest, postCount = Store.Digest()
            local pSender = A.RealmDB().peers[sender]
            if pSender and pSender.digest == preDigest and (pSender.lastSeen or 0) >= state.loginWallAt then
                pSender.digest = postDigest
                pSender.envCount = postCount
            end
            if (chan == "WHISPER" or chan == "BNET" or chan == "GUILD") and state.servingPeers[sender] then
                state.servingPeers[sender].untilAt = min(state.catchUpMax or (mNow + 90), mNow + Y.SERVING_PEER_LEASE)
                if state.catchUpUntil then
                    state.catchUpUntil = min(state.catchUpMax or (mNow + 90), max(state.catchUpUntil, mNow + 30))
                end
                local pSrv = A.RealmDB().peers[sender]
                if pSrv and pSrv.digest and pSrv.digest == postDigest then
                    clearCatchUp()
                end
            end
            -- Echo-cancelled guild relay ONLY for fresh live unicast items from OFF-GUILD peers (never re-broadcasting
            -- items pulled from a guildmate or historical sync items onto GUILD):
            local queuedGuildRelay = false
            local gCrowdNow = isInGuild() and crowdSize("GUILD", mNow) or 0
            local existingRelay = state.pendingGuildRelay[stored.id]
            if (chan == "WHISPER" or chan == "BNET") and not state.catchUpUntil and gCrowdNow >= 2
                and not isSameGuildPeer(sender, mNow)
                and (stored.ts or 0) >= (state.loginWallAt - 5)
                and (A.Now() - (stored.ts or 0) <= Y.GUILD_RELAY_MAX_AGE)
                and ((existingRelay and stored.kind == "V" and voteBeatsEnv(stored, existingRelay.env))
                    or (not existingRelay and state.pendingGuildRelayCount < 24)) then
                if existingRelay then
                    existingRelay.env = stored
                else
                    local isPost = (stored.kind == "P")
                    local gSpan = isPost and min(28.0, 9.0 + gCrowdNow * 0.5) or min(16.0, 3.0 + gCrowdNow * 0.18)
                    state.pendingGuildRelay[stored.id] = {
                        env = stored,
                        dueAt = mNow + (isPost and 1.5 or 1.0) + random() * gSpan,
                    }
                    state.pendingGuildRelayCount = state.pendingGuildRelayCount + 1
                end
                queuedGuildRelay = true
            end
            -- Scoped cross-bridge relay: ONLY nudge bridges OTHER than the channel/peer it arrived on,
            -- and ONLY when we actually hold a cross-bridge link!
            local hasBridge = not state.catchUpUntil and (isInGuild() or (A.DB().cfg.friendBridge and (next(stateBNet.byPeer) ~= nil or #Y.ScanCharFriends() > 0)))
            local needGuild = (chan ~= "GUILD") and (not queuedGuildRelay)
            local isUni = (chan == "WHISPER" or chan == "BNET")
            if hasBridge and not state.dirtyBridgeAt then
                local wait = (stored.kind == "V") and jitter(5.0, 4.0) or jitter(2.5, 2.5)
                state.dirtyBridgeAt = max(mNow + wait, state.lastDirtySent + 12.0)
                state.dirtyFromChan = chan
                state.dirtyFromPeer = sender
                state.dirtyGuildRelayed = queuedGuildRelay
                state.dirtyNeedsGuild = needGuild
                state.dirtyHasUni = isUni
                state.dirtySingleEnv = stored
                state.dirtyPrevDigest = preDigest
            elseif state.dirtyBridgeAt then
                state.dirtySingleEnv = false
                state.dirtyPrevDigest = nil
                if state.dirtyFromChan ~= chan then state.dirtyFromChan = "MIXED" end
                if state.dirtyFromPeer ~= sender then state.dirtyFromPeer = nil end
                if queuedGuildRelay then state.dirtyGuildRelayed = true end
                if needGuild then state.dirtyNeedsGuild = true end
                if isUni then state.dirtyHasUni = true end
            end
            local sfu = state.peerFollowUp[sender]
            local walkingShards = sfu and not sfu.deferred and (sfu.shardsRemaining or 0) > 0
            local rApp = stored.app or (stored.data and stored.data.app) or nil
            local rFav = rApp and type(A.IsAppRegistered) == "function" and A.IsAppRegistered(rApp) == true
            if not state.catchUpUntil and (not walkingShards or rFav) and stored.kind == "R" and stored.data and stored.data.root and not Store.RawEnvelope(stored.data.root) then
                Y.RequestMissing(sender, { stored.data.root }, chan == "GUILD")
            end
        end
        return
    end
end

Wire.SetHandler(handlePayload)

local function shardStillDiffers(peerName, peerDigest, sIdx, bits)
    if bits == nil or bits > 3 then return nil end
    local pb = peerName and state.peerBuckets[peerName]
    if not pb or not peerDigest or pb.digest ~= peerDigest then return nil end
    local mod = 2 ^ bits
    local pSum, pCnt = 0, 0
    for b = 1, 8 do
        if mod == 1 or ((b - 1) % mod) == sIdx then
            pSum = (pSum + pb.b.sums[b]) % 65521
            pCnt = (pCnt + pb.b.cnts[b]) % 256
        end
    end
    local mySum, myCnt = Store.ShardDigest(sIdx, bits)
    return (pSum ~= mySum) or (pCnt ~= myCnt)
end

-------------------------------------------------------------------------------
--  Periodic Heartbeat (Trickle Beacons, Slotted Sync Drain, Bootstrap Probes)
-------------------------------------------------------------------------------
local EPHEM_SCOPE_CODE = { guild = "g", group = "p", friends = "f", realm = "r" }

local function putEphemLastSent(lsKey, mNow, piggyAt)
    local rec = state.ephemLastSentAt[lsKey]
    if rec then
        rec.at = mNow
        if piggyAt ~= nil then rec.piggyAt = piggyAt end
        return rec
    end
    if state.ephemLastSentCount >= Y.MAX_EPHEMERAL_CACHE then
        local oldestK, oldestAt = nil, nil
        for k, v in pairs(state.ephemLastSentAt) do
            if not oldestAt or v.at < oldestAt then oldestK, oldestAt = k, v.at end
        end
        if oldestK then
            state.ephemLastSentAt[oldestK] = nil
            state.ephemLastSentCount = max(0, state.ephemLastSentCount - 1)
        end
    end
    rec = { at = mNow, piggyAt = piggyAt or -999 }
    state.ephemLastSentAt[lsKey] = rec
    state.ephemLastSentCount = state.ephemLastSentCount + 1
    return rec
end

local function buildEphemeralFrames(scope, entries, isDryRun)
    local scCode = EPHEM_SCOPE_CODE[scope]
    if not scCode or #entries == 0 then return {} end
    local function nextPrefix()
        local seqStr
        if isDryRun then
            seqStr = "___"
        else
            state.ephemSeq = (state.ephemSeq + 1) % 262144
            seqStr = A.EncodeInt(state.ephemSeq)
        end
        return "X\t" .. tostring(A.VERSION) .. A.ScopeTag() .. "\t" .. scCode .. "\t" .. seqStr
    end
    local frames = {}
    local prefix = nextPrefix()
    local curParts = { prefix }
    local curLen = #prefix
    local firstApp = entries[1].app
    local singleDedup = (#entries == 1) and ("E0:" .. scope .. ":" .. entries[1].app .. ":" .. entries[1].key) or nil
    for i = 1, #entries do
        local e = entries[i]
        local part = "\t" .. tostring(#e.entry) .. ":" .. e.entry
        if #curParts > 1 and (curLen + #part > Wire.MAX_FRAME) then
            frames[#frames + 1] = { text = concat(curParts), app = firstApp, dedup = nil }
            prefix = nextPrefix()
            curParts = { prefix, part }
            curLen = #prefix + #part
            firstApp = e.app
        else
            curParts[#curParts + 1] = part
            curLen = curLen + #part
        end
    end
    frames[#frames + 1] = { text = concat(curParts), app = firstApp, dedup = (#frames == 0) and singleDedup or nil }
    return frames
end

local function routeEphemeralFrames(scope, frames, isInteractive)
    if #frames == 0 then return end
    local pri = isInteractive and Wire.PRI_HIGH or Wire.PRI_LOW
    local function sendBatch(chan, target)
        for i = 1, #frames do
            local f = frames[i]
            Wire.Enqueue(f.text, chan, target, pri, f.dedup, nil, {
                app = f.app,
                from = "self",
                interactive = isInteractive,
                replaceInPlace = (f.dedup ~= nil),
            })
        end
    end
    if scope == "guild" then
        if isInGuild() then sendBatch("GUILD", nil) end
    elseif scope == "group" then
        local grp = activeGroupChannel()
        if grp then sendBatch(grp, nil) end
    elseif scope == "friends" then
        local friends = collectOnlineFriends(25)
        for i = 1, #friends do sendBatch(friends[i].chan, friends[i].target) end
    elseif scope == "realm" then
        if isInGuild() then sendBatch("GUILD", nil) end
        local grp = activeGroupChannel()
        if grp then sendBatch(grp, nil) end
        local active, _, _, kActive = selectBridges(A.MonoTime())
        local pushCap = isInGuild() and 1 or kActive
        for i = 1, min(#active, pushCap) do
            sendBatch(active[i].chan, active[i].target)
        end
    end
end

local function flushPendingEphemeral(mNow)
    if not ready or A.InLockdown() or state.ephemPendingCount <= 0 then return end
    mNow = mNow or A.MonoTime()
    for scope, slotMap in pairs(state.ephemPending) do
        local list = nil
        for slotKey, item in pairs(slotMap) do
            if mNow >= item.dueAt then
                slotMap[slotKey] = nil
                state.ephemPendingCount = max(0, state.ephemPendingCount - 1)
                putEphemLastSent(scope .. "\t" .. item.app, mNow, nil)
                list = list or {}
                list[#list + 1] = item
            end
        end
        if next(slotMap) == nil then state.ephemPending[scope] = nil end
        if list then
            sort(list, function(a, b)
                if a.app ~= b.app then return a.app < b.app end
                return a.key < b.key
            end)
            local frames = buildEphemeralFrames(scope, list, false)
            routeEphemeralFrames(scope, frames, false)
        end
    end
end

local function flushPendingVotes(mNow)
    if not ready or A.InLockdown() then return end
    mNow = mNow or A.MonoTime()
    for slotId, item in pairs(state.pendingVoteOut) do
        if mNow >= item.dueAt then
            state.pendingVoteOut[slotId] = nil
            state.lastVoteSentAt[slotId] = mNow
            Y.BroadcastEnvelope(item.env, Store.MyCert(), Wire.PRI_HIGH, item.prevDigest)
        end
    end
end

function Y.Tick(mNow)
    if not ready or not A.DB().cfg.enabled or A.InLockdown() then return end
    mNow = mNow or A.MonoTime()
    Wire.PruneReassembly(mNow)
    flushPendingVotes(mNow)
    flushPendingEphemeral(mNow)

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
    local streamPause = max(1.5, 1.25 / max(0.05, Wire.MSG_PER_SEC))
    local streamWait = max(8.0, 2.5 / max(0.05, Wire.MSG_PER_SEC))
    for peerName, fu in pairs(state.peerFollowUp) do
        if mNow >= fu.dueAt then
            local p = rdb.peers[peerName]
            local rxCount = state.peerRxSinceSync[peerName] or 0
            local rxFrames = state.peerRxFramesSinceSync[peerName] or 0
            local lastIn = state.peerLastInboundAt[peerName] or -999
            local syncAt = state.peerSyncAt[peerName] or -999
            local hitBatchCap = (rxCount >= Y.SYNC_BATCH_ITEMS or rxFrames >= (Y.SYNC_MAX_FRAMES - 2))
            local streamDone = (rxCount > 0 and mNow - lastIn >= streamPause)
            local emptyDone = (rxCount == 0 and mNow - syncAt >= 35.0)
            local pDig = (p and p.digest) or fu.peerDigest
            local shDiff = (not fu.deferred and fu.shardBits ~= nil) and shardStillDiffers(peerName, pDig, fu.lastShardIdx, fu.shardBits) or nil
            if not p or (p.offlineUntil and p.offlineUntil > now) or (p.digest and p.digest == myDigest) then
                state.peerFollowUp[peerName] = nil
            elseif fu.qKey and Wire.HasQueued(fu.qChan, fu.qTarget, fu.qKey) then
                -- Previous S summary has not left our outbound queue yet: wait instead of phantom-walking shards.
                fu.dueAt = mNow + 2.0
            elseif hitBatchCap or (streamDone and shDiff == true) then
                if firedFollowUps < 2 then
                    state.peerFollowUp[peerName] = nil
                    -- Stay on the same shard if it truncated or still differs, so we drain it before moving on.
                    if Y.SendSyncSummary(peerName, pDig, {
                        followUp = true,
                        shardIdx = fu.lastShardIdx,
                        minShardBits = fu.shardBits,
                        shardsRemaining = fu.shardsRemaining,
                        sKind = fu.sKind,
                        sameShard = true,
                    }) then
                        firedFollowUps = firedFollowUps + 1
                    end
                end
            elseif not fu.deferred and fu.sKind ~= "A" and ((streamDone and ((fu.shardsRemaining or 0) > 0 or shDiff == false)) or (emptyDone and shDiff ~= true and (fu.shardsRemaining or 0) > 0)) then
                if firedFollowUps < 2 then
                    state.peerFollowUp[peerName] = nil
                    if Y.SendSyncSummary(peerName, pDig, {
                        followUp = true,
                        minShardBits = fu.shardBits,
                        shardsRemaining = max(0, (fu.shardsRemaining or 0) - 1),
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
            elseif not fu.deferred and ((rxCount > 0 and mNow - lastIn < streamWait) or (rxCount == 0 and mNow - syncAt < 40.0)) then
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
                    Wire.Enqueue(Wire.EncodeEnvelope(e), "GUILD", nil, Wire.PRI_LOW, e.id, nil, {
                        app = Store.EnvApp and Store.EnvApp(e) or "__unscoped__",
                        from = (state.itemFrom and state.itemFrom[e.id]) or "relay",
                        ts = e.ts,
                        sig = e.sig,
                        wire = e.wire,
                        interactive = false,
                    })
                end
                relayed = relayed + 1
                if relayed >= 2 then break end
            end
        end
    end

    if isInGuild() and state.slottedGuildSync and mNow >= state.slottedGuildSync.dueAt then
        local gs = state.slottedGuildSync
        state.slottedGuildSync = nil
        local myGDig = Store.GuildDigest and Store.GuildDigest() or nil
        if myGDig and myGDig ~= gs.gDig and (mNow - (state.peerGuildSyncAt[gs.target] or -999)) >= 5.0 then
            state.peerGuildSyncAt[gs.target] = mNow
            enqueueGuildSummary("Q", gs.sIdx, gs.sBits, gs.target, gs.gDig, Wire.PRI_LOW, "GSQ_" .. gs.target)
        end
    end

    if isInGuild() and mNow >= state.nextGuildBeacon then
        local gCrowd = crowdSize("GUILD", mNow)
        local curInt = state.guildBeaconInt or Y.BEACON_GUILD_SEC
        if (mNow - (state.guildIntAt or 0)) >= curInt then
            curInt = min(1800, curInt * 3)
            state.guildBeaconInt = curInt
            state.guildIntAt = mNow
        end
        state.nextGuildBeacon = mNow + jitter(curInt, min(240, gCrowd * 2.5))
        enqueueBeacon("GUILD", nil, Wire.PRI_LOW, "BEACON")
        if not Wire.IsV2Dest("GUILD", nil) and Store.GuildDigest and select(2, Store.GuildDigest()) > 0 then
            state.nextGuildScopeBeacon = nil
            state.lastGuildScopeAnnounceAt = mNow
            Wire.Enqueue(makeGuildBeacon(), "GUILD", nil, Wire.PRI_LOW, "GBEACON")
        else
            state.nextGuildScopeBeacon = nil
            state.lastGuildScopeAnnounceAt = mNow
        end
    elseif isInGuild() and state.nextGuildScopeBeacon and mNow >= state.nextGuildScopeBeacon then
        state.nextGuildScopeBeacon = nil
        if Store.GuildDigest and select(2, Store.GuildDigest()) > 0 then
            state.lastGuildScopeAnnounceAt = mNow
            if Wire.IsV2Dest("GUILD", nil) then
                enqueueBeacon("GUILD", nil, Wire.PRI_LOW, "BEACON")
            else
                Wire.Enqueue(makeGuildBeacon(), "GUILD", nil, Wire.PRI_LOW, "GBEACON")
            end
        end
    end

    local grp = activeGroupChannel()
    if grp and mNow >= state.nextGroupBeacon then
        local curInt = state.groupBeaconInt or Y.BEACON_GUILD_SEC
        if (mNow - (state.groupIntAt or 0)) >= curInt then
            curInt = min(1800, curInt * 3)
            state.groupBeaconInt = curInt
            state.groupIntAt = mNow
        end
        state.nextGroupBeacon = mNow + jitter(curInt, 30)
        enqueueBeacon(grp, nil, Wire.PRI_LOW, "BEACON")
    end

    if A.DB().cfg.friendBridge and mNow >= state.nextFriendsBeacon then
        local active, _, _, kActive = selectBridges(mNow)
        local gCrowd = isInGuild() and crowdSize("GUILD", mNow) or 0
        local maxUnp = (gCrowd <= 6 and #active < kActive) and 32 or 5
        local lonely = (kActive > 0) and (#active == 0)
        local wantProbe = lonely or (#active < kActive and (state.unpProbesSent or 0) < maxUnp)
        local fBase = wantProbe and min(35, Y.BEACON_FRIENDS_SEC * 0.25) or min(65, Y.BEACON_FRIENDS_SEC * 0.4)
        state.nextFriendsBeacon = mNow + jitter(fBase, 20)
        Y.BeaconFriends(2, false)
    end

    -- Scoped Cross-Bridge Relay: forward new state only onto OTHER pipes (with probabilistic election if arriving from a broadcast channel)
    if state.dirtyBridgeAt and mNow >= state.dirtyBridgeAt then
        local fromChan = state.dirtyFromChan
        local fromPeer = state.dirtyFromPeer
        local needGuild = state.dirtyNeedsGuild
        local uniFrom = state.dirtyHasUni
        state.dirtyBridgeAt = nil
        state.dirtyFromChan = nil
        state.dirtyFromPeer = nil
        state.dirtyGuildRelayed = false
        state.dirtyNeedsGuild = false
        state.dirtyHasUni = false
        state.dirtySingleEnv = nil
        state.dirtyPrevDigest = nil
        state.lastDirtySent = mNow
        local bcastFrom = (fromChan ~= "MIXED" and fromChan ~= "WHISPER" and fromChan ~= "BNET") and fromChan or nil
        -- Bridge off-guild unicast or cross-guild PARTY/RAID arrivals onto GUILD when not already relayed as E:
        if needGuild and isInGuild() then
            if uniFrom or random() <= min(1.0, 2.0 / crowdSize(bcastFrom or "PARTY", mNow)) then
                state.guildBeaconInt = Y.BEACON_GUILD_SEC
                state.guildIntAt = mNow
                state.nextGuildBeacon = min(state.nextGuildBeacon or (mNow + 2), mNow + jitter(1.0, 3.0))
            end
        end
        -- Bridge GUILD / unicast arrivals onto active PARTY/RAID groups (Trickle-suppressed across groupmates):
        if grp and fromChan ~= grp then
            if uniFrom or random() <= min(1.0, 2.0 / crowdSize(bcastFrom or "GUILD", mNow)) then
                state.groupBeaconInt = Y.BEACON_GUILD_SEC
                state.groupIntAt = mNow
                state.nextGroupBeacon = min(state.nextGroupBeacon or (mNow + 2), mNow + jitter(1.0, 3.0))
            end
        end
        -- Forward to confirmed Active Bridges OTHER than `fromPeer` (only rolling among nodes that actually hold bridges!)
        local activeBr = selectBridges(mNow)
        if #activeBr > 0 and (uniFrom or random() <= min(1.0, 1.25 / crowdSize(bcastFrom or "GUILD", mNow))) then
            local maxFwd = (uniFrom and not isInGuild()) and 2 or 1
            forwardDirtyBridges(maxFwd, fromPeer, uniFrom)
        end
    end

    -- Lonely-node bootstrap probe: only for unguilded/ungrouped empty-store clients that heard nothing this session,
    -- with exponential backoff so an idle converged mesh sends zero probe traffic.
    local pWait = state.probeInt or 120
    if A.DB().cfg.whisperSync and mNow - state.lastWhisperProbe >= pWait then
        state.lastWhisperProbe = mNow
        local known = A.RealmDB().peers
        for name in pairs(state.peerCerts) do
            if not known[name] then state.peerCerts[name] = nil end
        end
        if not isInGuild() and grp == nil and myCount == 0 and state.lastRxAt == nil then
            state.probeInt = min(960, pWait * 2)
            local now = A.Now()
            for name, p in pairs(known) do
                if (not p.offlineUntil or p.offlineUntil <= now) and now - (p.lastSeen or 0) <= 6 * 3600 then
                    enqueueBeacon("WHISPER", name, Wire.PRI_LOW, "PROBE_" .. name, name)
                    break
                end
            end
        end
    end
end

-------------------------------------------------------------------------------
--  Public Top-Level SDK (`AzNet.*`) & Multi-App Registry
-------------------------------------------------------------------------------
function A.IsReady()
    return ready
end

function A.OnReady(fn)
    if type(fn) ~= "function" then return nil, "callback required" end
    if ready then
        local ok, err = pcall(fn)
        if not ok then
            A.failures["ready"] = A.failures["ready"] or tostring(err)
        end
        return function() end
    end
    local entry = { fn = fn, active = true }
    readyQueue[#readyQueue + 1] = entry
    return function()
        entry.active = false
    end
end

local registeredApps = {}
local registeredAppCount = 0

function A.HasRegisteredApps()
    return ready and registeredAppCount > 0
end

function A.IsAppRegistered(app)
    if not ready or A.IsSecret(app) or type(app) ~= "string" or app == "" then
        return false
    end
    return registeredApps[app] ~= nil
end

function A.RegisteredApps()
    local out = {}
    if not ready then return out end
    for k in pairs(registeredApps) do out[k] = true end
    return out
end

local function validateApp(app)
    if A.IsSecret(app) then return nil, "invalid_app" end
    if type(app) ~= "string" or app == "" then return nil, "app_required" end
    local maxLen = (A.LIMITS and A.LIMITS.MAX_APP_LEN) or 16
    local clean = A.SanitizeSlug(app, maxLen)
    if clean == "" or clean ~= app or #app > maxLen then
        return nil, "invalid_app"
    end
    return app
end

local function normalizeBoard(board)
    if type(board) ~= "string" or A.IsSecret(board) then return "" end
    local b = string.lower(string.gsub(board, "^%s*(.-)%s*$", "%1"))
    b = string.gsub(b, "^[sr]/", "")
    local maxLen = (A.LIMITS and A.LIMITS.MAX_BOARD_LEN) or 20
    return A.SanitizeSlug(b, maxLen)
end

local function cloneShallow(tbl)
    local out = {}
    for k, v in pairs(tbl) do
        out[k] = v
    end
    return out
end

function A.RegisterApp(opts)
    if not ready then return nil, "not_ready" end
    if type(opts) ~= "table" then return nil, "options table required" end
    local id, err = validateApp(opts.id)
    if not id then return nil, err end
    if registeredApps[id] then return nil, "app_exists" end

    local defaultBoards = nil
    if type(opts.boards) == "table" then
        defaultBoards = {}
        local seen = {}
        for i = 1, #opts.boards do
            local b = normalizeBoard(opts.boards[i])
            if b ~= "" and not seen[b] then
                seen[b] = true
                defaultBoards[#defaultBoards + 1] = b
            end
        end
    end

    registeredApps[id] = {
        id = id,
        name = type(opts.name) == "string" and opts.name or nil,
        version = (type(opts.version) == "string" or type(opts.version) == "number") and opts.version or nil,
        boards = defaultBoards,
    }
    registeredAppCount = registeredAppCount + 1

    local handle = { id = id }

    function handle.PublishPost(pOpts)
        if not ready then return nil, "not_ready" end
        if type(pOpts) ~= "table" then return nil, "options table required" end
        if pOpts.app ~= nil and (A.IsSecret(pOpts.app) or pOpts.app ~= id) then
            return nil, "invalid_app"
        end
        local clone = cloneShallow(pOpts)
        clone.app = id
        return A.PublishPost(clone)
    end

    function handle.PublishReply(rOpts)
        if not ready then return nil, "not_ready" end
        if type(rOpts) ~= "table" then return nil, "options table required" end
        if rOpts.app ~= nil and (A.IsSecret(rOpts.app) or rOpts.app ~= id) then
            return nil, "invalid_app"
        end
        local clone = cloneShallow(rOpts)
        clone.app = id
        return A.PublishReply(clone)
    end

    function handle.Vote(targetId, val, vOpts)
        if not ready then return nil, "not_ready" end
        if vOpts ~= nil and (A.IsSecret(vOpts) or type(vOpts) ~= "table") then
            return nil, "options table required"
        end
        if vOpts and vOpts.app ~= nil and (A.IsSecret(vOpts.app) or vOpts.app ~= id) then
            return nil, "invalid_app"
        end
        local clone = vOpts and cloneShallow(vOpts) or {}
        clone._appHint = id
        return A.Vote(targetId, val, clone)
    end

    function handle.Delete(targetId, dOpts)
        if not ready then return nil, "not_ready" end
        if dOpts ~= nil and (A.IsSecret(dOpts) or type(dOpts) ~= "table") then
            return nil, "options table required"
        end
        if dOpts and dOpts.app ~= nil and (A.IsSecret(dOpts.app) or dOpts.app ~= id) then
            return nil, "invalid_app"
        end
        if not A.IsSecret(targetId) and type(targetId) == "string" and targetId ~= "" then
            local target = Store.RawEnvelope(targetId)
            local tApp = (target and target.data and target.data.app) or (Store.TargetApp and Store.TargetApp(targetId)) or nil
            if tApp and tApp ~= id then
                return nil, "invalid_app"
            end
        end
        local clone = dOpts and cloneShallow(dOpts) or {}
        clone._appHint = id
        return A.Delete(targetId, clone)
    end

    function handle.QueryPosts(qOpts)
        if qOpts == nil then
            return A.QueryPosts({ app = id })
        end
        if type(qOpts) ~= "table" then return nil, "options table required" end
        if qOpts.app ~= nil and (A.IsSecret(qOpts.app) or qOpts.app ~= id) then
            return nil, "invalid_app"
        end
        local clone = cloneShallow(qOpts)
        clone.app = id
        return A.QueryPosts(clone)
    end

    function handle.GetPost(postId)
        local view = A.GetPost(postId)
        if view and view.app == id then return view end
        return nil
    end

    function handle.GetReply(replyId)
        local view = A.GetReply(replyId)
        if view and view.app == id then return view end
        return nil
    end

    function handle.GetItem(itemId)
        local view = A.GetItem(itemId)
        if view and view.app == id then return view end
        return nil
    end

    function handle.GetThread(rootId)
        local th = A.GetThread(rootId)
        if not th or not th.post or th.post.app ~= id then
            return { post = nil, comments = {} }
        end
        return th
    end

    function handle.GetScore(targetId)
        return A.GetScore(targetId)
    end

    function handle.ListBoards(defaults)
        if defaults ~= nil then
            return A.ListBoards(id, defaults)
        end
        return A.ListBoards(id, defaultBoards and cloneShallow(defaultBoards) or nil)
    end

    function handle.On(ev, fn, onOpts)
        if onOpts ~= nil and type(onOpts) ~= "table" then
            return nil, "options table required"
        end
        if onOpts and onOpts.app ~= nil and (A.IsSecret(onOpts.app) or onOpts.app ~= id) then
            return nil, "invalid_app"
        end
        local clone = onOpts and cloneShallow(onOpts) or {}
        clone.app = id
        return A.On(ev, fn, clone)
    end

    function handle.Off(ev, fn)
        return A.Off(ev, fn)
    end

    function handle.OnReady(fn)
        return A.OnReady(fn)
    end

    function handle.SendEphemeral(scope, payload, eOpts)
        if not ready then return nil, "not_ready" end
        if not A.IsSecret(scope) and type(scope) == "table" then
            if scope.app ~= nil and (A.IsSecret(scope.app) or scope.app ~= id) then
                return nil, "invalid_app"
            end
            local clone = cloneShallow(scope)
            clone.app = id
            return A.SendEphemeral(clone)
        end
        return A.SendEphemeral(id, scope, payload, eOpts)
    end

    function handle.OnEphemeral(fn, onOpts)
        return handle.On("ephemeral", fn, onOpts)
    end

    if type(opts.onEphemeral) == "function" then
        handle.On("ephemeral", opts.onEphemeral)
    elseif type(opts.ON_EPHEMERAL) == "function" then
        handle.On("ephemeral", opts.ON_EPHEMERAL)
    end

    return handle
end

function A.Identity()
    if not ready then return nil, "not_ready" end
    local id = Store.EnsureIdentity()
    return { author = id.author, shortAuthor = A.ShortName(id.author), kid = id.kid, pub = id.pub }
end

function A.PublishPost(opts)
    if not ready then return nil, "not_ready" end
    if type(opts) ~= "table" then return nil, "options table required" end
    local prevDigest = Store.Digest()
    local env, err = Store.CreateSigned("P", opts)
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH, prevDigest)
    Wire.Flush()
    return Store.GetPost(env.id)
end

function A.PublishReply(opts)
    if not ready then return nil, "not_ready" end
    if type(opts) ~= "table" then return nil, "options table required" end
    local prevDigest = Store.Digest()
    local env, err = Store.CreateSigned("R", opts)
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH, prevDigest)
    Wire.Flush()
    return Store.GetReply(env.id)
end

local function validateTargetId(targetId)
    if A.IsSecret(targetId) then return nil, "invalid target id" end
    if type(targetId) ~= "string" or targetId == "" then return nil, "target id required" end
    local maxLen = (A.LIMITS and A.LIMITS.MAX_ID_LEN) or 24
    if #targetId > maxLen or not find(targetId, "^[%w_%-]+$") then
        return nil, "invalid target id"
    end
    return targetId
end

function A.Vote(targetId, val, opts)
    if not ready then return nil, "not_ready" end
    if opts ~= nil and (A.IsSecret(opts) or type(opts) ~= "table") then
        return nil, "options table required"
    end
    local optApp = nil
    if opts and opts.app ~= nil then
        local aErr
        optApp, aErr = validateApp(opts.app)
        if not optApp then return nil, aErr end
    end
    local validTarget, targetErr = validateTargetId(targetId)
    if not validTarget then return nil, targetErr end
    local prevDigest = Store.Digest()
    local env, err = Store.CreateSigned("V", {
        target = validTarget,
        val = val,
        scope = opts and opts.scope or nil,
        app = optApp,
        _appHint = opts and opts._appHint or nil,
        signApp = opts and opts.signApp == true or nil,
    })
    if not env then return nil, err end
    local slotId = env.id
    local mNow = A.MonoTime()
    if A.InLockdown() then
        state.pendingVoteOut[slotId] = nil
        Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH, prevDigest)
    else
        local lastAt = state.lastVoteSentAt[slotId]
        if not lastAt or (mNow - lastAt) >= Y.VOTE_DEBOUNCE_SEC then
            state.pendingVoteOut[slotId] = nil
            state.lastVoteSentAt[slotId] = mNow
            Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH, prevDigest)
            Wire.Flush()
        else
            local pend = state.pendingVoteOut[slotId]
            if pend then
                pend.env = env
            else
                state.pendingVoteOut[slotId] = {
                    env = env,
                    prevDigest = prevDigest,
                    dueAt = lastAt + Y.VOTE_DEBOUNCE_SEC,
                }
            end
        end
    end
    return Store.GetScore(validTarget)
end

function A.Delete(targetId, opts)
    if not ready then return nil, "not_ready" end
    if opts ~= nil and (A.IsSecret(opts) or type(opts) ~= "table") then
        return nil, "options table required"
    end
    local optApp = nil
    if opts and opts.app ~= nil then
        local aErr
        optApp, aErr = validateApp(opts.app)
        if not optApp then return nil, aErr end
    end
    local validTarget, targetErr = validateTargetId(targetId)
    if not validTarget then return nil, targetErr end
    local target = Store.RawEnvelope(validTarget)
    local id = Store.EnsureIdentity()
    if target and (target.author ~= id.author or target.kid ~= id.kid) then
        return nil, "only the author can delete this post"
    end
    local prevDigest = Store.Digest()
    local env, err = Store.CreateSigned("D", {
        target = validTarget,
        scope = opts and opts.scope or nil,
        app = optApp,
        _appHint = opts and opts._appHint or nil,
        signApp = opts and opts.signApp == true or nil,
    })
    if not env then return nil, err end
    Y.BroadcastEnvelope(env, Store.MyCert(), Wire.PRI_HIGH, prevDigest)
    Wire.Flush()
    return true
end

function A.SendEphemeral(app, scope, payload, opts)
    if not ready then return nil, "not_ready" end
    if not A.IsSecret(app) and type(app) == "table" then
        local t = app
        opts = t
        app = t.app
        scope = t.scope
        payload = t.payload ~= nil and t.payload or t.body
    end
    local validApp, appErr = validateApp(app)
    if not validApp then return nil, appErr end
    local validScope, scErr = A.ValidateScope(scope, nil)
    if not validScope then return nil, scErr end
    if opts ~= nil and (A.IsSecret(opts) or type(opts) ~= "table") then
        return nil, "options table required"
    end
    local key = ""
    if opts and opts.key ~= nil then
        if A.IsSecret(opts.key) or type(opts.key) ~= "string" then
            return nil, "invalid_key"
        end
        key = A.SanitizeSlug(opts.key, 16)
        if key ~= opts.key then return nil, "invalid_key" end
    end
    if A.IsSecret(payload) or type(payload) ~= "string" or payload == "" then
        return nil, "invalid_payload"
    end
    if #payload > Y.MAX_EPHEMERAL_LEN * 2 then
        return nil, "content too long or empty"
    end
    local clean = A.SanitizeText(payload, Y.MAX_EPHEMERAL_LEN, true)
    if clean == "" then
        return nil, "content too long or empty"
    end
    local packed = A.PackText(clean)
    local entryStr = validApp .. "\t" .. key .. "\t" .. packed
    local testFrames = buildEphemeralFrames(validScope, { { app = validApp, key = key, entry = entryStr } }, true)
    if #testFrames == 0 or #testFrames[1].text > Wire.MAX_FRAME then
        return nil, "content too long or empty"
    end
    if not A.IsEnabled() then return nil, "disabled" end

    local mNow = A.MonoTime()
    local slotKey = validApp .. "\t" .. key
    local appRateKey = validScope .. "\t" .. validApp
    local lastRec = state.ephemLastSentAt[appRateKey]
    local lastAt = lastRec and lastRec.at or nil
    if not A.InLockdown() and (not lastAt or (mNow - lastAt) >= Y.EPHEMERAL_COALESCE_SEC) then
        local list = { { app = validApp, key = key, entry = entryStr } }
        local slotMap = state.ephemPending[validScope]
        if slotMap then
            if slotMap[slotKey] then
                slotMap[slotKey] = nil
                state.ephemPendingCount = max(0, state.ephemPendingCount - 1)
            end
            for sk, pItem in pairs(slotMap) do
                local pRateKey = validScope .. "\t" .. pItem.app
                local pRec = state.ephemLastSentAt[pRateKey]
                if mNow >= pItem.dueAt or not pRec or (mNow - (pRec.piggyAt or -999)) >= 0.5 then
                    slotMap[sk] = nil
                    state.ephemPendingCount = max(0, state.ephemPendingCount - 1)
                    putEphemLastSent(pRateKey, mNow, mNow)
                    list[#list + 1] = pItem
                end
            end
            if next(slotMap) == nil then state.ephemPending[validScope] = nil end
        end
        putEphemLastSent(appRateKey, mNow, -999)
        local frames = buildEphemeralFrames(validScope, list, false)
        routeEphemeralFrames(validScope, frames, true)
        Wire.Flush()
    else
        local slotMap = state.ephemPending[validScope]
        if not slotMap then
            slotMap = {}
            state.ephemPending[validScope] = slotMap
        end
        local existing = slotMap[slotKey]
        if existing then
            existing.entry = entryStr
        else
            local appKeys, oldestAppSk, oldestAppDue = 0, nil, nil
            for sk, it in pairs(slotMap) do
                if it.app == validApp then
                    appKeys = appKeys + 1
                    if not oldestAppDue or it.dueAt < oldestAppDue then
                        oldestAppSk, oldestAppDue = sk, it.dueAt
                    end
                end
            end
            if appKeys >= 8 and oldestAppSk then
                slotMap[oldestAppSk] = nil
                state.ephemPendingCount = max(0, state.ephemPendingCount - 1)
            elseif state.ephemPendingCount >= Y.MAX_EPHEMERAL_PENDING then
                local oldestSc, oldestSk, oldestDue = nil, nil, nil
                for sc, mp in pairs(state.ephemPending) do
                    for sk, it in pairs(mp) do
                        if not oldestDue or it.dueAt < oldestDue then
                            oldestSc, oldestSk, oldestDue = sc, sk, it.dueAt
                        end
                    end
                end
                if oldestSc and oldestSk and state.ephemPending[oldestSc] then
                    state.ephemPending[oldestSc][oldestSk] = nil
                    state.ephemPendingCount = max(0, state.ephemPendingCount - 1)
                    if next(state.ephemPending[oldestSc]) == nil then state.ephemPending[oldestSc] = nil end
                end
            end
            slotMap[slotKey] = {
                app = validApp,
                key = key,
                entry = entryStr,
                dueAt = (lastAt or mNow) + Y.EPHEMERAL_COALESCE_SEC,
            }
            state.ephemPendingCount = state.ephemPendingCount + 1
        end
    end
    return true
end

function A.OnEphemeral(fn, opts)
    return A.On("ephemeral", fn, opts)
end

A.QueryPosts = Store.QueryPosts
A.GetPost = Store.GetPost
A.GetReply = Store.GetReply
A.GetItem = Store.GetItem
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
    if not ready then
        return {
            enabled = A.IsEnabled(),
            author = nil,
            kid = nil,
            digest = "0000000000000000",
            envelopes = 0,
            certs = 0,
            peersKnown = 0,
            peersOnline = 0,
            queueDepth = (Wire.QueueDepth and Wire.QueueDepth()) or 0,
            framesSent = (Wire.stats and Wire.stats.framesSent) or 0,
            bytesSent = (Wire.stats and Wire.stats.bytesSent) or 0,
            framesRecv = (Wire.stats and Wire.stats.framesRecv) or 0,
            bytesRecv = (Wire.stats and Wire.stats.bytesRecv) or 0,
            rejectedSig = (Store.stats and Store.stats.rejectedSig) or 0,
            rejectedPoW = (Store.stats and Store.stats.rejectedPoW) or 0,
            suppressedEcho = (Wire.stats and Wire.stats.suppressedEcho) or 0,
        }
    end
    local digest = Store.Digest()
    local envCount = (Store.EnvCount and Store.EnvCount()) or select(2, Store.Digest())
    local peers = Y.Peers()
    local online = 0
    for i = 1, #peers do if peers[i].online then online = online + 1 end end
    local certCount = 0
    for _ in pairs(A.RealmDB().certs) do certCount = certCount + 1 end
    local id = A.Identity()
    return {
        enabled = A.IsEnabled(),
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
--  Forever 1.60.1 Platform Probe (`AzNet.RunPlatformProbe` & `/aznet probe`)
-------------------------------------------------------------------------------
do
    local byte, char, rep = string.byte, string.char, string.rep
    local probeState = {
        seq = 0,
        active = false,
        inCall = false,
        quiet = false,
        startedMono = -999,
        startedClk = 0,
        clkFn = nil,
        slots = {},
        bnetSlot = nil,
        lastReport = nil,
        onLoopback = nil,
    }

    local function selectClock()
        if type(debugprofilestop) == "function" then
            local ok0, v0 = pcall(debugprofilestop)
            local ok1, v1 = pcall(debugprofilestop)
            if ok0 and ok1 and type(v0) == "number" and type(v1) == "number" and v1 == v1 and (v1 > v0 or v1 > 0) then
                return function()
                    local ok, v = pcall(debugprofilestop)
                    return (ok and type(v) == "number") and v or 0
                end, "debugprofilestop"
            end
        end
        if type(os) == "table" and type(os.clock) == "function" then
            local okC, vc = pcall(os.clock)
            if okC and type(vc) == "number" then
                return function()
                    local ok, v = pcall(os.clock)
                    return (ok and type(v) == "number") and (v * 1000) or 0
                end, "os.clock"
            end
        end
        return function() return A.MonoTime() * 1000 end, "GetTime"
    end

    local function handleProbeLoopback(prefix, text, chan)
        if prefix ~= A.PREFIX or not probeState.active then return false end
        local mNow = A.MonoTime()
        if mNow - (probeState.startedMono or -999) > 15.0 then
            probeState.active = false
            return false
        end
        local repObj = probeState.lastReport
        if not repObj then return false end

        if chan == "BNET" and probeState.bnetSlot and not probeState.bnetSlot.received then
            local bs = probeState.bnetSlot
            bs.received = true
            bs.exact = (text == bs.frame)
            if repObj.bnet then
                repObj.bnet.loopbackReceived = true
                repObj.bnet.loopbackExact = bs.exact
            end
            if not (repObj.loopback and repObj.loopback.pending) then
                probeState.active = false
            end
            return true
        end

        if chan ~= "WHISPER" then return false end
        local matched = nil
        for i = 1, #probeState.slots do
            local sl = probeState.slots[i]
            if not sl.received and sl.sentOk and text == sl.frame then
                matched = sl
                break
            end
        end
        if not matched then
            for i = 1, #probeState.slots do
                local sl = probeState.slots[i]
                if not sl.received and sl.sentOk then
                    matched = sl
                    break
                end
            end
        end
        if not matched then return false end

        matched.received = true
        matched.receivedLen = #text
        matched.exact = (text == matched.frame)
        local unm = Wire.Unmask(text)
        matched.rawExact = (unm == matched.raw)

        local lb = repObj.loopback
        if lb then
            local recvN, exactN, pendN = 0, 0, 0
            for i = 1, #probeState.slots do
                local sl = probeState.slots[i]
                if sl.sentOk then
                    if sl.received then
                        recvN = recvN + 1
                        if sl.exact and sl.rawExact then exactN = exactN + 1 end
                    else
                        pendN = pendN + 1
                    end
                end
            end
            lb.recvCount = recvN
            lb.exactCount = exactN
            lb.pending = (pendN > 0)
            lb.allExact = (lb.sentCount > 0 and exactN == lb.sentCount and pendN == 0)
            local nowClk = probeState.clkFn and probeState.clkFn() or (mNow * 1000)
            lb.lastLatencyMs = max(0, nowClk - (probeState.startedClk or nowClk))
            if pendN == 0 and (not probeState.bnetSlot or probeState.bnetSlot.received) then
                probeState.active = false
            end
            if pendN == 0 and not probeState.inCall then
                if not probeState.quiet then
                    A.Print(format("probe loopback: %s (%d/%d frames byte-exact, %.2f ms)",
                        lb.allExact and "PASS" or "FAIL", exactN, lb.sentCount, lb.lastLatencyMs or 0))
                end
                if type(probeState.onLoopback) == "function" then
                    pcall(probeState.onLoopback, repObj)
                end
            end
        end
        return true
    end

    if Wire.SetProbeReceiver then
        Wire.SetProbeReceiver(handleProbeLoopback)
    end

    local function buildHigh128()
        local t = {}
        for v = 128, 255 do t[#t + 1] = char(v) end
        return concat(t)
    end

    local function buildBNetProbeFrame(sz, token)
        sz = max(16, floor(sz))
        local hdr = "AZPB:" .. token .. ":|Hitem:1|h[P]|h|\000\001\t\n\128\200\254"
        if sz <= (Wire.MAX_FRAME or 250) then
            local targetRaw = max(8, sz - 1)
            local bodyCap = max(1, targetRaw - 3)
            local body = sub(hdr .. rep("B\195\169|", bodyCap), 1, bodyCap)
            local ctl = Wire.EncodeControl(Wire.X.GREASE, body)
            while #ctl > targetRaw and #body > 1 do
                body = sub(body, 1, #body - 1)
                ctl = Wire.EncodeControl(Wire.X.GREASE, body)
            end
            local masked = Wire.Mask(ctl)
            if masked then return masked end
        end
        local safeHdr = "\003AZPBN:" .. token .. ":|cffff8000|\t\n\128\254\255:"
        if #safeHdr >= sz then return sub(safeHdr, 1, sz) end
        return safeHdr .. rep("\201|", floor((sz - #safeHdr) / 2)) .. rep("Z", (sz - #safeHdr) % 2)
    end

    function A.GetLastProbeReport()
        return probeState.lastReport
    end

    function A.RunPlatformProbe(opts)
        if not ready then return nil, "not_ready" end
        if opts ~= nil and (A.IsSecret(opts) or type(opts) ~= "table") then
            return nil, "options table required"
        end
        local clk, clkSrc = selectClock()
        local tStart = clk()
        local mNow = A.MonoTime()
        local nowWall = A.Now()
        local quiet = (opts and opts.quiet == true) or false
        probeState.seq = (probeState.seq + 1) % 100000
        local tok = tostring(probeState.seq)

        -- 1. Framing & byte-escape synchronous self-checks (0x00, 0x01, |, high bytes, 248B escape, 249B nomask)
        local hi128 = buildHigh128()
        local nastyRaw = "\000\001|\t\n\r~\127|Hitem:19019|h[Thunderfury]|h|cffff8000\192\128\254\255" .. sub(hi128, 1, 64)
        local nastyMasked = Wire.Mask(nastyRaw)
        local nastyExact = (type(nastyMasked) == "string"
            and #nastyMasked == #nastyRaw + 1
            and byte(nastyMasked, 1) >= 128
            and not find(nastyMasked, "\000", 1, true)
            and Wire.Unmask(nastyMasked) == nastyRaw)
        local r248 = hi128 .. "\000\001|\t\n\r~" .. rep("x", 248 - 128 - 7)
        local f248 = Wire.Mask(r248)
        local esc248Ok = (type(f248) == "string"
            and #f248 == 250
            and byte(f248, 1) == Wire.FRAME_ESC
            and not find(f248, "\000", 1, true)
            and Wire.Unmask(f248) == r248)
        local f249, why249 = Wire.Mask(hi128 .. rep("y", 249 - 128))
        local nomask249Ok = (f249 == nil and why249 == "nomask")
        local framingOk = nastyExact and esc248Ok and nomask249Ok

        -- 2. AzText + AzTextModel_o2m synchronous round-trip, fallback, & bomb-cap checks + micro-bench
        local azInfo = {
            ok = false, modelId = 5, modelLoadMs = 0,
            englishExact = false, utf8PipeExact = false, highByteExact = false,
            controlFallbackOk = false, incompressibleFallbackOk = false, bombRejectedOk = false,
            ratio = 1,
        }
        local azEncMs, azDecMs = 0, 0
        if A.AzText and type(A.AzText.EnsureLoaded) == "function" then
            local tl0 = clk()
            local M5 = A.AzText.EnsureLoaded(5)
            azInfo.modelLoadMs = max(0, clk() - tl0)
            if M5 then
                local rawTitle = "LFG Scarlet Monastery Cathedral need tank and healer"
                local rawBody = "Looking for group in Stormwind for dungeon run! Whisper for invite, selling enchant materials and portal after raid."
                local pkTitle, pkBody = A.PackText(rawTitle), A.PackText(rawBody)
                local te0 = clk()
                local cEng
                for _ = 1, 3 do cEng = A.AzText.Encode(M5, { 1, pkTitle, 2, pkBody }) end
                azEncMs = max(0, clk() - te0) / 3
                local dEng
                if cEng and not find(cEng, "\000", 1, true) then
                    local td0 = clk()
                    for _ = 1, 3 do dEng = A.AzText.Decode(M5, cEng, { 1, 2 }, { 400, 1400 }, 1400) end
                    azDecMs = max(0, clk() - td0) / 3
                    azInfo.ratio = #cEng / max(1, #rawTitle + #rawBody)
                end
                azInfo.englishExact = (type(dEng) == "table" and dEng[1] == pkTitle and dEng[2] == pkBody and #cEng < (#pkTitle + #pkBody))

                local utfRaw = "WTS |cffff8000|Hitem:19019:0:0:0|h[Thunderfury]|h|r | pipe ~ \195\132\195\150\195\156\195\159 caf\195\169 \208\191\209\128\208\184\208\178\208\181\209\130"
                local utfPack = A.PackText(A.SanitizeText(utfRaw, 500, true)) .. "|rawpipe~/~~"
                local cUtf = A.AzText.Encode(M5, { 3, utfPack })
                local dUtf = cUtf and A.AzText.Decode(M5, cUtf, { 3 }, { 1400 }, 1400) or nil
                azInfo.utf8PipeExact = (type(dUtf) == "table" and dUtf[1] == utfPack)

                local all2to255 = {}
                for b = 2, 255 do all2to255[#all2to255 + 1] = char(b) end
                local hiStr = concat(all2to255)
                local cHi = A.AzText.Encode(M5, { 3, hiStr })
                local dHi = (cHi and not find(cHi, "\000", 1, true)) and A.AzText.Decode(M5, cHi, { 3 }, { 1400 }, 1400) or nil
                azInfo.highByteExact = (type(dHi) == "table" and dHi[1] == hiStr)

                local cNul = A.AzText.Encode(M5, { 3, "bad\000byte" })
                local cOne = A.AzText.Encode(M5, { 3, "bad\001byte" })
                local id = Store.EnsureIdentity()
                local pubRaw = A.B64Decode(id.pub)
                local fakeE16, fakeS = rep("e", 16), rep("s", 16)
                local savedW, savedA = Wire.FEAT_AZTEXT, A.FEAT_AZTEXT
                local okFb, ctrlCoded, ctrlRound, incCoded, incNoExpand = pcall(function()
                    Wire.FEAT_AZTEXT, A.FEAT_AZTEXT = true, true
                    local itCtrl = {
                        kind = "P", scope = "realm", app = "scrolls", board = "tavern",
                        author = id.author, ts = nowWall, pow = "A", pub = pubRaw, e16 = fakeE16, s = fakeS,
                        title = "Ctrl", body = "has\001byte|ok", tags = "",
                    }
                    local bCtrl, _, _, wCoded = Wire.EncodeItem(itCtrl, { now = nowWall, text = { id = 5, M = M5 } }, Wire.NewFrameState())
                    local decCtrl = bCtrl and Wire.DecodeFrame(Wire.Mask(bCtrl), { now = nowWall }) or nil
                    local cRound = (decCtrl and decCtrl[1] and decCtrl[1].it and decCtrl[1].it.body == "has\001byte|ok") or false

                    local incIt = {
                        kind = "P", scope = "realm", app = "scrolls", board = "tavern",
                        author = id.author, ts = nowWall, pow = "A", pub = pubRaw, e16 = fakeE16, s = fakeS,
                        title = "\250\251\252", body = "\240\241\242\243\244\245", tags = "",
                    }
                    local bLit = Wire.EncodeItem(incIt, { now = nowWall, text = nil }, Wire.NewFrameState())
                    local bTry, _, _, iCoded = Wire.EncodeItem(incIt, { now = nowWall, text = { id = 5, M = M5 } }, Wire.NewFrameState())
                    return wCoded, cRound, iCoded, (bLit ~= nil and bTry ~= nil and #bTry <= #bLit)
                end)
                Wire.FEAT_AZTEXT, A.FEAT_AZTEXT = savedW, savedA
                azInfo.controlFallbackOk = (cNul == nil and cOne == nil and okFb and ctrlCoded == false and ctrlRound == true)
                azInfo.incompressibleFallbackOk = (okFb and incCoded == false and incNoExpand == true)

                local cBomb = A.AzText.Encode(M5, { 3, rep("the ", 365) }) -- 1460 B (> TEXT_CAP = 1400)
                local dBomb, bombErr = nil, nil
                if cBomb then dBomb, bombErr = A.AzText.Decode(M5, cBomb, { 3 }, { 3000 }) end
                azInfo.bombRejectedOk = (cBomb ~= nil and dBomb == nil and bombErr == "decode cap")

                azInfo.ok = azInfo.englishExact and azInfo.utf8PipeExact and azInfo.highByteExact
                    and azInfo.controlFallbackOk and azInfo.incompressibleFallbackOk and azInfo.bombRejectedOk
            end
        end

        -- 3. Lua 5.1 `unpack(t, i, i+199)` boundary & C-`bit` signed/unsigned 32-bit verification
        local uFn = unpack or table.unpack
        local unpack200Ok = false
        if type(uFn) == "function" then
            local arr = {}
            for i = 1, 1400 do arr[i] = (i - 1) % 256 end
            local parts = {}
            local okU = pcall(function()
                for i = 1, 1400, 200 do
                    parts[#parts + 1] = char(uFn(arr, i, min(1400, i + 199)))
                end
            end)
            local s1400 = okU and concat(parts) or ""
            local midOk, midStr = pcall(function() return char(uFn(arr, 201, 400)) end)
            if #s1400 == 1400 and midOk and type(midStr) == "string" and #midStr == 200 then
                unpack200Ok = (byte(s1400, 1) == 0 and byte(s1400, 200) == 199
                    and byte(s1400, 201) == 200 and byte(s1400, 256) == 255
                    and byte(s1400, 1400) == (1399 % 256) and sub(s1400, 201, 400) == midStr)
            end
        end

        local bitTbl = rawget(_G, "bit")
        local bit32Tbl = rawget(_G, "bit32")
        local bitAvail = (type(bitTbl) == "table" and type(bitTbl.bxor) == "function" and type(bitTbl.rshift) == "function" and type(bitTbl.band) == "function")
        local bitSigned32, bitRshiftLogical, bitVectorsOk = nil, nil, true
        if bitAvail then
            local okB, s32, rLog, vecOk = pcall(function()
                local top = bitTbl.lshift and bitTbl.lshift(1, 31) or bitTbl.bxor(2147483648, 0)
                local signed = (top < 0)
                local rs1 = bitTbl.rshift(top, 31)
                local rsNeg = bitTbl.rshift(-1, 1)
                local logical = (rs1 == 1 and rsNeg == 2147483647)
                local x1 = bitTbl.bxor(0xDEADBEEF, 0x12345678) % 4294967296
                local a1 = bitTbl.band(0xFFFFFFFF, 0x800000FF) % 4294967296
                return signed, logical, (x1 == 3432638615 and a1 == 2147483903 and logical)
            end)
            if okB then
                bitSigned32, bitRshiftLogical, bitVectorsOk = s32, rLog, vecOk
            else
                bitVectorsOk = false
            end
        end
        local tSha0 = clk()
        local shaHex = Crypto.SHA256Hex("abc")
        local sha256Ms = max(0, clk() - tSha0)
        local sha256Ok = (shaHex == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        local luaInfo = {
            ok = unpack200Ok and bitVectorsOk and sha256Ok,
            version = type(_VERSION) == "string" and _VERSION or "unknown",
            unpack200Ok = unpack200Ok,
            hasGlobalUnpack = (type(rawget(_G, "unpack")) == "function"),
            hasTableUnpack = (type(table) == "table" and type(table.unpack) == "function"),
            bitAvailable = bitAvail,
            bit32Available = (type(bit32Tbl) == "table"),
            bitSigned32 = bitSigned32,
            bitRshiftLogical = bitRshiftLogical,
            bitVectorsOk = bitVectorsOk,
            sha256Ok = sha256Ok,
        }

        -- 4. GCS & Wire-v2 single-frame micro-benchmarks (< 5 ms total)
        local gcsHks = probeState.gcsHks
        if not gcsHks then
            gcsHks = {}
            local s1, s2 = 0x12345678, 0x9E3779B9
            for i = 1, 64 do
                local b = {}
                for j = 1, 9 do
                    s1 = (s1 * 1103515245 + 12345 + i * 97 + j) % 2147483648
                    s2 = (s2 * 1664525 + 1013904223 + j) % 4294967296
                    b[j] = (floor(s1 / 65536) + floor(s2 / 16777216)) % 256
                end
                gcsHks[i] = char(b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9])
            end
            probeState.gcsHks = gcsHks
        end
        local tg0 = clk()
        local gBits, gDec
        for _ = 1, 3 do
            gBits = Store.GcsBuild(gcsHks, 6, 0x4242)
            gDec = gBits and Store.GcsDecode(gBits, 64, 6, 0x4242) or nil
        end
        local gcsBuildMs = max(0, clk() - tg0) / 3
        local tq0 = clk()
        local gHits = 0
        if gDec then
            for i = 1, 64 do if Store.GcsHas(gDec, gcsHks[i]) then gHits = gHits + 1 end end
        end
        local gcsQueryUs = (max(0, clk() - tq0) * 1000) / 64

        local id = Store.EnsureIdentity()
        local sampleWire = Store.BuildBodyWire("P", { app = "scrolls", board = "tavern", title = "ProbeTitle", body = "Probe v2 pack/unpack micro-benchmark body" })
        local sampleSig = A.B64Encode(rep("e", 16) .. rep("s", 16))
        local sampleIt = Wire.FromV1({
            kind = "P", scope = "realm", author = id.author, kid = id.kid, pub = id.pub,
            ts = nowWall, pow = "A", sig = sampleSig, wire = sampleWire,
        })
        local tw0 = clk()
        local wFrames
        for _ = 1, 5 do
            wFrames = sampleIt and Wire.Pack({ { it = sampleIt, t = 0, now = nowWall } }, { now = nowWall, sender = id.author }, {}) or nil
        end
        local wirePackMs = max(0, clk() - tw0) / 5
        local tu0 = clk()
        local wDec
        if wFrames and wFrames[1] then
            for _ = 1, 5 do wDec = Wire.DecodeFrame(wFrames[1], { now = nowWall, sender = id.author }) end
        end
        local wireUnpackMs = max(0, clk() - tu0) / 5
        local benchOk = (gHits == 64 and wDec ~= nil and wDec[1] ~= nil and wDec[1].t == "item")

        -- 5. Loopback `SendAddonMessage("WHISPER", self)` pass-through probe (sync or async arrival)
        local me = A.PlayerFullName()
        local canSendAddon = (C_ChatInfo ~= nil and type(C_ChatInfo.SendAddonMessage) == "function")
        local lbRaw1 = "\127AZP1:" .. tok .. ":\000\001|\t\n\r~|Hitem:19019|h[TF]|h|cffff8000\192\128\254" .. sub(hi128, 1, 96)
        local lbFrame1 = Wire.Mask(lbRaw1)
        local lbPad2Len = max(1, 248 - 128 - (14 + #tok))
        local lbRaw2 = "\127AZP2:" .. tok .. ":\000\001|\t\n\r|" .. hi128 .. rep("p", lbPad2Len)
        lbRaw2 = sub(lbRaw2, 1, 248)
        local lbFrame2 = Wire.Mask(lbRaw2)

        local report = {
            ok = framingOk and azInfo.ok and luaInfo.ok and benchOk,
            at = nowWall,
            monoAt = mNow,
            clockSource = clkSrc,
            totalMs = 0,
            azTextEnabled = A.IsAzTextEnabled(),
            localFeatures = Wire.LocalFeatures(),
            framing = {
                ok = framingOk,
                nastyExact = nastyExact,
                esc248Ok = esc248Ok,
                nomask249Ok = nomask249Ok,
            },
            azText = azInfo,
            lua = luaInfo,
            bench = {
                ok = benchOk,
                sha256Ms = sha256Ms,
                azTextEncodeMs = azEncMs,
                azTextDecodeMs = azDecMs,
                gcsBuildMs = gcsBuildMs,
                gcsQueryUs = gcsQueryUs,
                wirePackMs = wirePackMs,
                wireUnpackMs = wireUnpackMs,
            },
            loopback = {
                supported = canSendAddon,
                target = me,
                sentCount = 0,
                recvCount = 0,
                exactCount = 0,
                allExact = false,
                pending = false,
                sendResults = {},
                lastLatencyMs = nil,
            },
            bnet = {
                available = false,
                api = "none",
                status = "unavailable",
                targetId = nil,
                returnType = nil,
                returnCode = nil,
                maxSafeBytes = nil,
                sizeResults = nil,
                loopbackReceived = false,
                loopbackExact = nil,
            },
        }

        probeState.slots = {}
        probeState.bnetSlot = nil
        probeState.startedMono = mNow
        probeState.startedClk = clk()
        probeState.clkFn = clk
        probeState.quiet = quiet
        probeState.onLoopback = opts and opts.onLoopback or nil
        probeState.lastReport = report
        probeState.inCall = true

        local okIo, ioErr = pcall(function()
            if opts == nil or opts.loopback ~= false then
                if canSendAddon and lbFrame1 and lbFrame2 then
                    probeState.slots[1] = { frame = lbFrame1, raw = lbRaw1, sentOk = true, received = false }
                    probeState.slots[2] = { frame = lbFrame2, raw = lbRaw2, sentOk = true, received = false }
                    probeState.active = true
                    local sentN = 0
                    for idxS = 1, 2 do
                        local sl = probeState.slots[idxS]
                        local okS, resS = pcall(C_ChatInfo.SendAddonMessage, A.PREFIX, sl.frame, "WHISPER", me)
                        report.loopback.sendResults[idxS] = okS and resS or ("err:" .. tostring(resS))
                        local accepted = okS and (resS == nil or resS == true or resS == 0)
                        sl.sentOk = accepted
                        if accepted then sentN = sentN + 1 end
                    end
                    report.loopback.sentCount = sentN
                    local pendN = 0
                    for idxS = 1, 2 do
                        local sl = probeState.slots[idxS]
                        if sl.sentOk and not sl.received then pendN = pendN + 1 end
                    end
                    report.loopback.pending = (pendN > 0)
                    report.loopback.allExact = (sentN > 0 and report.loopback.exactCount == sentN and pendN == 0)
                    if sentN == 0 then probeState.active = false end
                end
            end

            -- 6. `C_BattleNet.SendGameData` / `BNSendGameData` availability, return-code & payload size check
            local hasModernBN = (C_BattleNet ~= nil and type(C_BattleNet.SendGameData) == "function")
            local hasLegacyBN = (type(BNSendGameData) == "function")
            local bnFn = hasModernBN and C_BattleNet.SendGameData or (hasLegacyBN and BNSendGameData or nil)
            report.bnet.available = (bnFn ~= nil)
            report.bnet.api = hasModernBN and "C_BattleNet.SendGameData" or (hasLegacyBN and "BNSendGameData" or "none")
            if bnFn then
                local targetId = opts and A.Num(opts.bnetTarget) or nil
                if not targetId and not (opts and opts.probeBNet == false) then
                    for _, gId in pairs(Y.ScanBNetFriends()) do
                        if type(gId) == "number" and gId > 0 then targetId = gId; break end
                    end
                end
                if opts and opts.probeBNet == false and not targetId then
                    report.bnet.status = "skipped"
                elseif not targetId then
                    report.bnet.status = "no_bnet_peer"
                else
                    report.bnet.targetId = targetId
                    local sizes = (opts and type(opts.bnetSizes) == "table" and #opts.bnetSizes > 0) and opts.bnetSizes or { 250 }
                    local sRes, maxSafe = {}, 0
                    for i = 1, min(8, #sizes) do
                        local sz = A.Num(sizes[i]) and max(16, floor(sizes[i])) or 250
                        local bf = buildBNetProbeFrame(sz, tok .. "_" .. tostring(i))
                        if i == 1 then
                            probeState.bnetSlot = { frame = bf, received = false }
                            probeState.active = true
                        end
                        local okB, resB = pcall(bnFn, targetId, A.PREFIX, bf)
                        local rType = okB and type(resB) or "error"
                        local pass = okB and (resB == true or resB == 0)
                        sRes[#sRes + 1] = { bytes = #bf, ok = pass, returnType = rType, returnCode = okB and resB or tostring(resB) }
                        if i == 1 then
                            report.bnet.returnType = rType
                            report.bnet.returnCode = okB and resB or tostring(resB)
                            if not pass then probeState.bnetSlot = nil end
                        end
                        if pass then
                            if #bf > maxSafe then maxSafe = #bf end
                        else
                            if not okB then
                                report.bnet.status = "error"
                            elseif resB == 3 or resB == 8 then
                                report.bnet.status = "throttled"
                            else
                                report.bnet.status = "rejected"
                            end
                            break
                        end
                    end
                    report.bnet.sizeResults = sRes
                    report.bnet.maxSafeBytes = maxSafe
                    if report.bnet.status == "unavailable" then
                        report.bnet.status = (maxSafe > 0) and "ok" or "rejected"
                    end
                end
            end
        end)
        probeState.inCall = false
        if not okIo then
            probeState.active = false
            error(ioErr)
        end
        if not report.loopback.pending and (not probeState.bnetSlot or probeState.bnetSlot.received or report.bnet.status ~= "ok") then
            probeState.active = false
        end
        report.totalMs = max(0, clk() - tStart)
        if report.loopback.sentCount > 0 and not report.loopback.pending and type(probeState.onLoopback) == "function" then
            pcall(probeState.onLoopback, report)
        end

        if not quiet then
            local lbStatus = (not report.loopback.supported and "no_api")
                or (report.loopback.allExact and format("PASS(%d/%d)", report.loopback.exactCount, report.loopback.sentCount))
                or (report.loopback.pending and format("WAIT(%d/%d)", report.loopback.recvCount, report.loopback.sentCount))
                or format("FAIL(%d/%d)", report.loopback.exactCount, report.loopback.sentCount)
            A.Print(format("probe %s (%.2fms, %s) · frame=%s · aztext=%s(ratio=%.2f, on=%s) · loopback=%s",
                report.ok and "PASS" or "FAIL", report.totalMs, report.clockSource,
                report.framing.ok and "ok" or "FAIL",
                report.azText.ok and "ok" or "FAIL", report.azText.ratio or 0, tostring(report.azTextEnabled),
                lbStatus))
            A.Print(format("probe bnet=%s(%s, ret=%s:%s, max=%sB) · lua=%s(unpack200=%s, bit=%s/%s) · bench az=%.2f/%.2fms gcs=%.2fms wire=%.2f/%.2fms",
                report.bnet.status, report.bnet.api, tostring(report.bnet.returnType), tostring(report.bnet.returnCode), tostring(report.bnet.maxSafeBytes or "-"),
                report.lua.version, tostring(report.lua.unpack200Ok),
                tostring(report.lua.bitAvailable), report.lua.bitSigned32 == nil and "-" or (report.lua.bitSigned32 and "s32" or "u32"),
                report.bench.azTextEncodeMs, report.bench.azTextDecodeMs, report.bench.gcsBuildMs,
                report.bench.wirePackMs, report.bench.wireUnpackMs))
        end

        return report
    end
end

-------------------------------------------------------------------------------
--  Frame Driver & Slash Commands
-------------------------------------------------------------------------------
_G["SLASH_AZNET1"] = "/aznet"
if not SlashCmdList then SlashCmdList = {} end
SlashCmdList.AZNET = function(msg)
    msg = string.lower(string.gsub(msg or "", "^%s*(.-)%s*$", "%1"))
    if (msg == "sync" or msg == "gc" or msg == "off" or msg == "on" or msg == "probe") and not ready then
        A.Print("AzNet is not ready yet (waiting for PLAYER_LOGIN).")
        return
    end
    if msg == "sync" then
        Y.SyncNow()
        A.Print("mesh sync triggered.")
    elseif msg == "gc" then
        Store.GarbageCollect()
        A.Print("storage garbage collection complete.")
    elseif msg == "probe" then
        A.RunPlatformProbe()
    elseif msg == "peers" then
        local peers = Y.Peers()
        if #peers == 0 then A.Print("no mesh peers discovered yet.") return end
        for i = 1, min(10, #peers) do
            local p = peers[i]
            A.Print(format("%s [%s] %s · %s", p.name, p.kid or "?", p.online and "|cff5dcaa5online|r" or "offline", p.chan))
        end
    elseif msg == "off" or msg == "on" then
        A.SetEnabled(msg == "on")
        A.Print("mesh networking " .. (A.IsEnabled() and "enabled." or "paused."))
    else
        local s = A.Stats()
        A.Print(format("id %s@%s · %d items (%d certs) · %d/%d peers online · tx %dB rx %dB",
            A.ShortName(s.author), s.kid or "?", s.envelopes, s.certs, s.peersOnline, s.peersKnown, s.bytesSent, s.bytesRecv))
    end
end

local driver = CreateFrame and CreateFrame("Frame")
if driver then
    local flushAcc, tickAcc = 0, 0
    local wasInLockdown = false
    local function onLockdownExit()
        A.DrainEvents()
        Wire.DrainDeferred()
        Wire.SetLockdownHold(A.MonoTime() + random() * 8.0)
    end
    driver:SetScript("OnUpdate", function(_, dt)
        if not ready then return end
        dt = type(dt) == "number" and dt or 0
        local locked = A.InLockdown()
        if locked then
            wasInLockdown = true
        elseif wasInLockdown then
            wasInLockdown = false
            onLockdownExit()
        end
        flushAcc = flushAcc + dt
        if flushAcc >= 0.10 then
            flushAcc = 0
            if not A.InLockdown() then A.DrainEvents() end
            local mNowFlush = A.MonoTime()
            flushPendingVotes(mNowFlush)
            flushPendingEphemeral(mNowFlush)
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
    pcall(driver.RegisterEvent, driver, "PLAYER_GUILD_UPDATE")
    pcall(driver.RegisterEvent, driver, "PLAYER_REGEN_ENABLED")
    pcall(driver.RegisterEvent, driver, "ENCOUNTER_END")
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
            state.loginWallAt = A.Now()
            state.lastRxAt = nil
            state.probeInt = nil
            state.guildBeaconInt = Y.BEACON_GUILD_SEC
            state.guildIntAt = mNow
            state.groupBeaconInt = Y.BEACON_GUILD_SEC
            state.groupIntAt = mNow
            state.peerSeenMono = {}
            state.chanPeers = { GUILD = {}, PARTY = {}, RAID = {}, INSTANCE_CHAT = {} }
            state.guildSessionPeers = {}
            state.unpProbesSent = 0
            state.dirtyBridgeAt = nil
            state.dirtyFromChan = nil
            state.dirtyFromPeer = nil
            state.dirtyGuildRelayed = false
            state.dirtyNeedsGuild = false
            state.dirtyHasUni = false
            state.dirtySingleEnv = nil
            state.dirtyPrevDigest = nil
            state.friendBeacon = {}
            state.peerSyncAt = {}
            state.peerSyncDigest = {}
            state.peerStalePair = {}
            state.peerFollowUp = {}
            state.peerShardCursor = {}
            state.peerBuckets = {}
            state.peerExactDigest = {}
            state.peerBeaconSentAt = {}
            clearCatchUp()
            state.slottedSync = {}
            state.pendingGuildRelay = {}
            state.pendingGuildRelayCount = 0
            state.peerLastSQ0At = {}
            state.pendingVoteOut = {}
            state.lastVoteSentAt = {}
            state.itemFrom = {}
            state.itemFromRing = {}
            state.itemFromRingPos = 0
            state.ephemPending = {}
            state.ephemPendingCount = 0
            state.ephemLastSentAt = {}
            state.ephemLastSentCount = 0
            state.ephemSeq = 0
            state.ephemSeenSeq = {}
            state.ephemSeenSeqCount = 0
            state.ephemIn = {}
            state.ephemInCount = 0
            state.ephemInAppKeys = {}
            state.peerGuildDigest = {}
            state.peerGuildSyncAt = {}
            state.peerLastGSQAt = {}
            state.peerInterest = {}
            state.peerInterestCount = 0
            state.peerIsV1 = {}
            state.guildPeerFeat = {}
            state.peerUsesV1Digest = {}
            state.peerHoldsMyKey = {}
            state.peerSentFeat = {}
            state.peerParts = {}
            state.peerPartsCount = 0
            state.peerGuildParts = {}
            state.pendingSummaryMeta = {}
            state.pendingSummaryMetaCount = 0
            state.guildHasV1Peer = false
            state.guildEpoch = (state.guildEpoch or 0) + 1
            state.guildGsqTries = {}
            state.guildV2BeaconSeq = 0
            state.guildLastOnlineCnt = 0
            state.guildOnlineFull = nil
            state.guildOnlineCount = 0
            if Wire.ClearPeerFeatures then Wire.ClearPeerFeatures() end
            state.slottedGuildSync = nil
            state.nextGuildScopeBeacon = nil
            state.lastGuildScopeAnnounceAt = -999
            state.guildAnnouncedPeers = {}
            state.friendEnvSent = {}
            stateBNet.byPeer = {}
            stateBNet.byId = {}
            local initGrp = activeGroupChannel()
            state.hadGroup = initGrp ~= nil
            state.lastGroupChan = initGrp
            state.nextGuildBeacon = mNow + jitter(4.0, 16.0)
            state.nextFriendsBeacon = mNow + jitter(3.0, 10.0)
            state.nextGroupBeacon = nil
            wasInLockdown = A.InLockdown()
            Wire.SetLockdownHold(nil)

            ready = true
            local q = readyQueue
            readyQueue = {}
            for i = 1, #q do
                local entry = q[i]
                if entry.active then
                    entry.active = false
                    local ok, err = pcall(entry.fn)
                    if not ok then
                        A.failures["ready"] = A.failures["ready"] or tostring(err)
                    end
                end
            end
            A.Emit("ready")
        elseif not ready then
            return
        elseif event == "CHAT_MSG_ADDON" then
            Wire.ReceiveFrame(a1, a2, a3, a4)
        elseif event == "BN_CHAT_MSG_ADDON" then
            if A.IsSecret(a1) or A.IsSecret(a2) or A.IsSecret(a3) or A.IsSecret(a4) then return end
            local fullSender = Y.ResolveBNetSender(a4)
            if fullSender then
                Wire.ReceiveFrame(a1, a2, "BNET", fullSender)
            end
        elseif event == "BN_FRIEND_ACCOUNT_ONLINE" or event == "FRIENDLIST_UPDATE" then
            state.nextFriendsBeacon = min(state.nextFriendsBeacon or 9e9, A.MonoTime() + jitter(2.0, 4.0))
        elseif event == "GROUP_ROSTER_UPDATE" then
            local curGrp = activeGroupChannel()
            if (curGrp == nil and state.lastGroupChan ~= nil)
                or (state.lastGroupChan ~= nil and curGrp ~= nil
                    and (state.lastGroupChan == "INSTANCE_CHAT") ~= (curGrp == "INSTANCE_CHAT")) then
                if Store.BumpGroupEpoch then Store.BumpGroupEpoch() end
            end
            state.lastGroupChan = curGrp
            state.hadGroup = curGrp ~= nil
            state.nextGroupBeacon = min(state.nextGroupBeacon or 9e9, A.MonoTime() + jitter(3.0, 6.0))
        elseif event == "PLAYER_GUILD_UPDATE" then
            if Store.OnGuildChanged then Store.OnGuildChanged() end
            state.peerGuildDigest = {}
            state.peerGuildSyncAt = {}
            state.peerGuildParts = {}
            state.pendingSummaryMeta = {}
            state.pendingSummaryMetaCount = 0
            state.guildHasV1Peer = false
            state.guildEpoch = (state.guildEpoch or 0) + 1
            state.guildGsqTries = {}
            state.guildPeerFeat = {}
            state.guildSessionPeers = {}
            state.guildV2BeaconSeq = 0
            state.guildLastOnlineCnt = 0
            state.guildOnlineAt = nil
            state.guildOnlineFull = nil
            state.guildOnlineCount = 0
            state.slottedGuildSync = nil
            state.nextGuildScopeBeacon = nil
            state.guildAnnouncedPeers = {}
        elseif event == "PLAYER_REGEN_ENABLED" or event == "ENCOUNTER_END" then
            if not A.InLockdown() then
                wasInLockdown = false
                onLockdownExit()
            end
        end
    end)
end
