# Density Prototype Verification Results (`verify/`)

Generated: 2026-11-30T15:13:30.588Z
Node: v26.13.0

| Script | Exit | Wall (ms) | Log |
|---|---:|---:|---|
| `node v_digest.js --no-write` | 0 | 1218 | `logs/v_digest.log` |
| `node v_digest_check.js` | 0 | 122 | `logs/v_digest_check.log` |
| `node v_env.js` | 0 | 570 | `logs/v_env.log` |
| `node v_gcs.js` | 0 | 6388 | `logs/v_gcs.log` |
| `node v_text.js` | 0 | 1532 | `logs/v_text.log` |
| `node v_text2.js` | 0 | 231 | `logs/v_text2.log` |
| `node sha_time.js` | 0 | 986 | `logs/sha_time.log` |

## Captured Outputs

### `v_digest`

```
level 1 list sizes 16475,16175,16479,16608,16384,16361,16439,16503
level 2 list sizes 4038,4105,4173,4289
level 3 list sizes 256,250
level 4 list sizes 1
hashes 524288 ms 1166 solutions 1
zero-sum set of 16 item keys found (--no-write; check=0,0,0,0)
```

### `v_digest_check`

```
16 keys, digest contribution 0000000000000000
```

### `v_env`

```
mask adversarial: raw=249 frame=251 first=2 k=127 nul=false roundtrip=true
random 249B: max distinct high values in 20000 trials = 97
xor-nul cases with b~=k: 0
recover==pub: true
related-key variant valid: true differentKid: true
related-key variant passes e-form under Y': true
random (R=g^r,s) recovers valid key: true
canon(nonce=7)==canon(ext='N'..u32(7)): true
```

### `v_gcs`

```
P=5 (1/M=0.0312): n=1 fp=0.0311 n=2 fp=0.0304 n=5 fp=0.0312 n=20 fp=0.0299 n=85 fp=0.0307 n=180 fp=0.0306 n=255 fp=0.0300 n=500 fp=0.0339 n=1000 fp=0.0310 n=1500 fp=0.0296
P=6 (1/M=0.0156): n=1 fp=0.0158 n=2 fp=0.0154 n=5 fp=0.0156 n=20 fp=0.0156 n=85 fp=0.0147 n=180 fp=0.0155 n=255 fp=0.0146 n=500 fp=0.0164 n=1000 fp=0.0163 n=1500 fp=0.0161
P=7 (1/M=0.0078): n=1 fp=0.0076 n=2 fp=0.0080 n=5 fp=0.0078 n=20 fp=0.0079 n=85 fp=0.0078 n=180 fp=0.0072 n=255 fp=0.0081 n=500 fp=0.0065 n=1000 fp=0.0074 n=1500 fp=0.0080
n=0: body=0 set=true F=0 has=false
n=1: body=1 has=true
255 identical keys: body=226 decodeOk=true has=true
n=255 claimed over a 1-key body: nil
all-0xFF body: ok=true set=nil
max product x*F at P=13,n=1500: 5.28e+16 (2^53=9.01e+15)
```

### `v_text`

```
o0 n=255 missing(2..255)=0 maxTot=65536 (B3=16581375)
tests=562 fails=0 nulOutputs=0 worstRatio=6.000 (emptyTitle) worstDecodeMs=2.00
encode with 0x01: nil / byte not codable
garbage decode: 3000 inputs, luaErrors=0 nil=1833 maxMs=1.00 maxOutBytes=670
amplification: best 106 output bytes from 8 input bytes
```

### `v_text2`

```
rnd2-255 in=1020 out=1983 ratio=1.944 dec=1.15ms enc=0.95ms
rarest(2,f=1) in=1020 out=2679 ratio=2.626 dec=1.40ms enc=1.15ms
rndHigh in=1020 out=2057 ratio=2.017 dec=1.05ms enc=0.85ms
aaaa in=1020 out=1331 ratio=1.305 dec=0.80ms enc=0.65ms
```

### `sha_time`

```
team perSHA=0.4600ms #msg=39 build180=75.0ms bitcalls/sha=-
fast perSHA=0.3067ms #msg=39 build180=55.0ms bitcalls/sha=-
nobit perSHA=0.6667ms #msg=39 build180=117.0ms bitcalls/sha=-
count perSHA=0.3800ms #msg=39 build180=70.0ms bitcalls/sha=2784.0
```
