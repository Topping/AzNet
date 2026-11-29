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

S.MAX_ENVS = 1500
S.MAX_CERTS = 1500             -- author keys (one per author of a stored envelope at most)
S.TTL_SECONDS = 14 * 86400
S.MAX_SKEW = 300
S.POW_POST_BITS = 6
S.QUOTA_VERIFIED = 80
S.QUOTA_UNVERIFIED = 20
S.UNVERIFIED_VOTE_CAP = 2

S.TRUST_GOSSIP = 0
S.TRUST_WITNESSED = 1
S.TRUST_DIRECT = 2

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
    tombstones = {},   -- targetId -> deleteEnv
    authorCount = {},  -- authorKey -> number of stored posts + replies (what the per-author quota limits)
    rej = {},          -- negative cache: item key (id:ts) -> monotonic expiry; survives RebuildIndex
    rejByte = {},      -- item key -> 9th byte of SHA-256(id:ts), for Bloom shard selection
    rejCount = 0,
    rejKeys = {},      -- author:kid of certs we refused -> monotonic expiry
    rejKeyCount = 0,
    hk = {},           -- id -> first 9 bytes of SHA-256(id:ts) of the indexed version (digest words + shard byte)
    dg = { 0, 0, 0, 0 },-- running digest words (sums mod 65521)
    bSum = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket checksums mod 65521 (indexed by byte(h,9)%8 + 1)
    bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 }, -- 8-bucket item counts
    envCount = 0,
    maxTs = 0,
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

function S.MakeEnvId(kind, author, kid, ts, bodyWire)
    if kind == "K" then
        return "K_" .. kid
    elseif kind == "V" then
        -- LWW-per-voter key: deterministic slot per (target, author, kid) so newer votes replace older ones!
        local target = string.match(bodyWire or "", "^([^\t]+)") or bodyWire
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
S.REJECT_CACHE_MAX = 512
S.REJECT_KEYS_MAX = 128
S.REJECT_TTL = 3600
S.BLOOM_MAX_PER_SHARD = 180
S.BLOOM_MAX_BITS = 4

local function cachePut(tbl, countField, maxN, key, ttl, auxTbl)
    local mNow = A.MonoTime()
    if not tbl[key] then
        if idx[countField] >= maxN then
            local soonestK, soonestAt
            for k, exp in pairs(tbl) do
                if exp <= mNow then
                    tbl[k] = nil
                    if auxTbl then auxTbl[k] = nil end
                    idx[countField] = idx[countField] - 1
                elseif not soonestAt or exp < soonestAt then
                    soonestK, soonestAt = k, exp
                end
            end
            if idx[countField] >= maxN and soonestK then
                tbl[soonestK] = nil
                if auxTbl then auxTbl[soonestK] = nil end
                idx[countField] = idx[countField] - 1
            end
        end
        idx[countField] = idx[countField] + 1
    end
    tbl[key] = mNow + (ttl or S.REJECT_TTL)
end

local function cacheHas(tbl, countField, key, auxTbl)
    local exp = tbl[key]
    if not exp then return false end
    if exp <= A.MonoTime() then
        tbl[key] = nil
        if auxTbl then auxTbl[key] = nil end
        idx[countField] = idx[countField] - 1
        return false
    end
    return true
end

local function rejectRemember(key, ttl)
    cachePut(idx.rej, "rejCount", S.REJECT_CACHE_MAX, key, ttl, idx.rejByte)
    if not idx.rejByte[key] then
        idx.rejByte[key] = string.byte(Crypto.SHA256Raw(key), 9)
    end
end
local function rejectHas(key) return cacheHas(idx.rej, "rejCount", key, idx.rejByte) end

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

local function digestAdd(e)
    local h = sub(Crypto.SHA256Raw(itemKey(e.id, e.ts)), 1, 9)
    idx.hk[e.id] = h
    local w1, w2, w3, w4 = digestWords(h)
    local dg = idx.dg
    dg[1] = (dg[1] + w1) % DIGEST_MOD
    dg[2] = (dg[2] + w2) % DIGEST_MOD
    dg[3] = (dg[3] + w3) % DIGEST_MOD
    dg[4] = (dg[4] + w4) % DIGEST_MOD
    local b = (string.byte(h, 9) % 8) + 1
    idx.bSum[b] = (idx.bSum[b] + bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
    idx.bCnt[b] = idx.bCnt[b] + 1
    idx.envCount = idx.envCount + 1
    if (e.ts or 0) > idx.maxTs then idx.maxTs = e.ts end
end

local function digestRemove(e)
    local h = idx.hk[e.id]
    if not h then return end
    idx.hk[e.id] = nil
    local w1, w2, w3, w4 = digestWords(h)
    local dg = idx.dg
    dg[1] = (dg[1] - w1) % DIGEST_MOD
    dg[2] = (dg[2] - w2) % DIGEST_MOD
    dg[3] = (dg[3] - w3) % DIGEST_MOD
    dg[4] = (dg[4] - w4) % DIGEST_MOD
    local b = (string.byte(h, 9) % 8) + 1
    idx.bSum[b] = (idx.bSum[b] - bucketWord(w1, w2, w3, w4)) % DIGEST_MOD
    idx.bCnt[b] = idx.bCnt[b] - 1
    idx.envCount = idx.envCount - 1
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

-- Direct key pin: the author itself (the chat server authenticates the sender name of every addon message)
-- announced this public key, e.g. in its beacon. The pin does what holding the author's directly received cert
-- did before - gossip certs that claim the same name with another key are refused, and the matching cert is
-- trusted as DIRECT whoever relays it - without the cert having to be sent to every peer up front.
S.MAX_PINS = 600

function S.PinDirectKey(author, kid, pub)
    author = A.NormalizeAuthor(author)
    if not author or type(kid) ~= "string" or type(pub) ~= "string" then return false end
    if Crypto.KeyId(pub) ~= kid or not Crypto.ValidatePubKey(pub) then return false end
    local rdb = A.RealmDB()
    local c = rdb.certs[author .. ":" .. kid]
    if c and c.pub == pub and (c.trust or 0) < S.TRUST_DIRECT then c.trust = S.TRUST_DIRECT end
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
            A.Emit("cert", old)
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
    A.Emit("cert", rec)
    return true, "added"
end

-------------------------------------------------------------------------------
--  Payload Encoding/Decoding per Envelope Kind
--    P: app \t board \t titlePacked \t bodyPacked \t tagsCSV
--    R: app \t rootId \t parentId \t bodyPacked
--    V: targetId \t (-1|0|1)
--    D: targetId
-------------------------------------------------------------------------------
local function parsePayload(kind, bodyWire)
    if type(bodyWire) ~= "string" then return nil end
    if kind == "P" then
        local app, board, tPack, bPack, tags = string.match(bodyWire, "^([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)$")
        if not app then return nil end
        app = A.SanitizeSlug(app, 16)
        board = A.SanitizeSlug(board, 20)
        if app == "" then return nil end
        if board == "" then board = "general" end
        local title = A.SanitizeText(A.UnpackText(tPack), 120, false)
        local body = A.SanitizeText(A.UnpackText(bPack), 900, true)
        if title == "" and body == "" then return nil end
        local tagList = {}
        for tg in gmatch(tags or "", "[a-z0-9_%-]+") do
            if #tagList < 5 and #tg <= 20 then tagList[#tagList + 1] = tg end
        end
        return { app = app, board = board, title = title, body = body, tags = tagList }
    elseif kind == "R" then
        local app, root, parent, bPack = string.match(bodyWire, "^([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
        if not app then return nil end
        app = A.SanitizeSlug(app, 16)
        local body = A.SanitizeText(A.UnpackText(bPack), 500, true)
        if app == "" or #root > 24 or #parent > 24 or body == "" then return nil end
        return { app = app, root = root, parent = parent, body = body }
    elseif kind == "V" then
        local target, vStr = string.match(bodyWire, "^([%w_%-]+)\t([%+%-]?%d)$")
        local val = tonumber(vStr)
        if not target or #target > 24 or (val ~= -1 and val ~= 0 and val ~= 1) then return nil end
        return { target = target, val = val }
    elseif kind == "D" then
        local target = string.match(bodyWire, "^([%w_%-]+)$")
        if not target or #target > 24 then return nil end
        return { target = target }
    end
    return nil
end

function S.BuildBodyWire(kind, data)
    if kind == "P" then
        local app = A.SanitizeSlug(data.app or "scrolls", 16)
        local board = A.SanitizeSlug(data.board or "tavern", 20)
        if board == "" then board = "tavern" end
        local title = A.SanitizeText(data.title or "", 120, false)
        local body = A.SanitizeText(data.body or "", 900, true)
        local tags = {}
        if type(data.tags) == "table" then
            for i = 1, min(5, #data.tags) do
                local tg = A.SanitizeSlug(data.tags[i], 20)
                if tg ~= "" then tags[#tags + 1] = tg end
            end
        end
        return concat({ app, board, A.PackText(title), A.PackText(body), concat(tags, ",") }, "\t")
    elseif kind == "R" then
        local app = A.SanitizeSlug(data.app or "scrolls", 16)
        local body = A.SanitizeText(data.body or "", 500, true)
        return concat({ app, tostring(data.root or ""), tostring(data.parent or data.root or ""), A.PackText(body) }, "\t")
    elseif kind == "V" then
        local val = tonumber(data.val) or 0
        if val > 0 then val = 1 elseif val < 0 then val = -1 else val = 0 end
        return tostring(data.target) .. "\t" .. tostring(val)
    elseif kind == "D" then
        return tostring(data.target)
    end
    return nil
end

-------------------------------------------------------------------------------
--  In-Memory Indexing & Trust-Weighted Garbage Collection
-------------------------------------------------------------------------------
local function indexAdd(e)
    idx.byId[e.id] = e
    digestAdd(e)
    local ak = e.author .. ":" .. e.kid
    if e.kind == "P" or e.kind == "R" then
        idx.authorCount[ak] = (idx.authorCount[ak] or 0) + 1
    end
    local d = e.data or parsePayload(e.kind, e.wire)
    e.data = d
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
        if not prev or e.ts >= prev.ts then vt[ak] = e end
    elseif e.kind == "D" then
        idx.tombstones[d.target] = e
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
    if e.kind == "P" or e.kind == "R" then
        local c = (idx.authorCount[ak] or 0) - 1
        idx.authorCount[ak] = c > 0 and c or nil
    end
    local d = e.data
    if not d then return end
    if e.kind == "P" then
        removeFromList(idx.postsByApp[d.app], e.id)
    elseif e.kind == "R" then
        removeFromList(idx.repliesByRoot[d.root], e.id)
    elseif e.kind == "V" then
        local vt = idx.votesByTarget[d.target]
        if vt and vt[ak] == e then vt[ak] = nil end
    elseif e.kind == "D" then
        if idx.tombstones[d.target] == e then idx.tombstones[d.target] = nil end
    end
end

function S.RebuildIndex()
    idx.realm = A.ScopeTag()
    idx.byId, idx.postsByApp, idx.repliesByRoot, idx.votesByTarget, idx.tombstones, idx.authorCount = {}, {}, {}, {}, {}, {}
    idx.hk, idx.dg, idx.envCount, idx.maxTs = {}, { 0, 0, 0, 0 }, 0, 0
    idx.bSum = { 0, 0, 0, 0, 0, 0, 0, 0 }
    idx.bCnt = { 0, 0, 0, 0, 0, 0, 0, 0 }
    local rdb = A.RealmDB()
    local now = A.Now()
    for id, e in pairs(rdb.envs) do
        if type(e) ~= "table" or not e.ts or now - e.ts > S.TTL_SECONDS then
            rdb.envs[id] = nil
        else
            e.id = id
            indexAdd(e)
        end
    end
    idx.ready = true
end

local function ensureIndex()
    if not idx.ready or idx.realm ~= A.ScopeTag() then S.RebuildIndex() end
end

function S.Digest()
    ensureIndex()
    local dg = idx.dg
    return string.format("%04x%04x%04x%04x", dg[1], dg[2], dg[3], dg[4]), idx.envCount, idx.maxTs
end

-------------------------------------------------------------------------------
--  CRDT Score Computation (Sybil-Capped + Mute-Aware)
-------------------------------------------------------------------------------
function S.GetScore(targetId)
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

local function retentionPriority(e, now)
    if S.IsMuted(e.author, e.kid) then return -1e12 + (e.ts or 0) end
    local trust = max(0, S.AuthorTrust(e.author, e.kid))
    local sc = (e.kind == "P" or e.kind == "R") and S.GetScore(e.id).score or 0
    local kindBonus = (e.kind == "P" and 7200) or (e.kind == "R" and 3600) or (e.kind == "D" and 5400) or 0
    return trust * 86400 * 4 + sc * 1800 + kindBonus + (e.ts or now)
end

function S.GarbageCollect()
    ensureIndex()
    local rdb = A.RealmDB()
    local now = A.Now()
    local list = {}
    for id, e in pairs(rdb.envs) do
        if now - (e.ts or 0) > S.TTL_SECONDS then
            rdb.envs[id] = nil
            S.stats.evicted = S.stats.evicted + 1
        else
            list[#list + 1] = e
        end
    end
    if #list > S.MAX_ENVS then
        sort(list, function(a, b) return retentionPriority(a, now) < retentionPriority(b, now) end)
        local drop = #list - S.MAX_ENVS
        for i = 1, drop do
            rdb.envs[list[i].id] = nil
            S.stats.evicted = S.stats.evicted + 1
        end
    end
    S.RebuildIndex()
end

-------------------------------------------------------------------------------
--  Envelope Verification & Ingestion
-------------------------------------------------------------------------------
function S.IngestEnvelope(env, directSender)
    ensureIndex()
    if type(env) ~= "table" then S.stats.rejectedSchema = S.stats.rejectedSchema + 1; return false, "bad env" end
    local kind = env.kind
    if kind ~= "P" and kind ~= "R" and kind ~= "V" and kind ~= "D" then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "unknown kind"
    end
    local author = A.NormalizeAuthor(env.author)
    local kid = type(env.kid) == "string" and env.kid or nil
    local ts = A.Num(env.ts) and floor(env.ts) or nil
    local pow = type(env.pow) == "string" and env.pow or "A"
    local sig = type(env.sig) == "string" and env.sig or nil
    local wire = type(env.wire) == "string" and env.wire or nil
    if not (author and kid and ts and sig and wire) or #wire > 1400 then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "invalid fields"
    end

    local expectedId = S.MakeEnvId(kind, author, kid, ts, wire)
    if env.id and env.id ~= expectedId then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "id mismatch"
    end
    local rejKey = itemKey(expectedId, ts)
    if rejectHas(rejKey) then
        S.stats.rejectedCached = S.stats.rejectedCached + 1
        return false, "rejected before"
    end

    local now = A.Now()
    if ts > now + S.MAX_SKEW or now - ts > S.TTL_SECONDS then
        S.stats.rejectedSkew = S.stats.rejectedSkew + 1
        -- too old stays too old; a future timestamp becomes valid, so remember that one only briefly
        rejectRemember(rejKey, (ts > now + S.MAX_SKEW) and 120 or nil)
        return false, "timestamp out of window"
    end

    local ak = author .. ":" .. kid
    local cert = S.GetCert(author, kid)
    local pub = type(env.pub) == "string" and env.pub or nil
    local verified = false
    if cert and pub and cert.pub ~= pub then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "key mismatch"
    end
    if not cert then
        if cacheHas(idx.rejKeys, "rejKeyCount", ak) then
            -- signed by a key we refused (shadowed by a pinned / direct key)
            S.stats.rejectedCached = S.stats.rejectedCached + 1
            rejectRemember(rejKey)
            return false, "rejected key"
        end
        -- Self-certifying envelope: it carries its public key, kid = KeyId(pub), and its signature covers author and
        -- kid - so a valid one proves what a self-signed cert proved: the key holder claims this author. Verify it
        -- first, then admit the key under the same rules a cert met (pins, direct sender, shadowing).
        if not pub or Crypto.KeyId(pub) ~= kid or not Crypto.ValidatePubKey(pub) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "missing key"
        end
        if not Crypto.Verify(pub, S.EnvSignString(kind, author, kid, ts, pow, wire), sig) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "invalid signature"
        end
        verified = true
        local _, why = S.AdmitKey(author, kid, pub, ts, nil, directSender)
        cert = S.GetCert(author, kid)
        if not cert then
            rejectRemember(rejKey)
            return false, why or "key refused"
        end
    end
    if directSender and A.NormalizeAuthor(directSender) == author and (cert.trust or 0) < S.TRUST_DIRECT then
        cert.trust = S.TRUST_DIRECT
    end

    local rdb = A.RealmDB()
    local existing = rdb.envs[expectedId]
    if existing then
        -- For V (LWW vote), newer timestamp from same voter replaces older vote
        if kind == "V" and ts > existing.ts then
            -- Fall through to full verification before replacing
        else
            S.stats.duplicate = S.stats.duplicate + 1
            -- an older version of a vote we hold: the peer's summary key (id:ts) differs from ours, so it
            -- would offer it again every round
            if kind == "V" and ts < existing.ts then rejectRemember(rejKey) end
            return false, "duplicate"
        end
    end

    -- Per-author storage quota (prevents Sybil storage exhaustion). It limits posts and replies, and only those
    -- are counted: a vote is one bounded slot per (voter, target) and must not use up the author's allowance.
    local quota = (cert.trust or 0) >= S.TRUST_WITNESSED and S.QUOTA_VERIFIED or S.QUOTA_UNVERIFIED
    if not existing and (kind == "P" or kind == "R") and (idx.authorCount[ak] or 0) >= quota then
        S.stats.rejectedQuota = S.stats.rejectedQuota + 1
        rejectRemember(rejKey)
        return false, "author quota exceeded"
    end

    -- Proof-of-Work check on posts & replies
    local needBits = (kind == "P" or kind == "R") and S.POW_POST_BITS or 0
    if needBits > 0 then
        local stem = S.EnvStem(kind, author, kid, ts, wire)
        if not Crypto.VerifyPoW(stem, pow, needBits) then
            S.stats.rejectedPoW = S.stats.rejectedPoW + 1
            return false, "insufficient PoW"
        end
    end

    -- Parse & sanitize payload before expensive public-key verify
    local parsed = parsePayload(kind, wire)
    if not parsed then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        -- (not for votes: their id covers the target only, so a forged body must not shadow the real vote)
        if kind ~= "V" then rejectRemember(rejKey) end
        return false, "malformed payload"
    end

    -- Delete tombstone authorization: ONLY the original author+kid may delete their own envelope!
    if kind == "D" then
        local targetEnv = rdb.envs[parsed.target]
        if targetEnv and (targetEnv.author ~= author or targetEnv.kid ~= kid) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            rejectRemember(rejKey)
            return false, "unauthorized delete"
        end
    end

    -- Schnorr signature verification
    local signMsg = S.EnvSignString(kind, author, kid, ts, pow, wire)
    if not verified and not Crypto.Verify(cert.pub, signMsg, sig) then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "invalid signature"
    end

    local stored = {
        id = expectedId,
        kind = kind,
        author = author,
        kid = kid,
        pub = cert.pub,
        ts = ts,
        pow = pow,
        sig = sig,
        wire = wire,
        data = parsed,
    }
    if existing then indexRemove(existing) end   -- a vote replaced by its newer version
    rdb.envs[expectedId] = stored
    indexAdd(stored)
    S.stats.accepted = S.stats.accepted + 1

    if kind == "D" then
        -- Remove body of deleted target if present, preserving tombstone
        local victim = rdb.envs[parsed.target]
        if victim and victim.author == author and victim.kid == kid then
            rdb.envs[parsed.target] = nil
            indexRemove(victim)
        end
    end
    if idx.envCount > S.MAX_ENVS then S.GarbageCollect() end

    local evName = (kind == "P" and "post") or (kind == "R" and "reply") or (kind == "V" and "vote") or "delete"
    A.Emit(evName, stored)
    return true, stored
end

-------------------------------------------------------------------------------
--  Local Authoring Helpers (Sign + Mint PoW + Store)
-------------------------------------------------------------------------------
function S.CreateSigned(kind, data)
    ensureIndex()
    local id = S.EnsureIdentity()
    local wire = S.BuildBodyWire(kind, data)
    if not wire or #wire > 1350 then return nil, "content too long or empty" end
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
    local env = { id = envId, kind = kind, author = id.author, kid = id.kid, pub = id.pub, ts = ts, pow = pow, sig = sig, wire = wire }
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
    if type(authorOrKey) ~= "string" or authorOrKey == "" then return end
    local rdb = A.RealmDB()
    local norm = find(authorOrKey, ":", 1, true) and authorOrKey or A.NormalizeAuthor(authorOrKey) or authorOrKey
    rdb.mutes[norm] = (on ~= false) and A.Now() or nil
    A.Emit("mute", norm, on ~= false)
end

function S.IsMuted(author, kid)
    local mutes = A.RealmDB().mutes
    if author and mutes[author] then return true end
    if author and kid and mutes[author .. ":" .. kid] then return true end
    if author and C_FriendList and type(C_FriendList.IsIgnored) == "function" then
        local ok, ig = A.Quiet("IsIgnored", C_FriendList.IsIgnored, A.ShortName(author))
        if ok and ig == true then return true end
    end
    return false
end

function S.MutedList()
    local out = {}
    for k, at in pairs(A.RealmDB().mutes) do out[#out + 1] = { key = k, at = at } end
    sort(out, function(a, b) return a.key < b.key end)
    return out
end

function S.Follow(author, on)
    local norm = A.NormalizeAuthor(author)
    if not norm then return end
    A.RealmDB().follows[norm] = (on ~= false) and A.Now() or nil
    A.Emit("follow", norm, on ~= false)
end

function S.IsFollowing(author)
    local norm = A.NormalizeAuthor(author)
    return norm ~= nil and A.RealmDB().follows[norm] ~= nil
end

function S.IsDeleted(id)
    ensureIndex()
    return idx.tombstones[id] ~= nil
end

local function decorateView(e)
    local sc = S.GetScore(e.id)
    local trust = S.AuthorTrust(e.author, e.kid)
    local replyIds = idx.repliesByRoot[e.id]
    local replyCount = 0
    if replyIds then
        for i = 1, #replyIds do
            local r = idx.byId[replyIds[i]]
            if r and not S.IsDeleted(r.id) and not S.IsMuted(r.author, r.kid) then
                replyCount = replyCount + 1
            end
        end
    end
    return {
        id = e.id,
        kind = e.kind,
        author = e.author,
        shortAuthor = A.ShortName(e.author),
        kid = e.kid,
        ts = e.ts,
        trust = trust,
        verified = trust >= S.TRUST_WITNESSED,
        app = e.data.app,
        board = e.data.board,
        title = e.data.title,
        body = e.data.body,
        tags = e.data.tags,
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
    ensureIndex()
    local e = idx.byId[id]
    if not e or e.kind ~= "P" or S.IsDeleted(id) then return nil end
    return decorateView(e)
end

function S.QueryPosts(opts)
    ensureIndex()
    opts = opts or {}
    local app = opts.app or "scrolls"
    local board = opts.board and opts.board ~= "" and opts.board ~= "all" and A.SanitizeSlug(opts.board, 20) or nil
    local sortMode = opts.sort or "hot"
    local limit = opts.limit or 100
    local ids = idx.postsByApp[app] or {}
    local now = A.Now()
    local out = {}
    for i = 1, #ids do
        local e = idx.byId[ids[i]]
        if e and not S.IsDeleted(e.id) and not S.IsMuted(e.author, e.kid) then
            if (not board or e.data.board == board)
                and (not opts.author or e.author == opts.author) then
                local v = decorateView(e)
                v._hot = hotRank(v, now)
                out[#out + 1] = v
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
            if a._hot ~= b._hot then return a._hot > b._hot end
            if a.ts ~= b.ts then return a.ts > b.ts end
            return a.id < b.id
        end)
    end
    if #out > limit then
        for i = limit + 1, #out do out[i] = nil end
    end
    return out
end

-- Returns { post = view, comments = flatListWithDepth }
function S.GetThread(rootId)
    ensureIndex()
    local post = S.GetPost(rootId)
    local replyIds = idx.repliesByRoot[rootId] or {}
    local byParent = {}
    for i = 1, #replyIds do
        local e = idx.byId[replyIds[i]]
        if e and not S.IsDeleted(e.id) and not S.IsMuted(e.author, e.kid) then
            local v = decorateView(e)
            local p = v.parent or rootId
            if p ~= rootId and not idx.byId[p] then p = rootId end
            local list = byParent[p]
            if not list then list = {}; byParent[p] = list end
            list[#list + 1] = v
        end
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
                c.depth = min(depth, 4)
                flat[#flat + 1] = c
                walk(c.id, depth + 1)
            end
        end
    end
    walk(rootId, 0)
    return { post = post, comments = flat }
end

function S.ListBoards(app, defaults)
    ensureIndex()
    app = app or "scrolls"
    local counts = {}
    if type(defaults) == "table" then
        for i = 1, #defaults do counts[defaults[i]] = 0 end
    end
    local ids = idx.postsByApp[app] or {}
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
    local total = idx.envCount + idx.rejCount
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
    local cands, pCands, rCands, vCands = {}, {}, {}, {}
    local peerHasKey = {}     -- author:kid of every envelope the summary contains => the peer holds that cert
    for id, e in pairs(rdb.envs) do
        if mod == 1 or (envShardByte(id, e) % mod == shardIdx) then
            if Crypto.BloomHas(bf, itemKey(id, e.ts)) then
                peerHasKey[e.author .. ":" .. e.kid] = true
            else
                -- Muted authors are served too: a mute is a local display filter (queries, scores), while the
                -- store, its digest and what is relayed must be the same on every peer.
                cands[#cands + 1] = e
                if e.kind == "P" or e.kind == "D" then
                    pCands[#pCands + 1] = e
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
    if #rCands > 1 then sort(rCands, byNewest) end
    if #vCands > 1 then sort(vCands, byNewest) end
    local out = {}
    if #cands <= maxItems then
        for i = 1, #pCands do out[#out + 1] = pCands[i] end
        for i = 1, #rCands do out[#out + 1] = rCands[i] end
        for i = 1, #vCands do out[#out + 1] = vCands[i] end
    else
        -- Stratified sync batch: keep root posts moving (40%), serve replies after roots (20%), and never starve votes
        -- (40%, an even count so contiguous votes pack 2-per-frame in Wire.Flush). Trust/score stay in GarbageCollect.
        local qP = min(#pCands, max(1, floor(maxItems * 0.4 + 0.5)))
        local qR = min(#rCands, max(1, floor(maxItems * 0.2 + 0.5)))
        local qV = min(#vCands, max(0, maxItems - qP - qR))
        local rem = maxItems - qP - qR - qV
        if rem > 0 then local add = min(#pCands - qP, rem); qP = qP + add; rem = rem - add end
        if rem > 0 then local add = min(#rCands - qR, rem); qR = qR + add; rem = rem - add end
        if rem > 0 then local add = min(#vCands - qV, rem); qV = qV + add; rem = rem - add end
        for i = 1, qP do out[#out + 1] = pCands[i] end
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
        if envShardByte(id, e) % mod == shardIdx then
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
        for id, e in pairs(rdb.envs) do Crypto.BloomAdd(bf, itemKey(id, e.ts)) end
    else
        for id, e in pairs(rdb.envs) do
            if envShardByte(id, e) % mod == shardIdx then
                Crypto.BloomAdd(bf, itemKey(id, e.ts))
            end
        end
    end
    -- Advertise what we refused as if we held it: nobody should keep offering those.
    local mNow = A.MonoTime()
    for key, exp in pairs(idx.rej) do
        if exp > mNow then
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
        for _, exp in pairs(idx.rej) do
            if exp > mNow then hasRej = true; break end
        end
    end
    local mask = 0
    local bitVal = 1
    local okPull = (idx.envCount > 0 and not hasRej)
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
        local b = (envShardByte(id, e) % 8) + 1
        if need[b] then
            local h = idx.hk[id]
            local w1, w2, w3, w4 = digestWords(h)
            local list = byB[b]
            if not list then list = {}; byB[b] = list end
            list[#list + 1] = { e = e, bw = bucketWord(w1, w2, w3, w4), w1 = w1, w2 = w2, w3 = w3, w4 = w4 }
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
        local ka = (a.kind == "P" or a.kind == "D") and 3 or (a.kind == "R" and 2 or 1)
        local kb = (b.kind == "P" or b.kind == "D") and 3 or (b.kind == "R" and 2 or 1)
        if ka ~= kb then return ka > kb end
        local ta, tb = a.ts or 0, b.ts or 0
        if ta ~= tb then return ta > tb end
        return a.id < b.id
    end)
    return out, (peerExtra > 0)
end
