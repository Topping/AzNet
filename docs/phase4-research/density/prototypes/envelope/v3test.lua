-- v3 end-to-end test with REAL crypto (sign, pack, mask, unmask, decode, recover / verify) + CPU timings.
local A, E2, C, C3 = AzNet, AzNet.Env2, AzNet.Crypto, AzNet.Crypto3
local concat, format, sub, floor = table.concat, string.format, string.sub, math.floor
local clock = os.clock
local SCOPE = "N1"
local OUT = {}

-- realistic Forever-style "First Last" names, 13-18 chars (synthetic list, letters only, Title case)
local FIRST = { "Aldric", "Brannoc", "Caelith", "Dravenna", "Elowen", "Faelar", "Gorrim", "Halvard", "Isolde", "Jorund",
    "Kaelith", "Lunara", "Morwen", "Nerith", "Orsolya", "Perrin", "Quillon", "Rhosyn", "Sylvara", "Thorvald", "Ulric",
    "Vaelora", "Wynric", "Ysolde", "Zarekh", "Ashkara", "Belisanne", "Corvin", "Dagmara", "Eirlys" }
local LAST = { "Ashford", "Blackthorn", "Copperfield", "Dawnstrider", "Emberfall", "Frostmane", "Greymantle", "Hollowell",
    "Ironvale", "Jadeshore", "Kestrelwing", "Lightbringer", "Moonwhisper", "Northwind", "Oakheart", "Proudmoore",
    "Quickblade", "Ravencrest", "Stormrage", "Thistledown", "Underbough", "Valewalker", "Wolfsbane", "Brightwater" }
math.randomseed(7)
local authors = {}
while #authors < 60 do
    local n = FIRST[math.random(#FIRST)] .. " " .. LAST[math.random(#LAST)]
    if #n >= 13 and #n <= 18 then
        local priv, pub, kid = C.GenerateKeyPair(n)
        authors[#authors + 1] = { name = n, priv = A.B64Decode(priv), pub = A.B64Decode(pub), kid = kid }
    end
end
local nb, nc = 0, 0
for _, a in ipairs(authors) do nb = nb + E2.NameBytes(a.name); nc = nc + #a.name end
OUT.realNames = { avgChars = nc / #authors, avgCodedBytes = nb / #authors, codedOverChars = nb / nc }

local NOW = 1700100000
local app = E2.AppHash("scrolls")
local function rid(seed) return sub(C.SHA256Raw("id:" .. seed), 1, 9) end
local TEXT = "Looking for a healer and one dps for Deadmines run, leaving from Stormwind in 10 minutes. Whisper me!"

local nPowGround, nPowNonce, powHashes = 0, 0, 0
local function finish(it, a)
    if it.kind == "P" or it.kind == "R" then
        local ok = false
        for d = 0, 60 do
            it.ts = NOW - 5 - d
            powHashes = powHashes + 1
            if C3.PowOk(a.kid, E2.Canon(it, SCOPE), 6) then ok = true; break end
        end
        if ok then nPowGround = nPowGround + 1
        else
            it.ts = NOW - 5
            for n = 0, 100000 do it.nonce = n; powHashes = powHashes + 1; if C3.PowOk(a.kid, E2.Canon(it, SCOPE), 6) then break end end
            nPowNonce = nPowNonce + 1
        end
    end
    it.Rb, it.e8, it.s = C3.Sign(a.priv, E2.Canon(it, SCOPE))
    it.Y = a.pub
    it._a = a
    return it
end

local items = {}
local tS = clock()
for i, a in ipairs(authors) do
    local base = { sigv = 3, author = a.name, app = app, ts = NOW - (i % 50) }
    local function mk(t) for k, v in pairs(base) do if t[k] == nil then t[k] = v end end; return finish(t, a) end
    items[#items + 1] = mk({ kind = "P", board = "tavern", title = "LFG Deadmines", body = A.PackText(TEXT), tags = "" })
    items[#items + 1] = mk({ kind = "R", root = rid(i), parent = rid(i), body = A.PackText("I can heal, inviting now. Thanks!") })
    for v = 1, 4 do items[#items + 1] = mk({ kind = "V", target = rid(i * 10 + v), val = (v % 3) - 1 }) end
    if i % 6 == 0 then items[#items + 1] = mk({ kind = "D", target = rid(i) }) end
    if i % 10 == 0 then
        local votes = {}
        for v = 1, 20 do votes[v] = { target = rid("L" .. i .. ":" .. v), val = (v % 2 == 0) and 1 or -1 } end
        items[#items + 1] = mk({ kind = "L", votes = votes, tw = 9 })
    end
end
local signMs = (clock() - tS) * 1000 / #items
OUT.pow = { ground = nPowGround, nonce = nPowNonce, hashesPerPR = powHashes / (nPowGround + nPowNonce) }

-- queue orders: (a) by author (bursts: exercises e-form back-refs), (b) shuffled (relay/serve mix)
local function shuffled(t)
    local c = {}
    for i = 1, #t do c[i] = t[i] end
    for i = #c, 2, -1 do local j = math.random(i); c[i], c[j] = c[j], c[i] end
    return c
end
local function runOrder(list, label)
    local entries = {}
    for i, it in ipairs(list) do entries[i] = { it = it } end
    local ctx = { now = NOW }
    local t0 = clock()
    local frames = assert(E2.Pack(entries, ctx))
    local encMs = (clock() - t0) * 1000
    local bytes = 0
    for _, f in ipairs(frames) do bytes = bytes + #f; assert(#f <= 250, "frame too big") end
    -- decode with real recovery
    local nRec, nVerE, bad = 0, 0, 0
    local recMs, verMs, decMs = 0, 0, 0
    local rctx = { now = NOW + 30 }
    rctx.recover = function(it)
        local t1 = clock()
        local Y = C3.Recover(it.Rb, E2.Canon(it, SCOPE), it.s)
        recMs = recMs + (clock() - t1) * 1000; nRec = nRec + 1
        return Y
    end
    local re = E2.NewReassembly()
    local got = {}
    local t2 = clock()
    for _, f in ipairs(frames) do
        local ents, err = E2.DecodeRaw(E2.Unmask(f), rctx)
        assert(not err, err)
        for _, en in ipairs(ents) do
            if en.t == "item" then got[#got + 1] = en.it
            elseif en.t == "chunk" then
                local whole = E2.Feed(re, "x", en)
                if whole then local sub2 = E2.DecodeRaw(whole, rctx); got[#got + 1] = sub2[1].it end
            end
        end
    end
    decMs = (clock() - t2) * 1000 - recMs
    -- verify every decoded item against its author
    local byCanon = {}
    for _, it in ipairs(list) do byCanon[E2.Canon(it, SCOPE)] = it end
    for _, g in ipairs(got) do
        local canon = E2.Canon(g, SCOPE)
        local orig = byCanon[canon]
        if not orig then bad = bad + 1; BADWHY = (BADWHY or "") .. " noorig:" .. g.kind
        elseif g.Rb then
            if g.Y ~= orig._a.pub then bad = bad + 1; BADWHY = (BADWHY or "") .. " rform:" .. g.kind end
        else
            local t3 = clock()
            local ok = C3.VerifyE(g.Y, canon, g.e8, g.s)
            verMs = verMs + (clock() - t3) * 1000; nVerE = nVerE + 1
            if not ok or g.Y ~= orig._a.pub then bad = bad + 1; BADWHY = (BADWHY or "") .. " eform:" .. g.kind .. tostring(ok) end
        end
    end
    -- per kind byte sizes in this packing
    OUT[label] = { items = #list, decoded = #got, bad = bad, frames = #frames, bytes = bytes, itemsPerFrame = #list / #frames,
        rForm = nRec, eForm = nVerE, encMsPerItem = encMs / #list, decMsPerItem = decMs / #list,
        recoverMs = recMs / math.max(1, nRec), verifyEms = verMs / math.max(1, nVerE) }
end
runOrder(items, "byAuthor")
runOrder(shuffled(items), "shuffled")

-- sizes of one item alone (R-form) and after its author (e-form), real names
local sz = {}
for _, it in ipairs(items) do
    local k = it.kind
    sz[k] = sz[k] or { n = 0, alone = 0, ref = 0 }
    local z = sz[k]
    z.n = z.n + 1
    z.alone = z.alone + #E2.EncodeItem(it, { now = NOW }, E2.NewFrameState()) + 1
    local st = E2.NewFrameState(); E2._stPush(st, it)
    z.ref = z.ref + #E2.EncodeItem(it, { now = NOW }, st)
end
for k, z in pairs(sz) do z.alone = z.alone / z.n; z.ref = z.ref / z.n end
OUT.sizesRealNames = sz

-- ledger sizes: bytes for N votes, and the largest N per 250 B frame (72-bit and 48-bit targets)
local a = authors[1]
local led = {}
for _, tw in ipairs({ 9, 6 }) do
    local best = 0
    for n = 1, 32 do
        local votes = {}
        for v = 1, n do votes[v] = { target = sub(rid("q" .. v), 1, tw), val = 1 } end
        local it = { kind = "L", sigv = 3, author = a.name, app = app, ts = NOW, votes = votes, tw = tw, Rb = string.rep("r", 24), s = string.rep("s", 16), Y = a.pub }
        local b = #E2.EncodeItem(it, { now = NOW }, E2.NewFrameState()) + 1
        if n == 1 or n == 10 or n == 20 then led["tw" .. tw .. "_n" .. n] = b end
        if b <= 250 then best = n end
    end
    led["tw" .. tw .. "_maxPerFrame"] = best
end
OUT.ledger = led

-- CPU micro-benchmarks
local function bench(fn, n) local t0 = clock(); for i = 1, n do fn(i) end; return (clock() - t0) * 1000 / n end
local it = items[3]
local canon = E2.Canon(it, SCOPE)
local privB64, pubB64 = A.B64Encode(a.priv), A.B64Encode(a.pub)
local sig2 = C.Sign(privB64, pubB64, canon)
OUT.cpu = {
    runtime = _VERSION .. (type(bit) == "table" and " +bit" or " (no bit library: SHA-256 and XOR on the slow path)"),
    v2Sign = bench(function(i) C.Sign(privB64, pubB64, canon .. i) end, 10),
    v2Verify = bench(function() C.Verify(pubB64, canon, sig2) end, 20),
    v3Sign = signMs,
    v3Sign_only = bench(function(i) C3.Sign(a.priv, canon .. i) end, 10),
    v3VerifyE = bench(function() C3.VerifyE(it.Y, canon, it.e8, it.s) end, 20),
    v3Recover = bench(function() C3.Recover(it.Rb, canon, it.s) end, 20),
    v3Recover_noValidate = bench(function() C3.Recover(it.Rb, canon, it.s, true) end, 20),
    invQ = bench(function() C3._invQ(AzNet.Crypto.__int.bytes16ToQ(string.rep("\7", 16))) end, 20),
    validatePub_powYq = bench(function() local I = C.__int; I.powY(I.bytes24ToLimbs8(a.pub), I.Q) end, 20),
    powY128 = bench(function() local I = C.__int; I.powY(I.bytes24ToLimbs8(a.pub), I.bytes16ToQ(string.rep(string.char(201), 16))) end, 20),
    powY64 = bench(function() local I = C.__int; I.powY(I.bytes24ToLimbs8(a.pub), I.bytes16ToQ(string.rep(string.char(0), 8) .. string.rep(string.char(201), 8))) end, 20),
    powG = bench(function() local I = C.__int; I.powG(I.bytes16ToQ(string.rep(string.char(201), 16))) end, 20),
    invQ_eea = bench(function() C3._invQeea(AzNet.Crypto.__int.bytes16ToQ(string.rep(string.char(0), 8) .. string.rep(string.char(201), 8))) end, 20),
    sha256_200B = bench(function(i) C.SHA256Raw(canon .. i) end, 200),
}
OUT.badWhy = BADWHY
do local I = C.__int; local okc, n = 0, 0
  for i = 1, 200 do local e = I.bytes16ToQ(string.rep(string.char(0), 8) .. sub(C.SHA256Raw("e" .. i), 1, 8)); local r1 = C3._invQeea(e); local r2 = C3._invQ(e); n = n + 1; if r1 and I.cmpQ(r1, r2) == 0 and I.isOne8(I.mulModQ(r1, e)) then okc = okc + 1 end end
  OUT.invCheck = okc .. "/" .. n end
return OUT
