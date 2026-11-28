-------------------------------------------------------------------------------
--  AzNet Sync.lua - Peer Discovery, Bloom-Filter Anti-Entropy Gossip, Offline
--  Whisper Guard, Public Addon SDK, Slash Commands, and iZeroth Settings Hook.
--
--  Protocol Messages (over Wire):
--    B \t ver \t kid \t topDigest \t envCount \t maxTs64 \t pub
--      (Beacon: announces live presence + rolling store digest + direct key!)
--    S \t topDigest \t bloomEncoded
--      (Sync summary: 1,024-bit 3-hash Bloom filter of known IDs)
--    W \t id1,id2,...
--      (Want pull: explicit request for missing root/cert IDs)
--    K \t ... (Identity Cert)
--    E \t ... (Signed Content Envelope)
-------------------------------------------------------------------------------
local A = AzNet
local Crypto, Store, Wire = A.Crypto, A.Store, A.Wire
local Y = {}
A.Sync = Y

local floor, min, max = math.floor, math.min, math.max
local sub, find, gmatch, format = string.sub, string.find, string.gmatch, string.format
local concat, sort = table.concat, table.sort

Y.BEACON_GUILD_SEC = 120
Y.BEACON_YELL_SEC = 90
Y.BEACON_FRIENDS_SEC = 150
Y.SYNC_PEER_COOLDOWN = 45
Y.PEER_ONLINE_TTL = 600
Y.MAX_PEERS = 120

local state = {
    lastGuildBeacon = -999,
    lastGroupBeacon = -999,
    lastYellBeacon = -999,
    lastFriendsBeacon = -999,
    lastWhisperProbe = -999,
    dirtyBridgeAt = nil,      -- debounced cross-bridge beacon when new gossip arrives!
    lastDirtySent = -999,
    peerSyncAt = {},          -- peer -> monoTime
    peerSyncDigest = {},      -- peer -> peerDigest last synced against
    bnetByPeer = {},          -- fullAuthor -> gameAccountID (live session BNet route, works cross-faction!)
    peerByBnet = {},          -- gameAccountID -> fullAuthor
    pendingWhispers = {},     -- shortName -> monoTime (for suppressing ERR_CHAT_PLAYER_NOT_FOUND_S)
    pendingCertQueue = {},    -- author..":"..kid -> { env, at } (envelopes waiting on missing cert)
    syncSaltSeq = 0,
}

-------------------------------------------------------------------------------
--  Battle.net (`BNSendGameData`) & Character Friends (`C_FriendList`) Bridges
--  * Battle.net friends playing WoW on the same realm bridge BOTH guilds AND
--    factions (Alliance <-> Horde) with a 3,800-byte unfragmented frame limit!
--  * Character friends with `connected == true` bridge separate guilds across
--    zones with zero offline-whisper guesswork.
-------------------------------------------------------------------------------
local function sameRealm(r)
    if type(r) ~= "string" or r == "" then return true end
    r = string.gsub(r, "[%s%c|]+", "")
    return r == "" or string.lower(r) == string.lower(A.RealmName())
end

local function inspectGameAccount(ga, out)
    if type(ga) ~= "table" or A.IsSecret(ga.gameAccountID) or A.IsSecret(ga.characterName) then return end
    local wowProg = (type(BNET_CLIENT_WOW) == "string" and BNET_CLIENT_WOW) or "WoW"
    if ga.isOnline == false then return end
    if ga.clientProgram and ga.clientProgram ~= wowProg then return end
    local gId = A.Num(ga.gameAccountID)
    local charName = type(ga.characterName) == "string" and ga.characterName or nil
    if not (gId and gId > 0 and charName and charName ~= "") then return end
    if not sameRealm(ga.realmName) then return end
    local full = A.NormalizeAuthor(charName)
    if not full or full == A.PlayerFullName() then return end
    state.bnetByPeer[full] = gId
    state.peerByBnet[gId] = full
    if out then out[full] = gId end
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
            local map = {}
            inspectGameAccount(ga, map)
            local resolved = state.peerByBnet[gameAccountID]
            if resolved then return resolved end
        end
    end
    return state.peerByBnet[gameAccountID]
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

local function hasBNetSend()
    return (C_BattleNet and type(C_BattleNet.SendGameData) == "function") or type(BNSendGameData) == "function"
end

-- Routes unicast traffic via BNET if available (cross-faction safe + 1KB frame!), else WHISPER
function Y.EnqueueToPeer(peerName, payload, priority, dedupKey)
    local bnetId = state.bnetByPeer[peerName]
    if bnetId and A.DB().cfg.friendBridge and hasBNetSend() then
        return Wire.Enqueue(payload, "BNET", bnetId, priority, dedupKey)
    end
    return Wire.Enqueue(payload, "WHISPER", peerName, priority, dedupKey)
end

-------------------------------------------------------------------------------
--  Offline Whisper Chat-Spam Filter (prevents "No player named X" system lines
--  when probing saved mesh peers who have logged off)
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
        -- Cap peer table size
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
        end
    end
end

function Y.Peers()
    local rdb = A.RealmDB()
    local now = A.Now()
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
            inSync = (p.digest ~= nil and p.digest == (Store.Digest())),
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
--  Beacon, Bloom Sync & Gossip Broadcasts
-------------------------------------------------------------------------------
function Y.MakeBeacon()
    local id = Store.EnsureIdentity()
    local digest, count, maxTs = Store.Digest()
    return concat({ "B", tostring(A.VERSION), id.kid, digest, tostring(count), A.EncodeInt(maxTs), id.pub }, "\t")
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

local function canYellBeacon()
    if not A.DB().cfg.yellBeacons or A.InLockdown() then return false end
    local okI, inInst = A.Quiet("IsInInstance", IsInInstance)
    if okI and inInst then return false end
    return true
end

function Y.BroadcastEnvelope(env, cert, priority)
    priority = priority or Wire.PRI_NORMAL
    local eLine = Wire.EncodeEnvelope(env)
    local cLine = cert and Wire.EncodeCert(cert) or nil
    local sent = {}

    local function pushTo(chan, target)
        local key = chan .. ":" .. tostring(target or "")
        if sent[key] then return end
        sent[key] = true
        if cLine then Wire.Enqueue(cLine, chan, target, priority, "K_" .. cert.kid) end
        Wire.Enqueue(eLine, chan, target, priority, env.id)
    end

    if isInGuild() then pushTo("GUILD", nil) end
    local grp = activeGroupChannel()
    if grp then pushTo(grp, nil) end
    if canYellBeacon() then pushTo("YELL", nil) end

    -- Bridge across factions & guilds via online Battle.net WoW friends!
    local bnetNotified = {}
    if A.DB().cfg.friendBridge and hasBNetSend() then
        local bnetFriends = Y.ScanBNetFriends()
        local bCount = 0
        for peerName, gId in pairs(bnetFriends) do
            bnetNotified[peerName] = true
            pushTo("BNET", gId)
            bCount = bCount + 1
            if bCount >= 6 then break end
        end
    end

    -- Also push to up to 4 online mesh/friend peers outside our guild to bridge guilds & zones!
    if A.DB().cfg.whisperSync then
        local whispered = 0
        local seenPeer = {}
        for _, fName in ipairs(Y.ScanCharFriends()) do
            if not bnetNotified[fName] then
                seenPeer[fName] = true
                pushTo("WHISPER", fName)
                whispered = whispered + 1
                if whispered >= 3 then break end
            end
        end
        local peers = Y.Peers()
        for i = 1, #peers do
            if whispered >= 5 then break end
            local p = peers[i]
            if p.online and p.chan ~= "GUILD" and not seenPeer[p.name] and not bnetNotified[p.name] then
                if p.chan == "BNET" and state.bnetByPeer[p.name] then
                    pushTo("BNET", state.bnetByPeer[p.name])
                else
                    pushTo("WHISPER", p.name)
                end
                whispered = whispered + 1
            end
        end
    end
end

function Y.SendSyncSummary(targetPeer, peerDigestHint)
    if not A.DB().cfg.whisperSync or not targetPeer then return false end
    local mNow = A.MonoTime()
    local elapsed = mNow - (state.peerSyncAt[targetPeer] or -999)
    local minWait = (peerDigestHint and peerDigestHint ~= state.peerSyncDigest[targetPeer]) and 3.0 or Y.SYNC_PEER_COOLDOWN
    if elapsed < minWait then return false end
    state.peerSyncAt[targetPeer] = mNow
    if peerDigestHint then state.peerSyncDigest[targetPeer] = peerDigestHint end
    state.syncSaltSeq = (state.syncSaltSeq + 1) % 4096
    local salt = A.EncodeInt((A.Now() % 4096) * 64 + (state.syncSaltSeq % 64))
    local bf = Store.BuildBloom(salt)
    local digest = Store.Digest()
    local line = concat({ "S", digest, Crypto.BloomEncode(bf) }, "\t")
    -- Also introduce our direct CERT so the peer immediately binds our key with TRUST_DIRECT!
    local myCert = Store.MyCert()
    if myCert then
        Y.EnqueueToPeer(targetPeer, Wire.EncodeCert(myCert), Wire.PRI_NORMAL, "K_" .. myCert.kid)
    end
    return Y.EnqueueToPeer(targetPeer, line, Wire.PRI_NORMAL, "SYNC_" .. targetPeer)
end

function Y.RequestMissing(targetPeer, ids)
    if not targetPeer or type(ids) ~= "table" or #ids == 0 then return end
    local slice = {}
    for i = 1, min(10, #ids) do slice[i] = ids[i] end
    Y.EnqueueToPeer(targetPeer, "W\t" .. concat(slice, ","), Wire.PRI_NORMAL)
end

function Y.BeaconFriends()
    if not A.DB().cfg.friendBridge then return end
    local b = Y.MakeBeacon()
    local bnetSent = {}
    if hasBNetSend() then
        local bCount = 0
        for peerName, gId in pairs(Y.ScanBNetFriends()) do
            bnetSent[peerName] = true
            Wire.Enqueue(b, "BNET", gId, Wire.PRI_NORMAL, "BEACON_BN_" .. tostring(gId))
            bCount = bCount + 1
            if bCount >= 8 then break end
        end
    end
    if A.DB().cfg.whisperSync then
        local fCount = 0
        for _, fName in ipairs(Y.ScanCharFriends()) do
            if not bnetSent[fName] then
                Wire.Enqueue(b, "WHISPER", fName, Wire.PRI_LOW, "BEACON_FR_" .. fName)
                fCount = fCount + 1
                if fCount >= 6 then break end
            end
        end
    end
end

function Y.SyncNow()
    local b = Y.MakeBeacon()
    if isInGuild() then Wire.Enqueue(b, "GUILD", nil, Wire.PRI_NORMAL, "BEACON") end
    local grp = activeGroupChannel()
    if grp then Wire.Enqueue(b, grp, nil, Wire.PRI_NORMAL, "BEACON") end
    if canYellBeacon() then Wire.Enqueue(b, "YELL", nil, Wire.PRI_NORMAL, "BEACON") end
    Y.BeaconFriends()
    local peers = Y.Peers()
    for i = 1, min(3, #peers) do
        state.peerSyncAt[peers[i].name] = nil
        Y.SendSyncSummary(peers[i].name)
    end
end

-------------------------------------------------------------------------------
--  Inbound Protocol Dispatch
-------------------------------------------------------------------------------
local function flushPendingForCert(author, kid)
    local ck = author .. ":" .. kid
    local q = state.pendingCertQueue[ck]
    if not q then return end
    state.pendingCertQueue[ck] = nil
    for i = 1, #q do
        Store.IngestEnvelope(q[i], nil)
    end
end

local function handlePayload(line, chan, sender)
    local tag = sub(line, 1, 2)

    if tag == "B\t" then
        local verS, kid, digest, cntS, maxTs64, pub =
            string.match(line, "^B\t(%d+)\t([%w_%-]+)\t([%x]+)\t(%d+)\t([%w_%-]+)\t([%w_%-]+)$")
        if not kid or not digest then return end
        -- Direct beacon from `sender`: if we have their pubkey, verify or upgrade direct trust!
        if pub and Crypto.KeyId(pub) == kid and Crypto.ValidatePubKey(pub) then
            local existing = Store.GetCert(sender, kid)
            if existing and (existing.trust or 0) < Store.TRUST_DIRECT then
                existing.trust = Store.TRUST_DIRECT
            end
        end
        local peer = Y.TouchPeer(sender, kid, chan, digest, tonumber(cntS) or 0)
        local myDigest = Store.Digest()
        if digest ~= myDigest then
            Y.SendSyncSummary(sender, digest)
        else
            peer.inSync = true
        end
        return
    end

    if tag == "S\t" then
        local peerDigest, bfEnc = string.match(line, "^S\t([%x]+)\t(.+)$")
        if not peerDigest or not bfEnc then return end
        Y.TouchPeer(sender, nil, chan, peerDigest, nil)
        local myDigest = Store.Digest()
        if peerDigest == myDigest then return end
        local bf = Crypto.BloomDecode(bfEnc)
        if not bf then return end
        local missing = Store.MissingForBloom(bf, 24)
        for i = 1, #missing do
            local item = missing[i]
            if item.kind == "K" then
                Y.EnqueueToPeer(sender, Wire.EncodeCert(item.cert), Wire.PRI_LOW, item.dedupKey)
            else
                Y.EnqueueToPeer(sender, Wire.EncodeEnvelope(item.env), Wire.PRI_LOW, item.dedupKey)
            end
        end
        -- Reciprocal check: if peer has items we might not have, send our Bloom summary back (cooldown guarded)
        Y.SendSyncSummary(sender, peerDigest)
        if #missing > 0 and type(iZeroth) == "table" and type(iZeroth.SetIsland) == "function" then
            pcall(iZeroth.SetIsland, "aznet", {
                app = "scrolls",
                payload = { mode = "mesh" },
                icon = "layers",
                text = format("Syncing %d items → %s", #missing, A.ShortName(sender)),
                duration = 3.0,
            })
        end
        A.Emit("sync", sender, #missing)
        return
    end

    if tag == "W\t" then
        Y.TouchPeer(sender, nil, chan, nil, nil)
        local list = sub(line, 3)
        local sent = 0
        for id in gmatch(list, "[%w_%-]+") do
            if sent >= 10 then break end
            if sub(id, 1, 2) == "K_" then
                local wantKid = sub(id, 3)
                for _, c in pairs(A.RealmDB().certs) do
                    if c.kid == wantKid then
                        Y.EnqueueToPeer(sender, Wire.EncodeCert(c), Wire.PRI_LOW, id)
                        sent = sent + 1
                        break
                    end
                end
            else
                local env = Store.RawEnvelope(id)
                if env then
                    local cert = Store.GetCert(env.author, env.kid)
                    if cert then Y.EnqueueToPeer(sender, Wire.EncodeCert(cert), Wire.PRI_LOW, "K_" .. env.kid) end
                    Y.EnqueueToPeer(sender, Wire.EncodeEnvelope(env), Wire.PRI_LOW, env.id)
                    sent = sent + 1
                end
            end
        end
        return
    end

    if tag == "K\t" then
        local cert = Wire.DecodeCert(line)
        if not cert then return end
        Y.TouchPeer(sender, sender == cert.author and cert.kid or nil, chan, nil, nil)
        Wire.CancelEcho("K_" .. cert.kid, chan)
        local ok = Store.IngestCert(cert, sender)
        if ok then
            flushPendingForCert(cert.author, cert.kid)
        end
        return
    end

    if tag == "E\t" then
        local env = Wire.DecodeEnvelope(line)
        if not env then return end
        Y.TouchPeer(sender, sender == env.author and env.kid or nil, chan, nil, nil)
        local expectedId = Store.MakeEnvId(env.kind, env.author, env.kid, env.ts, env.wire)
        Wire.CancelEcho(expectedId, chan)

        local ok, reason, missAuthor, missKid = Store.IngestEnvelope(env, sender)
        if not ok and reason == "missing cert" and missAuthor and missKid then
            -- Hold up to 6 envelopes per unknown key for 30s and pull the CERT from sender!
            local ck = missAuthor .. ":" .. missKid
            local q = state.pendingCertQueue[ck]
            if not q then q = {}; state.pendingCertQueue[ck] = q end
            if #q < 6 then q[#q + 1] = env end
            Y.RequestMissing(sender, { "K_" .. missKid })
            return
        end
        if ok and type(reason) == "table" then
            -- Schedule a debounced 3s beacon across our other bridges (Guild / BNet / Friends) so multi-hop gossip flows quickly!
            if not state.dirtyBridgeAt then
                state.dirtyBridgeAt = max(A.MonoTime() + 2.5, state.lastDirtySent + 10.0)
            end
            -- If it's a reply to a root post we don't have yet, pull the root post!
            local stored = reason
            if stored.kind == "R" and stored.data and stored.data.root and not Store.RawEnvelope(stored.data.root) then
                Y.RequestMissing(sender, { stored.data.root })
            end
        end
        return
    end
end

Wire.SetHandler(handlePayload)

-------------------------------------------------------------------------------
--  Periodic Heartbeat (Beacons, Saved-Peer Bootstrap Probes, GC)
-------------------------------------------------------------------------------
function Y.Tick(mNow)
    if not A.DB().cfg.enabled or A.InLockdown() then return end
    mNow = mNow or A.MonoTime()
    Wire.PruneReassembly(mNow)

    if isInGuild() and mNow - state.lastGuildBeacon >= Y.BEACON_GUILD_SEC then
        state.lastGuildBeacon = mNow
        Wire.Enqueue(Y.MakeBeacon(), "GUILD", nil, Wire.PRI_NORMAL, "BEACON")
    end

    local grp = activeGroupChannel()
    if grp and mNow - state.lastGroupBeacon >= Y.BEACON_GUILD_SEC then
        state.lastGroupBeacon = mNow
        Wire.Enqueue(Y.MakeBeacon(), grp, nil, Wire.PRI_NORMAL, "BEACON")
    end

    if canYellBeacon() and mNow - state.lastYellBeacon >= Y.BEACON_YELL_SEC then
        state.lastYellBeacon = mNow
        Wire.Enqueue(Y.MakeBeacon(), "YELL", nil, Wire.PRI_LOW, "BEACON")
    end

    if A.DB().cfg.friendBridge and mNow - state.lastFriendsBeacon >= Y.BEACON_FRIENDS_SEC then
        state.lastFriendsBeacon = mNow
        Y.BeaconFriends()
    end

    if state.dirtyBridgeAt and mNow >= state.dirtyBridgeAt then
        state.dirtyBridgeAt = nil
        state.lastDirtySent = mNow
        local b = Y.MakeBeacon()
        if isInGuild() then Wire.Enqueue(b, "GUILD", nil, Wire.PRI_LOW, "BEACON") end
        local grp2 = activeGroupChannel()
        if grp2 then Wire.Enqueue(b, grp2, nil, Wire.PRI_LOW, "BEACON") end
        Y.BeaconFriends()
    end

    -- Bootstrap probe: if 0 online peers, gently whisper 1 recently seen peer from SavedVariables (< 6h old)
    if A.DB().cfg.whisperSync and mNow - state.lastWhisperProbe >= 90 then
        state.lastWhisperProbe = mNow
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
    local digest, envCount, maxTs = Store.Digest()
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
            state.lastGuildBeacon = A.MonoTime() - Y.BEACON_GUILD_SEC + 6
            state.lastYellBeacon = A.MonoTime() - Y.BEACON_YELL_SEC + 8
            state.lastFriendsBeacon = A.MonoTime() - Y.BEACON_FRIENDS_SEC + 4
        elseif event == "CHAT_MSG_ADDON" then
            Wire.ReceiveFrame(a1, a2, a3, a4)
        elseif event == "BN_CHAT_MSG_ADDON" then
            if A.IsSecret(a1) or A.IsSecret(a4) then return end
            local fullSender = Y.ResolveBNetSender(a4)
            if fullSender then
                Wire.ReceiveFrame(a1, a2, "BNET", fullSender)
            end
        elseif event == "BN_FRIEND_ACCOUNT_ONLINE" or event == "FRIENDLIST_UPDATE" then
            state.lastFriendsBeacon = min(state.lastFriendsBeacon, A.MonoTime() - Y.BEACON_FRIENDS_SEC + 3)
        elseif event == "GROUP_ROSTER_UPDATE" then
            state.lastGroupBeacon = A.MonoTime() - Y.BEACON_GUILD_SEC + 5
        end
    end)
end
