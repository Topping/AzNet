-- Summary-structure benchmark: today's Bloom (real Crypto.lua, salted SHA-256 per item) vs keyed-mix Bloom,
-- Golomb-coded sets and xor filters. Bytes, measured fp, CPU (os.clock). Run: node run.js bench_s.lua --crypto
local P = require("proto")
local C = AzNet and AzNet.Crypto
local floor, char = math.floor, string.char
math.randomseed(12345)
local function rbytes(n) local t = {} for i = 1, n do t[i] = char(math.random(0, 255)) end return table.concat(t) end
local B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
local function rid() local t = {} for i = 1, 12 do local k = math.random(1, 64); t[i] = B64:sub(k, k) end return table.concat(t) end

local function mkItems(n)
    local hk, key = {}, {}
    for i = 1, n do
        key[i] = rid() .. ":" .. tostring(1790000000 + math.random(0, 1209600))
        hk[i] = C and C.SHA256Raw(key[i]):sub(1, 9) or rbytes(9)       -- what Store caches in idx.hk
    end
    return hk, key
end
local function clockMs(fn, reps)
    local t0 = os.clock()
    for _ = 1, reps do fn() end
    return (os.clock() - t0) * 1000 / reps
end

local out = { runtime = _VERSION, hasBit = type(bit) == "table", rows = {} }
local NQ = 4000
local nonHk, nonKey = mkItems(NQ)

-- SHA-256 cost alone (the unit today's Bloom pays per item and per query)
if C then out.sha256Ms = clockMs(function() C.SHA256Raw("AzNet-BF:12345:" .. nonKey[1]) end, 300) end
out.mixUs = clockMs(function() local k1, k2 = 0x12345678, 0x9abcdef0; for i = 1, 1000 do P.Mix(nonHk[(i % NQ) + 1], k1, k2) end end, 20) * 1000 / 1000

for _, n in ipairs({ 20, 85, 180, 500, 1500 }) do
    local hk, key = mkItems(n)
    local row = { n = n }
    local reps = n <= 180 and 10 or 3
    -- today's Bloom (only meaningful up to the 180-key shard cap)
    if C and n <= 500 then
        local bf
        row.bloomShaBuildMs = clockMs(function() bf = C.BloomNew("abc"); for i = 1, n do C.BloomAdd(bf, key[i]) end end, math.max(1, floor(reps / 3)))
        local fp = 0
        local qn = 1000
        local t0 = os.clock()
        for i = 1, qn do if C.BloomHas(bf, nonKey[i]) then fp = fp + 1 end end
        row.bloomShaQueryMsPerItem = (os.clock() - t0) * 1000 / qn
        row.bloomShaFp = fp / qn
        row.bloomBytes = 128
    end
    -- Bloom positions from the keyed mix (same 1024 bits, k = 3)
    do
        local bytes
        row.bloomMixBuildMs = clockMs(function() bytes = P.BloomBuildMix(hk, 777) end, reps)
        local k1, k2 = P.SaltKeys(777)
        local fp = 0
        local t0 = os.clock()
        for i = 1, NQ do if P.BloomHasMix(bytes, nonHk[i], k1, k2) then fp = fp + 1 end end
        row.bloomMixQueryUsPerItem = (os.clock() - t0) * 1e6 / NQ
        row.bloomMixFp = fp / NQ
        row.bloomTheoryFp = (1 - math.exp(-3 * n / 1024)) ^ 3
    end
    -- GCS, plain Rice (M = 2^P) and BIP 158 modulus (M = 1.497 * 2^P)
    row.gcs = {}
    for _, Pb in ipairs({ 3, 4, 5, 6, 7, 8, 10, 13 }) do
        for _, tuned in ipairs({ false, true }) do
            local M = tuned and floor(1.497 * 2 ^ Pb + 0.5) or 2 ^ Pb
            local body, bits
            local bMs = clockMs(function() body, bits = P.GcsBuild(hk, 4242, Pb, M) end, reps)
            local set, F
            local dMs = clockMs(function() set, F = P.GcsDecode(body, n, Pb, M) end, reps)
            local k1, k2 = P.SaltKeys(4242)
            for i = 1, n do assert(P.GcsHas(set, F, hk[i], k1, k2), "GCS false negative") end
            local fp = 0
            local t0 = os.clock()
            for i = 1, NQ do if P.GcsHas(set, F, nonHk[i], k1, k2) then fp = fp + 1 end end
            local qUs = (os.clock() - t0) * 1e6 / NQ
            row.gcs[#row.gcs + 1] = { P = Pb, tuned = tuned, bytes = #body, bitsPerElt = bits / n, fp = fp / NQ,
                theoryFp = 1 - math.exp(-n / (n * M)), buildMs = bMs, decodeMs = dMs, queryUs = qUs }
        end
    end
    -- xor filter with f-bit fingerprints
    row.xor = {}
    for _, f in ipairs({ 4, 5, 6, 7, 8 }) do
        local body, tries, cap
        local bMs = clockMs(function() body, tries, cap = P.XorBuild(hk, 999, f) end, reps)
        if body then
            local B
            local dMs = clockMs(function() B = P.XorDecode(body, cap, f) end, reps)
            for i = 1, n do assert(P.XorHas(B, cap, hk[i], 999, tries, f), "xor false negative") end
            local fp = 0
            local t0 = os.clock()
            for i = 1, NQ do if P.XorHas(B, cap, nonHk[i], 999, tries, f) then fp = fp + 1 end end
            row.xor[#row.xor + 1] = { f = f, bytes = #body, bitsPerElt = #body * 8 / n, fp = fp / NQ, tries = tries,
                buildMs = bMs, decodeMs = dMs, queryUs = (os.clock() - t0) * 1e6 / NQ }
        else
            row.xor[#row.xor + 1] = { f = f, failed = true }
        end
    end
    out.rows[#out.rows + 1] = row
end

-- Salt independence: is a false positive under one salt a false positive under the next? (persistence attack check)
do
    local n, Pb = 180, 5
    local hk = mkItems(n)
    local M = 2 ^ Pb
    local hits, S = {}, 64
    for s = 1, S do
        local body = P.GcsBuild(hk, 100000 + s * 31, Pb, M)
        local set, F = P.GcsDecode(body, n, Pb, M)
        local k1, k2 = P.SaltKeys(100000 + s * 31)
        for i = 1, NQ do if P.GcsHas(set, F, nonHk[i], k1, k2) then hits[i] = (hits[i] or 0) + 1 end end
    end
    local hist, tot = {}, 0
    for i = 1, NQ do local h = hits[i] or 0; hist[h] = (hist[h] or 0) + 1; tot = tot + h end
    local maxH = 0
    for h in pairs(hist) do if h > maxH then maxH = h end end
    local p = tot / (NQ * S)
    -- binomial expectation of the number of queries that are FP in >= 4 of 64 salts
    local function binomTail(k0)
        local s = 0
        for k = k0, S do
            local c = 1
            for j = 1, k do c = c * (S - k + j) / j end
            s = s + c * p ^ k * (1 - p) ^ (S - k)
        end
        return s
    end
    out.saltIndependence = { n = n, P = Pb, salts = S, meanFp = p, maxHitsOneQuery = maxH,
        queriesFpIn4plus = 0, expectedFpIn4plus = NQ * binomTail(4) }
    for h, c in pairs(hist) do if h >= 4 then out.saltIndependence.queriesFpIn4plus = out.saltIndependence.queriesFpIn4plus + c end end
end

-- crude JSON
local function enc(v)
    local t = type(v)
    if t == "table" then
        if #v > 0 then local o = {} for i = 1, #v do o[i] = enc(v[i]) end return "[" .. table.concat(o, ",") .. "]" end
        local o = {} for k, x in pairs(v) do o[#o + 1] = '"' .. tostring(k) .. '":' .. enc(x) end return "{" .. table.concat(o, ",") .. "}"
    elseif t == "number" then return string.format("%.6g", v)
    elseif t == "boolean" then return tostring(v)
    else return '"' .. tostring(v) .. '"' end
end
return enc(out)
