-------------------------------------------------------------------------------
--  AzNet Store.lua - Cryptographically Verified Envelope Store & CRDT Engine.
--
--  Envelope Kinds:
--    K (CERT)   : Self-signed identity key announcement (author, kid, pub).
--                 Trust levels: 2 = DIRECT (WoW server verified sender==author),
--                               1 = WITNESSED, 0 = GOSSIP (multi-hop TOFU).
--    P (POST)   : Root document { app, board, title, body, tags }.
--    R (REPLY)  : Threaded comment { app, root, parent, body }.
--    V (VOTE)   : LWW-Per-Voter CRDT { target, val in {-1, 0, +1} }.
--    D (DELETE) : Author-signed tombstone { target }.
--
--  Sybil & Spam Defenses:
--    * Every envelope requires a valid Schnorr signature from a known CERT.
--    * Posts/Replies require a 6-bit Hashcash PoW stamp (0-bit for votes/certs).
--    * Unverified multi-hop keys (trust == 0) have capped vote weight (+2 max
--      net boost per post) and strict per-author storage quotas (20 vs 80),
--      and are evicted FIRST when SavedVariables reaches capacity.
-------------------------------------------------------------------------------
local A = AzNet
local Crypto = A.Crypto
local S = {}
A.Store = S

local floor, max, min = math.floor, math.max, math.min
local sub, find, gmatch, gsub = string.sub, string.find, string.gmatch, string.gsub
local concat, sort = table.concat, table.sort

S.MAX_ENVS = 1500
S.MAX_CERTS = 500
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
    rejectedSkew = 0, rejectedSchema = 0, rejectedQuota = 0, evicted = 0,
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
    authorCount = {},  -- authorKey -> count
    topDigest = "00000000",
    envCount = 0,
    maxTs = 0,
}

-------------------------------------------------------------------------------
--  Canonical Signing Strings & Wire Body Encoding
-------------------------------------------------------------------------------
function S.CertSignString(author, kid, pub, ts)
    return concat({ "AzNet-Cert-v1", author, kid, pub, tostring(ts) }, "\n")
end

function S.EnvStem(kind, author, kid, ts, bodyWire)
    return concat({ "AzNet-Env-v1", kind, author, kid, tostring(ts), bodyWire }, "\n")
end

function S.EnvSignString(kind, author, kid, ts, pow, bodyWire)
    return concat({ "AzNet-Env-v1", kind, author, kid, tostring(ts), pow, bodyWire }, "\n")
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

local function recomputeDigest()
    -- Order-independent rolling XOR over first 4 bytes of SHA-256(id .. ts) for all stored items
    local rdb = A.RealmDB()
    local x1, x2, x3, x4 = 0, 0, 0, 0
    local n, maxTs = 0, 0
    for id, e in pairs(rdb.envs) do
        n = n + 1
        if (e.ts or 0) > maxTs then maxTs = e.ts end
        local h = Crypto.SHA256Raw(itemKey(id, e.ts))
        local b1, b2, b3, b4 = string.byte(h, 1, 4)
        -- Simple modular sum/mix that is 100% commutative (order-independent across peers!)
        x1 = (x1 + b1 * 257 + b3) % 65521
        x2 = (x2 + b2 * 257 + b4) % 65521
    end
    for ck, c in pairs(rdb.certs) do
        local h = Crypto.SHA256Raw(ck .. ":" .. tostring(c.ts or 0))
        local b1, b2 = string.byte(h, 1, 2)
        x3 = (x3 + b1 * 251 + b2) % 65521
        x4 = (x4 + 1) % 65521
    end
    idx.envCount = n
    idx.maxTs = maxTs
    idx.topDigest = string.format("%04x%04x%04x%04x", x1, x2, x3, x4)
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
        recomputeDigest()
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

    local incomingTrust = S.TRUST_GOSSIP
    if directSender and A.NormalizeAuthor(directSender) == author then
        incomingTrust = S.TRUST_DIRECT
    end

    local rdb = A.RealmDB()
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
    recomputeDigest()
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
    local ak = e.author .. ":" .. e.kid
    idx.authorCount[ak] = (idx.authorCount[ak] or 0) + 1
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

function S.RebuildIndex()
    local realm = A.RealmName()
    idx.realm = realm
    idx.byId, idx.postsByApp, idx.repliesByRoot, idx.votesByTarget, idx.tombstones, idx.authorCount = {}, {}, {}, {}, {}, {}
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
    recomputeDigest()
end

local function ensureIndex()
    if not idx.ready or idx.realm ~= A.RealmName() then S.RebuildIndex() end
end

function S.Digest()
    ensureIndex()
    return idx.topDigest, idx.envCount, idx.maxTs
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

    local now = A.Now()
    if ts > now + S.MAX_SKEW or now - ts > S.TTL_SECONDS then
        S.stats.rejectedSkew = S.stats.rejectedSkew + 1
        return false, "timestamp out of window"
    end

    local cert = S.GetCert(author, kid)
    if not cert then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "missing cert", author, kid
    end
    if directSender and A.NormalizeAuthor(directSender) == author and (cert.trust or 0) < S.TRUST_DIRECT then
        cert.trust = S.TRUST_DIRECT
    end

    local expectedId = S.MakeEnvId(kind, author, kid, ts, wire)
    if env.id and env.id ~= expectedId then
        S.stats.rejectedSchema = S.stats.rejectedSchema + 1
        return false, "id mismatch"
    end

    local rdb = A.RealmDB()
    local existing = rdb.envs[expectedId]
    if existing then
        -- For V (LWW vote), newer timestamp from same voter replaces older vote
        if kind == "V" and ts > existing.ts then
            -- Fall through to full verification before replacing
        else
            S.stats.duplicate = S.stats.duplicate + 1
            return false, "duplicate"
        end
    end

    -- Per-author storage quota check (prevents Sybil storage exhaustion)
    local ak = author .. ":" .. kid
    local quota = (cert.trust or 0) >= S.TRUST_WITNESSED and S.QUOTA_VERIFIED or S.QUOTA_UNVERIFIED
    if not existing and (idx.authorCount[ak] or 0) >= quota and kind ~= "V" and kind ~= "D" then
        S.stats.rejectedQuota = S.stats.rejectedQuota + 1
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
        return false, "malformed payload"
    end

    -- Delete tombstone authorization: ONLY the original author+kid may delete their own envelope!
    if kind == "D" then
        local targetEnv = rdb.envs[parsed.target]
        if targetEnv and (targetEnv.author ~= author or targetEnv.kid ~= kid) then
            S.stats.rejectedSig = S.stats.rejectedSig + 1
            return false, "unauthorized delete"
        end
    end

    -- Schnorr signature verification
    local signMsg = S.EnvSignString(kind, author, kid, ts, pow, wire)
    if not Crypto.Verify(cert.pub, signMsg, sig) then
        S.stats.rejectedSig = S.stats.rejectedSig + 1
        return false, "invalid signature"
    end

    local stored = {
        id = expectedId,
        kind = kind,
        author = author,
        kid = kid,
        ts = ts,
        pow = pow,
        sig = sig,
        wire = wire,
        data = parsed,
    }
    rdb.envs[expectedId] = stored
    S.stats.accepted = S.stats.accepted + 1

    if kind == "D" then
        -- Remove body of deleted target if present, preserving tombstone
        local victim = rdb.envs[parsed.target]
        if victim and victim.author == author and victim.kid == kid then
            rdb.envs[parsed.target] = nil
        end
        S.RebuildIndex()
    elseif existing then
        S.RebuildIndex()
    else
        indexAdd(stored)
        recomputeDigest()
        if idx.envCount > S.MAX_ENVS then S.GarbageCollect() end
    end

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
    local env = { id = envId, kind = kind, author = id.author, kid = id.kid, ts = ts, pow = pow, sig = sig, wire = wire }
    local ok, res = S.IngestEnvelope(env, id.author)
    if not ok then return nil, res end
    return res
end

-------------------------------------------------------------------------------
--  Social Moderation (Mute / Follow) & Rich App Queries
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

-- Returns prioritized envelopes missing from a peer's Bloom filter
function S.MissingForBloom(bf, maxItems)
    ensureIndex()
    maxItems = maxItems or 24
    local rdb = A.RealmDB()
    local now = A.Now()
    local cands = {}
    for id, e in pairs(rdb.envs) do
        if not S.IsMuted(e.author, e.kid) and not Crypto.BloomHas(bf, itemKey(id, e.ts)) then
            cands[#cands + 1] = e
        end
    end
    sort(cands, function(a, b) return retentionPriority(a, now) > retentionPriority(b, now) end)
    local out, certsSeen = {}, {}
    for i = 1, min(maxItems, #cands) do
        local e = cands[i]
        local ck = e.author .. ":" .. e.kid
        if not certsSeen[ck] and not Crypto.BloomHas(bf, "K_" .. e.kid) then
            local cert = rdb.certs[ck]
            if cert then
                certsSeen[ck] = true
                out[#out + 1] = { kind = "K", cert = cert, dedupKey = "K_" .. e.kid }
            end
        end
        out[#out + 1] = { kind = "E", env = e, dedupKey = e.id }
    end
    return out
end

function S.BuildBloom(salt)
    ensureIndex()
    local bf = Crypto.BloomNew(salt)
    local rdb = A.RealmDB()
    for id, e in pairs(rdb.envs) do Crypto.BloomAdd(bf, itemKey(id, e.ts)) end
    for _, c in pairs(rdb.certs) do Crypto.BloomAdd(bf, "K_" .. c.kid) end
    return bf
end

function S.RawEnvelope(id)
    ensureIndex()
    return idx.byId[id]
end
