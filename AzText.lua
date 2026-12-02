-------------------------------------------------------------------------------
--  AzNet AzText.lua - Static PPM-lite Order-K Range Coder for Prose Fields.
--
--  Design & Safety Invariants:
--    * Addon-namespaced (`AzNet.AzText`): zero stray globals, pure Lua 5.1 IEEE-754 doubles
--      (no `bit` library, no 5.2+ syntax, exact integer products < 2^53).
--    * Radix-255 carry-propagating range coder (`B = 255`, `RMAX = 255^4 < 2^32`):
--      emits digits `d` as bytes `d + 1` (`0x01..0xFF`), so encoded output is NUL-free by
--      construction. Trailing zero digits are elided and zero-padded on decode.
--    * Alphabet: `0 = EOS`, `1 = ESC`, `2..255 = raw byte`. Inputs containing `0x00` or `0x01`
--      return `nil, "byte not codable"` so `Wire.EncodeItem` falls back to `Tx = 0` literal.
--    * Hard decompression cap (`TEXT_CAP <= 1400`): enforced per-symbol BEFORE growing `outb`,
--      plus `p <= #s + 32` over-read bound and `<= 200`-element `unpack` slices for Lua 5.1.
--    * Lazy model initialization: shipped Base64 tables unpack on first encode/decode/probe so
--      addon startup and multi-VM simulations pay zero upfront parse cost while `FEAT_AZTEXT` is off.
-------------------------------------------------------------------------------
local A = AzNet
local T = {}
A.AzText = T

local floor, min = math.floor, math.min
local byte, char, sub, find = string.byte, string.char, string.sub, string.find
local concat = table.concat
local unpackArgs = unpack or table.unpack

local B = 255
local B3 = B * B * B
local RMAX = B3 * B
local NUL = char(0)

T.TEXT_CAP = min((A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400, 1400)
T.MAX_UNPACK_SLICE = 200
T.MAX_OVERREAD = 32
T.DEFAULT_MODEL_ID = 5
T.Models = {}

local CH1 = {}
for s = 0, 255 do CH1[s] = char(s) end

local CH_OUT = {}
for d = 0, 254 do CH_OUT[d] = char(d + 1) end
T.CH = CH_OUT

-- Standard Base64 decoder used once when unpacking a static model blob
local B64 = {}
do
    local alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    for i = 1, 64 do B64[byte(alpha, i)] = i - 1 end
end

local function unb64(s)
    if type(s) ~= "string" or #s < 4 or (#s % 4) ~= 0 then return nil end
    local out, n = {}, 0
    for i = 1, #s - 3, 4 do
        local a, b, c, d = byte(s, i, i + 3)
        local va, vb = B64[a], B64[b]
        local vc = (c == 61) and 0 or B64[c]
        local vd = (d == 61) and 0 or B64[d]
        if va == nil or vb == nil or vc == nil or vd == nil then return nil end
        if c == 61 and d ~= 61 then return nil end
        local v = va * 262144 + vb * 4096 + vc * 64 + vd
        local b1 = floor(v / 65536)
        local b2 = floor(v / 256) % 256
        local b3 = v % 256
        n = n + 1
        if d ~= 61 then
            out[n] = char(b1, b2, b3)
        elseif c ~= 61 then
            out[n] = char(b1, b2)
        else
            out[n] = char(b1)
        end
    end
    return concat(out)
end

-- Context raw layout: (n - 1) [1 B], n symbols [1 B each], n big-endian base-128 varint frequencies
local function readCtx(bin, p, lim)
    if p > lim then return nil, nil end
    local n = byte(bin, p) + 1
    local q = p + 1 + n
    if q - 1 > lim then return nil, nil end
    for _ = 1, n do
        while true do
            if q > lim then return nil, nil end
            local x = byte(bin, q)
            q = q + 1
            if x < 128 then break end
        end
    end
    return sub(bin, p, q - 1), q
end

local function expand(raw)
    local n = byte(raw, 1) + 1
    local cum = {}
    local q, c = 2 + n, 0
    for i = 1, n do
        local v = 0
        while true do
            local x = byte(raw, q)
            q = q + 1
            if x >= 128 then
                v = v * 128 + (x - 128)
            else
                v = v * 128 + x
                break
            end
        end
        if v <= 0 or c + v > B3 then return nil end
        cum[i] = c
        c = c + v
    end
    if c <= 0 or c > B3 then return nil end
    cum[n + 1] = c
    return { n = n, syms = sub(raw, 2, 1 + n), cum = cum, tot = c }
end

local function parseModelInto(M, b64)
    local bin = unb64(b64)
    if not bin or #bin < 4 then return nil, "model base64" end
    local lim = #bin
    local fmt, id, K = byte(bin, 1, 3)
    if fmt ~= 1 or not K or K < 1 or K > 3 then return nil, "model format" end
    local raw0, p = readCtx(bin, 4, lim)
    if not raw0 then return nil, "model o0" end
    local o0 = expand(raw0)
    if not o0 or o0.tot <= 0 or o0.tot > B3 then return nil, "model o0 tot" end
    local rawTbl, ctxTbl = {}, {}
    for k = 1, K do
        local cnt = 0
        while true do
            if p > lim then return nil, "model eof" end
            local x = byte(bin, p)
            p = p + 1
            cnt = cnt * 128 + (x % 128)
            if x < 128 then break end
        end
        local R = {}
        for _ = 1, cnt do
            if p + k - 1 > lim then return nil, "model eof" end
            local key = k
            for j = 0, k - 1 do key = key * 256 + byte(bin, p + j) end
            p = p + k
            local rCtx
            rCtx, p = readCtx(bin, p, lim)
            if not rCtx then return nil, "model ctx" end
            R[key] = rCtx
        end
        rawTbl[k] = R
        ctxTbl[k] = {}
    end
    M.id = id
    M.K = K
    M.o0 = o0
    M.raw = rawTbl
    M.ctx = ctxTbl
    M.binBytes = lim
    M._b64 = nil
    return M
end

local function ensureModel(M)
    if type(M) == "number" then M = T.Models[M] end
    if type(M) ~= "table" then return nil, "invalid model" end
    if M.o0 then return M end
    if type(M._b64) == "string" then return parseModelInto(M, M._b64) end
    return nil, "invalid model"
end

function T.Load(b64)
    return parseModelInto({}, b64)
end

function T.RegisterModel(id, K, b64)
    if type(id) ~= "number" or id < 4 or id > 15 or id % 1 ~= 0 then return nil, "model id" end
    if type(K) ~= "number" or K < 1 or K > 3 or type(b64) ~= "string" or #b64 < 4 then return nil, "model args" end
    local M = { id = id, K = K, _b64 = b64 }
    T.Models[id] = M
    if A.Wire and type(A.Wire.TextModels) == "table" then
        A.Wire.TextModels[id] = M
    end
    return M
end

function T.EnsureLoaded(idOrModel)
    return ensureModel(idOrModel or T.DEFAULT_MODEL_ID)
end

local function getCtx(M, k, key)
    if not M or not M.o0 then
        local okM = ensureModel(M)
        if not okM then return nil end
        M = okM
    end
    local ck = M.ctx[k]
    if not ck then return nil end
    local c = ck[key]
    if c then return c end
    local raw = M.raw[k] and M.raw[k][key] or nil
    if not raw then return nil end
    c = expand(raw)
    ck[key] = c
    return c
end
T.GetCtx = getCtx

-- Encode alternating `{ marker1, str1, marker2, str2, ... }` into a NUL-free byte string (`0x01..0xFF`).
function T.Encode(M, fields)
    local err
    M, err = ensureModel(M)
    if not M then return nil, err end
    if type(fields) ~= "table" or #fields < 2 or (#fields % 2) ~= 0 then return nil, "invalid fields" end

    local low, range, out, n = 0, RMAX, {}, 0
    local K, o0 = M.K, M.o0

    local function put(cum, f, tot)
        local r = floor(range / tot)
        low = low + r * cum
        range = r * f
        if low >= RMAX then
            low = low - RMAX
            local i = n
            while i >= 1 and out[i] == B - 1 do
                out[i] = 0
                i = i - 1
            end
            if i >= 1 then out[i] = out[i] + 1 end
        end
        while range < B3 do
            local d = floor(low / B3)
            n = n + 1
            out[n] = d
            low = (low - d * B3) * B
            range = range * B
        end
    end

    for fi = 1, #fields, 2 do
        local mk, s = fields[fi], fields[fi + 1]
        if type(mk) ~= "number" or mk < 0 or mk > 255 or mk % 1 ~= 0 or type(s) ~= "string" or #s > 65536 then
            return nil, "invalid field"
        end
        local h1, h2, h3 = mk, 0, 0
        local slen = #s
        for i = 1, slen + 1 do
            local sym = (i <= slen) and byte(s, i) or 0
            if i <= slen and sym < 2 then
                return nil, "byte not codable"
            end
            local coded = false
            for k = K, 1, -1 do
                local key
                if k == 1 then key = 256 + h1
                elseif k == 2 then key = (512 + h2) * 256 + h1
                else key = ((768 + h3) * 256 + h2) * 256 + h1 end
                local c = getCtx(M, k, key)
                if c then
                    local j = find(c.syms, CH1[sym], 1, true)
                    if j then
                        put(c.cum[j], c.cum[j + 1] - c.cum[j], c.tot)
                        coded = true
                        break
                    end
                    j = find(c.syms, CH1[1], 1, true)
                    if not j then return nil, "model esc" end
                    put(c.cum[j], c.cum[j + 1] - c.cum[j], c.tot)
                end
            end
            if not coded then
                local j = find(o0.syms, CH1[sym], 1, true)
                if not j then return nil, "byte not codable" end
                put(o0.cum[j], o0.cum[j + 1] - o0.cum[j], o0.tot)
            end
            h3, h2, h1 = h2, h1, sym
        end
    end

    -- Shortest base-255 prefix strictly inside [low, low + range), dropping trailing zero digits
    local unit = RMAX
    for k = 0, 4 do
        local x = floor((low + unit - 1) / unit) * unit
        if x < low + range then
            if x >= RMAX then
                x = x - RMAX
                local i = n
                while i >= 1 and out[i] == B - 1 do
                    out[i] = 0
                    i = i - 1
                end
                if i >= 1 then out[i] = out[i] + 1 end
            end
            local u = B3
            for _ = 1, k do
                local d = floor(x / u)
                n = n + 1
                out[n] = d
                x = x - d * u
                u = u / B
            end
            break
        end
        unit = unit / B
    end
    while n > 0 and out[n] == 0 do
        out[n] = nil
        n = n - 1
    end
    for i = 1, n do
        local ch = CH_OUT[out[i]]
        if not ch then return nil, "digit range" end
        out[i] = ch
    end
    return concat(out)
end

-- Decode `#markers` fields with strict per-field `maxLens` AND hard total `TEXT_CAP <= 1400` enforced
-- BEFORE growing `outb`, plus chunked `string.char(unpack(..., i, i + 199))` for WoW Lua 5.1 stack safety.
function T.Decode(M, s, markers, maxLens, totalCapOpt)
    local err
    M, err = ensureModel(M)
    if not M then return nil, err end
    if type(s) ~= "string" or type(markers) ~= "table" or #markers == 0 or #markers > 8 then
        return nil, "invalid args"
    end
    if find(s, NUL, 1, true) then
        return nil, "nul byte"
    end

    local hardCap = min(T.TEXT_CAP or 1400, (A.LIMITS and A.LIMITS.MAX_BODY_WIRE_INGEST) or 1400, 1400)
    if totalCapOpt ~= nil then
        if not A.Num(totalCapOpt) or totalCapOpt < 0 then return nil, "decode cap" end
        hardCap = min(hardCap, floor(totalCapOpt))
    end
    local maxOverread = T.MAX_OVERREAD or 32
    local sliceLim = min(T.MAX_UNPACK_SLICE or 200, 200)

    local len = #s
    local p = 0
    local c = 0
    for _ = 1, 4 do
        p = p + 1
        c = c * B + ((p <= len) and (byte(s, p) - 1) or 0)
    end
    local range = RMAX
    local K, o0 = M.K, M.o0
    local totalOut = 0
    local res = {}

    for fi = 1, #markers do
        local mk = markers[fi]
        if type(mk) ~= "number" or mk < 0 or mk > 255 or mk % 1 ~= 0 then
            return nil, "invalid marker"
        end
        local mCap = (type(maxLens) == "table") and maxLens[fi] or nil
        if mCap ~= nil and not A.Num(mCap) then return nil, "decode cap" end
        local rawCap = (mCap ~= nil) and floor(mCap) or hardCap
        if rawCap < 0 then return nil, "decode cap" end
        local cap = min(rawCap, hardCap - totalOut)
        local h1, h2, h3 = mk, 0, 0
        local outb, n = {}, 0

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
                    if r <= 0 then return nil, "decode range" end
                    local v = floor(c / r)
                    if v < 0 or v >= t.tot then return nil, "decode range" end
                    local cum, i, tn = t.cum, 1, t.n
                    if tn > 24 then
                        local lo, hi = 1, tn
                        while lo < hi do
                            local mid = floor((lo + hi + 1) / 2)
                            if cum[mid] <= v then lo = mid else hi = mid - 1 end
                        end
                        i = lo
                    else
                        while i < tn and cum[i + 1] <= v do i = i + 1 end
                    end
                    c = c - r * cum[i]
                    range = r * (cum[i + 1] - cum[i])
                    while range < B3 do
                        p = p + 1
                        if p > len + maxOverread then return nil, "decode cap" end
                        c = c * B + ((p <= len) and (byte(s, p) - 1) or 0)
                        range = range * B
                    end
                    sym = byte(t.syms, i)
                    if sym ~= 1 then break end
                end
            end
            if sym == 1 then
                local t = o0
                local r = floor(range / t.tot)
                if r <= 0 then return nil, "decode range" end
                local v = floor(c / r)
                if v < 0 or v >= t.tot then return nil, "decode range" end
                local cum, lo, hi = t.cum, 1, t.n
                while lo < hi do
                    local mid = floor((lo + hi + 1) / 2)
                    if cum[mid] <= v then lo = mid else hi = mid - 1 end
                end
                local i = lo
                c = c - r * cum[i]
                range = r * (cum[i + 1] - cum[i])
                while range < B3 do
                    p = p + 1
                    if p > len + maxOverread then return nil, "decode cap" end
                    c = c * B + ((p <= len) and (byte(s, p) - 1) or 0)
                    range = range * B
                end
                sym = byte(t.syms, i)
            end
            if sym == 0 then break end
            if sym < 2 or sym > 255 then return nil, "decode sym" end
            if n >= cap or totalOut >= hardCap or p > len + maxOverread then
                return nil, "decode cap"
            end
            n = n + 1
            totalOut = totalOut + 1
            outb[n] = sym
            h3, h2, h1 = h2, h1, sym
        end

        if n == 0 then
            res[fi] = ""
        else
            local parts, pn = {}, 0
            for i = 1, n, sliceLim do
                pn = pn + 1
                parts[pn] = char(unpackArgs(outb, i, min(n, i + sliceLim - 1)))
            end
            res[fi] = (pn == 1) and parts[1] or concat(parts)
        end
    end

    return res
end
