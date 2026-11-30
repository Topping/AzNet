-------------------------------------------------------------------------------
--  AzNet Wire.lua - Packet Framing, Multi-Packet Chunking, Inbound DoS Shield,
--  and Token-Bucket Outbound Rate Limiter for C_ChatInfo.SendAddonMessage.
--
--  Constraints honored:
--    * Max 255 bytes per SendAddonMessage payload (`AzNet1` prefix).
--    * Tab-delimited frames. Addon messages on GUILD and Battle.net carry every byte 1-255 unchanged (checked in
--      WoW Forever), so high-entropy fields (signatures, keys, key ids, digests, Bloom bits) travel as raw bytes
--      with NUL, TAB and the escape byte \1 escaped (W.Esc): about 25% smaller than Base64. ZERO NUL bytes.
--    * Fixed outbound budget, independent of how many peers run AzNet: one byte
--      bucket (140 B/s, 600 B burst, counting ChatThrottleLib's 40 B per
--      message, so no second ever exceeds 800 B), message buckets for broadcast
--      chat types and for whispers (3 burst, 0.19/s each; a whisper inside an
--      instance also spends a broadcast token, as the prefix throttle counts it
--      there), and at most 5 distinct whisper targets per minute. 3 priority
--      queues (HIGH = own actions, NORMAL = beacons/certs, LOW = sync), with
--      echo-cancellation when another peer broadcasts the same item first.
--    * Sends nothing during lockdown (InCombatLockdown / encounter): every queue waits.
--    * Inbound per-sender sliding rate cap defeats packet-flood attacks.
-------------------------------------------------------------------------------
local A = AzNet
local W = {}
A.Wire = W

local sub, find, format, gsub, byte, char = string.sub, string.find, string.format, string.gsub, string.byte, string.char
local floor, min, max = math.floor, math.min, math.max
local concat, remove = table.concat, table.remove

W.MAX_FRAME = (A.LIMITS and A.LIMITS.MAX_FRAME) or 250            -- strict margin below WoW's 255-byte ceiling
W.MAX_BNET_FRAME = (A.LIMITS and A.LIMITS.MAX_FRAME) or 250       -- Battle.net frames obey the same byte budget, so they are framed like chat
W.CHUNK_SLICE = (A.LIMITS and A.LIMITS.CHUNK_SLICE) or 215        -- slice payload per C-frame
W.MAX_CHUNKS = (A.LIMITS and A.LIMITS.MAX_CHUNKS) or 8            -- max ~1,720 bytes reassembled
W.RATE_BYTES_PER_SEC = 140   -- sustained budget, incl. MSG_OVERHEAD per frame (keeps the mean client under R4)
W.BURST_BYTES = 600          -- burst + 1 s of refill stays below ChatThrottleLib's 800 B/s
W.MSG_OVERHEAD = 40          -- ChatThrottleLib's per-message overhead, charged to the byte bucket
W.MSG_BURST = 3              -- per message class (broadcast chat types / whispers)
W.MSG_PER_SEC = 0.19         -- 3 + 0.19 * 60 < 15 messages in any minute, < 5 in any 10 s
W.WHISPER_TARGETS_PER_MIN = 5
W.PACK = true                -- pack small queued payloads for one destination into one M frame
W.LOW_TTL_UNICAST = 90       -- an unsent LOW (sync) entry for WHISPER / BNET is stale after this many seconds
W.LOW_TTL_BCAST = 60         -- ... and for a broadcast channel
W.INBOUND_WINDOW = 10        -- seconds
W.INBOUND_MAX_BYTES = 8000   -- max 8 KB / 10s accepted from any single peer

W.PRI_HIGH = 1
W.PRI_NORMAL = 2
W.PRI_LOW = 3

W.stats = {
    framesSent = 0, bytesSent = 0, framesRecv = 0, bytesRecv = 0,
    throttledOut = 0, droppedInFlood = 0, droppedSecret = 0,
    chunksReassembled = 0, suppressedEcho = 0, sendErrors = 0, unreachableDropped = 0, expired = 0, superseded = 0,
}

local queues = { [1] = {}, [2] = {}, [3] = {} }
local queuedByKey = {}       -- dedupKey -> item
local bucket = { tokens = W.BURST_BYTES, lastAt = nil }
local msgBucket = { bcast = { tokens = W.MSG_BURST }, whisper = { tokens = W.MSG_BURST } }
local whisperTargets = {}    -- target -> monoTime of the last whisper to it (rolling 60 s)
local reachableFn = nil      -- set by Sync: may a whisper to this target go out right now?

-- fn(target) -> false if the client can see that a whisper would not arrive (target offline). Asked for every
-- whisper frame at the moment it would be sent, however long it waited in the queue.
function W.SetReachable(fn) reachableFn = fn end

function W.CanWhisperTarget(target, now)
    now = now or A.MonoTime()
    if target and whisperTargets[target] and now - whisperTargets[target] < 60 then return true end
    local n = 0
    for k, at in pairs(whisperTargets) do
        if now - at >= 60 then whisperTargets[k] = nil else n = n + 1 end
    end
    return n < W.WHISPER_TARGETS_PER_MIN - 1
end
local inboundRate = {}       -- sender -> { windowAt, bytes }
local reassembly = {}        -- sender..":"..msgId -> { tot, got, parts, at }
local msgSeq = 0

-------------------------------------------------------------------------------
--  Binary-safe fields
--    Every byte is sent with its top bit flipped (b XOR 0x80), so the zero bytes that dominate sparse Bloom
--    filters and small digests go out as one byte. Three results are escaped (\1 is the escape byte): NUL -> \1\2,
--    \1 -> \1\3, TAB -> \1\4, which costs 3/256 on random data. A field never contains NUL or TAB, so frames stay
--    tab-separated. Inside the addon these values stay Base64 / hex strings; only the wire form is raw.
-------------------------------------------------------------------------------
local NUL = string.char(0)
local ESC_IN = { ["\2"] = NUL, ["\3"] = "\1", ["\4"] = "\t" }
local MAP_OUT, MAP_IN = {}, {}
for b = 0, 255 do
    local x = (b + 128) % 256
    local o = char(x)
    if x == 0 then o = "\1\2" elseif x == 1 then o = "\1\3" elseif x == 9 then o = "\1\4" end
    MAP_OUT[char(b)] = o
    MAP_IN[char(x)] = char(b)
end

function W.Esc(raw)
    return (gsub(raw, ".", MAP_OUT))
end

function W.Unesc(s)
    if find(s, "\1", 1, true) then s = gsub(s, "\1(.)", ESC_IN) end
    return (gsub(s, ".", MAP_IN))
end

-- Base64 text <-> raw wire field; FromWire returns nil unless the raw value has exactly nbytes bytes.
function W.B64ToWire(b64)
    return W.Esc(A.B64Decode(b64) or "")
end

function W.B64FromWire(f, nbytes)
    if type(f) ~= "string" then return nil end
    local raw = W.Unesc(f)
    if nbytes and #raw ~= nbytes then return nil end
    return A.B64Encode(raw)
end

-- Store digest: 16 hex digits <-> 8 raw bytes
function W.HexToWire(hex)
    local t = {}
    for i = 1, #hex - 1, 2 do t[#t + 1] = char(tonumber(sub(hex, i, i + 1), 16) or 0) end
    return W.Esc(concat(t))
end

function W.HexFromWire(f, nbytes)
    if type(f) ~= "string" then return nil end
    local raw = W.Unesc(f)
    if nbytes and #raw ~= nbytes then return nil end
    local t = {}
    for i = 1, #raw do t[i] = format("%02x", byte(raw, i)) end
    return concat(t)
end

-- Crypto.BloomEncode text ("salt:<Base64 of 128 bytes>") <-> wire ("salt:<128 raw bytes>")
function W.BloomToWire(enc)
    local salt, b64 = string.match(enc or "", "^([%w_%-]+):([%w_%-]+)$")
    if not salt then return enc end
    return salt .. ":" .. W.B64ToWire(b64)
end

function W.BloomFromWire(f)
    local salt, raw = string.match(f or "", "^([%w_%-]+):(.+)$")
    if not salt then return nil end
    local b64 = W.B64FromWire(raw, 128)
    return b64 and (salt .. ":" .. b64) or nil
end

-------------------------------------------------------------------------------
--  Envelope <-> Wire Serialization
--    kid 6 raw bytes, pub 24, sig 32 (Base64 inside the addon: 8, 32 and 43 characters). An envelope carries its
--    author's public key, not the key id: the receiver derives kid = KeyId(pub), and no cert has to travel.
-------------------------------------------------------------------------------
W.KID_BYTES, W.PUB_BYTES, W.SIG_BYTES = 6, 24, 32

function W.EncodeCert(c)
    -- K \t author \t kid \t ts64 \t pub \t sig
    return concat({ "K", c.author, W.B64ToWire(c.kid), A.EncodeInt(c.ts), W.B64ToWire(c.pub), W.B64ToWire(c.sig) }, "\t")
end

function W.DecodeCert(line)
    local author, kidF, ts64, pubF, sigF = string.match(line, "^K\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)$")
    local ts = A.DecodeInt(ts64)
    if ts then ts = floor(ts) end   -- an integer on Lua 5.3+ too, so ids built from it match (tostring)
    local kid, pub, sig = W.B64FromWire(kidF, W.KID_BYTES), W.B64FromWire(pubF, W.PUB_BYTES), W.B64FromWire(sigF, W.SIG_BYTES)
    if not (author and kid and ts and pub and sig) then return nil end
    return { author = author, kid = kid, ts = ts, pub = pub, sig = sig }
end

local KID_CACHE_MAX = (A.LIMITS and A.LIMITS.KID_CACHE_MAX) or 2000
local kidOfPub, kidOfPubN = {}, 0

local function keyIdOf(pub)
    local kid = kidOfPub[pub]
    if kid then return kid end
    kid = A.Crypto.KeyId(pub)
    if kidOfPubN >= KID_CACHE_MAX then kidOfPub, kidOfPubN = {}, 0 end
    kidOfPub[pub], kidOfPubN = kid, kidOfPubN + 1
    return kid
end

function W.EncodeEnvelope(e)
    -- E \t kind \t author \t pub \t ts64 \t pow \t sig \t wire
    local pub = e.pub
    if not pub and A.Store then
        local c = A.Store.GetCert(e.author, e.kid)
        pub = c and c.pub
    end
    return concat({ "E", e.kind, e.author, W.B64ToWire(pub or ""), A.EncodeInt(e.ts), e.pow or "A", W.B64ToWire(e.sig), e.wire }, "\t")
end

function W.DecodeEnvelope(line)
    local kind, author, pubF, ts64, pow, sigF, wire =
        string.match(line, "^E\t([PRVD])\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
    -- DecodeInt accumulates in a float; floor it so MakeEnvId(..., env.ts, ...) hashes "1234", not "1234.0"
    -- (Lua 5.1 prints both alike; 5.3+ does not, and the echo / guild-relay cancels then never match)
    local ts = A.DecodeInt(ts64)
    if ts then ts = floor(ts) end
    local pub, sig = W.B64FromWire(pubF, W.PUB_BYTES), W.B64FromWire(sigF, W.SIG_BYTES)
    local kid = pub and keyIdOf(pub)
    if not (kind and author and kid and ts and pow and sig and wire) then return nil end
    return { kind = kind, author = author, kid = kid, pub = pub, ts = ts, pow = pow, sig = sig, wire = wire }
end

-------------------------------------------------------------------------------
--  Outbound Queue, Fragmentation & Echo Cancellation
-------------------------------------------------------------------------------
local function nextMsgId()
    msgSeq = (msgSeq + 1) % 262144
    return A.EncodeInt( (floor(A.MonoTime() * 10) % 4096) * 64 + (msgSeq % 64) )
end

local function splitFrames(payload, maxFrame)
    maxFrame = maxFrame or W.MAX_FRAME
    if #payload <= maxFrame then
        return { payload }
    end
    local tot = floor((#payload + W.CHUNK_SLICE - 1) / W.CHUNK_SLICE)
    if tot > W.MAX_CHUNKS then return nil, "payload exceeds max chunks" end
    local mid = nextMsgId()
    local frames = {}
    for i = 1, tot do
        local s = (i - 1) * W.CHUNK_SLICE + 1
        local slice = sub(payload, s, s + W.CHUNK_SLICE - 1)
        frames[i] = concat({ "C", mid, tostring(i), tostring(tot), slice }, "\t")
    end
    return frames
end

function W.FrameCount(payload, chatType)
    if type(payload) ~= "string" or payload == "" then return 0 end
    local limit = (chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
    if #payload <= limit then return 1 end
    return floor((#payload + W.CHUNK_SLICE - 1) / W.CHUNK_SLICE)
end

-- serve: the entry answers a peer's summary or request (an item or cert batch); see W.DropServeTo.
function W.Enqueue(payload, chatType, target, priority, dedupKey, serve)
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return false, "disabled" end
    if type(payload) ~= "string" or payload == "" then return false, "empty" end
    priority = priority or W.PRI_NORMAL
    local key = dedupKey and (chatType .. ":" .. tostring(target or "") .. ":" .. dedupKey) or nil
    if key and queuedByKey[key] then
        return true, "already queued"
    end
    local limit = (chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
    local frames, err = splitFrames(payload, limit)
    if not frames then return false, err end
    local q = queues[priority] or queues[W.PRI_NORMAL]
    local entry = { frames = frames, idx = 1, chatType = chatType, target = target, key = key, dedupKey = dedupKey,
        at = A.MonoTime(), serve = serve }
    q[#q + 1] = entry
    if key then queuedByKey[key] = entry end
    return true
end

-- Cancels pending broadcast of `dedupKey` on shared channels (echo suppression)
function W.CancelEcho(dedupKey, chan)
    if not dedupKey then return end
    for p = W.PRI_NORMAL, W.PRI_LOW do
        local q = queues[p]
        for i = #q, 1, -1 do
            local it = q[i]
            if it.dedupKey == dedupKey and it.idx == 1 and (not chan or it.chatType == chan) then
                if it.key then queuedByKey[it.key] = nil end
                remove(q, i)
                W.stats.suppressedEcho = W.stats.suppressedEcho + 1
            end
        end
    end
end

function W.HasQueued(chatType, target, dedupKey)
    if not dedupKey then return false end
    return queuedByKey[chatType .. ":" .. tostring(target or "") .. ":" .. dedupKey] ~= nil
end

-- A fresh summary from a peer supersedes any queued batch for that SAME shard, and a peer that announces our digest
-- (serveTag == nil) needs nothing at all: drop matching unsent serve entries for (chatType, target).
function W.DropServeTo(chatType, target, serveTag)
    for p = W.PRI_NORMAL, W.PRI_LOW do
        local q = queues[p]
        for i = #q, 1, -1 do
            local it = q[i]
            if it.serve and (not serveTag or it.serve == true or it.serve == serveTag)
                and it.idx == 1 and it.chatType == chatType and it.target == target then
                if it.key then queuedByKey[it.key] = nil end
                remove(q, i)
                W.stats.superseded = W.stats.superseded + 1
            end
        end
    end
end

-- Sync traffic that waited too long is stale (the peer got it elsewhere, or asks again with a newer summary).
local function expireLow(now)
    local q = queues[W.PRI_LOW]
    for i = #q, 1, -1 do
        local it = q[i]
        local ttl = (it.chatType == "WHISPER" or it.chatType == "BNET") and W.LOW_TTL_UNICAST or W.LOW_TTL_BCAST
        local maxAge = (it.idx == 1) and ttl or max(ttl, 90)
        if it.at and now - it.at > maxAge then
            if it.key then queuedByKey[it.key] = nil end
            remove(q, i)
            W.stats.expired = W.stats.expired + 1
        end
    end
end

function W.QueueDepth()
    return #queues[1] + #queues[2] + #queues[3]
end

-------------------------------------------------------------------------------
--  Token-Bucket Pump
-------------------------------------------------------------------------------
local function refillBucket(now)
    if not bucket.lastAt then bucket.lastAt = now; return end
    local dt = max(0, now - bucket.lastAt)
    bucket.lastAt = now
    bucket.tokens = min(W.BURST_BYTES, bucket.tokens + dt * W.RATE_BYTES_PER_SEC)
    for _, mb in pairs(msgBucket) do
        mb.tokens = min(W.MSG_BURST, mb.tokens + dt * W.MSG_PER_SEC)
    end
    for t, at in pairs(whisperTargets) do
        if now - at >= 60 then whisperTargets[t] = nil end
    end
end

local function inInstance()
    if type(IsInInstance) ~= "function" then return false end
    local ok, inst = A.Quiet("IsInInstance", IsInInstance)
    return ok and inst and true or false
end

-- May a frame of this chat type go out now under the message budgets? (The caller checks the byte bucket.)
local function msgBudgetOk(chatType, target, instanced)
    if chatType == "BNET" then return true end
    if chatType == "WHISPER" then
        if msgBucket.whisper.tokens < 1 then return false end
        if instanced and msgBucket.bcast.tokens < 1 then return false end
        if not whisperTargets[target] then
            local n = 0
            for _ in pairs(whisperTargets) do n = n + 1 end
            if n >= W.WHISPER_TARGETS_PER_MIN then return false end
        end
        return true
    end
    return msgBucket.bcast.tokens >= 1
end

local function spendMsgBudget(chatType, target, instanced, now)
    if chatType == "BNET" then return end
    if chatType == "WHISPER" then
        msgBucket.whisper.tokens = msgBucket.whisper.tokens - 1
        if instanced then msgBucket.bcast.tokens = msgBucket.bcast.tokens - 1 end
        whisperTargets[target] = now
        return
    end
    msgBucket.bcast.tokens = msgBucket.bcast.tokens - 1
end

local function rawSend(frameText, chatType, target)
    if chatType == "BNET" then
        local bnSend = (C_BattleNet and C_BattleNet.SendGameData) or BNSendGameData
        if type(bnSend) ~= "function" or type(target) ~= "number" then
            return false, "no bnet api"
        end
        local okB, resB = pcall(bnSend, target, A.PREFIX, frameText)
        if not okB or resB == false then
            W.stats.sendErrors = W.stats.sendErrors + 1
            return false, "bnet error"
        end
        W.stats.framesSent = W.stats.framesSent + 1
        W.stats.bytesSent = W.stats.bytesSent + #frameText
        return true
    end
    if not (C_ChatInfo and type(C_ChatInfo.SendAddonMessage) == "function") then
        return false, "no api"
    end
    if chatType == "WHISPER" and (type(target) ~= "string" or target == "") then
        return false, "missing target"
    end
    if A.Sync and A.Sync.NoteWhisperAttempt and chatType == "WHISPER" then
        A.Sync.NoteWhisperAttempt(target)
    end
    local ok, res = pcall(C_ChatInfo.SendAddonMessage, A.PREFIX, frameText, chatType, target)
    if not ok then
        W.stats.sendErrors = W.stats.sendErrors + 1
        return false, "error"
    end
    -- Modern SendAddonMessage returns Enum.SendAddonMessageResult (0 = Success) or boolean true
    if res == false or (type(res) == "number" and res ~= 0) then
        if res == 3 or res == 8 then
            -- AddOnMessageThrottle / ChannelThrottle: back off token bucket
            W.stats.throttledOut = W.stats.throttledOut + 1
            return false, "throttle"
        end
        W.stats.sendErrors = W.stats.sendErrors + 1
        return false, "rejected"
    end
    W.stats.framesSent = W.stats.framesSent + 1
    W.stats.bytesSent = W.stats.bytesSent + #frameText
    return true
end

function W.Flush(now)
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return end
    W.DrainDeferred()
    now = now or A.MonoTime()
    refillBucket(now)
    expireLow(now)
    -- Nothing at all goes out in lockdown (InCombatLockdown / IsEncounterInProgress): our own
    -- posts wait in the HIGH queue too and leave first once it ends.
    if A.InLockdown() then return end
    local maxPrio = W.PRI_LOW
    local instanced = inInstance()
    local sentThisTick = 0

    -- Highest priority first; inside a queue prefer a ready broadcast frame over unicast (one GUILD message reaches
    -- the whole guild, so BNET must not drain the shared byte bucket ahead of it). The byte bucket is shared and never
    -- skipped: if the chosen frame does not fit, nothing of lower rank goes either.
    while sentThisTick < 6 do
        local q, i, head = nil, nil, nil
        for p = W.PRI_HIGH, maxPrio do
            local qq = queues[p]
            local lim = min(#qq, 128)
            local fbK, fbIt = nil, nil
            for k = 1, lim do
                local it = qq[k]
                if msgBudgetOk(it.chatType, it.target, instanced) then
                    if it.idx > 1 then
                        q, i, head = qq, k, it
                        break
                    elseif it.chatType ~= "WHISPER" and it.chatType ~= "BNET" then
                        if not (instanced and fbIt and fbIt.chatType == "WHISPER" and fbIt.at and (now - fbIt.at) >= 15) then
                            q, i, head = qq, k, it
                            break
                        end
                    elseif not fbIt then
                        fbK, fbIt = k, it
                    end
                end
            end
            if not head and fbIt then q, i, head = qq, fbK, fbIt end
            if head then break end
        end
        if not head then return end
        if head.chatType == "WHISPER" and reachableFn and not reachableFn(head.target) then
            -- The target went offline while this waited: drop it unsent (nothing leaves the client).
            W.stats.unreachableDropped = W.stats.unreachableDropped + 1
            if head.key then queuedByKey[head.key] = nil end
            remove(q, i)
            head = nil
        end
        if head then
        local frameText = head.frames[head.idx]
        -- M \t <len>:<payload> \t <len>:<payload> ...: single-frame entries for the same destination ride in one
        -- message (the message buckets bind long before the byte bucket for small votes and certs).
        local packed = nil
        if W.PACK and head.idx == 1 and #head.frames == 1 then
            local total = 1 + #frameText + 5
            for p = W.PRI_HIGH, maxPrio do
                local qq = queues[p]
                for k = 1, min(#qq, 128) do
                    local it = qq[k]
                    if it ~= head and it.idx == 1 and #it.frames == 1 and it.chatType == head.chatType and it.target == head.target
                        and total + #it.frames[1] + 5 <= W.MAX_FRAME then
                        total = total + #it.frames[1] + 5
                        packed = packed or {}
                        packed[#packed + 1] = it
                    end
                end
            end
            if packed then
                local parts = { "M\t", #frameText, ":", frameText }
                for _, it in ipairs(packed) do
                    local f = it.frames[1]
                    parts[#parts + 1] = "\t" .. #f .. ":" .. f
                end
                frameText = concat(parts)
            end
        end
        local cost = #frameText + W.MSG_OVERHEAD
        if bucket.tokens < cost then return end
        local ok, reason = rawSend(frameText, head.chatType, head.target)
        if not ok then
            if reason == "throttle" then
                bucket.tokens = 0
                return
            end
            -- Permanent failure (offline target, not in guild/party): drop the entry. The attempt still spends the
            -- budget - a whisper to an offline player did leave the client - so failures cannot loop for free.
            bucket.tokens = bucket.tokens - cost
            spendMsgBudget(head.chatType, head.target, instanced, now)
            sentThisTick = sentThisTick + 1
            if head.key then queuedByKey[head.key] = nil end
            remove(q, i)
        else
            bucket.tokens = bucket.tokens - cost
            spendMsgBudget(head.chatType, head.target, instanced, now)
            sentThisTick = sentThisTick + 1
            head.idx = head.idx + 1
            if head.idx > #head.frames then
                if head.key then queuedByKey[head.key] = nil end
                remove(q, i)
            end
            if packed then
                for _, it in ipairs(packed) do
                    for p = W.PRI_HIGH, W.PRI_LOW do
                        local qq, found = queues[p], false
                        for k = 1, #qq do
                            if qq[k] == it then remove(qq, k); found = true; break end
                        end
                        if found then break end
                    end
                    if it.key then queuedByKey[it.key] = nil end
                end
            end
        end
        end
    end
end

-------------------------------------------------------------------------------
--  Inbound Frame Receiver, Rate Shield & Chunk Reassembly
-------------------------------------------------------------------------------
local onPayloadFn
function W.SetHandler(fn) onPayloadFn = fn end

local deferredIn = {}
local frameBudget = { monoAt = -1, spentMs = 0 }
local DEFERRED_IN_MAX = (A.LIMITS and A.LIMITS.DEFERRED_IN_MAX) or 64
local MAX_VERIFY_MS_PER_FRAME = (A.LIMITS and A.LIMITS.MAX_VERIFY_MS_PER_FRAME) or 2.0

function W.DeferredCount()
    return #deferredIn
end

local function profMs()
    if type(debugprofilestop) == "function" then
        local ok, v = pcall(debugprofilestop)
        if ok and type(v) == "number" then return v end
    end
    return 0
end

local function deliverBounded(payload, chan, fullSender)
    if not onPayloadFn then return end
    local mNow = A.MonoTime()
    if mNow ~= frameBudget.monoAt then
        frameBudget.monoAt = mNow
        frameBudget.spentMs = 0
    end
    if A.InLockdown() or frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME then
        if #deferredIn < DEFERRED_IN_MAX then
            deferredIn[#deferredIn + 1] = { payload = payload, chan = chan, sender = fullSender, at = mNow }
        else
            W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
        end
        return
    end
    local t0 = profMs()
    onPayloadFn(payload, chan, fullSender)
    frameBudget.spentMs = frameBudget.spentMs + max(0, profMs() - t0)
end

function W.DrainDeferred()
    if A.InLockdown() then return end
    if type(A.DrainEvents) == "function" then A.DrainEvents() end
    if #deferredIn == 0 or not onPayloadFn then return end
    local startMs = profMs()
    while #deferredIn > 0 do
        if A.InLockdown() then break end
        local item = remove(deferredIn, 1)
        onPayloadFn(item.payload, item.chan, item.sender, item.at)
        if profMs() - startMs >= MAX_VERIFY_MS_PER_FRAME then break end
    end
    if not A.InLockdown() and type(A.DrainEvents) == "function" then A.DrainEvents() end
end

function W.PruneReassembly(now)
    now = now or A.MonoTime()
    for k, r in pairs(reassembly) do
        if now - r.at > 45 then reassembly[k] = nil end
    end
end

function W.ReceiveFrame(prefix, text, chan, sender)
    if A.IsSecret(prefix) or A.IsSecret(text) or A.IsSecret(chan) or A.IsSecret(sender) then
        W.stats.droppedSecret = W.stats.droppedSecret + 1
        return
    end
    if prefix ~= A.PREFIX or type(text) ~= "string" or type(sender) ~= "string" then return end
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return end
    local maxAllowed = (chan == "BNET") and 4096 or 260
    if #text == 0 or #text > maxAllowed then return end

    local fullSender = A.NormalizeAuthor(sender)
    if not fullSender or fullSender == A.PlayerFullName() then return end

    -- Per-sender inbound flood rate limiter
    local mNow = A.MonoTime()
    local ir = inboundRate[fullSender]
    if not ir or mNow - ir.windowAt >= W.INBOUND_WINDOW then
        ir = { windowAt = mNow, bytes = 0 }
        inboundRate[fullSender] = ir
    end
    ir.bytes = ir.bytes + #text
    if ir.bytes > W.INBOUND_MAX_BYTES then
        W.stats.droppedInFlood = W.stats.droppedInFlood + 1
        return
    end

    W.stats.framesRecv = W.stats.framesRecv + 1
    W.stats.bytesRecv = W.stats.bytesRecv + #text

    if sub(text, 1, 2) == "C\t" then
        local mid, idxS, totS, slice = string.match(text, "^C\t([%w_%-]+)\t(%d+)\t(%d+)\t(.*)$")
        local i, tot = tonumber(idxS), tonumber(totS)
        if not (mid and i and tot and slice) or i < 1 or tot < 2 or tot > W.MAX_CHUNKS or i > tot then return end
        local rk = fullSender .. ":" .. mid
        local r = reassembly[rk]
        if not r then
            -- Cap concurrent open reassemblies per sender to 3
            local openForSender = 0
            for k in pairs(reassembly) do
                if sub(k, 1, #fullSender + 1) == fullSender .. ":" then openForSender = openForSender + 1 end
            end
            if openForSender >= 3 then return end
            r = { tot = tot, got = 0, parts = {}, at = mNow }
            reassembly[rk] = r
        end
        if r.tot ~= tot then reassembly[rk] = nil; return end
        if not r.parts[i] then
            r.parts[i] = slice
            r.got = r.got + 1
            r.at = mNow
        end
        if r.got == r.tot then
            reassembly[rk] = nil
            local assembled = concat(r.parts)
            W.stats.chunksReassembled = W.stats.chunksReassembled + 1
            deliverBounded(assembled, chan, fullSender)
        end
        return
    end

    if sub(text, 1, 2) == "M\t" then
        -- Packed frame: deliver every <len>:<payload> part on its own; stop at the first malformed part.
        local pos, n = 2, #text
        while pos <= n do
            if sub(text, pos, pos) ~= "\t" then break end
            local colon = find(text, ":", pos + 1, true)
            if not colon then break end
            local lenStr = sub(text, pos + 1, colon - 1)
            if not find(lenStr, "^%d+$") then break end
            local len = tonumber(lenStr)
            if not len or len < 1 or len > 260 or colon + len > n then break end
            local part = sub(text, colon + 1, colon + len)
            if #part ~= len then break end
            deliverBounded(part, chan, fullSender)
            pos = colon + len + 1
        end
        return
    end
    deliverBounded(text, chan, fullSender)
end
