-- Beacon v2 round trip + CPU, sketch cell-width Monte Carlo, id-list codecs, framing codecs.
-- Run: node run.js bench_misc.lua --crypto
local P = require("proto")
local C = AzNet and AzNet.Crypto
local floor, char, byte = math.floor, string.char, string.byte
math.randomseed(777)
local function rbytes(n) local t = {} for i = 1, n do t[i] = char(math.random(0, 255)) end return table.concat(t) end
local function clockMs(fn, reps) local t0 = os.clock(); for _ = 1, reps do fn() end; return (os.clock() - t0) * 1000 / reps end
local MOD = 65521
local out = { runtime = _VERSION }

-- ---------------------------------------------------------------- beacon: build a store like Store.digestAdd does
local function store(n)
    local dg, bSum, bCnt = { 0, 0, 0, 0 }, { 0, 0, 0, 0, 0, 0, 0, 0 }, { 0, 0, 0, 0, 0, 0, 0, 0 }
    local items = {}
    for i = 1, n do
        local h = rbytes(9)
        local b1, b2, b3, b4, b5, b6, b7, b8, b9 = byte(h, 1, 9)
        local w1, w2, w3, w4 = b1 * 256 + b2, b3 * 256 + b4, b5 * 256 + b6, b7 * 256 + b8
        dg[1], dg[2], dg[3], dg[4] = (dg[1] + w1) % MOD, (dg[2] + w2) % MOD, (dg[3] + w3) % MOD, (dg[4] + w4) % MOD
        local b = b9 % 8 + 1
        local bw = (w1 + w2 * 3 + w3 * 7 + w4 * 11) % MOD
        bSum[b] = (bSum[b] + bw) % MOD
        bCnt[b] = bCnt[b] + 1
        items[i] = { b = b, bw = bw }
    end
    return { dg = dg, bSum = bSum, bCnt = bCnt, count = n, items = items }
end
do
    local st = store(1234)
    local pub = rbytes(24)
    local t = { ver = 1, ruleIdx = 1, region = 3, dg = st.dg, count = st.count, bSum = st.bSum, bCnt = st.bCnt, pub = pub, sketch = true }
    local full = P.BeaconEncode(t)
    local d = P.BeaconDecode(full)
    local ok = d and d.count == st.count and d.pub == pub
    for b = 1, 8 do ok = ok and d.bSum[b] == st.bSum[b] and d.bCnt[b] == st.bCnt[b] % 16 end
    t.pub = nil
    local nopub = P.BeaconEncode(t)
    t.sketch = false
    local short = P.BeaconEncode(t)
    out.beacon = { fullBytes = #full, noPubBytes = #nopub, shortBytes = #short, roundTripOk = ok and true or false,
        bucket8DerivedOk = d.bSum[8] == st.bSum[8],
        encodeUs = clockMs(function() P.BeaconEncode({ ver = 1, ruleIdx = 1, region = 3, dg = st.dg, count = st.count, bSum = st.bSum, bCnt = st.bCnt, pub = pub, sketch = true }) end, 2000) * 1000,
        decodeUs = clockMs(function() P.BeaconDecode(full) end, 2000) * 1000 }
    -- today's v1 beacon build cost for comparison (concat of B64/hex/escape-like work): EncodeInt + string building
    if AzNet.EncodeInt then
        out.beacon.v1EncodeIntUs = clockMs(function() AzNet.EncodeInt(1790000000) end, 2000) * 1000
    end
end

-- ---------------------------------------------------------------- sketch: false-match rates of the peel decoder
-- one-item cell: P(some other local item in the bucket has the same bucketWord); two-item cell: P(a wrong pair
-- sums to the cell delta) - the first pair found is taken, then the 64-bit digest check rejects a wrong pick.
local function cellTrial(nb, bitsSum, trials)
    local M = 2 ^ bitsSum
    local one, two = 0, 0
    for _ = 1, trials do
        local seen = {}
        local vals = {}
        for i = 1, nb do vals[i] = math.random(0, M - 1) end
        -- one-item: target = vals[1]; collision if another equals it
        for i = 2, nb do if vals[i] == vals[1] then one = one + 1; break end end
        -- two-item: target = vals[1] + vals[2]; scan like Store: first pair (i<j) whose sum matches
        local i1 = math.random(1, nb); local i2 = math.random(1, nb - 1); if i2 >= i1 then i2 = i2 + 1 end
        local ds = (vals[i1] + vals[i2]) % M
        local p1, p2
        for i = 1, nb do
            local want = (ds - vals[i]) % M
            if seen[want] then p1, p2 = seen[want], i; break end
            seen[vals[i]] = i
        end
        if not ((p1 == i1 and p2 == i2) or (p1 == i2 and p2 == i1)) then two = two + 1 end
    end
    return one / trials, two / trials
end
out.sketch = {}
for _, nb in ipairs({ 12, 40, 100, 188 }) do               -- bucket populations: n = 100, 320, 800, 1500
    for _, bits in ipairs({ 12, 16, 20, 24 }) do
        local o1, o2 = cellTrial(nb, bits, nb >= 100 and 3000 or 6000)
        out.sketch[#out.sketch + 1] = { nb = nb, bits = bits, oneItemFalse = o1, twoItemWrongFirstPair = o2 }
    end
end

-- ---------------------------------------------------------------- id lists
out.ids = {}
for _, k in ipairs({ 1, 10, 50, 180, 1500 }) do
    local pre = {}
    for i = 1, k do pre[i] = math.random(0, 2 ^ 31 - 1) * 2 + math.random(0, 1) end   -- 32-bit prefixes
    local best, bestP, bestBody = nil, nil, nil
    for Pb = 0, 31 do
        local body = P.IdListEncode(pre, 32, Pb)
        if body and (not best or #body < best) then best, bestP, bestBody = #body, Pb, body end
    end
    local dec = P.IdListDecode(bestBody, k, bestP)
    local s = {} for i = 1, k do s[i] = pre[i] end
    table.sort(s)
    local ok = true
    for i = 1, k do ok = ok and dec[i] == s[i] end
    local encMs = clockMs(function() P.IdListEncode(pre, 32, bestP) end, k >= 500 and 5 or 50)
    local decMs = clockMs(function() P.IdListDecode(bestBody, k, bestP) end, k >= 500 and 5 or 50)
    out.ids[#out.ids + 1] = { k = k, todayB64 = 13 * k, raw9 = 9 * k, prefix4 = 4 * k, riceBytes = best, riceP = bestP,
        bytesPerId = best / k, roundTripOk = ok, encodeMs = encMs, decodeMs = decMs,
        log2Bound = (32 * k - (function() local l = 0 for i = 2, k do l = l + math.log(i) / math.log(2) end return l end)()) / 8 }
end

-- ---------------------------------------------------------------- framing
do
    local v1, v2 = rbytes(98), rbytes(98)
    local m = P.PackM({ v1, v2 })
    local parts = P.UnpackM(m)
    local payload = rbytes(769)
    local cs = P.SplitC(payload, 4321)
    local back = {}
    for i = 1, #cs do local id, ii, tot, sl = P.ParseC(cs[i]); back[ii] = sl; assert(id == 4321 and tot == #cs) end
    out.framing = { mVV_v2 = #m, mVV_today = 1 + 2 * (4 + 98), unpackOk = parts and parts[1] == v1 and parts[2] == v2,
        post769_chunks_v2 = #cs, post769_frames_v2 = (function() local t = 0 for i = 1, #cs do t = t + #cs[i] end return t end)(),
        post769_chunks_today = 4, post769_frames_today = 809, reassemblyOk = table.concat(back) == payload,
        packUs = clockMs(function() P.PackM({ v1, v2 }) end, 5000) * 1000,
        unpackUs = clockMs(function() P.UnpackM(m) end, 5000) * 1000,
        splitUs = clockMs(function() P.SplitC(payload, 4321) end, 2000) * 1000 }
    -- today's M parse (Wire.ReceiveFrame loop) for comparison
    local today = "M\t98:" .. v1 .. "\t98:" .. v2
    out.framing.todayParseUs = clockMs(function()
        local pos, n = 2, #today
        while pos <= n do
            if today:sub(pos, pos) ~= "\t" then break end
            local colon = today:find(":", pos + 1, true)
            local len = tonumber(today:sub(pos + 1, colon - 1))
            local part = today:sub(colon + 1, colon + len)
            pos = colon + len + 1
        end
    end, 5000) * 1000
end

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
