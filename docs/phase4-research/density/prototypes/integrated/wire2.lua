-------------------------------------------------------------------------------
--  AzNet integrated v2 wire codec -- DESIGN PROTOTYPE (density team, member 5: integration). Not part of the addon.
--  Built from the lanes' code, not rewritten:
--    * envelope lane  density/envelope/env2.lua  : mask frame, bit writer/reader, 5-bit names, E items (v2T + v3),
--                                                  control items, chunking, v1 <-> item transcoding, v3 canon
--    * control lane   density/control/proto.lua   : keyed Mix / SaltKeys, Golomb-coded sets (loaded as CTL)
--    * text lane      density/text/lua/AzText.lua : PPM-lite order-2 range coder (loaded as AzText)
--  Changes against env2.lua (all marked "INT:"): mask fallback rule + packer guarantee, text coding of P/R fields,
--  control items BEACON / SUMMARY / PULL (replacing the lane's separate b / s / w / m / c frames), one length rule for
--  every control sub-type except the frame-ending CHUNK, to-end chunk tails, EXT binding, length-skipped kinds 5/6,
--  feature word, top-level DecodeFrame with v1 routing and hard caps.
--  Lua 5.1 rules: doubles only, no integer division, no bitwise operators, no goto, no string.pack. `bit` is used only
--  by proto.lua's Mix (WoW has it; the test host provides a LuaBitOp-like shim) and, if present, for the XOR table.
-------------------------------------------------------------------------------
local A = AzNet
local W2 = {}
A.Wire2 = W2
A.Env2 = W2          -- so the envelope lane's v3test.lua / crypto3.lua run unchanged against this codec
local CTL = A.CtlProto          -- density/control/proto.lua (GCS, Mix)
local AzText = A.AzText         -- density/text/lua/AzText.lua

local byte, char, sub, find, gsub, concat = string.byte, string.char, string.sub, string.find, string.gsub, table.concat
local floor, min = math.floor, math.min

local POW2 = {}
for i = 0, 53 do POW2[i] = 2 ^ i end

-------------------------------------------------------------------------------
--  1. Frame layer: k || (raw XOR k)
-------------------------------------------------------------------------------
local XOR8
if type(bit) == "table" and type(bit.bxor) == "function" then
    XOR8 = function(a, b) return bit.bxor(a, b) % 256 end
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

W2.MAX_FRAME = 250
W2.MAX_RAW = 249            -- 1-byte mask form
W2.MAX_RAW_ESC = 248        -- 2-byte escape form (0x02 k)
W2.FRAME_ESC = 2            -- first byte of the escape form; 0x01, 0x03..0x08 reserved for future frame formats

-- INT: returns the frame, or nil + "nomask" when raw is 249 B and holds all 128 values 0x80..0xFF (the packer then
-- moves its last item to the next frame / shortens the chunk slice). Never nil for raw <= 248 B.
function W2.Mask(raw)
    local n = #raw
    if n == 0 or n > W2.MAX_RAW then return nil, "size" end
    for k = 255, 128, -1 do
        if not find(raw, char(k), 1, true) then return char(k) .. (gsub(raw, ".", xmap(k))) end
    end
    if n > W2.MAX_RAW_ESC then return nil, "nomask" end
    for k = 255, 1, -1 do   -- <= 248 bytes hold at most 248 distinct values: one of 255 candidates is free
        if not find(raw, char(k), 1, true) then return char(W2.FRAME_ESC) .. char(k) .. (gsub(raw, ".", xmap(k))) end
    end
    return nil, "nomask"
end

-- returns raw, or nil + "v1" for a frame of today's format (first byte < 0x80 and not 0x02), or nil + error
function W2.Unmask(frame)
    local k = byte(frame, 1)
    if not k then return nil, "empty" end
    if k >= 128 then return (gsub(sub(frame, 2), ".", xmap(k))) end
    if k == W2.FRAME_ESC then
        local k2 = byte(frame, 2)
        if not k2 or k2 == 0 then return nil, "esc" end
        return (gsub(sub(frame, 3), ".", xmap(k2)))
    end
    if k >= 1 and k <= 8 then return nil, "reserved" end
    return nil, "v1"
end

-------------------------------------------------------------------------------
--  2. Bit writer / reader (env2.lua, unchanged)
-------------------------------------------------------------------------------
local function bwNew() return { out = {}, acc = 0, n = 0 } end
local function bwPut(w, v, nbits)
    while nbits > 0 do
        local take = 8 - w.n
        if take > nbits then take = nbits end
        local shift = POW2[nbits - take]
        local top = floor(v / shift)
        v = v - top * shift
        nbits = nbits - take
        w.acc = w.acc * POW2[take] + top
        w.n = w.n + take
        if w.n == 8 then
            local o = w.out
            o[#o + 1] = char(w.acc)
            w.acc, w.n = 0, 0
        end
    end
end
local function bwAlign(w) if w.n > 0 then bwPut(w, 0, 8 - w.n) end end
local function bwRaw(w, s) bwAlign(w); w.out[#w.out + 1] = s end
local function bwVarint(w, v)
    bwAlign(w)
    local o = w.out
    while v >= 128 do
        local lo = v % 128
        o[#o + 1] = char(128 + lo)
        v = (v - lo) / 128
    end
    o[#o + 1] = char(v)
end
local function bwStr(w) bwAlign(w); return concat(w.out) end
local function vlen(v) if v < 128 then return 1 elseif v < 16384 then return 2 else return 3 end end
W2._bw = { new = bwNew, put = bwPut, align = bwAlign, raw = bwRaw, varint = bwVarint, str = bwStr }
local function varintStr(v) local w = bwNew(); bwVarint(w, v); return bwStr(w) end

local function brNew(s, pos, lim) return { s = s, pos = pos or 1, bit = 0, lim = lim or #s } end
local function brGet(r, nbits)
    local v = 0
    while nbits > 0 do
        if r.pos > r.lim then error("eof", 0) end
        local b = byte(r.s, r.pos)
        local avail = 8 - r.bit
        local take = avail
        if take > nbits then take = nbits end
        local x = floor(b / POW2[avail - take]) % POW2[take]
        v = v * POW2[take] + x
        r.bit = r.bit + take
        nbits = nbits - take
        if r.bit == 8 then r.bit = 0; r.pos = r.pos + 1 end
    end
    return floor(v)
end
local function brAlign(r) if r.bit > 0 then r.bit = 0; r.pos = r.pos + 1 end end
local function brRaw(r, n)
    brAlign(r)
    if n < 0 or r.pos + n - 1 > r.lim then error("eof", 0) end
    local s = sub(r.s, r.pos, r.pos + n - 1)
    r.pos = r.pos + n
    return s
end
local function brVarint(r)
    brAlign(r)
    local v, mul = 0, 1
    for _ = 1, 3 do
        if r.pos > r.lim then error("eof", 0) end
        local b = byte(r.s, r.pos)
        r.pos = r.pos + 1
        if b < 128 then return v + b * mul end
        v = v + (b - 128) * mul
        mul = mul * 128
    end
    error("varint", 0)
end
W2._br = { new = brNew, get = brGet, align = brAlign, raw = brRaw, varint = brVarint }

-------------------------------------------------------------------------------
--  3. Author name codec (env2.lua, unchanged)
-------------------------------------------------------------------------------
local SYM_END, SYM_SP, SYM_FLIP, SYM_DIG, SYM_C3, SYM_RAW = 0, 27, 28, 29, 30, 31
W2.MAX_NAME_SYMS = 72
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
    local out, wordStart, flip = {}, true, false
    for _ = 1, W2.MAX_NAME_SYMS do
        local s = brGet(r, 5)
        if s == SYM_END then
            if flip then error("name", 0) end
            if #out == 0 then error("name", 0) end
            return concat(out)
        elseif s >= 1 and s <= 26 then
            local upper = wordStart
            if flip then upper = not upper end
            out[#out + 1] = char((upper and 64 or 96) + s)
            wordStart, flip = false, false
        elseif s == SYM_SP then out[#out + 1] = " "; wordStart = true
        elseif s == SYM_FLIP then flip = true
        elseif s == SYM_DIG then
            local d = brGet(r, 4)
            if d > 9 then error("name", 0) end
            out[#out + 1] = char(48 + d); wordStart = false
        elseif s == SYM_C3 then out[#out + 1] = "\195" .. char(0x80 + brGet(r, 6)); wordStart = false
        else out[#out + 1] = char(brGet(r, 8)); wordStart = false
        end
    end
    error("name", 0)
end
W2._putName, W2._getName = putName, getName
function W2.NameBytes(name) local w = bwNew(); putName(w, name); return #bwStr(w) end
function W2.NameBits(name) local w = bwNew(); putName(w, name); return #w.out * 8 + w.n end

-------------------------------------------------------------------------------
--  4. Static tables
-------------------------------------------------------------------------------
W2.APPS = { "scrolls", "lfg", "market", "guildcal", "presence" }
W2.BOARDS = { "trade", "lfg", "guild", "help", "rp", "news", "events", "pvp", "raid", "dungeon" }
local APPIDX, BOARDIDX = {}, {}
for i, v in ipairs(W2.APPS) do APPIDX[v] = i end
for i, v in ipairs(W2.BOARDS) do BOARDIDX[v] = i end
function W2.AppHash(slug) return sub(A.Crypto.SHA256Raw("AzNet-App-v1:" .. slug), 1, 3) end
local APPHASH = {}
local function appHashOf(i)
    if not APPHASH[i] then APPHASH[i] = W2.AppHash(W2.APPS[i]) end
    return APPHASH[i]
end
W2.RULESETS = { "N", "P", "R", "Q", "H" }      -- Base.lua RULESET_CODE
local RULEIDX = {}
for i, v in ipairs(W2.RULESETS) do RULEIDX[v] = i - 1 end

-- INT: feature word, advertised per link (v1 beacon: the decimal `ver` field, which HEAD parses with (%d+) and never
-- reads; v2 beacon: a varint in the BEACON item). bit 0 is 1 in every word, so today's "1" means "v1 only".
W2.FEAT = { LEGACY = 1, V2 = 2, V3SIG = 4, BIGBN = 8 }       -- bits 4..15: text table id t held -> bit t (t = 4..15)
function W2.FeatTable(id) return POW2[id] end
function W2.HasFeat(word, bitv) return floor((word or 1) / bitv) % 2 == 1 end
-- what a sender may use towards one destination (or the intersection over a broadcast audience)
function W2.Choose(peerFeat, myFeat)
    local both = function(b) return W2.HasFeat(peerFeat, b) and W2.HasFeat(myFeat, b) end
    local r = { v2 = both(W2.FEAT.V2), v3 = both(W2.FEAT.V3SIG), bigbn = both(W2.FEAT.BIGBN) }
    for t = 15, 4, -1 do if both(POW2[t]) then r.text = t; break end end
    if not r.v2 then r.v3, r.text, r.bigbn = false, nil, false end
    return r
end
function W2.FeatOfAudience(feats)   -- AND over every listener heard on the channel
    local w = 65535
    for _, f in ipairs(feats) do
        local x = 0
        for b = 0, 15 do if W2.HasFeat(f, POW2[b]) and W2.HasFeat(w, POW2[b]) then x = x + POW2[b] end end
        w = x
    end
    return w
end

-------------------------------------------------------------------------------
--  5. Helpers
-------------------------------------------------------------------------------
local B64, UNB64 = A.B64Encode, A.B64Decode
local function idToRaw(id)
    if type(id) ~= "string" or #id ~= 12 or not find(id, "^[%w_%-]+$") then return nil end
    local raw = UNB64(id)
    if not raw or #raw ~= 9 or B64(raw) ~= id then return nil end
    return raw
end
W2.IdToRaw = idToRaw
local function u32(v) return char(floor(v / 16777216) % 256, floor(v / 65536) % 256, floor(v / 256) % 256, v % 256) end
local function w16(v) return char(floor(v / 256) % 256, v % 256) end
local function r16(s, i) local a, b = byte(s, i, i + 1); return a * 256 + b end

-------------------------------------------------------------------------------
--  6. Text coding (INT). Fields are today's PackText strings (what the signatures cover); coding is a transport
--  choice per hop. P: title (marker 1) + body (marker 2) in one range-coder stream; R: body (marker 3).
-------------------------------------------------------------------------------
W2.TEXT_CAP = { title = 400, body = 1400, reply = 1400 }   -- decode-bomb caps on the PackText domain
W2.TEXT_RATIO = 8          -- a coded stream of c bytes may decode to at most 8c + 32 bytes per field (encoder obeys it)
local TCACHE, TCACHE_N = {}, 0
local function textEncode(tab, fields, key)
    local ck = tab.id .. "\0" .. key
    local c = TCACHE[ck]
    if c ~= nil then return c or nil end
    local s = AzText.Encode(tab.M, fields)
    if TCACHE_N > 20000 then TCACHE, TCACHE_N = {}, 0 end
    TCACHE[ck] = s or false; TCACHE_N = TCACHE_N + 1
    return s
end
W2.TextModels = {}   -- id -> loaded AzText model

-------------------------------------------------------------------------------
--  7. Envelope items (env2.lua + INT text coding)
-------------------------------------------------------------------------------
local KIND = { P = 0, R = 1, V = 2, D = 3, L = 4 }
local KINDS = { [0] = "P", "R", "V", "D", "L" }
local VAL2 = { [0] = 0, [1] = 1, [-1] = 2 }
local VALOF = { [0] = 0, [1] = 1, [2] = -1 }
W2.TS_FUTURE, W2.TS_MARGIN, W2.TS10_BACK, W2.TS10_FWD = 2048, 900, 600, 60
local M21 = POW2[21]

local function sameKey(a, b)
    if a.author ~= b.author then return false end
    local ka = a.pub or a.Y
    local kb = b.pub or b.Y
    return ka ~= nil and ka == kb
end
local function appCodeOf(it)
    if it.sigv == 3 then
        for i = 1, #W2.APPS do if appHashOf(i) == it.app then return i end end
        return nil
    end
    return APPIDX[it.app]
end

-- ctx = { sender = name|nil (nil on BNET), now = server time, text = {id, M} | nil }
function W2.EncodeItem(it, ctx, st)
    local k = KIND[it.kind]
    if not k then return nil, "kind" end
    local v3 = (it.sigv == 3)
    local w = bwNew()
    local I, J = 0, nil
    local prev = st.prev
    if prev and sameKey(prev, it) then I = 2
    else
        for j = 1, min(#st.ids, 16) do
            if sameKey(st.ids[j], it) then I, J = 3, j - 1; break end
        end
        if I == 0 and ctx.sender and ctx.sender == it.author then I = 1 end
    end
    local now = ctx.now
    if not now then return nil, "now" end
    local T, tsBits, tsVal
    if prev and prev.ts == it.ts then T, tsBits, tsVal = 1, 0, 0
    elseif it.ts >= now - W2.TS10_BACK and it.ts <= now + W2.TS10_FWD then T, tsBits, tsVal = 3, 10, it.ts % 1024
    elseif prev and it.ts - prev.ts >= -128 and it.ts - prev.ts <= 127 then T, tsBits, tsVal = 2, 8, (it.ts - prev.ts) % 256
    elseif it.ts >= now - M21 + W2.TS_FUTURE + W2.TS_MARGIN and it.ts <= now + W2.TS_FUTURE - W2.TS_MARGIN then
        T, tsBits, tsVal = 0, 21, it.ts % M21
    else return nil, "ts outside window" end
    bwPut(w, k, 3); bwPut(w, I, 2); bwPut(w, v3 and 1 or 0, 1); bwPut(w, T, 2)
    if I == 3 then bwPut(w, J, 4) end
    if tsBits > 0 then bwPut(w, tsVal, tsBits) end
    local hasApp = v3 or it.kind == "P" or it.kind == "R"
    local appExt = nil
    if hasApp then
        local code = appCodeOf(it)
        local pa = st.prevApp[it.sigv]
        local same = pa ~= nil and pa == it.app
        if not same and pa == nil and code == 1 then same = true end
        if same then bwPut(w, 0, 3)
        elseif code and code <= 5 then bwPut(w, code, 3)
        else bwPut(w, 7, 3); appExt = true end
    end
    local pow, powLit, boardMode, boardExt = nil, nil, nil, nil
    -- INT: text coding decision (P/R): coded stream if it is shorter than the literal fields
    local coded, tab = nil, ctx.text
    if (it.kind == "P" or it.kind == "R") and tab then
        local lit, c
        if it.kind == "P" then
            lit = vlen(#it.title) + #it.title + vlen(#it.body) + #it.body
            c = textEncode(tab, { 1, it.title, 2, it.body }, "P" .. it.title .. "\0" .. it.body)
        else
            lit = vlen(#it.body) + #it.body
            c = textEncode(tab, { 3, it.body }, "R" .. it.body)
        end
        local maxF = (it.kind == "P") and math.max(#it.title, #it.body) or #it.body
        if c and vlen(#c) + #c + 1 < lit and maxF <= W2.TEXT_RATIO * #c + 32 then coded = c end   -- +1: 4-bit table id
    end
    if it.kind == "P" then
        local bd, bdExt = 0, nil
        if it.board == "tavern" then bd = 0
        elseif BOARDIDX[it.board] then bd, bdExt = 1, BOARDIDX[it.board]
        else bd, bdExt = 2, it.board end
        bwPut(w, bd, 2); bwPut(w, (it.tags ~= nil and it.tags ~= "") and 1 or 0, 1)
        boardMode, boardExt = bd, bdExt
    elseif it.kind == "R" then
        bwPut(w, (it.parent == it.root) and 1 or 0, 1)
    elseif it.kind == "V" then
        local vv = VAL2[it.val]
        if not vv then return nil, "val" end
        bwPut(w, vv, 2)
    elseif it.kind == "L" then
        local n = #it.votes
        if n < 1 or n > 32 then return nil, "ledger size" end
        bwPut(w, n - 1, 5); bwPut(w, (it.tw == 6) and 1 or 0, 1)
    end
    if it.kind == "P" or it.kind == "R" then
        if v3 then bwPut(w, it.nonce and 1 or 0, 1); pow = it.nonce
        else
            local n = A.DecodeInt(it.pow or "")
            if n and n < 16384 and A.EncodeInt(n) == it.pow then pow = n; bwPut(w, 0, 1)
            else powLit = it.pow or ""; bwPut(w, 1, 1) end
        end
        bwPut(w, coded and 1 or 0, 1)                       -- INT: Tx
        if coded then bwPut(w, tab.id, 4) end              -- INT: table id
    end
    if appExt then
        if v3 then bwPut(w, byte(it.app, 1), 8); bwPut(w, byte(it.app, 2), 8); bwPut(w, byte(it.app, 3), 8)
        else
            local s = it.app or ""
            if #s > 255 then return nil, "app" end
            bwPut(w, #s, 8)
            for i = 1, #s do bwPut(w, byte(s, i), 8) end
        end
    end
    if it.kind == "P" then
        if boardMode == 1 then bwPut(w, boardExt, 8)
        elseif boardMode == 2 then
            local s = boardExt
            if #s > 255 then return nil, "board" end
            bwPut(w, #s, 8)
            for i = 1, #s do bwPut(w, byte(s, i), 8) end
        end
    end
    if I == 0 then putName(w, it.author) end
    if it.kind == "L" then for i = 1, #it.votes do bwPut(w, VAL2[it.votes[i].val], 2) end end
    if v3 then
        -- VERIFIER FIX 3: key-prefixed short challenge, e8 = H8(R || pub || canon); no R-form. I <= 1 carries the pub.
        if I <= 1 then bwRaw(w, it.Y); bwRaw(w, it.e8); bwRaw(w, it.s) else bwRaw(w, it.e8); bwRaw(w, it.s) end
    else
        if I <= 1 then bwRaw(w, it.pub) end
        bwRaw(w, it.e16); bwRaw(w, it.s)
    end
    if pow then bwVarint(w, pow) end
    if powLit then if #powLit > 255 then return nil, "pow" end; bwVarint(w, #powLit); bwRaw(w, powLit) end
    if it.kind == "P" then
        if coded then bwVarint(w, #coded); bwRaw(w, coded)
        else bwVarint(w, #it.title); bwRaw(w, it.title); bwVarint(w, #it.body); bwRaw(w, it.body) end
        if it.tags ~= nil and it.tags ~= "" then bwVarint(w, #it.tags); bwRaw(w, it.tags) end
    elseif it.kind == "R" then
        bwRaw(w, it.root)
        if it.parent ~= it.root then bwRaw(w, it.parent) end
        if coded then bwVarint(w, #coded); bwRaw(w, coded) else bwVarint(w, #it.body); bwRaw(w, it.body) end
    elseif it.kind == "V" or it.kind == "D" then
        bwRaw(w, it.target)
    elseif it.kind == "L" then
        for i = 1, #it.votes do bwRaw(w, it.votes[i].target) end
    end
    return bwStr(w), I, T, coded ~= nil
end

local function stPush(st, it)
    st.ids[#st.ids + 1] = it
    st.prev = it
    if it.sigv == 3 or it.kind == "P" or it.kind == "R" then st.prevApp[it.sigv] = it.app end
end
W2._stPush = stPush
function W2.NewFrameState() return { ids = {}, prev = nil, prevApp = {} } end

local function decodeItem(r, ctx, st, k)
    local it = { kind = KINDS[k] }
    local I = brGet(r, 2)
    local v3 = brGet(r, 1) == 1
    local T = brGet(r, 2)
    it.sigv = v3 and 3 or 2
    local ref = nil
    if I == 3 then
        ref = st.ids[brGet(r, 4) + 1]
        if not ref then error("ref", 0) end
    elseif I == 2 then
        ref = st.prev
        if not ref then error("ref", 0) end
    end
    local prev = st.prev
    if T == 0 then
        local v = brGet(r, 21)
        if not ctx.now then error("now", 0) end
        local base = ctx.now + W2.TS_FUTURE - 1
        it.ts = base - ((base - v) % M21)
    elseif T == 1 then
        if not prev then error("ts", 0) end
        it.ts = prev.ts
    elseif T == 2 then
        if not prev then error("ts", 0) end
        local d = brGet(r, 8)
        if d >= 128 then d = d - 256 end
        it.ts = prev.ts + d
    else
        local v = brGet(r, 10)
        if not ctx.now then error("now", 0) end
        local base = ctx.now + 256
        it.ts = base - ((base - v) % 1024)
    end
    local hasApp = v3 or it.kind == "P" or it.kind == "R"
    local acode = nil
    if hasApp then acode = brGet(r, 3) end
    local bd, tagsOn, powEsc, prOn, ledgerN, tw, tx, tid
    if it.kind == "P" then bd = brGet(r, 2); tagsOn = brGet(r, 1) == 1
    elseif it.kind == "R" then prOn = brGet(r, 1) == 1
    elseif it.kind == "V" then
        local vv = brGet(r, 2)
        if vv == 3 then error("val", 0) end
        it.val = VALOF[vv]
    elseif it.kind == "L" then ledgerN = brGet(r, 5) + 1; tw = brGet(r, 1) == 1 and 6 or 9; it.tw = tw
    end
    if it.kind == "P" or it.kind == "R" then
        powEsc = brGet(r, 1) == 1
        tx = brGet(r, 1) == 1
        if tx then tid = brGet(r, 4) end
    end
    if hasApp then
        if acode == 0 then
            if st.prevApp[it.sigv] ~= nil then it.app = st.prevApp[it.sigv]
            else it.app = v3 and appHashOf(1) or W2.APPS[1] end
        elseif acode <= 5 then it.app = v3 and appHashOf(acode) or W2.APPS[acode]
        elseif acode == 7 then
            if v3 then it.app = char(brGet(r, 8), brGet(r, 8), brGet(r, 8))
            else
                local n = brGet(r, 8)
                local t = {}
                for i = 1, n do t[i] = char(brGet(r, 8)) end
                it.app = concat(t)
            end
        else error("app6", 0) end
    end
    if it.kind == "P" then
        if bd == 0 then it.board = "tavern"
        elseif bd == 1 then it.board = W2.BOARDS[brGet(r, 8)] or error("board", 0)
        elseif bd == 2 then
            local n = brGet(r, 8)
            local t = {}
            for i = 1, n do t[i] = char(brGet(r, 8)) end
            it.board = concat(t)
        else error("board", 0) end
    end
    if I == 0 then it.author = getName(r)
    elseif I == 1 then
        if not ctx.sender then error("sender", 0) end
        it.author = ctx.sender
    else it.author = ref.author end
    local vals
    if it.kind == "L" then vals = {}; for i = 1, ledgerN do vals[i] = VALOF[brGet(r, 2)] or error("val", 0) end end   -- FUZZ FIX: code 3 reserved
    if v3 then
        if I <= 1 then it.Y = brRaw(r, 24); it.e8 = brRaw(r, 8); it.s = brRaw(r, 16)
        else it.e8 = brRaw(r, 8); it.s = brRaw(r, 16); it.Y = ref.Y or ref.pub; it.keyRef = ref end
    else
        if I <= 1 then it.pub = brRaw(r, 24) else it.pub = ref.pub or ref.Y; it.keyRef = ref end
        it.e16 = brRaw(r, 16); it.s = brRaw(r, 16)
    end
    if it.kind == "P" or it.kind == "R" then
        if v3 then
            if powEsc then it.nonce = brVarint(r) end
        else
            if powEsc then local n = brVarint(r); it.pow = brRaw(r, n) else it.pow = A.EncodeInt(brVarint(r)) end
        end
    end
    local function decodeText(markers, caps)
        local M = W2.TextModels[tid]
        if not M then error("texttable", 0) end
        local s = brRaw(r, brVarint(r))
        local cc = {}
        for i = 1, #caps do cc[i] = min(caps[i], W2.TEXT_RATIO * #s + 32) end   -- VERIFIER FIX 4: decode-cost cap
        local res = AzText.Decode(M, s, markers, cc)
        if not res then error("textdecode", 0) end
        return res
    end
    if it.kind == "P" then
        if tx then
            local res = decodeText({ 1, 2 }, { W2.TEXT_CAP.title, W2.TEXT_CAP.body })
            it.title, it.body = res[1], res[2]
        else
            it.title = brRaw(r, brVarint(r))
            it.body = brRaw(r, brVarint(r))
        end
        it.tags = tagsOn and brRaw(r, brVarint(r)) or ""
        it.textCoded = tx
    elseif it.kind == "R" then
        it.root = brRaw(r, 9)
        it.parent = prOn and it.root or brRaw(r, 9)
        if tx then it.body = decodeText({ 3 }, { W2.TEXT_CAP.reply })[1] else it.body = brRaw(r, brVarint(r)) end
        it.textCoded = tx
    elseif it.kind == "V" or it.kind == "D" then
        it.target = brRaw(r, 9)
    elseif it.kind == "L" then
        it.votes = {}
        for i = 1, ledgerN do it.votes[i] = { target = brRaw(r, tw), val = vals[i] } end
    end
    brAlign(r)
    return it
end

-------------------------------------------------------------------------------
--  8. Control items (K = 7). INT: every sub-type except CHUNK (frame-ending) carries a varint length, so a parser
--  that does not know a sub-type, or a newer layout of one it knows, skips or truncates it (must-ignore).
--   0 EXT     signed TLVs for the next E item (v3 canon)    16..30 reserved: skipped by length
--   1 CHUNK   msgId 10 | idx-1 3 | tot-1 3, slice to end      31 GREASE: skipped by length
--   2 LEGACY  a v1 payload
--   3 HOP     unsigned hop-by-hop TLVs
--   4 CHUNK+  2 B header + slice (a chunk tail that is not last in its frame)
--   5 BEACON  6 SUMMARY  7 PULL     8..15 reserved for core layouts (skipped by length until defined)
-------------------------------------------------------------------------------
local X_EXT, X_CHUNK_END, X_LEGACY, X_HOP, X_CHUNK_LEN, X_BEACON, X_SUMMARY, X_PULL, X_GREASE = 0, 1, 2, 3, 4, 5, 6, 7, 31
W2.X = { EXT = 0, CHUNK = 1, LEGACY = 2, HOP = 3, CHUNKP = 4, BEACON = 5, SUMMARY = 6, PULL = 7, GREASE = 31 }
local function ctlByte(subt) return char(7 * 32 + subt) end
function W2.EncodeControl(subt, body) return ctlByte(subt) .. varintStr(#body) .. body end
function W2.EncodeLegacy(payload) return W2.EncodeControl(X_LEGACY, payload) end
function W2.EncodeChunk(msgId, idx, tot, slice, toEnd)
    local h = w16((msgId % 1024) * 64 + (idx - 1) * 8 + (tot - 1))
    if toEnd then return ctlByte(X_CHUNK_END) .. h .. slice end
    return W2.EncodeControl(X_CHUNK_LEN, h .. slice)
end

-- BEACON body: f0 = fmt(3) hasPub hasSketch holdsYourKey hasFeat 0 | ruleset(3) region(5) | digest 8
--   [sketch: count16, 7 x sum16 (bucket 8 derived from the digest), 8 x count8] [pub 24] [feat varint] [ignored tail]
local DIGEST_MOD = 65521
function W2.EncodeBeacon(b)
    local f0 = (b.fmt or 0) * 32 + (b.pub and 16 or 0) + (b.sketch and 8 or 0) + (b.holdKey and 4 or 0) + (b.feat and 2 or 0)
    local o = { char(f0), char((RULEIDX[sub(b.scope, 1, 1)] or 0) * 32 + (tonumber(sub(b.scope, 2, 2)) or 0)), b.digest }
    if b.sketch then
        o[#o + 1] = w16(b.count % 65536)
        for i = 1, 7 do o[#o + 1] = w16(b.bSum[i]) end
        for i = 1, 8 do o[#o + 1] = char(b.bCnt[i] % 256) end   -- VERIFIER FIX 5: count8 kept (shard-subset check is mod 256)
    end
    if b.pub then o[#o + 1] = b.pub end
    if b.feat then o[#o + 1] = varintStr(b.feat) end
    return W2.EncodeControl(X_BEACON, concat(o))
end
local function digestWords(d) return r16(d, 1), r16(d, 3), r16(d, 5), r16(d, 7) end
local function decodeBeacon(s)
    if #s < 10 then error("beacon", 0) end
    local f0, f1 = byte(s, 1, 2)
    local b = { fmt = floor(f0 / 32), scope = (W2.RULESETS[floor(f1 / 32) + 1] or "?") .. tostring(f1 % 32),
        holdKey = floor(f0 / 4) % 2 == 1, digest = sub(s, 3, 10) }
    if b.fmt ~= 0 then b.unknownFmt = true; return b end       -- must-ignore: a newer layout keeps only the prefix
    local pos = 11
    if floor(f0 / 8) % 2 == 1 then
        if #s < pos + 23 then error("beacon", 0) end
        b.count = r16(s, pos); pos = pos + 2
        b.bSum, b.bCnt = {}, {}
        local tot = 0
        for i = 1, 7 do b.bSum[i] = r16(s, pos); pos = pos + 2; tot = tot + b.bSum[i] end
        local d1, d2, d3, d4 = digestWords(b.digest)
        b.bSum[8] = ((d1 + 3 * d2 + 7 * d3 + 11 * d4) - tot) % DIGEST_MOD
        for i = 1, 8 do b.bCnt[i] = byte(s, pos); pos = pos + 1 end
        b.sketch = true
    end
    if floor(f0 / 16) % 2 == 1 then
        if #s < pos + 23 then error("beacon", 0) end
        b.pub = sub(s, pos, pos + 23); pos = pos + 24
    end
    if floor(f0 / 2) % 2 == 1 then
        local r = brNew(s, pos, #s); b.feat = brVarint(r); pos = r.pos
    end
    return b
end

-- SUMMARY body: f0 = Q/A(1) shardBits(3) hasAddr holdsYourKey 0 0 | shardIdx(4) P(4) | digest 8 | salt16 |
--   shardSum16 shardCnt8 | n (1..255) | [addressee hash 3] | GCS: n Rice codes (P), range n * 2^P | [ignored tail]
-- Positions: floor(Mix(hk, SaltKeys(salt)) * n * 2^P / 2^32), hk = bytes 1-8 of SHA-256(id:ts) (Store idx.hk).
function W2.EncodeSummary(s)
    local n = #s.hks
    if n > 255 then return nil, "n>255" end
    local P = s.P or 6
    local f0 = (s.kind == "A" and 128 or 0) + s.shardBits * 16 + (s.addr and 8 or 0) + (s.holdKey and 4 or 0)
    local o = { char(f0), char(s.shardIdx * 16 + P), s.digest, w16(s.salt), w16(s.shardSum), char(s.shardCnt % 256), char(n) }
    if s.addr then o[#o + 1] = s.addr end
    if n > 0 then o[#o + 1] = (CTL.GcsBuild(s.hks, s.salt, P, POW2[P])) end
    return W2.EncodeControl(X_SUMMARY, concat(o))
end
local function decodeSummary(s)
    if #s < 16 then error("summary", 0) end
    local f0, f1 = byte(s, 1, 2)
    local m = { kind = (f0 >= 128) and "A" or "Q", shardBits = floor(f0 / 16) % 8, holdKey = floor(f0 / 4) % 2 == 1,
        shardIdx = floor(f1 / 16), P = f1 % 16, digest = sub(s, 3, 10), salt = r16(s, 11), shardSum = r16(s, 13),
        shardCnt = byte(s, 15), n = byte(s, 16) }
    if m.shardBits > 4 or m.shardIdx >= POW2[m.shardBits] or m.P == 0 then error("summary", 0) end
    local pos = 17
    if floor(f0 / 8) % 2 == 1 then
        if #s < 19 then error("summary", 0) end
        m.addr = sub(s, 17, 19); pos = 20
    end
    if m.n > 0 then
        local set, F = CTL.GcsDecode(sub(s, pos), m.n, m.P, POW2[m.P])
        if not set then error("gcs", 0) end
        m.set, m.F = set, F
    else m.set, m.F = {}, 0 end
    return m
end
function W2.SummaryHas(m, hk)
    if m.n == 0 then return false end
    local k1, k2 = m.k1, m.k2
    if not k1 then k1, k2 = CTL.SaltKeys(m.salt); m.k1, m.k2 = k1, k2 end
    return CTL.GcsHas(m.set, m.F, hk, k1, k2)
end

-- PULL body: f0 = hasAddr(1) k-1(7) | [addressee hash 3] | k x 4 B id prefix (the responder sends every match and the
-- requester checks full ids)
function W2.EncodePull(prefixes, addr)
    local k = #prefixes
    if k < 1 or k > 128 then return nil, "k" end
    return W2.EncodeControl(X_PULL, char((addr and 128 or 0) + k - 1) .. (addr or "") .. concat(prefixes))
end
local function decodePull(s)
    local f0 = byte(s, 1)
    if not f0 then error("pull", 0) end
    local k, pos, p = f0 % 128 + 1, 2, { }
    if f0 >= 128 then p.addr = sub(s, 2, 4); pos = 5 end
    if #s < pos - 1 + 4 * k then error("pull", 0) end
    p.prefixes = {}
    for i = 1, k do p.prefixes[i] = sub(s, pos, pos + 3); pos = pos + 4 end
    return p
end
function W2.AddrHash(name) return sub(A.Crypto.SHA256Raw("AzNet-Addr:" .. name), 1, 3) end

-------------------------------------------------------------------------------
--  9. Frame decoder (INT): one raw bundle -> entries. Stops at the first malformed item and returns what parsed
--  (like today's M parser). Entry types: item | legacy | chunk | beacon | summary | pull | skip.
-------------------------------------------------------------------------------
W2.MAX_ENTRIES = 128
function W2.DecodeRaw(raw, ctx)
    local st = W2.NewFrameState()
    local out = {}
    local r = brNew(raw, 1, #raw)
    local pendingExt = nil
    while r.pos <= r.lim do
        if #out >= W2.MAX_ENTRIES then return out, "entries" end
        local okp, err = pcall(function()
            local k = brGet(r, 3)
            if k <= 4 then
                local it = decodeItem(r, ctx, st, k)
                if pendingExt then
                    if it.sigv == 2 then it.invalid = "ext on v2T" else it.ext = pendingExt end
                    pendingExt = nil
                end
                stPush(st, it)
                out[#out + 1] = { t = "item", it = it }
            elseif k == 7 then
                local subt = brGet(r, 5)
                if subt == X_CHUNK_END then
                    local h = brGet(r, 16)
                    local slice = brRaw(r, r.lim - r.pos + 1)
                    out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = slice }
                else
                    local body = brRaw(r, brVarint(r))
                    if subt == X_LEGACY then out[#out + 1] = { t = "legacy", payload = body }
                    elseif subt == X_CHUNK_LEN then
                        if #body < 2 then error("chunk", 0) end
                        local h = byte(body, 1) * 256 + byte(body, 2)
                        out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = sub(body, 3) }
                    elseif subt == X_BEACON then out[#out + 1] = { t = "beacon", b = decodeBeacon(body) }
                    elseif subt == X_SUMMARY then out[#out + 1] = { t = "summary", s = decodeSummary(body) }
                    elseif subt == X_PULL then out[#out + 1] = { t = "pull", p = decodePull(body) }
                    elseif subt == X_EXT then pendingExt = body
                    else out[#out + 1] = { t = "skip", sub = subt, len = #body } end   -- HOP, reserved, GREASE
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

-- Top level: one received frame -> { v1 = true } | entries, err. Never raises.
function W2.DecodeFrame(frame, ctx)
    if type(frame) ~= "string" or #frame == 0 or #frame > W2.MAX_FRAME then return nil, "size" end
    local raw, why = W2.Unmask(frame)
    if not raw then
        if why == "v1" then return { v1 = true } end
        return nil, why
    end
    local ok, ents, err = pcall(W2.DecodeRaw, raw, ctx)
    if not ok then return nil, "internal:" .. tostring(ents) end
    return ents, err
end

-------------------------------------------------------------------------------
--  10. Packer (INT): parts for ONE destination, in queue order, into <= 250 B frames (first fit, like Wire.Flush).
--  part = { it = item | ctl = control item bytes | legacy = v1 payload, t = queue time, now = sender clock }
--  * opts.window: a frame headed by part i takes later parts queued within `window` s that still fit;
--  * an item that does not fit alone is chunked (slices up to 246 B, header 3 B); its tail stays in the open frame
--    as the frame's last entry (CHUNK, no length) or, if the frame already ends with a tail, as CHUNK+;
--  * mask rule: if a 249 B frame holds every value 0x80..0xFF, its last part goes back to the queue (and a chunk
--    slice is shortened by one byte), so the 2-byte escape form is only ever needed at <= 248 B.
--  Returns frames, meta; meta[i] = { { p = part, n = bytes, role = "item"|"tail"|"chunk" }, ... }
-------------------------------------------------------------------------------
W2.MAX_CHUNKS = 8
W2.SLICE = 246
local msgSeq = 0
function W2.Pack(parts, ctx0, opts)
    opts = opts or {}
    local window = opts.window or 1e18
    local stats = opts.stats or {}
    local frames, meta = {}, {}
    local ctx = { sender = ctx0.sender, text = ctx0.text, now = ctx0.now }
    local cur
    local function newCur() cur = { bytes = {}, len = 0, members = {}, tail = nil, tailM = nil, st = W2.NewFrameState() } end
    local function encodePart(p, st)
        if p.it then return W2.EncodeItem(p.it, ctx, st) end
        if p.ctl then return p.ctl end
        return W2.EncodeLegacy(p.legacy)
    end
    local function add(p, b, role)
        cur.bytes[#cur.bytes + 1] = b; cur.len = cur.len + #b
        cur.members[#cur.members + 1] = { p = p, n = #b, role = role or "item" }
        if p.it and role ~= "tail" then stPush(cur.st, p.it) end
    end
    local function emit(raw, members)
        local f, why = W2.Mask(raw)
        if not f then return nil, why end
        frames[#frames + 1] = f; meta[#meta + 1] = members
        return true
    end
    -- returns false + the part that must go back to the queue when the 249 B mask rule bites
    local function flush()
        if cur.len == 0 then return true end
        local function rawAndMembers()
            local m = {}
            for i = 1, #cur.members do m[i] = cur.members[i] end
            if cur.tailM then m[#m + 1] = cur.tailM end
            return concat(cur.bytes) .. (cur.tail or ""), m
        end
        local raw, m = rawAndMembers()
        if emit(raw, m) then return true end
        stats.maskSplit = (stats.maskSplit or 0) + 1
        local last = table.remove(cur.members)
        local lastB = table.remove(cur.bytes)
        cur.len = cur.len - #lastB
        raw, m = rawAndMembers()
        assert(emit(raw, m))                  -- <= 248 B now: always maskable
        return false, last.p
    end
    local function chunk(p, bytes)
        msgSeq = (msgSeq + 1) % 1024
        local mid = msgSeq
        local tot = floor((#bytes + W2.SLICE - 1) / W2.SLICE)
        while tot <= W2.MAX_CHUNKS do
            local pos, out = 1, {}
            for i = 1, tot - 1 do
                local s = sub(bytes, pos, pos + W2.SLICE - 1)
                local f = W2.Mask(W2.EncodeChunk(mid, i, tot, s, true))
                if not f then
                    stats.maskSlice = (stats.maskSlice or 0) + 1
                    s = sub(bytes, pos, pos + W2.SLICE - 2)
                    f = assert(W2.Mask(W2.EncodeChunk(mid, i, tot, s, true)))
                end
                out[#out + 1] = f; pos = pos + #s
            end
            local tailSlice = sub(bytes, pos)
            if #tailSlice > 0 and #tailSlice <= W2.SLICE - 2 then      -- CHUNK+ beside anything: 1 + 2 + 2 + 244
                for _, f in ipairs(out) do frames[#frames + 1] = f; meta[#meta + 1] = { { p = p, n = #f - 4, role = "chunk" } } end
                return w16(mid * 64 + (tot - 1) * 8 + (tot - 1)), tailSlice
            end
            tot = tot + 1
        end
        return nil
    end
    local function placeTail(p, hdr, slice)
        local asEnd = ctlByte(X_CHUNK_END) .. hdr .. slice
        if not cur.tail and cur.len + #asEnd <= W2.MAX_RAW then
            cur.tail = asEnd; cur.tailM = { p = p, n = #asEnd, role = "tail" }; cur.len = cur.len + #asEnd
            return true
        end
        local asLen = W2.EncodeControl(X_CHUNK_LEN, hdr .. slice)
        if cur.len + #asLen <= W2.MAX_RAW then add(p, asLen, "tail"); return true end
        return false
    end
    local queue = {}
    for i = 1, #parts do queue[i] = parts[i] end
    local used = {}
    local i = 1
    while i <= #queue do
        if not used[i] then
            used[i] = true
            local head = queue[i]
            ctx.now = head.now or ctx0.now
            newCur()
            local b, err = encodePart(head, cur.st)
            if not b then return nil, err end
            if #b < W2.MAX_RAW or (#b == W2.MAX_RAW and W2.Mask(b)) then add(head, b)
            else                                   -- too big, or a lone 249 B item with no free mask value: chunk
                local hdr, tail = chunk(head, b)
                if not hdr then return nil, "too big" end
                assert(placeTail(head, hdr, tail))
            end
            for j = i + 1, #queue do
                local q = queue[j]
                if (q.t or 0) > (head.t or 0) + window then break end
                if not used[j] and cur.len < W2.MAX_RAW - 1 then
                    local bq = encodePart(q, cur.st)
                    if bq and cur.len + #bq <= W2.MAX_RAW then add(q, bq); used[j] = true; q._slot = j end
                end
            end
            local ok, back = flush()
            if not ok then used[back._slot] = false end      -- the moved part heads a later frame
        end
        i = i + 1
        -- a part put back behind the cursor is picked up again
        if i > #queue then for j = 1, #queue do if not used[j] then i = j; break end end end
    end
    return frames, meta
end

-- Receiver side for chunked payloads (per sender, msgId, tot). Caps: 3 open per sender, slices <= 249 B.
function W2.NewReassembly() return {} end
function W2.Feed(re, senderKey, ch)
    if ch.idx > ch.tot or ch.tot < 2 or #ch.slice > W2.MAX_RAW then return nil, "chunk" end
    local key = senderKey .. ":" .. ch.msgId .. ":" .. ch.tot
    local r = re[key]
    if not r then
        local open = re[senderKey] or 0
        if open >= 3 then return nil, "open" end
        re[senderKey] = open + 1
        r = { got = 0, parts = {} }; re[key] = r
    end
    if not r.parts[ch.idx] then r.parts[ch.idx] = ch.slice; r.got = r.got + 1 end
    if r.got == ch.tot then
        re[key] = nil; re[senderKey] = (re[senderKey] or 1) - 1
        return concat(r.parts)
    end
    return nil
end

-------------------------------------------------------------------------------
--  11. v1 <-> item transcoding and v1 frame helpers (env2.lua, unchanged semantics)
-------------------------------------------------------------------------------
local function splitTabs(s)
    local t, pos = {}, 1
    while true do
        local i = find(s, "\t", pos, true)
        if not i then t[#t + 1] = sub(s, pos); return t end
        t[#t + 1] = sub(s, pos, i - 1)
        pos = i + 1
    end
end
function W2.FromV1(env)
    local it = { kind = env.kind, sigv = 2, author = env.author, ts = env.ts, pow = env.pow }
    local pub, sig = UNB64(env.pub or ""), UNB64(env.sig or "")
    if not pub or #pub ~= 24 or B64(pub) ~= env.pub or not sig or #sig ~= 32 or B64(sig) ~= env.sig then return nil end
    if type(env.ts) ~= "number" or env.ts < 0 or env.ts >= POW2[32] or env.ts % 1 ~= 0 then return nil end
    if type(env.author) ~= "string" or env.author == "" or #env.author > 48 then return nil end
    it.pub, it.e16, it.s = pub, sub(sig, 1, 16), sub(sig, 17, 32)
    local f = splitTabs(env.wire or "")
    if env.kind == "P" then
        if #f ~= 5 then return nil end
        it.app, it.board, it.title, it.body, it.tags = f[1], f[2], f[3], f[4], f[5]
    elseif env.kind == "R" then
        if #f < 4 then return nil end
        it.app = f[1]
        it.root, it.parent = idToRaw(f[2]), idToRaw(f[3])
        if not (it.root and it.parent) then return nil end
        it.body = sub(env.wire, #f[1] + #f[2] + #f[3] + 4)
    elseif env.kind == "V" then
        if #f ~= 2 then return nil end
        it.target = idToRaw(f[1])
        local v = ({ ["0"] = 0, ["1"] = 1, ["-1"] = -1 })[f[2]]
        if not it.target or v == nil then return nil end
        it.val = v
        if env.pow ~= "A" then return nil end
        it.pow = nil
    elseif env.kind == "D" then
        if #f ~= 1 then return nil end
        it.target = idToRaw(f[1])
        if not it.target then return nil end
        if env.pow ~= "A" then return nil end
        it.pow = nil
    else return nil end
    return it
end
function W2.ToV1(it)
    local env = { kind = it.kind, author = it.author, pub = B64(it.pub or ""), ts = it.ts, sig = B64((it.e16 or "") .. (it.s or "")) }
    if it.kind == "P" then env.pow = it.pow; env.wire = concat({ it.app, it.board, it.title, it.body, it.tags or "" }, "\t")
    elseif it.kind == "R" then env.pow = it.pow; env.wire = concat({ it.app, B64(it.root), B64(it.parent), it.body }, "\t")
    elseif it.kind == "V" then env.pow = "A"; env.wire = B64(it.target) .. "\t" .. tostring(it.val)
    elseif it.kind == "D" then env.pow = "A"; env.wire = B64(it.target) end
    return env
end
local NUL = char(0)
local ESC_IN = { ["\2"] = NUL, ["\3"] = "\1", ["\4"] = "\t" }
local MAP_OUT, MAP_IN = {}, {}
for b = 0, 255 do
    local x = (b + 128) % 256
    local o = char(x)
    if x == 0 then o = "\1\2" elseif x == 1 then o = "\1\3" elseif x == 9 then o = "\1\4" end
    MAP_OUT[char(b)] = o
    MAP_IN[char(x)] = char(b)
end
local function esc(raw) return (gsub(raw, ".", MAP_OUT)) end
local function unesc(s)
    if find(s, "\1", 1, true) then s = gsub(s, "\1(.)", ESC_IN) end
    return (gsub(s, ".", MAP_IN))
end
W2.V1Esc, W2.V1Unesc = esc, unesc
function W2.V1Encode(env)
    return concat({ "E", env.kind, env.author, esc(UNB64(env.pub)), A.EncodeInt(env.ts), env.pow or "A", esc(UNB64(env.sig)), env.wire }, "\t")
end
function W2.V1Decode(line)
    local kind, author, pubF, ts64, pow, sigF, wire =
        string.match(line, "^E\t([PRVD])\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
    if not kind then return nil end
    local ts = A.DecodeInt(ts64)
    if ts then ts = floor(ts) end
    local pub, sig = unesc(pubF), unesc(sigF)
    if #pub ~= 24 or #sig ~= 32 or not ts then return nil end
    return { kind = kind, author = author, pub = B64(pub), ts = ts, pow = pow, sig = B64(sig), wire = wire }
end
-- v1 control payloads, with the exact Sync.lua handlePayload patterns
function W2.V1DecodeB(line)
    local verS, scope, kidF, digestF, cntS, maxTs64, pubF, vecF =
        string.match(line, "^B\t(%d+)(%u%d)\t([^\t]+)\t([^\t]+)\t(%d+)\t([%w_%-]+)\t([^\t]+)\t?([^\t]*)$")
    if not verS then return nil end
    local kid, digest, pub = unesc(kidF), unesc(digestF), unesc(pubF)
    if #kid ~= 6 or #digest ~= 8 or #pub ~= 24 then return nil end
    local b = { ver = tonumber(verS), scope = scope, kid = kid, digest = digest, count = tonumber(cntS), maxTs = A.DecodeInt(maxTs64), pub = pub }
    if vecF and vecF ~= "" then
        local v = unesc(vecF)
        if #v ~= 24 then return nil end
        b.bSum, b.bCnt = {}, {}
        for i = 1, 8 do local o = (i - 1) * 3; b.bSum[i] = r16(v, o + 1); b.bCnt[i] = byte(v, o + 3) end
    end
    return b
end
function W2.V1DecodeS(line)
    local sKind, digestF, shard, bfF, addr, svF =
        string.match(line, "^S\t([QA])\t([^\t]+)\t(%d+%.%d+)\t([^\t]+)\t?([^\t]*)\t?([^\t]*)$")
    if not sKind then return nil end
    local salt = string.match(bfF, "^([%w_%-]+):")
    local sIdx, sBits = string.match(shard, "^(%d+)%.(%d+)$")
    local sv = unesc(svF or "")
    local digest = unesc(digestF)
    if not salt or #digest ~= 8 or #sv ~= 3 then return nil end
    return { kind = sKind, digest = digest, shardIdx = tonumber(sIdx), shardBits = tonumber(sBits), saltS = salt,
        saltN = A.DecodeInt(salt), addressee = addr or "", shardSum = r16(sv, 1), shardCnt = byte(sv, 3) }
end
function W2.V1DecodeW(line)
    local list, addr = string.match(line, "^W\t([^\t]*)\t?([^\t]*)$")
    if not list then return nil end
    local ids = {}
    for id in string.gmatch(list, "[%w_%-]+") do ids[#ids + 1] = id end
    return { ids = ids, addressee = addr or "" }
end

-------------------------------------------------------------------------------
--  12. v3 canonical signed form (env2.lua, unchanged)
-------------------------------------------------------------------------------
local function l16(s) return char(floor(#s / 256), #s % 256) .. s end
local VAL2C = VAL2
function W2.Canon(it, scope)
    local t = { "AzNet-Env-v3\n", scope or "N1", it.kind, it.app, u32(it.ts), l16(it.author) }
    if it.kind == "P" then
        t[#t + 1] = l16(it.board); t[#t + 1] = l16(it.title); t[#t + 1] = l16(it.body); t[#t + 1] = l16(it.tags or "")
    elseif it.kind == "R" then
        t[#t + 1] = it.root; t[#t + 1] = it.parent; t[#t + 1] = l16(it.body)
    elseif it.kind == "V" then
        t[#t + 1] = it.target; t[#t + 1] = char(VAL2C[it.val])
    elseif it.kind == "D" then
        t[#t + 1] = it.target
    elseif it.kind == "L" then
        t[#t + 1] = char(#it.votes, it.tw or 9)
        for i = 1, #it.votes do t[#t + 1] = it.votes[i].target .. char(VAL2C[it.votes[i].val]) end
    end
    -- VERIFIER FIX 3: optional parts behind a presence byte, ext length-prefixed (no nonce/ext ambiguity)
    t[#t + 1] = char((it.nonce and 1 or 0) + (it.ext and 2 or 0))
    if it.nonce then t[#t + 1] = u32(it.nonce) end
    if it.ext then t[#t + 1] = l16(it.ext) end
    return concat(t)
end

return W2
