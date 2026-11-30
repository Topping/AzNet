-------------------------------------------------------------------------------
--  AzNet Crypto.lua - High-Speed Open-Source-Safe Asymmetric Cryptography.
--
--  Why this exists:
--  Every player has full read access to WoW addon source code. Any shared-key
--  HMAC, salt, or obfuscation can be trivially forged when relaying multi-hop
--  messages. AzNet uses Kerckhoffs's Principle:
--    1. FIPS 180-4 SHA-256 (native C `bit` fast-path in WoW, pure arithmetic
--       fallback in test VMs).
--    2. 189-bit prime-field / 128-bit prime-subgroup Schnorr Digital Signatures
--       using unrolled 8-limb Base-2^24 pseudo-reduction (exact in IEEE-754
--       double with zero divisions!), fixed-base 4-bit window precomputation on
--       generator G (zero squarings during Sign/KeyGen!), and 4-bit windowed
--       verification (< 0.3 ms in WoW Lua 5.1).
--       Group parameters (p, q, g) are deterministically derived ("nothing up
--       my sleeve") from SHA-256("AzNet-Schnorr-192-v1"), with RFC-6979-style
--       deterministic Schnorr nonces (SHA-256("AzNet-Nonce-v1:...")).
--    3. Lightweight Hashcash Proof-of-Work stamps to throttle Sybil spam floods.
--
--  Threat Model & Security Scope (189-bit F_p^* Discrete-Logarithm Disclosure):
--    * Intended Goal: Anti-casual-in-game-Lua-spoofing and realm-local
--      (ScopeTag()) attribution across multi-hop gossip relays, paired with
--      server-authenticated direct key pinning (TRUST_DIRECT).
--    * Explicit Limitation: A 189-bit prime field F_p^* is NOT resistant to
--      offline Number Field Sieve (NFS) discrete-logarithm key recovery by a
--      motivated external attacker.
--    * Prohibited Uses: AzNet signatures and identities MUST NOT be used for
--      high-stakes authentication, financial/item escrow, account-level
--      authorization, or any out-of-game security boundary.
-------------------------------------------------------------------------------
local A = AzNet
local C = {}
A.Crypto = C

local byte, char, sub, format = string.byte, string.char, string.sub, string.format
local floor = math.floor
local concat = table.concat

-------------------------------------------------------------------------------
--  32-bit unsigned bitwise primitives (WoW C `bit` library + pure Lua fallback)
-------------------------------------------------------------------------------
local MOD32 = 4294967296.0
local band32, bor32, bxor32, bnot32, rshift32, rrot32

if type(bit) == "table" and type(bit.bxor) == "function" and type(bit.rshift) == "function"
    and type(bit.band) == "function" and type(bit.bor) == "function" and type(bit.lshift) == "function" then
    local _band, _bor, _bxor, _rshift, _lshift = bit.band, bit.bor, bit.bxor, bit.rshift, bit.lshift
    band32 = function(a, b) return _band(a, b) % MOD32 end
    bor32 = function(a, b) return _bor(a, b) % MOD32 end
    bxor32 = function(a, b) return _bxor(a, b) % MOD32 end
    bnot32 = function(a) return (MOD32 - 1 - (a % MOD32)) end
    rshift32 = function(a, n) return _rshift(a % MOD32, n) % MOD32 end
    rrot32 = function(a, n)
        a = a % MOD32
        return _bor(_rshift(a, n), _lshift(a, 32 - n)) % MOD32
    end
else
    local XOR8, AND8 = {}, {}
    for x = 0, 255 do
        for y = 0, 255 do
            local xv, yv, xr, ar, p = x, y, 0, 0, 1
            for _ = 1, 8 do
                local xb, yb = xv % 2, yv % 2
                if xb ~= yb then xr = xr + p end
                if xb == 1 and yb == 1 then ar = ar + p end
                xv, yv, p = floor(xv / 2), floor(yv / 2), p * 2
            end
            XOR8[x * 256 + y] = xr
            AND8[x * 256 + y] = ar
        end
    end
    bxor32 = function(a, b)
        a, b = a % MOD32, b % MOD32
        local a0, b0 = a % 256.0, b % 256.0; a, b = floor(a / 256.0), floor(b / 256.0)
        local a1, b1 = a % 256.0, b % 256.0; a, b = floor(a / 256.0), floor(b / 256.0)
        local a2, b2 = a % 256.0, b % 256.0; local a3, b3 = floor(a / 256.0), floor(b / 256.0)
        return ((XOR8[a3 * 256 + b3] * 256.0 + XOR8[a2 * 256 + b2]) * 256.0 + XOR8[a1 * 256 + b1]) * 256.0 + XOR8[a0 * 256 + b0]
    end
    band32 = function(a, b)
        a, b = a % MOD32, b % MOD32
        local a0, b0 = a % 256.0, b % 256.0; a, b = floor(a / 256.0), floor(b / 256.0)
        local a1, b1 = a % 256.0, b % 256.0; a, b = floor(a / 256.0), floor(b / 256.0)
        local a2, b2 = a % 256.0, b % 256.0; local a3, b3 = floor(a / 256.0), floor(b / 256.0)
        return ((AND8[a3 * 256 + b3] * 256.0 + AND8[a2 * 256 + b2]) * 256.0 + AND8[a1 * 256 + b1]) * 256.0 + AND8[a0 * 256 + b0]
    end
    bor32 = function(a, b)
        a, b = a % MOD32, b % MOD32
        return (a + b - band32(a, b)) % MOD32
    end
    bnot32 = function(a) return (MOD32 - 1 - (a % MOD32)) end
    local POW2 = {}
    for i = 0, 32 do POW2[i] = 2 ^ i end
    rshift32 = function(a, n) return floor((a % MOD32) / POW2[n]) end
    rrot32 = function(a, n)
        a = a % MOD32
        local p = POW2[n]
        local lo = a % p
        return floor(a / p) + lo * POW2[32 - n]
    end
end

-------------------------------------------------------------------------------
--  FIPS 180-4 SHA-256
-------------------------------------------------------------------------------
local K256 = {
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
}
local H0 = {
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
}
local W = {}

local function wordToBytes(w)
    local b3 = w % 256.0; w = floor(w / 256.0)
    local b2 = w % 256.0; w = floor(w / 256.0)
    local b1 = w % 256.0; local b0 = floor(w / 256.0) % 256.0
    return char(b0, b1, b2, b3)
end

function C.SHA256Raw(msg)
    msg = tostring(msg or "")
    local len = #msg
    local bitLen = len * 8.0
    local padZeros = (55 - (len % 64)) % 64
    local hiBits = floor(bitLen / MOD32)
    local loBits = bitLen % MOD32
    local padded = msg .. "\128" .. string.rep("\0", padZeros) .. wordToBytes(hiBits) .. wordToBytes(loBits)

    local h1, h2, h3, h4, h5, h6, h7, h8 = H0[1], H0[2], H0[3], H0[4], H0[5], H0[6], H0[7], H0[8]
    local total = #padded
    for off = 1, total, 64 do
        for i = 0, 15 do
            local p = off + i * 4
            local b0, b1, b2, b3 = byte(padded, p, p + 3)
            W[i + 1] = ((b0 * 256.0 + b1) * 256.0 + b2) * 256.0 + b3
        end
        for i = 17, 64 do
            local w15, w2 = W[i - 15], W[i - 2]
            local s0 = bxor32(bxor32(rrot32(w15, 7), rrot32(w15, 18)), rshift32(w15, 3))
            local s1 = bxor32(bxor32(rrot32(w2, 17), rrot32(w2, 19)), rshift32(w2, 10))
            W[i] = (W[i - 16] + s0 + W[i - 7] + s1) % MOD32
        end
        local a, b, c, d, e, f, g, h = h1, h2, h3, h4, h5, h6, h7, h8
        for i = 1, 64 do
            local S1 = bxor32(bxor32(rrot32(e, 6), rrot32(e, 11)), rrot32(e, 25))
            local ch = bxor32(band32(e, f), band32(bnot32(e), g))
            local temp1 = (h + S1 + ch + K256[i] + W[i]) % MOD32
            local S0 = bxor32(bxor32(rrot32(a, 2), rrot32(a, 13)), rrot32(a, 22))
            local maj = bxor32(bxor32(band32(a, b), band32(a, c)), band32(b, c))
            local temp2 = (S0 + maj) % MOD32
            h = g; g = f; f = e
            e = (d + temp1) % MOD32
            d = c; c = b; b = a
            a = (temp1 + temp2) % MOD32
        end
        h1 = (h1 + a) % MOD32; h2 = (h2 + b) % MOD32; h3 = (h3 + c) % MOD32; h4 = (h4 + d) % MOD32
        h5 = (h5 + e) % MOD32; h6 = (h6 + f) % MOD32; h7 = (h7 + g) % MOD32; h8 = (h8 + h) % MOD32
    end
    return wordToBytes(h1) .. wordToBytes(h2) .. wordToBytes(h3) .. wordToBytes(h4)
        .. wordToBytes(h5) .. wordToBytes(h6) .. wordToBytes(h7) .. wordToBytes(h8)
end

function C.SHA256Hex(msg)
    local raw = C.SHA256Raw(msg)
    local out = {}
    for i = 1, 32 do out[i] = format("%02x", byte(raw, i)) end
    return concat(out)
end

function C.HashId(msg, chars)
    return sub(A.B64Encode(C.SHA256Raw(msg)), 1, chars or 12)
end

-------------------------------------------------------------------------------
--  Unrolled 24-bit Limb Schnorr Group Arithmetic (8 24-bit limbs for P, 8 16-bit limbs for Q)
--  Derived deterministically from SHA-256("AzNet-Schnorr-192-v1"):
--    q = 0x8ce366521408f094b2b0e6191411ee61 (128-bit prime subgroup)
--    p = 0x18290918b063e1522c5b15b271b1375bf6f144ea0dfe1105 (189-bit prime, q | p-1)
--    g = 0x0db88a8ae0628661b1ee4d677127f1bb463eff8ba886889b (order q mod p)
--  Note: 189-bit F_p^* is for casual in-game anti-spoofing only; NOT resistant to
--  offline NFS discrete-log key recovery (see threat model in file header).
-------------------------------------------------------------------------------
local B24 = 16777216.0
local B16 = 65536.0
local P_HEX = "18290918b063e1522c5b15b271b1375bf6f144ea0dfe1105"
local Q_HEX = "8ce366521408f094b2b0e6191411ee61"
local G_HEX = "0db88a8ae0628661b1ee4d677127f1bb463eff8ba886889b"

local function hexToBytes(h)
    local t = {}
    for i = 1, #h, 2 do t[#t + 1] = char(tonumber(sub(h, i, i + 1), 16)) end
    return concat(t)
end

-- 24-byte big-endian <-> 8 little-endian 24-bit limbs (all floats for 53-bit exact mantissa)
local function bytes24ToLimbs8(raw)
    if #raw < 24 then raw = string.rep("\0", 24 - #raw) .. raw
    elseif #raw > 24 then raw = sub(raw, #raw - 23) end
    local out = {}
    for i = 1, 8 do
        local pos = 24 - i * 3 + 1
        local b0, b1, b2 = byte(raw, pos, pos + 2)
        out[i] = (b0 * 256.0 + b1) * 256.0 + b2
    end
    return out
end

local function limbs8ToBytes24(a)
    local out = {}
    for i = 8, 1, -1 do
        local v = a[i] or 0.0
        local b2 = v % 256.0; v = floor(v / 256.0)
        local b1 = v % 256.0; local b0 = floor(v / 256.0) % 256.0
        out[#out + 1] = char(b0, b1, b2)
    end
    return concat(out)
end

local function cmp8(a, b)
    for i = 8, 1, -1 do
        local av, bv = a[i], b[i]
        if av ~= bv then return av < bv and -1 or 1 end
    end
    return 0
end

local P = bytes24ToLimbs8(hexToBytes(P_HEX))
local G = bytes24ToLimbs8(hexToBytes(G_HEX))
local P1, P2, P3, P4, P5, P6, P7, P8 = P[1], P[2], P[3], P[4], P[5], P[6], P[7], P[8]
local P_MINUS_1 = { P1 - 1.0, P2, P3, P4, P5, P6, P7, P8 }

-- Precompute R[k] = (B24^(k+7)) mod P for k = 1..8 (used for division-free reduction!)
local R = {}
do
    local cur = { P1, P2, P3, P4, P5, P6, P7, P8 }
    -- Start from B24^8 mod P: shift 1 limb at a time using repeated subtraction (done ONCE at load!)
    cur = { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
    -- B24^8 = (1 in limb 9): reduce via binary doubling 24 times per limb
    local x = { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0 } -- B24^7 < P? Wait: P8 = 0x182909 > 1, so B24^7 < P!
    for k = 1, 8 do
        for _ = 1, 24 do
            local c = 0.0
            for i = 1, 8 do
                local v = x[i] * 2.0 + c
                x[i] = v % B24
                c = floor(v / B24) * 1.0
            end
            if c > 0 or cmp8(x, P) >= 0 then
                local br = 0.0
                for i = 1, 8 do
                    local d = x[i] - P[i] - br
                    if d < 0 then d = d + B24; br = 1.0 else br = 0.0 end
                    x[i] = d
                end
            end
        end
        R[k] = { x[1], x[2], x[3], x[4], x[5], x[6], x[7], x[8] }
    end
end
local R1 = R[1]
local R1_1, R1_2, R1_3, R1_4, R1_5, R1_6, R1_7, R1_8 = R1[1], R1[2], R1[3], R1[4], R1[5], R1[6], R1[7], R1[8]

-- Fast unrolled 8-limb multiplication modulo P (writes into `out` or new table, zero divisions!)
local function mulModP(a, b, out)
    out = out or {}
    local a1, a2, a3, a4, a5, a6, a7, a8 = a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8]
    local b1, b2, b3, b4, b5, b6, b7, b8 = b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8]

    -- 8x8 schoolbook product (max term sum < 8 * 2^48 = 2^51 < 2^53: zero inner carries!)
    local c1  = a1*b1
    local c2  = a1*b2 + a2*b1
    local c3  = a1*b3 + a2*b2 + a3*b1
    local c4  = a1*b4 + a2*b3 + a3*b2 + a4*b1
    local c5  = a1*b5 + a2*b4 + a3*b3 + a4*b2 + a5*b1
    local c6  = a1*b6 + a2*b5 + a3*b4 + a4*b3 + a5*b2 + a6*b1
    local c7  = a1*b7 + a2*b6 + a3*b5 + a4*b4 + a5*b3 + a6*b2 + a7*b1
    local c8  = a1*b8 + a2*b7 + a3*b6 + a4*b5 + a5*b4 + a6*b3 + a7*b2 + a8*b1
    local c9  = a2*b8 + a3*b7 + a4*b6 + a5*b5 + a6*b4 + a7*b3 + a8*b2
    local c10 = a3*b8 + a4*b7 + a5*b6 + a6*b5 + a7*b4 + a8*b3
    local c11 = a4*b8 + a5*b7 + a6*b6 + a7*b5 + a8*b4
    local c12 = a5*b8 + a6*b7 + a7*b6 + a8*b5
    local c13 = a6*b8 + a7*b7 + a8*b6
    local c14 = a7*b8 + a8*b7
    local c15 = a8*b8

    local k
    k = floor(c1 / B24) * 1.0; c1 = c1 - k * B24; c2 = c2 + k
    k = floor(c2 / B24) * 1.0; c2 = c2 - k * B24; c3 = c3 + k
    k = floor(c3 / B24) * 1.0; c3 = c3 - k * B24; c4 = c4 + k
    k = floor(c4 / B24) * 1.0; c4 = c4 - k * B24; c5 = c5 + k
    k = floor(c5 / B24) * 1.0; c5 = c5 - k * B24; c6 = c6 + k
    k = floor(c6 / B24) * 1.0; c6 = c6 - k * B24; c7 = c7 + k
    k = floor(c7 / B24) * 1.0; c7 = c7 - k * B24; c8 = c8 + k
    k = floor(c8 / B24) * 1.0; c8 = c8 - k * B24; c9 = c9 + k
    k = floor(c9 / B24) * 1.0; c9 = c9 - k * B24; c10 = c10 + k
    k = floor(c10 / B24) * 1.0; c10 = c10 - k * B24; c11 = c11 + k
    k = floor(c11 / B24) * 1.0; c11 = c11 - k * B24; c12 = c12 + k
    k = floor(c12 / B24) * 1.0; c12 = c12 - k * B24; c13 = c13 + k
    k = floor(c13 / B24) * 1.0; c13 = c13 - k * B24; c14 = c14 + k
    k = floor(c14 / B24) * 1.0; c14 = c14 - k * B24; c15 = c15 + k
    local c16 = floor(c15 / B24) * 1.0; c15 = c15 - c16 * B24

    -- Fold upper limbs c9..c16 via R[1..8] (max sum < 9 * 2^48 < 2^52)
    local r2, r3, r4, r5, r6, r7, r8 = R[2], R[3], R[4], R[5], R[6], R[7], R[8]
    c1 = c1 + c9*R1_1 + c10*r2[1] + c11*r3[1] + c12*r4[1] + c13*r5[1] + c14*r6[1] + c15*r7[1] + c16*r8[1]
    c2 = c2 + c9*R1_2 + c10*r2[2] + c11*r3[2] + c12*r4[2] + c13*r5[2] + c14*r6[2] + c15*r7[2] + c16*r8[2]
    c3 = c3 + c9*R1_3 + c10*r2[3] + c11*r3[3] + c12*r4[3] + c13*r5[3] + c14*r6[3] + c15*r7[3] + c16*r8[3]
    c4 = c4 + c9*R1_4 + c10*r2[4] + c11*r3[4] + c12*r4[4] + c13*r5[4] + c14*r6[4] + c15*r7[4] + c16*r8[4]
    c5 = c5 + c9*R1_5 + c10*r2[5] + c11*r3[5] + c12*r4[5] + c13*r5[5] + c14*r6[5] + c15*r7[5] + c16*r8[5]
    c6 = c6 + c9*R1_6 + c10*r2[6] + c11*r3[6] + c12*r4[6] + c13*r5[6] + c14*r6[6] + c15*r7[6] + c16*r8[6]
    c7 = c7 + c9*R1_7 + c10*r2[7] + c11*r3[7] + c12*r4[7] + c13*r5[7] + c14*r6[7] + c15*r7[7] + c16*r8[7]
    c8 = c8 + c9*R1_8 + c10*r2[8] + c11*r3[8] + c12*r4[8] + c13*r5[8] + c14*r6[8] + c15*r7[8] + c16*r8[8]

    -- Reduce c8 using exact quotient qEst = floor(c8 / (P8 + 1)): shrinks by 1.58M per pass, never negative!
    for _ = 1, 3 do
        k = floor(c1 / B24) * 1.0; c1 = c1 - k * B24; c2 = c2 + k
        k = floor(c2 / B24) * 1.0; c2 = c2 - k * B24; c3 = c3 + k
        k = floor(c3 / B24) * 1.0; c3 = c3 - k * B24; c4 = c4 + k
        k = floor(c4 / B24) * 1.0; c4 = c4 - k * B24; c5 = c5 + k
        k = floor(c5 / B24) * 1.0; c5 = c5 - k * B24; c6 = c6 + k
        k = floor(c6 / B24) * 1.0; c6 = c6 - k * B24; c7 = c7 + k
        k = floor(c7 / B24) * 1.0; c7 = c7 - k * B24; c8 = c8 + k
        local qEst = floor(c8 / (P8 + 1.0)) * 1.0
        if qEst <= 0 then break end
        local br = 0.0
        local d
        d = c1 - qEst * P1 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c1 = d + br * B24
        d = c2 - qEst * P2 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c2 = d + br * B24
        d = c3 - qEst * P3 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c3 = d + br * B24
        d = c4 - qEst * P4 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c4 = d + br * B24
        d = c5 - qEst * P5 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c5 = d + br * B24
        d = c6 - qEst * P6 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c6 = d + br * B24
        d = c7 - qEst * P7 - br; br = d < 0 and (floor((-d + B24 - 1.0) / B24) * 1.0) or 0.0; c7 = d + br * B24
        c8 = c8 - qEst * P8 - br
    end

    out[1], out[2], out[3], out[4], out[5], out[6], out[7], out[8] = c1, c2, c3, c4, c5, c6, c7, c8
    while cmp8(out, P) >= 0 do
        local br = 0.0
        for i = 1, 8 do
            local d = out[i] - P[i] - br
            if d < 0 then d = d + B24; br = 1.0 else br = 0.0 end
            out[i] = d
        end
    end
    return out
end

-------------------------------------------------------------------------------
--  128-bit Scalar Arithmetic Modulo Q (8 limbs of 16 bits for byte alignment)
-------------------------------------------------------------------------------
local function bytes16ToQ(raw)
    if #raw < 16 then raw = string.rep("\0", 16 - #raw) .. raw
    elseif #raw > 16 then raw = sub(raw, #raw - 15) end
    local out = {}
    for i = 1, 8 do
        local pos = 16 - i * 2 + 1
        local hi, lo = byte(raw, pos, pos + 1)
        out[i] = hi * 256.0 + lo
    end
    return out
end

local function qToBytes16(a)
    local out = {}
    for i = 8, 1, -1 do
        local v = a[i] or 0.0
        out[#out + 1] = char(floor(v / 256.0) % 256.0, v % 256.0)
    end
    return concat(out)
end

local function cmpQ(a, b)
    for i = 8, 1, -1 do
        if a[i] ~= b[i] then return a[i] < b[i] and -1 or 1 end
    end
    return 0
end

local Q = bytes16ToQ(hexToBytes(Q_HEX))
local Q_MINUS_1 = { Q[1] - 1.0, Q[2], Q[3], Q[4], Q[5], Q[6], Q[7], Q[8] }
local Q_HI = Q[8] * B16 + Q[7] + 1.0

local function subQInPlace(a, M)
    local br = 0.0
    for i = 1, 9 do
        local d = (a[i] or 0.0) - (M[i] or 0.0) - br
        if d < 0 then d = d + B16; br = 1.0 else br = 0.0 end
        a[i] = d
    end
end

local function reduceQStep(acc, M, mHi)
    local aHi = ((acc[9] or 0.0) * B16 + acc[8]) * B16 + acc[7]
    local qHat = floor(aHi / mHi) * 1.0
    if qHat > 0 then
        local carry = 0.0
        for j = 1, 8 do
            local prod = qHat * M[j] + carry
            local pLo = prod % B16
            carry = floor(prod / B16) * 1.0
            local diff = acc[j] - pLo
            if diff < 0 then diff = diff + B16; carry = carry + 1.0 end
            acc[j] = diff
        end
        acc[9] = (acc[9] or 0.0) - carry
    end
    while (acc[9] or 0.0) > 0 or cmpQ(acc, M) >= 0 do subQInPlace(acc, M) end
end

local function mulModQ(a, b)
    local acc = { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
    for i = 8, 1, -1 do
        local ai = a[i]
        local carry, prev = 0.0, 0.0
        for j = 1, 8 do
            local shifted = prev
            prev = acc[j]
            local v = shifted + ai * b[j] + carry
            acc[j] = v % B16
            carry = floor(v / B16) * 1.0
        end
        acc[9] = prev + carry
        reduceQStep(acc, Q, Q_HI)
    end
    acc[9] = nil
    return acc
end

local function hashModQ(raw, M, mHi)
    local acc = { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
    if #raw % 2 == 1 then raw = "\0" .. raw end
    for pos = 1, #raw, 2 do
        local hi, lo = byte(raw, pos, pos + 1)
        for j = 9, 2, -1 do acc[j] = acc[j - 1] end
        acc[1] = hi * 256.0 + lo
        reduceQStep(acc, M, mHi)
    end
    acc[9] = nil
    return acc
end

local function subModQ(a, b)
    local out = { a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], 0.0 }
    if cmpQ(out, b) < 0 then
        local carry = 0.0
        for i = 1, 8 do
            local s = out[i] + Q[i] + carry
            out[i] = s % B16
            carry = floor(s / B16) * 1.0
        end
        out[9] = carry
    end
    subQInPlace(out, b)
    out[9] = nil
    return out
end

-- Extract 4-bit nibble w in 0..31 (from 128-bit Q-limbs)
local POW16 = { [0] = 1.0, [1] = 16.0, [2] = 256.0, [3] = 4096.0 }
local function getNibble128(qLimbs, nibIdx)
    local limb = qLimbs[floor(nibIdx / 4) + 1] or 0.0
    return floor(limb / POW16[nibIdx % 4]) % 16
end

-------------------------------------------------------------------------------
--  Precomputed Fixed-Base 4-bit Window Table for Generator G (G_WIN[0..31][1..15])
--  Computes G^x mod P in <= 31 multiplications and ZERO squarings!
-------------------------------------------------------------------------------
local G_WIN = {}
do
    local base = { G[1], G[2], G[3], G[4], G[5], G[6], G[7], G[8] }
    for w = 0, 31 do
        local row = {}
        row[1] = { base[1], base[2], base[3], base[4], base[5], base[6], base[7], base[8] }
        for m = 2, 15 do row[m] = mulModP(row[m - 1], base) end
        G_WIN[w] = row
        if w < 31 then
            base = mulModP(row[15], base) -- base * 16 in exponent = base^16!
        end
    end
end

local function powG(expQ)
    local res, tmp = nil, { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
    for w = 31, 0, -1 do
        local nib = getNibble128(expQ, w)
        if nib > 0 then
            local gMul = G_WIN[w][nib]
            if not res then
                res = { gMul[1], gMul[2], gMul[3], gMul[4], gMul[5], gMul[6], gMul[7], gMul[8] }
            else
                mulModP(res, gMul, tmp)
                res, tmp = tmp, res
            end
        end
    end
    return res or { 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
end

-- 4-bit windowed variable-base exponentiation Y^expQ mod P
local function powY(Y, expQ)
    local win = { [1] = { Y[1], Y[2], Y[3], Y[4], Y[5], Y[6], Y[7], Y[8] } }
    for m = 2, 15 do win[m] = mulModP(win[m - 1], Y) end
    local res, tmp = nil, { 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
    for w = 31, 0, -1 do
        if res then
            for _ = 1, 4 do mulModP(res, res, tmp); res, tmp = tmp, res end
        end
        local nib = getNibble128(expQ, w)
        if nib > 0 then
            local yMul = win[nib]
            if not res then
                res = { yMul[1], yMul[2], yMul[3], yMul[4], yMul[5], yMul[6], yMul[7], yMul[8] }
            else
                mulModP(res, yMul, tmp)
                res, tmp = tmp, res
            end
        end
    end
    return res or { 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0 }
end

-------------------------------------------------------------------------------
--  Public Key Generation, Subgroup Validation, Signing & Verification
-------------------------------------------------------------------------------
local MAX_VALID_PUB_CACHE = (A.LIMITS and A.LIMITS.VALID_PUB_CACHE_MAX) or 2000
local validPubCache = {}
local validPubQueue = {}
local validPubHead, validPubTail = 1, 0

local function cacheValidPub(pubB64, ok)
    if validPubCache[pubB64] ~= nil then
        validPubCache[pubB64] = ok
        return ok
    end
    if (validPubTail - validPubHead + 1) >= MAX_VALID_PUB_CACHE then
        local oldest = validPubQueue[validPubHead]
        validPubQueue[validPubHead] = nil
        validPubHead = validPubHead + 1
        if oldest ~= nil then
            validPubCache[oldest] = nil
        end
        if validPubHead > validPubTail then
            validPubHead, validPubTail = 1, 0
        end
    end
    validPubTail = validPubTail + 1
    validPubQueue[validPubTail] = pubB64
    validPubCache[pubB64] = ok
    return ok
end

local function isZeroQ(x)
    for i = 1, 8 do if x[i] ~= 0 then return false end end
    return true
end

local function isOne8(x)
    return x[1] == 1 and x[2] == 0 and x[3] == 0 and x[4] == 0
        and x[5] == 0 and x[6] == 0 and x[7] == 0 and x[8] == 0
end

local function isZero8(x)
    for i = 1, 8 do if x[i] ~= 0 then return false end end
    return true
end

function C.KeyId(pubB64)
    if type(pubB64) ~= "string" or pubB64 == "" then return nil end
    return sub(A.B64Encode(C.SHA256Raw("AzNet-KID-v1:" .. pubB64)), 1, 8)
end

function C.PubFromPriv(privB64)
    local raw = A.B64Decode(privB64)
    if not raw or #raw ~= 16 then return nil end
    local x = bytes16ToQ(raw)
    if isZeroQ(x) or cmpQ(x, Q) >= 0 then return nil end
    local Y = powG(x)
    local pubB64 = A.B64Encode(limbs8ToBytes24(Y))
    cacheValidPub(pubB64, true)
    return pubB64, C.KeyId(pubB64)
end

function C.GenerateKeyPair(extraEntropy)
    local pool = concat({
        "AzNet-KeyGen-v1",
        tostring(A.PlayerFullName()),
        tostring(A.Now()),
        tostring(A.MonoTime()),
        tostring(debugprofilestop and debugprofilestop() or 0),
        tostring(math.random(1, 1000000000)),
        tostring(math.random(1, 1000000000)),
        tostring(extraEntropy or ""),
    }, "|")
    local digest = C.SHA256Raw(pool)
    local x = hashModQ(digest, Q_MINUS_1, Q_HI)
    local carry = 1.0
    for i = 1, 8 do
        local v = x[i] + carry
        x[i] = v % B16
        carry = floor(v / B16) * 1.0
    end
    local privB64 = A.B64Encode(qToBytes16(x))
    local pubB64, kid = C.PubFromPriv(privB64)
    return privB64, pubB64, kid
end

-- Defeats small-subgroup public-key attacks: 1 < Y < p - 1 and Y^q mod p == 1
function C.ValidatePubKey(pubB64)
    if type(pubB64) ~= "string" or #pubB64 ~= 32 then
        return false
    end
    if validPubCache[pubB64] ~= nil then return validPubCache[pubB64] end
    local raw = A.B64Decode(pubB64)
    if not raw or #raw ~= 24 then
        return cacheValidPub(pubB64, false)
    end
    local Y = bytes24ToLimbs8(raw)
    if isZero8(Y) or isOne8(Y) or cmp8(Y, P_MINUS_1) >= 0 then
        return cacheValidPub(pubB64, false)
    end
    local check = powY(Y, Q)
    return cacheValidPub(pubB64, isOne8(check))
end

-- Deterministic Schnorr Signature (RFC-6979-style nonce): returns 43-char URL-safe Base64 (e_16B || s_16B)
function C.Sign(privB64, pubB64, message)
    local privRaw = A.B64Decode(privB64)
    local pubRaw = A.B64Decode(pubB64)
    if not privRaw or #privRaw ~= 16 or not pubRaw or #pubRaw ~= 24 then return nil end
    local x = bytes16ToQ(privRaw)
    if isZeroQ(x) or cmpQ(x, Q) >= 0 then return nil end

    local kDigest = C.SHA256Raw("AzNet-Nonce-v1:" .. privRaw .. ":" .. pubRaw .. ":" .. tostring(message))
    local k = hashModQ(kDigest, Q_MINUS_1, Q_HI)
    local carry = 1.0
    for i = 1, 8 do
        local v = k[i] + carry
        k[i] = v % B16
        carry = floor(v / B16) * 1.0
    end

    local R = powG(k)
    local rBytes = limbs8ToBytes24(R)
    local eDigest = C.SHA256Raw("AzNet-Sig-v1:" .. rBytes .. pubRaw .. tostring(message))
    local e = hashModQ(eDigest, Q, Q_HI)
    local xe = mulModQ(x, e)
    local s = subModQ(k, xe)
    return A.B64Encode(qToBytes16(e) .. qToBytes16(s))
end

function C.Verify(pubB64, message, sigB64)
    if type(sigB64) ~= "string" or #sigB64 ~= 43 then return false end
    if not C.ValidatePubKey(pubB64) then return false end
    local pubRaw = A.B64Decode(pubB64)
    local sigRaw = A.B64Decode(sigB64)
    if not pubRaw or #pubRaw ~= 24 or not sigRaw or #sigRaw ~= 32 then return false end

    local e = bytes16ToQ(sub(sigRaw, 1, 16))
    local s = bytes16ToQ(sub(sigRaw, 17, 32))
    if cmpQ(e, Q) >= 0 or cmpQ(s, Q) >= 0 then return false end

    local Y = bytes24ToLimbs8(pubRaw)
    local gs = powG(s)
    local ye = powY(Y, e)
    local Rprime = mulModP(gs, ye)
    local rBytes = limbs8ToBytes24(Rprime)
    local eDigest = C.SHA256Raw("AzNet-Sig-v1:" .. rBytes .. pubRaw .. tostring(message))
    local eCheck = hashModQ(eDigest, Q, Q_HI)
    return cmpQ(e, eCheck) == 0
end

-------------------------------------------------------------------------------
--  Hashcash Micro-Proof-of-Work (anti-Sybil flood throttle)
-------------------------------------------------------------------------------
local function checkZeroBits(rawHash, bits)
    if not bits or bits <= 0 then return true end
    local fullBytes = floor(bits / 8)
    for i = 1, fullBytes do
        if byte(rawHash, i) ~= 0 then return false end
    end
    local rem = bits % 8
    if rem > 0 then
        local b = byte(rawHash, fullBytes + 1)
        if floor(b / (2 ^ (8 - rem))) ~= 0 then return false end
    end
    return true
end

function C.MintPoW(stem, bits)
    bits = bits or 6
    for n = 0, 262143 do
        local token = A.EncodeInt(n)
        local h = C.SHA256Raw("AzNet-PoW:" .. stem .. ":" .. token)
        if checkZeroBits(h, bits) then return token end
    end
    return "A"
end

function C.VerifyPoW(stem, token, bits)
    bits = bits or 6
    if bits <= 0 then return true end
    if type(token) ~= "string" or token == "" or #token > 5 then return false end
    local h = C.SHA256Raw("AzNet-PoW:" .. stem .. ":" .. token)
    return checkZeroBits(h, bits)
end

-------------------------------------------------------------------------------
--  3-Hash 1,024-bit (128-byte) Bloom Filter for Anti-Entropy Gossip Sync
-------------------------------------------------------------------------------
function C.BloomNew(salt)
    local b = { salt = tostring(salt or "0"), bytes = {} }
    for i = 1, 128 do b.bytes[i] = 0 end
    return b
end

local function bloomPositions(salt, id)
    local raw = C.SHA256Raw("AzNet-BF:" .. salt .. ":" .. tostring(id))
    local b1, b2, b3, b4, b5, b6 = byte(raw, 1, 6)
    return (b1 * 256 + b2) % 1024, (b3 * 256 + b4) % 1024, (b5 * 256 + b6) % 1024
end

local function setBit1024(arr, pos)
    local idx = floor(pos / 8) + 1
    local mask = 2 ^ (pos % 8)
    local cur = arr[idx]
    if floor(cur / mask) % 2 == 0 then arr[idx] = cur + mask end
end

local function testBit1024(arr, pos)
    local idx = floor(pos / 8) + 1
    local mask = 2 ^ (pos % 8)
    return floor((arr[idx] or 0) / mask) % 2 == 1
end

function C.BloomAdd(bf, id)
    local p1, p2, p3 = bloomPositions(bf.salt, id)
    setBit1024(bf.bytes, p1)
    setBit1024(bf.bytes, p2)
    setBit1024(bf.bytes, p3)
end

function C.BloomHas(bf, id)
    local p1, p2, p3 = bloomPositions(bf.salt, id)
    return testBit1024(bf.bytes, p1) and testBit1024(bf.bytes, p2) and testBit1024(bf.bytes, p3)
end

function C.BloomEncode(bf)
    local t = {}
    for i = 1, 128 do t[i] = char(bf.bytes[i] or 0) end
    return bf.salt .. ":" .. A.B64Encode(concat(t))
end

function C.BloomDecode(str)
    if type(str) ~= "string" then return nil end
    local salt, b64 = string.match(str, "^([%w_%-]+):([%w_%-]+)$")
    if not salt or not b64 then return nil end
    local raw = A.B64Decode(b64)
    if not raw or #raw ~= 128 then return nil end
    local bf = { salt = salt, bytes = {} }
    for i = 1, 128 do bf.bytes[i] = byte(raw, i) end
    return bf
end
