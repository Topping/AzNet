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
W.BNET_MSG_BURST = 5         -- conservative burst for Battle.net game data
W.BNET_MSG_PER_SEC = 0.50    -- sustained 5 msgs / 10 s
W.WHISPER_TARGETS_PER_MIN = 5
W.PACK = true                -- pack small queued payloads for one destination into one M frame
W.LOW_TTL_UNICAST = 90       -- an unsent LOW (sync) entry for WHISPER / BNET is stale after this many seconds
W.LOW_TTL_BCAST = 60         -- ... and for a broadcast channel
W.INBOUND_WINDOW = 10        -- seconds
W.INBOUND_MAX_BYTES = 2500   -- max 2.5 KB / 10s leaky bucket accepted from any single peer
W.INTERACTIVE_BURST = 3      -- M3 per-app interactive token burst
W.INTERACTIVE_PER_SEC = 1 / 30 -- M3 sustained interactive refill (1 / 30 s)

W.PRI_HIGH = 1
W.PRI_NORMAL = 2
W.PRI_LOW = 3

W.stats = {
    framesSent = 0, bytesSent = 0, framesRecv = 0, bytesRecv = 0,
    throttledOut = 0, droppedInFlood = 0, droppedSecret = 0,
    chunksReassembled = 0, suppressedEcho = 0, sendErrors = 0, unreachableDropped = 0, expired = 0, superseded = 0,
}

-- Hierarchical M1-M3 DRR scheduler state (grouped in one table to stay well below Lua 5.1's 200-local limit)
local drr = {
    ctl = { [1] = {}, [2] = {}, [3] = {} },
    ctlBucket = { lastAt = nil, bytes = 0, bcast = 0, whisper = 0, bnet = 0 },
    ctlFloor = { lastAt = nil, bytes = 0, bcast = 0, whisper = 0, bnet = 0, starving = false },
    apps = {},               -- childKey ("scrolls" | "__foreign__") -> child record
    appOrder = {},           -- ordered active childKeys
    appCursor = 1,
    interactive = {},        -- persistent per-app M3 bucket: app -> { tokens, lastAt }
    interactiveCount = 0,
    totalCount = 0,
    seq = 0,
}
local queuedByKey = {}       -- dedupKey -> item
local bucket = { tokens = W.BURST_BYTES, lastAt = nil }
local msgBucket = {
    bcast = { tokens = W.MSG_BURST },
    whisper = { tokens = W.MSG_BURST },
    bnet = { tokens = W.BNET_MSG_BURST },
}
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
    if type(line) ~= "string" then return nil end
    local author, kidF, ts64, pubF, sigF = string.match(line, "^K\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)")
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

local SCOPE_TO_WIRE = { guild = "g", group = "p", friends = "f" }
local WIRE_TO_SCOPE = { g = "guild", p = "group", f = "friends" }

function W.EncodeEnvelope(e)
    -- E \t kind[:scope] \t author \t pub \t ts64 \t pow \t sig \t wire
    -- Default "realm" emits standard v1 `E\t[PRVD]\t...`; non-realm scopes emit `E\t[PRVD]:[gpf]\t...` so strict v1
    -- peers drop non-realm envelopes cleanly instead of misparsing/relaying them as realm content.
    local pub = e.pub
    if not pub and A.Store then
        local c = A.Store.GetCert(e.author, e.kid)
        pub = c and c.pub
    end
    local sc = e.scope or (A.Store and A.Store.EnvScope and A.Store.EnvScope(e)) or "realm"
    local kindF = (sc ~= "realm" and SCOPE_TO_WIRE[sc]) and (e.kind .. ":" .. SCOPE_TO_WIRE[sc]) or e.kind
    return concat({ "E", kindF, e.author, W.B64ToWire(pub or ""), A.EncodeInt(e.ts), e.pow or "A", W.B64ToWire(e.sig), e.wire }, "\t")
end

function W.DecodeEnvelope(line)
    if type(line) ~= "string" then return nil end
    local kind, scTag, author, pubF, ts64, pow, sigF, wire =
        string.match(line, "^E\t([PRVD])(:?[a-z]?)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
    local envScope = "realm"
    if scTag and scTag ~= "" then
        if sub(scTag, 1, 1) ~= ":" then return nil end
        envScope = WIRE_TO_SCOPE[sub(scTag, 2)]
        if not envScope then return nil end
    end
    -- DecodeInt accumulates in a float; floor it so MakeEnvId(..., env.ts, ...) hashes "1234", not "1234.0"
    -- (Lua 5.1 prints both alike; 5.3+ does not, and the echo / guild-relay cancels then never match)
    local ts = A.DecodeInt(ts64)
    if ts then ts = floor(ts) end
    local pub, sig = W.B64FromWire(pubF, W.PUB_BYTES), W.B64FromWire(sigF, W.SIG_BYTES)
    local kid = pub and keyIdOf(pub)
    if not (kind and author and kid and ts and pow and sig and wire) then return nil end
    return { kind = kind, scope = envScope, author = author, kid = kid, pub = pub, ts = ts, pow = pow, sig = sig, wire = wire }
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

local function voteBeatsFields(nTs, nWire, nSig, oTs, oWire, oSig)
    if not oTs then return true end
    nTs = floor(nTs)
    oTs = floor(oTs)
    if nTs ~= oTs then return nTs > oTs end
    nWire, oWire = nWire or "", oWire or ""
    if nWire ~= oWire then return nWire > oWire end
    return (nSig or "") > (oSig or "")
end

local function wireRates()
    local byteRate = (W.RATE_BYTES_PER_SEC and W.RATE_BYTES_PER_SEC > 0) and W.RATE_BYTES_PER_SEC or 140
    local bcastRate = (W.MSG_PER_SEC and W.MSG_PER_SEC > 0) and W.MSG_PER_SEC or 0.19
    local bnetRate = (W.BNET_MSG_PER_SEC and W.BNET_MSG_PER_SEC > 0) and W.BNET_MSG_PER_SEC or 0.50
    return byteRate, bcastRate, bnetRate
end

local function baseQuantum(chatType)
    local byteRate, bcastRate, bnetRate = wireRates()
    local maxFrameB = max(W.MAX_FRAME or 250, W.MAX_BNET_FRAME or 250) + (W.MSG_OVERHEAD or 40)
    local msgRate = (chatType == "BNET") and bnetRate or bcastRate
    return max(maxFrameB / byteRate, 1 / msgRate)
end

local function frameCost(bytesCharged, chatType, msgShare)
    local byteRate, bcastRate, bnetRate = wireRates()
    local msgRate = (chatType == "BNET") and bnetRate or bcastRate
    return max(bytesCharged / byteRate, (msgShare or 1) / msgRate)
end

local function consumeInteractive(appSlug, now)
    local burst = (W.INTERACTIVE_BURST and W.INTERACTIVE_BURST > 0) and W.INTERACTIVE_BURST or 3
    local rate = (W.INTERACTIVE_PER_SEC and W.INTERACTIVE_PER_SEC > 0) and W.INTERACTIVE_PER_SEC or (1 / 30)
    local b = drr.interactive[appSlug]
    if not b then
        if drr.interactiveCount >= 64 then
            local oldestK, oldestAt = nil, nil
            for k, v in pairs(drr.interactive) do
                if not oldestAt or v.lastAt < oldestAt then oldestK, oldestAt = k, v.lastAt end
            end
            if oldestK then
                drr.interactive[oldestK] = nil
                drr.interactiveCount = drr.interactiveCount - 1
            end
        end
        b = { tokens = burst, lastAt = now }
        drr.interactive[appSlug] = b
        drr.interactiveCount = drr.interactiveCount + 1
    else
        local dt = max(0, now - b.lastAt)
        b.lastAt = now
        b.tokens = min(burst, b.tokens + dt * rate)
    end
    if b.tokens >= 1 then
        b.tokens = b.tokens - 1
        return true
    end
    return false
end

local function ensureAppSlot(childKey, isForeign, appSlug, fromKey)
    local ch = drr.apps[childKey]
    if not ch then
        ch = {
            key = childKey,
            weight = isForeign and 1 or 2,
            deficit = 0,
            isForeign = isForeign,
            intQ = {},
            slugs = {},
            slugOrder = {},
            slugCursor = 1,
            count = 0,
        }
        drr.apps[childKey] = ch
        drr.appOrder[#drr.appOrder + 1] = childKey
    end
    local sl = ch.slugs[appSlug]
    if not sl then
        sl = { key = appSlug, byFrom = {}, fromOrder = {}, fromCursor = 1, count = 0 }
        ch.slugs[appSlug] = sl
        ch.slugOrder[#ch.slugOrder + 1] = appSlug
    end
    local fr = sl.byFrom[fromKey]
    if not fr then
        fr = { key = fromKey, items = {}, deficit = 0 }
        sl.byFrom[fromKey] = fr
        sl.fromOrder[#sl.fromOrder + 1] = fromKey
    end
    return ch, sl, fr
end

local function removeOrderItem(orderArr, curVal, targetKey)
    for i = 1, #orderArr do
        if orderArr[i] == targetKey then
            remove(orderArr, i)
            if #orderArr == 0 then return 1 end
            if i < curVal then return curVal - 1 end
            if curVal > #orderArr then return 1 end
            return curVal
        end
    end
    return curVal
end

local function removeEntry(it, knownIdx)
    local arr = it._arr
    if arr then
        if knownIdx and arr[knownIdx] == it then
            remove(arr, knownIdx)
        else
            for i = 1, #arr do
                if arr[i] == it then remove(arr, i); break end
            end
        end
    end
    drr.totalCount = max(0, drr.totalCount - 1)
    if it.key then queuedByKey[it.key] = nil end
    if it._lane == "APPS" then
        local ch = it._child
        if ch then
            ch.count = max(0, ch.count - 1)
            if not it._isInt then
                local sl = it._slugRec
                local fr = it._fromRec
                if fr and #fr.items == 0 and sl then
                    sl.byFrom[fr.key] = nil
                    sl.fromCursor = removeOrderItem(sl.fromOrder, sl.fromCursor, fr.key)
                end
                if sl then
                    sl.count = max(0, sl.count - 1)
                    if sl.count == 0 then
                        ch.slugs[sl.key] = nil
                        ch.slugCursor = removeOrderItem(ch.slugOrder, ch.slugCursor, sl.key)
                    end
                end
            end
            if ch.count == 0 then
                drr.apps[ch.key] = nil
                drr.appCursor = removeOrderItem(drr.appOrder, drr.appCursor, ch.key)
            end
        end
    end
end

-- serve: the entry answers a peer's summary or request (an item or cert batch); see W.DropServeTo.
function W.Enqueue(payload, chatType, target, priority, dedupKey, serve, meta)
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return false, "disabled" end
    if type(payload) ~= "string" or payload == "" then return false, "empty" end
    priority = priority or W.PRI_NORMAL
    local m = type(meta) == "table" and meta or nil
    local mTs = m and m.ts or nil
    local mSig = m and m.sig or nil
    local mWire = m and m.wire or nil
    local dec = nil
    local isVoteEnv = (sub(payload, 1, 4) == "E\tV\t" or sub(payload, 1, 4) == "E\tV:")
    if isVoteEnv and (not mTs or not mSig or not mWire) then
        dec = W.DecodeEnvelope(payload)
        if dec then
            mTs = mTs or dec.ts
            mSig = mSig or dec.sig
            mWire = mWire or dec.wire
        end
    end
    local isEnv = (sub(payload, 1, 2) == "E\t")
    local hasAppMeta = (m ~= nil and not A.IsSecret(m.app) and type(m.app) == "string" and m.app ~= "")
    local resolvedApp = (hasAppMeta and m.app ~= "__unscoped__") and m.app or nil
    if not resolvedApp and isEnv then
        if dec == nil then dec = W.DecodeEnvelope(payload) end
        if dec then
            if type(dec.app) == "string" and dec.app ~= "" and dec.app ~= "__unscoped__" then
                resolvedApp = dec.app
            elseif A.Store and type(A.Store.EnvApp) == "function" then
                resolvedApp = A.Store.EnvApp(dec)
            end
        end
    end
    if not resolvedApp and hasAppMeta then resolvedApp = m.app end
    local limit = (chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
    local preSplitFrames = nil
    local key = dedupKey and (chatType .. ":" .. tostring(target or "") .. ":" .. dedupKey) or nil
    local replacedExisting = false
    if key and queuedByKey[key] then
        local old = queuedByKey[key]
        local needRehome = (old._lane == "APPS" and resolvedApp ~= nil and resolvedApp ~= "__unscoped__" and old.app ~= resolvedApp)
        if old.idx == 1 and m and m.replaceInPlace == true then
            local frames, err = splitFrames(payload, limit)
            if not frames then return false, err end
            if needRehome then
                preSplitFrames = frames
                removeEntry(old)
                replacedExisting = true
            else
                old.frames = frames
                old.at = A.MonoTime()
                old.serve = serve
                if resolvedApp ~= nil then old.app = resolvedApp elseif hasAppMeta then old.app = m.app end
                if m.from ~= nil then old.from = m.from end
                if m.interactive ~= nil then old.interactive = m.interactive end
                return true, "replaced"
            end
        elseif old.idx == 1 and mTs and old.ts then
            local oldF1 = old.frames and old.frames[1] or nil
            if (not old.sig or not old.wire) and oldF1 and (sub(oldF1, 1, 4) == "E\tV\t" or sub(oldF1, 1, 4) == "E\tV:") then
                local decOld = W.DecodeEnvelope(old.frames[1])
                if decOld then
                    old.sig = old.sig or decOld.sig
                    old.wire = old.wire or decOld.wire
                end
            end
            if (mTs > old.ts) or (mTs == old.ts and voteBeatsFields(mTs, mWire, mSig, old.ts, old.wire, old.sig)) then
                local frames, err = splitFrames(payload, limit)
                if not frames then return false, err end
                if needRehome then
                    preSplitFrames = frames
                    removeEntry(old)
                    replacedExisting = true
                else
                    old.frames = frames
                    old.ts = mTs
                    old.sig = mSig
                    old.wire = mWire
                    old.at = A.MonoTime()
                    old.serve = serve
                    if m then
                        if resolvedApp ~= nil then old.app = resolvedApp elseif hasAppMeta then old.app = m.app end
                        if m.from ~= nil then old.from = m.from end
                        if m.interactive ~= nil then old.interactive = m.interactive end
                    end
                    return true, "replaced"
                end
            else
                return true, "already queued"
            end
        else
            return true, "already queued"
        end
    end
    local frames = preSplitFrames
    if not frames then
        local err
        frames, err = splitFrames(payload, limit)
        if not frames then return false, err end
    end
    local now = A.MonoTime()
    local pri = drr.ctl[priority] and priority or W.PRI_NORMAL
    drr.seq = drr.seq + 1
    local entry = {
        frames = frames, idx = 1, chatType = chatType, target = target, key = key, dedupKey = dedupKey,
        at = now, serve = serve, ts = mTs, sig = mSig, wire = mWire, priority = pri, seq = drr.seq,
        app = resolvedApp or (m and m.app or nil), from = m and m.from or nil, interactive = m and m.interactive or nil,
    }
    if not isEnv and not hasAppMeta then
        local q = drr.ctl[pri]
        entry._lane = "CONTROL"
        entry._arr = q
        q[#q + 1] = entry
    else
        local appSlug = resolvedApp
        if type(appSlug) ~= "string" or appSlug == "" then
            appSlug = "__unscoped__"
        end
        local fromKey = ((chatType == "WHISPER" or chatType == "BNET") and serve) and "self"
            or ((m and type(m.from) == "string" and m.from ~= "") and m.from or "self")
        local isInstalled = (appSlug ~= "__unscoped__") and (type(A.IsAppRegistered) == "function") and (A.IsAppRegistered(appSlug) == true) or false
        local childKey = isInstalled and appSlug or "__foreign__"
        local isForeign = not isInstalled
        local ch, sl, fr = ensureAppSlot(childKey, isForeign, appSlug, fromKey)
        local wantInt = isInstalled and ((m and m.interactive == true) or (pri == W.PRI_HIGH and not (m and m.interactive == false)))
        local useInt = wantInt and consumeInteractive(appSlug, now) or false
        entry._lane = "APPS"
        entry._child = ch
        entry._isInt = useInt
        entry.app = appSlug
        entry.from = fromKey
        ch.count = ch.count + 1
        if useInt then
            entry._arr = ch.intQ
            ch.intQ[#ch.intQ + 1] = entry
            if #fr.items == 0 then
                sl.byFrom[fromKey] = nil
                sl.fromCursor = removeOrderItem(sl.fromOrder, sl.fromCursor, fromKey)
            end
            if sl.count == 0 then
                ch.slugs[appSlug] = nil
                ch.slugCursor = removeOrderItem(ch.slugOrder, ch.slugCursor, appSlug)
            end
        else
            sl.count = sl.count + 1
            entry._slugRec = sl
            entry._fromRec = fr
            entry._arr = fr.items
            fr.items[#fr.items + 1] = entry
        end
    end
    drr.totalCount = drr.totalCount + 1
    if key then queuedByKey[key] = entry end
    if replacedExisting then return true, "replaced" end
    return true
end

local function visitAllArrays(fn, includeCtlHigh)
    local startP = includeCtlHigh and W.PRI_HIGH or W.PRI_NORMAL
    for p = startP, W.PRI_LOW do
        fn(drr.ctl[p])
    end
    for i = 1, #drr.appOrder do
        local ch = drr.apps[drr.appOrder[i]]
        if ch then
            fn(ch.intQ)
            for j = 1, #ch.slugOrder do
                local sl = ch.slugs[ch.slugOrder[j]]
                if sl then
                    for k = 1, #sl.fromOrder do
                        local fr = sl.byFrom[sl.fromOrder[k]]
                        if fr then fn(fr.items) end
                    end
                end
            end
        end
    end
end

-- Cancels pending broadcast of `dedupKey` on shared channels (echo suppression)
function W.CancelEcho(dedupKey, chan, versionTs, sig, wire)
    if not dedupKey then return end
    local hits = {}
    visitAllArrays(function(arr)
        for i = 1, #arr do
            local it = arr[i]
            if it.dedupKey == dedupKey and it.idx == 1 and (not chan or it.chatType == chan) then
                local cancel = true
                if it.ts and versionTs then
                    if versionTs < it.ts then
                        cancel = false
                    elseif versionTs == it.ts then
                        local qSig, qWire = it.sig, it.wire
                        if (not qSig or not qWire) and it.frames and it.frames[1] and sub(it.frames[1], 1, 2) == "E\t" then
                            local qe = W.DecodeEnvelope(it.frames[1])
                            if qe then
                                qSig = qSig or qe.sig
                                qWire = qWire or qe.wire
                            end
                        end
                        if qSig or qWire then
                            local sameSig = (not sig and not qSig) or (sig == qSig)
                            local sameWire = (not wire and not qWire) or (wire == qWire)
                            if not (sameSig and sameWire) then
                                if not wire and not sig then
                                    cancel = true
                                else
                                    cancel = voteBeatsFields(versionTs, wire, sig, it.ts, qWire, qSig)
                                end
                            end
                        end
                    end
                end
                if cancel then hits[#hits + 1] = it end
            end
        end
    end, true)
    for i = 1, #hits do
        removeEntry(hits[i])
        W.stats.suppressedEcho = W.stats.suppressedEcho + 1
    end
end

function W.HasQueued(chatType, target, dedupKey)
    if not dedupKey then return false end
    return queuedByKey[chatType .. ":" .. tostring(target or "") .. ":" .. dedupKey] ~= nil
end

-- A fresh summary from a peer supersedes any queued batch for that SAME shard, and a peer that announces our digest
-- (serveTag == nil) needs nothing at all: drop matching unsent serve entries for (chatType, target).
function W.DropServeTo(chatType, target, serveTag)
    local hits = {}
    visitAllArrays(function(arr)
        for i = 1, #arr do
            local it = arr[i]
            if it.serve and (serveTag and (it.serve == true or it.serve == serveTag)
                or (not serveTag and it.serve ~= "FSYNC" and it.serve ~= "GSYNC"))
                and it.idx == 1 and it.chatType == chatType and it.target == target then
                hits[#hits + 1] = it
            end
        end
    end, false)
    for i = 1, #hits do
        removeEntry(hits[i])
        W.stats.superseded = W.stats.superseded + 1
    end
end

-- Sync traffic that waited too long is stale (the peer got it elsewhere, or asks again with a newer summary).
local function expireLow(now)
    local hits = {}
    local function scanLow(arr)
        for i = 1, #arr do
            local it = arr[i]
            if it.priority == W.PRI_LOW then
                local ttl = (it.chatType == "WHISPER" or it.chatType == "BNET") and W.LOW_TTL_UNICAST or W.LOW_TTL_BCAST
                local maxAge = (it.idx == 1) and ttl or max(ttl, 90)
                if it.at and now - it.at > maxAge then
                    hits[#hits + 1] = it
                end
            end
        end
    end
    scanLow(drr.ctl[W.PRI_LOW])
    for i = 1, #drr.appOrder do
        local ch = drr.apps[drr.appOrder[i]]
        if ch then
            scanLow(ch.intQ)
            for j = 1, #ch.slugOrder do
                local sl = ch.slugs[ch.slugOrder[j]]
                if sl then
                    for k = 1, #sl.fromOrder do
                        local fr = sl.byFrom[sl.fromOrder[k]]
                        if fr then scanLow(fr.items) end
                    end
                end
            end
        end
    end
    for i = 1, #hits do
        removeEntry(hits[i])
        W.stats.expired = W.stats.expired + 1
    end
end

function W.QueueDepth()
    return drr.totalCount
end

-------------------------------------------------------------------------------
--  Token-Bucket Pump
-------------------------------------------------------------------------------
local function refillBucket(now)
    local burstB = (W.BURST_BYTES and W.BURST_BYTES > 0) and W.BURST_BYTES or 600
    local msgBurst = (W.MSG_BURST and W.MSG_BURST > 0) and W.MSG_BURST or 3
    local bnetBurst = (W.BNET_MSG_BURST and W.BNET_MSG_BURST > 0) and W.BNET_MSG_BURST or 5
    local maxFrameB = max(W.MAX_FRAME or 250, W.MAX_BNET_FRAME or 250) + (W.MSG_OVERHEAD or 40)
    local ctlByteCap = min(burstB, max(maxFrameB, 0.70 * burstB))
    local ctlMsgCap = max(1, 0.70 * msgBurst)
    local ctlBnetCap = max(1, 0.70 * bnetBurst)
    local ctlFloorByteCap = min(burstB, max(maxFrameB, 0.40 * burstB))
    local ctlFloorMsgCap = max(1, 0.40 * msgBurst)
    local ctlFloorBnetCap = max(1, 0.40 * bnetBurst)
    local cb, cf = drr.ctlBucket, drr.ctlFloor
    if not bucket.lastAt then
        bucket.lastAt = now
        bucket.tokens = min(burstB, bucket.tokens)
        msgBucket.bcast.tokens = min(msgBurst, msgBucket.bcast.tokens)
        msgBucket.whisper.tokens = min(msgBurst, msgBucket.whisper.tokens)
        msgBucket.bnet.tokens = min(bnetBurst, msgBucket.bnet.tokens)
        cb.lastAt = now
        cb.bytes = ctlByteCap
        cb.bcast = ctlMsgCap
        cb.whisper = ctlMsgCap
        cb.bnet = ctlBnetCap
        cf.lastAt = now
        cf.bytes = 0
        cf.bcast = 0
        cf.whisper = 0
        cf.bnet = 0
        return
    end
    local dt = max(0, now - bucket.lastAt)
    bucket.lastAt = now
    local byteRate, bcastRate, bnetRate = wireRates()
    bucket.tokens = min(burstB, bucket.tokens + dt * byteRate)
    msgBucket.bcast.tokens = min(msgBurst, msgBucket.bcast.tokens + dt * bcastRate)
    msgBucket.whisper.tokens = min(msgBurst, msgBucket.whisper.tokens + dt * bcastRate)
    msgBucket.bnet.tokens = min(bnetBurst, msgBucket.bnet.tokens + dt * bnetRate)
    cb.lastAt = now
    cb.bytes = min(ctlByteCap, cb.bytes + dt * 0.70 * byteRate)
    cb.bcast = min(ctlMsgCap, cb.bcast + dt * 0.70 * bcastRate)
    cb.whisper = min(ctlMsgCap, cb.whisper + dt * 0.70 * bcastRate)
    cb.bnet = min(ctlBnetCap, cb.bnet + dt * 0.70 * bnetRate)
    cf.lastAt = now
    if not cf.starving or (#drr.ctl[1] + #drr.ctl[2] + #drr.ctl[3] == 0) then
        cf.bytes = 0
        cf.bcast = 0
        cf.whisper = 0
        cf.bnet = 0
        cf.starving = false
    else
        cf.bytes = min(ctlFloorByteCap, cf.bytes + dt * 0.40 * byteRate)
        cf.bcast = min(ctlFloorMsgCap, cf.bcast + dt * 0.40 * bcastRate)
        cf.whisper = min(ctlFloorMsgCap, cf.whisper + dt * 0.40 * bcastRate)
        cf.bnet = min(ctlFloorBnetCap, cf.bnet + dt * 0.40 * bnetRate)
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
    if chatType == "BNET" then return msgBucket.bnet.tokens >= 1 end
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
    if chatType == "BNET" then msgBucket.bnet.tokens = msgBucket.bnet.tokens - 1; return end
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
        if not okB then
            W.stats.sendErrors = W.stats.sendErrors + 1
            return false, "bnet error"
        end
        if resB == false or (type(resB) == "number" and resB ~= 0) then
            if resB == 3 or resB == 8 then
                W.stats.throttledOut = W.stats.throttledOut + 1
                return false, "throttle"
            end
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

local function pickBestInArray(arr, instanced, now)
    local lim = min(#arr, 128)
    local fbK, fbIt = nil, nil
    for k = 1, lim do
        local it = arr[k]
        if msgBudgetOk(it.chatType, it.target, instanced) then
            if it.idx > 1 then
                return k, it
            elseif it.chatType ~= "WHISPER" and it.chatType ~= "BNET" then
                if not (instanced and fbIt and fbIt.chatType == "WHISPER" and fbIt.at and (now - fbIt.at) >= 15) then
                    return k, it
                end
            elseif not fbIt then
                fbK, fbIt = k, it
            end
        end
    end
    if fbIt then return fbK, fbIt end
    return nil, nil
end

local function ctlBudgetOk(b, chatType, bytesCharged, instanced)
    if b.bytes < bytesCharged then return false end
    if chatType == "BNET" then return b.bnet >= 1 end
    if chatType == "WHISPER" then
        if b.whisper < 1 then return false end
        if instanced and b.bcast < 1 then return false end
        return true
    end
    return b.bcast >= 1
end

local function ctlWithinCap(chatType, bytesCharged, instanced)
    return ctlBudgetOk(drr.ctlBucket, chatType, bytesCharged, instanced)
end

local function ctlFloorOk(chatType, bytesCharged, instanced)
    return ctlBudgetOk(drr.ctlFloor, chatType, bytesCharged, instanced)
end

local function spendCtlBudget(chatType, bytesCharged, instanced, msgShare)
    local cb, cf = drr.ctlBucket, drr.ctlFloor
    local m = msgShare or 1
    cb.bytes = max(0, cb.bytes - bytesCharged)
    cf.bytes = max(0, cf.bytes - bytesCharged)
    if chatType == "BNET" then
        cb.bnet = max(0, cb.bnet - m)
        cf.bnet = max(0, cf.bnet - m)
    elseif chatType == "WHISPER" then
        cb.whisper = max(0, cb.whisper - m)
        cf.whisper = max(0, cf.whisper - m)
        if instanced then
            cb.bcast = max(0, cb.bcast - m)
            cf.bcast = max(0, cf.bcast - m)
        end
    else
        cb.bcast = max(0, cb.bcast - m)
        cf.bcast = max(0, cf.bcast - m)
    end
end

local function pickCtlItem(instanced, now)
    for p = W.PRI_HIGH, W.PRI_LOW do
        local k, it = pickBestInArray(drr.ctl[p], instanced, now)
        if it then return drr.ctl[p], k, it end
    end
    return nil, nil, nil
end

local function childHasEligibleBulk(ch, instanced)
    for j = 1, #ch.slugOrder do
        local sl = ch.slugs[ch.slugOrder[j]]
        if sl then
            for k = 1, #sl.fromOrder do
                local fr = sl.byFrom[sl.fromOrder[k]]
                if fr then
                    local items = fr.items
                    for m = 1, min(#items, 128) do
                        local it = items[m]
                        if msgBudgetOk(it.chatType, it.target, instanced) then return true, it.chatType end
                    end
                end
            end
        end
    end
    return false, nil
end

local function hasEligibleApp(instanced)
    local hasInt, intPri, intSeq = false, 99, nil
    for i = 1, #drr.appOrder do
        local ch = drr.apps[drr.appOrder[i]]
        if ch and not ch.isForeign and #ch.intQ > 0 then
            for m = 1, min(#ch.intQ, 128) do
                local it = ch.intQ[m]
                if msgBudgetOk(it.chatType, it.target, instanced) then
                    hasInt = true
                    if it.priority < intPri or (it.priority == intPri and (not intSeq or (it.seq and it.seq < intSeq))) then
                        intPri = it.priority
                        intSeq = it.seq
                    end
                end
            end
        end
    end
    if hasInt then
        return true, true, intPri, intSeq
    end
    local hasAny, bestPri, bestSeq = false, 99, nil
    for i = 1, #drr.appOrder do
        local ch = drr.apps[drr.appOrder[i]]
        if ch then
            for j = 1, #ch.slugOrder do
                local sl = ch.slugs[ch.slugOrder[j]]
                if sl then
                    for k = 1, #sl.fromOrder do
                        local fr = sl.byFrom[sl.fromOrder[k]]
                        if fr then
                            local items = fr.items
                            for m = 1, min(#items, 128) do
                                local it = items[m]
                                if msgBudgetOk(it.chatType, it.target, instanced) then
                                    hasAny = true
                                    if it.priority < bestPri or (it.priority == bestPri and (not bestSeq or (it.seq and it.seq < bestSeq))) then
                                        bestPri = it.priority
                                        bestSeq = it.seq
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end
    end
    return hasAny, false, bestPri, bestSeq
end

local function slugHasEligible(sl, instanced)
    for k = 1, #sl.fromOrder do
        local fr = sl.byFrom[sl.fromOrder[k]]
        if fr then
            local items = fr.items
            for m = 1, min(#items, 128) do
                local it = items[m]
                if msgBudgetOk(it.chatType, it.target, instanced) then return true end
            end
        end
    end
    return false
end

local function pickAppsItem(instanced, now)
    local nApps = #drr.appOrder
    if nApps == 0 then return nil end
    local startCur = drr.appCursor
    if startCur > nApps then startCur = 1 end

    -- Tier 1: M3 interactive FIFO (installed apps only, RR across active installed apps)
    for step = 0, nApps - 1 do
        local idx = ((startCur + step - 1) % nApps) + 1
        local ch = drr.apps[drr.appOrder[idx]]
        if ch and not ch.isForeign and #ch.intQ > 0 then
            local k, it = pickBestInArray(ch.intQ, instanced, now)
            if it then
                return {
                    lane = "APPS", isInt = true,
                    child = ch, childIdx = idx,
                    arr = ch.intQ, arrIdx = k, head = it,
                    nextAppCursor = (idx % nApps) + 1,
                }
            end
        end
    end

    -- Tier 2: M1/M2 weighted DRR across bulk/relay children
    local savedChDef, savedFromDef = {}, {}
    local savedAppCur = startCur
    local cur = startCur
    local maxRounds = 16 * nApps
    for _ = 1, maxRounds do
        local ch = drr.apps[drr.appOrder[cur]]
        local chOk, chChat = false, nil
        if ch then chOk, chChat = childHasEligibleBulk(ch, instanced) end
        if ch and chOk then
            local qCh = baseQuantum(chChat)
            if ch.deficit <= 0 then
                if savedChDef[ch] == nil then savedChDef[ch] = ch.deficit end
                ch.deficit = ch.deficit + ch.weight * qCh
            end
            if ch.deficit > 0 then
                local nSlugs = #ch.slugOrder
                local sc = (ch.slugCursor <= nSlugs) and ch.slugCursor or 1
                for sStep = 0, nSlugs - 1 do
                    local sIdx = ((sc + sStep - 1) % nSlugs) + 1
                    local sl = ch.slugs[ch.slugOrder[sIdx]]
                    if sl and slugHasEligible(sl, instanced) then
                        local nFrom = #sl.fromOrder
                        local fc = (sl.fromCursor <= nFrom) and sl.fromCursor or 1
                        for fStep = 0, 16 * nFrom - 1 do
                            local fIdx = ((fc + fStep - 1) % nFrom) + 1
                            local fr = sl.byFrom[sl.fromOrder[fIdx]]
                            if fr and #fr.items > 0 then
                                local k, it = pickBestInArray(fr.items, instanced, now)
                                if it then
                                    local qFr = baseQuantum(it.chatType)
                                    if fr.deficit <= 0 then
                                        if savedFromDef[fr] == nil then savedFromDef[fr] = fr.deficit end
                                        fr.deficit = fr.deficit + qFr
                                    end
                                    if fr.deficit > 0 then
                                        return {
                                            lane = "APPS", isInt = false,
                                            child = ch, childIdx = cur,
                                            sl = sl, slugIdx = sIdx,
                                            fr = fr, fromIdx = fIdx,
                                            arr = fr.items, arrIdx = k, head = it,
                                            savedChDef = savedChDef, savedFromDef = savedFromDef, savedAppCur = savedAppCur,
                                        }
                                    end
                                end
                            end
                        end
                    end
                end
            end
        end
        cur = (cur % nApps) + 1
    end
    for obj, v in pairs(savedChDef) do obj.deficit = v end
    for obj, v in pairs(savedFromDef) do obj.deficit = v end
    return nil
end

local function rollbackPick(pick)
    if not pick then return end
    if pick.savedChDef then
        for obj, v in pairs(pick.savedChDef) do obj.deficit = v end
    end
    if pick.savedFromDef then
        for obj, v in pairs(pick.savedFromDef) do obj.deficit = v end
    end
    if pick.savedAppCur then drr.appCursor = pick.savedAppCur end
end

local function collectPacked(head, headFrame, limit)
    local total = 3 + #tostring(#headFrame) + #headFrame
    local packed = nil
    local function tryAdd(arr)
        for k = 1, min(#arr, 128) do
            local it = arr[k]
            if it ~= head and it.idx == 1 and #it.frames == 1 and it.chatType == head.chatType and it.target == head.target then
                local f = it.frames[1]
                local addLen = 2 + #tostring(#f) + #f
                if total + addLen <= limit then
                    total = total + addLen
                    packed = packed or {}
                    packed[#packed + 1] = it
                end
            end
        end
    end
    local function tryAddApps(skipCh)
        for pass = 1, 2 do
            local wantForeign = (pass == 2)
            for i = 1, #drr.appOrder do
                local ch = drr.apps[drr.appOrder[i]]
                if ch and ch ~= skipCh and (ch.isForeign == wantForeign) then
                    tryAdd(ch.intQ)
                    for j = 1, #ch.slugOrder do
                        local sl = ch.slugs[ch.slugOrder[j]]
                        if sl then
                            for k = 1, #sl.fromOrder do
                                local fr = sl.byFrom[sl.fromOrder[k]]
                                if fr then tryAdd(fr.items) end
                            end
                        end
                    end
                end
            end
        end
    end
    if head._lane == "CONTROL" then
        for p = W.PRI_HIGH, W.PRI_LOW do
            tryAdd(drr.ctl[p])
        end
        if head.chatType ~= "BNET" then
            tryAddApps(nil)
        end
    else
        local headCh = head._child
        if headCh then
            tryAdd(headCh.intQ)
            for j = 1, #headCh.slugOrder do
                local sl = headCh.slugs[headCh.slugOrder[j]]
                if sl then
                    for k = 1, #sl.fromOrder do
                        local fr = sl.byFrom[sl.fromOrder[k]]
                        if fr then tryAdd(fr.items) end
                    end
                end
            end
        end
        tryAddApps(headCh)
        if head.chatType ~= "BNET" then
            for p = W.PRI_HIGH, W.PRI_LOW do
                tryAdd(drr.ctl[p])
            end
        end
    end
    return packed
end

local lockdownHoldUntil = nil
function W.SetLockdownHold(untilMono)
    lockdownHoldUntil = untilMono
end

function W.Flush(now)
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return end
    W.DrainDeferred()
    now = now or A.MonoTime()
    refillBucket(now)
    expireLow(now)
    -- Nothing at all goes out in lockdown (InCombatLockdown / IsEncounterInProgress): our own
    -- posts wait in the queue too and leave first once it ends.
    if A.InLockdown() then
        lockdownHoldUntil = nil
        return
    end
    if lockdownHoldUntil and now < lockdownHoldUntil then return end
    lockdownHoldUntil = nil
    if drr.totalCount == 0 then return end
    local instanced = inInstance()
    local sentThisTick = 0

    -- Two-level work-conserving hierarchical DRR:
    --   Lane 1 (CONTROL): strict priority up to 70% cap when APPS has eligible work, 100% work-conserving when APPS is idle.
    --   Lane 2 (APPS): M3 interactive RR across installed apps ahead of M1/M2 weighted DRR (installed w=2, __foreign__ w=1).
    while sentThisTick < 6 do
        local ctlArr, ctlIdx, ctlHead = pickCtlItem(instanced, now)
        local appWork, appInt, bestAppPri, bestAppSeq = hasEligibleApp(instanced)
        local pick = nil
        if ctlHead then
            local ctlBytes = #ctlHead.frames[ctlHead.idx] + W.MSG_OVERHEAD
            local capOk = ctlWithinCap(ctlHead.chatType, ctlBytes, instanced)
            local allowCtl = (not appWork)
                or (capOk
                    and ((ctlHead.priority < bestAppPri)
                        or (ctlHead.priority == bestAppPri and bestAppSeq and ctlHead.seq < bestAppSeq)
                        or ctlFloorOk(ctlHead.chatType, ctlBytes, instanced)))
            if allowCtl then
                pick = { lane = "CONTROL", arr = ctlArr, arrIdx = ctlIdx, head = ctlHead }
            elseif capOk and ctlHead.at and (now - ctlHead.at >= 1.5) then
                drr.ctlFloor.starving = true
            end
        end
        if not pick then
            pick = pickAppsItem(instanced, now)
        end
        if not pick and ctlHead and not appWork then
            pick = { lane = "CONTROL", arr = ctlArr, arrIdx = ctlIdx, head = ctlHead }
        end
        if not pick then return end
        local head = pick.head
        if head.chatType == "WHISPER" and reachableFn and not reachableFn(head.target) then
            -- The target went offline while this waited: drop it unsent (nothing leaves the client).
            rollbackPick(pick)
            W.stats.unreachableDropped = W.stats.unreachableDropped + 1
            removeEntry(head, pick.arrIdx)
            head = nil
        end
        if head then
            local headFrame = head.frames[head.idx]
            if bucket.tokens < #headFrame + W.MSG_OVERHEAD then
                rollbackPick(pick)
                return
            end
            local frameText = headFrame
            local packed = nil
            local limit = (head.chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
            local packLimit = min(limit, floor(bucket.tokens - W.MSG_OVERHEAD))
            if W.PACK and head.idx == 1 and #head.frames == 1 and packLimit > #headFrame then
                packed = collectPacked(head, headFrame, packLimit)
                if packed then
                    local parts = { "M\t", #headFrame, ":", headFrame }
                    for _, it in ipairs(packed) do
                        local f = it.frames[1]
                        parts[#parts + 1] = "\t" .. #f .. ":" .. f
                    end
                    local candText = concat(parts)
                    if #candText + W.MSG_OVERHEAD <= bucket.tokens then
                        frameText = candText
                    else
                        packed = nil
                    end
                end
            end
            local cost = #frameText + W.MSG_OVERHEAD
            if bucket.tokens < cost then
                rollbackPick(pick)
                return
            end
            local ok, reason = rawSend(frameText, head.chatType, head.target)
            if not ok and reason == "throttle" then
                rollbackPick(pick)
                bucket.tokens = 0
                if head.chatType == "BNET" then
                    msgBucket.bnet.tokens = 0
                end
                return
            end
            -- Send succeeded or permanent non-throttle error: spend budget and commit DRR accounting
            bucket.tokens = bucket.tokens - cost
            spendMsgBudget(head.chatType, head.target, instanced, now)
            sentThisTick = sentThisTick + 1
            local Q = baseQuantum(head.chatType)
            local sumParts = #headFrame
            if packed then
                for _, it in ipairs(packed) do sumParts = sumParts + #it.frames[1] end
            end
            local overhead = (#frameText - sumParts) + (W.MSG_OVERHEAD or 40)
            local headLen = #headFrame
            local headBytes = packed and (headLen + overhead * (headLen / sumParts)) or cost
            local headShare = packed and (headLen / sumParts) or 1
            if pick.lane == "CONTROL" then
                drr.ctlFloor.starving = false
                if appWork then spendCtlBudget(head.chatType, headBytes, instanced, headShare) end
            else
                local headCost = frameCost(headBytes, head.chatType, headShare)
                local ch = pick.child
                if pick.isInt then
                    ch.deficit = max(-ch.weight * Q, ch.deficit - headCost)
                    drr.appCursor = pick.nextAppCursor
                else
                    ch.deficit = ch.deficit - headCost
                    pick.fr.deficit = pick.fr.deficit - headCost
                    if pick.fr.deficit <= 0 then
                        pick.sl.fromCursor = (pick.fromIdx % #pick.sl.fromOrder) + 1
                    else
                        pick.sl.fromCursor = pick.fromIdx
                    end
                    ch.slugCursor = (pick.slugIdx % #ch.slugOrder) + 1
                    if ch.deficit <= 0 then
                        drr.appCursor = (pick.childIdx % #drr.appOrder) + 1
                    else
                        drr.appCursor = pick.childIdx
                    end
                end
            end
            if packed then
                for _, it in ipairs(packed) do
                    local fLen = #it.frames[1]
                    local bytesX = fLen + overhead * (fLen / sumParts)
                    local shareX = fLen / sumParts
                    if it._lane == "CONTROL" then
                        if appWork then spendCtlBudget(head.chatType, bytesX, instanced, shareX) end
                    else
                        local costX = frameCost(bytesX, head.chatType, shareX)
                        local pch = it._child
                        if pch then
                            if it._isInt then
                                pch.deficit = max(-pch.weight * Q, pch.deficit - costX)
                            else
                                pch.deficit = pch.deficit - costX
                                if it._fromRec then it._fromRec.deficit = it._fromRec.deficit - costX end
                            end
                        end
                    end
                end
            end
            if not ok then
                removeEntry(head, pick.arrIdx)
            else
                head.idx = head.idx + 1
                if head.idx > #head.frames then
                    removeEntry(head, pick.arrIdx)
                end
                if packed then
                    for _, it in ipairs(packed) do
                        removeEntry(it)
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

local deferredBySender = {}
local deferredOrder = {}
local deferredTotal = 0
local deferredForeignCount = 0
local deferredCursor = 1
local frameBudget = { monoAt = -1, spentMs = 0 }
local DEFERRED_IN_MAX = (A.LIMITS and A.LIMITS.DEFERRED_IN_MAX) or 64
local DEFERRED_FOREIGN_SOFT_MAX = max(4, floor(DEFERRED_IN_MAX * 0.30))
local DEFERRED_PER_SENDER_FAIR = 8
local MAX_VERIFY_MS_PER_FRAME = (A.LIMITS and A.LIMITS.MAX_VERIFY_MS_PER_FRAME) or 2.0

function W.DeferredCount()
    return deferredTotal
end

local function profMs()
    if type(debugprofilestop) == "function" then
        local ok, v = pcall(debugprofilestop)
        if ok and type(v) == "number" then return v end
    end
    return 0
end

-- Zero-crypto O(1) envelope app-tier peek for lockdown / CPU-budget deferral (never runs SHA-256 or UnpackText).
local function peekSingleEnvTier(line)
    local kind = sub(line, 3, 3)
    if kind ~= "P" and kind ~= "R" and kind ~= "V" and kind ~= "D" then return 1 end
    local pos = 3
    for _ = 1, 6 do
        pos = find(line, "\t", pos, true)
        if not pos then return 1 end
        pos = pos + 1
    end
    local tEnd = find(line, "\t", pos, true)
    local firstField = tEnd and sub(line, pos, tEnd - 1) or sub(line, pos)
    if firstField == "" then return 1 end
    if kind == "P" or kind == "R" then
        return (type(A.IsAppRegistered) == "function" and A.IsAppRegistered(firstField) == true) and 1 or 0
    end
    local ta = (A.Store and type(A.Store.TargetApp) == "function") and A.Store.TargetApp(firstField) or nil
    if not ta and tEnd then
        local aPos = find(line, "\ta=", tEnd, true)
        if aPos then
            local aEnd = find(line, "\t", aPos + 3, true)
            ta = aEnd and sub(line, aPos + 3, aEnd - 1) or sub(line, aPos + 3)
        end
    end
    if not ta or ta == "" or ta == "__unscoped__" then return 1 end
    return (type(A.IsAppRegistered) == "function" and A.IsAppRegistered(ta) == true) and 1 or 0
end

-- Inbound soft-quota tier: 2 = control frame, 1 = installed/unknown app envelope, 0 = known-uninstalled app envelope.
local function peekInboundTier(payload)
    if sub(payload, 1, 2) ~= "E\t" then return 2 end
    if not (type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true) then return 1 end
    return peekSingleEnvTier(payload)
end

local function pushDeferred(sender, entry)
    local q = deferredBySender[sender]
    if not q then
        q = {}
        deferredBySender[sender] = q
        deferredOrder[#deferredOrder + 1] = sender
    end
    q[#q + 1] = entry
    deferredTotal = deferredTotal + 1
    if entry.tier == 0 then deferredForeignCount = deferredForeignCount + 1 end
end

local function popDeferredAt(sender, idxInQ)
    local q = deferredBySender[sender]
    if not q or #q == 0 then return nil end
    local item = remove(q, idxInQ or #q)
    if not item then return nil end
    deferredTotal = max(0, deferredTotal - 1)
    if item.tier == 0 then deferredForeignCount = max(0, deferredForeignCount - 1) end
    if #q == 0 then
        deferredBySender[sender] = nil
        deferredCursor = removeOrderItem(deferredOrder, deferredCursor, sender)
    end
    return item
end

local function evictExcessForeignDeferred()
    local bestSender, bestIdx, bestForeignCnt = nil, nil, 0
    for i = 1, #deferredOrder do
        local s = deferredOrder[i]
        local sq = deferredBySender[s]
        if sq then
            local fCnt, lastFIdx = 0, nil
            for j = 1, #sq do
                if sq[j].tier == 0 then
                    fCnt = fCnt + 1
                    lastFIdx = j
                end
            end
            if lastFIdx and fCnt > bestForeignCnt then
                bestSender, bestIdx, bestForeignCnt = s, lastFIdx, fCnt
            end
        end
    end
    if bestSender and bestIdx then
        popDeferredAt(bestSender, bestIdx)
        return true
    end
    return false
end

local function deliverBounded(payload, chan, fullSender)
    if not onPayloadFn then return end
    local mNow = A.MonoTime()
    if mNow ~= frameBudget.monoAt then
        frameBudget.monoAt = mNow
        frameBudget.spentMs = 0
    end
    if A.InLockdown() or frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME then
        local tier = peekInboundTier(payload)
        local entry = { payload = payload, chan = chan, sender = fullSender, at = mNow, tier = tier }
        if deferredTotal < DEFERRED_IN_MAX then
            pushDeferred(fullSender, entry)
        elseif tier >= 1 and deferredForeignCount > DEFERRED_FOREIGN_SOFT_MAX and evictExcessForeignDeferred() then
            W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
            pushDeferred(fullSender, entry)
        elseif tier == 0 and deferredForeignCount >= DEFERRED_FOREIGN_SOFT_MAX then
            W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
        else
            local myCnt = deferredBySender[fullSender] and #deferredBySender[fullSender] or 0
            if myCnt < DEFERRED_PER_SENDER_FAIR then
                local victim, victimLen = nil, DEFERRED_PER_SENDER_FAIR
                for i = 1, #deferredOrder do
                    local s = deferredOrder[i]
                    local sq = deferredBySender[s]
                    if sq and #sq > victimLen then
                        victim = s
                        victimLen = #sq
                    end
                end
                if victim then
                    local vq = deferredBySender[victim]
                    local vIdx = #vq
                    for j = #vq, 1, -1 do
                        if vq[j].tier == 0 then vIdx = j; break end
                    end
                    popDeferredAt(victim, vIdx)
                    W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
                    pushDeferred(fullSender, entry)
                elseif tier >= 1 and deferredForeignCount > 0 and evictExcessForeignDeferred() then
                    W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
                    pushDeferred(fullSender, entry)
                else
                    W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
                end
            else
                W.stats.droppedInFlood = (W.stats.droppedInFlood or 0) + 1
            end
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
    if deferredTotal == 0 or not onPayloadFn then return end
    local startMs = profMs()
    while deferredTotal > 0 and #deferredOrder > 0 do
        if A.InLockdown() then break end
        if deferredCursor > #deferredOrder then deferredCursor = 1 end
        local sKey = deferredOrder[deferredCursor]
        local q = sKey and deferredBySender[sKey]
        if not q or #q == 0 then
            if sKey then deferredBySender[sKey] = nil end
            remove(deferredOrder, deferredCursor)
        else
            local pickIdx = 1
            if (q[1].tier or 1) == 0 then
                for j = 2, #q do
                    if (q[j].tier or 1) >= 1 then pickIdx = j; break end
                end
            end
            local item = remove(q, pickIdx)
            deferredTotal = max(0, deferredTotal - 1)
            if item and item.tier == 0 then deferredForeignCount = max(0, deferredForeignCount - 1) end
            if #q == 0 then
                deferredBySender[sKey] = nil
                remove(deferredOrder, deferredCursor)
                if deferredCursor > #deferredOrder then deferredCursor = 1 end
            else
                deferredCursor = (deferredCursor % #deferredOrder) + 1
            end
            onPayloadFn(item.payload, item.chan, item.sender, item.at)
            if profMs() - startMs >= MAX_VERIFY_MS_PER_FRAME then break end
        end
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

    -- Per-sender inbound flood rate limiter (2,500 B / 10 s leaky bucket)
    local mNow = A.MonoTime()
    local ir = inboundRate[fullSender]
    if not ir then
        ir = { lastAt = mNow, bytes = 0 }
        inboundRate[fullSender] = ir
    else
        local dt = max(0, mNow - ir.lastAt)
        ir.lastAt = mNow
        ir.bytes = max(0, ir.bytes - dt * (W.INBOUND_MAX_BYTES / W.INBOUND_WINDOW))
    end
    if ir.bytes + #text > W.INBOUND_MAX_BYTES then
        W.stats.droppedInFlood = W.stats.droppedInFlood + 1
        return
    end
    ir.bytes = ir.bytes + #text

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
