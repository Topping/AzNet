-- Fuzz of the integrated v2 decoders (density 5). Real crypto: today's C.Sign/C.Verify for v2T items, and the v3
-- key-prefixed short challenge (crypto3.lua Sign/VerifyE over pub || canon). Needs --crypto3 in runlua.js.
-- Receiver model per frame: DecodeFrame -> entries; chunks -> Feed -> reassembled bytes -> DecodeRaw once (no
-- recursion: chunk / legacy entries inside a reassembled payload are not followed).
local A, W2, C, C3 = AzNet, AzNet.Wire2, AzNet.Crypto, AzNet.Crypto3
local byte, char, sub, concat, floor = string.byte, string.char, string.sub, table.concat, math.floor
local HR = __hr                      -- high-resolution ms clock from the JS host
local CFG = __FUZZ or { n = 20000, nCrypto = 3000 }
math.randomseed(CFG.seed or 11)
local rnd = math.random
local NOW = 1700100000
local SCOPE = A.ScopeTag()
local OUT = {}

-- 1. signed corpus: 16 authors, P/R/V/D, v2T (today's signature) and v3 (key-prefixed), real-ish text -------------
local NAMES = { "Aldric Ashford", "Brannoc Blackthorn", "Caelith Copperfield", "Dravenna Dawnstrider", "Elowen Emberfall",
    "Faelar Frostmane", "Gorrim Greymantle", "Halvard Hollowell", "Isolde Ironvale", "Jorund Jadeshore", "Kaelith Kestrelwing",
    "Lunara Lightbringer", "Morwen Moonwhisper", "Nerith Northwind", "Orsolya Oakheart", "Perrin Proudmoore" }
local TEXTS = { "Looking for a healer and one dps for Deadmines run, leaving from Stormwind in 10 minutes. Whisper me!",
    "WTS [Lionheart Helm] 300g or best offer, can also craft [Arcanite Reaper] with your mats.",
    "Anyone know where the quest giver for the Onyxia attunement went? Been looking for an hour.",
    "Guild recruiting for Molten Core on Tuesday and Thursday nights, 8pm server time. All classes welcome.",
    "thanks for the run!", "lol", "Is the auction house broken for anyone else or is it just me?" }
local authors = {}
for i, n in ipairs(NAMES) do
    local priv, pub, kid = C.GenerateKeyPair(n)
    authors[i] = { name = n, privB64 = priv, pubB64 = pub, priv = A.B64Decode(priv), pub = A.B64Decode(pub), kid = kid }
end
local function rid(seed) return sub(C.SHA256Raw("id:" .. seed), 1, 9) end
local function v2SignString(it, kid)
    local env = W2.ToV1(it)
    return concat({ "AzNet-Env-v2", SCOPE, it.kind, it.author, kid, tostring(it.ts), env.pow, env.wire }, "\n")
end
local items, origKey = {}, {}
local function contentKey(it)          -- everything a signature covers, as a string
    if it.sigv == 2 then return "2|" .. (it.pub or "") .. "|" .. v2SignString(it, "?") end
    return "3|" .. (it.Y or "") .. "|" .. W2.Canon(it, SCOPE)
end
local tSign = HR()
for i = 1, 64 do
    local a = authors[(i - 1) % #authors + 1]
    local kinds = { "P", "R", "V", "D" }
    local k = kinds[(i - 1) % 4 + 1]
    local base = { kind = k, author = a.name, ts = NOW - (i * 7) % 500 }
    if k == "P" then base.app, base.board, base.title, base.body, base.tags = "scrolls", "tavern", A.PackText(TEXTS[i % #TEXTS + 1]:sub(1, 30)), A.PackText(TEXTS[(i + 2) % #TEXTS + 1] .. " " .. TEXTS[(i + 3) % #TEXTS + 1]), ""
    elseif k == "R" then base.app, base.root, base.parent, base.body = "scrolls", rid(i), (i % 3 == 0) and rid(i + 100) or rid(i), A.PackText(TEXTS[i % #TEXTS + 1])
    else base.target = rid(i * 3) end
    if k == "V" then base.val = (i % 3) - 1 end
    -- v2T: today's signature over the v1 sign string
    local it2 = {}
    for kk, v in pairs(base) do it2[kk] = v end
    it2.sigv, it2.pub = 2, a.pub
    it2.pow = (k == "P" or k == "R") and A.EncodeInt(i % 90) or nil
    local sig = A.B64Decode(C.Sign(a.privB64, a.pubB64, v2SignString(it2, a.kid)))
    it2.e16, it2.s = sub(sig, 1, 16), sub(sig, 17, 32)
    it2._a = a
    items[#items + 1] = it2
    -- v3: key-prefixed short challenge
    local it3 = {}
    for kk, v in pairs(base) do it3[kk] = v end
    it3.sigv, it3.Y = 3, a.pub
    it3.app = W2.AppHash("scrolls")
    if (k == "P" or k == "R") and i % 2 == 0 then it3.nonce = i end
    local _, e8, s = C3.Sign(a.priv, a.pub .. W2.Canon(it3, SCOPE))
    it3.e8, it3.s, it3._a = e8, s, a
    items[#items + 1] = it3
end
OUT.signMsPerItem = (HR() - tSign) / #items
for _, it in ipairs(items) do origKey[contentKey(it)] = true end
-- sanity: every original verifies
local function verify(it)
    if it.sigv == 2 then
        local kid = C.KeyId(A.B64Encode(it.pub))
        return C.Verify(A.B64Encode(it.pub), v2SignString(it, kid), A.B64Encode(it.e16 .. it.s)) and true or false
    end
    if not it.Y or #it.Y ~= 24 or not it.e8 or #it.e8 ~= 8 or not it.s or #it.s ~= 16 then return false end
    return C3.VerifyE(it.Y, it.Y .. W2.Canon(it, SCOPE), it.e8, it.s) and true or false
end
local okOrig = 0
for _, it in ipairs(items) do if verify(it) then okOrig = okOrig + 1 end end
OUT.originalsVerify = okOrig .. "/" .. #items

-- 2. base frames: items packed (text coding on), plus control items --------------------------------------------
local TEXT = { id = 5, M = W2.TextModels[5] }
local base = {}
local function addFrames(parts, sender)
    local fr = W2.Pack(parts, { now = NOW, text = TEXT, sender = sender }, {})
    for _, f in ipairs(fr) do base[#base + 1] = f end
end
for g = 1, 24 do
    local parts = {}
    for j = 1, 6 do parts[#parts + 1] = { it = items[(g * 5 + j * 7) % #items + 1], t = 0, now = NOW } end
    addFrames(parts, (g % 3 == 0) and items[g].author or nil)
end
local hks = {}
for i = 1, 200 do hks[i] = sub(C.SHA256Raw("k" .. i), 1, 8) end
for g = 1, 12 do
    local bc = W2.EncodeBeacon({ scope = "N1", digest = sub(C.SHA256Raw("d" .. g), 1, 8), sketch = g % 3 ~= 0, count = g * 37,
        bSum = { 1, 2, 3, 4, 5, 6, 7, 8 }, bCnt = { 9, 8, 7, 6, 5, 4, 3, 2 }, pub = (g % 2 == 0) and authors[g].pub or nil, feat = (g % 2 == 0) and 39 or nil, holdKey = g % 4 == 0 })
    local nn = { 0, 1, 20, 85, 180, 239 }
    local hs = {}
    for i = 1, nn[g % 6 + 1] do hs[i] = hks[i] end
    local sm = assert(W2.EncodeSummary({ kind = (g % 2 == 0) and "Q" or "A", shardBits = g % 3, shardIdx = 0, digest = sub(C.SHA256Raw("s" .. g), 1, 8), salt = g * 999,
        shardSum = g, shardCnt = g, hks = hs, P = 6, addr = (g % 4 == 0) and W2.AddrHash(NAMES[1]) or nil }))
    local pl = W2.EncodePull({ "abcd", "efgh", sub(rid(g), 1, 4) }, nil)
    addFrames({ { ctl = bc, t = 0 }, { ctl = sm, t = 0 }, { ctl = pl, t = 0 }, { it = items[g], t = 0, now = NOW } })
end
-- a long post that needs chunks (literal text so it stays long)
local long = {}
for kk, v in pairs(items[1]) do long[kk] = v end
long.body = A.PackText(string.rep(TEXTS[1] .. " ", 12))
do  -- sign it properly (v2T, today's signature)
    local a = long._a
    local sig = A.B64Decode(C.Sign(a.privB64, a.pubB64, v2SignString(long, a.kid)))
    long.e16, long.s = sub(sig, 1, 16), sub(sig, 17, 32)
    items[#items + 1] = long; origKey[contentKey(long)] = true
end
addFrames({ { it = long, t = 0, now = NOW } })
OUT.baseFrames = #base

-- 3. mutators -----------------------------------------------------------------------------------------------------
local function randBytes(n, lo, hi)
    local t = {}
    for i = 1, n do t[i] = char(rnd(lo or 0, hi or 255)) end
    return concat(t)
end
local function remask(raw)
    if #raw == 0 then return "\255" end
    if #raw > 249 then raw = sub(raw, 1, 249) end
    return W2.Mask(raw) or ("\255" .. raw)
end
local function rawOf(f) return W2.Unmask(f) or sub(f, 2) end
local function varint(v) local w = W2._bw.new(); W2._bw.varint(w, v); return W2._bw.str(w) end
local CAT = {}
CAT.random = function() return randBytes(rnd(1, 250)) end
CAT.randomMasked = function() return remask(randBytes(rnd(1, 249))) end
CAT.bitflip = function()
    local raw = rawOf(base[rnd(#base)])
    for _ = 1, rnd(1, 8) do
        local p = rnd(#raw)
        local b = byte(raw, p)
        local bitv = 2 ^ rnd(0, 7)
        b = (floor(b / bitv) % 2 == 1) and (b - bitv) or (b + bitv)
        raw = sub(raw, 1, p - 1) .. char(b) .. sub(raw, p + 1)
    end
    return remask(raw)
end
CAT.frameflip = function()   -- flips in the masked frame itself (may create NUL / v1-looking first bytes)
    local f = base[rnd(#base)]
    local p = rnd(#f)
    return sub(f, 1, p - 1) .. char(rnd(0, 255)) .. sub(f, p + 1)
end
CAT.truncate = function() local raw = rawOf(base[rnd(#base)]); return remask(sub(raw, 1, rnd(0, #raw - 1))) end
CAT.extend = function() local raw = rawOf(base[rnd(#base)]); return remask(raw .. randBytes(rnd(1, 40))) end
CAT.lengthLie = function()   -- a control item or text stream whose length field lies
    local subt = ({ 0, 2, 3, 4, 5, 6, 7, 9, 16, 31 })[rnd(10)]
    local body = randBytes(rnd(0, 60))
    local L = ({ 0, 1, #body, #body + 1, #body + 50, 127, 128, 16383, 2097151 })[rnd(9)]
    local lv = (L < 2097152) and varint(L) or "\255\255\255"
    local pre = (rnd(2) == 1) and rawOf(base[rnd(#base)]) or ""
    pre = sub(pre, 1, rnd(0, 120))
    return remask(pre .. char(7 * 32 + subt) .. lv .. body)
end
CAT.textBomb = function()   -- an E item header claiming coded text with an arbitrary stream
    local it = items[(rnd(16) - 1) * 4 + ((rnd(2) == 1) and 1 or 3)]   -- P items (v2T)
    local b = W2.EncodeItem(it, { now = NOW, text = TEXT }, W2.NewFrameState())
    if not b then return CAT.random() end
    local cut = #b - rnd(0, 120)
    return remask(sub(b, 1, math.max(10, cut)) .. randBytes(rnd(0, 120), 1, 255))
end
local bigQ = {}
CAT.maxStrings = function()   -- maximum-length fields: 70-char name, 255 B app and board, 400 B title, long body -> chunked
    if #bigQ == 0 then
        local it = {}
        for kk, v in pairs(items[1]) do it[kk] = v end
        it.author = string.rep("Abcdefghij ", 7):sub(1, 70)
        it.board = string.rep("b", 255)
        it.app = string.rep("a", 255)
        it.title = string.rep("x", 400)
        it.body = string.rep("y", rnd(200, 900))
        local fr = W2.Pack({ { it = it, t = 0, now = NOW } }, { now = NOW }, {})
        if not fr then return CAT.random() end
        for i = #fr, 1, -1 do bigQ[#bigQ + 1] = fr[i] end
    end
    return table.remove(bigQ)
end
CAT.unknownNested = function()
    local t = {}
    for _ = 1, rnd(1, 12) do
        local c = rnd(6)
        if c == 1 then local body = randBytes(rnd(0, 20)); t[#t + 1] = char(5 * 32 + rnd(0, 31)) .. varint(#body) .. body       -- kind 5
        elseif c == 2 then local body = randBytes(rnd(0, 20)); t[#t + 1] = char(6 * 32 + rnd(0, 31)) .. varint(#body) .. body  -- kind 6
        elseif c == 3 then local body = randBytes(rnd(0, 10)); t[#t + 1] = W2.EncodeControl(31, body)                        -- GREASE
        elseif c == 4 then t[#t + 1] = W2.EncodeControl(0, randBytes(rnd(0, 10)))                                             -- EXT
        elseif c == 5 then t[#t + 1] = W2.EncodeControl(2, sub(base[rnd(#base)], 1, 60))                                      -- LEGACY holding a v2 frame
        else t[#t + 1] = W2.EncodeChunk(rnd(0, 1023), rnd(1, 8), rnd(1, 8), W2.EncodeChunk(1, 1, 2, randBytes(10), false), false) end   -- chunk in chunk
    end
    local raw = concat(t)
    if rnd(2) == 1 then raw = raw .. rawOf(base[rnd(#base)]) end
    return remask(sub(raw, 1, 249))
end
CAT.allHigh = function()
    local t = {}
    for v = 128, 255 do t[#t + 1] = char(v) end
    local hi = concat(t)
    local r = rnd(3)
    if r == 1 then return "\255" .. randBytes(249, 128, 255) end
    if r == 2 then return W2.Mask(hi .. randBytes(rnd(0, 120), 0, 255)) or ("\128" .. hi) end
    return char(2) .. char(rnd(1, 255)) .. randBytes(rnd(0, 248), 128, 255)
end
local CATS = { "random", "randomMasked", "bitflip", "frameflip", "truncate", "extend", "lengthLie", "textBomb", "maxStrings", "unknownNested", "allHigh" }

-- 4. receiver + checks ---------------------------------------------------------------------------------------------
local function strBytes(it)
    local n = 0
    for _, k in ipairs({ "author", "title", "body", "tags", "board", "app" }) do if type(it[k]) == "string" then n = n + #it[k] end end
    return n
end
local S = { total = 0, escapes = 0, maxMs = 0, maxMsCat = "", maxOut = 0, maxOutCat = "", sumMs = 0, entries = 0, items = 0, v1 = 0, rejected = 0,
    byCat = {}, wholes = 0, overBudget = 0 }
local function run1(f, re, cat)
    local t0 = HR()
    local ok, e, er, out, its = pcall(function()
        local e, er = W2.DecodeFrame(f, { now = NOW + rnd(-150, 150), sender = (rnd(2) == 1) and NAMES[rnd(#NAMES)] or nil })
        local out, its = 0, {}
        if e and not e.v1 then
            for _, en in ipairs(e) do
                if en.t == "item" then out = out + strBytes(en.it); its[#its + 1] = en.it
                elseif en.t == "legacy" then out = out + #en.payload
                elseif en.t == "chunk" then
                    out = out + #en.slice
                    local whole = W2.Feed(re, cat, en)
                    if whole then
                        S.wholes = S.wholes + 1
                        local e2 = W2.DecodeRaw(whole, { now = NOW })
                        for _, x in ipairs(e2) do if x.t == "item" then out = out + strBytes(x.it); its[#its + 1] = x.it end end
                    end
                end
            end
        end
        return e, er, out, its
    end)
    local dt = HR() - t0
    S.total = S.total + 1
    local bc = S.byCat[cat] or { n = 0, esc = 0, maxMs = 0, items = 0, maxOut = 0 }
    S.byCat[cat] = bc
    bc.n = bc.n + 1
    if not ok then S.escapes = S.escapes + 1; bc.esc = bc.esc + 1; S.lastEscape = tostring(e); return nil end
    if e and e.v1 then S.v1 = S.v1 + 1 elseif not e then S.rejected = S.rejected + 1 end
    S.sumMs = S.sumMs + dt
    if dt > S.maxMs then S.maxMs = dt; S.maxMsCat = cat end
    if dt > bc.maxMs then bc.maxMs = dt end
    if dt > 2.0 then S.overBudget = S.overBudget + 1 end
    if out > S.maxOut then S.maxOut = out; S.maxOutCat = cat end
    if out > bc.maxOut then bc.maxOut = out end
    bc.items = bc.items + #its
    S.items = S.items + #its
    return its
end

-- 5. main loop: non-crypto checks on every frame; real signature checks on the first nCrypto mutated frames -------
local SIG = { checked = 0, unchanged = 0, mutatedRejected = 0, mutatedAccepted = 0, verifyMs = 0 }
local re = W2.NewReassembly()
for i = 1, CFG.n do
    if i % 2000 == 0 then re = W2.NewReassembly() end
    local cat = CATS[(i - 1) % #CATS + 1]
    local f = CAT[cat]()
    local its = run1(f, re, cat)
    if its and i <= CFG.nCrypto * #CATS then
        for _, it in ipairs(its) do
            if SIG.checked < CFG.nCrypto * 3 then
                local okk, key = pcall(contentKey, it)
                if not okk then SIG.malformedAccepted = (SIG.malformedAccepted or 0) + 1; key = nil end
                if key and origKey[key] then SIG.unchanged = SIG.unchanged + 1
                elseif key then
                    SIG.checked = SIG.checked + 1
                    local t0 = HR()
                    local ok = pcall(verify, it) and verify(it)
                    SIG.verifyMs = SIG.verifyMs + (HR() - t0)
                    if ok then SIG.mutatedAccepted = SIG.mutatedAccepted + 1; SIG.example = it.kind .. ":" .. tostring(it.author)
                    else SIG.mutatedRejected = SIG.mutatedRejected + 1 end
                end
            end
        end
    end
end
-- the unmutated base frames decode back to originals that verify
local baseOk, baseItems = 0, 0
local re2 = W2.NewReassembly()
for _, f in ipairs(base) do
    local e = W2.DecodeFrame(f, { now = NOW })
    for _, en in ipairs(e or {}) do
        local it = en.it
        if en.t == "chunk" then local w = W2.Feed(re2, "b", en); if w then it = W2.DecodeRaw(w, { now = NOW })[1].it end end
        if it then baseItems = baseItems + 1; if origKey[contentKey(it)] and verify(it) then baseOk = baseOk + 1 end end
    end
end
OUT.baseDecodeVerify = baseOk .. "/" .. baseItems
-- worst-case text decode: random coded streams of 16..240 B under the integrated caps (8c + 32 per field, field caps)
do
    local M = W2.TextModels[5]
    local worst, worstOut, nrej = 0, 0, 0
    for i = 1, 3000 do
        local c = ({ 16, 64, 128, 200, 240 })[i % 5 + 1]
        local sIn = randBytes(c, 1, 255)
        local caps = { math.min(400, 8 * c + 32), math.min(1400, 8 * c + 32) }
        local t0 = HR()
        local r = AzNet.AzText.Decode(M, sIn, { 1, 2 }, caps)
        local dt = HR() - t0
        if dt > worst then worst = dt end
        if r then local o = #r[1] + #r[2]; if o > worstOut then worstOut = o end else nrej = nrej + 1 end
    end
    -- the uncapped decoder on the same inputs (today's AzText caps only: 400 / 1400)
    local worstU = 0
    for i = 1, 600 do
        local sIn = randBytes(240, 1, 255)
        local t0 = HR()
        AzNet.AzText.Decode(M, sIn, { 1, 2 }, { 400, 1400 })
        local dt = HR() - t0
        if dt > worstU then worstU = dt end
    end
    OUT.textWorst = { maxMs = worst, maxOut = worstOut, rejectedByCap = nrej, maxMsFieldCapsOnly240B = worstU }
end
S.meanMs = S.sumMs / S.total
OUT.fuzz = S
OUT.sig = SIG
OUT.sig.verifyMsMean = SIG.verifyMs / math.max(1, SIG.checked)
-- JSON-ish
local function J(v)
    local t = type(v)
    if t == "table" then local o = {}; for k, x in pairs(v) do o[#o + 1] = string.format("%q", tostring(k)) .. ":" .. J(x) end; return "{" .. concat(o, ",") .. "}"
    elseif t == "number" then return string.format("%.6g", v) elseif t == "string" then return string.format("%q", v) else return tostring(v) end
end
return J(OUT)
