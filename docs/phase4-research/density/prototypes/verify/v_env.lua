local A,E2,C,C3=AzNet,AzNet.Env2,AzNet.Crypto,AzNet.Crypto3
local I=C.__int
local out={}
-- (a) mask: raw of 249 bytes holding all 128 high values + low bytes
local t={} for b=128,255 do t[#t+1]=string.char(b) end
for i=1,121 do t[#t+1]=string.char((i%126)+1) end
local raw=table.concat(t)
local f=E2.Mask(raw)
out[#out+1]=("mask adversarial: raw=%d frame=%d first=%d k=%d nul=%s roundtrip=%s"):format(#raw,#f,f:byte(1),f:byte(2),tostring(f:find("\0",1,true)~=nil),tostring(E2.Unmask(f)==raw))
math.randomseed(1); local worst=0
for trial=1,20000 do local seen={} local c=0 for i=1,249 do local b=math.random(0,255); if b>=128 and not seen[b] then seen[b]=true; c=c+1 end end if c>worst then worst=c end end
out[#out+1]="random 249B: max distinct high values in 20000 trials = "..worst
local function xor8(a, b)
  local r, p = 0, 1
  for _ = 1, 8 do
    local x, y = a % 2, b % 2
    if x ~= y then r = r + p end
    a, b, p = (a - x) / 2, (b - y) / 2, p * 2
  end
  return r
end
local bad=0 for k=1,255 do for b=0,255 do if b~=k and xor8(b, k)==0 then bad=bad+1 end end end
out[#out+1]="xor-nul cases with b~=k: "..bad
-- (b) related-key malleability with real crypto
local priv,pub,kid=C.GenerateKeyPair("Alice")
local privRaw,pubRaw=A.B64Decode(priv),A.B64Decode(pub)
local canon="AzNet-Env-v3\nN1Vabc"..string.rep("x",20)
local Rb,e8,s=C3.Sign(privRaw,canon)
local Y=C3.Recover(Rb,canon,s)
out[#out+1]="recover==pub: "..tostring(Y==pubRaw)
local function q8(x) return I.bytes16ToQ(string.rep("\0",8)..x) end
local five={5,0,0,0,0,0,0,0}
local s2=I.qToBytes16(I.subModQ(I.bytes16ToQ(s), I.mulModQ(q8(e8),five)))
local Y2=C3.Recover(Rb,canon,s2)
local expect=I.limbs8ToBytes24(I.mulModP(I.bytes24ToLimbs8(pubRaw), I.powG(five)))
out[#out+1]="related-key variant valid: "..tostring(Y2~=nil and Y2==expect).." differentKid: "..tostring(Y2 and C.KeyId(A.B64Encode(Y2))~=kid)
local okE=C3.VerifyE(Y2,canon,e8,s2)
out[#out+1]="related-key variant passes e-form under Y': "..tostring(okE)
local Rr=I.limbs8ToBytes24(I.powG({1234,5,0,0,0,0,0,0}))
local Yr=C3.Recover(Rr,canon,string.rep("\7",16))
out[#out+1]="random (R=g^r,s) recovers valid key: "..tostring(Yr~=nil)
local it1={kind="P",app="abc",ts=1700000000,author="Alice",board="g",title="t",body="b",tags="",nonce=7}
local it2={kind="P",app="abc",ts=1700000000,author="Alice",board="g",title="t",body="b",tags="",ext="N\0\0\0\7"}
out[#out+1]="canon(nonce=7)==canon(ext='N'..u32(7)): "..tostring(E2.Canon(it1)==E2.Canon(it2))
return table.concat(out,"\n")
