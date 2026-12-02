-------------------------------------------------------------------------------
--  AzNet Store.lua - Cryptographically Verified Envelope Store & CRDT Engine.
--
--  Envelope Kinds:
--    K (CERT)   : Self-signed identity key announcement (author, kid, pub). Kept as the key record; no longer
--                 sent: every envelope carries its public key (self-certifying, see IngestEnvelope).
--                 Trust levels: 2 = DIRECT (WoW server verified sender==author),
--                               1 = WITNESSED, 0 = GOSSIP (multi-hop TOFU).
--    P (POST)   : Root document { app, board, title, body, tags }.
--    R (REPLY)  : Threaded comment { app, root, parent, body }.
--    V (VOTE)   : LWW-Per-Voter CRDT { target, val in {-1, 0, +1} }.
--    D (DELETE) : Author-signed tombstone { target }.
--
--  Sybil & Spam Defenses:
--    * Every envelope requires a valid Schnorr signature by the key it carries (kid = KeyId(pub)); the key is
--      admitted under the cert trust rules (pins, direct sender, shadowing).
--    * Posts/Replies require a 6-bit Hashcash PoW stamp (0-bit for votes/certs).
--    * Unverified multi-hop keys (trust == 0) have capped vote weight (+2 max
--      net boost per post) and strict per-author storage quotas (20 vs 80
--      posts + replies; votes and deletes are not counted - a vote is one
--      slot per voter and target), and are evicted FIRST when SavedVariables
--      reaches capacity. TRUST_WITNESSED is reserved: nothing assigns it,
--      because a relay vouching for a key is exactly what a Sybil can fake.
--    * Negative cache: an envelope refused for a reason that is a property of
--      its content and our state (quota, age, unauthorized delete, malformed,
--      refused key, superseded vote) is remembered for a while and advertised
--      in our Bloom summary, so no peer keeps offering it.
--
--  Store Digest (what peers compare to decide whether to reconcile):
--    * Covers ENVELOPES ONLY: four 16-bit words, each the sum mod 65521 of a
--      slice of SHA-256(id:ts) over all stored envelopes. Commutative, so it is
--      order-independent and maintained incrementally (one hash per accepted
--      envelope, a subtraction per removed one).
--    * Certs are NOT part of it. A cert is only needed to verify an envelope and
--      travels with the content that needs it; every node holds a different set
--      of bystander certs, which must not keep digests apart.
-------------------------------------------------------------------------------
local A = AzNet
local Crypto = A.Crypto
local S = {}
A.Store = S

local floor, max, min = math.floor, math.max, math.min
local sub, find, gmatch, gsub = string.sub, string.find, string.gmatch, string.gsub
local concat, sort, remove = table.concat, table.sort, table.remove

local L = A.LIMITS or {}
local MAX_APP_LEN = L.MAX_APP_LEN or 16
local MAX_BOARD_LEN = L.MAX_BOARD_LEN or 20
local MAX_TITLE_LEN = L.MAX_TITLE_LEN or 120
local MAX_POST_BODY_LEN = L.MAX_POST_BODY_LEN or 900
local MAX_REPLY_BODY_LEN = L.MAX_REPLY_BODY_LEN or 500
local MAX_TAG_LEN = L.MAX_TAG_LEN or 20
local MAX_TAGS = L.MAX_TAGS or 5
local MAX_ID_LEN = L.MAX_ID_LEN or 24
local MAX_BODY_WIRE_AUTHOR = L.MAX_BODY_WIRE_AUTHOR or 1350
local MAX_BODY_WIRE_INGEST = L.MAX_BODY_WIRE_INGEST or 1400
local MAX_THREAD_DEPTH = L.MAX_THREAD_DEPTH or 4
local DEFAULT_QUERY_LIMIT = L.DEFAULT_QUERY_LIMIT or 100

S.MAX_ENVS = L.MAX_ENVS or 1500
S.MAX_CERTS = L.MAX_CERTS or 1500 -- author keys (one per author of a stored envelope at most)
S.MAX_PINS = L.MAX_PINS or 600
S.TTL_SECONDS = L.TTL_SECONDS or (14 * 86400)
S.MAX_SKEW = L.MAX_SKEW_SECONDS or 300
S.POW_POST_BITS = L.POW_POST_BITS or 6
S.QUOTA_VERIFIED_PER_APP = L.QUOTA_VERIFIED_PER_APP or 80
S.QUOTA_UNVERIFIED_PER_APP = L.QUOTA_UNVERIFIED_PER_APP or 20
S.QUOTA_VERIFIED_GLOBAL = L.QUOTA_VERIFIED_GLOBAL or 240
S.QUOTA_UNVERIFIED_GLOBAL = L.QUOTA_UNVERIFIED_GLOBAL or 60
S.QUOTA_DELETE_VERIFIED = L.QUOTA_DELETE_VERIFIED or 40
S.QUOTA_DELETE_UNVERIFIED = L.QUOTA_DELETE_UNVERIFIED or 10
S.QUOTA_UNATTACHED_VOTE_VERIFIED = L.QUOTA_UNATTACHED_VOTE_VERIFIED or 40
S.QUOTA_UNATTACHED_VOTE_UNVERIFIED = L.QUOTA_UNATTACHED_VOTE_UNVERIFIED or 20
S.QUOTA_VERIFIED = S.QUOTA_VERIFIED_PER_APP
S.QUOTA_UNVERIFIED = S.QUOTA_UNVERIFIED_PER_APP
S.UNVERIFIED_VOTE_CAP = L.UNVERIFIED_VOTE_CAP or 2
S.INSTALLED_RESERVE_RATIO = L.INSTALLED_RESERVE_RATIO or 0.70
S.SOFT_QUOTA_PRESSURE = L.SOFT_QUOTA_PRESSURE or 0.80
S.TARGET_APP_CACHE_MAX = L.KID_CACHE_MAX or 2000

S.TRUST_GOSSIP = L.TRUST_GOSSIP or 0
S.TRUST_WITNESSED = L.TRUST_WITNESSED or 1
S.TRUST_DIRECT = L.TRUST_DIRECT or 2

S.stats = {
    accepted = 0, duplicate = 0, rejectedSig = 0, rejectedPoW = 0,
    rejectedSkew = 0, rejectedSchema = 0, rejectedQuota = 0, rejectedSoftQuota = 0,
    evicted = 0, rejectedCached = 0,
}

-- Runtime indexes rebuilt cleanly on load / updated incrementally
local idx = {
    ready = false,
    realm = nil,
    byId = {},         -- id -> env
    postsByApp = {},   -- app -> { id, ... }
    repliesByRoot = {},-- rootId -> { id, ... }
    votesByTarget = {},-- targetId -> { [voterKey] = env }
    tombstones = {},   -- targetId -> { [author:kid] = deleteEnv }
    authorCount = {},  -- authorKey -> global count of stored posts + replies
    authorAppCount = {}, -- authorKey -> { [app] = count of stored posts + replies }
    appEnvCount = {},  -- app -> count of all stored envelopes attributed to app
    indexedApp = {},   -- envId -> currently indexed app slug in appEnvCount
    targetApp = {},    -- targetId -> known owning app slug (bounded ring; survives D/GC)
    targetAppRing = {},
    targetAppPos = 0,
    deleteCount = {},  -- authorKey -> count of stored D tombstones
    unattachedSet = {}, -- voteEnvId -> authorKey for unattached V envelopes
    unattachedVoteCount = {}, -- authorKey -> count of unattached V envelopes
    rej = {},          -- negative cache: item key (id:ts) -> monotonic expiry; survives RebuildIndex
    rejByte = {},      -- item key -> 9th byte of SHA-256(id:ts), for Bloom shard selection
    rejHk = {},        -- item key -> first 9 bytes of SHA-256(id:ts), for GCS summaries
    rejScope = {},     -- item key -> scope ("realm" | "guild" | "group" | "friends")
    rejCount = 0,
    rejKeys = {},      -- author:kid of certs we refused -> monotonic expiry
    rejKeyCount = 0,
    hk = {},           -- id -> first 9 bytes of SHA-256(id:ts) of the indexed version (GCS mix + shard byte)
    d1 = {},           -- id -> non-linear 32-bit digest word 1 (mod DG_MOD1)
    d2 = {},           -- id -> non-linear 32-bit digest word 2 (mod DG_MOD2)
    dg1 = 0,           -- running "realm" non-linear accumulator 1 (mod DG_MOD1)
    dg2 = 0,           -- running "realm" non-linear accumulator 2 (mod DG_MOD2)
    v1Dg = { 0, 0, 0, 0 }, -- legacy v1 "realm" linear digest words (sums mod 65521, for v1 interop)
    bSum = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket "realm" checksums mod 65521 (indexed by byte(h,9)%8 + 1)
    bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket "realm" item counts (8-bit mod 256 on wire)
    gDg1 = 0,          -- running "guild" non-linear accumulator 1 (mod DG_MOD1; never sent off GUILD)
    gDg2 = 0,          -- running "guild" non-linear accumulator 2 (mod DG_MOD2; never sent off GUILD)
    v1GDg = { 0, 0, 0, 0 }, -- legacy v1 "guild" linear digest words
    part = { realm = {}, guild = {} }, -- D1 (scope, app) partition accumulators: scope -> app -> { a1, a2, cnt }
    guildCount = 0,
    friendsCount = 0,
    realmCount = 0,
    envCount = 0,
    maxTs = 0,
    groupEpoch = 1,
}

-------------------------------------------------------------------------------
--  Canonical Signing Strings & Wire Body Encoding
-------------------------------------------------------------------------------
-- Every signature covers the scope (ruleset + region): an envelope or cert signed on one ruleset does not verify on
-- another, at no cost on the wire.
function S.CertSignString(author, kid, pub, ts)
    return concat({ "AzNet-Cert-v2", A.ScopeTag(), author, kid, pub, tostring(ts) }, "\n")
end

function S.EnvStem(kind, author, kid, ts, bodyWire)
    return concat({ "AzNet-Env-v1", kind, author, kid, tostring(ts), bodyWire }, "\n")
end

function S.EnvSignString(kind, author, kid, ts, pow, bodyWire)
    return concat({ "AzNet-Env-v2", A.ScopeTag(), kind, author, kid, tostring(ts), pow, bodyWire }, "\n")
end

local function quickWireScope(bodyWire)
    if type(bodyWire) ~= "string" or not find(bodyWire, "\ts=", 1, true) then return "realm" end
    local found = nil
    local firstTab = find(bodyWire, "\t", 1, true)
    if not firstTab then return "realm" end
    for field in gmatch(sub(bodyWire, firstTab + 1) .. "\t", "([^\t]*)\t") do
        if sub(field, 1, 2) == "s=" then
            local val = sub(field, 3)
            if A.VALID_SCOPES and A.VALID_SCOPES[val] and not found then
                found = val
            else
                return "realm"
            end
        end
    end
    return found or "realm"
end

function S.MakeEnvId(kind, author, kid, ts, bodyWire)
    if kind == "K" then
        return "K_" .. kid
    elseif kind == "V" then
        -- LWW-per-voter key: deterministic slot per (target, author, kid[, non-realm scope]) so newer votes replace
        -- older ones within the same scope without colliding across scopes!
        local target = string.match(bodyWire or "", "^([^\t]+)") or bodyWire
        local vScope = quickWireScope(bodyWire)
        if vScope ~= "realm" then
            return "V_" .. Crypto.HashId(target .. ":" .. author .. ":" .. kid .. ":" .. vScope, 10)
        end
        return "V_" .. Crypto.HashId(target .. ":" .. author .. ":" .. kid, 10)
    end
    return Crypto.HashId(S.EnvStem(kind, author, kid, ts, bodyWire), 12)
end

-- Version key of a stored envelope: what the digest hashes and what Bloom summaries are keyed on. A vote keeps
-- its slot id when the voter changes it (only ts moves), so the id alone cannot tell two versions apart.
local function itemKey(id, ts)
    return id .. ":" .. string.format("%.0f", ts or 0)
end
S.ItemKey = itemKey

-------------------------------------------------------------------------------
--  Negative cache (bounded, per session)
--  Only refusals that depend on the envelope's id-covered content and on our
--  own state are remembered. A bad signature or PoW is NOT: both lie outside
--  the id, so a forger could otherwise poison the id of a genuine envelope.
-------------------------------------------------------------------------------
S.REJECT_CACHE_MAX = L.REJECT_CACHE_MAX or 512
S.REJECT_KEYS_MAX = L.REJECT_KEYS_MAX or 128
S.REJECT_TTL = L.REJECT_TTL or 3600
S.BLOOM_MAX_PER_SHARD = 180
S.BLOOM_MAX_BITS = 4

local function cachePut(tbl, countField, maxN, key, ttl, auxTbl, auxTbl2, auxTbl3)
    local mNow = A.MonoTime()
    if not tbl[key] then
        if idx[countField] >= maxN then
            local soonestK, soonestAt
            for k, exp in pairs(tbl) do
                if exp <= mNow then
                    tbl[k] = nil
                    if auxTbl then auxTbl[k] = nil end
                    if auxTbl2 then auxTbl2[k] = nil end
                    if auxTbl3 then auxTbl3[k] = nil end
                    idx[countField] = idx[countField] - 1
                elseif not soonestAt or exp < soonestAt then
                    soonestK, soonestAt = k, exp
                end
            end
            if idx[countField] >= maxN and soonestK then
                tbl[soonestK] = nil
                if auxTbl then auxTbl[soonestK] = nil end
                if auxTbl2 then auxTbl2[soonestK] = nil end
                if auxTbl3 then auxTbl3[soonestK] = nil end
                idx[countField] = idx[countField] - 1
            end
        end
        idx[countField] = idx[countField] + 1
    end
    tbl[key] = mNow + (ttl or S.REJECT_TTL)
end

local function cacheHas(tbl, countField, key, auxTbl, auxTbl2, auxTbl3)
    local exp = tbl[key]
    if not exp then return false end
    if exp <= A.MonoTime() then
        tbl[key] = nil
        if auxTbl then auxTbl[key] = nil end
        if auxTbl2 then auxTbl2[key] = nil end
        if auxTbl3 then auxTbl3[key] = nil end
        idx[countField] = idx[countField] - 1
        return false
    end
    return true
end

local function rejectRemember(key, ttl, scope)
    cachePut(idx.rej, "rejCount", S.REJECT_CACHE_MAX, key, ttl, idx.rejByte, idx.rejScope, idx.rejHk)
    idx.rejScope[key] = scope or "realm"
    if not idx.rejHk[key] then
        local h9 = sub(Crypto.SHA256Raw(key), 1, 9)
        idx.rejHk[key] = h9
        idx.rejByte[key] = string.byte(h9, 9)
    elseif not idx.rejByte[key] then
        idx.rejByte[key] = string.byte(idx.rejHk[key], 9)
    end
end
local function rejectHas(key) return cacheHas(idx.rej, "rejCount", key, idx.rejByte, idx.rejScope, idx.rejHk) end

-- Is this envelope version in the negative cache (refused earlier, do not ask for it or offer it again)?
function S.IsRejected(id, ts)
    return rejectHas(itemKey(id, ts))
end

function S.RejectedCount()
    return idx.rejCount
end

-------------------------------------------------------------------------------
--  32-bit Integer-Safe Mixing, GCS Mapping & Non-Linear Keyed Store Digest
--  All intermediates stay strictly < 5.5e11 (<< 2^53) in IEEE-754 doubles and
--  run identically with or without WoW's C `bit` library.
-------------------------------------------------------------------------------
local TWO32 = 4294967296
local DIGEST_MOD = 65521
local DG_MOD1 = 4294967291 -- largest prime < 2^32
local DG_MOD2 = 4294967279 -- second-largest prime < 2^32
local DG_K1, DG_K2 = 2654435761, 2246822519
local DG_K3, DG_K4 = 3266489917, 668265263
local DG_S1, DG_S2 = 374761393, 3550635116
local DG_S3, DG_S4 = 4251993797, 3042594569

local POW2_32 = {}
for i = 0, 32 do POW2_32[i] = 2 ^ i end

local bxor32, rshift32
if type(bit) == "table" and type(bit.bxor) == "function" and type(bit.rshift) == "function" then
    local b_bxor, b_rshift = bit.bxor, bit.rshift
    bxor32 = function(a, b) return b_bxor(a, b) % TWO32 end
    rshift32 = function(x, n) return b_rshift(x, n) % TWO32 end
else
    local XOR8 = {}
    for a = 0, 255 do
        local row = {}
        for b = 0, 255 do
            local x, bitv, aa, bb = 0, 1, a, b
            while aa > 0 or bb > 0 do
                local ra, rb = aa % 2, bb % 2
                if ra ~= rb then x = x + bitv end
                aa = (aa - ra) / 2
                bb = (bb - rb) / 2
                bitv = bitv * 2
            end
            row[b] = x
        end
        XOR8[a] = row
    end
    bxor32 = function(a, b)
        a, b = a % TWO32, b % TWO32
        local a0, b0 = a % 256, b % 256
        a, b = (a - a0) / 256, (b - b0) / 256
        local a1, b1 = a % 256, b % 256
        a, b = (a - a1) / 256, (b - b1) / 256
        local a2, b2 = a % 256, b % 256
        local a3, b3 = (a - a2) / 256, (b - b2) / 256
        return XOR8[a0][b0]
            + XOR8[a1][b1] * 256
            + XOR8[a2][b2] * 65536
            + XOR8[a3][b3] * 16777216
    end
    rshift32 = function(x, n)
        return floor((x % TWO32) / POW2_32[n])
    end
end

local function mul32(a, b)
    a, b = a % TWO32, b % TWO32
    local ah = floor(a / 65536)
    local al = a - ah * 65536
    return (((ah * b) % 65536) * 65536 + al * b) % TWO32
end

local function saltKeys(salt)
    local s = (floor(tonumber(salt) or 0)) % TWO32
    local k1 = mul32(bxor32(s, 0x9E3779B9), 2654435761)
    local k2 = mul32(bxor32(s, 0x85EBCA6B), 2246822519)
    return k1, k2
end

-- Keyed 32-bit bijective avalanche mixer over 9-byte string slices.
local function mixHk(hk, k1, k2)
    local a1, a2, a3, a4, b1, b2, b3, b4, b9 = string.byte(hk, 1, 9)
    local w1 = ((a1 or 0) * 16777216 + (a2 or 0) * 65536 + (a3 or 0) * 256 + (a4 or 0)) % TWO32
    local w2 = ((b1 or 0) * 16777216 + (b2 or 0) * 65536 + (b3 or 0) * 256 + (b4 or 0)) % TWO32
    local x = bxor32(mul32(bxor32(w1, k1), 0x85EBCA6B), mul32(bxor32(w2, k2), 0xC2B2AE35))
    x = bxor32(x, (b9 or 0) * 16777619)
    x = mul32(bxor32(x, rshift32(x, 16)), 0x7FEB352D)
    x = mul32(bxor32(x, rshift32(x, 15)), 0x846CA68B)
    return bxor32(x, rshift32(x, 16))
end

-- Exact floor((x * F) / 2^32) for 0 <= x < 2^32 and 1 <= F <= 2^26 without 2^53 overflow.
local function gcsMapVal(x, F)
    local xh = floor(x / 65536)
    local xl = x - xh * 65536
    local prodL = xl * F
    local carry = floor(prodL / 65536)
    return floor((xh * F + carry) / 65536)
end

S.BxOr32 = bxor32
S.RShift32 = rshift32
S.Mul32 = mul32
S.SaltKeys = saltKeys
S.Mix = mixHk
S.GcsMapVal = gcsMapVal

local function mixWords32(a, b, c, seed)
    local x = bxor32(mul32(bxor32(a % TWO32, seed), 0x85EBCA6B), mul32(bxor32(b % TWO32, 0x9E3779B9), 0xC2B2AE35))
    x = bxor32(x, mul32((c % TWO32) + 1, 0x27D4EB2F))
    x = mul32(bxor32(x, rshift32(x, 16)), 0x7FEB352D)
    x = mul32(bxor32(x, rshift32(x, 15)), 0x846CA68B)
    return bxor32(x, rshift32(x, 16))
end

local function finalizeDigest(a1, a2, count)
    count = max(0, floor(count or 0))
    a1, a2 = a1 % DG_MOD1, a2 % DG_MOD2
    if count == 0 and a1 == 0 and a2 == 0 then
        return "0000000000000000"
    end
    local hi = mixWords32(a1, a2, count, 0x517CC1B7)
    local lo = mixWords32(a2, a1, mul32(count, 2246822519), 0xEC99BF05)
    if hi == 0 and lo == 0 then lo = 1 end
    return string.format("%08x%08x", hi, lo)
end

local function finalizePart16(a1, a2, count)
    count = max(0, floor(count or 0))
    if count == 0 then return 0 end
    local m = mixWords32(a1 % DG_MOD1, a2 % DG_MOD2, count, 0x6A09E667)
    local fp = bxor32(m, rshift32(m, 16)) % 65536
    return fp == 0 and 1 or fp
end

local function itemDigestWords(hFull)
    local h9 = sub(hFull, 1, 9)
    local hB = sub(hFull, 10, 18)
    local hC = sub(hFull, 19, 27)
    local u1 = bxor32(mixHk(h9, DG_K1, DG_K2), mixHk(hC, DG_S1, DG_S2))
    local u2 = bxor32(mixHk(hB, DG_K3, DG_K4), mixHk(hC, DG_S3, DG_S4))
    return u1 % DG_MOD1, u2 % DG_MOD2
end

local function digestWords(h)
    local b1, b2, b3, b4, b5, b6, b7, b8 = string.byte(h, 1, 8)
    return b1 * 256 + b2, b3 * 256 + b4, b5 * 256 + b6, b7 * 256 + b8
end

local function bucketWord(w1, w2, w3, w4)
    return (w1 + w2 * 3 + w3 * 7 + w4 * 11) % DIGEST_MOD
end

local function partAdd(sc, app, u1, u2)
    if (sc ~= "realm" and sc ~= "guild") or not app or not u1 or not u2 then return end
    local sm = idx.part[sc]
    if not sm then sm = {}; idx.part[sc] = sm end
    local p = sm[app]
    if not p then
        sm[app] = { a1 = u1 % DG_MOD1, a2 = u2 % DG_MOD2, cnt = 1 }
    else
        p.a1 = (p.a1 + u1) % DG_MOD1
        p.a2 = (p.a2 + u2) % DG_MOD2
        p.cnt = p.cnt + 1
    end
end

local function partRemove(sc, app, u1, u2)
    if (sc ~= "realm" and sc ~= "guild") or not app or not u1 or not u2 then return end
    local sm = idx.part[sc]
    local p = sm and sm[app]
    if not p then return end
    if p.cnt <= 1 then
        sm[app] = nil
    else
        p.a1 = (p.a1 - u1) % DG_MOD1
        p.a2 = (p.a2 - u2) % DG_MOD2
        p.cnt = p.cnt - 1
    end
end

-- Pure helper for collision-resistance testing against raw itemKey sets (e.g. Wagner zero_set16).
function S.DigestKeySet(keys)
    if type(keys) ~= "table" then return "0000000000000000", "0000000000000000" end
    local a1, a2, n = 0, 0, 0
    local v1, v2, v3, v4 = 0, 0, 0, 0
    for i = 1, #keys do
        local k = keys[i]
        if type(k) == "string" then
            local hFull = Crypto.SHA256Raw(k)
            local u1, u2 = itemDigestWords(hFull)
            a1 = (a1 + u1) % DG_MOD1
            a2 = (a2 + u2) % DG_MOD2
            local w1, w2, w3, w4 = digestWords(hFull)
            v1, v2, v3, v4 = (v1 + w1) % DIGEST_MOD, (v2 + w2) % DIGEST_MOD, (v3 + w3) % DIGEST_MOD, (v4 + w4) % DIGEST_MOD
            n = n + 1
        end
    end
    return finalizeDigest(a1, a2, n), string.format("%04x%04x%04x%04x", v1, v2, v3, v4)
end

local envScope

local function digestAdd(e)
    local hFull = Crypto.SHA256Raw(itemKey(e.id, e.ts))
    local h = sub(hFull, 1, 9)
    local u1, u2 = itemDigestWords(hFull)
    idx.hk[e.id] = h
    idx.d1[e.id] = u1
    idx.d2[e.id] = u2
    idx.envCount = idx.envCount + 1
    local sc = envScope(e)
    if sc == "realm" then
        idx.dg1 = (idx.dg1 + u1) % DG_MOD1
        idx.dg2 = (idx.dg2 + u2) % DG_MOD2
        local w1, w2, w3, w4 = digestWords(h)
        local vdg = idx.v1Dg
        vdg[1] = (vdg[1] + w1) % DIGEST_MOD
        vdg[2] = (vdg[2] + w2) % DIGEST_MOD
        vdg[3] = (vdg[3] + w3) % DIGEST_MOD
        vdg[4] = (vdg[4] + w4) % DIGEST_MOD
        local b = (string.byte(h, 9) % 8) + 1
        idx.bSum[b] = (idx.bSum[b] + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        idx.bCnt[b] = idx.bCnt[b] + 1
        idx.realmCount = idx.realmCount + 1
        if (e.ts or 0) > idx.maxTs then idx.maxTs = e.ts end
    elseif sc == "guild" then
        idx.gDg1 = (idx.gDg1 + u1) % DG_MOD1
        idx.gDg2 = (idx.gDg2 + u2) % DG_MOD2
        local w1, w2, w3, w4 = digestWords(h)
        local gDg = idx.v1GDg
        gDg[1] = (gDg[1] + w1) % DIGEST_MOD
        gDg[2] = (gDg[2] + w2) % DIGEST_MOD
        gDg[3] = (gDg[3] + w3) % DIGEST_MOD
        gDg[4] = (gDg[4] + w4) % DIGEST_MOD
        idx.guildCount = idx.guildCount + 1
    elseif sc == "friends" then
        idx.friendsCount = idx.friendsCount + 1
    end
end

local function digestRemove(e)
    local h = idx.hk[e.id]
    if not h then return end
    local u1, u2 = idx.d1[e.id] or 0, idx.d2[e.id] or 0
    idx.hk[e.id] = nil
    idx.d1[e.id] = nil
    idx.d2[e.id] = nil
    idx.envCount = max(0, idx.envCount - 1)
    local sc = envScope(e)
    if sc == "realm" then
        idx.dg1 = (idx.dg1 - u1) % DG_MOD1
        idx.dg2 = (idx.dg2 - u2) % DG_MOD2
        local w1, w2, w3, w4 = digestWords(h)
        local vdg = idx.v1Dg
        vdg[1] = (vdg[1] - w1) % DIGEST_MOD
        vdg[2] = (vdg[2] - w2) % DIGEST_MOD
        vdg[3] = (vdg[3] - w3) % DIGEST_MOD
        vdg[4] = (vdg[4] - w4) % DIGEST_MOD
        local b = (string.byte(h, 9) % 8) + 1
        idx.bSum[b] = (idx.bSum[b] - bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        idx.bCnt[b] = max(0, idx.bCnt[b] - 1)
        idx.realmCount = max(0, idx.realmCount - 1)
    elseif sc == "guild" then
        idx.gDg1 = (idx.gDg1 - u1) % DG_MOD1
        idx.gDg2 = (idx.gDg2 - u2) % DG_MOD2
        local w1, w2, w3, w4 = digestWords(h)
        local gDg = idx.v1GDg
        gDg[1] = (gDg[1] - w1) % DIGEST_MOD
        gDg[2] = (gDg[2] - w2) % DIGEST_MOD
        gDg[3] = (gDg[3] - w3) % DIGEST_MOD
        gDg[4] = (gDg[4] - w4) % DIGEST_MOD
        idx.guildCount = max(0, idx.guildCount - 1)
    elseif sc == "friends" then
        idx.friendsCount = max(0, idx.friendsCount - 1)
    end
end

-------------------------------------------------------------------------------
--  Local Node Cryptographic Identity (persisted in AzNetDB.identity[me])
-------------------------------------------------------------------------------
function S.EnsureIdentity()
    local db = A.DB()
    local me = A.PlayerFullName()
    local id = db.identity[me]
    if type(id) ~= "table" or type(id.priv) ~= "string" or type(id.pub) ~= "string" or not Crypto.ValidatePubKey(id.pub) then
        local priv, pub, kid = Crypto.GenerateKeyPair(me)
        id = { author = me, priv = priv, pub = pub, kid = kid, createdAt = A.Now() }
        db.identity[me] = id
    end
    if not id.kid then id.kid = Crypto.KeyId(id.pub) end
    id.author = me
    -- Ensure our own self-signed CERT is in the realm store with TRUST_DIRECT
    local rdb = A.RealmDB()
    local ck = me .. ":" .. id.kid
    local existing = rdb.certs[ck]
    if not existing or (existing.trust or 0) < S.TRUST_DIRECT then
        local ts = id.createdAt or A.Now()
        local sig = Crypto.Sign(id.priv, id.pub, S.CertSignString(me, id.kid, id.pub, ts))
        rdb.certs[ck] = { author = me, kid = id.kid, pub = id.pub, ts = ts, sig = sig, trust = S.TRUST_DIRECT }
    end
    return id
end

function S.MyCert()
    local id = S.EnsureIdentity()
    local rdb = A.RealmDB()
    return rdb.certs[id.author .. ":" .. id.kid]
end

-------------------------------------------------------------------------------
--  Cert Verification & Admission
-------------------------------------------------------------------------------
function S.GetCert(author, kid)
    if not author or not kid then return nil end
    return A.RealmDB().certs[author .. ":" .. kid]
end

-- Preferred cert for an author: highest trust, then newest
function S.BestCertForAuthor(author)
    local rdb = A.RealmDB()
    local best
    for _, c in pairs(rdb.certs) do
        if c.author == author then
            if not best or (c.trust or 0) > (best.trust or 0)
                or ((c.trust or 0) == (best.trust or 0) and (c.ts or 0) > (best.ts or 0)) then
                best = c
            end
        end
    end
    return best
end

function S.AuthorTrust(author, kid)
    local c = S.GetCert(author, kid)
    if not c then return -1 end
    return c.trust or S.TRUST_GOSSIP
end

local function certSnapshot(c)
    if not c then return nil end
    local trust = max(0, c.trust or S.TRUST_GOSSIP)
    return {
        author = c.author,
        shortAuthor = A.ShortName(c.author),
        kid = c.kid,
        pub = c.pub,
        ts = c.ts,
        trust = trust,
        verified = trust >= S.TRUST_WITNESSED,
    }
end

-- Direct key pin: the author itself (the chat server authenticates the sender name of every addon message)
-- announced this public key, e.g. in its beacon. The pin does what holding the author's directly received cert
-- did before - gossip certs that claim the same name with another key are refused, and the matching cert is
-- trusted as DIRECT whoever relays it - without the cert having to be sent to every peer up front.
function S.PinDirectKey(author, kid, pub)
    author = A.NormalizeAuthor(author)
    if not author or type(kid) ~= "string" or type(pub) ~= "string" then return false end
    if Crypto.KeyId(pub) ~= kid or not Crypto.ValidatePubKey(pub) then return false end
    local rdb = A.RealmDB()
    local c = rdb.certs[author .. ":" .. kid]
    if c and c.pub == pub and (c.trust or 0) < S.TRUST_DIRECT then
        c.trust = S.TRUST_DIRECT
        A.Emit("cert", certSnapshot(c))
    end
    local pin = rdb.pins[author]
    local now = A.Now()
    if pin and pin.pub == pub then
        pin.at = now
        return true
    end
    if not pin then
        local n, oldestK, oldestAt = 0, nil, nil
        for k, v in pairs(rdb.pins) do
            n = n + 1
            if not oldestAt or (v.at or 0) < oldestAt then oldestK, oldestAt = k, v.at or 0 end
        end
        if n >= S.MAX_PINS and oldestK then rdb.pins[oldestK] = nil end
    end
    rdb.pins[author] = { kid = kid, pub = pub, at = now }
    return true
end

function S.IngestCert(cert, directSender)
    if type(cert) ~= "table" then S.stats.rejectedSchema = S.stats.rejectedSchema + 1; return false, "bad cert" end
    local author = A.NormalizeAuthor(cert.author)
    local kid = type(cert.kid) == "string" and cert.kid or nil
    local pub = type(cert.pub) == "string" and cert.pub or nil
    local ts = A.Num(cert.ts) and floor(cert.ts) or nil
    local sig = type(cert.sig) == "string" and cert.sig or nil
    if not (author and kid and pub and ts and sig) then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "missing cert field"
    end
    local now = A.Now()
    if ts > now + S.MAX_SKEW then
        S.stats.rejectedSkew = S.stats.rejectedSkew + 1
        return false, "future cert"
    end
    if Crypto.KeyId(pub) ~= kid or not Crypto.ValidatePubKey(pub) then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "invalid pubkey"
    end
    if not Crypto.Verify(pub, S.CertSignString(author, kid, pub, ts), sig) then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "bad cert signature"
    end
    return S.AdmitKey(author, kid, pub, ts, sig, directSender)
end

-- Admits (author, kid, pub) as the author's key under the cert trust rules, once its holder's signature checked out
-- (a cert's, or a self-certifying envelope's). sig is the cert signature, nil for a key learned from an envelope.
function S.AdmitKey(author, kid, pub, ts, sig, directSender)
    local incomingTrust = S.TRUST_GOSSIP
    if directSender and A.NormalizeAuthor(directSender) == author then
        incomingTrust = S.TRUST_DIRECT
    end

    local rdb = A.RealmDB()
    local pin = rdb.pins[author]
    if pin and incomingTrust < S.TRUST_DIRECT then
        if pin.pub == pub then
            incomingTrust = S.TRUST_DIRECT      -- the very key the author announced directly
        else
            S.stats.rejectedQuota = S.stats.rejectedQuota + 1
            cachePut(idx.rejKeys, "rejKeyCount", S.REJECT_KEYS_MAX, author .. ":" .. kid)
            return false, "shadowed by direct key"
        end
    end
    local ck = author .. ":" .. kid
    local old = rdb.certs[ck]
    if old then
        if incomingTrust > (old.trust or 0) then
            old.trust = incomingTrust
            A.Emit("cert", certSnapshot(old))
            return true, "upgraded"
        end
        S.stats.duplicate = S.stats.duplicate + 1
        return false, "known"
    end

    -- Anti-spoof protection: if we ALREADY have a DIRECT-verified key for `author`,
    -- reject unverified multi-hop gossip keys claiming to be `author`!
    local best = S.BestCertForAuthor(author)
    if best and (best.trust or 0) >= S.TRUST_DIRECT and incomingTrust < S.TRUST_DIRECT then
        S.stats.rejectedQuota = S.stats.rejectedQuota + 1
        cachePut(idx.rejKeys, "rejKeyCount", S.REJECT_KEYS_MAX, ck)
        return false, "shadowed by direct key"
    end

    -- Cap total certs
    local count = 0
    local oldestKey, oldestScore
    for k, c in pairs(rdb.certs) do
        count = count + 1
        local sc = (c.trust or 0) * 1e10 + (c.ts or 0)
        if not oldestScore or sc < oldestScore then oldestKey, oldestScore = k, sc end
    end
    if count >= S.MAX_CERTS and oldestKey then
        rdb.certs[oldestKey] = nil
    end

    local rec = { author = author, kid = kid, pub = pub, ts = ts, sig = sig, trust = incomingTrust }
    rdb.certs[ck] = rec
    A.Emit("cert", certSnapshot(rec))
    return true, "added"
end

-------------------------------------------------------------------------------
--  Payload Encoding/Decoding per Envelope Kind
--    P: app \t board \t titlePacked \t bodyPacked \t tagsCSV
--    R: app \t rootId \t parentId \t bodyPacked
--    V: targetId \t (-1|0|1)
--    D: targetId
-------------------------------------------------------------------------------
local function isReady()
    return not (A.IsReady and not A.IsReady())
end

local function validateApp(app)
    if A.IsSecret(app) then return nil, "invalid_app" end
    if type(app) ~= "string" or app == "" then return nil, "app_required" end
    local clean = A.SanitizeSlug(app, MAX_APP_LEN)
    if clean == "" or clean ~= app or #app > MAX_APP_LEN then
        return nil, "invalid_app"
    end
    return app
end

local function normalizeBoard(board)
    if A.IsSecret(board) or type(board) ~= "string" then return "" end
    local b = string.lower(gsub(board, "^%s*(.-)%s*$", "%1"))
    b = gsub(b, "^[sr]/", "")
    return A.SanitizeSlug(b, MAX_BOARD_LEN)
end

local function isValidId(id)
    return not A.IsSecret(id) and type(id) == "string" and id ~= "" and #id <= MAX_ID_LEN and find(id, "^[%w_%-]+$") ~= nil
end

local function isValidKid(kid)
    return not A.IsSecret(kid) and type(kid) == "string" and #kid == 8 and find(kid, "^[A-Za-z0-9_%-]+$") ~= nil
end

local function currentGuildName()
    if type(GetGuildInfo) ~= "function" then return nil end
    local ok, gn = A.Quiet("GetGuildInfo", GetGuildInfo, "player")
    if ok and type(gn) == "string" and gn ~= "" then return gn end
    return nil
end

local function isCurrentlyInGuild()
    if type(IsInGuild) ~= "function" then return true end
    local ok, g = A.Quiet("IsInGuild", IsInGuild)
    return ok and g and true or false
end

function S.IsCurrentGuildEnv(e)
    if type(e) ~= "table" or not isCurrentlyInGuild() then return false end
    local cg = currentGuildName()
    if cg and e.guildName and e.guildName ~= cg then return false end
    return true
end

function S.BumpGroupEpoch()
    idx.groupEpoch = (idx.groupEpoch or 1) + 1
end

function S.IsCurrentGroupEnv(e)
    if type(e) ~= "table" then return false end
    return e.groupEpoch ~= nil and e.groupEpoch == idx.groupEpoch
end

local function extractTrailingMeta(rest, allowApp)
    if not rest or rest == "" then return "realm", true, nil end
    if sub(rest, 1, 1) ~= "\t" then return nil, false, nil end
    local foundScope, foundApp = nil, nil
    for field in gmatch(sub(rest, 2) .. "\t", "([^\t]*)\t") do
        if sub(field, 1, 2) == "s=" then
            local val = sub(field, 3)
            if not (A.VALID_SCOPES and A.VALID_SCOPES[val]) or foundScope ~= nil then
                return nil, false, nil
            end
            foundScope = val
        elseif allowApp and sub(field, 1, 2) == "a=" then
            local val = validateApp(sub(field, 3))
            if not val or foundApp ~= nil then
                return nil, false, nil
            end
            foundApp = val
        end
    end
    return foundScope or "realm", true, foundApp
end

local function parsePayload(kind, bodyWire)
    if type(bodyWire) ~= "string" then return nil end
    if kind == "P" then
        local rawApp, rawBoard, tPack, bPack, tags, rest = string.match(bodyWire, "^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)(.*)$")
        if not rawApp then return nil end
        local scope, scOk = extractTrailingMeta(rest, false)
        if not scOk then return nil end
        local app = validateApp(rawApp)
        if not app then return nil end
        local board = normalizeBoard(rawBoard)
        if board == "" then board = "tavern" end
        local title = A.SanitizeText(A.UnpackText(tPack), MAX_TITLE_LEN, false)
        local body = A.SanitizeText(A.UnpackText(bPack), MAX_POST_BODY_LEN, true)
        if title == "" and body == "" then return nil end
        local tagList = {}
        for tg in gmatch(tags or "", "[a-z0-9_%-]+") do
            if #tagList < MAX_TAGS and #tg <= MAX_TAG_LEN then tagList[#tagList + 1] = tg end
        end
        return { app = app, board = board, title = title, body = body, tags = tagList, scope = scope }
    elseif kind == "R" then
        local rawApp, root, parent, bPack, rest = string.match(bodyWire, "^([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]*)(.*)$")
        if not rawApp then return nil end
        local scope, scOk = extractTrailingMeta(rest, false)
        if not scOk then return nil end
        local app = validateApp(rawApp)
        if not app or not isValidId(root) or not isValidId(parent) then return nil end
        local body = A.SanitizeText(A.UnpackText(bPack), MAX_REPLY_BODY_LEN, true)
        if body == "" then return nil end
        return { app = app, root = root, parent = parent, body = body, scope = scope }
    elseif kind == "V" then
        local target, vStr, rest = string.match(bodyWire, "^([%w_%-]+)\t([%+%-]?%d)(.*)$")
        if not target then return nil end
        local scope, scOk, wireApp = extractTrailingMeta(rest, true)
        if not scOk then return nil end
        local val = tonumber(vStr)
        if #target > MAX_ID_LEN or (val ~= -1 and val ~= 0 and val ~= 1) then return nil end
        if val == 0 then val = 0 end
        return { target = target, val = val, scope = scope, app = wireApp }
    elseif kind == "D" then
        local target, rest = string.match(bodyWire, "^([%w_%-]+)(.*)$")
        if not target then return nil end
        local scope, scOk, wireApp = extractTrailingMeta(rest, true)
        if not scOk then return nil end
        if #target > MAX_ID_LEN then return nil end
        return { target = target, scope = scope, app = wireApp }
    end
    return nil
end

envScope = function(e)
    if type(e) ~= "table" then return "realm" end
    local d = e.data
    if d and type(d.scope) == "string" and A.VALID_SCOPES and A.VALID_SCOPES[d.scope] then
        return d.scope
    end
    if type(e.wire) == "string" then
        if find(e.wire, "\ts=", 1, true) then
            local parsed = parsePayload(e.kind, e.wire)
            if parsed and parsed.scope then return parsed.scope end
        elseif type(e.scope) == "string" and A.VALID_SCOPES and A.VALID_SCOPES[e.scope] then
            return e.scope
        else
            return "realm"
        end
    end
    if type(e.scope) == "string" and A.VALID_SCOPES and A.VALID_SCOPES[e.scope] then
        return e.scope
    end
    return "realm"
end
S.EnvScope = envScope

function S.BuildBodyWire(kind, data)
    if type(data) ~= "table" then return nil, "options table required" end
    if kind == "P" then
        local app, appErr = validateApp(data.app)
        if not app then return nil, appErr end
        local scope, scErr = A.ValidateScope(data.scope, "realm")
        if not scope then return nil, scErr end
        local board = normalizeBoard(data.board)
        if board == "" then board = "tavern" end
        local title = A.SanitizeText(data.title or "", MAX_TITLE_LEN, false)
        local body = A.SanitizeText(data.body or "", MAX_POST_BODY_LEN, true)
        if title == "" and body == "" then return nil, "content too long or empty" end
        local tags = {}
        if type(data.tags) == "table" then
            for i = 1, min(MAX_TAGS, #data.tags) do
                local tg = A.SanitizeSlug(data.tags[i], MAX_TAG_LEN)
                if tg ~= "" then tags[#tags + 1] = tg end
            end
        end
        local base = concat({ app, board, A.PackText(title), A.PackText(body), concat(tags, ",") }, "\t")
        if scope ~= "realm" then base = base .. "\ts=" .. scope end
        return base
    elseif kind == "R" then
        local app, appErr = validateApp(data.app)
        if not app then return nil, appErr end
        local scope, scErr = A.ValidateScope(data.scope, "realm")
        if not scope then return nil, scErr end
        local root = data.root
        if A.IsSecret(root) then return nil, "invalid root id" end
        if type(root) ~= "string" or root == "" then return nil, "root id required" end
        if not isValidId(root) then return nil, "invalid root id" end
        local parent = data.parent
        if parent == nil then
            parent = root
        elseif not isValidId(parent) then
            return nil, "invalid parent id"
        end
        local body = A.SanitizeText(data.body or "", MAX_REPLY_BODY_LEN, true)
        if body == "" then return nil, "content too long or empty" end
        local base = concat({ app, root, parent, A.PackText(body) }, "\t")
        if scope ~= "realm" then base = base .. "\ts=" .. scope end
        return base
    elseif kind == "V" then
        local target = data.target
        if A.IsSecret(target) then return nil, "invalid target id" end
        if type(target) ~= "string" or target == "" then return nil, "target id required" end
        if not isValidId(target) then return nil, "invalid target id" end
        local val = data.val
        if type(val) ~= "number" or A.IsSecret(val) or (val ~= -1 and val ~= 0 and val ~= 1) then
            return nil, "invalid_vote"
        end
        local scope, scErr = A.ValidateScope(data.scope, "realm")
        if not scope then return nil, scErr end
        if val == 0 then val = 0 end
        local base = target .. "\t" .. tostring(val)
        if scope ~= "realm" then base = base .. "\ts=" .. scope end
        if data.signApp and data.app ~= nil then
            local app, appErr = validateApp(data.app)
            if not app then return nil, appErr end
            base = base .. "\ta=" .. app
        end
        return base
    elseif kind == "D" then
        local target = data.target
        if A.IsSecret(target) then return nil, "invalid target id" end
        if type(target) ~= "string" or target == "" then return nil, "target id required" end
        if not isValidId(target) then return nil, "invalid target id" end
        local scope, scErr = A.ValidateScope(data.scope, "realm")
        if not scope then return nil, scErr end
        local base = target
        if scope ~= "realm" then base = base .. "\ts=" .. scope end
        if data.signApp and data.app ~= nil then
            local app, appErr = validateApp(data.app)
            if not app then return nil, appErr end
            base = base .. "\ta=" .. app
        end
        return base
    end
    return nil, "unknown kind"
end

-------------------------------------------------------------------------------
--  In-Memory Indexing & Trust-Weighted Garbage Collection
-------------------------------------------------------------------------------
local function rememberTargetApp(targetId, app)
    if A.IsSecret(targetId) or type(targetId) ~= "string" or targetId == "" then return end
    if A.IsSecret(app) or type(app) ~= "string" or app == "" or app == "__unscoped__" then return end
    if idx.targetApp[targetId] == nil then
        local cap = S.TARGET_APP_CACHE_MAX or 2000
        idx.targetAppPos = (idx.targetAppPos % cap) + 1
        local oldId = idx.targetAppRing[idx.targetAppPos]
        if oldId and not idx.byId[oldId] then
            idx.targetApp[oldId] = nil
        end
        idx.targetAppRing[idx.targetAppPos] = targetId
    end
    idx.targetApp[targetId] = app
end
S.RememberTargetApp = rememberTargetApp

local function targetAppOf(targetId, rdb)
    if A.IsSecret(targetId) or type(targetId) ~= "string" or targetId == "" then return nil end
    local tgt = idx.byId[targetId]
    if tgt then
        local a = (tgt.data and tgt.data.app) or tgt.app
        if type(a) == "string" and a ~= "" and a ~= "__unscoped__" then return a end
    end
    if not rdb and isReady() then rdb = A.RealmDB() end
    local raw = rdb and rdb.envs and rdb.envs[targetId]
    if raw then
        local a = (raw.data and raw.data.app) or raw.app
        if not a and (raw.kind == "P" or raw.kind == "R") and type(raw.wire) == "string" then
            local pd = parsePayload(raw.kind, raw.wire)
            a = pd and pd.app
        end
        if type(a) == "string" and a ~= "" and a ~= "__unscoped__" then return a end
    end
    local tsMap = idx.tombstones[targetId]
    if tsMap then
        for _, dEnv in pairs(tsMap) do
            if dEnv.targetAppVerified == true then
                local da = (dEnv.data and dEnv.data.app) or dEnv.app
                if type(da) == "string" and da ~= "" and da ~= "__unscoped__" then return da end
            end
        end
    end
    return idx.targetApp[targetId]
end
S.TargetApp = targetAppOf

local function envApp(e, rdb)
    if type(e) ~= "table" then return "__unscoped__" end
    local d = e.data
    if not d and type(e.wire) == "string" then
        d = parsePayload(e.kind, e.wire)
    end
    if e.kind == "P" or e.kind == "R" then
        local a = (d and d.app) or (type(e.app) == "string" and validateApp(e.app)) or nil
        return a or "__unscoped__"
    end
    local target = (d and d.target) or (type(e.target) == "string" and e.target or nil)
    if target then
        local ta = targetAppOf(target, rdb)
        if ta then return ta end
    end
    if d and type(d.app) == "string" and validateApp(d.app) then return d.app end
    if type(e.app) == "string" and validateApp(e.app) then return e.app end
    return "__unscoped__"
end
S.EnvApp = envApp

local function rebindIndexedApp(e, newApp)
    if not e or type(newApp) ~= "string" or newApp == "" or newApp == "__unscoped__" then return end
    e.app = newApp
    if e.data then e.data.app = newApp end
    local cur = idx.indexedApp[e.id]
    if idx.byId[e.id] == e and cur ~= newApp then
        local sc = envScope(e)
        local u1, u2 = idx.d1[e.id], idx.d2[e.id]
        if cur then
            local oc = (idx.appEnvCount[cur] or 0) - 1
            idx.appEnvCount[cur] = oc > 0 and oc or nil
            partRemove(sc, cur, u1, u2)
        end
        idx.appEnvCount[newApp] = (idx.appEnvCount[newApp] or 0) + 1
        idx.indexedApp[e.id] = newApp
        partAdd(sc, newApp, u1, u2)
    end
end

local function markVoteUnattached(vEnv)
    if not vEnv or idx.unattachedSet[vEnv.id] then return end
    local ak = vEnv.author .. ":" .. vEnv.kid
    idx.unattachedSet[vEnv.id] = ak
    idx.unattachedVoteCount[ak] = (idx.unattachedVoteCount[ak] or 0) + 1
end

local function markVoteAttached(vEnv)
    if not vEnv then return end
    local ak = idx.unattachedSet[vEnv.id]
    if not ak then return end
    idx.unattachedSet[vEnv.id] = nil
    local c = (idx.unattachedVoteCount[ak] or 0) - 1
    idx.unattachedVoteCount[ak] = c > 0 and c or nil
end

local function voteBeats(newEnv, oldEnv)
    if not oldEnv then return true end
    local nTs = floor(A.Num(newEnv.ts) or 0)
    local oTs = floor(A.Num(oldEnv.ts) or 0)
    if nTs ~= oTs then return nTs > oTs end
    local nWire, oWire = newEnv.wire or "", oldEnv.wire or ""
    if nWire ~= oWire then return nWire > oWire end
    return (newEnv.sig or "") > (oldEnv.sig or "")
end

local function indexAdd(e)
    local d = e.data or parsePayload(e.kind, e.wire)
    e.data = d
    if d and d.scope then e.scope = d.scope end
    if (e.kind == "P" or e.kind == "R") and d and d.app then
        e.app = d.app
        rememberTargetApp(e.id, d.app)
    elseif (e.kind == "V" or e.kind == "D") and d and d.target then
        local authTargetApp = targetAppOf(d.target)
        local resolved = authTargetApp or (d.app and validateApp(d.app)) or (type(e.app) == "string" and validateApp(e.app)) or nil
        if resolved then
            e.app = resolved
            d.app = resolved
            if e.kind == "D" and e.targetAppVerified == true then
                rememberTargetApp(d.target, resolved)
            end
        end
    end
    idx.byId[e.id] = e
    digestAdd(e)
    local curApp = envApp(e)
    idx.indexedApp[e.id] = curApp
    idx.appEnvCount[curApp] = (idx.appEnvCount[curApp] or 0) + 1
    partAdd(envScope(e), curApp, idx.d1[e.id], idx.d2[e.id])
    local ak = e.author .. ":" .. e.kid
    if e.kind == "P" or e.kind == "R" then
        idx.authorCount[ak] = (idx.authorCount[ak] or 0) + 1
        if d and d.app then
            local appMap = idx.authorAppCount[ak]
            if not appMap then appMap = {}; idx.authorAppCount[ak] = appMap end
            appMap[d.app] = (appMap[d.app] or 0) + 1
        end
        local vt = idx.votesByTarget[e.id]
        if vt then
            for _, vEnv in pairs(vt) do
                markVoteAttached(vEnv)
                if d and d.app then rebindIndexedApp(vEnv, d.app) end
            end
        end
        if d and d.app and idx.tombstones[e.id] then
            for _, dEnv in pairs(idx.tombstones[e.id]) do
                if dEnv.author == e.author and dEnv.kid == e.kid then
                    dEnv.targetAppVerified = true
                    rebindIndexedApp(dEnv, d.app)
                end
            end
        end
    elseif e.kind == "D" then
        idx.deleteCount[ak] = (idx.deleteCount[ak] or 0) + 1
    end
    if not d then return end
    if e.kind == "P" then
        local list = idx.postsByApp[d.app]
        if not list then list = {}; idx.postsByApp[d.app] = list end
        list[#list + 1] = e.id
    elseif e.kind == "R" then
        local list = idx.repliesByRoot[d.root]
        if not list then list = {}; idx.repliesByRoot[d.root] = list end
        list[#list + 1] = e.id
    elseif e.kind == "V" then
        local vt = idx.votesByTarget[d.target]
        if not vt then vt = {}; idx.votesByTarget[d.target] = vt end
        local prev = vt[ak]
        if not prev or voteBeats(e, prev) then vt[ak] = e end
        local tgt = idx.byId[d.target]
        if not tgt or (tgt.kind ~= "P" and tgt.kind ~= "R") then
            markVoteUnattached(e)
        end
    elseif e.kind == "D" then
        local tsMap = idx.tombstones[d.target]
        if not tsMap then tsMap = {}; idx.tombstones[d.target] = tsMap end
        local prev = tsMap[ak]
        if not prev or (e.ts or 0) >= (prev.ts or 0) then
            tsMap[ak] = e
        end
    end
end

local function removeFromList(list, id)
    if not list then return end
    for i = #list, 1, -1 do
        if list[i] == id then
            table.remove(list, i)
            return
        end
    end
end

local function indexRemove(e)
    if idx.byId[e.id] ~= e then return end
    idx.byId[e.id] = nil
    local prevApp = idx.indexedApp[e.id] or envApp(e)
    local u1, u2 = idx.d1[e.id], idx.d2[e.id]
    digestRemove(e)
    if prevApp then
        local ac = (idx.appEnvCount[prevApp] or 0) - 1
        idx.appEnvCount[prevApp] = ac > 0 and ac or nil
        partRemove(envScope(e), prevApp, u1, u2)
    end
    idx.indexedApp[e.id] = nil
    local ak = e.author .. ":" .. e.kid
    local d = e.data
    if e.kind == "P" or e.kind == "R" then
        if d and d.app then rememberTargetApp(e.id, d.app) end
        local c = (idx.authorCount[ak] or 0) - 1
        idx.authorCount[ak] = c > 0 and c or nil
        if d and d.app and idx.authorAppCount[ak] then
            local ac = (idx.authorAppCount[ak][d.app] or 0) - 1
            idx.authorAppCount[ak][d.app] = ac > 0 and ac or nil
            if next(idx.authorAppCount[ak]) == nil then idx.authorAppCount[ak] = nil end
        end
        local vt = idx.votesByTarget[e.id]
        if vt then
            for _, vEnv in pairs(vt) do markVoteUnattached(vEnv) end
        end
    elseif e.kind == "D" then
        local dc = (idx.deleteCount[ak] or 0) - 1
        idx.deleteCount[ak] = dc > 0 and dc or nil
    end
    if not d then return end
    if e.kind == "P" then
        removeFromList(idx.postsByApp[d.app], e.id)
    elseif e.kind == "R" then
        removeFromList(idx.repliesByRoot[d.root], e.id)
    elseif e.kind == "V" then
        markVoteAttached(e)
        local vt = idx.votesByTarget[d.target]
        if vt and vt[ak] == e then
            vt[ak] = nil
            if next(vt) == nil then idx.votesByTarget[d.target] = nil end
        end
    elseif e.kind == "D" then
        local tsMap = idx.tombstones[d.target]
        if tsMap and tsMap[ak] == e then
            tsMap[ak] = nil
            if next(tsMap) == nil then idx.tombstones[d.target] = nil end
        end
    end
end

function S.RebuildIndex()
    idx.realm = A.ScopeTag()
    idx.groupEpoch = (idx.groupEpoch or 1) + 1
    idx.byId, idx.postsByApp, idx.repliesByRoot, idx.votesByTarget, idx.tombstones = {}, {}, {}, {}, {}
    idx.authorCount, idx.authorAppCount, idx.deleteCount, idx.unattachedSet, idx.unattachedVoteCount = {}, {}, {}, {}, {}
    idx.appEnvCount, idx.indexedApp, idx.targetApp, idx.targetAppRing, idx.targetAppPos = {}, {}, {}, {}, 0
    idx.hk, idx.d1, idx.d2, idx.envCount, idx.realmCount, idx.maxTs = {}, {}, {}, 0, 0, 0
    idx.dg1, idx.dg2, idx.v1Dg = 0, 0, { 0, 0, 0, 0 }
    idx.gDg1, idx.gDg2, idx.v1GDg, idx.guildCount, idx.friendsCount = 0, 0, { 0, 0, 0, 0 }, 0, 0
    idx.part = { realm = {}, guild = {} }
    idx.bSum = { 0, 0, 0, 0, 0, 0, 0, 0 }
    idx.bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 }
    local rdb = A.RealmDB()
    local now = A.Now()
    local inG = isCurrentlyInGuild()
    local curGuild = currentGuildName()
    local prevLastGuild = rdb.lastGuild
    local guildChanged = (not inG and rdb.hadGuild == true)
        or (curGuild ~= nil and prevLastGuild ~= nil and prevLastGuild ~= curGuild)
    rdb.hadGuild = inG and true or false
    if curGuild then rdb.lastGuild = curGuild end
    for id, e in pairs(rdb.envs) do
        if type(e) ~= "table" or not e.ts or now - e.ts > S.TTL_SECONDS then
            rdb.envs[id] = nil
        else
            local savedApp = (type(e.app) == "string" and validateApp(e.app))
                or (type(e.data) == "table" and type(e.data.app) == "string" and validateApp(e.data.app))
                or nil
            -- Always re-parse wire on SavedVariables reload so signed scope metadata is restored faithfully
            local parsed = parsePayload(e.kind, e.wire)
            if not parsed then
                rdb.envs[id] = nil
            elseif parsed.scope == "guild" and (not inG or guildChanged
                or (curGuild and e.guildName and e.guildName ~= curGuild)
                or (curGuild and not e.guildName and prevLastGuild and prevLastGuild ~= curGuild)) then
                rdb.envs[id] = nil
            else
                if (e.kind == "V" or e.kind == "D") and savedApp and not parsed.app then
                    parsed.app = savedApp
                end
                e.targetAppVerified = (e.kind == "D" and e.targetAppVerified == true and parsed.app ~= nil) and true or nil
                e.id = id
                e.app = parsed.app
                e.data = parsed
                e.scope = parsed.scope
                if parsed.scope == "guild" and curGuild and not e.guildName then e.guildName = curGuild end
                if parsed.scope == "group" then e.groupEpoch = 0 end
                indexAdd(e)
            end
        end
    end
    idx.ready = true
end

local function ensureIndex()
    if not idx.ready or idx.realm ~= A.ScopeTag() then S.RebuildIndex() end
end

function S.PurgeScope(targetScope)
    ensureIndex()
    local rdb = A.RealmDB()
    local drop = {}
    for _, e in pairs(rdb.envs) do
        if envScope(e) == targetScope then drop[#drop + 1] = e end
    end
    for i = 1, #drop do
        local e = drop[i]
        rdb.envs[e.id] = nil
        indexRemove(e)
    end
end

function S.OnGuildChanged()
    ensureIndex()
    local rdb = A.RealmDB()
    local inG = isCurrentlyInGuild()
    local curGuild = currentGuildName()
    if (not inG and rdb.hadGuild == true) or (curGuild and rdb.lastGuild and rdb.lastGuild ~= curGuild) then
        S.PurgeScope("guild")
    end
    rdb.hadGuild = inG and true or false
    if curGuild then rdb.lastGuild = curGuild end
end

function S.Digest()
    ensureIndex()
    return finalizeDigest(idx.dg1, idx.dg2, idx.realmCount), idx.realmCount, idx.maxTs
end

function S.V1Digest()
    ensureIndex()
    local dg = idx.v1Dg
    return string.format("%04x%04x%04x%04x", dg[1], dg[2], dg[3], dg[4]), idx.realmCount, idx.maxTs
end

function S.EnvCount()
    ensureIndex()
    return idx.envCount
end

function S.GuildDigest()
    ensureIndex()
    if not isCurrentlyInGuild() then return "0000000000000000", 0 end
    return finalizeDigest(idx.gDg1, idx.gDg2, idx.guildCount), idx.guildCount
end

function S.V1GuildDigest()
    ensureIndex()
    if not isCurrentlyInGuild() then return "0000000000000000", 0 end
    local gDg = idx.v1GDg
    return string.format("%04x%04x%04x%04x", gDg[1], gDg[2], gDg[3], gDg[4]), idx.guildCount
end

local STATIC_APP_TAG = {
    __unscoped__ = 0,
    scrolls = 1,
    lfg = 2,
    market = 3,
    guildcal = 4,
    presence = 5,
}
local appTagCache = {}

function S.AppTag(app)
    if type(app) ~= "string" or app == "" or app == "__unscoped__" then return 0 end
    local st = STATIC_APP_TAG[app]
    if st ~= nil then return st end
    local c = appTagCache[app]
    if c then return c end
    local t = 6 + (string.byte(Crypto.SHA256Raw("AzNet-AppTag:" .. app), 1) % 250)
    appTagCache[app] = t
    return t
end

-- D1 (scope, app) partition digests. Only "realm" and (when in guild) "guild" scopes are exposed;
-- "group" and "friends" never produce partition digests.
function S.PartitionDigests(scope)
    ensureIndex()
    scope = scope or "realm"
    if scope ~= "realm" and (scope ~= "guild" or not isCurrentlyInGuild()) then
        return { list = {}, byTag = {}, byApp = {}, restFp = 0 }
    end
    local sm = idx.part[scope] or {}
    local byApp, byTagAcc = {}, {}
    for app, p in pairs(sm) do
        if p and p.cnt and p.cnt > 0 then
            local tag = S.AppTag(app)
            local fp = finalizePart16(p.a1, p.a2, p.cnt)
            byApp[app] = { app = app, tag = tag, fp = fp, count = p.cnt }
            local ta = byTagAcc[tag]
            if not ta then
                byTagAcc[tag] = { tag = tag, a1 = p.a1, a2 = p.a2, cnt = p.cnt, apps = { app } }
            else
                ta.a1 = (ta.a1 + p.a1) % DG_MOD1
                ta.a2 = (ta.a2 + p.a2) % DG_MOD2
                ta.cnt = ta.cnt + p.cnt
                ta.apps[#ta.apps + 1] = app
            end
        end
    end
    local tags, byTag = {}, {}
    for tag, ta in pairs(byTagAcc) do
        sort(ta.apps)
        local fp = finalizePart16(ta.a1, ta.a2, ta.cnt)
        local entry = { tag = tag, fp = fp, count = ta.cnt, apps = ta.apps, a1 = ta.a1, a2 = ta.a2 }
        byTag[tag] = entry
        tags[#tags + 1] = entry
    end
    sort(tags, function(a, b)
        if a.count ~= b.count then return a.count > b.count end
        return a.tag < b.tag
    end)
    local list = {}
    local r1, r2, rCnt = 0, 0, 0
    for i = 1, #tags do
        if i <= 8 then
            list[i] = tags[i]
        else
            r1 = (r1 + tags[i].a1) % DG_MOD1
            r2 = (r2 + tags[i].a2) % DG_MOD2
            rCnt = rCnt + tags[i].count
        end
    end
    sort(list, function(a, b) return a.tag < b.tag end)
    local restFp = rCnt > 0 and finalizePart16(r1, r2, rCnt) or 0
    return { list = list, byTag = byTag, byApp = byApp, restFp = restFp }
end

-------------------------------------------------------------------------------
--  CRDT Score Computation (Sybil-Capped + Mute-Aware)
-------------------------------------------------------------------------------
function S.GetScore(targetId)
    if not isReady() or A.IsSecret(targetId) or type(targetId) ~= "string" or targetId == "" then
        return { up = 0, down = 0, raw = 0, score = 0, myVote = 0 }
    end
    ensureIndex()
    local vt = idx.votesByTarget[targetId]
    local me = S.EnsureIdentity()
    local myKey = me.author .. ":" .. me.kid
    local up, down, unverifiedNet, verifiedNet, myVote = 0, 0, 0, 0, 0
    if vt then
        for voterKey, env in pairs(vt) do
            local v = env.data and env.data.val or 0
            if voterKey == myKey then myVote = v end
            if v ~= 0 and not S.IsMuted(env.author, env.kid) then
                if v > 0 then up = up + 1 else down = down + 1 end
                local trust = S.AuthorTrust(env.author, env.kid)
                if trust >= S.TRUST_WITNESSED or voterKey == myKey then
                    verifiedNet = verifiedNet + v
                else
                    unverifiedNet = unverifiedNet + v
                end
            end
        end
    end
    -- Cap unverified vote influence in [-UNVERIFIED_VOTE_CAP, +UNVERIFIED_VOTE_CAP]
    local cappedUnv = max(-S.UNVERIFIED_VOTE_CAP, min(S.UNVERIFIED_VOTE_CAP, unverifiedNet))
    local effective = verifiedNet + cappedUnv
    return {
        up = up,
        down = down,
        raw = up - down,
        score = effective,
        myVote = myVote,
    }
end

local function hasInstalledApps()
    return type(A.HasRegisteredApps) == "function" and A.HasRegisteredApps() == true
end

local function isInstalledApp(app)
    return type(app) == "string" and app ~= "" and app ~= "__unscoped__"
        and type(A.IsAppRegistered) == "function" and A.IsAppRegistered(app) == true
end

local function foreignEnvStats()
    local total, maxApp = 0, 0
    for app, cnt in pairs(idx.appEnvCount) do
        if cnt and cnt > 0 and not isInstalledApp(app) then
            total = total + cnt
            if cnt > maxApp then maxApp = cnt end
        end
    end
    return total, maxApp
end

local function retentionPriority(e, now)
    if S.IsMuted(e.author, e.kid) then return -1e12 + (e.ts or 0) end
    local trust = max(0, S.AuthorTrust(e.author, e.kid))
    local sc = (e.kind == "P" or e.kind == "R") and S.GetScore(e.id).score or 0
    local kindBonus = (e.kind == "P" and 7200) or (e.kind == "R" and 3600) or (e.kind == "D" and 5400) or 0
    return trust * 1e8 + sc * 1800 + kindBonus + (e.ts or now)
end

local function computeAuthorWaterLevel(authorCounts, targetKeep)
    local arr = {}
    for _, c in pairs(authorCounts) do
        if c > 0 then arr[#arr + 1] = c end
    end
    if #arr == 0 then return 1 end
    sort(arr)
    local rem = max(0, targetKeep)
    local wAuth = 1
    local n = #arr
    for i = 1, n do
        local left = n - i + 1
        local share = max(1, floor(rem / left))
        if arr[i] <= share then
            rem = rem - arr[i]
            wAuth = arr[i]
        else
            wAuth = share
            break
        end
    end
    return max(1, wAuth)
end

local function sortBucketAuthorFair(list, appOf, cmpPrioAsc, isForeignBucket)
    if #list <= 1 then return end
    local byAuth, authKeys = {}, {}
    for i = 1, #list do
        local e = list[i]
        local ak = (e.author or "") .. ":" .. (e.kid or "")
        local ag = byAuth[ak]
        if not ag then
            ag = {}
            byAuth[ak] = ag
            authKeys[#authKeys + 1] = ak
        end
        ag[#ag + 1] = e
    end
    local aHeight = {}
    for i = 1, #authKeys do
        local ag = byAuth[authKeys[i]]
        if #ag > 1 then sort(ag, cmpPrioAsc) end
        local len = #ag
        for j = 1, len do
            aHeight[ag[j]] = len - j + 1
        end
    end
    local sHeight = nil
    if isForeignBucket then
        sHeight = {}
        local bySlug, slugKeys = {}, {}
        for i = 1, #list do
            local e = list[i]
            local sl = appOf[e] or "__unscoped__"
            local sg = bySlug[sl]
            if not sg then
                sg = {}
                bySlug[sl] = sg
                slugKeys[#slugKeys + 1] = sl
            end
            sg[#sg + 1] = e
        end
        for i = 1, #slugKeys do
            local sg = bySlug[slugKeys[i]]
            if #sg > 1 then sort(sg, cmpPrioAsc) end
            local len = #sg
            for j = 1, len do
                sHeight[sg[j]] = len - j + 1
            end
        end
    end
    sort(list, function(a, b)
        local ha, hb = aHeight[a] or 0, aHeight[b] or 0
        if ha ~= hb then return ha > hb end
        if sHeight then
            local sa, sb = sHeight[a] or 0, sHeight[b] or 0
            if sa ~= sb then return sa > sb end
        end
        return cmpPrioAsc(a, b)
    end)
end

local function trimForeignSoftPool(dropNeed, protectEnv, rdb, now)
    if dropNeed <= 0 then return end
    local muted, unverified = {}, {}
    local prio, appOf = {}, {}
    for _, e in pairs(rdb.envs) do
        if e ~= protectEnv then
            local a = envApp(e, rdb)
            if not isInstalledApp(a) then
                if S.IsMuted(e.author, e.kid) then
                    prio[e] = retentionPriority(e, now)
                    appOf[e] = a
                    muted[#muted + 1] = e
                elseif max(0, S.AuthorTrust(e.author, e.kid)) < S.TRUST_DIRECT then
                    prio[e] = retentionPriority(e, now)
                    appOf[e] = a
                    unverified[#unverified + 1] = e
                end
            end
        end
    end
    local function cmpPrioAsc(a, b)
        local pa, pb = prio[a], prio[b]
        if pa ~= pb then return pa < pb end
        return (a.id or "") < (b.id or "")
    end
    local maxTsEvicted = false
    local function dropFrom(tier, fairSort)
        if dropNeed <= 0 or #tier == 0 then return end
        if fairSort then
            sortBucketAuthorFair(tier, appOf, cmpPrioAsc, true)
        elseif #tier > 1 then
            sort(tier, cmpPrioAsc)
        end
        local n = min(dropNeed, #tier)
        for i = 1, n do
            local e = tier[i]
            if envScope(e) == "realm" and (e.ts or 0) >= idx.maxTs then maxTsEvicted = true end
            rdb.envs[e.id] = nil
            indexRemove(e)
            S.stats.evicted = S.stats.evicted + 1
        end
        dropNeed = dropNeed - n
    end
    dropFrom(muted, false)
    dropFrom(unverified, true)
    if maxTsEvicted then
        local newMax = 0
        for _, e in pairs(rdb.envs) do
            if envScope(e) == "realm" and (e.ts or 0) > newMax then newMax = e.ts or 0 end
        end
        idx.maxTs = newMax
    end
end

function S.GarbageCollect()
    ensureIndex()
    local rdb = A.RealmDB()
    local now = A.Now()
    local live = {}
    local expired = {}
    local maxTsEvicted = false
    local function evictOne(e)
        if envScope(e) == "realm" and (e.ts or 0) >= idx.maxTs then maxTsEvicted = true end
        rdb.envs[e.id] = nil
        indexRemove(e)
        S.stats.evicted = S.stats.evicted + 1
    end
    for _, e in pairs(rdb.envs) do
        if now - (e.ts or 0) > S.TTL_SECONDS then
            expired[#expired + 1] = e
        else
            live[#live + 1] = e
        end
    end
    for i = 1, #expired do
        evictOne(expired[i])
    end
    if #live > S.MAX_ENVS then
        local gcTarget = max(0, floor(S.MAX_ENVS * 0.95))
        local needDrop = #live - gcTarget
        local hasInst = hasInstalledApps()
        local prio, appOf, bucketOf = {}, {}, {}
        local muted, unverified, direct = {}, {}, {}
        local authorLiveCnt, authorSlugs, authorSlugCnt = {}, {}, {}
        for i = 1, #live do
            local e = live[i]
            prio[e] = retentionPriority(e, now)
            local app = envApp(e, rdb)
            appOf[e] = app
            local bkt = hasInst and (isInstalledApp(app) and app or "__foreign__") or app
            bucketOf[e] = bkt
            if S.IsMuted(e.author, e.kid) then
                muted[#muted + 1] = e
            else
                local ak = (e.author or "") .. ":" .. (e.kid or "")
                authorLiveCnt[ak] = (authorLiveCnt[ak] or 0) + 1
                if app ~= "__unscoped__" then
                    local sm = authorSlugs[ak]
                    if not sm then sm = {}; authorSlugs[ak] = sm end
                    if not sm[app] then
                        sm[app] = true
                        authorSlugCnt[ak] = (authorSlugCnt[ak] or 0) + 1
                    end
                end
                if max(0, S.AuthorTrust(e.author, e.kid)) < S.TRUST_DIRECT then
                    unverified[#unverified + 1] = e
                else
                    direct[#direct + 1] = e
                end
            end
        end
        local function cmpPrioAsc(a, b)
            local pa, pb = prio[a], prio[b]
            if pa ~= pb then return pa < pb end
            return (a.id or "") < (b.id or "")
        end
        if needDrop > 0 and #muted > 0 then
            sort(muted, cmpPrioAsc)
            local n = min(needDrop, #muted)
            for i = 1, n do
                evictOne(muted[i])
            end
            needDrop = needDrop - n
        end
        local totalUnmutedTarget = max(0, (#unverified + #direct) - needDrop)
        local wAuth = computeAuthorWaterLevel(authorLiveCnt, totalUnmutedTarget)
        local outlierCap = max(wAuth * 2, wAuth + 5, S.QUOTA_UNVERIFIED_PER_APP)

        local function computeInstalledFloors(poolCounts, baseByBucket, poolKeepBudget, totalReserve)
            local floors = {}
            if not hasInst or totalReserve <= 0 or poolKeepBudget <= 0 then return floors end
            local instList, seen = {}, {}
            for b, cnt in pairs(poolCounts) do
                if b ~= "__foreign__" and cnt > 0 then
                    seen[b] = true
                    instList[#instList + 1] = { b = b, tot = cnt + ((baseByBucket and baseByBucket[b]) or 0) }
                end
            end
            if baseByBucket then
                for b, cnt in pairs(baseByBucket) do
                    if b ~= "__foreign__" and cnt > 0 and not seen[b] then
                        instList[#instList + 1] = { b = b, tot = cnt }
                    end
                end
            end
            if #instList == 0 then return floors end
            sort(instList, function(a, b)
                if a.tot ~= b.tot then return a.tot < b.tot end
                return a.b < b.b
            end)
            local remRes = totalReserve
            local nInst = #instList
            local targetTot = {}
            for i = 1, nInst do
                local left = nInst - i + 1
                local q = floor(remRes / left)
                local r = remRes % left
                local want = q + (i <= r and 1 or 0)
                local grant = min(instList[i].tot, want)
                targetTot[instList[i].b] = grant
                remRes = remRes - grant
            end
            local sumFloor = 0
            for b, cnt in pairs(poolCounts) do
                if b ~= "__foreign__" and targetTot[b] then
                    local baseCnt = (baseByBucket and baseByBucket[b]) or 0
                    local f = min(cnt, max(0, targetTot[b] - baseCnt))
                    floors[b] = f
                    sumFloor = sumFloor + f
                end
            end
            if sumFloor > poolKeepBudget and sumFloor > 0 then
                -- Max-min water-fill clamping from the highest floors downward so small installed apps keep their items
                local keys = {}
                for b, f in pairs(floors) do
                    if f > 0 then keys[#keys + 1] = b end
                end
                sort(keys)
                local excess = sumFloor - poolKeepBudget
                while excess > 0 and #keys > 0 do
                    local maxF, secondF = 0, 0
                    for i = 1, #keys do
                        local f = floors[keys[i]] or 0
                        if f > maxF then
                            secondF = maxF
                            maxF = f
                        elseif f < maxF and f > secondF then
                            secondF = f
                        end
                    end
                    if maxF <= 0 then break end
                    local topK = {}
                    for i = 1, #keys do
                        if (floors[keys[i]] or 0) == maxF then topK[#topK + 1] = keys[i] end
                    end
                    local step = max(1, maxF - secondF)
                    local need = #topK * step
                    if excess >= need then
                        for i = 1, #topK do floors[topK[i]] = floors[topK[i]] - step end
                        excess = excess - need
                    else
                        local q = floor(excess / #topK)
                        local r = excess % #topK
                        for i = 1, #topK do
                            local subN = q + (i > (#topK - r) and 1 or 0)
                            floors[topK[i]] = floors[topK[i]] - subN
                        end
                        excess = 0
                    end
                end
            end
            return floors
        end

        local function evictFairShare(pool, dropCount, baseByBucket)
            if dropCount <= 0 or #pool == 0 then return end
            local poolCounts = {}
            for i = 1, #pool do
                local b = bucketOf[pool[i]]
                poolCounts[b] = (poolCounts[b] or 0) + 1
            end
            local reserveTotal = hasInst and min(totalUnmutedTarget, floor(S.MAX_ENVS * S.INSTALLED_RESERVE_RATIO)) or 0
            local minKeepBucket = computeInstalledFloors(poolCounts, baseByBucket, max(0, #pool - dropCount), reserveTotal)
            local bucketRem = {}
            for b, cnt in pairs(poolCounts) do bucketRem[b] = cnt end

            -- Step 1: Author-first water-filling on multi-slug sybil splitters & heavy single-author outliers.
            local droppedSet = {}
            local dropLeft = dropCount
            local outlierGroups, outlierAuthors, outlierCapByAuth = {}, {}, {}
            for i = 1, #pool do
                local e = pool[i]
                local ak = (e.author or "") .. ":" .. (e.kid or "")
                local totA = authorLiveCnt[ak] or 0
                local slugsA = authorSlugCnt[ak] or 0
                if (slugsA > 1 and totA > wAuth) or (totA > outlierCap) then
                    local ag = outlierGroups[ak]
                    if not ag then
                        ag = {}
                        outlierGroups[ak] = ag
                        outlierAuthors[#outlierAuthors + 1] = ak
                        outlierCapByAuth[ak] = wAuth
                    end
                    ag[#ag + 1] = e
                end
            end
            if #outlierAuthors > 0 then
                local outIdx = {}
                for i = 1, #outlierAuthors do
                    local ak = outlierAuthors[i]
                    sort(outlierGroups[ak], cmpPrioAsc)
                    outIdx[ak] = 1
                end
                sort(outlierAuthors)
                while dropLeft > 0 do
                    local maxCur = -1
                    for i = 1, #outlierAuthors do
                        local ak = outlierAuthors[i]
                        local cur = authorLiveCnt[ak] or 0
                        if cur > (outlierCapByAuth[ak] or wAuth) and outIdx[ak] <= #outlierGroups[ak] then
                            if cur > maxCur then maxCur = cur end
                        end
                    end
                    if maxCur < 0 then break end
                    local topAuth = {}
                    for i = 1, #outlierAuthors do
                        local ak = outlierAuthors[i]
                        if (authorLiveCnt[ak] or 0) == maxCur and outIdx[ak] <= #outlierGroups[ak] then
                            topAuth[#topAuth + 1] = ak
                        end
                    end
                    if #topAuth > 1 then
                        sort(topAuth, function(a, b)
                            return cmpPrioAsc(outlierGroups[a][outIdx[a]], outlierGroups[b][outIdx[b]])
                        end)
                    end
                    local progressed = false
                    for i = 1, #topAuth do
                        if dropLeft <= 0 then break end
                        local ak = topAuth[i]
                        local ag = outlierGroups[ak]
                        while outIdx[ak] <= #ag do
                            local cand = ag[outIdx[ak]]
                            outIdx[ak] = outIdx[ak] + 1
                            local b = bucketOf[cand]
                            if (bucketRem[b] or 0) > (minKeepBucket[b] or 0) then
                                droppedSet[cand] = true
                                evictOne(cand)
                                bucketRem[b] = bucketRem[b] - 1
                                authorLiveCnt[ak] = (authorLiveCnt[ak] or 1) - 1
                                dropLeft = dropLeft - 1
                                progressed = true
                                break
                            end
                        end
                    end
                    if not progressed then break end
                end
            end
            if dropLeft <= 0 then return end

            -- Step 2: Bucket max-min water-filling with author-height eviction ordering inside each bucket.
            local groups, buckets, base, keep = {}, {}, {}, {}
            for i = 1, #pool do
                local e = pool[i]
                if not droppedSet[e] then
                    local b = bucketOf[e]
                    local g = groups[b]
                    if not g then
                        g = {}
                        groups[b] = g
                        buckets[#buckets + 1] = b
                        base[b] = (baseByBucket and baseByBucket[b]) or 0
                    end
                    g[#g + 1] = e
                end
            end
            for i = 1, #buckets do
                local b = buckets[i]
                local g = groups[b]
                sortBucketAuthorFair(g, appOf, cmpPrioAsc, b == "__foreign__")
                keep[b] = #g
            end
            local function enforceBucketPass(respectFloors)
                while dropLeft > 0 do
                    local maxTotal, secondMax = -1, 0
                    for i = 1, #buckets do
                        local b = buckets[i]
                        local floorB = respectFloors and (minKeepBucket[b] or 0) or 0
                        if keep[b] > floorB then
                            local tot = base[b] + keep[b]
                            if tot > maxTotal then maxTotal = tot end
                        end
                    end
                    if maxTotal < 0 then break end
                    local topBuckets = {}
                    local minSlack = nil
                    for i = 1, #buckets do
                        local b = buckets[i]
                        local floorB = respectFloors and (minKeepBucket[b] or 0) or 0
                        local slack = keep[b] - floorB
                        if slack > 0 then
                            local tot = base[b] + keep[b]
                            if tot == maxTotal then
                                topBuckets[#topBuckets + 1] = b
                                if not minSlack or slack < minSlack then minSlack = slack end
                            elseif tot > secondMax then
                                secondMax = tot
                            end
                        end
                    end
                    if #topBuckets == 0 or not minSlack then break end
                    local gap = maxTotal - secondMax
                    local step = min(gap > 0 and gap or minSlack, minSlack)
                    local needed = #topBuckets * step
                    if dropLeft >= needed then
                        for i = 1, #topBuckets do
                            local b = topBuckets[i]
                            keep[b] = keep[b] - step
                        end
                        dropLeft = dropLeft - needed
                    else
                        local q = floor(dropLeft / #topBuckets)
                        local rem = dropLeft % #topBuckets
                        if q > 0 then
                            for i = 1, #topBuckets do
                                local b = topBuckets[i]
                                keep[b] = keep[b] - q
                            end
                        end
                        if rem > 0 then
                            sort(topBuckets, function(a, b)
                                local ga, gb = groups[a], groups[b]
                                local ea = ga[(#ga - keep[a]) + 1]
                                local eb = gb[(#gb - keep[b]) + 1]
                                return cmpPrioAsc(ea, eb)
                            end)
                            for i = 1, rem do
                                local b = topBuckets[i]
                                keep[b] = keep[b] - 1
                            end
                        end
                        dropLeft = 0
                    end
                end
            end
            enforceBucketPass(true)
            if dropLeft > 0 then enforceBucketPass(false) end
            for i = 1, #buckets do
                local b = buckets[i]
                local g = groups[b]
                local toDrop = #g - keep[b]
                for j = 1, toDrop do
                    evictOne(g[j])
                end
            end
        end

        if needDrop > 0 then
            if #unverified <= needDrop then
                for i = 1, #unverified do
                    local e = unverified[i]
                    local ak = (e.author or "") .. ":" .. (e.kid or "")
                    authorLiveCnt[ak] = max(0, (authorLiveCnt[ak] or 1) - 1)
                    evictOne(e)
                end
                needDrop = needDrop - #unverified
                if needDrop > 0 then
                    wAuth = computeAuthorWaterLevel(authorLiveCnt, max(0, #direct - needDrop))
                    outlierCap = max(wAuth * 2, wAuth + 5, S.QUOTA_UNVERIFIED_PER_APP)
                    evictFairShare(direct, needDrop, nil)
                end
            else
                local baseByBucket = {}
                for i = 1, #direct do
                    local b = bucketOf[direct[i]]
                    baseByBucket[b] = (baseByBucket[b] or 0) + 1
                end
                evictFairShare(unverified, needDrop, baseByBucket)
            end
        end
    end
    if maxTsEvicted then
        local newMax = 0
        for _, e in pairs(rdb.envs) do
            if envScope(e) == "realm" and (e.ts or 0) > newMax then newMax = e.ts or 0 end
        end
        idx.maxTs = newMax
    end
end

-------------------------------------------------------------------------------
--  Envelope Verification & Ingestion (Cheap-First 11-Step Pipeline)
-------------------------------------------------------------------------------
local decorateView

function S.IngestEnvelope(env, directSender)
    ensureIndex()
    -- 1) Envelope table, kind, and field bounds (#wire <= MAX_BODY_WIRE_INGEST)
    if type(env) ~= "table" then S.stats.rejectedSchema = S.stats.rejectedSchema + 1; return false, "bad env" end
    local kind = env.kind
    if kind ~= "P" and kind ~= "R" and kind ~= "V" and kind ~= "D" then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "unknown kind"
    end
    local declScope = nil
    if env.scope ~= nil then
        local vs, scErr = A.ValidateScope(env.scope, nil)
        if not vs then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, scErr
        end
        declScope = vs
    end
    local author = A.NormalizeAuthor(env.author)
    local kid = type(env.kid) == "string" and env.kid or nil
    local ts = A.Num(env.ts) and floor(env.ts) or nil
    local pow = type(env.pow) == "string" and env.pow or "A"
    local sig = type(env.sig) == "string" and env.sig or nil
    local wire = type(env.wire) == "string" and env.wire or nil
    if not (author and kid and ts and sig and wire) or #wire > MAX_BODY_WIRE_INGEST then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "invalid fields"
    end

    -- 2) Deterministic ID match
    local expectedId = S.MakeEnvId(kind, author, kid, ts, wire)
    if env.id and env.id ~= expectedId then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "id mismatch"
    end

    -- 3) Session negative cache
    local rejKey = itemKey(expectedId, ts)
    if rejectHas(rejKey) then
        S.stats.rejectedCached = S.stats.rejectedCached + 1
        return false, "rejected before"
    end

    -- 4) Timestamp window
    local wScope = quickWireScope(wire)
    local now = A.Now()
    if ts > now + S.MAX_SKEW or now - ts > S.TTL_SECONDS then
        S.stats.rejectedSkew = S.stats.rejectedSkew + 1
        -- too old stays too old; a future timestamp becomes valid, so remember that one only briefly
        rejectRemember(rejKey, (ts > now + S.MAX_SKEW) and 120 or nil, wScope)
        return false, "timestamp out of window"
    end

    -- 5) Duplicate / LWW-V / out-of-order tombstone check
    local rdb = A.RealmDB()
    local ak = author .. ":" .. kid
    local existing = rdb.envs[expectedId]
    if existing then
        if kind == "V" and voteBeats(env, existing) then
            -- Fall through to full verification before replacing
        else
            S.stats.duplicate = S.stats.duplicate + 1
            if kind == "V" and ts < existing.ts then
                local maxVoteTabs = 1 + ((wScope ~= "realm") and 1 or 0) + (find(wire, "\ta=", 1, true) and 1 or 0)
                local tabs = 0
                for _ in gmatch(wire, "\t") do tabs = tabs + 1 end
                if tabs <= maxVoteTabs then rejectRemember(rejKey, nil, wScope) end
            end
            return false, "duplicate"
        end
    elseif (kind == "P" or kind == "R") and idx.tombstones[expectedId] and idx.tombstones[expectedId][ak]
        and envScope(idx.tombstones[expectedId][ak]) == wScope then
        S.stats.duplicate = S.stats.duplicate + 1
        rejectRemember(rejKey, nil, wScope)
        return false, "duplicate"
    end

    -- 6) Cheap O(1) cert lookup, cert.pub mismatch, and refused-key check
    local cert = S.GetCert(author, kid)
    local pub = type(env.pub) == "string" and env.pub or nil
    if cert and pub and cert.pub ~= pub then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "key mismatch"
    end
    if not cert and cacheHas(idx.rejKeys, "rejKeyCount", ak) then
        S.stats.rejectedCached = S.stats.rejectedCached + 1
        rejectRemember(rejKey, nil, wScope)
        return false, "rejected key"
    end

    -- 7) Proof-of-Work check on posts & replies
    local needBits = (kind == "P" or kind == "R") and S.POW_POST_BITS or 0
    if needBits > 0 then
        local stem = S.EnvStem(kind, author, kid, ts, wire)
        if not Crypto.VerifyPoW(stem, pow, needBits) then
            S.stats.rejectedPoW = S.stats.rejectedPoW + 1
            return false, "insufficient PoW"
        end
    end

    -- 8) Parse & sanitize payload (including R.root/R.parent, explicit app & signed scope) before expensive public-key verify
    local parsed = parsePayload(kind, wire)
    if not parsed then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        -- (not for votes: their id covers the target only, so a forged body must not shadow the real vote;
        --  and never negative-cache items carrying C1 trailing extension fields)
        local baseTabs = (kind == "P" and 4) or (kind == "R" and 3) or (kind == "V" and 1) or 0
        if wScope ~= "realm" then baseTabs = baseTabs + 1 end
        if (kind == "V" or kind == "D") and find(wire, "\ta=", 1, true) then baseTabs = baseTabs + 1 end
        local tabs = 0
        for _ in gmatch(wire, "\t") do tabs = tabs + 1 end
        if kind ~= "V" and tabs <= baseTabs then rejectRemember(rejKey, nil, wScope) end
        return false, "malformed payload"
    end
    -- declScope comes from the unsigned outer E frame tag: never negative-cache on mismatch (prevents relay censorship)
    if declScope and declScope ~= parsed.scope then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "malformed payload"
    end
    local pScope = parsed.scope or "realm"
    local effApp = nil
    if kind == "P" or kind == "R" then
        effApp = parsed.app
        if kind == "R" then
            local rootEnv = idx.byId[parsed.root]
            if rootEnv and envScope(rootEnv) ~= pScope then
                S.stats.rejectedSchema = S.stats.rejectedSchema + 1
                return false, "malformed payload"
            end
        end
    elseif kind == "V" or kind == "D" then
        if kind == "V" and existing and envScope(existing) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
        local tgtEnv = (kind == "V") and idx.byId[parsed.target] or rdb.envs[parsed.target]
        if tgtEnv and envScope(tgtEnv) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
        local knownApp = targetAppOf(parsed.target, rdb)
        if parsed.app and knownApp and parsed.app ~= knownApp then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
        local hintApp = (not A.IsSecret(env.app) and type(env.app) == "string") and validateApp(env.app) or nil
        effApp = knownApp or parsed.app or hintApp or nil
    end

    -- 9) Delete tombstone authorization: ONLY the original author+kid may delete their own stored envelope
    if kind == "D" then
        local targetEnv = rdb.envs[parsed.target]
        if targetEnv and (targetEnv.author ~= author or targetEnv.kid ~= kid) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            rejectRemember(rejKey, nil, pScope)
            return false, "unauthorized delete"
        end
    end

    -- 10) Per-app + global P+R, D, unattached-V, and receive-side soft quotas (skipped on LWW-V replacement)
    local normDirect = directSender and A.NormalizeAuthor(directSender) or nil
    if not existing then
        local effTrust = cert and (cert.trust or S.TRUST_GOSSIP) or S.TRUST_GOSSIP
        if effTrust < S.TRUST_DIRECT then
            local pin = rdb.pins[author]
            local effPub = pub or (cert and cert.pub)
            if (normDirect and normDirect == author)
                or (pin and effPub and pin.pub == effPub and (not cert or cert.pub == effPub)) then
                effTrust = S.TRUST_DIRECT
            end
        end
        local isVerified = effTrust >= S.TRUST_WITNESSED
        if kind == "P" or kind == "R" then
            local appQuota = isVerified and S.QUOTA_VERIFIED_PER_APP or S.QUOTA_UNVERIFIED_PER_APP
            local globalQuota = isVerified and S.QUOTA_VERIFIED_GLOBAL or S.QUOTA_UNVERIFIED_GLOBAL
            local appMap = idx.authorAppCount[ak]
            local appCnt = (appMap and appMap[parsed.app]) or 0
            local globalCnt = idx.authorCount[ak] or 0
            if appCnt >= appQuota or globalCnt >= globalQuota then
                S.stats.rejectedQuota = S.stats.rejectedQuota + 1
                rejectRemember(rejKey, nil, pScope)
                return false, "author quota exceeded"
            end
        elseif kind == "D" then
            local dQuota = isVerified and S.QUOTA_DELETE_VERIFIED or S.QUOTA_DELETE_UNVERIFIED
            if (idx.deleteCount[ak] or 0) >= dQuota then
                S.stats.rejectedQuota = S.stats.rejectedQuota + 1
                rejectRemember(rejKey, nil, pScope)
                return false, "author quota exceeded"
            end
        elseif kind == "V" then
            local tgt = idx.byId[parsed.target]
            if not tgt or (tgt.kind ~= "P" and tgt.kind ~= "R") then
                local vQuota = isVerified and S.QUOTA_UNATTACHED_VOTE_VERIFIED or S.QUOTA_UNATTACHED_VOTE_UNVERIFIED
                if (idx.unattachedVoteCount[ak] or 0) >= vQuota then
                    S.stats.rejectedQuota = S.stats.rejectedQuota + 1
                    rejectRemember(rejKey, nil, pScope)
                    return false, "author quota exceeded"
                end
            end
        end
        local checkApp = effApp or "__unscoped__"
        if hasInstalledApps() and not isInstalledApp(checkApp) and author ~= A.PlayerFullName() then
            local softStart = max(1, floor(S.MAX_ENVS * S.SOFT_QUOTA_PRESSURE))
            if idx.envCount >= softStart then
                local foreignCap = max(1, S.MAX_ENVS - floor(S.MAX_ENVS * S.INSTALLED_RESERVE_RATIO))
                local fCnt, maxFA = foreignEnvStats()
                local myFA = idx.appEnvCount[checkApp] or 0
                if fCnt >= foreignCap and effTrust < S.TRUST_DIRECT and myFA >= maxFA then
                    S.stats.rejectedSoftQuota = S.stats.rejectedSoftQuota + 1
                    rejectRemember(rejKey, 60, pScope)
                    return false, "app soft quota exceeded"
                end
            end
        end
    end

    -- 11) KeyId, ValidatePubKey, Crypto.Verify, AdmitKey, and post-verify TRUST_DIRECT promotion
    local signMsg = S.EnvSignString(kind, author, kid, ts, pow, wire)
    if not cert then
        if not pub or Crypto.KeyId(pub) ~= kid or not Crypto.ValidatePubKey(pub) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "missing key"
        end
        if not Crypto.Verify(pub, signMsg, sig) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "invalid signature"
        end
        local _, why = S.AdmitKey(author, kid, pub, ts, nil, directSender)
        cert = S.GetCert(author, kid)
        if not cert then
            rejectRemember(rejKey, nil, pScope)
            return false, why or "key refused"
        end
    else
        if not Crypto.Verify(cert.pub, signMsg, sig) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "invalid signature"
        end
        if normDirect and normDirect == author and (cert.trust or 0) < S.TRUST_DIRECT then
            cert.trust = S.TRUST_DIRECT
            A.Emit("cert", certSnapshot(cert))
        end
    end

    if effApp then parsed.app = effApp end
    local stored = {
        id = expectedId,
        kind = kind,
        scope = pScope,
        app = effApp,
        author = author,
        kid = kid,
        pub = cert.pub,
        ts = ts,
        pow = pow,
        sig = sig,
        wire = wire,
        data = parsed,
        guildName = (pScope == "guild") and currentGuildName() or nil,
        groupEpoch = (pScope == "group") and (env.groupEpoch or idx.groupEpoch) or nil,
    }
    if pScope == "guild" then
        local cg = currentGuildName()
        if cg then rdb.lastGuild = cg end
        if isCurrentlyInGuild() then rdb.hadGuild = true end
    end
    if existing then indexRemove(existing) end   -- a vote replaced by its newer version
    if kind == "P" or kind == "R" then
        -- Drop any prior unattached votes whose signed scope or signed app conflicts with the newly arrived target
        local vt = idx.votesByTarget[expectedId]
        if vt then
            local mismatched = nil
            for _, vEnv in pairs(vt) do
                local vw = type(vEnv.wire) == "string" and parsePayload("V", vEnv.wire) or nil
                if envScope(vEnv) ~= pScope or (vw and vw.app and vw.app ~= parsed.app) then
                    mismatched = mismatched or {}
                    mismatched[#mismatched + 1] = vEnv
                end
            end
            if mismatched then
                for i = 1, #mismatched do
                    rdb.envs[mismatched[i].id] = nil
                    indexRemove(mismatched[i])
                end
            end
        end
    end
    rdb.envs[expectedId] = stored
    indexAdd(stored)
    S.stats.accepted = S.stats.accepted + 1

    local victimSnap = nil
    if kind == "D" then
        -- Remove body of deleted target if present, preserving tombstone & target app attribution
        local victim = rdb.envs[parsed.target]
        if victim and victim.author == author and victim.kid == kid and envScope(victim) == pScope then
            local vd = victim.data
            local vApp = vd and vd.app or nil
            if vApp then
                stored.targetAppVerified = true
                rememberTargetApp(victim.id, vApp)
                rebindIndexedApp(stored, vApp)
            end
            victimSnap = {
                id = victim.id,
                kind = victim.kind,
                scope = envScope(victim),
                ts = victim.ts,
                author = victim.author,
                shortAuthor = A.ShortName(victim.author),
                kid = victim.kid,
                app = vApp,
                board = vd and vd.board or nil,
                title = vd and vd.title or nil,
                root = vd and vd.root or nil,
                parent = vd and vd.parent or nil,
            }
            rdb.envs[parsed.target] = nil
            indexRemove(victim)
        end
    end
    if hasInstalledApps() then
        local softStart = max(1, floor(S.MAX_ENVS * S.SOFT_QUOTA_PRESSURE))
        if idx.envCount >= softStart then
            local foreignCap = max(1, S.MAX_ENVS - floor(S.MAX_ENVS * S.INSTALLED_RESERVE_RATIO))
            local fCnt = foreignEnvStats()
            if fCnt > foreignCap then
                local smoothDrop = min(fCnt - foreignCap, idx.envCount - softStart + 1)
                trimForeignSoftPool(smoothDrop, stored, rdb, now)
            end
        end
    end
    if idx.envCount > S.MAX_ENVS then S.GarbageCollect() end

    if kind == "P" then
        A.Emit("post", decorateView(stored))
    elseif kind == "R" then
        A.Emit("reply", decorateView(stored))
    elseif kind == "V" then
        local tgt = rdb.envs[parsed.target]
        A.Emit("vote", {
            id = stored.id,
            kind = "V",
            scope = pScope,
            ts = stored.ts,
            author = stored.author,
            shortAuthor = A.ShortName(stored.author),
            kid = stored.kid,
            target = parsed.target,
            val = parsed.val,
            app = (tgt and tgt.data and tgt.data.app) or nil,
        })
    elseif kind == "D" then
        A.Emit("delete", {
            id = stored.id,
            kind = "D",
            scope = pScope,
            ts = stored.ts,
            author = stored.author,
            shortAuthor = A.ShortName(stored.author),
            kid = stored.kid,
            target = parsed.target,
            app = (victimSnap and victimSnap.app) or nil,
        }, victimSnap)
    end
    return true, stored
end

-------------------------------------------------------------------------------
--  Local Authoring Helpers (Sign + Mint PoW + Store)
-------------------------------------------------------------------------------
function S.CreateSigned(kind, data)
    ensureIndex()
    if type(data) ~= "table" then return nil, "options table required" end
    local useData = data
    local refGroupEpoch = nil
    local effApp = nil
    local declApp = nil
    if (kind == "V" or kind == "D") and data.app ~= nil then
        declApp = validateApp(data.app)
        if not declApp then return nil, "invalid_app" end
    end
    if kind == "R" or kind == "V" or kind == "D" then
        local refId = (kind == "R") and data.root or data.target
        local refEnv = (not A.IsSecret(refId) and type(refId) == "string") and idx.byId[refId] or nil
        if refEnv then
            local refScope = envScope(refEnv)
            if refScope == "group" then refGroupEpoch = refEnv.groupEpoch or 0 end
            local refApp = (refEnv.data and refEnv.data.app) or refEnv.app or nil
            if declApp and refApp and declApp ~= refApp then return nil, "invalid_app" end
            effApp = refApp or declApp
            if data.scope == nil then
                useData = {}
                for k, v in pairs(data) do useData[k] = v end
                useData.scope = refScope
            else
                local vs, scErr = A.ValidateScope(data.scope, nil)
                if not vs then return nil, scErr end
                if vs ~= refScope then return nil, "invalid_scope" end
            end
        elseif kind == "V" or kind == "D" then
            local knownApp = (not A.IsSecret(refId) and type(refId) == "string") and targetAppOf(refId) or nil
            if declApp and knownApp and declApp ~= knownApp then return nil, "invalid_app" end
            local hintApp = (not A.IsSecret(data._appHint) and type(data._appHint) == "string") and validateApp(data._appHint) or nil
            effApp = knownApp or declApp or hintApp or nil
        end
        if (kind == "V" or kind == "D") and data.signApp == true and effApp ~= nil then
            if useData == data then
                useData = {}
                for k, v in pairs(data) do useData[k] = v end
            end
            useData.signApp = true
            useData.app = effApp
        end
    end
    local wire, wireErr = S.BuildBodyWire(kind, useData)
    if not wire then return nil, wireErr or "content too long or empty" end
    if #wire > MAX_BODY_WIRE_AUTHOR then return nil, "content too long or empty" end
    local id = S.EnsureIdentity()
    -- Ensure monotonic timestamps for LWW votes even if clicked twice in the same second
    local ts = A.Now()
    if kind == "V" then
        local slotId = S.MakeEnvId("V", id.author, id.kid, ts, wire)
        local prev = A.RealmDB().envs[slotId]
        if prev and ts <= prev.ts then ts = prev.ts + 1 end
    end
    local needBits = (kind == "P" or kind == "R") and S.POW_POST_BITS or 0
    local stem = S.EnvStem(kind, id.author, id.kid, ts, wire)
    local pow = needBits > 0 and Crypto.MintPoW(stem, needBits) or "A"
    local sig = Crypto.Sign(id.priv, id.pub, S.EnvSignString(kind, id.author, id.kid, ts, pow, wire))
    if not sig then return nil, "signing failed" end
    local envId = S.MakeEnvId(kind, id.author, id.kid, ts, wire)
    local effScope = A.ValidateScope(useData.scope, "realm")
    local env = {
        id = envId, kind = kind, scope = effScope, app = effApp, author = id.author, kid = id.kid,
        pub = id.pub, ts = ts, pow = pow, sig = sig, wire = wire, groupEpoch = refGroupEpoch,
    }
    local ok, res = S.IngestEnvelope(env, id.author)
    if not ok then return nil, res end
    return res
end

-------------------------------------------------------------------------------
--  Social Moderation (Mute / Follow) & Rich App Queries
--  Mute hides an author from queries, threads, board counts and scores on THIS
--  client. It does not change what is stored, counted in the digest, summarised
--  or relayed (all peers must agree on those), only the retention priority.
-------------------------------------------------------------------------------
function S.Mute(authorOrKey, on)
    if not isReady() then return nil, "not_ready" end
    if A.IsSecret(authorOrKey) or type(authorOrKey) ~= "string" or authorOrKey == "" then
        return nil, "invalid mute key"
    end
    local colon = find(authorOrKey, ":", 1, true)
    local normKey
    if colon then
        local rawAuthor = sub(authorOrKey, 1, colon - 1)
        local rawKid = sub(authorOrKey, colon + 1)
        local normAuthor = A.NormalizeAuthor(rawAuthor)
        if not normAuthor or not isValidKid(rawKid) then
            return nil, "invalid mute key"
        end
        normKey = normAuthor .. ":" .. rawKid
    else
        local normAuthor = A.NormalizeAuthor(authorOrKey)
        if not normAuthor then
            return nil, "invalid mute key"
        end
        normKey = normAuthor
    end
    local rdb = A.RealmDB()
    rdb.mutes[normKey] = (on ~= false) and A.Now() or nil
    A.Emit("mute", normKey, on ~= false)
    return true
end

function S.IsMuted(author, kid)
    if not isReady() then return false end
    local normAuthor = A.NormalizeAuthor(author)
    if not normAuthor then return false end
    local mutes = A.RealmDB().mutes
    if mutes[normAuthor] then return true end
    if isValidKid(kid) and mutes[normAuthor .. ":" .. kid] then return true end
    if C_FriendList and type(C_FriendList.IsIgnored) == "function" then
        local ok, ig = A.Quiet("IsIgnored", C_FriendList.IsIgnored, A.ShortName(normAuthor))
        if ok and ig == true then return true end
    end
    return false
end

function S.MutedList()
    if not isReady() then return {} end
    local out = {}
    for k, at in pairs(A.RealmDB().mutes) do out[#out + 1] = { key = k, at = at } end
    sort(out, function(a, b) return a.key < b.key end)
    return out
end

function S.Follow(author, on)
    if not isReady() then return nil, "not_ready" end
    local norm = A.NormalizeAuthor(author)
    if not norm then return nil, "invalid author" end
    A.RealmDB().follows[norm] = (on ~= false) and A.Now() or nil
    A.Emit("follow", norm, on ~= false)
    return true
end

function S.IsFollowing(author)
    if not isReady() then return false end
    local norm = A.NormalizeAuthor(author)
    return norm ~= nil and A.RealmDB().follows[norm] ~= nil
end

function S.IsDeleted(id)
    if A.IsSecret(id) or type(id) ~= "string" or id == "" then return false end
    ensureIndex()
    local env = idx.byId[id]
    if not env then return false end
    local tsMap = idx.tombstones[id]
    if not tsMap then return false end
    local tomb = tsMap[env.author .. ":" .. env.kid]
    return tomb ~= nil and envScope(tomb) == envScope(env)
end

decorateView = function(e)
    local sc = S.GetScore(e.id)
    local trust = max(0, S.AuthorTrust(e.author, e.kid))
    local replyCount = 0
    local app = e.data and e.data.app
    local eScope = envScope(e)
    if e.kind == "P" then
        local replyIds = idx.repliesByRoot[e.id]
        if replyIds then
            for i = 1, #replyIds do
                local r = idx.byId[replyIds[i]]
                if r and r.data and r.data.app == app and envScope(r) == eScope
                    and not S.IsDeleted(r.id) and not S.IsMuted(r.author, r.kid) then
                    replyCount = replyCount + 1
                end
            end
        end
    elseif e.kind == "R" then
        local replyIds = e.data and e.data.root and idx.repliesByRoot[e.data.root]
        if replyIds then
            for i = 1, #replyIds do
                local r = idx.byId[replyIds[i]]
                if r and r.data and r.data.parent == e.id and r.data.app == app and envScope(r) == eScope
                    and not S.IsDeleted(r.id) and not S.IsMuted(r.author, r.kid) then
                    replyCount = replyCount + 1
                end
            end
        end
    end
    local tagsCopy = nil
    if e.kind == "P" then
        tagsCopy = {}
        local srcTags = e.data and e.data.tags
        if type(srcTags) == "table" then
            for i = 1, #srcTags do tagsCopy[i] = srcTags[i] end
        end
    end
    return {
        id = e.id,
        kind = e.kind,
        scope = eScope,
        author = e.author,
        shortAuthor = A.ShortName(e.author),
        kid = e.kid,
        ts = e.ts,
        trust = trust,
        verified = trust >= S.TRUST_WITNESSED,
        app = app,
        board = e.data.board,
        title = e.data.title,
        body = e.data.body,
        tags = tagsCopy,
        root = e.data.root,
        parent = e.data.parent,
        up = sc.up,
        down = sc.down,
        score = sc.score,
        rawScore = sc.raw,
        myVote = sc.myVote,
        replyCount = replyCount,
    }
end

-- HackerNews / Reddit time-decay gravity ranking
local function hotRank(view, now)
    local ageHours = max(0, (now - view.ts) / 3600)
    local trustBoost = view.verified and 0.5 or 0
    local followBoost = S.IsFollowing(view.author) and 0.75 or 0
    local s = view.score + 1 + trustBoost + followBoost + min(3, view.replyCount * 0.25)
    local sign = s >= 0 and 1 or -1
    return sign * math.abs(s) / ((ageHours + 2) ^ 1.5)
end

function S.GetPost(id)
    if not isReady() or A.IsSecret(id) or type(id) ~= "string" or id == "" then return nil end
    ensureIndex()
    local e = idx.byId[id]
    if not e or e.kind ~= "P" or S.IsDeleted(id) then return nil end
    return decorateView(e)
end

function S.GetReply(id)
    if not isReady() or A.IsSecret(id) or type(id) ~= "string" or id == "" then return nil end
    ensureIndex()
    local e = idx.byId[id]
    if not e or e.kind ~= "R" or S.IsDeleted(id) then return nil end
    return decorateView(e)
end

function S.GetItem(id)
    if not isReady() or A.IsSecret(id) or type(id) ~= "string" or id == "" then return nil end
    ensureIndex()
    local e = idx.byId[id]
    if not e or (e.kind ~= "P" and e.kind ~= "R") or S.IsDeleted(id) then return nil end
    return decorateView(e)
end

function S.QueryPosts(opts)
    if A.IsSecret(opts) or type(opts) ~= "table" then return nil, "options table required" end
    local app, appErr = validateApp(opts.app)
    if not app then return nil, appErr end
    local scopeFilter = nil
    if opts.scope ~= nil then
        local validScope, scErr = A.ValidateScope(opts.scope, nil)
        if not validScope then return nil, scErr end
        scopeFilter = validScope
    end
    if not isReady() then return {} end
    ensureIndex()

    local board = nil
    if opts.board ~= nil then
        if A.IsSecret(opts.board) or type(opts.board) ~= "string" then return {} end
        if opts.board ~= "" and opts.board ~= "all" then
            board = normalizeBoard(opts.board)
            if board == "" then return {} end
        end
    end

    local authorFilter = nil
    if opts.author ~= nil then
        if A.IsSecret(opts.author) or type(opts.author) ~= "string" then return {} end
        if opts.author ~= "" then
            authorFilter = A.NormalizeAuthor(opts.author)
            if not authorFilter then return {} end
        end
    end

    local reqTags = nil
    if opts.tag ~= nil then
        if A.IsSecret(opts.tag) or type(opts.tag) ~= "string" then return {} end
        if opts.tag ~= "" then
            local t = A.SanitizeSlug(opts.tag, MAX_TAG_LEN)
            if t == "" then return {} end
            reqTags = { t }
        end
    end
    if opts.tags ~= nil then
        if A.IsSecret(opts.tags) or type(opts.tags) ~= "table" then return {} end
        if #opts.tags > 0 then
            reqTags = reqTags or {}
            local validCount = 0
            for i = 1, #opts.tags do
                local t = A.SanitizeSlug(opts.tags[i], MAX_TAG_LEN)
                if t ~= "" then
                    validCount = validCount + 1
                    reqTags[#reqTags + 1] = t
                end
            end
            if validCount == 0 then return {} end
        end
    end

    local since = opts.since ~= nil and A.Num(opts.since) or nil
    local untilTs = opts["until"] ~= nil and A.Num(opts["until"]) or nil
    if (opts.since ~= nil and not since) or (opts["until"] ~= nil and not untilTs) then
        return {}
    end
    if since and untilTs and since > untilTs then return {} end

    local minTrust = opts.minTrust ~= nil and A.Num(opts.minTrust) or nil
    if opts.minTrust ~= nil and not minTrust then return {} end
    local followingOnly = (not A.IsSecret(opts.followingOnly) and opts.followingOnly == true)

    local sortMode = (not A.IsSecret(opts.sort) and type(opts.sort) == "string") and opts.sort or "hot"
    local limit = DEFAULT_QUERY_LIMIT
    if opts.limit ~= nil then
        local n = A.Num(opts.limit)
        if n then limit = max(0, floor(n)) end
    end
    if limit == 0 then return {} end

    local offset = 0
    if opts.offset ~= nil then
        local n = A.Num(opts.offset)
        if n then offset = max(0, floor(n)) end
    end
    local hasCursor = false
    if opts.cursor ~= nil then
        if A.IsSecret(opts.cursor) or type(opts.cursor) ~= "string" then return {} end
        hasCursor = (opts.cursor ~= "")
    end

    local ids = idx.postsByApp[app] or {}
    local now = A.Now()
    local out = {}
    local hotScores = {}
    for i = 1, #ids do
        local e = idx.byId[ids[i]]
        if e and not S.IsDeleted(e.id) and not S.IsMuted(e.author, e.kid) then
            local ok = (not scopeFilter or envScope(e) == scopeFilter)
                and (not board or e.data.board == board)
                and (not authorFilter or e.author == authorFilter)
                and (not since or (e.ts or 0) >= since)
                and (not untilTs or (e.ts or 0) <= untilTs)
                and (not followingOnly or S.IsFollowing(e.author))
            if ok and reqTags then
                local eTags = e.data.tags
                local tagSet = {}
                if type(eTags) == "table" then
                    for ti = 1, #eTags do tagSet[eTags[ti]] = true end
                end
                for ri = 1, #reqTags do
                    if not tagSet[reqTags[ri]] then ok = false; break end
                end
            end
            if ok then
                local v = decorateView(e)
                if not minTrust or v.trust >= minTrust then
                    if sortMode ~= "new" and sortMode ~= "top" then
                        hotScores[v.id] = hotRank(v, now)
                    end
                    out[#out + 1] = v
                end
            end
        end
    end
    if sortMode == "new" then
        sort(out, function(a, b)
            if a.ts ~= b.ts then return a.ts > b.ts end
            return a.id < b.id
        end)
    elseif sortMode == "top" then
        sort(out, function(a, b)
            if a.score ~= b.score then return a.score > b.score end
            if a.ts ~= b.ts then return a.ts > b.ts end
            return a.id < b.id
        end)
    else
        sort(out, function(a, b)
            local ha, hb = hotScores[a.id], hotScores[b.id]
            if ha ~= hb then return ha > hb end
            if a.ts ~= b.ts then return a.ts > b.ts end
            return a.id < b.id
        end)
    end
    local startIdx = 1
    if hasCursor then
        local foundIdx = nil
        for i = 1, #out do
            if out[i].id == opts.cursor then foundIdx = i; break end
        end
        if not foundIdx then return {} end
        startIdx = foundIdx + 1
    elseif offset > 0 then
        startIdx = offset + 1
    end
    if startIdx > #out then return {} end
    local endIdx = min(#out, startIdx + limit - 1)
    if startIdx == 1 and endIdx == #out then return out end
    local paged = {}
    for i = startIdx, endIdx do
        paged[#paged + 1] = out[i]
    end
    return paged
end

-- Returns { post = view, comments = flatListWithDepth }
function S.GetThread(rootId)
    if not isReady() or A.IsSecret(rootId) or type(rootId) ~= "string" or rootId == "" then
        return { post = nil, comments = {} }
    end
    ensureIndex()
    local post = S.GetPost(rootId)
    if not post or S.IsMuted(post.author, post.kid) then
        return { post = nil, comments = {} }
    end
    local replyIds = idx.repliesByRoot[rootId] or {}
    local visible = {}
    local views = {}
    for i = 1, #replyIds do
        local e = idx.byId[replyIds[i]]
        if e and e.kind == "R" and e.data and e.data.root == rootId and e.data.app == post.app
            and envScope(e) == post.scope
            and not S.IsDeleted(e.id) and not S.IsMuted(e.author, e.kid) then
            local v = decorateView(e)
            visible[e.id] = v
            views[#views + 1] = v
        end
    end
    local byParent = {}
    for i = 1, #views do
        local v = views[i]
        local p = v.parent or rootId
        local seen = { [v.id] = true }
        while p ~= rootId and not visible[p] do
            if seen[p] then
                p = rootId
                break
            end
            seen[p] = true
            local pe = idx.byId[p]
            if pe and pe.kind == "R" and pe.data and pe.data.root == rootId and pe.data.parent then
                p = pe.data.parent
            else
                p = rootId
                break
            end
        end
        local list = byParent[p]
        if not list then list = {}; byParent[p] = list end
        list[#list + 1] = v
    end
    for _, list in pairs(byParent) do
        sort(list, function(a, b)
            if a.score ~= b.score then return a.score > b.score end
            if a.ts ~= b.ts then return a.ts < b.ts end
            return a.id < b.id
        end)
    end
    local flat = {}
    local visited = {}
    local function walk(parentId, depth)
        local kids = byParent[parentId]
        if not kids then return end
        for i = 1, #kids do
            local c = kids[i]
            if not visited[c.id] then
                visited[c.id] = true
                c.depth = min(depth, MAX_THREAD_DEPTH)
                flat[#flat + 1] = c
                walk(c.id, depth + 1)
            end
        end
    end
    walk(rootId, 0)
    return { post = post, comments = flat }
end

function S.ListBoards(app, defaults)
    local validApp, appErr = validateApp(app)
    if not validApp then return nil, appErr end
    if not isReady() then return {} end
    ensureIndex()
    local counts = {}
    if not A.IsSecret(defaults) and type(defaults) == "table" then
        for i = 1, #defaults do
            local b = normalizeBoard(defaults[i])
            if b ~= "" then counts[b] = 0 end
        end
    end
    local ids = idx.postsByApp[validApp] or {}
    for i = 1, #ids do
        local e = idx.byId[ids[i]]
        if e and not S.IsDeleted(e.id) and not S.IsMuted(e.author, e.kid) then
            local b = e.data.board
            counts[b] = (counts[b] or 0) + 1
        end
    end
    local out = {}
    for b, n in pairs(counts) do out[#out + 1] = { board = b, count = n } end
    sort(out, function(a, b)
        if a.count ~= b.count then return a.count > b.count end
        return a.board < b.board
    end)
    return out
end

function S.BloomShardBits(minBits)
    ensureIndex()
    local bits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(minBits) or 0)))
    local rejRealm = 0
    if idx.rejCount > 0 then
        local mNow = A.MonoTime()
        for k, exp in pairs(idx.rej) do
            if exp > mNow and (idx.rejScope[k] == nil or idx.rejScope[k] == "realm") then
                rejRealm = rejRealm + 1
            end
        end
    end
    local total = idx.realmCount + rejRealm
    while bits < S.BLOOM_MAX_BITS and total > S.BLOOM_MAX_PER_SHARD * (2 ^ bits) do
        bits = bits + 1
    end
    return bits
end

local function envShardByte(id, e)
    local h = idx.hk[id]
    if h and #h >= 9 then return string.byte(h, 9) end
    local full = sub(Crypto.SHA256Raw(itemKey(id, e.ts)), 1, 9)
    idx.hk[id] = full
    return string.byte(full, 9)
end

local function normalizeInterestSet(interestApps)
    if A.IsSecret(interestApps) or type(interestApps) ~= "table" then return nil end
    local set, hasAny = {}, false
    if #interestApps > 0 then
        for i = 1, #interestApps do
            local slug = interestApps[i]
            if not A.IsSecret(slug) and type(slug) == "string" and slug ~= "" and slug ~= "__unscoped__" then
                set[slug] = true
                hasAny = true
            end
        end
    else
        for k, v in pairs(interestApps) do
            if v and not A.IsSecret(k) and type(k) == "string" and k ~= "" and k ~= "__unscoped__" then
                set[k] = true
                hasAny = true
            end
        end
    end
    return hasAny and set or nil
end

local function fillStratifiedBatch(out, limit, pList, dList, rList, vList)
    if limit <= 0 then return end
    local pd = {}
    for i = 1, #pList do pd[#pd + 1] = pList[i] end
    for i = 1, #dList do pd[#pd + 1] = dList[i] end
    local total = #pd + #rList + #vList
    if total == 0 then return end
    if total <= limit then
        for i = 1, #pd do out[#out + 1] = pd[i] end
        for i = 1, #rList do out[#out + 1] = rList[i] end
        for i = 1, #vList do out[#out + 1] = vList[i] end
        return
    end
    -- Stratified sync batch: keep root posts moving (40%), serve replies after roots (20%), and never starve votes
    -- (40%, an even count so contiguous votes pack 2-per-frame in Wire.Flush). Trust/score stay in GarbageCollect.
    local qP = min(#pd, max(1, floor(limit * 0.4 + 0.5)))
    local qR = min(#rList, max(0, min(limit - qP, max(1, floor(limit * 0.2 + 0.5)))))
    local qV = min(#vList, max(0, limit - qP - qR))
    local rem = limit - qP - qR - qV
    if rem > 0 then local add = min(#pd - qP, rem); qP = qP + add; rem = rem - add end
    if rem > 0 then local add = min(#rList - qR, rem); qR = qR + add; rem = rem - add end
    if rem > 0 then local add = min(#vList - qV, rem); qV = qV + add; rem = rem - add end
    for i = 1, qP do out[#out + 1] = pd[i] end
    for i = 1, qR do out[#out + 1] = rList[i] end
    for i = 1, qV do out[#out + 1] = vList[i] end
end

-- Returns (1) the prioritized envelopes missing from a peer's Bloom summary in shard (shardIdx, shardBits), at most
-- maxItems, (2) the set of author:kid keys the peer demonstrably holds a cert for, (3) how many envelopes were missing
-- in this shard, and (4) our store digest minus those missing envelopes. Because the digest is additive over the whole
-- store, (4) == peerDigest proves the peer already holds every item in all other shards and holds nothing we lack.
function S.MissingForBloom(bf, maxItems, shardIdx, shardBits, interestApps)
    ensureIndex()
    maxItems = maxItems or 24
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local intSet = normalizeInterestSet(interestApps)
    local useLocalInt = (intSet == nil) and hasInstalledApps()
    local splitByInterest = (intSet ~= nil) or useLocalInt
    local cands = {}
    local p1, d1, r1, v1 = {}, {}, {}, {}
    local p2, d2, r2, v2 = {}, {}, {}, {}
    local peerHasKey = {}     -- author:kid of every envelope the summary contains => the peer holds that cert
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "realm" and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
            if Crypto.BloomHas(bf, itemKey(id, e.ts)) then
                peerHasKey[e.author .. ":" .. e.kid] = true
            else
                -- Muted authors are served too: a mute is a local display filter (queries, scores), while the
                -- store, its digest and what is relayed must be the same on every peer.
                cands[#cands + 1] = e
                local isFav = true
                if splitByInterest then
                    local app = envApp(e, rdb)
                    -- Anti-shadowing: unknown-app ("__unscoped__") items (esp. unattached D) stay in Pass 2.
                    if app == "__unscoped__" then
                        isFav = false
                    elseif intSet then
                        isFav = intSet[app] == true
                    else
                        isFav = isInstalledApp(app)
                    end
                end
                if e.kind == "P" then
                    if isFav then p1[#p1 + 1] = e else p2[#p2 + 1] = e end
                elseif e.kind == "D" then
                    local d = e.data or parsePayload("D", e.wire)
                    local targetEnv = d and d.target and rdb.envs[d.target]
                    if not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid) then
                        if splitByInterest and isFav and not targetEnv and not (d and d.target and targetAppOf(d.target, rdb)) then
                            isFav = false
                        end
                        if isFav then d1[#d1 + 1] = e else d2[#d2 + 1] = e end
                    end
                elseif e.kind == "R" then
                    if isFav then r1[#r1 + 1] = e else r2[#r2 + 1] = e end
                else
                    if isFav then v1[#v1 + 1] = e else v2[#v2 + 1] = e end
                end
            end
        end
    end
    local function byNewest(a, b)
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end
    if #p1 > 1 then sort(p1, byNewest) end
    if #d1 > 1 then sort(d1, byNewest) end
    if #r1 > 1 then sort(r1, byNewest) end
    if #v1 > 1 then sort(v1, byNewest) end
    local out = {}
    fillStratifiedBatch(out, maxItems, p1, d1, r1, v1)
    if splitByInterest and #out < maxItems then
        if #p2 > 1 then sort(p2, byNewest) end
        if #d2 > 1 then sort(d2, byNewest) end
        if #r2 > 1 then sort(r2, byNewest) end
        if #v2 > 1 then sort(v2, byNewest) end
        fillStratifiedBatch(out, maxItems - #out, p2, d2, r2, v2)
    end
    local c1, c2 = idx.dg1, idx.dg2
    local vc1, vc2, vc3, vc4 = idx.v1Dg[1], idx.v1Dg[2], idx.v1Dg[3], idx.v1Dg[4]
    local missBwSum = 0
    for i = 1, #cands do
        local cid = cands[i].id
        c1 = (c1 - (idx.d1[cid] or 0)) % DG_MOD1
        c2 = (c2 - (idx.d2[cid] or 0)) % DG_MOD2
        local h = idx.hk[cid]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            vc1, vc2, vc3, vc4 = (vc1 - w1) % DIGEST_MOD, (vc2 - w2) % DIGEST_MOD, (vc3 - w3) % DIGEST_MOD, (vc4 - w4) % DIGEST_MOD
            missBwSum = (missBwSum + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        end
    end
    local shardSum, shardCnt = S.ShardDigest(shardIdx, shardBits)
    local remShardSum = (shardSum - missBwSum) % DIGEST_MOD
    local remShardCnt = (shardCnt - #cands) % 256
    local commonDig = finalizeDigest(c1, c2, max(0, idx.realmCount - #cands))
    local commonV1Dig = string.format("%04x%04x%04x%04x", vc1, vc2, vc3, vc4)
    return out, peerHasKey, #cands, commonDig, remShardSum, remShardCnt, commonV1Dig
end

function S.ShardDigest(shardIdx, shardBits)
    ensureIndex()
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    if mod <= 8 then
        local sSum, sCnt = 0, 0
        for b = 1, 8 do
            if mod == 1 or ((b - 1) % mod == shardIdx) then
                sSum = (sSum + idx.bSum[b]) % DIGEST_MOD
                sCnt = sCnt + idx.bCnt[b]
            end
        end
        return sSum, sCnt % 256
    end
    local rdb = A.RealmDB()
    local sSum, sCnt = 0, 0
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "realm" and (envShardByte(id, e) % mod == shardIdx) then
            local h = idx.hk[id]
            if h then
                local w1, w2, w3, w4 = digestWords(h)
                sSum = (sSum + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
                sCnt = sCnt + 1
            end
        end
    end
    return sSum, sCnt % 256
end

function S.BuildBloom(salt, shardIdx, shardBits)
    ensureIndex()
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local bf = Crypto.BloomNew(salt)
    local rdb = A.RealmDB()
    if mod == 1 then
        for id, e in pairs(rdb.envs) do
            if envScope(e) == "realm" then Crypto.BloomAdd(bf, itemKey(id, e.ts)) end
        end
    else
        for id, e in pairs(rdb.envs) do
            if envScope(e) == "realm" and (envShardByte(id, e) % mod == shardIdx) then
                Crypto.BloomAdd(bf, itemKey(id, e.ts))
            end
        end
    end
    -- Advertise what we refused in "realm" scope as if we held it: nobody should keep offering those.
    local mNow = A.MonoTime()
    for key, exp in pairs(idx.rej) do
        if exp > mNow and (idx.rejScope[key] == nil or idx.rejScope[key] == "realm") then
            if mod == 1 then
                Crypto.BloomAdd(bf, key)
            else
                local b9 = idx.rejByte[key]
                if not b9 then
                    b9 = string.byte(Crypto.SHA256Raw(key), 9)
                    idx.rejByte[key] = b9
                end
                if b9 % mod == shardIdx then Crypto.BloomAdd(bf, key) end
            end
        end
    end
    return bf
end

function S.GuildBloomShardBits(minBits)
    ensureIndex()
    local bits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(minBits) or 0)))
    local rejGuild = 0
    if idx.rejCount > 0 then
        local mNow = A.MonoTime()
        for k, exp in pairs(idx.rej) do
            if exp > mNow and idx.rejScope[k] == "guild" then
                rejGuild = rejGuild + 1
            end
        end
    end
    local total = idx.guildCount + rejGuild
    while bits < S.BLOOM_MAX_BITS and total > S.BLOOM_MAX_PER_SHARD * (2 ^ bits) do
        bits = bits + 1
    end
    return bits
end

function S.BuildGuildBloom(salt, shardIdx, shardBits)
    ensureIndex()
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local bf = Crypto.BloomNew(salt)
    local rdb = A.RealmDB()
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "guild" and S.IsCurrentGuildEnv(e) and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
            Crypto.BloomAdd(bf, itemKey(id, e.ts))
        end
    end
    local mNow = A.MonoTime()
    for key, exp in pairs(idx.rej) do
        if exp > mNow and idx.rejScope[key] == "guild" then
            if mod == 1 then
                Crypto.BloomAdd(bf, key)
            else
                local b9 = idx.rejByte[key]
                if not b9 then
                    b9 = string.byte(Crypto.SHA256Raw(key), 9)
                    idx.rejByte[key] = b9
                end
                if b9 % mod == shardIdx then Crypto.BloomAdd(bf, key) end
            end
        end
    end
    return bf
end

function S.MissingGuildForBloom(bf, maxItems, shardIdx, shardBits, interestApps)
    ensureIndex()
    maxItems = maxItems or 10
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local intSet = normalizeInterestSet(interestApps)
    local useLocalInt = (intSet == nil) and hasInstalledApps()
    local splitByInterest = (intSet ~= nil) or useLocalInt
    local cands, favOf = {}, {}
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "guild" and S.IsCurrentGuildEnv(e)
            and (mod == 1 or (envShardByte(id, e) % mod == shardIdx))
            and not Crypto.BloomHas(bf, itemKey(id, e.ts)) then
            local accept = true
            local dTargetKnown = true
            if e.kind == "D" then
                local d = e.data or parsePayload("D", e.wire)
                local targetEnv = d and d.target and rdb.envs[d.target]
                accept = (not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid))
                dTargetKnown = (targetEnv ~= nil) or ((d and d.target and targetAppOf(d.target, rdb)) ~= nil)
            end
            if accept then
                cands[#cands + 1] = e
                if splitByInterest then
                    local app = envApp(e, rdb)
                    if app == "__unscoped__" or (e.kind == "D" and not dTargetKnown) then
                        favOf[e] = false
                    elseif intSet then
                        favOf[e] = intSet[app] == true
                    else
                        favOf[e] = isInstalledApp(app)
                    end
                end
            end
        end
    end
    sort(cands, function(a, b)
        if splitByInterest then
            local fa, fb = favOf[a] == true, favOf[b] == true
            if fa ~= fb then return fa end
        end
        local ka = (a.kind == "P" and 4) or (a.kind == "D" and 3) or (a.kind == "R" and 2) or 1
        local kb = (b.kind == "P" and 4) or (b.kind == "D" and 3) or (b.kind == "R" and 2) or 1
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    local c1, c2 = idx.gDg1, idx.gDg2
    local vc1, vc2, vc3, vc4 = idx.v1GDg[1], idx.v1GDg[2], idx.v1GDg[3], idx.v1GDg[4]
    for i = 1, #cands do
        local cid = cands[i].id
        c1 = (c1 - (idx.d1[cid] or 0)) % DG_MOD1
        c2 = (c2 - (idx.d2[cid] or 0)) % DG_MOD2
        local h = idx.hk[cid]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            vc1, vc2, vc3, vc4 = (vc1 - w1) % DIGEST_MOD, (vc2 - w2) % DIGEST_MOD, (vc3 - w3) % DIGEST_MOD, (vc4 - w4) % DIGEST_MOD
        end
    end
    local out = {}
    for i = 1, min(#cands, maxItems) do out[i] = cands[i] end
    local commonDig = finalizeDigest(c1, c2, max(0, idx.guildCount - #cands))
    local commonV1Dig = string.format("%04x%04x%04x%04x", vc1, vc2, vc3, vc4)
    return out, #cands, commonDig, commonV1Dig
end

function S.OwnFriendsEnvelopes(maxItems)
    ensureIndex()
    if idx.friendsCount == 0 then return nil end
    local me = A.PlayerFullName()
    local rdb = A.RealmDB()
    local list = {}
    for _, e in pairs(rdb.envs) do
        if envScope(e) == "friends" and e.author == me then
            list[#list + 1] = e
        end
    end
    if #list == 0 then return nil end
    sort(list, function(a, b)
        local ka = (a.kind == "P" and 4) or (a.kind == "D" and 3) or (a.kind == "R" and 2) or 1
        local kb = (b.kind == "P" and 4) or (b.kind == "D" and 3) or (b.kind == "R" and 2) or 1
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    if maxItems and #list > maxItems then
        local trimmed = {}
        for i = 1, maxItems do trimmed[i] = list[i] end
        return trimmed
    end
    return list
end

function S.RawEnvelope(id)
    ensureIndex()
    return idx.byId[id]
end

-------------------------------------------------------------------------------
--  8-Bucket (sum16, count8) Beacon Vector & 0-RTT Exact Small-Delta Decode
-------------------------------------------------------------------------------
function S.BucketsTable()
    ensureIndex()
    local sums, cnts = {}, {}
    for b = 1, 8 do
        sums[b] = idx.bSum[b]
        cnts[b] = idx.bCnt[b] % 256
    end
    return sums, cnts
end

function S.EncodeBuckets()
    ensureIndex()
    local t, o = {}, 1
    local charFn = string.char
    for b = 1, 8 do
        local s = idx.bSum[b]
        local c = idx.bCnt[b] % 256
        t[o] = charFn(floor(s / 256), s % 256, c)
        o = o + 1
    end
    return concat(t)
end

function S.DecodeBuckets(raw)
    if type(raw) ~= "string" or #raw ~= 24 then return nil end
    local sums, cnts = {}, {}
    for b = 1, 8 do
        local off = (b - 1) * 3
        local hi, lo, c = string.byte(raw, off + 1, off + 3)
        local s = hi * 256 + lo
        if s >= DIGEST_MOD then return nil end
        sums[b] = s
        cnts[b] = c
    end
    return { sums = sums, cnts = cnts }
end

-- Compares our live 8 buckets with `peerB`:
--   returns (diffMask 0..255, canPull):
--   * diffMask bit (b-1) is 1 iff bucket b differs in sum or count8.
--   * canPull is true iff our store is non-empty with zero active negative-cache entries and `peerB` looks like a
--     strict superset of us by 1..6 items total with <= 2 items per bucket (so the peer can exact-decode from our B).
function S.BucketDiffMask(peerB)
    if type(peerB) ~= "table" or not peerB.sums or not peerB.cnts then return 255, false end
    ensureIndex()
    local mNow = A.MonoTime()
    local hasRej = false
    if idx.rejCount > 0 then
        for k, exp in pairs(idx.rej) do
            if exp > mNow and (idx.rejScope[k] == nil or idx.rejScope[k] == "realm") then hasRej = true; break end
        end
    end
    local mask = 0
    local bitVal = 1
    local okPull = (idx.realmCount > 0 and not hasRej)
    local totalPull, totalPush = 0, 0
    for b = 1, 8 do
        local ms, mc = idx.bSum[b], idx.bCnt[b] % 256
        local ps, pc = peerB.sums[b], peerB.cnts[b]
        if ms ~= ps or mc ~= pc then
            mask = mask + bitVal
            if okPull then
                local dc = (pc - mc) % 256
                if (dc == 1 or dc == 2) and ps ~= ms then
                    totalPull = totalPull + dc
                    if totalPull > 6 then okPull = false end
                elseif dc == 255 and ps ~= ms then
                    totalPush = totalPush + 1
                    if totalPush > 6 then okPull = false end
                else
                    okPull = false
                end
            end
        end
        bitVal = bitVal * 2
    end
    if totalPull == 0 then okPull = false end
    return mask, okPull
end

-- Exact O(N_bucket) 8-cell IBLT solver:
--   * Pure superset (peerExtra == 0): decodes 1..2 items per differing bucket (<= 8 total), verified against the full
--     64-bit `peerDigest`.
--   * Symmetric live delta (1 <= peerExtra <= 6): peels single-item (+1) cells where `bw == ds` is strictly unique in
--     that bucket and signals `peerHasExtra = true` so the caller piggybacks a compact `B` pull instead of an `S` summary.
function S.ExactMissingForBuckets(peerB, peerDigest, allowV1Digest)
    if type(peerB) ~= "table" or not peerB.sums or not peerB.cnts or type(peerDigest) ~= "string" then return nil, false end
    ensureIndex()
    local need, delta, total, peerExtra = {}, {}, 0, 0
    for b = 1, 8 do
        local ms, mc = idx.bSum[b], idx.bCnt[b] % 256
        local ps, pc = peerB.sums[b], peerB.cnts[b]
        local dc = (mc - pc) % 256
        local ds = (ms - ps) % DIGEST_MOD
        if dc == 0 then
            if ds ~= 0 then return nil, false end
        elseif dc == 1 or dc == 2 then
            need[b] = dc
            delta[b] = ds
            total = total + dc
            if total > 8 then return nil, false end
        elseif dc == 255 or dc == 254 then
            if ds == 0 then return nil, false end
            peerExtra = peerExtra + (256 - dc)
            if peerExtra > 6 then return nil, false end
        else
            return nil, false
        end
    end
    if total == 0 then return nil, false end
    if peerExtra > 0 then
        for b = 1, 8 do
            if need[b] and need[b] > 1 then return nil, false end
        end
    end
    local rdb = A.RealmDB()
    local byB = {}
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "realm" then
            local b = (envShardByte(id, e) % 8) + 1
            if need[b] then
                local h = idx.hk[id]
                local w1, w2, w3, w4 = digestWords(h)
                local list = byB[b]
                if not list then list = {}; byB[b] = list end
                list[#list + 1] = { e = e, bw = bucketWord(w1, w2, w3, w4), w1 = w1, w2 = w2, w3 = w3, w4 = w4 }
            end
        end
    end
    local picked = {}
    for b = 1, 8 do
        local nb = need[b]
        if nb then
            local list = byB[b]
            if not list then return nil, false end
            local ds = delta[b]
            if nb == 1 then
                local hit, matches = nil, 0
                for i = 1, #list do
                    if list[i].bw == ds then hit = list[i]; matches = matches + 1 end
                end
                if not hit or (peerExtra > 0 and matches ~= 1) then return nil, false end
                picked[#picked + 1] = hit
            else
                local seen, p1, p2 = {}, nil, nil
                for i = 1, #list do
                    local it = list[i]
                    local want = (ds - it.bw) % DIGEST_MOD
                    if seen[want] then p1, p2 = seen[want], it; break end
                    seen[it.bw] = it
                end
                if not p1 then return nil, false end
                picked[#picked + 1] = p1
                picked[#picked + 1] = p2
            end
        end
    end
    if peerExtra == 0 then
        local c1, c2 = idx.dg1, idx.dg2
        local vc1, vc2, vc3, vc4 = idx.v1Dg[1], idx.v1Dg[2], idx.v1Dg[3], idx.v1Dg[4]
        for i = 1, #picked do
            local it = picked[i]
            local pid = it.e.id
            c1 = (c1 - (idx.d1[pid] or 0)) % DG_MOD1
            c2 = (c2 - (idx.d2[pid] or 0)) % DG_MOD2
            vc1 = (vc1 - it.w1) % DIGEST_MOD
            vc2 = (vc2 - it.w2) % DIGEST_MOD
            vc3 = (vc3 - it.w3) % DIGEST_MOD
            vc4 = (vc4 - it.w4) % DIGEST_MOD
        end
        local candDig = finalizeDigest(c1, c2, max(0, idx.realmCount - #picked))
        if candDig ~= peerDigest then
            if not allowV1Digest or string.format("%04x%04x%04x%04x", vc1, vc2, vc3, vc4) ~= peerDigest then
                return nil, false
            end
        end
    end
    local out = {}
    for i = 1, #picked do out[i] = picked[i].e end
    sort(out, function(a, b)
        local ka = (a.kind == "P" and 4) or (a.kind == "D" and 3) or (a.kind == "R" and 2) or 1
        local kb = (b.kind == "P" and 4) or (b.kind == "D" and 3) or (b.kind == "R" and 2) or 1
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    return out, (peerExtra > 0)
end

-------------------------------------------------------------------------------
--  Golomb-Coded Set (GCS) Control Plane (P=6..15, n<=255, 2^53-safe Mix)
--  & 4-Byte Envelope Prefix Lookup for Binary PULL
-------------------------------------------------------------------------------
S.GCS_MIN_P = 6
S.GCS_MAX_P = 15
S.GCS_MAX_N = 255
S.GCS_UNARY_CAP = 4096

function S.ChooseGcsP(n)
    n = max(0, floor(tonumber(n) or 0))
    if n <= 0 then return S.GCS_MIN_P end
    local fp = (1 - math.exp(-3 * n / 1024)) ^ 3
    local pTarget = S.GCS_MAX_P
    if fp > 0 then
        pTarget = math.ceil(-math.log(fp) / math.log(2))
    end
    local pBudget = floor(1680 / max(1, n)) - 2
    return max(S.GCS_MIN_P, min(S.GCS_MAX_P, min(pTarget, pBudget)))
end

function S.GcsBuild(hks, P, salt)
    if type(hks) ~= "table" then return nil, "args" end
    local n = #hks
    if n < 0 or n > S.GCS_MAX_N then return nil, "n" end
    P = floor(tonumber(P) or S.ChooseGcsP(n))
    if P < S.GCS_MIN_P or P > S.GCS_MAX_P then return nil, "P" end
    if n == 0 then return "", 0, P end

    local M = POW2_32[P]
    local F = n * M
    local k1, k2 = saltKeys(salt)
    local vals = {}
    for i = 1, n do
        vals[i] = gcsMapVal(mixHk(hks[i], k1, k2), F)
    end
    sort(vals)

    local bytes, nb, cur, used, unary = {}, 0, 0, 0, 0
    local charFn = string.char
    local function putBits(v, width)
        while width > 0 do
            local room = 8 - used
            if width >= room then
                local shift = width - room
                local div = POW2_32[shift]
                local top = floor(v / div)
                v = v - top * div
                nb = nb + 1
                bytes[nb] = charFn(cur * POW2_32[room] + top)
                cur, used, width = 0, 0, shift
            else
                cur = cur * POW2_32[width] + v
                used, width = used + width, 0
            end
        end
    end

    local prev = 0
    for i = 1, n do
        local d = vals[i] - prev
        prev = vals[i]
        local q = floor(d / M)
        local rem = d - q * M
        unary = unary + q
        if unary > S.GCS_UNARY_CAP then return nil, "unary" end
        while q >= 16 do
            putBits(65535, 16)
            q = q - 16
        end
        if q > 0 then putBits(POW2_32[q] - 1, q) end
        putBits(0, 1)
        putBits(rem, P)
    end
    if used > 0 then
        nb = nb + 1
        bytes[nb] = charFn(cur * POW2_32[8 - used])
    end
    return concat(bytes), n, P
end

function S.GcsDecode(bitsStr, n, P, salt)
    if type(bitsStr) ~= "string" then return nil, "args" end
    n = floor(tonumber(n) or -1)
    P = floor(tonumber(P) or -1)
    if n < 0 or n > S.GCS_MAX_N then return nil, "n" end
    if P < S.GCS_MIN_P or P > S.GCS_MAX_P then return nil, "P" end
    if n == 0 then
        return { n = 0, P = P, F = 0, k1 = 0, k2 = 0, set = {}, vals = {} }
    end

    local M = POW2_32[P]
    local F = n * M
    local k1, k2 = saltKeys(salt)
    local len = #bitsStr
    local pos, bpos, curByte = 1, 8, 0
    local byteFn = string.byte

    local function getBits(width)
        local v = 0
        while width > 0 do
            if bpos >= 8 then
                if pos > len then return nil end
                curByte = byteFn(bitsStr, pos)
                pos = pos + 1
                bpos = 0
            end
            local avail = 8 - bpos
            local take = width < avail and width or avail
            local shift = avail - take
            local top = floor(curByte / POW2_32[shift]) % POW2_32[take]
            v = v * POW2_32[take] + top
            bpos = bpos + take
            width = width - take
        end
        return v
    end

    local set, vals = {}, {}
    local prev, unary = 0, 0
    for i = 1, n do
        local q = 0
        while true do
            local b = getBits(1)
            if b == nil then return nil, "eof" end
            if b == 0 then break end
            q = q + 1
            unary = unary + 1
            if unary > S.GCS_UNARY_CAP then return nil, "unary" end
        end
        local rem = getBits(P)
        if rem == nil then return nil, "eof" end
        local v = prev + q * M + rem
        if v >= F then return nil, "range" end
        prev = v
        vals[i] = v
        set[v] = true
    end
    return { n = n, P = P, F = F, k1 = k1, k2 = k2, set = set, vals = vals }
end

function S.GcsHas(gcs, hk)
    if not gcs or gcs.n == 0 or type(hk) ~= "string" then return false end
    local v = gcsMapVal(mixHk(hk, gcs.k1, gcs.k2), gcs.F)
    return gcs.set[v] == true
end

function S.BuildGcsSummary(salt, shardIdx, shardBits, scope, excludeTags)
    ensureIndex()
    scope = scope == "guild" and "guild" or "realm"
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    salt = (floor(tonumber(salt) or 0)) % 65536
    local rdb = A.RealmDB()
    local hks = {}

    if scope == "guild" then
        if isCurrentlyInGuild() then
            for id, e in pairs(rdb.envs) do
                if envScope(e) == "guild" and S.IsCurrentGuildEnv(e) and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
                    local skip = false
                    if excludeTags then
                        local tag = S.AppTag(envApp(e, rdb))
                        if tag > 0 and excludeTags[tag] then skip = true end
                    end
                    if not skip then
                        local h = idx.hk[id]
                        if not h then
                            h = sub(Crypto.SHA256Raw(itemKey(id, e.ts)), 1, 9)
                            idx.hk[id] = h
                        end
                        if #hks < S.GCS_MAX_N then hks[#hks + 1] = h end
                    end
                end
            end
        end
    else
        for id, e in pairs(rdb.envs) do
            if envScope(e) == "realm" and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
                local skip = false
                if excludeTags then
                    local tag = S.AppTag(envApp(e, rdb))
                    if tag > 0 and excludeTags[tag] then skip = true end
                end
                if not skip then
                    local h = idx.hk[id]
                    if not h then
                        h = sub(Crypto.SHA256Raw(itemKey(id, e.ts)), 1, 9)
                        idx.hk[id] = h
                    end
                    if #hks < S.GCS_MAX_N then hks[#hks + 1] = h end
                end
            end
        end
    end

    local mNow = A.MonoTime()
    for key, exp in pairs(idx.rej) do
        if #hks >= 220 then break end
        local rsc = idx.rejScope[key] or "realm"
        if exp > mNow and rsc == scope then
            local rh = idx.rejHk[key]
            if not rh then
                rh = sub(Crypto.SHA256Raw(key), 1, 9)
                idx.rejHk[key] = rh
                idx.rejByte[key] = string.byte(rh, 9)
            end
            if mod == 1 or (string.byte(rh, 9) % mod == shardIdx) then
                hks[#hks + 1] = rh
            end
        end
    end

    local P = S.ChooseGcsP(#hks)
    local bits, n, outP = S.GcsBuild(hks, P, salt)
    while (not bits or #bits > 215) and P > S.GCS_MIN_P do
        P = P - 1
        bits, n, outP = S.GcsBuild(hks, P, salt)
    end
    if not bits then
        while #hks > 180 do hks[#hks] = nil end
        bits, n, outP = S.GcsBuild(hks, S.GCS_MIN_P, salt)
    end
    local sSum, sCnt = 0, 0
    if scope == "realm" then
        sSum, sCnt = S.ShardDigest(shardIdx, shardBits)
    end
    return {
        bits = bits or "",
        n = n or 0,
        P = outP or S.GCS_MIN_P,
        salt = salt,
        shardBits = shardBits,
        shardIdx = shardIdx,
        shardSum = sSum,
        shardCnt = sCnt,
        scope = scope,
    }
end

function S.MissingForGcs(gcsSet, maxItems, shardIdx, shardBits, interestApps, excludeTags)
    ensureIndex()
    maxItems = maxItems or 24
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local intSet = normalizeInterestSet(interestApps)
    local useLocalInt = (intSet == nil) and hasInstalledApps()
    local splitByInterest = (intSet ~= nil) or useLocalInt
    local cands = {}
    local p1, d1, r1, v1 = {}, {}, {}, {}
    local p2, d2, r2, v2 = {}, {}, {}, {}
    local peerHasKey = {}
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "realm" and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
            local app = envApp(e, rdb)
            local tag = S.AppTag(app)
            if excludeTags and tag > 0 and excludeTags[tag] then
                peerHasKey[e.author .. ":" .. e.kid] = true
            else
                local h = idx.hk[id]
                if not h then
                    h = sub(Crypto.SHA256Raw(itemKey(id, e.ts)), 1, 9)
                    idx.hk[id] = h
                end
                if S.GcsHas(gcsSet, h) then
                    peerHasKey[e.author .. ":" .. e.kid] = true
                else
                    cands[#cands + 1] = e
                    local isFav = true
                    if splitByInterest then
                        if app == "__unscoped__" then
                            isFav = false
                        elseif intSet then
                            isFav = intSet[app] == true
                        else
                            isFav = isInstalledApp(app)
                        end
                    end
                    if e.kind == "P" then
                        if isFav then p1[#p1 + 1] = e else p2[#p2 + 1] = e end
                    elseif e.kind == "D" then
                        local d = e.data or parsePayload("D", e.wire)
                        local targetEnv = d and d.target and rdb.envs[d.target]
                        if not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid) then
                            if splitByInterest and isFav and not targetEnv and not (d and d.target and targetAppOf(d.target, rdb)) then
                                isFav = false
                            end
                            if isFav then d1[#d1 + 1] = e else d2[#d2 + 1] = e end
                        end
                    elseif e.kind == "R" then
                        if isFav then r1[#r1 + 1] = e else r2[#r2 + 1] = e end
                    else
                        if isFav then v1[#v1 + 1] = e else v2[#v2 + 1] = e end
                    end
                end
            end
        end
    end
    local function byNewest(a, b)
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end
    if #p1 > 1 then sort(p1, byNewest) end
    if #d1 > 1 then sort(d1, byNewest) end
    if #r1 > 1 then sort(r1, byNewest) end
    if #v1 > 1 then sort(v1, byNewest) end
    local out = {}
    fillStratifiedBatch(out, maxItems, p1, d1, r1, v1)
    if splitByInterest and #out < maxItems then
        if #p2 > 1 then sort(p2, byNewest) end
        if #d2 > 1 then sort(d2, byNewest) end
        if #r2 > 1 then sort(r2, byNewest) end
        if #v2 > 1 then sort(v2, byNewest) end
        fillStratifiedBatch(out, maxItems - #out, p2, d2, r2, v2)
    end
    local c1, c2 = idx.dg1, idx.dg2
    local vc1, vc2, vc3, vc4 = idx.v1Dg[1], idx.v1Dg[2], idx.v1Dg[3], idx.v1Dg[4]
    local missBwSum = 0
    for i = 1, #cands do
        local cid = cands[i].id
        c1 = (c1 - (idx.d1[cid] or 0)) % DG_MOD1
        c2 = (c2 - (idx.d2[cid] or 0)) % DG_MOD2
        local h = idx.hk[cid]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            vc1, vc2, vc3, vc4 = (vc1 - w1) % DIGEST_MOD, (vc2 - w2) % DIGEST_MOD, (vc3 - w3) % DIGEST_MOD, (vc4 - w4) % DIGEST_MOD
            missBwSum = (missBwSum + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        end
    end
    local shardSum, shardCnt = S.ShardDigest(shardIdx, shardBits)
    local remShardSum = (shardSum - missBwSum) % DIGEST_MOD
    local remShardCnt = (shardCnt - #cands) % 256
    local commonDig = finalizeDigest(c1, c2, max(0, idx.realmCount - #cands))
    local commonV1Dig = string.format("%04x%04x%04x%04x", vc1, vc2, vc3, vc4)
    return out, peerHasKey, #cands, commonDig, remShardSum, remShardCnt, commonV1Dig
end

function S.MissingGuildForGcs(gcsSet, maxItems, shardIdx, shardBits, interestApps, excludeTags)
    ensureIndex()
    maxItems = maxItems or 10
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local intSet = normalizeInterestSet(interestApps)
    local useLocalInt = (intSet == nil) and hasInstalledApps()
    local splitByInterest = (intSet ~= nil) or useLocalInt
    local cands, favOf = {}, {}
    if isCurrentlyInGuild() then
        for id, e in pairs(rdb.envs) do
            if envScope(e) == "guild" and S.IsCurrentGuildEnv(e)
                and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
                local app = envApp(e, rdb)
                local tag = S.AppTag(app)
                local skip = excludeTags and tag > 0 and excludeTags[tag]
                if not skip then
                    local h = idx.hk[id]
                    if not h then
                        h = sub(Crypto.SHA256Raw(itemKey(id, e.ts)), 1, 9)
                        idx.hk[id] = h
                    end
                    if not S.GcsHas(gcsSet, h) then
                        local accept = true
                        local dTargetKnown = true
                        if e.kind == "D" then
                            local d = e.data or parsePayload("D", e.wire)
                            local targetEnv = d and d.target and rdb.envs[d.target]
                            accept = (not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid))
                            dTargetKnown = (targetEnv ~= nil) or ((d and d.target and targetAppOf(d.target, rdb)) ~= nil)
                        end
                        if accept then
                            cands[#cands + 1] = e
                            if splitByInterest then
                                if app == "__unscoped__" or (e.kind == "D" and not dTargetKnown) then
                                    favOf[e] = false
                                elseif intSet then
                                    favOf[e] = intSet[app] == true
                                else
                                    favOf[e] = isInstalledApp(app)
                                end
                            end
                        end
                    end
                end
            end
        end
    end
    sort(cands, function(a, b)
        if splitByInterest then
            local fa, fb = favOf[a] == true, favOf[b] == true
            if fa ~= fb then return fa end
        end
        local ka = (a.kind == "P" and 4) or (a.kind == "D" and 3) or (a.kind == "R" and 2) or 1
        local kb = (b.kind == "P" and 4) or (b.kind == "D" and 3) or (b.kind == "R" and 2) or 1
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    local c1, c2 = idx.gDg1, idx.gDg2
    local vc1, vc2, vc3, vc4 = idx.v1GDg[1], idx.v1GDg[2], idx.v1GDg[3], idx.v1GDg[4]
    for i = 1, #cands do
        local cid = cands[i].id
        c1 = (c1 - (idx.d1[cid] or 0)) % DG_MOD1
        c2 = (c2 - (idx.d2[cid] or 0)) % DG_MOD2
        local h = idx.hk[cid]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            vc1, vc2, vc3, vc4 = (vc1 - w1) % DIGEST_MOD, (vc2 - w2) % DIGEST_MOD, (vc3 - w3) % DIGEST_MOD, (vc4 - w4) % DIGEST_MOD
        end
    end
    local out = {}
    for i = 1, min(#cands, maxItems) do out[i] = cands[i] end
    local commonDig = finalizeDigest(c1, c2, max(0, idx.guildCount - #cands))
    local commonV1Dig = string.format("%04x%04x%04x%04x", vc1, vc2, vc3, vc4)
    return out, #cands, commonDig, commonV1Dig
end

function S.EnvRawPrefix4(id)
    if type(id) ~= "string" then return nil end
    if #id == 12 and sub(id, 1, 2) ~= "V_" then
        local raw = A.B64Decode(id)
        if raw and #raw >= 4 then return sub(raw, 1, 4) end
    elseif #id == 12 and sub(id, 1, 2) == "V_" then
        local raw = A.B64Decode(sub(id, 3) .. "AA")
        if raw and #raw >= 4 then return sub(raw, 1, 4) end
    end
    return sub(Crypto.SHA256Raw(id), 1, 4)
end

-- Resolves 4-byte raw ID prefixes for binary PULL frames, strictly bounded to `scope`
-- ("realm", "guild", or "guild_or_realm" when currently in guild; never leaks "group" or "friends").
function S.EnvelopesByPrefix(prefixes, scope, maxOut)
    ensureIndex()
    if type(prefixes) ~= "table" or #prefixes == 0 then return {} end
    local allowRealm = (scope ~= "guild")
    local allowGuild = (scope == "guild" or scope == "guild_or_realm") and isCurrentlyInGuild()
    if not allowRealm and not allowGuild then return {} end
    maxOut = max(1, min(16, floor(tonumber(maxOut) or 8)))
    local want = {}
    for i = 1, min(#prefixes, 8) do
        local p = prefixes[i]
        if type(p) == "string" and #p == 4 then want[p] = true end
    end
    if next(want) == nil then return {} end
    local rdb = A.RealmDB()
    local out = {}
    for id, e in pairs(rdb.envs) do
        local sc = envScope(e)
        if (sc == "realm" and allowRealm) or (sc == "guild" and allowGuild and S.IsCurrentGuildEnv(e)) then
            local p4 = S.EnvRawPrefix4(id)
            if p4 and want[p4] then
                out[#out + 1] = e
                if #out >= maxOut then break end
            end
        end
    end
    return out
end
