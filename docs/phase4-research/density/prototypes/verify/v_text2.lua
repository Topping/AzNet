local M = assert(AzText.Load(AzTextModels[1]))
local char, rep = string.char, string.rep
math.randomseed(5)
local function rnd(len, lo, hi) local t = {} for i = 1, len do t[i] = char(math.random(lo, hi)) end return table.concat(t) end
local o0 = M.o0
local minF, minS = 1e18, nil
for i = 1, o0.n do local f = o0.cum[i + 1] - o0.cum[i]; local s = o0.syms:byte(i); if s >= 2 and f < minF then minF = f; minS = s end end
local res = {}
local function r(name, t, b)
  local e = AzText.Encode(M, {1, t, 2, b})
  local t0 = os.clock(); for _ = 1, 20 do AzText.Decode(M, e, {1, 2}, {120, 900}) end
  local ms = (os.clock() - t0) * 1000 / 20
  local t1 = os.clock(); for _ = 1, 20 do AzText.Encode(M, {1, t, 2, b}) end
  local ems = (os.clock() - t1) * 1000 / 20
  res[#res + 1] = ("%s in=%d out=%d ratio=%.3f dec=%.2fms enc=%.2fms"):format(name, #t + #b, #e, #e / (#t + #b), ms, ems)
end
r("rnd2-255", rnd(120, 2, 255), rnd(900, 2, 255))
r("rarest(" .. minS .. ",f=" .. minF .. ")", rep(char(minS), 120), rep(char(minS), 900))
r("rndHigh", rnd(120, 128, 255), rnd(900, 128, 255))
r("aaaa", rep("a", 120), rep("a", 900))
return table.concat(res, "\n")
