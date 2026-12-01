local P = require("proto")
local char = string.char
math.randomseed(31337)
local function rb(n) local t = {} for i = 1, n do t[i] = char(math.random(0, 255)) end return table.concat(t) end
local out = {}
local NQ = 20000
local q = {} for i = 1, NQ do q[i] = rb(9) end
for _, Pb in ipairs({ 5, 6, 7 }) do
  local row = {}
  for _, n in ipairs({ 1, 2, 5, 20, 85, 180, 255, 500, 1000, 1500 }) do
    local fpSum, trials = 0, 0
    local reps = n < 50 and 40 or (n < 500 and 8 or 3)
    for rep = 1, reps do
      local hk = {} for i = 1, n do hk[i] = rb(9) end
      local salt = math.random(0, 262143)
      local body = P.GcsBuild(hk, salt, Pb, 2 ^ Pb)
      local set, F = P.GcsDecode(body, n, Pb, 2 ^ Pb)
      local k1, k2 = P.SaltKeys(salt)
      for i = 1, n do assert(P.GcsHas(set, F, hk[i], k1, k2), "false negative n=" .. n) end
      local fp = 0
      for i = 1, NQ / 4 do if P.GcsHas(set, F, q[(rep * 997 + i) % NQ + 1], k1, k2) then fp = fp + 1 end end
      fpSum = fpSum + fp; trials = trials + NQ / 4
    end
    row[#row + 1] = ("n=%d fp=%.4f"):format(n, fpSum / trials)
  end
  out[#out + 1] = ("P=%d (1/M=%.4f): "):format(Pb, 1 / 2 ^ Pb) .. table.concat(row, " ")
end
-- edges
local k1, k2 = P.SaltKeys(7)
local b0 = P.GcsBuild({}, 7, 6, 64); local s0, F0 = P.GcsDecode(b0, 0, 6, 64)
out[#out + 1] = ("n=0: body=%d set=%s F=%s has=%s"):format(#b0, tostring(s0 ~= nil), tostring(F0), tostring(P.GcsHas(s0, F0, rb(9), k1, k2)))
local one = rb(9)
local b1 = P.GcsBuild({ one }, 7, 6, 64); local s1, F1 = P.GcsDecode(b1, 1, 6, 64)
out[#out + 1] = ("n=1: body=%d has=%s"):format(#b1, tostring(P.GcsHas(s1, F1, one, k1, k2)))
local same = {} for i = 1, 255 do same[i] = one end
local bs = P.GcsBuild(same, 7, 6, 64); local ss, Fs = P.GcsDecode(bs, 255, 6, 64)
out[#out + 1] = ("255 identical keys: body=%d decodeOk=%s has=%s"):format(#bs, tostring(ss ~= nil), tostring(ss and P.GcsHas(ss, Fs, one, k1, k2)))
-- header n larger than encoded: decode must fail cleanly
local sx = P.GcsDecode(b1, 255, 6, 64)
out[#out + 1] = "n=255 claimed over a 1-key body: " .. tostring(sx)
-- malformed: all-ones body (max unary)
local ok, sm = pcall(P.GcsDecode, string.rep("\255", 250), 255, 6, 64)
out[#out + 1] = "all-0xFF body: ok=" .. tostring(ok) .. " set=" .. tostring(sm)
-- huge P (13) with n=1500: product exceeds 2^53?
out[#out + 1] = ("max product x*F at P=13,n=1500: %.3g (2^53=%.3g)"):format((2 ^ 32) * 1500 * 8192, 2 ^ 53)
return table.concat(out, "\n")
