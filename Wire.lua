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

local v2 = {
    curEnv = nil,
    curLine = nil,
    peerFeat = {},
    peerFeatCount = 0,
    chanFeat = {},
    linkResolver = nil,
    msgSeq = 0,
    tcache = {},
    tcacheN = 0,
}

function W.DecodeEnvelope(line)
    if type(line) ~= "string" then return nil end
    if v2.curEnv and v2.curLine == line then
        local cached = v2.curEnv
        v2.curEnv, v2.curLine = nil, nil
        return cached
    end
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
--  Wire-v2 Mask Framing, Self-Delimiting Bundles, CHUNK+ & v2T Envelopes
-------------------------------------------------------------------------------
do
    local POW2 = {}
    for i = 0, 53 do POW2[i] = 2 ^ i end
    v2.POW2 = POW2

    local XOR8
    if type(bit) == "table" and type(bit.bxor) == "function" then
        local _bxor = bit.bxor
        XOR8 = function(a, b) return _bxor(a, b) % 256 end
    else
        XOR8 = function(a, b)
            local r, p = 0, 1
            for _ = 1, 8 do
                local x, y = a % 2, b % 2
                if x ~= y then r = r + p end
                a, b, p = (a - x) / 2, (b - y) / 2, p * 2
            end
            return r
        end
    end
    local XMAP = {}
    local function xmap(k)
        local m = XMAP[k]
        if m then return m end
        m = {}
        for b = 0, 255 do m[char(b)] = char(XOR8(b, k)) end
        XMAP[k] = m
        return m
    end

    W.MAX_RAW = 249            -- 1-byte mask form: k || (raw XOR k), k in 0x80..0xFF
    W.MAX_RAW_ESC = 248        -- 2-byte escape form: 0x02 || k2 || (raw XOR k2), raw <= 248 B => frame <= 250 B
    W.FRAME_ESC = 2            -- 0x01 and 0x03..0x08 reserved for future frame formats; 0x09..0x7F = v1
    W.V2_SLICE = 246           -- 3 B CHUNK header + 246 B slice = 249 B raw (+ 1 B mask = 250 B)
    W.REASSEMBLY_TTL = 45      -- 45 s chunk reassembly TTL
    W.MAX_ENTRIES = 128
    W.TEXT_CAP = (A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400
    W.TITLE_CAP = 400
    W.TAGS_CAP = 140
    W.TEXT_RATIO = 8
    W.MAX_NAME_SYMS = 97
    W.TS_FUTURE, W.TS_MARGIN, W.TS10_BACK, W.TS10_FWD = 2048, 900, 600, 60
    W.APPS = { "scrolls", "lfg", "market", "guildcal", "presence" }
    W.BOARDS = { "trade", "lfg", "guild", "help", "rp", "news", "events", "pvp", "raid", "dungeon" }
    W.RULESETS = { "N", "P", "R", "Q", "H" }
    W.X = { EXT = 0, CHUNK = 1, LEGACY = 2, HOP = 3, CHUNKP = 4, BEACON = 5, SUMMARY = 6, PULL = 7, GREASE = 31 }
    W.FEAT = { LEGACY = 1, V2 = 2, V3SIG = 4, GCS = 8 }
    W.FEAT_LEGACY = 1
    W.FEAT_V2 = 2
    W.FEAT_GCS = 8
    W.FEAT_AZTEXT = true
    A.FEAT_LEGACY, A.FEAT_V2, A.FEAT_GCS, A.FEAT_AZTEXT = 1, 2, 8, true
    W.FORCE_V2 = false
    W.TextModels = {}
    if A.AzText and type(A.AzText.Models) == "table" then
        for tid, m in pairs(A.AzText.Models) do
            W.TextModels[tid] = m
        end
    end

    local function azTextEnabled()
        return W.FEAT_AZTEXT == true or A.FEAT_AZTEXT == true
    end
    function W.IsAzTextEnabled()
        return azTextEnabled()
    end
    function W.SetAzTextEnabled(enabled)
        if A.IsSecret(enabled) or type(enabled) ~= "boolean" then return nil, "boolean required" end
        local prev = azTextEnabled()
        W.FEAT_AZTEXT = enabled
        A.FEAT_AZTEXT = enabled
        if enabled and A.AzText and type(A.AzText.Models) == "table" then
            for tid, m in pairs(A.AzText.Models) do
                if W.TextModels[tid] == nil then W.TextModels[tid] = m end
            end
        end
        if prev ~= enabled and A.Sync and type(A.Sync.OnFeaturesChanged) == "function" then
            A.Sync.OnFeaturesChanged()
        end
        return true
    end
    A.IsAzTextEnabled = W.IsAzTextEnabled
    A.SetAzTextEnabled = W.SetAzTextEnabled

    local APPIDX, BOARDIDX, RULEIDX = {}, {}, {}
    for i, val in ipairs(W.APPS) do APPIDX[val] = i end
    for i, val in ipairs(W.BOARDS) do BOARDIDX[val] = i end
    for i, val in ipairs(W.RULESETS) do RULEIDX[val] = i - 1 end
    local SCOPE_CODE = { realm = 0, guild = 1, group = 2, friends = 3 }
    local CODE_SCOPE = { [0] = "realm", [1] = "guild", [2] = "group", [3] = "friends" }
    local EPHEM_CODE_SCOPE = { g = 1, p = 2, f = 3, r = 0 }
    local EPHEM_SCOPE_CHAR = { [0] = "r", [1] = "g", [2] = "p", [3] = "f" }

    function W.Mask(raw)
        if type(raw) ~= "string" then return nil, "type" end
        local n = #raw
        local maxRaw = min(W.MAX_RAW, (W.MAX_FRAME or 250) - 1)
        local maxEsc = min(W.MAX_RAW_ESC, (W.MAX_FRAME or 250) - 2)
        if n == 0 or n > maxRaw then return nil, "size" end
        for k = 255, 128, -1 do
            if not find(raw, char(k), 1, true) then return char(k) .. (gsub(raw, ".", xmap(k))) end
        end
        if n > maxEsc then return nil, "nomask" end
        for k = 255, 1, -1 do
            if not find(raw, char(k), 1, true) then return char(W.FRAME_ESC) .. char(k) .. (gsub(raw, ".", xmap(k))) end
        end
        return nil, "nomask"
    end

    function W.Unmask(frame)
        if type(frame) ~= "string" or #frame == 0 then return nil, "empty" end
        local k = byte(frame, 1)
        if k == 0 or find(frame, NUL, 1, true) then return nil, "nul" end
        if k >= 128 then
            if #frame < 2 or #frame > (W.MAX_FRAME or 250) then return nil, "empty" end
            return (gsub(sub(frame, 2), ".", xmap(k)))
        end
        if k == W.FRAME_ESC then
            local k2 = byte(frame, 2)
            if not k2 or k2 == 0 or #frame < 3 or #frame > (W.MAX_FRAME or 250) then return nil, "esc" end
            return (gsub(sub(frame, 3), ".", xmap(k2)))
        end
        if k >= 1 and k <= 8 then return nil, "reserved" end
        return nil, "v1"
    end

    -- Feature negotiation & link capability helpers (safe v1 default until negotiated)
    function W.FeatTable(id)
        if type(id) ~= "number" or id < 4 or id > 15 or id % 1 ~= 0 then return 0 end
        return POW2[id]
    end
    function W.HasFeat(word, bitv)
        if type(word) ~= "number" or type(bitv) ~= "number" or bitv <= 0 then return false end
        return floor(word / bitv) % 2 == 1
    end
    function W.LocalFeatures()
        local w = W.FEAT_LEGACY + W.FEAT_V2 + W.FEAT_GCS
        if azTextEnabled() then
            for t = 4, 15 do
                if W.TextModels[t] ~= nil then w = w + POW2[t] end
            end
        end
        return w
    end
    function W.Choose(peerFeat, myFeat)
        local pf = type(peerFeat) == "number" and peerFeat or W.FEAT_LEGACY
        local mf = type(myFeat) == "number" and myFeat or W.LocalFeatures()
        local function both(b) return W.HasFeat(pf, b) and W.HasFeat(mf, b) end
        local r = { v2 = both(W.FEAT.V2), v3 = false, gcs = both(W.FEAT.GCS), bigbn = false, text = nil }
        if r.v2 and azTextEnabled() then
            for t = 15, 4, -1 do
                if both(POW2[t]) then r.text = t; break end
            end
        end
        if not r.v2 then r.gcs, r.text = false, nil end
        return r
    end
    function W.FeatOfAudience(feats)
        if type(feats) ~= "table" or #feats == 0 then return W.FEAT_LEGACY end
        local w = 65535
        for _, f in ipairs(feats) do
            local x = 0
            for b = 0, 15 do
                if W.HasFeat(f, POW2[b]) and W.HasFeat(w, POW2[b]) then x = x + POW2[b] end
            end
            w = x
        end
        return w
    end
    function W.SetPeerFeatures(peerOrTarget, featWord)
        if A.IsSecret(peerOrTarget) or peerOrTarget == nil or peerOrTarget == "" then return false end
        local key = type(peerOrTarget) == "string" and (A.NormalizeAuthor(peerOrTarget) or peerOrTarget) or peerOrTarget
        if featWord == nil or featWord == false or featWord == W.FEAT_LEGACY then
            if v2.peerFeat[key] ~= nil then
                v2.peerFeat[key] = nil
                v2.peerFeatCount = max(0, v2.peerFeatCount - 1)
            end
            return true
        end
        local w = (featWord == true) and W.LocalFeatures() or (A.Num(featWord) and floor(featWord) or nil)
        if not w or w < 1 then return false end
        if v2.peerFeat[key] == nil then
            if v2.peerFeatCount >= 256 then
                local dropK = next(v2.peerFeat)
                if dropK ~= nil then
                    v2.peerFeat[dropK] = nil
                    v2.peerFeatCount = max(0, v2.peerFeatCount - 1)
                end
            end
            v2.peerFeatCount = v2.peerFeatCount + 1
        end
        v2.peerFeat[key] = w
        return true
    end
    function W.GetPeerFeatures(peerOrTarget)
        if peerOrTarget == nil then return W.FEAT_LEGACY end
        local key = type(peerOrTarget) == "string" and (A.NormalizeAuthor(peerOrTarget) or peerOrTarget) or peerOrTarget
        if v2.peerFeat[key] then return v2.peerFeat[key] end
        if type(key) == "number" and A.Sync and type(A.Sync.ResolveBNetSender) == "function" then
            local pName = A.Sync.ResolveBNetSender(key)
            if pName and v2.peerFeat[pName] then return v2.peerFeat[pName] end
        end
        return W.FEAT_LEGACY
    end
    function W.SetChannelV2(chatType, enabledOrFeat)
        if type(chatType) ~= "string" or chatType == "" then return false end
        if enabledOrFeat == nil or enabledOrFeat == false or enabledOrFeat == W.FEAT_LEGACY then
            v2.chanFeat[chatType] = nil
            return true
        end
        local w = (enabledOrFeat == true) and W.LocalFeatures() or (A.Num(enabledOrFeat) and floor(enabledOrFeat) or nil)
        if not w or w < 1 then return false end
        v2.chanFeat[chatType] = w
        return true
    end
    function W.GetChannelV2(chatType)
        return v2.chanFeat[chatType] or v2.chanFeat.ALL or W.FEAT_LEGACY
    end
    function W.SetLinkResolver(fn)
        v2.linkResolver = type(fn) == "function" and fn or nil
    end
    function W.SetV2ControlHandler(fn)
        v2.ctlHandler = type(fn) == "function" and fn or nil
    end
    function W.SetV2ControlEncoder(fn)
        v2.ctlEncoder = type(fn) == "function" and fn or nil
    end
    function W.SetProbeReceiver(fn)
        v2.probeReceiver = type(fn) == "function" and fn or nil
    end
    function W.ClearPeerFeatures()
        v2.peerFeat = {}
        v2.peerFeatCount = 0
    end
    function W.IsV2Dest(chatType, target)
        if W.FORCE_V2 == true then
            local ch = W.Choose(W.LocalFeatures(), W.LocalFeatures())
            return ch.v2, ch
        end
        local fw = nil
        if v2.linkResolver then fw = v2.linkResolver(chatType, target) end
        if fw == nil then
            if chatType == "WHISPER" or chatType == "BNET" then
                fw = W.GetPeerFeatures(target)
                if fw == W.FEAT_LEGACY and v2.chanFeat[chatType] then fw = v2.chanFeat[chatType] end
                if fw == W.FEAT_LEGACY and v2.chanFeat.ALL then fw = v2.chanFeat.ALL end
            else
                fw = W.GetChannelV2(chatType)
            end
        end
        local ch = W.Choose(fw, W.LocalFeatures())
        return ch.v2 == true, ch
    end
    function W.UseGcsDest(chatType, target)
        local ok, ch = W.IsV2Dest(chatType, target)
        return ok and ch ~= nil and ch.gcs == true, ch
    end

    -- Bit writer / reader (pure Lua 5.1 IEEE-754 doubles, zero bitwise operators)
    local function bwNew() return { out = {}, acc = 0, n = 0 } end
    local function bwPut(w, val, nbits)
        while nbits > 0 do
            local take = 8 - w.n
            if take > nbits then take = nbits end
            local shift = POW2[nbits - take]
            local top = floor(val / shift)
            val = val - top * shift
            nbits = nbits - take
            w.acc = w.acc * POW2[take] + top
            w.n = w.n + take
            if w.n == 8 then
                local o = w.out
                o[#o + 1] = char(floor(w.acc))
                w.acc, w.n = 0, 0
            end
        end
    end
    local function bwAlign(w) if w.n > 0 then bwPut(w, 0, 8 - w.n) end end
    local function bwRaw(w, s) bwAlign(w); if s ~= "" then w.out[#w.out + 1] = s end end
    local function bwVarint(w, val)
        bwAlign(w)
        val = floor(val)
        local o = w.out
        while val >= 128 do
            local lo = val % 128
            o[#o + 1] = char(128 + lo)
            val = (val - lo) / 128
        end
        o[#o + 1] = char(floor(val))
    end
    local function bwStr(w) bwAlign(w); return concat(w.out) end
    local function vlen(val) if val < 128 then return 1 elseif val < 16384 then return 2 else return 3 end end
    local function varintStr(val) local w = bwNew(); bwVarint(w, val); return bwStr(w) end
    local function w16(val) val = floor(val); return char(floor(val / 256) % 256, val % 256) end

    local function brNew(s, pos, lim) return { s = s, pos = pos or 1, bit = 0, lim = lim or #s } end
    local function brGet(r, nbits)
        local val = 0
        while nbits > 0 do
            if r.pos > r.lim then error("eof", 0) end
            local b = byte(r.s, r.pos)
            local avail = 8 - r.bit
            local take = avail
            if take > nbits then take = nbits end
            local x = floor(b / POW2[avail - take]) % POW2[take]
            val = val * POW2[take] + x
            r.bit = r.bit + take
            nbits = nbits - take
            if r.bit == 8 then r.bit = 0; r.pos = r.pos + 1 end
        end
        return floor(val)
    end
    local function brAlign(r) if r.bit > 0 then r.bit = 0; r.pos = r.pos + 1 end end
    local function brRaw(r, n)
        brAlign(r)
        if n < 0 then error("eof", 0) end
        if n == 0 then
            if r.pos > r.lim + 1 then error("eof", 0) end
            return ""
        end
        if r.pos + n - 1 > r.lim then error("eof", 0) end
        local s = sub(r.s, r.pos, r.pos + n - 1)
        r.pos = r.pos + n
        return s
    end
    local function brVarint(r)
        brAlign(r)
        local val, mul = 0, 1
        for _ = 1, 3 do
            if r.pos > r.lim then error("eof", 0) end
            local b = byte(r.s, r.pos)
            r.pos = r.pos + 1
            if b < 128 then return floor(val + b * mul) end
            val = val + (b - 128) * mul
            mul = mul * 128
        end
        error("varint", 0)
    end

    -- 5-bit Author Name codec (lossless for ASCII Title-case, digits, Latin-1 UTF-8, and raw bytes)
    local SYM_END, SYM_SP, SYM_FLIP, SYM_DIG, SYM_C3, SYM_RAW = 0, 27, 28, 29, 30, 31
    local function putName(w, name)
        local i, n, wordStart = 1, #name, true
        while i <= n do
            local c = byte(name, i)
            if c >= 97 and c <= 122 then
                if wordStart then bwPut(w, SYM_FLIP, 5) end
                bwPut(w, c - 96, 5); wordStart = false
            elseif c >= 65 and c <= 90 then
                if not wordStart then bwPut(w, SYM_FLIP, 5) end
                bwPut(w, c - 64, 5); wordStart = false
            elseif c == 32 then
                bwPut(w, SYM_SP, 5); wordStart = true
            elseif c >= 48 and c <= 57 then
                bwPut(w, SYM_DIG, 5); bwPut(w, c - 48, 4); wordStart = false
            elseif c == 0xC3 and i < n and byte(name, i + 1) >= 0x80 and byte(name, i + 1) <= 0xBF then
                bwPut(w, SYM_C3, 5); bwPut(w, byte(name, i + 1) - 0x80, 6); i = i + 1; wordStart = false
            else
                bwPut(w, SYM_RAW, 5); bwPut(w, c, 8); wordStart = false
            end
            i = i + 1
        end
        bwPut(w, SYM_END, 5)
    end
    local function getName(r)
        local out, len, wordStart, flip = {}, 0, true, false
        local maxAuthor = (A.LIMITS and A.LIMITS.MAX_AUTHOR_LEN) or 48
        for _ = 1, W.MAX_NAME_SYMS do
            local s = brGet(r, 5)
            if s == SYM_END then
                if flip or len == 0 then error("name", 0) end
                local sOut = concat(out)
                if A.NormalizeAuthor(sOut) ~= sOut then error("name", 0) end
                return sOut
            elseif s >= 1 and s <= 26 then
                local upper = wordStart
                if flip then upper = not upper end
                out[#out + 1] = char((upper and 64 or 96) + s)
                len = len + 1
                wordStart, flip = false, false
            else
                if flip then error("name", 0) end
                if s == SYM_SP then
                    out[#out + 1] = " "; len = len + 1; wordStart = true
                elseif s == SYM_FLIP then
                    flip = true
                elseif s == SYM_DIG then
                    local d = brGet(r, 4)
                    if d > 9 then error("name", 0) end
                    out[#out + 1] = char(48 + d); len = len + 1; wordStart = false
                elseif s == SYM_C3 then
                    out[#out + 1] = "\195" .. char(0x80 + brGet(r, 6)); len = len + 2; wordStart = false
                else
                    local rb = brGet(r, 8)
                    if rb == 0 then error("name", 0) end
                    out[#out + 1] = char(rb); len = len + 1; wordStart = false
                end
            end
            if len > maxAuthor then error("name", 0) end
        end
        error("name", 0)
    end

    local B64, UNB64 = A.B64Encode, A.B64Decode
    local function idToRaw(id)
        if type(id) ~= "string" or #id ~= 12 or not find(id, "^[%w_%-]+$") then return nil end
        local raw = UNB64(id)
        if not raw or #raw ~= 9 or B64(raw) ~= id then return nil end
        return raw
    end
    W.IdToRaw = idToRaw

    local function cleanAppSlug(slug)
        if type(slug) ~= "string" or slug == "" or slug == "__unscoped__" then return nil end
        local maxApp = (A.LIMITS and A.LIMITS.MAX_APP_LEN) or 16
        local c = A.SanitizeSlug(slug, maxApp)
        if c == "" or c ~= slug or #slug > maxApp then return nil end
        return slug
    end

    local KIND = { P = 0, R = 1, V = 2, D = 3 }
    local KINDS = { [0] = "P", [1] = "R", [2] = "V", [3] = "D" }
    local VAL2 = { [0] = 0, [1] = 1, [-1] = 2 }
    local VALOF = { [0] = 0, [1] = 1, [2] = -1 }
    local M21 = POW2[21]

    local function sameKey(a, b)
        return a.author == b.author and a.pub ~= nil and a.pub == b.pub
    end
    local function stPush(st, it)
        st.ids[#st.ids + 1] = it
        st.prev = it
        if it.app ~= nil then st.prevApp = it.app end
    end
    function W.NewFrameState() return { ids = {}, prev = nil, prevApp = nil } end

    local function textEncode(tab, fields, key)
        if not (A.AzText and type(A.AzText.Encode) == "function" and tab and tab.M) then return nil end
        local ck = tostring(tab.id) .. "\0" .. key
        local c = v2.tcache[ck]
        if c ~= nil then return c or nil end
        local s = A.AzText.Encode(tab.M, fields)
        if v2.tcacheN > 4096 then v2.tcache, v2.tcacheN = {}, 0 end
        v2.tcache[ck] = s or false
        v2.tcacheN = v2.tcacheN + 1
        return s
    end

    local function resolveTsFromBase(mode, rawV, delta, refWall)
        local baseTs
        if mode == 0 then
            local b = floor(refWall) + W.TS_FUTURE - 1
            baseTs = b - ((b - rawV) % M21)
        else
            local b = floor(refWall) + 256
            baseTs = b - ((b - rawV) % 1024)
        end
        return floor(baseTs + (delta or 0))
    end
    v2.resolveTsFromBase = resolveTsFromBase

    function W.EncodeItem(it, ctx, st)
        if type(it) ~= "table" or type(ctx) ~= "table" then return nil, "args" end
        st = st or W.NewFrameState()
        local k = KIND[it.kind]
        if not k or (it.sigv and it.sigv ~= 2) then return nil, "kind" end
        if type(it.pub) ~= "string" or #it.pub ~= 24 or type(it.e16) ~= "string" or #it.e16 ~= 16 or type(it.s) ~= "string" or #it.s ~= 16 then
            return nil, "crypto"
        end
        if type(it.author) ~= "string" or it.author == "" or #it.author > ((A.LIMITS and A.LIMITS.MAX_AUTHOR_LEN) or 48) then
            return nil, "author"
        end
        local scName = it.scope or "realm"
        local scCode = SCOPE_CODE[scName]
        if scCode == nil then return nil, "scope" end
        local now = A.Num(ctx.now) and floor(ctx.now) or nil
        if not now then return nil, "now" end
        local itTs = A.Num(it.ts) and floor(it.ts) or nil
        if not itTs or itTs < 0 or itTs >= POW2[32] then return nil, "ts" end

        local w = bwNew()
        local I, J = 0, nil
        local prev = st.prev
        if prev and sameKey(prev, it) then
            I = 2
        else
            for j = 1, min(#st.ids, 16) do
                if sameKey(st.ids[j], it) then I, J = 3, j - 1; break end
            end
            if I == 0 and ctx.sender and ctx.sender == it.author then I = 1 end
        end

        local T, tsBits, tsVal
        if prev and prev.ts == itTs then
            T, tsBits, tsVal = 1, 0, 0
        elseif itTs >= now - W.TS10_BACK and itTs <= now + W.TS10_FWD then
            T, tsBits, tsVal = 3, 10, itTs % 1024
        elseif prev and itTs - prev.ts >= -128 and itTs - prev.ts <= 127 then
            T, tsBits, tsVal = 2, 8, (itTs - prev.ts) % 256
        elseif itTs >= now - M21 + W.TS_FUTURE + W.TS_MARGIN and itTs <= now + W.TS_FUTURE - W.TS_MARGIN then
            T, tsBits, tsVal = 0, 21, itTs % M21
        else
            return nil, "ts outside window"
        end

        bwPut(w, k, 3)
        bwPut(w, I, 2)
        bwPut(w, 0, 1) -- S = 0 (v2T canonical signature)
        bwPut(w, T, 2)
        if I == 3 then bwPut(w, J, 4) end
        if tsBits > 0 then bwPut(w, tsVal, tsBits) end
        bwPut(w, scCode, 2)

        local appExt = false
        local appVal = it.app
        if appVal == nil or appVal == "" or appVal == "__unscoped__" then
            if it.kind == "P" or it.kind == "R" then return nil, "app" end
            bwPut(w, 6, 3)
        else
            local cleanApp = cleanAppSlug(appVal)
            if not cleanApp then return nil, "app" end
            appVal = cleanApp
            local code = APPIDX[appVal]
            local pa = st.prevApp
            local same = (pa ~= nil and pa == appVal) or (pa == nil and code == 1)
            if same then bwPut(w, 0, 3)
            elseif code and code <= 5 then bwPut(w, code, 3)
            else bwPut(w, 7, 3); appExt = true end
            if it.kind == "V" or it.kind == "D" then
                bwPut(w, it.appSigned and 1 or 0, 1)
            end
        end

        local maxCap = min(W.TEXT_CAP or 1400, (A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400, 1400)
        local titleCap = min(W.TITLE_CAP or 400, maxCap)
        local scopeTailLen = (scName ~= "realm") and (3 + #scName) or 0
        local coded, tab = nil, (azTextEnabled() and ctx.text) or nil
        if (it.kind == "P" or it.kind == "R") and tab and type(tab.id) == "number" and tab.id >= 4 and tab.id <= 15 and tab.id % 1 == 0 then
            local lit, c
            if it.kind == "P" then
                if type(it.title) ~= "string" or type(it.body) ~= "string" then return nil, "text" end
                lit = vlen(#it.title) + #it.title + vlen(#it.body) + #it.body
                c = textEncode(tab, { 1, it.title, 2, it.body }, "P" .. tostring(#it.title) .. ":" .. it.title .. ":" .. it.body)
            else
                if type(it.body) ~= "string" then return nil, "text" end
                lit = vlen(#it.body) + #it.body
                c = textEncode(tab, { 3, it.body }, "R" .. tostring(#it.body) .. ":" .. it.body)
            end
            local maxF = (it.kind == "P") and max(#it.title, #it.body) or #it.body
            if c and #c > 0 and #c <= maxCap and not find(c, NUL, 1, true) and vlen(#c) + #c + 1 < lit and maxF <= W.TEXT_RATIO * #c + 32 then
                coded = c
            end
        end

        local pow, powLit, boardMode, boardExt = nil, nil, nil, nil
        if it.kind == "P" then
            local maxBd = (A.LIMITS and A.LIMITS.MAX_BOARD_LEN) or 20
            if type(it.board) ~= "string" or it.board == "" or #it.board > maxBd or A.SanitizeSlug(it.board, maxBd) ~= it.board then
                return nil, "board"
            end
            local bd, bdExt = 0, nil
            if it.board == "tavern" then bd = 0
            elseif BOARDIDX[it.board] then bd, bdExt = 1, BOARDIDX[it.board]
            else bd, bdExt = 2, it.board end
            bwPut(w, bd, 2)
            bwPut(w, (it.tags ~= nil and it.tags ~= "") and 1 or 0, 1)
            boardMode, boardExt = bd, bdExt
        elseif it.kind == "R" then
            if type(it.root) ~= "string" or #it.root ~= 9 or type(it.parent) ~= "string" or #it.parent ~= 9 then return nil, "id" end
            bwPut(w, (it.parent == it.root) and 1 or 0, 1)
        elseif it.kind == "V" then
            if type(it.target) ~= "string" or #it.target ~= 9 then return nil, "target" end
            local vv = VAL2[it.val]
            if vv == nil then return nil, "val" end
            bwPut(w, vv, 2)
        elseif it.kind == "D" then
            if type(it.target) ~= "string" or #it.target ~= 9 then return nil, "target" end
        end

        if it.kind == "P" or it.kind == "R" then
            local pStr = it.pow or "A"
            local n = A.DecodeInt(pStr)
            if n and n < 16384 and A.EncodeInt(n) == pStr then
                pow = floor(n)
                bwPut(w, 0, 1)
            else
                powLit = pStr
                bwPut(w, 1, 1)
            end
            bwPut(w, coded and 1 or 0, 1)              -- 1-bit Tx hook (0 = literal PackText, 1 = AzText)
            if coded then bwPut(w, floor(tab.id), 4) end -- 4-bit table id hook
        end

        if appExt then
            bwPut(w, #appVal, 8)
            for i = 1, #appVal do bwPut(w, byte(appVal, i), 8) end
        end
        if it.kind == "P" then
            if boardMode == 1 then
                bwPut(w, boardExt, 8)
            elseif boardMode == 2 then
                local s = boardExt or ""
                bwPut(w, #s, 8)
                for i = 1, #s do bwPut(w, byte(s, i), 8) end
            end
        end
        if I == 0 then putName(w, it.author) end

        if I <= 1 then bwRaw(w, it.pub) end
        bwRaw(w, it.e16)
        bwRaw(w, it.s)

        if pow ~= nil then bwVarint(w, pow) end
        if powLit ~= nil then
            if #powLit == 0 or #powLit > 16 or find(powLit, NUL, 1, true) or find(powLit, "[\t\n\r]", 1) then return nil, "pow" end
            bwVarint(w, #powLit)
            bwRaw(w, powLit)
        end

        if it.kind == "P" then
            local tgs = it.tags or ""
            if type(it.title) ~= "string" or type(it.body) ~= "string" or type(tgs) ~= "string" then return nil, "text" end
            local wireLen = #appVal + 1 + #it.board + 1 + #it.title + 1 + #it.body + 1 + #tgs + scopeTailLen
            if #it.title > titleCap or (#it.title + #it.body) > maxCap or wireLen > maxCap
                or find(it.title, NUL, 1, true) or find(it.title, "\t", 1, true)
                or find(it.body, NUL, 1, true) or find(it.body, "\t", 1, true)
                or find(tgs, NUL, 1, true) or find(tgs, "\t", 1, true) then
                return nil, "textcap"
            end
            if coded then
                bwVarint(w, #coded); bwRaw(w, coded)
            else
                bwVarint(w, #it.title); bwRaw(w, it.title)
                bwVarint(w, #it.body); bwRaw(w, it.body)
            end
            if tgs ~= "" then
                if #tgs > (W.TAGS_CAP or 140) then return nil, "textcap" end
                bwVarint(w, #tgs); bwRaw(w, tgs)
            end
        elseif it.kind == "R" then
            if type(it.body) ~= "string" then return nil, "text" end
            local wireLen = #appVal + 1 + 12 + 1 + 12 + 1 + #it.body + scopeTailLen
            if #it.body > maxCap or wireLen > maxCap or find(it.body, NUL, 1, true) or find(it.body, "\t", 1, true) then return nil, "textcap" end
            bwRaw(w, it.root)
            if it.parent ~= it.root then bwRaw(w, it.parent) end
            if coded then bwVarint(w, #coded); bwRaw(w, coded) else bwVarint(w, #it.body); bwRaw(w, it.body) end
        elseif it.kind == "V" or it.kind == "D" then
            bwRaw(w, it.target)
        end

        return bwStr(w), I, T, coded ~= nil
    end

    local function decodeItem(r, ctx, st, k)
        if k > 3 then error("kind", 0) end
        local it = { kind = KINDS[k], sigv = 2 }
        local I = brGet(r, 2)
        local v3 = brGet(r, 1) == 1
        if v3 then error("sigv", 0) end
        local T = brGet(r, 2)
        local ref = nil
        if I == 3 then
            ref = st.ids[brGet(r, 4) + 1]
            if not ref then error("ref", 0) end
        elseif I == 2 then
            ref = st.prev
            if not ref then error("ref", 0) end
        end

        local prev = st.prev
        local refNow = ctx and A.Num(ctx.now) and floor(ctx.now) or nil
        if T == 0 then
            local v = brGet(r, 21)
            it._tsMode, it._tsRaw, it._tsDelta = 0, v, 0
            if refNow then it.ts = resolveTsFromBase(0, v, 0, refNow) elseif not (ctx and ctx.deferTs) then error("now", 0) end
        elseif T == 1 then
            if not prev then error("ts", 0) end
            it._tsMode, it._tsRaw, it._tsDelta = prev._tsMode, prev._tsRaw, prev._tsDelta
            it.ts = prev.ts
        elseif T == 2 then
            if not prev then error("ts", 0) end
            local d = brGet(r, 8)
            if d >= 128 then d = d - 256 end
            it._tsMode, it._tsRaw, it._tsDelta = prev._tsMode, prev._tsRaw, (prev._tsDelta or 0) + d
            if prev.ts then it.ts = floor(prev.ts + d) end
        else
            local v = brGet(r, 10)
            it._tsMode, it._tsRaw, it._tsDelta = 3, v, 0
            if refNow then it.ts = resolveTsFromBase(3, v, 0, refNow) elseif not (ctx and ctx.deferTs) then error("now", 0) end
        end

        local scCode = brGet(r, 2)
        it.scope = CODE_SCOPE[scCode] or error("scope", 0)

        local acode = brGet(r, 3)
        local appSigned = false
        if acode ~= 6 and (it.kind == "V" or it.kind == "D") then
            appSigned = (brGet(r, 1) == 1)
        elseif acode == 6 and (it.kind == "P" or it.kind == "R") then
            error("app6", 0)
        end

        local bd, tagsOn, powEsc, prOn, tx, tid
        if it.kind == "P" then
            bd = brGet(r, 2)
            tagsOn = brGet(r, 1) == 1
        elseif it.kind == "R" then
            prOn = brGet(r, 1) == 1
        elseif it.kind == "V" then
            local vv = brGet(r, 2)
            if vv == 3 then error("val", 0) end
            it.val = VALOF[vv]
        end
        if it.kind == "P" or it.kind == "R" then
            powEsc = brGet(r, 1) == 1
            tx = brGet(r, 1) == 1
            if tx then tid = brGet(r, 4) end
        end

        if acode == 6 then
            it.app = nil
            it.appSigned = false
        elseif acode == 0 then
            it.app = st.prevApp or W.APPS[1]
            it.appSigned = appSigned
        elseif acode <= 5 then
            it.app = W.APPS[acode]
            it.appSigned = appSigned
        elseif acode == 7 then
            local n = brGet(r, 8)
            local maxApp = (A.LIMITS and A.LIMITS.MAX_APP_LEN) or 16
            if n == 0 or n > maxApp then error("app", 0) end
            local t = {}
            for i = 1, n do t[i] = char(brGet(r, 8)) end
            local slug = cleanAppSlug(concat(t))
            if not slug then error("app", 0) end
            it.app = slug
            it.appSigned = appSigned
        end

        if it.kind == "P" then
            if bd == 0 then
                it.board = "tavern"
            elseif bd == 1 then
                it.board = W.BOARDS[brGet(r, 8)] or error("board", 0)
            elseif bd == 2 then
                local n = brGet(r, 8)
                local maxBd = (A.LIMITS and A.LIMITS.MAX_BOARD_LEN) or 20
                if n == 0 or n > maxBd then error("board", 0) end
                local t = {}
                for i = 1, n do t[i] = char(brGet(r, 8)) end
                local bs = concat(t)
                if A.SanitizeSlug(bs, maxBd) ~= bs then error("board", 0) end
                it.board = bs
            else
                error("board", 0)
            end
        end

        if I == 0 then
            it.author = getName(r)
        elseif I == 1 then
            if not (ctx and ctx.sender) then error("sender", 0) end
            it.author = ctx.sender
        else
            it.author = ref.author
        end

        if I <= 1 then it.pub = brRaw(r, 24) else it.pub = ref.pub end
        it.e16 = brRaw(r, 16)
        it.s = brRaw(r, 16)

        if it.kind == "P" or it.kind == "R" then
            if powEsc then
                local n = brVarint(r)
                if n == 0 or n > 16 then error("pow", 0) end
                it.pow = brRaw(r, n)
                if find(it.pow, NUL, 1, true) or find(it.pow, "[\t\n\r]", 1) then error("pow", 0) end
            else
                it.pow = A.EncodeInt(brVarint(r))
            end
        end

        local maxCap = min(W.TEXT_CAP or 1400, (A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400, 1400)
        local titleCap = min(W.TITLE_CAP or 400, maxCap)
        local function decodeText(markers, caps)
            if not tid or tid < 4 or tid > 15 then error("texttable", 0) end
            local M = azTextEnabled() and W.TextModels[tid] or nil
            if not (M and A.AzText and type(A.AzText.Decode) == "function") then error("texttable", 0) end
            local cLen = brVarint(r)
            if cLen == 0 or cLen > maxCap then error("textcap", 0) end
            local s = brRaw(r, cLen)
            if find(s, NUL, 1, true) then error("textnul", 0) end
            local cc = {}
            for i = 1, #caps do cc[i] = min(caps[i], W.TEXT_RATIO * #s + 32) end
            local res = A.AzText.Decode(M, s, markers, cc, maxCap)
            if not res then error("textdecode", 0) end
            return res
        end

        local scopeTailLen = (it.scope ~= "realm") and (3 + #it.scope) or 0
        if it.kind == "P" then
            if tx then
                local res = decodeText({ 1, 2 }, { titleCap, maxCap })
                if type(res[1]) ~= "string" or type(res[2]) ~= "string" then error("textdecode", 0) end
                it.title, it.body = res[1], res[2]
            else
                local tLen = brVarint(r)
                if tLen > titleCap then error("textcap", 0) end
                it.title = brRaw(r, tLen)
                local bLen = brVarint(r)
                if tLen + bLen > maxCap then error("textcap", 0) end
                it.body = brRaw(r, bLen)
            end
            if #it.title + #it.body > maxCap then error("textcap", 0) end
            if tagsOn then
                local tgLen = brVarint(r)
                if tgLen == 0 or tgLen > (W.TAGS_CAP or 140) then error("textcap", 0) end
                it.tags = brRaw(r, tgLen)
            else
                it.tags = ""
            end
            local wireLen = #it.app + 1 + #it.board + 1 + #it.title + 1 + #it.body + 1 + #it.tags + scopeTailLen
            if wireLen > maxCap
                or find(it.title, NUL, 1, true) or find(it.title, "\t", 1, true)
                or find(it.body, NUL, 1, true) or find(it.body, "\t", 1, true)
                or find(it.tags, NUL, 1, true) or find(it.tags, "\t", 1, true) then
                error("textcap", 0)
            end
            it.textCoded = tx
        elseif it.kind == "R" then
            it.root = brRaw(r, 9)
            it.parent = prOn and it.root or brRaw(r, 9)
            if tx then
                local res = decodeText({ 3 }, { maxCap })
                if type(res[1]) ~= "string" then error("textdecode", 0) end
                it.body = res[1]
            else
                local bLen = brVarint(r)
                if bLen > maxCap then error("textcap", 0) end
                it.body = brRaw(r, bLen)
            end
            local wireLen = #it.app + 1 + 12 + 1 + 12 + 1 + #it.body + scopeTailLen
            if wireLen > maxCap or find(it.body, NUL, 1, true) or find(it.body, "\t", 1, true) then error("textcap", 0) end
            it.textCoded = tx
        elseif it.kind == "V" or it.kind == "D" then
            it.target = brRaw(r, 9)
        end

        brAlign(r)
        return it
    end

    -- Control items (K = 7) and Class-coded E0 ephemeral items (K = 5, class = 0)
    local X_EXT, X_CHUNK_END, X_LEGACY, X_HOP, X_CHUNK_LEN = 0, 1, 2, 3, 4
    local X_BEACON, X_SUMMARY, X_PULL = 5, 6, 7
    local BKT_MOD = 65521
    local function ctlByte(subt) return char(7 * 32 + subt) end
    function W.EncodeControl(subt, body) return ctlByte(subt) .. varintStr(#body) .. body end
    function W.EncodeLegacy(payload) return W.EncodeControl(X_LEGACY, payload) end
    function W.EncodeChunk(msgId, idx, tot, slice, toEnd)
        local h = w16((floor(msgId) % 1024) * 64 + (floor(idx) - 1) * 8 + (floor(tot) - 1))
        if toEnd then return ctlByte(X_CHUNK_END) .. h .. slice end
        return W.EncodeControl(X_CHUNK_LEN, h .. slice)
    end

    local function hex16ToRaw8(hex)
        if type(hex) ~= "string" then return nil end
        if #hex == 8 then return hex end
        if #hex ~= 16 or not find(hex, "^%x+$") then return nil end
        local t = {}
        for i = 1, 15, 2 do
            t[#t + 1] = char(tonumber(sub(hex, i, i + 1), 16))
        end
        return concat(t)
    end

    local function raw8ToHex16(raw)
        if type(raw) ~= "string" or #raw ~= 8 then return nil end
        local b1, b2, b3, b4, b5, b6, b7, b8 = byte(raw, 1, 8)
        return format("%02x%02x%02x%02x%02x%02x%02x%02x", b1, b2, b3, b4, b5, b6, b7, b8)
    end

    local addrHashCache = {}
    function W.AddrHash(name)
        if type(name) ~= "string" or name == "" then return nil end
        local c = addrHashCache[name]
        if c then return c end
        local raw = sub(A.Crypto.SHA256Raw(name), 1, 3)
        if next(addrHashCache) then
            local cnt = 0
            for _ in pairs(addrHashCache) do cnt = cnt + 1; if cnt >= 256 then addrHashCache = {}; break end end
        end
        addrHashCache[name] = raw
        return raw
    end

    function W.SaltKeys(salt) return A.Store.SaltKeys(salt) end
    function W.Mix(hk, k1, k2) return A.Store.Mix(hk, k1, k2) end
    function W.GcsBuild(hks, P, salt) return A.Store.GcsBuild(hks, P, salt) end
    function W.GcsDecode(bitsStr, n, P, salt) return A.Store.GcsDecode(bitsStr, n, P, salt) end
    function W.GcsHas(gcs, hk) return A.Store.GcsHas(gcs, hk) end

    -- Binary BEACON (X_BEACON = 5):
    --   f0 = fmt(3)=0 | hasPub(1) | hasSketch(1) | holdKey(1) | hasFeat(1) | hasParts(1)
    --   f1 = ruleset(3) | region(5)
    --   digest (8 B)
    --   [sketch: count16 (2 B) || bSum[1..8] (16 B) || bCnt[1..8] (8 B, strictly 8-bit each!)]
    --   [pub: 24 B]
    --   [feat: varint (16-bit)]
    --   [parts: pHdr(1 B) || nRealm * (tag 1 B + fp16 2 B) || [restFp 2 B] || [guildDigest + guildParts on GUILD only]]
    function W.EncodeBeacon(b)
        if type(b) ~= "table" then return nil, "args" end
        local digRaw = hex16ToRaw8(b.digest or "0000000000000000")
        if not digRaw then return nil, "digest" end
        local scTag = type(b.scope) == "string" and b.scope or A.ScopeTag()
        local rIdx = RULEIDX[sub(scTag, 1, 1)]
        local reg = tonumber(sub(scTag, 2))
        if rIdx == nil or not reg or reg < 0 or reg > 31 then return nil, "scope" end

        local pubRaw = nil
        if b.pub then
            pubRaw = (#b.pub == 24) and b.pub or UNB64(b.pub)
            if not pubRaw or #pubRaw ~= 24 then return nil, "pub" end
        end

        local count = max(0, floor(tonumber(b.count) or 0))
        local hasSketch = (count > 0) and type(b.bSum) == "table" and type(b.bCnt) == "table"
        local hasFeat = A.Num(b.feat) and b.feat >= 1 and b.feat <= 65535

        local rParts = type(b.parts) == "table" and b.parts or nil
        local rList = rParts and type(rParts.list) == "table" and rParts.list or nil
        local rRest = rParts and A.Num(rParts.restFp) and floor(rParts.restFp) or 0
        local allowGuild = (b.allowGuild == true)
        local gDigRaw = (allowGuild and type(b.guildDigest) == "string" and (b.guildCount or 0) > 0)
            and hex16ToRaw8(b.guildDigest) or nil
        local gCount = gDigRaw and max(1, floor(tonumber(b.guildCount) or 0)) or 0
        local gParts = (allowGuild and gDigRaw and type(b.guildParts) == "table") and b.guildParts or nil
        local gList = gParts and type(gParts.list) == "table" and gParts.list or nil
        local gRest = gParts and A.Num(gParts.restFp) and floor(gParts.restFp) or 0

        local nRealm = rList and min(8, #rList) or 0
        local hasParts = (nRealm > 0) or (rRest > 0) or (gDigRaw ~= nil)

        local f0 = (pubRaw and 16 or 0)
            + (hasSketch and 8 or 0)
            + (b.holdKey and 4 or 0)
            + (hasFeat and 2 or 0)
            + (hasParts and 1 or 0)
        local f1 = rIdx * 32 + reg
        local out = { char(f0, f1), digRaw }

        if hasSketch then
            out[#out + 1] = w16(min(65535, count))
            for i = 1, 8 do
                local sv = (floor(tonumber(b.bSum[i]) or 0)) % BKT_MOD
                out[#out + 1] = w16(sv)
            end
            local cBytes = {}
            for i = 1, 8 do
                -- HARD INVARIANT: 8-bit bucket counts (0..255) so % 256 peel math holds!
                cBytes[i] = char((floor(tonumber(b.bCnt[i]) or 0)) % 256)
            end
            out[#out + 1] = concat(cBytes)
        end

        if pubRaw then out[#out + 1] = pubRaw end
        if hasFeat then out[#out + 1] = varintStr(floor(b.feat)) end

        if hasParts then
            local pHdr = (gDigRaw and 128 or 0) + ((rRest > 0) and 64 or 0) + nRealm
            out[#out + 1] = char(pHdr)
            for i = 1, nRealm do
                local e = rList[i]
                out[#out + 1] = char((floor(tonumber(e.tag) or 0)) % 256) .. w16((floor(tonumber(e.fp) or 0)) % 65536)
            end
            if rRest > 0 then out[#out + 1] = w16(rRest % 65536) end
            if gDigRaw then
                local nGuild = gList and min(8, #gList) or 0
                out[#out + 1] = gDigRaw
                out[#out + 1] = varintStr(min(65535, gCount))
                out[#out + 1] = char(((gRest > 0) and 128 or 0) + nGuild)
                for i = 1, nGuild do
                    local e = gList[i]
                    out[#out + 1] = char((floor(tonumber(e.tag) or 0)) % 256) .. w16((floor(tonumber(e.fp) or 0)) % 65536)
                end
                if gRest > 0 then out[#out + 1] = w16(gRest % 65536) end
            end
        end

        return W.EncodeControl(X_BEACON, concat(out))
    end

    local function decodeBeaconBody(body)
        local r = brNew(body, 1, #body)
        local f0 = brGet(r, 8)
        if floor(f0 / 32) ~= 0 then error("bfmt", 0) end
        local hasPub = floor(f0 / 16) % 2 == 1
        local hasSketch = floor(f0 / 8) % 2 == 1
        local holdKey = floor(f0 / 4) % 2 == 1
        local hasFeat = floor(f0 / 2) % 2 == 1
        local hasParts = f0 % 2 == 1

        local f1 = brGet(r, 8)
        local rCode = W.RULESETS[floor(f1 / 32) + 1]
        local reg = f1 % 32
        if not rCode or reg > 9 then error("bscope", 0) end
        local digHex = raw8ToHex16(brRaw(r, 8))
        if not digHex then error("bdigest", 0) end

        local b = {
            scope = rCode .. tostring(reg),
            ruleset = rCode,
            region = reg,
            digest = digHex,
            holdKey = holdKey,
            count = 0,
            bSum = { 0, 0, 0, 0, 0, 0, 0, 0 },
            bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 },
        }
        if hasSketch then
            b.count = brGet(r, 16)
            for i = 1, 8 do
                local sv = brGet(r, 16)
                if sv >= BKT_MOD then error("bsum", 0) end
                b.bSum[i] = sv
            end
            for i = 1, 8 do
                b.bCnt[i] = brGet(r, 8)
            end
        end
        if hasPub then
            local pubRaw = brRaw(r, 24)
            local pubB64 = B64(pubRaw)
            b.pubRaw = pubRaw
            b.pub = pubB64
            b.kid = keyIdOf(pubB64)
        end
        if hasFeat then
            local fw = brVarint(r)
            if fw < 1 or fw > 65535 then error("bfeat", 0) end
            b.feat = fw
        end
        if hasParts then
            local pHdr = brGet(r, 8)
            local hasGuild = floor(pHdr / 128) % 2 == 1
            local hasRest = floor(pHdr / 64) % 2 == 1
            local nRealm = pHdr % 64
            if nRealm > 8 then error("bparts", 0) end
            local rByTag, rList = {}, {}
            for i = 1, nRealm do
                local tag = brGet(r, 8)
                local fp = brGet(r, 16)
                if rByTag[tag] ~= nil then error("btag", 0) end
                rByTag[tag] = fp
                rList[i] = { tag = tag, fp = fp }
            end
            local restFp = hasRest and brGet(r, 16) or 0
            b.parts = { list = rList, byTag = rByTag, restFp = restFp }
            if hasGuild then
                local gHex = raw8ToHex16(brRaw(r, 8))
                local gCnt = brVarint(r)
                local gHdr = brGet(r, 8)
                local hasGRest = floor(gHdr / 128) % 2 == 1
                local nGuild = gHdr % 128
                if not gHex or gCnt > 65535 or nGuild > 8 then error("bguild", 0) end
                local gByTag, gList = {}, {}
                for i = 1, nGuild do
                    local tag = brGet(r, 8)
                    local fp = brGet(r, 16)
                    if gByTag[tag] ~= nil then error("bgtag", 0) end
                    gByTag[tag] = fp
                    gList[i] = { tag = tag, fp = fp }
                end
                local gRestFp = hasGRest and brGet(r, 16) or 0
                b.guildDigest = gHex
                b.guildCount = gCnt
                b.guildParts = { list = gList, byTag = gByTag, restFp = gRestFp }
            end
        end
        if r.pos <= r.lim then error("btrail", 0) end
        return b
    end

    function W.DecodeBeacon(ctlBytes)
        if type(ctlBytes) ~= "string" or #ctlBytes < 2 then return nil, "size" end
        local r = brNew(ctlBytes, 1, #ctlBytes)
        local ok, res = pcall(function()
            if brGet(r, 3) ~= 7 or brGet(r, 5) ~= X_BEACON then error("tag", 0) end
            local body = brRaw(r, brVarint(r))
            if r.pos <= r.lim then error("trail", 0) end
            return decodeBeaconBody(body)
        end)
        if not ok then return nil, res end
        return res
    end

    -- Binary GCS SUMMARY (X_SUMMARY = 6):
    --   f0 = isA(1) | shardBits(3, 0..4) | hasAddr(1) | isGuild(1) | hasExcl(1) | 0(1)
    --   f1 = shardIdx(4, 0..15) | (P - 6)(4, 0..9 -> P=6..15)
    --   digest (8 B) || salt (2 B) || [if realm: shardSum (2 B) || shardCnt (1 B)] || n (1 B, 0..255)
    --   [if hasAddr: addr 3 B] || [if hasExcl: nExcl(1 B) || tags...] || gcsBits
    function W.EncodeSummary(s)
        if type(s) ~= "table" then return nil, "args" end
        local digRaw = hex16ToRaw8(s.digest or "0000000000000000")
        if not digRaw then return nil, "digest" end
        local sb = floor(tonumber(s.shardBits) or 0)
        local si = floor(tonumber(s.shardIdx) or 0)
        local P = floor(tonumber(s.P) or 6)
        local n = floor(tonumber(s.n) or 0)
        local salt = (floor(tonumber(s.salt) or 0)) % 65536
        if sb < 0 or sb > 4 or si < 0 or si >= POW2[sb] then return nil, "shard" end
        if P < 6 or P > 15 or n < 0 or n > 255 then return nil, "gcs" end
        local isGuild = (s.scope == "guild" and s.allowGuild == true)
        if s.scope == "guild" and not isGuild then return nil, "scope" end
        local addr = (type(s.addr) == "string" and #s.addr == 3) and s.addr or nil

        local exclList = nil
        local exclSrc = type(s.exclParts) == "table" and s.exclParts
            or (type(s.excludeTags) == "table" and s.excludeTags or nil)
        if exclSrc then
            exclList = {}
            for k, v in pairs(exclSrc) do
                if v and type(k) == "number" and k >= 1 and k <= 255 and k % 1 == 0 then
                    local fp = (type(v) == "number") and (floor(v) % 65536) or 0
                    exclList[#exclList + 1] = { tag = k, fp = fp }
                end
            end
            table.sort(exclList, function(a, b) return a.tag < b.tag end)
            while #exclList > 8 do exclList[#exclList] = nil end
            if #exclList == 0 then exclList = nil end
        end

        local bits = type(s.bits) == "string" and s.bits or ""
        if n == 0 then bits = "" end

        local f0 = ((s.kind == "A") and 128 or 0)
            + sb * 16
            + (addr and 8 or 0)
            + (isGuild and 4 or 0)
            + (exclList and 2 or 0)
        local f1 = si * 16 + (P - 6)
        local out = { char(f0, f1), digRaw, w16(salt) }
        if not isGuild then
            out[#out + 1] = w16((floor(tonumber(s.shardSum) or 0)) % BKT_MOD)
            out[#out + 1] = char((floor(tonumber(s.shardCnt) or 0)) % 256)
        end
        out[#out + 1] = char(n)
        if addr then out[#out + 1] = addr end
        if exclList then
            local eb = { char(#exclList) }
            for i = 1, #exclList do
                eb[i + 1] = char(exclList[i].tag) .. w16(exclList[i].fp)
            end
            out[#out + 1] = concat(eb)
        end
        out[#out + 1] = bits
        return W.EncodeControl(X_SUMMARY, concat(out))
    end

    local function decodeSummaryBody(body)
        local r = brNew(body, 1, #body)
        local f0 = brGet(r, 8)
        if f0 % 2 ~= 0 then error("sres", 0) end
        local isA = floor(f0 / 128) % 2 == 1
        local sb = floor(f0 / 16) % 8
        local hasAddr = floor(f0 / 8) % 2 == 1
        local isGuild = floor(f0 / 4) % 2 == 1
        local hasExcl = floor(f0 / 2) % 2 == 1

        local f1 = brGet(r, 8)
        local si = floor(f1 / 16)
        local pCode = f1 % 16
        if sb > 4 or si >= POW2[sb] or pCode > 9 then error("shdr", 0) end
        local P = pCode + 6

        local digHex = raw8ToHex16(brRaw(r, 8))
        if not digHex then error("sdigest", 0) end
        local salt = brGet(r, 16)
        local sSum, sCnt = 0, 0
        if not isGuild then
            sSum = brGet(r, 16)
            if sSum >= BKT_MOD then error("ssum", 0) end
            sCnt = brGet(r, 8)
        end
        local n = brGet(r, 8)
        local addr = hasAddr and brRaw(r, 3) or nil
        local exclTags, exclParts = nil, nil
        if hasExcl then
            local ne = brGet(r, 8)
            if ne < 1 or ne > 8 then error("sexcl", 0) end
            exclTags = {}
            exclParts = {}
            for _ = 1, ne do
                local tg = brGet(r, 8)
                local fp = brGet(r, 16)
                if tg == 0 or exclTags[tg] then error("sexclt", 0) end
                exclTags[tg] = true
                exclParts[tg] = fp
            end
        end
        local remBytes = r.lim - r.pos + 1
        if remBytes < 0 then error("seof", 0) end
        local bits = remBytes > 0 and brRaw(r, remBytes) or ""
        if n == 0 and #bits ~= 0 then error("sempty", 0) end
        local gcs, gErr = A.Store.GcsDecode(bits, n, P, salt)
        if not gcs then error("gcs:" .. tostring(gErr), 0) end

        return {
            kind = isA and "A" or "Q",
            scope = isGuild and "guild" or "realm",
            shardBits = sb,
            shardIdx = si,
            P = P,
            n = n,
            salt = salt,
            digest = digHex,
            shardSum = sSum,
            shardCnt = sCnt,
            addr = addr,
            excludeTags = exclTags,
            exclParts = exclParts,
            bits = bits,
            gcs = gcs,
        }
    end

    function W.DecodeSummary(ctlBytes)
        if type(ctlBytes) ~= "string" or #ctlBytes < 2 then return nil, "size" end
        local r = brNew(ctlBytes, 1, #ctlBytes)
        local ok, res = pcall(function()
            if brGet(r, 3) ~= 7 or brGet(r, 5) ~= X_SUMMARY then error("tag", 0) end
            local body = brRaw(r, brVarint(r))
            if r.pos <= r.lim then error("trail", 0) end
            return decodeSummaryBody(body)
        end)
        if not ok then return nil, res end
        return res
    end

    function W.SummaryHas(s, hk)
        if type(s) ~= "table" or not s.gcs then return false end
        return A.Store.GcsHas(s.gcs, hk)
    end

    -- Binary PULL (X_PULL = 7):
    --   f0 = hasAddr(1) | isGuild(1) | count(6, 1..8)
    --   [if hasAddr: addr 3 B] || count * 4 B raw ID prefixes
    function W.EncodePull(prefixesOrTbl, addrOpt, scopeOpt)
        local prefixes, addr, sc, allowGuild = prefixesOrTbl, addrOpt, scopeOpt, false
        if type(prefixesOrTbl) == "table" and prefixesOrTbl.prefixes then
            prefixes = prefixesOrTbl.prefixes
            addr = prefixesOrTbl.addr
            sc = prefixesOrTbl.scope
            allowGuild = prefixesOrTbl.allowGuild == true
        end
        if type(prefixes) ~= "table" or #prefixes < 1 or #prefixes > 8 then return nil, "count" end
        local isGuild = (sc == "guild" and allowGuild)
        if sc == "guild" and not isGuild then return nil, "scope" end
        local hasAddr = (type(addr) == "string" and #addr == 3)
        local out = { char((hasAddr and 128 or 0) + (isGuild and 64 or 0) + #prefixes) }
        if hasAddr then out[#out + 1] = addr end
        for i = 1, #prefixes do
            local p = prefixes[i]
            if type(p) ~= "string" or #p ~= 4 then return nil, "prefix" end
            out[#out + 1] = p
        end
        return W.EncodeControl(X_PULL, concat(out))
    end

    local function decodePullBody(body)
        local r = brNew(body, 1, #body)
        local f0 = brGet(r, 8)
        local hasAddr = floor(f0 / 128) % 2 == 1
        local isGuild = floor(f0 / 64) % 2 == 1
        local cnt = f0 % 64
        if cnt < 1 or cnt > 8 then error("pcnt", 0) end
        local addr = hasAddr and brRaw(r, 3) or nil
        local prefixes = {}
        for i = 1, cnt do
            prefixes[i] = brRaw(r, 4)
        end
        if r.pos <= r.lim then error("ptrail", 0) end
        return {
            scope = isGuild and "guild" or "realm",
            addr = addr,
            prefixes = prefixes,
        }
    end

    function W.DecodePull(ctlBytes)
        if type(ctlBytes) ~= "string" or #ctlBytes < 2 then return nil, "size" end
        local r = brNew(ctlBytes, 1, #ctlBytes)
        local ok, res = pcall(function()
            if brGet(r, 3) ~= 7 or brGet(r, 5) ~= X_PULL then error("tag", 0) end
            local body = brRaw(r, brVarint(r))
            if r.pos <= r.lim then error("trail", 0) end
            return decodePullBody(body)
        end)
        if not ok then return nil, res end
        return res
    end

    function W.EncodeEphemeralV2(line)
        if type(line) ~= "string" or sub(line, 1, 2) ~= "X\t" then return nil end
        local verS, rScope, scChar, seqS, rest = string.match(line, "^X\t(%d+)(%u%d)\t([gpfr])\t([%w_%-]+)\t(.+)$")
        if verS ~= tostring(A.VERSION) or not rScope or not scChar or not seqS or not rest then return nil end
        local rIdx = RULEIDX[sub(rScope, 1, 1)]
        local reg = tonumber(sub(rScope, 2, 2))
        local scIdx = EPHEM_CODE_SCOPE[scChar]
        local seqN = A.DecodeInt(seqS)
        if rIdx == nil or reg == nil or scIdx == nil or not seqN or seqN >= 262144 or A.EncodeInt(seqN) ~= seqS then return nil end
        local body = char(rIdx * 32 + reg) .. varintStr(seqN) .. rest
        return char(5 * 32 + 0 * 4 + scIdx) .. varintStr(#body) .. body
    end

    local function decodeEphemBody(scIdx, body)
        if #body < 3 then return nil end
        local f1 = byte(body, 1)
        local rCode = W.RULESETS[floor(f1 / 32) + 1]
        local reg = f1 % 32
        local scChar = EPHEM_SCOPE_CHAR[scIdx]
        if not rCode or reg > 9 or not scChar then return nil end
        local r = brNew(body, 2, #body)
        local ok, seqN = pcall(brVarint, r)
        if not ok or seqN >= 262144 or r.pos > #body then return nil end
        local rest = sub(body, r.pos)
        if rest == "" then return nil end
        return "X\t" .. tostring(A.VERSION) .. rCode .. tostring(reg) .. "\t" .. scChar .. "\t" .. A.EncodeInt(seqN) .. "\t" .. rest
    end

    -- Frame bundle decoder: enforces MAX_ENTRIES = 128 and clears pendingExt on EVERY item in the bundle.
    function W.DecodeRaw(raw, ctx)
        if type(raw) ~= "string" then return nil, "type" end
        if type(ctx) ~= "table" then ctx = {} end
        local st = W.NewFrameState()
        local out = {}
        local r = brNew(raw, 1, #raw)
        local pendingExt = nil
        while r.pos <= r.lim do
            if #out >= W.MAX_ENTRIES then return out, "entries" end
            local extForThis = pendingExt
            pendingExt = nil -- HARD INVARIANT: pendingExt is cleared unconditionally on EVERY item!
            local okp, err = pcall(function()
                local k = brGet(r, 3)
                if k <= 4 then
                    local it = decodeItem(r, ctx, st, k)
                    if extForThis ~= nil then
                        if it.sigv == 2 then it.invalid = "ext on v2T" else it.ext = extForThis end
                    end
                    stPush(st, it)
                    out[#out + 1] = { t = "item", it = it }
                elseif k == 7 then
                    local subt = brGet(r, 5)
                    if subt == X_CHUNK_END then
                        local h = brGet(r, 16)
                        local slice = brRaw(r, r.lim - r.pos + 1)
                        if #slice == 0 then error("chunk", 0) end
                        out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = slice }
                    else
                        local bodyLen = brVarint(r)
                        local body = brRaw(r, bodyLen)
                        if subt == X_EXT then
                            if extForThis ~= nil then error("ext", 0) end
                            pendingExt = body
                        elseif subt == X_LEGACY then
                            if #body == 0 or #body > W.TEXT_CAP + 256 or find(body, NUL, 1, true) then error("legacy", 0) end
                            out[#out + 1] = { t = "legacy", payload = body }
                        elseif subt == X_CHUNK_LEN then
                            if #body < 3 then error("chunk", 0) end
                            local h = byte(body, 1) * 256 + byte(body, 2)
                            out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = sub(body, 3) }
                        elseif subt == X_BEACON then
                            local okB, bObj = pcall(decodeBeaconBody, body)
                            if okB and bObj then out[#out + 1] = { t = "beacon", b = bObj } end
                        elseif subt == X_SUMMARY then
                            local okS, sObj = pcall(decodeSummaryBody, body)
                            if okS and sObj then out[#out + 1] = { t = "summary", s = sObj } end
                        elseif subt == X_PULL then
                            local okP, pObj = pcall(decodePullBody, body)
                            if okP and pObj then out[#out + 1] = { t = "pull", p = pObj } end
                        else
                            out[#out + 1] = { t = "skip", sub = subt, len = #body }
                        end
                    end
                elseif k == 5 then
                    local clsByte = brGet(r, 5)
                    local cls = floor(clsByte / 4)
                    local scIdx = clsByte % 4
                    local body = brRaw(r, brVarint(r))
                    if cls == 0 then
                        local eLine = decodeEphemBody(scIdx, body)
                        if eLine then
                            out[#out + 1] = { t = "ephem", payload = eLine, scope = CODE_SCOPE[scIdx] }
                        else
                            out[#out + 1] = { t = "skip", kind = k, cls = clsByte, len = #body }
                        end
                    else
                        out[#out + 1] = { t = "skip", kind = k, cls = clsByte, len = #body }
                    end
                else
                    local cls = brGet(r, 5)
                    local n = brVarint(r)
                    brRaw(r, n)
                    out[#out + 1] = { t = "skip", kind = k, cls = cls, len = n }
                end
            end)
            if not okp then return out, err end
        end
        return out
    end

    -- Top-level safe dissector: returns { v1 = true } for v1 frames, entries for v2 frames, or nil + reason. Never raises.
    function W.DecodeFrame(frame, ctx)
        if type(frame) ~= "string" or #frame == 0 or #frame > (W.MAX_FRAME or 250) then return nil, "size" end
        local raw, why = W.Unmask(frame)
        if not raw then
            if why == "v1" then return { v1 = true } end
            return nil, why
        end
        local ok, ents, err = pcall(W.DecodeRaw, raw, ctx)
        if not ok then return nil, "internal:" .. tostring(ents) end
        return ents, err
    end

    -- Lossless v1 <-> v2T envelope transcoding
    local function splitTabs(s)
        local t, pos = {}, 1
        while true do
            local i = find(s, "\t", pos, true)
            if not i then t[#t + 1] = sub(s, pos); return t end
            t[#t + 1] = sub(s, pos, i - 1)
            pos = i + 1
        end
    end

    function W.ToV1(it, wallAt)
        if type(it) ~= "table" or it.invalid then return nil end
        local ts = it.ts
        if ts == nil and wallAt and it._tsMode ~= nil then
            ts = resolveTsFromBase(it._tsMode, it._tsRaw, it._tsDelta, wallAt)
        end
        if type(ts) ~= "number" then return nil end
        ts = floor(ts)
        local pubB64 = B64(it.pub or "")
        local sigB64 = B64((it.e16 or "") .. (it.s or ""))
        local kid = (#(it.pub or "") == 24) and keyIdOf(pubB64) or nil
        local sc = it.scope or "realm"
        local wire, pow
        if it.kind == "P" then
            pow = it.pow or "A"
            wire = concat({ it.app, it.board, it.title, it.body, it.tags or "" }, "\t")
            if sc ~= "realm" then wire = wire .. "\ts=" .. sc end
        elseif it.kind == "R" then
            pow = it.pow or "A"
            wire = concat({ it.app, B64(it.root), B64(it.parent), it.body }, "\t")
            if sc ~= "realm" then wire = wire .. "\ts=" .. sc end
        elseif it.kind == "V" then
            pow = "A"
            local iv = floor(it.val == 0 and 0 or it.val)
            wire = B64(it.target) .. "\t" .. tostring(iv)
            if sc ~= "realm" then wire = wire .. "\ts=" .. sc end
            if it.appSigned and it.app then wire = wire .. "\ta=" .. it.app end
        elseif it.kind == "D" then
            pow = "A"
            wire = B64(it.target)
            if sc ~= "realm" then wire = wire .. "\ts=" .. sc end
            if it.appSigned and it.app then wire = wire .. "\ta=" .. it.app end
        else
            return nil
        end
        local maxCap = min(W.TEXT_CAP or 1400, (A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400, 1400)
        if #wire > maxCap then return nil end
        return {
            kind = it.kind,
            scope = sc,
            app = it.app,
            author = it.author,
            kid = kid,
            pub = pubB64,
            ts = ts,
            pow = pow,
            sig = sigB64,
            wire = wire,
        }
    end

    function W.FromV1(env, appHint)
        if type(env) == "string" then env = W.DecodeEnvelope(env) end
        if type(env) ~= "table" then return nil end
        local pubB64 = env.pub
        if not pubB64 and A.Store and env.author and env.kid then
            local c = A.Store.GetCert(env.author, env.kid)
            pubB64 = c and c.pub
        end
        local pub = UNB64(pubB64 or "")
        local sig = UNB64(env.sig or "")
        if not pub or #pub ~= 24 or B64(pub) ~= pubB64 or not sig or #sig ~= 32 or B64(sig) ~= env.sig then return nil end
        if type(env.ts) ~= "number" or env.ts < 0 or env.ts >= POW2[32] or env.ts % 1 ~= 0 then return nil end
        if type(env.author) ~= "string" or env.author == "" or #env.author > ((A.LIMITS and A.LIMITS.MAX_AUTHOR_LEN) or 48) then return nil end
        if A.NormalizeAuthor(env.author) ~= env.author then return nil end
        if type(env.wire) ~= "string" or #env.wire > (W.TEXT_CAP or 1400) then return nil end

        local it = {
            kind = env.kind,
            sigv = 2,
            author = env.author,
            ts = floor(env.ts),
            pow = env.pow or "A",
            pub = pub,
            e16 = sub(sig, 1, 16),
            s = sub(sig, 17, 32),
            scope = "realm",
        }
        local f = splitTabs(env.wire)
        local function parseTrailingV2(startIdx, allowApp)
            local sc, wApp = "realm", nil
            for idxF = startIdx, #f do
                local fld = f[idxF]
                if sub(fld, 1, 2) == "s=" then
                    local v = sub(fld, 3)
                    if sc ~= "realm" or v == "realm" or not (A.VALID_SCOPES and A.VALID_SCOPES[v]) then return nil end
                    sc = v
                elseif allowApp and sub(fld, 1, 2) == "a=" then
                    local v = cleanAppSlug(sub(fld, 3))
                    if not v or wApp ~= nil then return nil end
                    wApp = v
                else
                    return nil
                end
            end
            return sc, wApp
        end

        if env.kind == "P" then
            if #f < 5 or #f > 6 then return nil end
            local sc = parseTrailingV2(6, false)
            if not sc then return nil end
            local app = cleanAppSlug(f[1])
            local maxBd = (A.LIMITS and A.LIMITS.MAX_BOARD_LEN) or 20
            local bd = f[2]
            if not app or bd == "" or #bd > maxBd or A.SanitizeSlug(bd, maxBd) ~= bd then return nil end
            if #f[3] > W.TITLE_CAP or (#f[3] + #f[4]) > W.TEXT_CAP or #f[5] > W.TAGS_CAP then return nil end
            it.app, it.board, it.title, it.body, it.tags, it.scope = app, bd, f[3], f[4], f[5], sc
        elseif env.kind == "R" then
            if #f < 4 or #f > 5 then return nil end
            local sc = parseTrailingV2(5, false)
            if not sc then return nil end
            local app = cleanAppSlug(f[1])
            local root, parent = idToRaw(f[2]), idToRaw(f[3])
            if not (app and root and parent) or #f[4] > W.TEXT_CAP then return nil end
            it.app, it.root, it.parent, it.body, it.scope = app, root, parent, f[4], sc
        elseif env.kind == "V" then
            if #f < 2 or #f > 4 then return nil end
            if it.pow ~= "A" then return nil end
            local target = idToRaw(f[1])
            local val = ({ ["0"] = 0, ["1"] = 1, ["-1"] = -1 })[f[2]]
            if not target or val == nil then return nil end
            local sc, wApp = parseTrailingV2(3, true)
            if not sc then return nil end
            it.target, it.val, it.scope, it.pow = target, val, sc, nil
            if wApp then
                it.app, it.appSigned = wApp, true
            else
                local hint = cleanAppSlug(appHint) or cleanAppSlug(env.app)
                    or (A.Store and A.Store.EnvApp and cleanAppSlug(A.Store.EnvApp(env))) or nil
                it.app, it.appSigned = hint, false
            end
        elseif env.kind == "D" then
            if #f < 1 or #f > 3 then return nil end
            if it.pow ~= "A" then return nil end
            local target = idToRaw(f[1])
            if not target then return nil end
            local sc, wApp = parseTrailingV2(2, true)
            if not sc then return nil end
            it.target, it.scope, it.pow = target, sc, nil
            if wApp then
                it.app, it.appSigned = wApp, true
            else
                local hint = cleanAppSlug(appHint) or cleanAppSlug(env.app)
                    or (A.Store and A.Store.EnvApp and cleanAppSlug(A.Store.EnvApp(env))) or nil
                it.app, it.appSigned = hint, false
            end
        else
            return nil
        end

        -- Exactness bijection guard: guarantee byte-identical canonical reconstruction before accepting as v2T
        local expScope = env.scope or (A.Store and A.Store.EnvScope and A.Store.EnvScope(env)) or it.scope
        local check = W.ToV1(it)
        if not check or check.wire ~= env.wire or check.pub ~= pubB64 or check.sig ~= env.sig
            or (check.pow or "A") ~= (env.pow or "A") or check.scope ~= expScope then
            return nil
        end
        return it
    end

    -- Split a single encoded v2 item > MAX_RAW (or 249 B nomask) into CHUNK frames + tail info
    local function splitV2ItemBytes(bytes, maxFrame)
        v2.msgSeq = (v2.msgSeq + 1) % 1024
        local mid = v2.msgSeq
        local fLim = min(maxFrame or W.MAX_FRAME or 250, W.MAX_FRAME or 250, 250)
        local sliceCap = max(8, min(W.V2_SLICE or 246, fLim - 4))
        local maxCh = W.MAX_CHUNKS or 8
        local tot = max(2, floor((#bytes + sliceCap - 1) / sliceCap))
        while tot <= maxCh do
            local pos, out, okAll = 1, {}, true
            for i = 1, tot - 1 do
                local s = sub(bytes, pos, pos + sliceCap - 1)
                if #s == 0 then okAll = false; break end
                local f = W.Mask(W.EncodeChunk(mid, i, tot, s, true))
                if not f or #f > fLim then
                    s = sub(bytes, pos, pos + sliceCap - 2)
                    f = (#s > 0) and W.Mask(W.EncodeChunk(mid, i, tot, s, true)) or nil
                    if not f or #f > fLim then okAll = false; break end
                end
                out[#out + 1] = f
                pos = pos + #s
            end
            local tailSlice = sub(bytes, pos)
            if okAll and #tailSlice > 0 and #tailSlice <= sliceCap - 2 then
                local tailEndRaw = W.EncodeChunk(mid, tot, tot, tailSlice, true)
                local tailEndFrame = W.Mask(tailEndRaw)
                if tailEndFrame and #tailEndFrame <= fLim then
                    out[#out + 1] = tailEndFrame
                    return out, { mid = mid, idx = tot, tot = tot, slice = tailSlice, endRaw = tailEndRaw }
                end
            end
            tot = tot + 1
        end
        return nil, "payload exceeds max chunks"
    end
    v2.splitV2ItemBytes = splitV2ItemBytes

    -- Standalone multi-item bundle packer (compatible with prototype W2.Pack + hardened <= 248 B mask rule)
    function W.Pack(parts, ctx0, opts)
        opts = opts or {}
        ctx0 = ctx0 or {}
        local window = opts.window or 1e18
        local stats = opts.stats or {}
        local frames, meta = {}, {}
        local ctx = { sender = ctx0.sender, text = ctx0.text, now = ctx0.now or A.Now() }
        local cur
        local function newCur() cur = { bytes = {}, len = 0, members = {}, tail = nil, tailM = nil, st = W.NewFrameState() } end
        local function encodePart(p, st)
            if p.it then return W.EncodeItem(p.it, ctx, st) end
            if type(p.ctl) == "string" and #p.ctl > 0 then return p.ctl end
            if p.ephem then return W.EncodeEphemeralV2(p.ephem) or W.EncodeLegacy(p.ephem) end
            if type(p.legacy) == "string" then return W.EncodeLegacy(p.legacy) end
            return nil, "part"
        end
        local function add(p, b, role)
            cur.bytes[#cur.bytes + 1] = b
            cur.len = cur.len + #b
            cur.members[#cur.members + 1] = { p = p, n = #b, role = role or "item" }
            if p.it and role ~= "tail" then stPush(cur.st, p.it) end
        end
        local function emit(raw, members)
            local f, why = W.Mask(raw)
            if not f then return nil, why end
            frames[#frames + 1] = f
            meta[#meta + 1] = members
            return true
        end
        local function flushCur()
            if cur.len == 0 then return true end
            local function rawAndMembers()
                local m = {}
                for idxM = 1, #cur.members do m[idxM] = cur.members[idxM] end
                if cur.tailM then m[#m + 1] = cur.tailM end
                return concat(cur.bytes) .. (cur.tail or ""), m
            end
            local raw, m = rawAndMembers()
            if emit(raw, m) then return true end
            stats.maskSplit = (stats.maskSplit or 0) + 1
            if cur.tail then
                local savedTailM = cur.tailM
                local savedTailRaw = cur.tail
                cur.len = cur.len - #savedTailRaw
                cur.tail, cur.tailM = nil, nil
                raw, m = rawAndMembers()
                if cur.len > 0 and emit(raw, m) then
                    newCur()
                    cur.tail = savedTailRaw
                    cur.tailM = savedTailM
                    cur.len = #savedTailRaw
                    raw, m = rawAndMembers()
                    emit(raw, m)
                    return true
                end
            end
            local last = remove(cur.members)
            local lastB = remove(cur.bytes)
            cur.len = cur.len - #lastB
            raw, m = rawAndMembers()
            if not emit(raw, m) then return nil, "nomask" end
            return false, last.p
        end
        local function placeTail(p, tInfo)
            local asEnd = tInfo.endRaw
            if not cur.tail and cur.len + #asEnd <= W.MAX_RAW then
                cur.tail = asEnd
                cur.tailM = { p = p, n = #asEnd, role = "tail" }
                cur.len = cur.len + #asEnd
                return true
            end
            local asLen = W.EncodeChunk(tInfo.mid, tInfo.idx, tInfo.tot, tInfo.slice, false)
            if cur.len + #asLen <= W.MAX_RAW then
                add(p, asLen, "tail")
                return true
            end
            return false
        end

        local queue, used = {}, {}
        for idxP = 1, #parts do queue[idxP] = parts[idxP] end
        local i = 1
        while i <= #queue do
            if not used[i] then
                used[i] = true
                local head = queue[i]
                ctx.now = head.now or ctx0.now or A.Now()
                newCur()
                local b, err = encodePart(head, cur.st)
                if not b then return nil, err end
                if #b < W.MAX_RAW or (#b == W.MAX_RAW and W.Mask(b)) then
                    add(head, b)
                else
                    local chFrames, tInfo = splitV2ItemBytes(b)
                    if not chFrames then return nil, tInfo end
                    for cIdx = 1, #chFrames - 1 do
                        frames[#frames + 1] = chFrames[cIdx]
                        meta[#meta + 1] = { { p = head, n = #chFrames[cIdx] - 4, role = "chunk" } }
                    end
                    if not placeTail(head, tInfo) then return nil, "tail" end
                end
                for j = i + 1, #queue do
                    local q = queue[j]
                    if (q.t or 0) > (head.t or 0) + window then break end
                    if not used[j] and cur.len < W.MAX_RAW - 1 then
                        local snapLen, snapPrev, snapApp = #cur.st.ids, cur.st.prev, cur.st.prevApp
                        local bq = encodePart(q, cur.st)
                        if bq and cur.len + #bq <= W.MAX_RAW then
                            add(q, bq)
                            used[j] = true
                            q._slot = j
                        else
                            while #cur.st.ids > snapLen do cur.st.ids[#cur.st.ids] = nil end
                            cur.st.prev, cur.st.prevApp = snapPrev, snapApp
                        end
                    end
                end
                local ok, back = flushCur()
                if ok == nil then return nil, back end
                if not ok and back and back._slot then used[back._slot] = false end
            end
            i = i + 1
            if i > #queue then
                for j = 1, #queue do
                    if not used[j] then i = j; break end
                end
            end
        end
        return frames, meta
    end

    -- Chunk reassembler with 45 s TTL, <= 3 concurrent open per sender, and <= MAX_CHUNKS slices
    function W.NewReassembly()
        return { _items = {} }
    end
    v2.reassembly = W.NewReassembly()

    local function pruneReTable(re, now)
        local items = re and re._items
        if not items then return end
        local ttl = W.REASSEMBLY_TTL or 45
        for k, entry in pairs(items) do
            if now - entry.at > ttl then items[k] = nil end
        end
    end
    v2.pruneReTable = pruneReTable

    function W.Feed(re, senderKey, ch, now, wallAt)
        if type(re) == "string" then
            return W.ReceiveFrame(re, senderKey, ch, now)
        end
        if type(re) ~= "table" or type(senderKey) ~= "string" or senderKey == "" or type(ch) ~= "table" then
            return nil, "chunk"
        end
        local mNow = A.Num(now) or A.MonoTime()
        local wNow = A.Num(wallAt) or A.Now()
        local idx, tot, mid, slice = ch.idx, ch.tot, ch.msgId, ch.slice
        if type(idx) ~= "number" or type(tot) ~= "number" or type(mid) ~= "number" or type(slice) ~= "string" then
            return nil, "chunk"
        end
        idx, tot, mid = floor(idx), floor(tot), floor(mid)
        if idx < 1 or idx > tot or tot < 2 or tot > W.MAX_CHUNKS or #slice == 0 or #slice > W.MAX_RAW then
            return nil, "chunk"
        end
        if not re._items then re._items = {} end
        local items = re._items
        local ttl = W.REASSEMBLY_TTL or 45
        local sPrefix = senderKey .. "\0"
        local openForSender = 0
        for k, entry in pairs(items) do
            if mNow - entry.at > ttl then
                items[k] = nil
            elseif sub(k, 1, #sPrefix) == sPrefix then
                openForSender = openForSender + 1
            end
        end
        local key = sPrefix .. tostring(mid) .. ":" .. tostring(tot)
        local r = items[key]
        if not r then
            if openForSender >= 3 then return nil, "open" end
            r = { tot = tot, got = 0, parts = {}, at = mNow, wallAt = wNow }
            items[key] = r
        end
        if not r.parts[idx] then
            r.parts[idx] = slice
            r.got = r.got + 1
            r.at = mNow
        end
        if r.got == r.tot then
            items[key] = nil
            local assembled = concat(r.parts)
            if #assembled > W.MAX_CHUNKS * W.MAX_RAW then return nil, "size" end
            return assembled, r.wallAt
        end
        return nil
    end

    local function isPreMaskedV2(entry)
        if not entry or entry.v2Ctl then return false end
        local p = entry.rawPayload or (entry.frames and entry.frames[1]) or ""
        if #p < 2 or #p > (W.MAX_FRAME or 250) or find(p, NUL, 1, true) then return false end
        local fb = byte(p, 1)
        return fb >= 128 or fb == W.FRAME_ESC
    end
    v2.isPreMaskedV2 = isPreMaskedV2

    -- Encode a queued Wire entry as v2 item bytes at send time (Flush)
    local function encodeQueuedEntryV2(entry, ctx, st)
        if entry.v2Ctl then
            local p = entry.rawPayload or (entry.frames and entry.frames[1]) or ""
            return p ~= "" and p or nil, nil
        end
        if type(entry.v2Builder) == "function" then
            local ctlBytes = entry.v2Builder(ctx)
            if type(ctlBytes) == "string" and #ctlBytes > 0 then
                return ctlBytes, nil
            end
        end
        if type(entry.v1Builder) == "function" and not entry.v1Materialized then
            local v1p = entry.v1Builder()
            entry.v1Materialized = true
            if type(v1p) == "string" and v1p ~= "" then
                entry.rawPayload = v1p
                entry.frames = { v1p }
            end
        end
        local p = entry.rawPayload or (entry.frames and entry.frames[1]) or ""
        if p == "" then return nil end
        if isPreMaskedV2(entry) then return nil end
        local pfx2 = sub(p, 1, 2)
        if v2.ctlEncoder and (pfx2 == "B\t" or pfx2 == "S\t" or pfx2 == "G\t" or pfx2 == "W\t") then
            local ctlBytes = v2.ctlEncoder(p, entry, ctx)
            if type(ctlBytes) == "string" and #ctlBytes > 0 then
                return ctlBytes, nil
            end
        end
        if pfx2 == "E\t" then
            local it = W.FromV1(p, entry.app)
            if it then
                local b = W.EncodeItem(it, ctx, st)
                if b then return b, it end
            end
            return W.EncodeLegacy(p), nil
        end
        if sub(p, 1, 2) == "X\t" then
            local eb = W.EncodeEphemeralV2(p)
            if eb then return eb, nil end
        end
        return W.EncodeLegacy(p), nil
    end
    v2.encodeQueuedEntryV2 = encodeQueuedEntryV2
    v2.stPush = stPush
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

function W.FrameCount(payload, chatType, target)
    if type(payload) ~= "string" or payload == "" then return 0 end
    local limit = (chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
    local useV2, v2Choice = W.IsV2Dest(chatType, target)
    if useV2 then
        local v2Lim = min(limit, W.MAX_FRAME or 250, 250)
        local rawMax = min(W.MAX_RAW or 249, v2Lim - 1)
        local slice = max(8, min(W.V2_SLICE or 246, v2Lim - 4))
        local byteLen = #payload
        if sub(payload, 1, 2) == "E\t" then
            local it = W.FromV1(payload)
            if it then
                local useAz = (W.FEAT_AZTEXT == true or A.FEAT_AZTEXT == true)
                local txt = (useAz and v2Choice and v2Choice.text and W.TextModels[v2Choice.text])
                    and { id = v2Choice.text, M = W.TextModels[v2Choice.text] } or nil
                local b = W.EncodeItem(it, { now = A.Now(), sender = (chatType ~= "BNET") and A.PlayerFullName() or nil, text = txt }, W.NewFrameState())
                if b then byteLen = #b end
            end
        end
        if byteLen <= rawMax then return 1 end
        return floor((byteLen + slice - 1) / slice)
    end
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
                old.rawPayload = payload
                old.v2Ready, old.v2Chunked, old.v2Tail, old.v1Materialized = nil, nil, nil, nil
                old.v2Ctl = (m and m.v2Ctl == true) or nil
                old.v2Builder = (m and type(m.v2Builder) == "function") and m.v2Builder or nil
                old.v1Builder = (m and type(m.v1Builder) == "function") and m.v1Builder or nil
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
                    old.rawPayload = payload
                    old.v2Ready, old.v2Chunked, old.v2Tail, old.v1Materialized = nil, nil, nil, nil
                    old.v2Ctl = (m and m.v2Ctl == true) or nil
                    old.v2Builder = (m and type(m.v2Builder) == "function") and m.v2Builder or nil
                    old.v1Builder = (m and type(m.v1Builder) == "function") and m.v1Builder or nil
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
        frames = frames, rawPayload = payload, idx = 1, chatType = chatType, target = target, key = key, dedupKey = dedupKey,
        at = now, serve = serve, ts = mTs, sig = mSig, wire = mWire, priority = pri, seq = drr.seq,
        v2Ctl = (m and m.v2Ctl == true) or nil,
        v2Builder = (m and type(m.v2Builder) == "function") and m.v2Builder or nil,
        v1Builder = (m and type(m.v1Builder) == "function") and m.v1Builder or nil,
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

local function materializeV1Entry(it, limit)
    if it and type(it.v1Builder) == "function" and not it.v1Materialized then
        local v1p = it.v1Builder()
        it.v1Materialized = true
        if type(v1p) == "string" and #v1p > 0 then
            local fr = splitFrames(v1p, limit)
            if fr then
                it.frames = fr
                it.rawPayload = v1p
            end
        end
    end
end

local function collectPacked(head, headFrame, limit)
    local total = 3 + #tostring(#headFrame) + #headFrame
    local packed = nil
    local function tryAdd(arr)
        for k = 1, min(#arr, 128) do
            local it = arr[k]
            if it ~= head and it.idx == 1 and it.chatType == head.chatType and it.target == head.target then
                materializeV1Entry(it, limit)
                if #it.frames == 1 then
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

local function collectV2Packed(head, headBytesRaw, headItem, st, ctx, maxTotalFrame)
    local curRawLen = #headBytesRaw
    local rawCap = min(W.MAX_RAW or 249, maxTotalFrame - 1)
    if curRawLen >= rawCap then return nil, nil end
    if headItem then v2.stPush(st, headItem) end
    if head._lane == "CONTROL" then return nil, nil end
    local packed = {}
    local function tryAddV2(arr)
        for k = 1, min(#arr, 128) do
            local it = arr[k]
            if it ~= head and it.idx == 1 and not it.v2Chunked and not v2.isPreMaskedV2(it) and it.chatType == head.chatType and it.target == head.target then
                if curRawLen < rawCap then
                    local snapLen, snapPrev, snapApp = #st.ids, st.prev, st.prevApp
                    local bCand, candItem = v2.encodeQueuedEntryV2(it, ctx, st)
                    if bCand and (curRawLen + #bCand <= rawCap) then
                        curRawLen = curRawLen + #bCand
                        if candItem then v2.stPush(st, candItem) end
                        packed[#packed + 1] = { entry = it, bytes = bCand, len = #bCand }
                    else
                        while #st.ids > snapLen do st.ids[#st.ids] = nil end
                        st.prev, st.prevApp = snapPrev, snapApp
                    end
                end
            end
        end
    end
    local function tryAddAppsV2(skipCh)
        for pass = 1, 2 do
            local wantForeign = (pass == 2)
            for i = 1, #drr.appOrder do
                local ch = drr.apps[drr.appOrder[i]]
                if ch and ch ~= skipCh and (ch.isForeign == wantForeign) then
                    tryAddV2(ch.intQ)
                    for j = 1, #ch.slugOrder do
                        local sl = ch.slugs[ch.slugOrder[j]]
                        if sl then
                            for k = 1, #sl.fromOrder do
                                local fr = sl.byFrom[sl.fromOrder[k]]
                                if fr then tryAddV2(fr.items) end
                            end
                        end
                    end
                end
            end
        end
    end
    local headCh = head._child
    if headCh then
        tryAddV2(headCh.intQ)
        for j = 1, #headCh.slugOrder do
            local sl = headCh.slugs[headCh.slugOrder[j]]
            if sl then
                for k = 1, #sl.fromOrder do
                    local fr = sl.byFrom[sl.fromOrder[k]]
                    if fr then tryAddV2(fr.items) end
                end
            end
        end
    end
    tryAddAppsV2(headCh)
    if head.chatType ~= "BNET" then
        for p = W.PRI_HIGH, W.PRI_LOW do tryAddV2(drr.ctl[p]) end
    end
    while #packed > 0 do
        local parts = { headBytesRaw }
        for i = 1, #packed do parts[i + 1] = packed[i].bytes end
        local candFrame = W.Mask(concat(parts))
        if candFrame and #candFrame <= maxTotalFrame then
            return packed, candFrame
        end
        remove(packed)
    end
    return nil, nil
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
            local rawCtlLen = #ctlHead.frames[ctlHead.idx]
            if ctlHead.idx == 1 and W.IsV2Dest(ctlHead.chatType, ctlHead.target) then
                local pfx2 = sub(ctlHead.frames[1] or "", 1, 2)
                if pfx2 == "B\t" or pfx2 == "S\t" or pfx2 == "G\t" or pfx2 == "W\t" then
                    rawCtlLen = min(rawCtlLen, 64)
                end
            end
            local ctlBytes = rawCtlLen + W.MSG_OVERHEAD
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
            local limit = (head.chatType == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME
            local useV2, v2Choice = W.IsV2Dest(head.chatType, head.target)
            local headPartLen = nil
            local frameText = nil
            local packed = nil
            local packedIsV2 = false
            local pendingChFrames, pendingTail = nil, nil

            if not head.v2Chunked and (not useV2 or head.idx > 1) then
                if head.idx == 1 then materializeV1Entry(head, limit) end
                local headFrame = head.frames[head.idx]
                if bucket.tokens < #headFrame + W.MSG_OVERHEAD then
                    rollbackPick(pick)
                    return
                end
                frameText = headFrame
                headPartLen = #headFrame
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
            else
                local v2Lim = min(limit, W.MAX_FRAME or 250, 250)
                local v2Ctx = {
                    now = A.Now(),
                    sender = (head.chatType ~= "BNET") and A.PlayerFullName() or nil,
                    choice = v2Choice,
                    chatType = head.chatType,
                    target = head.target,
                    text = ((W.FEAT_AZTEXT == true or A.FEAT_AZTEXT == true) and v2Choice and v2Choice.text and W.TextModels[v2Choice.text])
                        and { id = v2Choice.text, M = W.TextModels[v2Choice.text] } or nil,
                }
                if head.idx == 1 and not head.v2Ready then
                    if v2.isPreMaskedV2(head) then
                        local pm = head.rawPayload or (head.frames and head.frames[1]) or ""
                        if #pm == 0 or #pm > v2Lim then
                            rollbackPick(pick)
                            removeEntry(head, pick.arrIdx)
                            head = nil
                        elseif bucket.tokens < #pm + W.MSG_OVERHEAD then
                            rollbackPick(pick)
                            return
                        else
                            frameText = pm
                            headPartLen = max(1, #pm - 1)
                        end
                    else
                        local st = W.NewFrameState()
                        local headRaw, headIt = v2.encodeQueuedEntryV2(head, v2Ctx, st)
                        if not headRaw then
                            rollbackPick(pick)
                            removeEntry(head, pick.arrIdx)
                            head = nil
                        else
                            local singleMasked = (#headRaw <= W.MAX_RAW) and W.Mask(headRaw) or nil
                            if singleMasked and #singleMasked <= v2Lim then
                                if bucket.tokens < #singleMasked + W.MSG_OVERHEAD then
                                    rollbackPick(pick)
                                    return
                                end
                                frameText = singleMasked
                                headPartLen = #headRaw
                                local maxTotal = min(v2Lim, floor(bucket.tokens - W.MSG_OVERHEAD))
                                if W.PACK and maxTotal > #singleMasked then
                                    local v2Pack, v2Frame = collectV2Packed(head, headRaw, headIt, st, v2Ctx, maxTotal)
                                    if v2Pack and v2Frame then
                                        packed = v2Pack
                                        packedIsV2 = true
                                        frameText = v2Frame
                                    end
                                end
                            else
                                local chFrames, tInfo = v2.splitV2ItemBytes(headRaw, v2Lim)
                                if not chFrames then
                                    rollbackPick(pick)
                                    removeEntry(head, pick.arrIdx)
                                    head = nil
                                else
                                    local c1 = chFrames[1]
                                    if bucket.tokens < #c1 + W.MSG_OVERHEAD then
                                        rollbackPick(pick)
                                        return
                                    end
                                    pendingChFrames, pendingTail = chFrames, tInfo
                                    frameText = c1
                                    headPartLen = max(1, #c1 - 1)
                                end
                            end
                        end
                    end
                elseif head and head.v2Chunked then
                    local headFrame = head.frames[head.idx]
                    if bucket.tokens < #headFrame + W.MSG_OVERHEAD then
                        rollbackPick(pick)
                        return
                    end
                    frameText = headFrame
                    headPartLen = max(1, #headFrame - 1)
                    if W.PACK and head.idx == #head.frames and head.v2Tail then
                        local maxTotal = min(v2Lim, floor(bucket.tokens - W.MSG_OVERHEAD))
                        local cpBytes = W.EncodeChunk(head.v2Tail.mid, head.v2Tail.idx, head.v2Tail.tot, head.v2Tail.slice, false)
                        if #cpBytes + 2 <= maxTotal then
                            local st = W.NewFrameState()
                            local v2Pack, v2Frame = collectV2Packed(head, cpBytes, nil, st, v2Ctx, maxTotal)
                            if v2Pack and v2Frame then
                                packed = v2Pack
                                packedIsV2 = true
                                frameText = v2Frame
                                headPartLen = #cpBytes
                            end
                        end
                    end
                end
            end

            if head and frameText then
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
                local sumParts = headPartLen
                if packed then
                    if packedIsV2 then
                        for _, rec in ipairs(packed) do sumParts = sumParts + rec.len end
                    else
                        for _, it in ipairs(packed) do sumParts = sumParts + #it.frames[1] end
                    end
                end
                local overhead = (#frameText - sumParts) + (W.MSG_OVERHEAD or 40)
                local headLen = headPartLen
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
                    for _, elem in ipairs(packed) do
                        local it = packedIsV2 and elem.entry or elem
                        local fLen = packedIsV2 and elem.len or #it.frames[1]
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
                    if pendingChFrames then
                        head.frames = pendingChFrames
                        head.v2Ready = true
                        head.v2Chunked = true
                        head.v2Tail = pendingTail
                    end
                    head.idx = head.idx + 1
                    if head.idx > #head.frames then
                        removeEntry(head, pick.arrIdx)
                    end
                    if packed then
                        for _, elem in ipairs(packed) do
                            removeEntry(packedIsV2 and elem.entry or elem)
                        end
                    end
                end
            elseif head then
                rollbackPick(pick)
                return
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

function W.PeekDeferred()
    local out = {}
    for i = 1, #deferredOrder do
        local s = deferredOrder[i]
        local q = deferredBySender[s]
        if q then
            for j = 1, #q do
                local e = q[j]
                out[#out + 1] = {
                    sender = e.sender,
                    chan = e.chan,
                    at = e.at,
                    wallAt = e.wallAt,
                    tier = e.tier,
                    isV2 = (e.v2Item ~= nil),
                }
            end
        end
    end
    return out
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

local function peekV2ItemTier(it)
    if not (type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true) then return 1 end
    local app = it.app
    if (not app or app == "" or app == "__unscoped__") and (it.kind == "V" or it.kind == "D") and it.target then
        app = (A.Store and type(A.Store.TargetApp) == "function") and A.Store.TargetApp(A.B64Encode(it.target)) or nil
    end
    if not app or app == "" or app == "__unscoped__" then return 1 end
    return (type(A.IsAppRegistered) == "function" and A.IsAppRegistered(app) == true) and 1 or 0
end

local function enqueueDeferredEntry(fullSender, entry)
    local tier = entry.tier or 1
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
end

local function dispatchV2ItemNow(it, chan, fullSender, arrivedMono, refWall)
    local env = W.ToV1(it, refWall)
    if not env then return end
    local line = W.EncodeEnvelope(env)
    v2.curEnv = env
    v2.curLine = line
    local ok, err = pcall(onPayloadFn, line, chan, fullSender, arrivedMono)
    v2.curEnv, v2.curLine = nil, nil
    if not ok then error(err, 0) end
end

-- HARD INVARIANT: deferredIn entries strictly keep `at = A.MonoTime()` (required by Sync.lua pruneServingPeers)
-- while storing a separate `wallAt = A.Now()` arrival timestamp for `ts10` reconstruction!
local function deliverBounded(payload, chan, fullSender, arrivalWall)
    if not onPayloadFn then return end
    local mNow = A.MonoTime()
    local wNow = A.Num(arrivalWall) or A.Now()
    if mNow ~= frameBudget.monoAt then
        frameBudget.monoAt = mNow
        frameBudget.spentMs = 0
    end
    if A.InLockdown() or frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME then
        local tier = peekInboundTier(payload)
        enqueueDeferredEntry(fullSender, {
            payload = payload,
            chan = chan,
            sender = fullSender,
            at = mNow,
            wallAt = wNow,
            tier = tier,
        })
        return
    end
    local t0 = profMs()
    onPayloadFn(payload, chan, fullSender)
    frameBudget.spentMs = frameBudget.spentMs + max(0, profMs() - t0)
end

local function deliverV2ItemBounded(it, chan, fullSender, mNow, wNow)
    if not onPayloadFn or not it or it.invalid then return end
    if mNow ~= frameBudget.monoAt then
        frameBudget.monoAt = mNow
        frameBudget.spentMs = 0
    end
    if A.InLockdown() or frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME then
        it.ts = nil -- force DrainDeferred to reconstruct ts10/ts21 from entry.wallAt!
        enqueueDeferredEntry(fullSender, {
            v2Item = it,
            chan = chan,
            sender = fullSender,
            at = mNow,
            wallAt = wNow,
            tier = peekV2ItemTier(it),
        })
        return
    end
    local t0 = profMs()
    dispatchV2ItemNow(it, chan, fullSender, nil, wNow)
    frameBudget.spentMs = frameBudget.spentMs + max(0, profMs() - t0)
end

local function deliverV2CtlBounded(ent, chan, fullSender, mNow, wNow)
    if not v2.ctlHandler or not ent then return end
    if mNow ~= frameBudget.monoAt then
        frameBudget.monoAt = mNow
        frameBudget.spentMs = 0
    end
    if A.InLockdown() or frameBudget.spentMs >= MAX_VERIFY_MS_PER_FRAME then
        enqueueDeferredEntry(fullSender, {
            v2Ctl = ent,
            chan = chan,
            sender = fullSender,
            at = mNow, -- HARD INVARIANT: deferredIn.at = A.MonoTime()
            wallAt = wNow,
            tier = 2,
        })
        return
    end
    local t0 = profMs()
    v2.ctlHandler(ent, chan, fullSender)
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
            if item.v2Item then
                dispatchV2ItemNow(item.v2Item, item.chan, item.sender, item.at, item.wallAt)
            elseif item.v2Ctl then
                if v2.ctlHandler then
                    v2.ctlHandler(item.v2Ctl, item.chan, item.sender, item.at)
                end
            else
                onPayloadFn(item.payload, item.chan, item.sender, item.at)
            end
            if profMs() - startMs >= MAX_VERIFY_MS_PER_FRAME then break end
        end
    end
    if not A.InLockdown() and type(A.DrainEvents) == "function" then A.DrainEvents() end
end

function W.PruneReassembly(now)
    now = now or A.MonoTime()
    local ttl = W.REASSEMBLY_TTL or 45
    for k, r in pairs(reassembly) do
        if now - r.at > ttl then reassembly[k] = nil end
    end
    v2.pruneReTable(v2.reassembly, now)
end

function W.ReceiveFrame(prefix, text, chan, sender)
    if A.IsSecret(prefix) or A.IsSecret(text) or A.IsSecret(chan) or A.IsSecret(sender) then
        W.stats.droppedSecret = W.stats.droppedSecret + 1
        return
    end
    if prefix ~= A.PREFIX or type(text) ~= "string" or type(chan) ~= "string" or chan == "" or type(sender) ~= "string" or sender == "" then return end
    if (A.IsEnabled and not A.IsEnabled()) or (not A.IsEnabled and not A.DB().cfg.enabled) then return end
    local maxAllowed = (chan == "BNET") and 4096 or 260
    if #text == 0 or #text > maxAllowed then return end

    local fullSender = A.NormalizeAuthor(sender)
    if not fullSender then return end
    if fullSender == A.PlayerFullName() then
        if v2.probeReceiver then v2.probeReceiver(prefix, text, chan, fullSender) end
        return
    end

    -- Per-sender inbound flood rate limiter (2,500 B / 10 s leaky bucket)
    local mNow = A.MonoTime()
    local wNow = A.Now()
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

    -- Distinguish Wire-v2 (first byte 0x80..0xFF or 0x02) vs reserved (0x01, 0x03..0x08) vs Wire-v1 (0x09..0x7F)
    local fb = byte(text, 1)
    if fb < 9 or fb >= 128 then
        local v2Lim = min((chan == "BNET") and W.MAX_BNET_FRAME or W.MAX_FRAME, W.MAX_FRAME or 250, 250)
        if #text > v2Lim then return end
        local raw = W.Unmask(text)
        if not raw then return end
        local authSender = (chan ~= "BNET") and fullSender or nil
        local okD, ents = pcall(W.DecodeRaw, raw, { now = wNow, sender = authSender, deferTs = true })
        if not okD or type(ents) ~= "table" then return end
        local ctlEnts = nil
        for idxE = 1, #ents do
            local ent = ents[idxE]
            if ent.t == "item" then
                if not ent.it.invalid then
                    deliverV2ItemBounded(ent.it, chan, fullSender, mNow, wNow)
                end
            elseif ent.t == "beacon" or ent.t == "summary" or ent.t == "pull" then
                ctlEnts = ctlEnts or {}
                ctlEnts[#ctlEnts + 1] = ent
            elseif ent.t == "legacy" or ent.t == "ephem" then
                local pl = ent.payload
                local pb = byte(pl, 1)
                if pb and pb >= 9 and pb <= 127 and not find(pl, NUL, 1, true) and sub(pl, 1, 2) ~= "C\t" and sub(pl, 1, 2) ~= "M\t" then
                    if sub(pl, 1, 2) == "E\t" then
                        deliverBounded(pl, chan, fullSender, wNow)
                    else
                        ctlEnts = ctlEnts or {}
                        ctlEnts[#ctlEnts + 1] = { t = "legacy_ctl", payload = pl }
                    end
                end
            elseif ent.t == "chunk" then
                local assembled, chWall = W.Feed(v2.reassembly, fullSender, ent, mNow, wNow)
                if assembled then
                    W.stats.chunksReassembled = W.stats.chunksReassembled + 1
                    local useWall = chWall or wNow
                    local okR, rEnts = pcall(W.DecodeRaw, assembled, { now = useWall, sender = authSender, deferTs = true })
                    if okR and type(rEnts) == "table" and #rEnts == 1 then
                        local rEnt = rEnts[1]
                        if rEnt.t == "item" and not rEnt.it.invalid then
                            deliverV2ItemBounded(rEnt.it, chan, fullSender, mNow, useWall)
                        elseif rEnt.t == "beacon" or rEnt.t == "summary" or rEnt.t == "pull" then
                            deliverV2CtlBounded(rEnt, chan, fullSender, mNow, useWall)
                        elseif rEnt.t == "legacy" or rEnt.t == "ephem" then
                            local pl = rEnt.payload
                            local pb = byte(pl, 1)
                            if pb and pb >= 9 and pb <= 127 and not find(pl, NUL, 1, true) and sub(pl, 1, 2) ~= "C\t" and sub(pl, 1, 2) ~= "M\t" then
                                deliverBounded(pl, chan, fullSender, useWall)
                            end
                        end
                    end
                end
            end
        end
        if ctlEnts then
            for idxC = 1, #ctlEnts do
                local ce = ctlEnts[idxC]
                if ce.t == "legacy_ctl" then
                    deliverBounded(ce.payload, chan, fullSender, wNow)
                else
                    deliverV2CtlBounded(ce, chan, fullSender, mNow, wNow)
                end
            end
        end
        return
    end

    if sub(text, 1, 2) == "C\t" then
        local mid, idxS, totS, slice = string.match(text, "^C\t([%w_%-]+)\t(%d+)\t(%d+)\t(.*)$")
        local i, tot = tonumber(idxS), tonumber(totS)
        if not (mid and i and tot and slice) or #mid > 16 or #slice == 0 or #slice > maxAllowed or i < 1 or tot < 2 or tot > W.MAX_CHUNKS or i > tot then return end
        local ttl = W.REASSEMBLY_TTL or 45
        local rk = fullSender .. ":" .. mid
        local r = reassembly[rk]
        if r and (mNow - r.at > ttl) then
            reassembly[rk] = nil
            r = nil
        end
        if not r then
            -- Cap concurrent open reassemblies per sender to 3 (pruning stale > 45 s entries first)
            local openForSender = 0
            for k, entry in pairs(reassembly) do
                if mNow - entry.at > ttl then
                    reassembly[k] = nil
                elseif sub(k, 1, #fullSender + 1) == fullSender .. ":" then
                    openForSender = openForSender + 1
                end
            end
            if openForSender >= 3 then return end
            r = { tot = tot, got = 0, parts = {}, at = mNow, wallAt = wNow }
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
            deliverBounded(assembled, chan, fullSender, r.wallAt)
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
            deliverBounded(part, chan, fullSender, wNow)
            pos = colon + len + 1
        end
        return
    end
    deliverBounded(text, chan, fullSender, wNow)
end
