-------------------------------------------------------------------------------
--  AzText (prototype): static PPM-lite text coder for AzNet prose fields.
--  * Model: frozen order-K context tables (K = 2 or 3) with escapes K -> ... -> 1 -> 0.
--  * Coder: range coder in radix 255 on doubles only (no `bit`, no integer ops), so it runs
--    unchanged on Lua 5.1 (WoW) and 5.3/5.4. Output digits d are sent as bytes d + 1:
--    the output never contains 0x00. Trailing zero digits are dropped (decoder pads with 0).
--  * Fields end with an EOS symbol; a post codes title then body in one stream.
--  * Symbols: 0 = EOS, 1 = ESC, 2..255 = text byte (sanitised text has no 0x00/0x01).
--  Lossless over the sanitised field strings; the caller rebuilds bodyWire with PackText.
-------------------------------------------------------------------------------
local floor, byte, char, sub, find, concat = math.floor, string.byte, string.char, string.sub, string.find, table.concat
local unpack = unpack or table.unpack
local B = 255
local B3 = B * B * B
local RMAX = B3 * B
local AzText = {}
local CH1 = {}                       -- symbol -> 1-char string (for string.find in the sorted symbol list)
for s = 0, 255 do CH1[s] = char(s) end

-- base64 decode (standard alphabet) used once at model load
local B64 = {}
do
    local a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    for i = 1, 64 do B64[byte(a, i)] = i - 1 end
end
local function unb64(s)
    local out, n = {}, 0
    for i = 1, #s - 3, 4 do
        local a, b, c, d = byte(s, i, i + 3)
        local v = B64[a] * 262144 + B64[b] * 4096 + (B64[c] or 0) * 64 + (B64[d] or 0)
        local b1 = floor(v / 65536); local b2 = floor(v / 256) % 256; local b3 = v % 256
        n = n + 1; out[n] = char(b1)
        if c ~= 61 then n = n + 1; out[n] = char(b2) end
        if d ~= 61 then n = n + 1; out[n] = char(b3) end
    end
    return concat(out)
end

-- Model load: index every context as a substring (lazy expansion on first use keeps memory low).
-- ctx raw layout: n-1 (1 B), n symbols (1 B each), n varint freqs.
local function readCtx(bin, p)
    local n = byte(bin, p) + 1
    local q = p + 1 + n
    for _ = 1, n do while byte(bin, q) >= 128 do q = q + 1 end; q = q + 1 end
    return sub(bin, p, q - 1), q
end
-- expanded context: n, syms (string, 1 B per symbol), cum (array of n + 1 cumulative freqs), tot
local function expand(raw)
    local n = byte(raw, 1) + 1
    local cum = {}
    local q, c = 2 + n, 0
    for i = 1, n do
        local v = 0
        while true do local x = byte(raw, q); q = q + 1; if x >= 128 then v = v * 128 + (x - 128) else v = v * 128 + x; break end end
        cum[i] = c; c = c + v
    end
    cum[n + 1] = c
    return { n = n, syms = sub(raw, 2, 1 + n), cum = cum, tot = c }
end

function AzText.Load(b64)
    local bin = unb64(b64)
    local fmt, id, K = byte(bin, 1, 3)
    if fmt ~= 1 then return nil, "model format" end
    local p = 4
    local raw0; raw0, p = readCtx(bin, p)
    local M = { id = id, K = K, o0 = expand(raw0), raw = {}, ctx = {} }
    for k = 1, K do
        local cnt, x = 0, nil
        repeat x = byte(bin, p); p = p + 1; cnt = cnt * 128 + (x % 128) until x < 128
        local R = {}
        for _ = 1, cnt do
            local key = k
            for j = 0, k - 1 do key = key * 256 + byte(bin, p + j) end
            p = p + k
            R[key], p = readCtx(bin, p)
        end
        M.raw[k] = R; M.ctx[k] = {}
    end
    return M
end

local function getCtx(M, k, key)
    local c = M.ctx[k][key]
    if c then return c end
    local raw = M.raw[k][key]
    if not raw then return nil end
    c = expand(raw); M.ctx[k][key] = c
    return c
end

AzText.GetCtx = getCtx

-- Encode a list of field strings with start markers, e.g. {1, title, 2, body}. Returns a NUL-free string.
function AzText.Encode(M, fields)
    local low, range, out, n = 0, RMAX, {}, 0
    local K = M.K
    local function put(cum, f, tot)
        local r = floor(range / tot)
        low = low + r * cum; range = r * f
        if low >= RMAX then
            low = low - RMAX
            local i = n
            while out[i] == B - 1 do out[i] = 0; i = i - 1 end
            out[i] = out[i] + 1
        end
        while range < B3 do
            local d = floor(low / B3); n = n + 1; out[n] = d
            low = (low - d * B3) * B; range = range * B
        end
    end
    for fi = 1, #fields, 2 do
        local s = fields[fi + 1]
        local h1, h2, h3 = fields[fi], 0, 0            -- history: marker, 0, 0 (most recent first)
        for i = 1, #s + 1 do
            local sym = (i <= #s) and byte(s, i) or 0
            if i <= #s and sym < 2 then return nil, "byte not codable" end
            local coded = false
            for k = K, 1, -1 do
                local key
                if k == 1 then key = 256 + h1
                elseif k == 2 then key = (512 + h2) * 256 + h1
                else key = ((768 + h3) * 256 + h2) * 256 + h1 end
                local c = getCtx(M, k, key)
                if c then
                    local j = find(c.syms, CH1[sym], 1, true)
                    if j then put(c.cum[j], c.cum[j + 1] - c.cum[j], c.tot); coded = true; break end
                    j = find(c.syms, CH1[1], 1, true); put(c.cum[j], c.cum[j + 1] - c.cum[j], c.tot)
                end
            end
            if not coded then
                local c = M.o0; local j = find(c.syms, CH1[sym], 1, true)
                put(c.cum[j], c.cum[j + 1] - c.cum[j], c.tot)
            end
            h3, h2, h1 = h2, h1, sym
        end
    end
    -- flush: shortest digit prefix inside [low, low + range)
    local unit = RMAX
    for k = 0, 4 do
        local x = floor((low + unit - 1) / unit) * unit
        if x < low + range then
            if x >= RMAX then
                x = x - RMAX
                local i = n
                while out[i] == B - 1 do out[i] = 0; i = i - 1 end
                out[i] = out[i] + 1
            end
            local u = B3
            for _ = 1, k do local d = floor(x / u); n = n + 1; out[n] = d; x = x - d * u; u = u / B end
            break
        end
        unit = unit / B
    end
    while n > 0 and out[n] == 0 do out[n] = nil; n = n - 1 end
    local CH = AzText.CH
    for i = 1, n do out[i] = CH[out[i]] end
    return concat(out)
end
AzText.CH = {}
for d = 0, 254 do AzText.CH[d] = char(d + 1) end

-- Decode `nf` fields with the given markers (e.g. {1, 2}); maxLens caps each field (decode-bomb guard).
function AzText.Decode(M, s, markers, maxLens)
    local len = #s
    local p = 0
    local c = 0
    for _ = 1, 4 do p = p + 1; c = c * B + ((p <= len) and (byte(s, p) - 1) or 0) end
    local range = RMAX
    local K, o0 = M.K, M.o0
    local res = {}
    for fi = 1, #markers do
        local h1, h2, h3 = markers[fi], 0, 0
        local outb, n = {}, 0
        local cap = maxLens[fi]
        while true do
            local sym = 1
            for k = K, 1, -1 do
                local key
                if k == 1 then key = 256 + h1
                elseif k == 2 then key = (512 + h2) * 256 + h1
                else key = ((768 + h3) * 256 + h2) * 256 + h1 end
                local t = getCtx(M, k, key)
                if t then
                    local r = floor(range / t.tot)
                    local v = floor(c / r); if v >= t.tot then v = t.tot - 1 end
                    local cum, i, tn = t.cum, 1, t.n
                    if tn > 24 then local lo, hi = 1, tn; while lo < hi do local mid = floor((lo + hi + 1) / 2); if cum[mid] <= v then lo = mid else hi = mid - 1 end end; i = lo
                    else while i < tn and cum[i + 1] <= v do i = i + 1 end end
                    c = c - r * cum[i]; range = r * (cum[i + 1] - cum[i])
                    while range < B3 do p = p + 1; c = c * B + ((p <= len) and (byte(s, p) - 1) or 0); range = range * B end
                    sym = byte(t.syms, i)
                    if sym ~= 1 then break end
                end
            end
            if sym == 1 then
                local t = o0
                local r = floor(range / t.tot)
                local v = floor(c / r); if v >= t.tot then v = t.tot - 1 end
                local cum, lo, hi = t.cum, 1, t.n          -- order 0: binary search
                while lo < hi do local mid = floor((lo + hi + 1) / 2); if cum[mid] <= v then lo = mid else hi = mid - 1 end end
                local i = lo
                c = c - r * cum[i]; range = r * (cum[i + 1] - cum[i])
                while range < B3 do p = p + 1; c = c * B + ((p <= len) and (byte(s, p) - 1) or 0); range = range * B end
                sym = byte(t.syms, i)
            end
            if sym == 0 then break end
            n = n + 1; outb[n] = sym
            if n > cap or p > len + 32 then return nil, "decode cap" end
            h3, h2, h1 = h2, h1, sym
        end
        -- bytes -> string in slices (string.char argument limit)
        local parts = {}
        for i = 1, n, 200 do parts[#parts + 1] = char(unpack(outb, i, math.min(n, i + 199))) end
        res[fi] = concat(parts)
    end
    return res
end

return AzText
