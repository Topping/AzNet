-------------------------------------------------------------------------------
--  AzNet v2 envelope / bundle wire codec -- DESIGN PROTOTYPE (density team, envelope lane).
--  Not part of the addon. Lua 5.1-compatible on purpose:
--    * doubles only: every value is built with +, -, *, /, %, math.floor; no integer division, no bitwise operators,
--      no goto, no string.pack, no utf8 library. The largest value ever held is < 2^33 (ts32 + bit accumulators),
--      far below 2^53.
--    * `bit` (WoW's C library) is used only for the 8-bit XOR table when present; the fallback is arithmetic.
--  Needs AzNet.B64Encode / B64Decode / EncodeInt / DecodeInt from the snapshot's Base.lua.
--
--  Layers (see docs/phase4-research/density/2-envelope-header.md for the tables):
--    frame  = k || (raw XOR k)          k = a byte value in 0x80..0xFF that does not occur in raw (always exists for
--                                       raw <= 249 B unless raw holds all 128 high values; then 0x02 k || raw XOR k)
--    raw    = item item item ...        items are self-delimiting; no per-part length for E items
--    item   = [bit stream: header, ts, app, kind bits, name] [align] [bytes: key/sig, pow, ids, texts]
-------------------------------------------------------------------------------
local A = AzNet
local E2 = {}
A.Env2 = E2

local byte, char, sub, find, gsub, concat = string.byte, string.char, string.sub, string.find, string.gsub, table.concat
local floor, min = math.floor, math.min

local POW2 = {}
for i = 0, 53 do POW2[i] = 2 ^ i end

-------------------------------------------------------------------------------
--  1. Frame mask: one byte of deterministic overhead replaces TAB delimiters and W.Esc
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

E2.MAX_FRAME = 250
E2.MAX_RAW = 249            -- 250 - 1 mask byte (the common case)

function E2.Mask(raw)
    for k = 255, 128, -1 do
        if not find(raw, char(k), 1, true) then return char(k) .. (gsub(raw, ".", xmap(k))) end
    end
    for k = 255, 1, -1 do   -- adversarial raw holding all 128 high byte values: 2-byte form
        if not find(raw, char(k), 1, true) then return "\2" .. char(k) .. (gsub(raw, ".", xmap(k))) end
    end
    return nil
end

-- returns raw, or nil when the frame is not a v2 masked frame (v1 frames start with an ASCII tag letter)
function E2.Unmask(frame)
    local k = byte(frame, 1)
    if not k then return nil end
    if k >= 128 then return (gsub(sub(frame, 2), ".", xmap(k))) end
    if k == 2 and #frame >= 2 then return (gsub(sub(frame, 3), ".", xmap(byte(frame, 2)))) end
    return nil
end

-------------------------------------------------------------------------------
--  2. Bit writer / reader (MSB first), varints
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
local function bwVarint(w, v)   -- 1 B < 128, 2 B < 16384, 3 B < 2^21 (byte-aligned)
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
E2._bw = { new = bwNew, put = bwPut, align = bwAlign, raw = bwRaw, varint = bwVarint, str = bwStr }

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
    return floor(v)   -- Lua 5.3+: an integer subtype, so tostring() matches Lua 5.1 ("3", not "3.0")
end
local function brAlign(r) if r.bit > 0 then r.bit = 0; r.pos = r.pos + 1 end end
local function brRaw(r, n)
    brAlign(r)
    if r.pos + n - 1 > r.lim then error("eof", 0) end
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
E2._br = { new = brNew, get = brGet, align = brAlign, raw = brRaw, varint = brVarint }

-------------------------------------------------------------------------------
--  3. Author name codec (5-bit symbols inside the item's bit stream)
--     Default case: upper at the start of a word (string start or after a space), lower elsewhere.
--     0 END | 1-26 letter | 27 SPACE | 28 CASEFLIP (next letter) | 29 DIGIT+4 | 30 UTF-8 0xC3 0x80+v, v 6 bits | 31 RAW+8
--     Lossless for every byte string; the encoder checks the round trip anyway.
-------------------------------------------------------------------------------
local SYM_END, SYM_SP, SYM_FLIP, SYM_DIG, SYM_C3, SYM_RAW = 0, 27, 28, 29, 30, 31
E2.MAX_NAME_SYMS = 72

local function putName(w, name)
    local i, n, wordStart = 1, #name, true
    while i <= n do
        local c = byte(name, i)
        if c >= 97 and c <= 122 then                  -- a-z
            if wordStart then bwPut(w, SYM_FLIP, 5) end
            bwPut(w, c - 96, 5); wordStart = false
        elseif c >= 65 and c <= 90 then               -- A-Z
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
    for _ = 1, E2.MAX_NAME_SYMS do
        local s = brGet(r, 5)
        if s == SYM_END then
            if flip then error("name", 0) end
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
E2._putName, E2._getName = putName, getName
function E2.NameBytes(name) local w = bwNew(); putName(w, name); return #bwStr(w) end

-------------------------------------------------------------------------------
--  4. Static tables (frozen per protocol version; unknown values always have a literal / hash escape)
-------------------------------------------------------------------------------
E2.APPS = { "scrolls", "lfg", "market", "guildcal", "presence" }     -- codes 1..5 inside the header (3 bits)
E2.APPS8 = {}                                                       -- codes 6..255 via the 8-bit escape (none yet)
E2.BOARDS = { "trade", "lfg", "guild", "help", "rp", "news", "events", "pvp", "raid", "dungeon" }
local APPIDX, BOARDIDX = {}, {}
for i, v in ipairs(E2.APPS) do APPIDX[v] = i end
for i, v in ipairs(E2.BOARDS) do BOARDIDX[v] = i end

-- v3: the canonical app id is a 24-bit hash of the slug (the table maps small codes to these hashes)
function E2.AppHash(slug)
    return sub(A.Crypto.SHA256Raw("AzNet-App-v1:" .. slug), 1, 3)
end
local APPHASH, HASHAPP = {}, {}
local function appHashOf(i)
    if not APPHASH[i] then APPHASH[i] = E2.AppHash(E2.APPS[i]); HASHAPP[APPHASH[i]] = i end
    return APPHASH[i]
end

-------------------------------------------------------------------------------
--  5. Helpers: 72-bit ids, integers
-------------------------------------------------------------------------------
local B64 = A.B64Encode
local UNB64 = A.B64Decode
local function idToRaw(id)
    if type(id) ~= "string" or #id ~= 12 or not find(id, "^[%w_%-]+$") then return nil end
    local raw = UNB64(id)
    if not raw or #raw ~= 9 or B64(raw) ~= id then return nil end
    return raw
end
E2.IdToRaw = idToRaw
local function rawToId(raw) return B64(raw) end

local function u32(v) return char(floor(v / 16777216) % 256, floor(v / 65536) % 256, floor(v / 256) % 256, v % 256) end

-------------------------------------------------------------------------------
--  6. Items
--  Semantic item table (what the codec carries; the crypto layer turns it into a store envelope):
--   kind "P"|"R"|"V"|"D"|"L"; sigv 2|3; author; ts;
--   v2:  pub (24 raw), e16 (16 raw), s (16 raw), pow (token string, P/R)
--   v3:  Rb (24 raw R) and/or e8 (8 raw challenge), s (16 raw), Y (24 raw recovered/known key), nonce (P/R, or nil = ground)
--   app: v2 slug string (P/R only) | v3 3-byte hash (all kinds)
--   P: board, title, body, tags (strings as in today's bodyWire, i.e. PackText output)
--   R: root, parent (raw 9 each), body
--   V: target (raw 9), val (-1/0/1)        D: target (raw 9)
--   L: votes = { {target = raw9|raw6, val}, ... }, tw = 9|6
-------------------------------------------------------------------------------
local KIND = { P = 0, R = 1, V = 2, D = 3, L = 4 }
local KINDS = { [0] = "P", "R", "V", "D", "L" }
local VAL2 = { [0] = 0, [1] = 1, [-1] = 2 }
local VALOF = { [0] = 0, [1] = 1, [2] = -1 }
E2.TS_FUTURE = 2048         -- ts21 window: [now - 2^21 + 2048, now + 2047]
E2.TS_MARGIN = 900          -- the encoder uses ts21 only with this much slack against receiver clock offsets
E2.TS10_BACK = 600          -- ts10 is used only for ts in [now-600, now+60] at send time: 167 s / 196 s of slack
E2.TS10_FWD = 60            --   against delivery delay and receiver clock offset inside the [now-767, now+256] window
local M21 = POW2[21]

local function sameKey(a, b)
    if a.author ~= b.author then return false end
    local ka = a.pub or a.Y
    local kb = b.pub or b.Y
    return ka ~= nil and ka == kb
end

-- ctx = { sender = name or nil (nil = channel does not authenticate the sender: BNET), now = server time }
-- st  = per-frame encoder state { ids = {item,...}, prev = item or nil, prevApp = code/hash }
local function appCodeOf(it)
    if it.sigv == 3 then
        for i = 1, #E2.APPS do if appHashOf(i) == it.app then return i end end
        return nil
    end
    return APPIDX[it.app]
end

-- Encodes one E item against frame state; returns the item bytes (does not mutate st).
function E2.EncodeItem(it, ctx, st)
    local k = KIND[it.kind]
    if not k then return nil, "kind" end
    local v3 = (it.sigv == 3)
    local w = bwNew()
    -- identity mode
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
    -- time mode
    -- T: 0 ts21 (receiver-clock window, covers the 14-day TTL) | 1 = previous E item's ts | 2 = previous + d8
    --    3 = ts10 (receiver-clock window [now-767, now+256]: fresh items, first hop and live relays)
    local now = ctx.now
    if not now then return nil, "now" end
    local T, tsBits, tsVal
    if prev and prev.ts == it.ts then T, tsBits, tsVal = 1, 0, 0
    elseif it.ts >= now - E2.TS10_BACK and it.ts <= now + E2.TS10_FWD then T, tsBits, tsVal = 3, 10, it.ts % 1024
    elseif prev and it.ts - prev.ts >= -128 and it.ts - prev.ts <= 127 then
        T, tsBits, tsVal = 2, 8, (it.ts - prev.ts) % 256
    elseif it.ts >= now - M21 + E2.TS_FUTURE + E2.TS_MARGIN and it.ts <= now + E2.TS_FUTURE - E2.TS_MARGIN then
        T, tsBits, tsVal = 0, 21, it.ts % M21
    else return nil, "ts outside window" end
    bwPut(w, k, 3); bwPut(w, I, 2); bwPut(w, v3 and 1 or 0, 1); bwPut(w, T, 2)
    if I == 3 then bwPut(w, J, 4) end
    if tsBits > 0 then bwPut(w, tsVal, tsBits) end
    -- app (v2 V/D carry none: today's signed form has no app for them)
    local hasApp = v3 or it.kind == "P" or it.kind == "R"
    local appExt = nil
    if hasApp then
        local code = appCodeOf(it)
        local pa = st.prevApp[it.sigv]
        local same = pa ~= nil and pa == it.app
        if not same and pa == nil and code == 1 then same = true end   -- frame default app = table entry 1
        if same then bwPut(w, 0, 3)
        elseif code and code <= 5 then bwPut(w, code, 3)
        else
            bwPut(w, 7, 3); appExt = true
        end
    end
    -- kind bits
    local pow, powLit = nil, nil
    local boardMode, boardExt = nil, nil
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
        if v3 then
            bwPut(w, it.nonce and 1 or 0, 1)
            pow = it.nonce
        else
            local n = A.DecodeInt(it.pow or "")
            if n and n < 16384 and A.EncodeInt(n) == it.pow then pow = n; bwPut(w, 0, 1)
            else powLit = it.pow or ""; bwPut(w, 1, 1) end
        end
    end
    -- extensions inside the bit stream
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
    -- byte fields
    if v3 then
        if I <= 1 then bwRaw(w, it.Rb); bwRaw(w, it.s) else bwRaw(w, it.e8); bwRaw(w, it.s) end
    else
        if I <= 1 then bwRaw(w, it.pub) end
        bwRaw(w, it.e16); bwRaw(w, it.s)
    end
    if pow then bwVarint(w, pow) end
    if powLit then if #powLit > 255 then return nil, "pow" end; bwVarint(w, #powLit); bwRaw(w, powLit) end
    if it.kind == "P" then
        bwVarint(w, #it.title); bwRaw(w, it.title)
        bwVarint(w, #it.body); bwRaw(w, it.body)
        if it.tags ~= nil and it.tags ~= "" then bwVarint(w, #it.tags); bwRaw(w, it.tags) end
    elseif it.kind == "R" then
        bwRaw(w, it.root)
        if it.parent ~= it.root then bwRaw(w, it.parent) end
        bwVarint(w, #it.body); bwRaw(w, it.body)
    elseif it.kind == "V" or it.kind == "D" then
        bwRaw(w, it.target)
    elseif it.kind == "L" then
        for i = 1, #it.votes do bwRaw(w, it.votes[i].target) end
    end
    return bwStr(w), I, T
end

local function stPush(st, it)
    st.ids[#st.ids + 1] = it
    st.prev = it
    if it.sigv == 3 or it.kind == "P" or it.kind == "R" then st.prevApp[it.sigv] = it.app end
end
E2._stPush = stPush
function E2.NewFrameState() return { ids = {}, prev = nil, prevApp = {} } end

local function decodeItem(r, ctx, st, k)
    local it = { kind = KINDS[k] }
    local I = brGet(r, 2)
    local v3 = brGet(r, 1) == 1
    local T = brGet(r, 2)
    it.sigv = v3 and 3 or 2
    local ref = nil
    if I == 3 then
        local j = brGet(r, 4) + 1
        ref = st.ids[j]
        if not ref then error("ref", 0) end
    elseif I == 2 then
        ref = st.prev
        if not ref then error("ref", 0) end
    end
    local prev = st.prev
    if T == 0 then
        local v = brGet(r, 21)
        if not ctx.now then error("now", 0) end
        local base = ctx.now + E2.TS_FUTURE - 1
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
    local bd, tagsOn, powEsc, prOn, ledgerN, tw
    if it.kind == "P" then bd = brGet(r, 2); tagsOn = brGet(r, 1) == 1
    elseif it.kind == "R" then prOn = brGet(r, 1) == 1
    elseif it.kind == "V" then
        local vv = brGet(r, 2)
        if vv == 3 then error("val", 0) end
        it.val = VALOF[vv]
    elseif it.kind == "L" then ledgerN = brGet(r, 5) + 1; tw = brGet(r, 1) == 1 and 6 or 9; it.tw = tw
    end
    if it.kind == "P" or it.kind == "R" then powEsc = brGet(r, 1) == 1 end
    if hasApp then
        if acode == 0 then
            if st.prevApp[it.sigv] ~= nil then it.app = st.prevApp[it.sigv]
            else it.app = v3 and appHashOf(1) or E2.APPS[1] end
        elseif acode <= 5 then it.app = v3 and appHashOf(acode) or E2.APPS[acode]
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
        elseif bd == 1 then it.board = E2.BOARDS[brGet(r, 8)] or error("board", 0)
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
    if it.kind == "L" then vals = {}; for i = 1, ledgerN do vals[i] = VALOF[brGet(r, 2)] end end
    if v3 then
        if I <= 1 then
            it.Rb = brRaw(r, 24); it.s = brRaw(r, 16)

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
    if it.kind == "P" then
        it.title = brRaw(r, brVarint(r))
        it.body = brRaw(r, brVarint(r))
        it.tags = tagsOn and brRaw(r, brVarint(r)) or ""
    elseif it.kind == "R" then
        it.root = brRaw(r, 9)
        it.parent = prOn and it.root or brRaw(r, 9)
        it.body = brRaw(r, brVarint(r))
    elseif it.kind == "V" or it.kind == "D" then
        it.target = brRaw(r, 9)
    elseif it.kind == "L" then
        it.votes = {}
        for i = 1, ledgerN do it.votes[i] = { target = brRaw(r, tw), val = vals[i] } end
    end
    brAlign(r)
    -- v3 R-form: the crypto layer recovers the key here (later e-form items referencing this one need it)
    if v3 and I <= 1 and ctx.recover then it.Y = ctx.recover(it) end
    return it
end

-------------------------------------------------------------------------------
--  7. Control items (kind 7): length-carrying, so unknown subtypes are skipped (must-ignore)
--     sub 0  EXT    signed extension TLVs for the next E item   (reserved here, parsed as opaque)
--     sub 1  CHUNK  chunk slice running to the end of the frame:  msgId 10 | idx 3 | tot-1 3 (2 B) | slice
--     sub 2  LEGACY a v1 payload (B/S/W, or an E line that cannot be transcoded), varint length + bytes
--     sub 3  HOP    unsigned hop-by-hop TLVs (reserved)
--     sub 4  CHUNK+ chunk slice with a varint length (a tail riding with other items)
--     sub 31 GREASE / padding
-------------------------------------------------------------------------------
local X_EXT, X_CHUNK_END, X_LEGACY, X_HOP, X_CHUNK_LEN, X_GREASE = 0, 1, 2, 3, 4, 31

function E2.EncodeLegacy(payload)
    local w = bwNew(); bwPut(w, 7, 3); bwPut(w, X_LEGACY, 5); bwVarint(w, #payload); bwRaw(w, payload)
    return bwStr(w)
end
function E2.EncodeChunk(msgId, idx, tot, slice, toEnd)
    local w = bwNew()
    bwPut(w, 7, 3); bwPut(w, toEnd and X_CHUNK_END or X_CHUNK_LEN, 5)
    if not toEnd then bwVarint(w, #slice + 2) end
    bwPut(w, msgId % 1024, 10); bwPut(w, idx - 1, 3); bwPut(w, tot - 1, 3)
    bwRaw(w, slice)
    return bwStr(w)
end
E2.CHUNK_HDR = 3          -- control byte + 2 B (msgId/idx/tot); +1 B varint when riding with other items

-- Decodes one raw frame (after Unmask). Returns a list of entries:
--   { t = "item", it = item } | { t = "legacy", payload = s } | { t = "chunk", msgId, idx, tot, slice }
-- Stops at the first malformed item (like today's M parser) and returns what parsed, plus the error.
function E2.DecodeRaw(raw, ctx)
    local st = E2.NewFrameState()
    local out = {}
    local r = brNew(raw, 1, #raw)
    while r.pos <= r.lim do
        local okp, err = pcall(function()
            local k = brGet(r, 3)
            if k <= 4 then
                local it = decodeItem(r, ctx, st, k)
                stPush(st, it)
                out[#out + 1] = { t = "item", it = it }
            elseif k == 7 then
                local subt = brGet(r, 5)
                if subt == X_CHUNK_END then
                    local h = brGet(r, 16)
                    local slice = brRaw(r, r.lim - r.pos + 1)
                    out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = slice }
                else
                    local n = brVarint(r)
                    local body = brRaw(r, n)
                    if subt == X_LEGACY then out[#out + 1] = { t = "legacy", payload = body }
                    elseif subt == X_CHUNK_LEN then
                        local h = byte(body, 1) * 256 + byte(body, 2)
                        out[#out + 1] = { t = "chunk", msgId = floor(h / 64), idx = floor(h / 8) % 8 + 1, tot = h % 8 + 1, slice = sub(body, 3) }
                    end   -- EXT/HOP/GREASE/unknown: skipped
                end
            else
                brGet(r, 5)
                local n = brVarint(r)   -- kinds 5/6: length-carrying, unknown here: skip
                brRaw(r, n)
            end
        end)
        if not okp then return out, err end
    end
    return out
end

-------------------------------------------------------------------------------
--  8. Packer: items for ONE destination, in queue order, into <= 250 B masked frames
--     entries: { it = item } | { legacy = payload } ; big items are chunked; tails ride with later entries.
-------------------------------------------------------------------------------
E2.MAX_CHUNKS = 8
local msgSeq = 0
function E2.Pack(entries, ctx, opts)
    opts = opts or {}
    local maxRaw = (opts.maxFrame or E2.MAX_FRAME) - 1
    local frames, cur, curLen, st = {}, {}, 0, E2.NewFrameState()
    local function flush()
        if #cur > 0 then
            local raw = concat(cur)
            frames[#frames + 1] = E2.Mask(raw)
        end
        cur, curLen, st = {}, 0, E2.NewFrameState()
    end
    local function emitChunks(bytes)
        local slice = maxRaw - E2.CHUNK_HDR
        local tot = floor((#bytes + slice - 1) / slice)
        -- the last slice may be shorter: if it fits into what follows, let it ride (CHUNK+ form)
        if tot > E2.MAX_CHUNKS then return false end
        msgSeq = (msgSeq + 1) % 1024
        local pending = nil
        for i = 1, tot do
            local s = sub(bytes, (i - 1) * slice + 1, i * slice)
            if i < tot then
                frames[#frames + 1] = E2.Mask(E2.EncodeChunk(msgSeq, i, tot, s, true))
            else
                pending = E2.EncodeChunk(msgSeq, i, tot, s, false)
            end
        end
        return true, pending
    end
    for _, en in ipairs(entries) do
        local bytes, isItem
        if en.it then
            bytes = E2.EncodeItem(en.it, ctx, st)
            if not bytes then return nil, "encode" end
            isItem = true
        else bytes = E2.EncodeLegacy(en.legacy); isItem = false end
        if curLen + #bytes <= maxRaw then
            cur[#cur + 1] = bytes; curLen = curLen + #bytes
            if isItem then stPush(st, en.it) end
        else
            -- does it fit alone (fresh frame state)?
            local fresh = E2.NewFrameState()
            local alone = isItem and E2.EncodeItem(en.it, ctx, fresh) or bytes
            if #alone <= maxRaw then
                flush()
                cur[1] = alone; curLen = #alone
                if isItem then stPush(st, en.it) end
            else
                -- chunk the stand-alone encoding; earlier frame content stays open for the tail
                local ok, tail = emitChunks(alone)
                if not ok then return nil, "too big" end
                if curLen + #tail <= maxRaw then cur[#cur + 1] = tail; curLen = curLen + #tail
                else flush(); cur[1] = tail; curLen = #tail end
            end
        end
    end
    flush()
    return frames
end

-- Receiver side for chunked payloads (per sender, msgId, tot), mirroring Wire.ReceiveFrame's reassembly.
function E2.NewReassembly() return {} end
function E2.Feed(re, senderKey, ch)
    local key = string.format("%s:%d:%d", senderKey, ch.msgId, ch.tot)
    local r = re[key]
    if not r then r = { got = 0, parts = {} }; re[key] = r end
    if not r.parts[ch.idx] then r.parts[ch.idx] = ch.slice; r.got = r.got + 1 end
    if r.got == ch.tot then re[key] = nil; return concat(r.parts) end
    return nil
end

-------------------------------------------------------------------------------
--  9. v1 <-> item transcoding (lossless: the store sees exactly today's envelope, signatures unchanged)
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

-- env = { kind, author, pub (b64), ts, pow, sig (b64), wire }  -> item, or nil (send as LEGACY)
function E2.FromV1(env)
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
        if env.pow ~= "A" then return nil end      -- V/D carry no pow on the v2 wire: only the canonical "A"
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

function E2.ToV1(it)
    local env = { kind = it.kind, author = it.author, pub = B64(it.pub or ""), ts = it.ts, sig = B64((it.e16 or "") .. (it.s or "")) }
    if it.kind == "P" then
        env.pow = it.pow
        env.wire = concat({ it.app, it.board, it.title, it.body, it.tags or "" }, "\t")
    elseif it.kind == "R" then
        env.pow = it.pow
        env.wire = concat({ it.app, rawToId(it.root), rawToId(it.parent), it.body }, "\t")
    elseif it.kind == "V" then
        env.pow = "A"
        env.wire = rawToId(it.target) .. "\t" .. tostring(it.val)
    elseif it.kind == "D" then
        env.pow = "A"
        env.wire = rawToId(it.target)
    end
    return env
end

-------------------------------------------------------------------------------
--  10. v1 frame codec (copies of Wire.Esc/Unesc/EncodeEnvelope/DecodeEnvelope semantics, for corpus work)
-------------------------------------------------------------------------------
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
E2.V1Esc, E2.V1Unesc = esc, unesc

function E2.V1Encode(env)
    return concat({ "E", env.kind, env.author, esc(UNB64(env.pub)), A.EncodeInt(env.ts), env.pow or "A", esc(UNB64(env.sig)), env.wire }, "\t")
end
function E2.V1Decode(line)
    local kind, author, pubF, ts64, pow, sigF, wire =
        string.match(line, "^E\t([PRVD])\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t([^\t]+)\t(.*)$")
    if not kind then return nil end
    local ts = A.DecodeInt(ts64)
    if ts then ts = floor(ts) end
    local pub, sig = unesc(pubF), unesc(sigF)
    if #pub ~= 24 or #sig ~= 32 or not ts then return nil end
    return { kind = kind, author = author, pub = B64(pub), ts = ts, pow = pow, sig = B64(sig), wire = wire }
end

-------------------------------------------------------------------------------
--  11. v3 canonical signed form: what the signature covers, independent of every transmission mode
--      (identity elision / back-references, ts10/ts21/delta, app codes). Lengths are explicit 2-byte fields.
--      kid and pub are NOT covered (the key must be recoverable from the signature); the id still includes kid.
-------------------------------------------------------------------------------
local function l16(s) return char(floor(#s / 256), #s % 256) .. s end
function E2.Canon(it, scope)
    local t = { "AzNet-Env-v3\n", scope or "N1", it.kind, it.app, u32(it.ts), l16(it.author) }
    if it.kind == "P" then
        t[#t + 1] = l16(it.board); t[#t + 1] = l16(it.title); t[#t + 1] = l16(it.body); t[#t + 1] = l16(it.tags or "")
    elseif it.kind == "R" then
        t[#t + 1] = it.root; t[#t + 1] = it.parent; t[#t + 1] = l16(it.body)
    elseif it.kind == "V" then
        t[#t + 1] = it.target; t[#t + 1] = char(VAL2[it.val])
    elseif it.kind == "D" then
        t[#t + 1] = it.target
    elseif it.kind == "L" then
        t[#t + 1] = char(#it.votes, it.tw or 9)
        for i = 1, #it.votes do t[#t + 1] = it.votes[i].target .. char(VAL2[it.votes[i].val]) end
    end
    if it.nonce then t[#t + 1] = "N" .. u32(it.nonce) end
    if it.ext then t[#t + 1] = it.ext end        -- signed extension TLVs, verbatim
    return concat(t)
end

return E2
