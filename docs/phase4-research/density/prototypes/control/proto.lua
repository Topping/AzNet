-------------------------------------------------------------------------------
--  AzNet control-plane density prototypes (design study; NOT wired into the addon)
--  Target: WoW Lua 5.1 + the C `bit` library (LuaBitOp semantics: signed 32-bit results).
--  Rules followed for 5.1: no integer subtype, no `//`, no bitwise operators, no string.pack, no goto;
--  every bit.* result is normalised with % 2^32 before arithmetic; products stay below 2^53.
--  Runs unchanged on Lua 5.4 (wasmoon) with a LuaBitOp-like shim.
-------------------------------------------------------------------------------
local P = {}
local floor = math.floor
local byte, char, sub = string.byte, string.char, string.sub
local concat, sort = table.concat, table.sort
local band, bxor, rshift = bit.band, bit.bxor, bit.rshift
local TWO32, TWO16 = 4294967296, 65536
local POW2 = {}
for i = 0, 52 do POW2[i] = 2 ^ i end

-------------------------------------------------------------------------------
--  Bit writer / reader (MSB first). put(v, n) with n <= 24; plain double arithmetic, no `bit` needed.
-------------------------------------------------------------------------------
local Writer = {}
Writer.__index = Writer
function P.NewWriter() return setmetatable({ acc = 0, n = 0, out = {}, o = 0 }, Writer) end
function Writer:put(v, n)
    if n == 0 then return end
    local acc, k = self.acc * POW2[n] + v, self.n + n
    while k >= 8 do
        k = k - 8
        local d = POW2[k]
        local b = floor(acc / d)
        acc = acc - b * d
        self.o = self.o + 1
        self.out[self.o] = char(b)
    end
    self.acc, self.n = acc, k
end
function Writer:unary(q)                 -- q ones, then a zero
    while q >= 16 do self:put(65535, 16); q = q - 16 end
    self:put(POW2[q + 1] - 2, q + 1)
end
function Writer:bytes()                  -- pads the last byte with zeros
    if self.n > 0 then self:put(0, 8 - self.n) end
    return concat(self.out, "", 1, self.o)
end
function Writer:bitlen() return self.o * 8 + self.n end

local Reader = {}
Reader.__index = Reader
function P.NewReader(s, pos) return setmetatable({ s = s, pos = pos or 1, acc = 0, n = 0 }, Reader) end
function Reader:get(n)
    local acc, k = self.acc, self.n
    while k < n do
        local b = byte(self.s, self.pos)
        if not b then return nil end
        self.pos = self.pos + 1
        acc = acc * 256 + b
        k = k + 8
    end
    k = k - n
    local d = POW2[k]
    local v = floor(acc / d)
    self.acc, self.n = acc - v * d, k
    return v
end
function Reader:unary()
    local q = 0
    while true do
        local b = self:get(1)
        if b == nil then return nil end
        if b == 0 then return q end
        q = q + 1
        if q > 4096 then return nil end      -- malformed input guard
    end
end

-------------------------------------------------------------------------------
--  Keyed 32-bit mix of a cached item hash (bytes 1-8 of SHA-256(id:ts), Store's idx.hk) with a summary salt.
--  Replaces one salted SHA-256 per item per summary. mul32 is exact in doubles (16-bit split).
-------------------------------------------------------------------------------
local function mul32(a, b)
    local ah, al = floor(a / TWO16), a % TWO16
    return ((ah * b) % TWO16 * TWO16 + al * b) % TWO32
end
P.mul32 = mul32
local function u32(x) return x % TWO32 end

function P.SaltKeys(salt)                -- salt: integer < 2^32 -> two 32-bit keys
    local k1 = mul32(u32(salt) + 0x9E3779B9 % TWO32, 0x85EBCA6B)
    local k2 = mul32(u32(bxor(k1, 0x5BD1E995)), 0xC2B2AE35)
    return u32(bxor(k1, rshift(k1, 15))), u32(bxor(k2, rshift(k2, 13)))
end

function P.Mix(hk, k1, k2)               -- hk: >= 8-byte string
    local b1, b2, b3, b4, b5, b6, b7, b8 = byte(hk, 1, 8)
    local a = ((b1 * 256 + b2) * 256 + b3) * 256 + b4
    local c = ((b5 * 256 + b6) * 256 + b7) * 256 + b8
    local x = mul32(u32(bxor(a, k1)), 0x85EBCA6B)
    x = u32(bxor(x, rshift(x, 13)))
    x = mul32(u32(bxor(x, c, k2)), 0xC2B2AE35)
    x = u32(bxor(x, rshift(x, 16)))
    x = mul32(x, 0x27D4EB2F)
    return u32(bxor(x, rshift(x, 15)))
end
local Mix = P.Mix

-------------------------------------------------------------------------------
--  Golomb-coded set (BIP 158 style): n hashes mapped into [0, n*M), sorted, deltas Rice-coded with parameter Pb.
--  M = 2^Pb (plain Rice) or round(1.497 * 2^Pb) (BIP 158's tuned modulus). fp ~= 1/M.
--  Wire body: n (1 B, <= 255 per shard) is carried by the frame header; this returns only the coded bits.
-------------------------------------------------------------------------------
function P.GcsBuild(hks, salt, Pb, M)
    local n = #hks
    local k1, k2 = P.SaltKeys(salt)
    local F = n * M
    local vals = {}
    for i = 1, n do vals[i] = floor(Mix(hks[i], k1, k2) * F / TWO32) end
    sort(vals)
    local w = P.NewWriter()
    local prev, div = 0, POW2[Pb]
    for i = 1, n do
        local d = vals[i] - prev
        prev = vals[i]
        local q = floor(d / div)
        w:unary(q)
        w:put(d - q * div, Pb)
    end
    return w:bytes(), w:bitlen()
end

-- Decodes into a lookup table {value = true}; returns set, F (the query range).
function P.GcsDecode(body, n, Pb, M)
    local r = P.NewReader(body)
    local set, v, div = {}, 0, POW2[Pb]
    for _ = 1, n do
        local q = r:unary()
        if q == nil then return nil end
        local rem = r:get(Pb)
        if rem == nil then return nil end
        v = v + q * div + rem
        set[v] = true
    end
    return set, n * M
end

function P.GcsHas(set, F, hk, k1, k2)
    return set[floor(Mix(hk, k1, k2) * F / TWO32)] == true
end

-------------------------------------------------------------------------------
--  1024-bit k=3 Bloom with positions from the keyed mix (today's layout, cheap hashing) - for comparison.
-------------------------------------------------------------------------------
function P.BloomBuildMix(hks, salt)
    local k1, k2 = P.SaltKeys(salt)
    local bytes = {}
    for i = 1, 128 do bytes[i] = 0 end
    for i = 1, #hks do
        local h = Mix(hks[i], k1, k2)
        local g = Mix(hks[i], k2, k1)
        for j = 0, 2 do
            local pos = (h + j * g) % 1024
            local ix = floor(pos / 8) + 1
            local m = POW2[pos % 8]
            if floor(bytes[ix] / m) % 2 == 0 then bytes[ix] = bytes[ix] + m end
        end
    end
    return bytes
end
function P.BloomHasMix(bytes, hk, k1, k2)
    local h = Mix(hk, k1, k2)
    local g = Mix(hk, k2, k1)
    for j = 0, 2 do
        local pos = (h + j * g) % 1024
        if floor(bytes[floor(pos / 8) + 1] / POW2[pos % 8]) % 2 == 0 then return false end
    end
    return true
end

-------------------------------------------------------------------------------
--  Xor filter (Graf & Lemire 2020) with f-bit fingerprints, 3 blocks, capacity floor(1.23 n) + 32.
--  fp = 2^-f. Build may need a few seeds (peeling failure); returns packed bytes, seed tries, capacity.
-------------------------------------------------------------------------------
local function xorSlots(hk, k1, k2, blk, f)
    local h = Mix(hk, k1, k2)
    local g = Mix(hk, k2, k1)
    local h0 = h % blk
    local h1 = blk + (floor(h / blk) % blk)
    local h2 = 2 * blk + (g % blk)
    local fp = floor(g / TWO16) % POW2[f]
    return h0, h1, h2, fp
end

function P.XorBuild(hks, salt, f)
    local n = #hks
    local cap = floor(1.23 * n) + 32
    cap = cap + (3 - cap % 3) % 3
    local blk = cap / 3
    for try = 0, 31 do
        local k1, k2 = P.SaltKeys(salt + try * 7919)
        local cnt, xm = {}, {}
        for i = 0, cap - 1 do cnt[i] = 0; xm[i] = 0 end
        local H0, H1, H2, FP = {}, {}, {}, {}
        for i = 1, n do
            local a, b, c, fp = xorSlots(hks[i], k1, k2, blk, f)
            H0[i], H1[i], H2[i], FP[i] = a, b, c, fp
            cnt[a] = cnt[a] + 1; xm[a] = xm[a] + i     -- sum of item indexes (xor stand-in: exact for one item)
            cnt[b] = cnt[b] + 1; xm[b] = xm[b] + i
            cnt[c] = cnt[c] + 1; xm[c] = xm[c] + i
        end
        local stack, sp, queue, qh, qt = {}, 0, {}, 1, 0
        for i = 0, cap - 1 do if cnt[i] == 1 then qt = qt + 1; queue[qt] = i end end
        while qh <= qt do
            local slot = queue[qh]; qh = qh + 1
            if cnt[slot] == 1 then
                local it = xm[slot]
                sp = sp + 1; stack[sp] = it; stack[-sp] = slot
                local a, b, c = H0[it], H1[it], H2[it]
                cnt[a] = cnt[a] - 1; xm[a] = xm[a] - it; if cnt[a] == 1 then qt = qt + 1; queue[qt] = a end
                cnt[b] = cnt[b] - 1; xm[b] = xm[b] - it; if cnt[b] == 1 then qt = qt + 1; queue[qt] = b end
                cnt[c] = cnt[c] - 1; xm[c] = xm[c] - it; if cnt[c] == 1 then qt = qt + 1; queue[qt] = c end
            end
        end
        if sp == n then
            local B = {}
            for i = 0, cap - 1 do B[i] = 0 end
            for j = sp, 1, -1 do
                local it, slot = stack[j], stack[-j]
                local a, b, c = H0[it], H1[it], H2[it]
                B[slot] = 0
                B[slot] = u32(bxor(FP[it], B[a], B[b], B[c]))
            end
            local w = P.NewWriter()
            for i = 0, cap - 1 do w:put(B[i], f) end
            return w:bytes(), try + 1, cap
        end
    end
    return nil, 32, cap
end

function P.XorDecode(body, cap, f)
    local r = P.NewReader(body)
    local B = {}
    for i = 0, cap - 1 do B[i] = r:get(f) end
    return B
end

function P.XorHas(B, cap, hk, salt, try, f)
    local k1, k2 = P.SaltKeys(salt + (try - 1) * 7919)
    local a, b, c, fp = xorSlots(hk, k1, k2, cap / 3, f)
    return u32(bxor(B[a], B[b], B[c])) == fp
end

-------------------------------------------------------------------------------
--  Sorted id-prefix lists (W pulls, exact "here is what I have" lists): b-bit prefixes, Rice-coded deltas.
-------------------------------------------------------------------------------
function P.IdListEncode(prefixes, b, Pb)    -- prefixes: integers < 2^b (b <= 32)
    local k = #prefixes
    local s = {}
    for i = 1, k do s[i] = prefixes[i] end
    sort(s)
    Pb = Pb or math.max(0, floor(math.log(POW2[b] / math.max(1, k) * 0.69) / math.log(2) + 0.5))
    local w = P.NewWriter()
    local prev, div = 0, POW2[Pb]
    for i = 1, k do
        local d = s[i] - prev
        prev = s[i]
        local q = floor(d / div)
        if q > 64 then return nil end
        w:unary(q)
        local rem = d - q * div
        if Pb > 24 then w:put(floor(rem / POW2[Pb - 24]), 24); w:put(rem % POW2[Pb - 24], Pb - 24) else w:put(rem, Pb) end
    end
    return w:bytes(), Pb
end

function P.IdListDecode(body, k, Pb)
    local r = P.NewReader(body)
    local out, v, div = {}, 0, POW2[Pb]
    for i = 1, k do
        local q = r:unary()
        local rem
        if Pb > 24 then rem = r:get(24) * POW2[Pb - 24] + r:get(Pb - 24) else rem = r:get(Pb) end
        v = v + q * div + rem
        out[i] = v
    end
    return out
end

-------------------------------------------------------------------------------
--  Beacon v2 (`b`): fixed binary layout; the caller passes the result through Wire.Esc.
--    [0] 'b'   [1] flags: ver(3) << 5 | hasPub << 4 | hasSketch << 3 | iHoldYourKey << 2 | 1 (never 0)
--    [2] scope: ruleset index (3 bits) << 5 | region (5 bits)
--    [3..10] digest: 4 x 16-bit words (mod 65521), big-endian
--    hasSketch: [11..12] count (16 bits); 7 x sum16 (bucket 8 = f(digest) - sum of the others); 8 x count4 (4 B)
--    hasPub: 24 B pub
--  Short form (in-sync, pub known): bytes 0..10 only = 11 B.
-------------------------------------------------------------------------------
local DIGEST_MOD = 65521
local function w16(v) return char(floor(v / 256), v % 256) end
local function r16(s, i) local a, b = byte(s, i, i + 1); return a * 256 + b end

function P.BeaconEncode(t)   -- t = {ver, ruleIdx, region, dg = {4 words}, count, bSum[8], bCnt[8], pub (24 B or nil), sketch, holdKey}
    local flags = t.ver * 32 + (t.pub and 16 or 0) + (t.sketch and 8 or 0) + (t.holdKey and 4 or 0) + 1
    local o = { "b", char(flags), char(t.ruleIdx * 32 + t.region), w16(t.dg[1]), w16(t.dg[2]), w16(t.dg[3]), w16(t.dg[4]) }
    if t.sketch then
        o[#o + 1] = w16(t.count)
        for b = 1, 7 do o[#o + 1] = w16(t.bSum[b]) end
        for b = 1, 8, 2 do o[#o + 1] = char((t.bCnt[b] % 16) * 16 + t.bCnt[b + 1] % 16) end
    end
    if t.pub then o[#o + 1] = t.pub end
    return concat(o)
end

function P.BeaconDecode(s)
    if byte(s, 1) ~= 98 then return nil end
    local flags, scope = byte(s, 2, 3)
    local t = { ver = floor(flags / 32), ruleIdx = floor(scope / 32), region = scope % 32 }
    local hasPub, hasSketch = floor(flags / 16) % 2 == 1, floor(flags / 8) % 2 == 1
    t.holdKey = floor(flags / 4) % 2 == 1
    t.dg = { r16(s, 4), r16(s, 6), r16(s, 8), r16(s, 10) }
    local pos = 12
    if hasSketch then
        t.count = r16(s, pos); pos = pos + 2
        t.bSum, t.bCnt = {}, {}
        local tot = 0
        for b = 1, 7 do t.bSum[b] = r16(s, pos); pos = pos + 2; tot = tot + t.bSum[b] end
        local d = t.dg
        t.bSum[8] = ((d[1] + 3 * d[2] + 7 * d[3] + 11 * d[4]) - tot) % DIGEST_MOD
        for b = 1, 8, 2 do
            local c = byte(s, pos); pos = pos + 1
            t.bCnt[b], t.bCnt[b + 1] = floor(c / 16), c % 16
        end
        t.sketch = true
    end
    if hasPub then t.pub = sub(s, pos, pos + 23); pos = pos + 24 end
    if pos - 1 ~= #s then return nil end
    return t
end

-------------------------------------------------------------------------------
--  Framing v2: `m` pack with 1-byte part lengths, `c` chunk with a 4-byte header (246 B slices),
--  and a chunk tail allowed as an `m` part.
--    m: 'm' (len:1..250, part)*            c: 'c' msgId(2 B, bytes 1..255) (i-1)*16 + tot  slice
-------------------------------------------------------------------------------
function P.PackM(parts)
    local o = { "m" }
    for i = 1, #parts do
        local p = parts[i]
        if #p < 1 or #p > 250 then return nil end
        o[#o + 1] = char(#p)
        o[#o + 1] = p
    end
    local f = concat(o)
    if #f > 250 then return nil end
    return f
end

function P.UnpackM(f)
    if byte(f, 1) ~= 109 then return nil end
    local out, pos, n = {}, 2, #f
    while pos <= n do
        local len = byte(f, pos)
        if pos + len > n then return nil end
        out[#out + 1] = sub(f, pos + 1, pos + len)
        pos = pos + 1 + len
    end
    return out
end

P.SLICE_V2 = 246
function P.SplitC(payload, msgId)        -- msgId: 0..65024 -> two bytes 1..255
    local tot = floor((#payload + P.SLICE_V2 - 1) / P.SLICE_V2)
    if tot < 2 or tot > 8 then return nil end
    local id = char(floor(msgId / 255) % 255 + 1, msgId % 255 + 1)
    local out = {}
    for i = 1, tot do
        out[i] = "c" .. id .. char((i - 1) * 16 + tot) .. sub(payload, (i - 1) * P.SLICE_V2 + 1, i * P.SLICE_V2)
    end
    return out
end

function P.ParseC(f)
    if byte(f, 1) ~= 99 or #f < 5 then return nil end
    local a, b, it = byte(f, 2, 4)
    return (a - 1) * 255 + (b - 1), floor(it / 16) + 1, it % 16, sub(f, 5)
end

return P
