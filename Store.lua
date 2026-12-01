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
local concat, sort = table.concat, table.sort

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

S.TRUST_GOSSIP = L.TRUST_GOSSIP or 0
S.TRUST_WITNESSED = L.TRUST_WITNESSED or 1
S.TRUST_DIRECT = L.TRUST_DIRECT or 2

S.stats = {
    accepted = 0, duplicate = 0, rejectedSig = 0, rejectedPoW = 0,
    rejectedSkew = 0, rejectedSchema = 0, rejectedQuota = 0, evicted = 0, rejectedCached = 0,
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
    deleteCount = {},  -- authorKey -> count of stored D tombstones
    unattachedSet = {}, -- voteEnvId -> authorKey for unattached V envelopes
    unattachedVoteCount = {}, -- authorKey -> count of unattached V envelopes
    rej = {},          -- negative cache: item key (id:ts) -> monotonic expiry; survives RebuildIndex
    rejByte = {},      -- item key -> 9th byte of SHA-256(id:ts), for Bloom shard selection
    rejScope = {},     -- item key -> scope ("realm" | "guild" | "group" | "friends")
    rejCount = 0,
    rejKeys = {},      -- author:kid of certs we refused -> monotonic expiry
    rejKeyCount = 0,
    hk = {},           -- id -> first 9 bytes of SHA-256(id:ts) of the indexed version (digest words + shard byte)
    dg = { 0, 0, 0, 0 },-- running "realm" digest words (sums mod 65521)
    bSum = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket "realm" checksums mod 65521 (indexed by byte(h,9)%8 + 1)
    bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket "realm" item counts
    gDg = { 0, 0, 0, 0 }, -- running "guild" digest words (sums mod 65521; never sent off GUILD)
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

local function cachePut(tbl, countField, maxN, key, ttl, auxTbl, auxTbl2)
    local mNow = A.MonoTime()
    if not tbl[key] then
        if idx[countField] >= maxN then
            local soonestK, soonestAt
            for k, exp in pairs(tbl) do
                if exp <= mNow then
                    tbl[k] = nil
                    if auxTbl then auxTbl[k] = nil end
                    if auxTbl2 then auxTbl2[k] = nil end
                    idx[countField] = idx[countField] - 1
                elseif not soonestAt or exp < soonestAt then
                    soonestK, soonestAt = k, exp
                end
            end
            if idx[countField] >= maxN and soonestK then
                tbl[soonestK] = nil
                if auxTbl then auxTbl[soonestK] = nil end
                if auxTbl2 then auxTbl2[soonestK] = nil end
                idx[countField] = idx[countField] - 1
            end
        end
        idx[countField] = idx[countField] + 1
    end
    tbl[key] = mNow + (ttl or S.REJECT_TTL)
end

local function cacheHas(tbl, countField, key, auxTbl, auxTbl2)
    local exp = tbl[key]
    if not exp then return false end
    if exp <= A.MonoTime() then
        tbl[key] = nil
        if auxTbl then auxTbl[key] = nil end
        if auxTbl2 then auxTbl2[key] = nil end
        idx[countField] = idx[countField] - 1
        return false
    end
    return true
end

local function rejectRemember(key, ttl, scope)
    cachePut(idx.rej, "rejCount", S.REJECT_CACHE_MAX, key, ttl, idx.rejByte, idx.rejScope)
    idx.rejScope[key] = scope or "realm"
    if not idx.rejByte[key] then
        idx.rejByte[key] = string.byte(Crypto.SHA256Raw(key), 9)
    end
end
local function rejectHas(key) return cacheHas(idx.rej, "rejCount", key, idx.rejByte, idx.rejScope) end

-- Is this envelope version in the negative cache (refused earlier, do not ask for it or offer it again)?
function S.IsRejected(id, ts)
    return rejectHas(itemKey(id, ts))
end

function S.RejectedCount()
    return idx.rejCount
end

-- Incremental, order-independent digest over stored envelopes (see the file header). The four words of an item
-- are bytes 1-8 of SHA-256(id:ts); adding an item adds them mod 65521, removing it subtracts them.
local DIGEST_MOD = 65521

local function digestWords(h)
    local b1, b2, b3, b4, b5, b6, b7, b8 = string.byte(h, 1, 8)
    return b1 * 256 + b2, b3 * 256 + b4, b5 * 256 + b6, b7 * 256 + b8
end

local function bucketWord(w1, w2, w3, w4)
    return (w1 + w2 * 3 + w3 * 7 + w4 * 11) % DIGEST_MOD
end

local envScope

local function digestAdd(e)
    local h = sub(Crypto.SHA256Raw(itemKey(e.id, e.ts)), 1, 9)
    idx.hk[e.id] = h
    idx.envCount = idx.envCount + 1
    local sc = envScope(e)
    if sc == "realm" then
        local w1, w2, w3, w4 = digestWords(h)
        local dg = idx.dg
        dg[1] = (dg[1] + w1) % DIGEST_MOD
        dg[2] = (dg[2] + w2) % DIGEST_MOD
        dg[3] = (dg[3] + w3) % DIGEST_MOD
        dg[4] = (dg[4] + w4) % DIGEST_MOD
        local b = (string.byte(h, 9) % 8) + 1
        idx.bSum[b] = (idx.bSum[b] + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        idx.bCnt[b] = idx.bCnt[b] + 1
        idx.realmCount = idx.realmCount + 1
        if (e.ts or 0) > idx.maxTs then idx.maxTs = e.ts end
    elseif sc == "guild" then
        local w1, w2, w3, w4 = digestWords(h)
        local gDg = idx.gDg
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
    idx.hk[e.id] = nil
    idx.envCount = max(0, idx.envCount - 1)
    local sc = envScope(e)
    if sc == "realm" then
        local w1, w2, w3, w4 = digestWords(h)
        local dg = idx.dg
        dg[1] = (dg[1] - w1) % DIGEST_MOD
        dg[2] = (dg[2] - w2) % DIGEST_MOD
        dg[3] = (dg[3] - w3) % DIGEST_MOD
        dg[4] = (dg[4] - w4) % DIGEST_MOD
        local b = (string.byte(h, 9) % 8) + 1
        idx.bSum[b] = (idx.bSum[b] - bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        idx.bCnt[b] = max(0, idx.bCnt[b] - 1)
        idx.realmCount = max(0, idx.realmCount - 1)
    elseif sc == "guild" then
        local w1, w2, w3, w4 = digestWords(h)
        local gDg = idx.gDg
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

local function extractScopeFromTrailing(rest)
    if not rest or rest == "" then return "realm", true end
    if sub(rest, 1, 1) ~= "\t" then return nil, false end
    local foundScope = nil
    for field in gmatch(sub(rest, 2) .. "\t", "([^\t]*)\t") do
        if sub(field, 1, 2) == "s=" then
            local val = sub(field, 3)
            if not (A.VALID_SCOPES and A.VALID_SCOPES[val]) or foundScope ~= nil then
                return nil, false
            end
            foundScope = val
        end
    end
    return foundScope or "realm", true
end

local function parsePayload(kind, bodyWire)
    if type(bodyWire) ~= "string" then return nil end
    if kind == "P" then
        local rawApp, rawBoard, tPack, bPack, tags, rest = string.match(bodyWire, "^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)(.*)$")
        if not rawApp then return nil end
        local scope, scOk = extractScopeFromTrailing(rest)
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
        local scope, scOk = extractScopeFromTrailing(rest)
        if not scOk then return nil end
        local app = validateApp(rawApp)
        if not app or not isValidId(root) or not isValidId(parent) then return nil end
        local body = A.SanitizeText(A.UnpackText(bPack), MAX_REPLY_BODY_LEN, true)
        if body == "" then return nil end
        return { app = app, root = root, parent = parent, body = body, scope = scope }
    elseif kind == "V" then
        local target, vStr, rest = string.match(bodyWire, "^([%w_%-]+)\t([%+%-]?%d)(.*)$")
        if not target then return nil end
        local scope, scOk = extractScopeFromTrailing(rest)
        if not scOk then return nil end
        local val = tonumber(vStr)
        if #target > MAX_ID_LEN or (val ~= -1 and val ~= 0 and val ~= 1) then return nil end
        if val == 0 then val = 0 end
        return { target = target, val = val, scope = scope }
    elseif kind == "D" then
        local target, rest = string.match(bodyWire, "^([%w_%-]+)(.*)$")
        if not target then return nil end
        local scope, scOk = extractScopeFromTrailing(rest)
        if not scOk then return nil end
        if #target > MAX_ID_LEN then return nil end
        return { target = target, scope = scope }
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
        return base
    end
    return nil, "unknown kind"
end

-------------------------------------------------------------------------------
--  In-Memory Indexing & Trust-Weighted Garbage Collection
-------------------------------------------------------------------------------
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
    idx.byId[e.id] = e
    digestAdd(e)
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
            for _, vEnv in pairs(vt) do markVoteAttached(vEnv) end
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
    digestRemove(e)
    local ak = e.author .. ":" .. e.kid
    local d = e.data
    if e.kind == "P" or e.kind == "R" then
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
    idx.hk, idx.dg, idx.envCount, idx.realmCount, idx.maxTs = {}, { 0, 0, 0, 0 }, 0, 0, 0
    idx.gDg, idx.guildCount, idx.friendsCount = { 0, 0, 0, 0 }, 0, 0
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
            -- Always re-parse wire on SavedVariables reload so signed scope metadata is restored faithfully
            local parsed = parsePayload(e.kind, e.wire)
            if not parsed then
                rdb.envs[id] = nil
            elseif parsed.scope == "guild" and (not inG or guildChanged
                or (curGuild and e.guildName and e.guildName ~= curGuild)
                or (curGuild and not e.guildName and prevLastGuild and prevLastGuild ~= curGuild)) then
                rdb.envs[id] = nil
            else
                e.id = id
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
    local dg = idx.dg
    return string.format("%04x%04x%04x%04x", dg[1], dg[2], dg[3], dg[4]), idx.realmCount, idx.maxTs
end

function S.EnvCount()
    ensureIndex()
    return idx.envCount
end

function S.GuildDigest()
    ensureIndex()
    local gDg = idx.gDg
    return string.format("%04x%04x%04x%04x", gDg[1], gDg[2], gDg[3], gDg[4]), idx.guildCount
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

local function envApp(e, rdb)
    if type(e) ~= "table" then return "__unscoped__" end
    local d = e.data
    if not d and type(e.wire) == "string" then
        d = parsePayload(e.kind, e.wire)
    end
    if e.kind == "P" or e.kind == "R" then
        return (d and d.app) or "__unscoped__"
    end
    if not d or not d.target then return "__unscoped__" end
    if not rdb and isReady() then rdb = A.RealmDB() end
    local tgt = rdb and rdb.envs and rdb.envs[d.target]
    return (tgt and tgt.data and tgt.data.app) or "__unscoped__"
end
S.EnvApp = envApp

local function retentionPriority(e, now)
    if S.IsMuted(e.author, e.kid) then return -1e12 + (e.ts or 0) end
    local trust = max(0, S.AuthorTrust(e.author, e.kid))
    local sc = (e.kind == "P" or e.kind == "R") and S.GetScore(e.id).score or 0
    local kindBonus = (e.kind == "P" and 7200) or (e.kind == "R" and 3600) or (e.kind == "D" and 5400) or 0
    return trust * 1e8 + sc * 1800 + kindBonus + (e.ts or now)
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
        local prio = {}
        local appOf = {}
        local muted, unverified, direct = {}, {}, {}
        for i = 1, #live do
            local e = live[i]
            prio[e] = retentionPriority(e, now)
            appOf[e] = envApp(e, rdb)
            if S.IsMuted(e.author, e.kid) then
                muted[#muted + 1] = e
            elseif max(0, S.AuthorTrust(e.author, e.kid)) < S.TRUST_DIRECT then
                unverified[#unverified + 1] = e
            else
                direct[#direct + 1] = e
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
        local function evictFairShare(pool, dropCount, baseByApp)
            if dropCount <= 0 or #pool == 0 then return end
            local groups, apps, base, keep = {}, {}, {}, {}
            for i = 1, #pool do
                local e = pool[i]
                local app = appOf[e]
                local g = groups[app]
                if not g then
                    g = {}
                    groups[app] = g
                    apps[#apps + 1] = app
                    base[app] = (baseByApp and baseByApp[app]) or 0
                end
                g[#g + 1] = e
            end
            for i = 1, #apps do
                local app = apps[i]
                local g = groups[app]
                sort(g, cmpPrioAsc)
                keep[app] = #g
            end
            local dropLeft = dropCount
            while dropLeft > 0 do
                local maxTotal, secondMax = -1, 0
                for i = 1, #apps do
                    local app = apps[i]
                    if keep[app] > 0 then
                        local tot = base[app] + keep[app]
                        if tot > maxTotal then maxTotal = tot end
                    end
                end
                if maxTotal < 0 then break end
                local topApps = {}
                local minKeep = nil
                for i = 1, #apps do
                    local app = apps[i]
                    local k = keep[app]
                    if k > 0 then
                        local tot = base[app] + k
                        if tot == maxTotal then
                            topApps[#topApps + 1] = app
                            if not minKeep or k < minKeep then minKeep = k end
                        elseif tot > secondMax then
                            secondMax = tot
                        end
                    end
                end
                if #topApps == 0 then break end
                local gap = maxTotal - secondMax
                local step = min(gap > 0 and gap or minKeep, minKeep)
                local needed = #topApps * step
                if dropLeft >= needed then
                    for i = 1, #topApps do
                        local app = topApps[i]
                        keep[app] = keep[app] - step
                    end
                    dropLeft = dropLeft - needed
                else
                    local q = floor(dropLeft / #topApps)
                    local rem = dropLeft % #topApps
                    if q > 0 then
                        for i = 1, #topApps do
                            local app = topApps[i]
                            keep[app] = keep[app] - q
                        end
                    end
                    if rem > 0 then
                        sort(topApps, function(a, b)
                            local ga, gb = groups[a], groups[b]
                            local ea = ga[(#ga - keep[a]) + 1]
                            local eb = gb[(#gb - keep[b]) + 1]
                            return cmpPrioAsc(ea, eb)
                        end)
                        for i = 1, rem do
                            local app = topApps[i]
                            keep[app] = keep[app] - 1
                        end
                    end
                    dropLeft = 0
                end
            end
            for i = 1, #apps do
                local app = apps[i]
                local g = groups[app]
                local toDrop = #g - keep[app]
                for j = 1, toDrop do
                    evictOne(g[j])
                end
            end
        end
        if needDrop > 0 then
            if #unverified <= needDrop then
                for i = 1, #unverified do
                    evictOne(unverified[i])
                end
                needDrop = needDrop - #unverified
                if needDrop > 0 then
                    evictFairShare(direct, needDrop, nil)
                end
            else
                local baseByApp = {}
                for i = 1, #direct do
                    local app = appOf[direct[i]]
                    baseByApp[app] = (baseByApp[app] or 0) + 1
                end
                evictFairShare(unverified, needDrop, baseByApp)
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
                local maxVoteTabs = (wScope ~= "realm") and 2 or 1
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
    if kind == "R" then
        local rootEnv = idx.byId[parsed.root]
        if rootEnv and envScope(rootEnv) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
    elseif kind == "V" then
        if existing and envScope(existing) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
        local tgtEnv = idx.byId[parsed.target]
        if tgtEnv and envScope(tgtEnv) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
    elseif kind == "D" then
        local tgtEnv = rdb.envs[parsed.target]
        if tgtEnv and envScope(tgtEnv) ~= pScope then
            S.stats.rejectedSchema = S.stats.rejectedSchema + 1
            return false, "malformed payload"
        end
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

    -- 10) Per-app + global P+R, D, and unattached-V quotas (skipped on LWW-V replacement)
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

    local stored = {
        id = expectedId,
        kind = kind,
        scope = pScope,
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
        -- Drop any prior unattached votes whose scope conflicts with the newly arrived target
        local vt = idx.votesByTarget[expectedId]
        if vt then
            local mismatched = nil
            for _, vEnv in pairs(vt) do
                if envScope(vEnv) ~= pScope then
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
        -- Remove body of deleted target if present, preserving tombstone
        local victim = rdb.envs[parsed.target]
        if victim and victim.author == author and victim.kid == kid and envScope(victim) == pScope then
            local vd = victim.data
            victimSnap = {
                id = victim.id,
                kind = victim.kind,
                scope = envScope(victim),
                ts = victim.ts,
                author = victim.author,
                shortAuthor = A.ShortName(victim.author),
                kid = victim.kid,
                app = vd and vd.app or nil,
                board = vd and vd.board or nil,
                title = vd and vd.title or nil,
                root = vd and vd.root or nil,
                parent = vd and vd.parent or nil,
            }
            rdb.envs[parsed.target] = nil
            indexRemove(victim)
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
    if kind == "R" or kind == "V" or kind == "D" then
        local refId = (kind == "R") and data.root or data.target
        local refEnv = (not A.IsSecret(refId) and type(refId) == "string") and idx.byId[refId] or nil
        if refEnv then
            local refScope = envScope(refEnv)
            if refScope == "group" then refGroupEpoch = refEnv.groupEpoch or 0 end
            if data.scope == nil then
                useData = {}
                for k, v in pairs(data) do useData[k] = v end
                useData.scope = refScope
            else
                local vs, scErr = A.ValidateScope(data.scope, nil)
                if not vs then return nil, scErr end
                if vs ~= refScope then return nil, "invalid_scope" end
            end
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
        id = envId, kind = kind, scope = effScope, author = id.author, kid = id.kid,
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

-- Returns (1) the prioritized envelopes missing from a peer's Bloom summary in shard (shardIdx, shardBits), at most
-- maxItems, (2) the set of author:kid keys the peer demonstrably holds a cert for, (3) how many envelopes were missing
-- in this shard, and (4) our store digest minus those missing envelopes. Because the digest is additive over the whole
-- store, (4) == peerDigest proves the peer already holds every item in all other shards and holds nothing we lack.
function S.MissingForBloom(bf, maxItems, shardIdx, shardBits)
    ensureIndex()
    maxItems = maxItems or 24
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local cands, pCands, dCands, rCands, vCands = {}, {}, {}, {}, {}
    local peerHasKey = {}     -- author:kid of every envelope the summary contains => the peer holds that cert
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "realm" and (mod == 1 or (envShardByte(id, e) % mod == shardIdx)) then
            if Crypto.BloomHas(bf, itemKey(id, e.ts)) then
                peerHasKey[e.author .. ":" .. e.kid] = true
            else
                -- Muted authors are served too: a mute is a local display filter (queries, scores), while the
                -- store, its digest and what is relayed must be the same on every peer.
                cands[#cands + 1] = e
                if e.kind == "P" then
                    pCands[#pCands + 1] = e
                elseif e.kind == "D" then
                    local d = e.data or parsePayload("D", e.wire)
                    local targetEnv = d and d.target and rdb.envs[d.target]
                    if not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid) then
                        dCands[#dCands + 1] = e
                    end
                elseif e.kind == "R" then
                    rCands[#rCands + 1] = e
                else
                    vCands[#vCands + 1] = e
                end
            end
        end
    end
    local function byNewest(a, b)
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end
    if #pCands > 1 then sort(pCands, byNewest) end
    if #dCands > 1 then sort(dCands, byNewest) end
    if #rCands > 1 then sort(rCands, byNewest) end
    if #vCands > 1 then sort(vCands, byNewest) end
    local pdCands = {}
    for i = 1, #pCands do pdCands[#pdCands + 1] = pCands[i] end
    for i = 1, #dCands do pdCands[#pdCands + 1] = dCands[i] end
    local out = {}
    local candTotal = #pdCands + #rCands + #vCands
    if candTotal <= maxItems then
        for i = 1, #pdCands do out[#out + 1] = pdCands[i] end
        for i = 1, #rCands do out[#out + 1] = rCands[i] end
        for i = 1, #vCands do out[#out + 1] = vCands[i] end
    else
        -- Stratified sync batch: keep root posts moving (40%), serve replies after roots (20%), and never starve votes
        -- (40%, an even count so contiguous votes pack 2-per-frame in Wire.Flush). Trust/score stay in GarbageCollect.
        local qP = min(#pdCands, max(1, floor(maxItems * 0.4 + 0.5)))
        local qR = min(#rCands, max(1, floor(maxItems * 0.2 + 0.5)))
        local qV = min(#vCands, max(0, maxItems - qP - qR))
        local rem = maxItems - qP - qR - qV
        if rem > 0 then local add = min(#pdCands - qP, rem); qP = qP + add; rem = rem - add end
        if rem > 0 then local add = min(#rCands - qR, rem); qR = qR + add; rem = rem - add end
        if rem > 0 then local add = min(#vCands - qV, rem); qV = qV + add; rem = rem - add end
        for i = 1, qP do out[#out + 1] = pdCands[i] end
        for i = 1, qR do out[#out + 1] = rCands[i] end
        for i = 1, qV do out[#out + 1] = vCands[i] end
    end
    local c1, c2, c3, c4 = idx.dg[1], idx.dg[2], idx.dg[3], idx.dg[4]
    local missBwSum = 0
    for i = 1, #cands do
        local h = idx.hk[cands[i].id]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            c1, c2, c3, c4 = (c1 - w1) % DIGEST_MOD, (c2 - w2) % DIGEST_MOD, (c3 - w3) % DIGEST_MOD, (c4 - w4) % DIGEST_MOD
            missBwSum = (missBwSum + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
        end
    end
    local shardSum, shardCnt = 0, 0
    for b = 1, 8 do
        if mod == 1 or ((b - 1) % mod == shardIdx) then
            shardSum = (shardSum + idx.bSum[b]) % DIGEST_MOD
            shardCnt = shardCnt + idx.bCnt[b]
        end
    end
    local remShardSum = (shardSum - missBwSum) % DIGEST_MOD
    local remShardCnt = (shardCnt - #cands) % 256
    return out, peerHasKey, #cands, string.format("%04x%04x%04x%04x", c1, c2, c3, c4), remShardSum, remShardCnt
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

function S.MissingGuildForBloom(bf, maxItems, shardIdx, shardBits)
    ensureIndex()
    maxItems = maxItems or 10
    shardBits = max(0, min(S.BLOOM_MAX_BITS, floor(tonumber(shardBits) or 0)))
    local mod = 2 ^ shardBits
    shardIdx = (floor(tonumber(shardIdx) or 0)) % mod
    local rdb = A.RealmDB()
    local cands = {}
    for id, e in pairs(rdb.envs) do
        if envScope(e) == "guild" and S.IsCurrentGuildEnv(e)
            and (mod == 1 or (envShardByte(id, e) % mod == shardIdx))
            and not Crypto.BloomHas(bf, itemKey(id, e.ts)) then
            if e.kind == "D" then
                local d = e.data or parsePayload("D", e.wire)
                local targetEnv = d and d.target and rdb.envs[d.target]
                if not targetEnv or (targetEnv.author == e.author and targetEnv.kid == e.kid) then
                    cands[#cands + 1] = e
                end
            else
                cands[#cands + 1] = e
            end
        end
    end
    sort(cands, function(a, b)
        local ka = (a.kind == "P" and 4) or (a.kind == "D" and 3) or (a.kind == "R" and 2) or 1
        local kb = (b.kind == "P" and 4) or (b.kind == "D" and 3) or (b.kind == "R" and 2) or 1
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    local c1, c2, c3, c4 = idx.gDg[1], idx.gDg[2], idx.gDg[3], idx.gDg[4]
    for i = 1, #cands do
        local h = idx.hk[cands[i].id]
        if h then
            local w1, w2, w3, w4 = digestWords(h)
            c1, c2, c3, c4 = (c1 - w1) % DIGEST_MOD, (c2 - w2) % DIGEST_MOD, (c3 - w3) % DIGEST_MOD, (c4 - w4) % DIGEST_MOD
        end
    end
    local out = {}
    for i = 1, min(#cands, maxItems) do out[i] = cands[i] end
    return out, #cands, string.format("%04x%04x%04x%04x", c1, c2, c3, c4)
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
function S.ExactMissingForBuckets(peerB, peerDigest)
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
        local c1, c2, c3, c4 = idx.dg[1], idx.dg[2], idx.dg[3], idx.dg[4]
        for i = 1, #picked do
            local it = picked[i]
            c1 = (c1 - it.w1) % DIGEST_MOD
            c2 = (c2 - it.w2) % DIGEST_MOD
            c3 = (c3 - it.w3) % DIGEST_MOD
            c4 = (c4 - it.w4) % DIGEST_MOD
        end
        if string.format("%04x%04x%04x%04x", c1, c2, c3, c4) ~= peerDigest then return nil, false end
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
