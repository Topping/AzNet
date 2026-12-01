local M = assert(AzText.Load(AzTextModels[1]))
local out = {}
local char, byte, rep = string.char, string.byte, string.rep
-- o0 completeness + max tot
local o0 = M.o0
local missing = {}
for b = 2, 255 do if not o0.syms:find(char(b), 1, true) then missing[#missing + 1] = b end end
local maxTot = o0.tot
for k = 1, M.K do for key in pairs(M.raw[k]) do local c = AzText.GetCtx(M, k, key); if c.tot > maxTot then maxTot = c.tot end end end
out[#out + 1] = ("o0 n=%d missing(2..255)=%d maxTot=%d (B3=%d)"):format(o0.n, #missing, maxTot, 255 ^ 3)
local fails, nulOut, worstRatio, worstName, worstMs, n = 0, 0, 0, "", 0, 0
local function test(name, title, body)
    n = n + 1
    local e, err = AzText.Encode(M, { 1, title, 2, body })
    if not e then fails = fails + 1; out[#out + 1] = "encode nil: " .. name .. " " .. tostring(err); return end
    if e:find("\0", 1, true) then nulOut = nulOut + 1 end
    local t0 = os.clock()
    local d = AzText.Decode(M, e, { 1, 2 }, { 120, 900 })
    local ms = (os.clock() - t0) * 1000
    if ms > worstMs then worstMs = ms end
    if not d or d[1] ~= title or d[2] ~= body then fails = fails + 1; out[#out + 1] = "ROUNDTRIP FAIL: " .. name end
    local ratio = #e / math.max(1, #title + #body)
    if ratio > worstRatio then worstRatio = ratio; worstName = name end
end
math.randomseed(99)
local function rnd(len, lo, hi) local t = {} for i = 1, len do t[i] = char(math.random(lo, hi)) end return table.concat(t) end
for b = 2, 255 do test("rep" .. b, rep(char(b), 120), rep(char(b), 900)) end
for i = 1, 200 do test("rnd2-255#" .. i, rnd(120, 2, 255), rnd(900, 2, 255)) end
for i = 1, 100 do test("rndHigh#" .. i, rnd(120, 128, 255), rnd(900, 128, 255)) end
test("empty", "", "")
test("emptyTitle", "", "x")
test("emoji", rep("\240\159\152\128", 30), rep("\240\159\152\128", 225))
test("overlong/lone", rep("\192\128\128\255\254", 24), rep("\237\160\128\191", 225))
test("cjk", rep("\228\189\160\229\165\189", 20), rep("\228\189\160\229\165\189", 150))
test("aaaa", rep("a", 120), rep("a", 900))
test("ws", rep(" ", 120), rep("\n", 900))
-- rarest o0 symbol repeated
local minF, minS = 1e18, nil
for i = 1, o0.n do local f = o0.cum[i + 1] - o0.cum[i]; local s = byte(o0.syms, i); if s >= 2 and f < minF then minF = f; minS = s end end
test("rarest", rep(char(minS), 120), rep(char(minS), 900))
out[#out + 1] = ("tests=%d fails=%d nulOutputs=%d worstRatio=%.3f (%s) worstDecodeMs=%.2f"):format(n, fails, nulOut, worstRatio, worstName, worstMs)
-- byte 0x01 (allowed in a signed bodyWire, not by SanitizeText): encoder result
local e1, err1 = AzText.Encode(M, { 1, "a\1b", 2, "" })
out[#out + 1] = "encode with 0x01: " .. tostring(e1) .. " / " .. tostring(err1)
-- garbage decode: crash / time bound (bytes 0..255, as raw after unmask may hold any value)
local crashes, maxG, nilRes, maxOut = 0, 0, 0, 0
for i = 1, 3000 do
    local g = rnd(math.random(0, 240), 0, 255)
    local t0 = os.clock()
    local ok, d = pcall(AzText.Decode, M, g, { 1, 2 }, { 120, 900 })
    local ms = (os.clock() - t0) * 1000
    if ms > maxG then maxG = ms end
    if not ok then crashes = crashes + 1; if crashes <= 2 then out[#out + 1] = "decode error: " .. tostring(d) end
    elseif not d then nilRes = nilRes + 1
    else local L = #d[1] + #d[2]; if L > maxOut then maxOut = L end end
end
out[#out + 1] = ("garbage decode: 3000 inputs, luaErrors=%d nil=%d maxMs=%.2f maxOutBytes=%d"):format(crashes, nilRes, maxG, maxOut)
-- short input that decodes to long output (amplification)
local best, bestIn = 0, 0
for i = 1, 3000 do local g = rnd(math.random(1, 8), 1, 255); local ok, d = pcall(AzText.Decode, M, g, { 1, 2 }, { 120, 900 }); if ok and d then local L = #d[1] + #d[2]; if L > best then best = L; bestIn = #g end end end
out[#out + 1] = ("amplification: best %d output bytes from %s input bytes"):format(best, tostring(bestIn))
return table.concat(out, "\n")
