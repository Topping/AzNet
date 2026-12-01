-------------------------------------------------------------------------------
--  v3 signature prototype: short (64-bit) Schnorr challenge over a keyless hash, so ONE signature can travel as
--    e-form (e8 || s16 = 24 B, needs the key from elsewhere in the frame) or
--    R-form (R24 || s16 = 40 B, the verifier recovers the key: no pub on the wire).
--  Same group as Crypto.lua (189-bit p, 128-bit q); uses Crypto.lua's own limb arithmetic through C.__int, which
--  host.js appends to a COPY of Crypto.lua (the snapshot file is not modified). Lua 5.1-compatible.
--
--    k  = H("AzNet-Nonce-v3:" .. x .. canon) mod (q-1) + 1     R = g^k
--    e  = first 8 bytes of H("AzNet-Sig-v3:" .. R .. canon)    (an integer < 2^64 < q)
--    s  = k - x*e mod q
--  e-form verify:  R' = g^s * Y^e ; accept iff e == H8(R' .. canon)            (64-bit exponent on Y)
--  R-form recover: Y  = (R * g^(q-s))^(e^-1 mod q) ; then ValidatePubKey(Y)   (128-bit exponent + one inverse)
-------------------------------------------------------------------------------
local A = AzNet
local C = A.Crypto
local I = C.__int
local C3 = {}
A.Crypto3 = C3
local sub, rep, char, byte = string.sub, string.rep, string.char, string.byte
local floor = math.floor
local B16 = 65536.0

local ZERO8 = rep("\0", 8)
local function q8(raw8) return I.bytes16ToQ(ZERO8 .. raw8) end
local function zeroQ() return { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 } end

-- exponent q-2 as a bit list (MSB first) for Fermat inversion mod q
local QM2 = nil
local function qm2Bits()
    if QM2 then return QM2 end
    local raw = I.qToBytes16(I.subModQ(zeroQ(), { 2.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }))   -- q - 2
    QM2 = {}
    for i = 1, 16 do
        local b = byte(raw, i)
        for j = 7, 0, -1 do QM2[#QM2 + 1] = floor(b / 2 ^ j) % 2 end
    end
    while QM2[1] == 0 do table.remove(QM2, 1) end
    return QM2
end
local function invQ(a)
    local bits = qm2Bits()
    local res = { a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8] }
    for i = 2, #bits do
        res = I.mulModQ(res, res)
        if bits[i] == 1 then res = I.mulModQ(res, a) end
    end
    return res
end
C3._invQ = invQ

-- Binary extended Euclid modulo q on 8 x 16-bit little-endian limbs (doubles only; Lua 5.1-safe). ~10x faster
-- than Fermat with mulModQ for the 64-bit challenges used here.
local function isEven(a) return a[1] % 2 == 0 end
local function isOneL(a) if a[1] ~= 1 then return false end; for i = 2, 8 do if a[i] ~= 0 then return false end end; return true end
local function half(a)          -- a / 2, a has up to 9 limbs
    local n = #a
    for i = 1, n do
        local v = a[i]
        local lo = v % 2
        a[i] = (v - lo) / 2
        if i > 1 and lo == 1 then a[i - 1] = a[i - 1] + 32768 end
    end
end
local function addQ(a)          -- a + q (into 9 limbs)
    local c = 0
    for i = 1, 8 do
        local v = a[i] + I.Q[i] + c
        if v >= B16 then a[i] = v - B16; c = 1 else a[i] = v; c = 0 end
    end
    a[9] = (a[9] or 0) + c
end
local function geq(a, b) for i = 8, 1, -1 do if a[i] ~= b[i] then return a[i] > b[i] end end; return true end
local function subIn(a, b)      -- a = a - b, a >= b
    local br = 0
    for i = 1, 8 do
        local v = a[i] - b[i] - br
        if v < 0 then a[i] = v + B16; br = 1 else a[i] = v; br = 0 end
    end
end
local function subModIn(a, b)   -- a = a - b mod q
    if not geq(a, b) then addQ(a); a[9] = nil end
    -- a may exceed 2^128 only transiently inside addQ; after the add a < 2q < 2^129, and a - b < q fits 8 limbs
    local br = 0
    for i = 1, 8 do
        local v = a[i] - b[i] - br
        if v < 0 then a[i] = v + B16; br = 1 else a[i] = v; br = 0 end
    end
end
local function invQeea(e)
    local u = { e[1], e[2], e[3], e[4], e[5], e[6], e[7], e[8] }
    local v = { I.Q[1], I.Q[2], I.Q[3], I.Q[4], I.Q[5], I.Q[6], I.Q[7], I.Q[8] }
    local x1 = { 1, 0, 0, 0, 0, 0, 0, 0 }
    local x2 = { 0, 0, 0, 0, 0, 0, 0, 0 }
    for _ = 1, 600 do
        if isOneL(u) then return x1 end
        if isOneL(v) then return x2 end
        while isEven(u) do
            half(u)
            if isEven(x1) then half(x1) else addQ(x1); half(x1); x1[9] = nil end
        end
        while isEven(v) do
            half(v)
            if isEven(x2) then half(x2) else addQ(x2); half(x2); x2[9] = nil end
        end
        if geq(u, v) then subIn(u, v); subModIn(x1, x2) else subIn(v, u); subModIn(x2, x1) end
    end
    return nil
end
C3._invQeea = invQeea

function C3.Sign(privRaw, canon)
    local x = I.bytes16ToQ(privRaw)
    local kDigest = C.SHA256Raw("AzNet-Nonce-v3:" .. privRaw .. canon)
    local k = I.hashModQ(kDigest, I.Q_MINUS_1, I.Q_HI)
    local carry = 1.0
    for i = 1, 8 do
        local v = k[i] + carry
        k[i] = v % B16
        carry = floor(v / B16) * 1.0
    end
    local Rb = I.limbs8ToBytes24(I.powG(k))
    local e8 = sub(C.SHA256Raw("AzNet-Sig-v3:" .. Rb .. canon), 1, 8)
    local s = I.subModQ(k, I.mulModQ(x, q8(e8)))
    return Rb, e8, I.qToBytes16(s)
end

-- e-form: returns true and R (24 raw) so a relay can re-emit the R-form without new work
function C3.VerifyE(Yraw, canon, e8, sRaw)
    local s = I.bytes16ToQ(sRaw)
    if I.cmpQ(s, I.Q) >= 0 then return false end
    if not C.ValidatePubKey(A.B64Encode(Yraw)) then return false end      -- cached per key, as today
    local Y = I.bytes24ToLimbs8(Yraw)
    local Rp = I.mulModP(I.powG(s), I.powY(Y, q8(e8)))
    local Rb = I.limbs8ToBytes24(Rp)
    return sub(C.SHA256Raw("AzNet-Sig-v3:" .. Rb .. canon), 1, 8) == e8, Rb
end

-- R-form: returns the recovered key Y (24 raw) and e8, or nil. Anyone can "recover" SOME key from any (R, s): what makes
-- it a signature is that the recovered key is the one pinned / trusted for this author (the trust step, unchanged).
function C3.Recover(Rb, canon, sRaw, skipValidate)
    local R = I.bytes24ToLimbs8(Rb)
    if I.isZero8(R) or I.isOne8(R) or I.cmp8(R, I.P_MINUS_1) >= 0 then return nil end
    local s = I.bytes16ToQ(sRaw)
    if I.cmpQ(s, I.Q) >= 0 then return nil end
    local e8 = sub(C.SHA256Raw("AzNet-Sig-v3:" .. Rb .. canon), 1, 8)
    local e = q8(e8)
    if I.isZeroQ(e) then return nil end
    local base = I.mulModP(R, I.powG(I.subModQ(zeroQ(), s)))
    local einv = invQeea(e)
    if not einv then return nil end
    local Y = I.limbs8ToBytes24(I.powY(base, einv))
    if not skipValidate and not C.ValidatePubKey(A.B64Encode(Y)) then return nil end
    return Y, e8
end

-- PoW folded into ts: the author walks ts back until H("AzNet-PoW-v3:" .. kid .. canon(ts)) has `bits` leading zeros.
-- Verifier cost: one SHA-256, as today. Returns ts, or nil (then the explicit nonce form is used).
function C3.PowOk(kid, canon, bits)
    local h = C.SHA256Raw("AzNet-PoW-v3:" .. kid .. canon)
    local b = byte(h, 1)
    return floor(b / 2 ^ (8 - bits)) == 0
end

return C3
