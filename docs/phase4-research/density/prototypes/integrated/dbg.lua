local A, W2 = AzNet, AzNet.Wire2
local enc = { scope = "N1", digest = "ABCDEFGH", holdKey = true, sketch = true, count = 5, bSum = {1,2,3,4,5,6,7,8}, bCnt = {1,2,3,4,5,6,7,8} }
local c = W2.EncodeBeacon(enc)
local f = W2.Mask(c)
local e, err = W2.DecodeFrame(f, { now = 1 })
local t = { "len " .. #c, "err " .. tostring(err), "n " .. #e }
for _, x in ipairs(e) do t[#t+1] = x.t end
local hks = {}
for i = 1, 3 do hks[i] = A.Crypto.SHA256Raw("k" .. i):sub(1, 8) end
local s = W2.EncodeSummary({ kind = "A", shardBits = 0, shardIdx = 0, digest = "12345678", salt = 1, shardSum = 1, shardCnt = 1, hks = hks, P = 12 })
local e2, err2 = W2.DecodeFrame(W2.Mask(s), { now = 1 })
t[#t+1] = "S err " .. tostring(err2) .. " " .. (e2[1] and e2[1].t or "none")
return table.concat(t, " | ")
