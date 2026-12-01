# Density 4: information density of the control plane (B, S, W) and of framing (M, C)

Density team, lane 4. Scope: the beacon `B`, the Bloom summary `S`, the pull `W`, id lists, and the framing layer
(`M` packs, `C` chunks, slice sizing, packing policy, the 40 B per-message charge). Envelope (`E`) field coding and
text compression belong to other lanes; envelope bytes are held fixed here.

This is a design and prototype study. No file under `F:\code\AzNet` other than this report was touched. Prototypes,
benchmarks and data live in the session scratchpad (§9).

Every number is tagged:
* **(measured)**: produced by the scripts in §9, on the real-Lua frame corpus (density/corpus, 469,095 frames from
  three wasmoon runs of the HEAD snapshot), on a parametrised copy of the snapshot's abstract simulator engine, or by
  timing the prototype Lua.
* **(cited)**: from a source in the references.
* **(inference)**: my own arithmetic or judgement.

CPU numbers are from **wasmoon = PUC Lua 5.4 compiled to WebAssembly**, with a LuaBitOp-like `bit` shim (signed
32-bit results, like WoW's C library). WoW runs native Lua 5.1 with C `bit`, which should be faster by a constant
factor; ratios between the old and new code are the meaningful part. The prototype code follows Lua 5.1 rules (no
integer subtype, no `//`, no bitwise operators, no `string.pack`, every `bit.*` result normalised with `% 2^32`,
every product below 2^53) and has not been run on a real 5.1 interpreter (none on this machine).

---

## 0. The short version (ranked by win ÷ risk)

| # | Change | Measured win | CPU | Loses | Needs |
|---|---|---|---|---|---|
| 1 | **S: Golomb-coded set instead of the 1024-bit Bloom**, positions from a keyed 32-bit mix of the item hash Store already caches | S frame **159.4 → 106.4 B (−33%)** on the real-Lua gate corpus at fp 1.5% (Bloom today: 1.75% mean, 6.9% at a full shard); per client **−1.8 B/s** | build **86 ms → 0.5 ms**, answer **0.48 ms → 2 µs per local item** (n = 180; today pays one salted SHA-256 per item per summary, on both ends) | a protocol wave; debug decoder | new `s` frame, version bit in the beacon |
| 2 | **B: fixed binary beacon, pub only when the listener has not acknowledged it** (kid, maxTs, count's low byte and bucket 8 are derivable or unused; 4-bit cell counts) | B **80.9 → 39.0 B (−52%)**; per client **−2.1 B/s** (beacon messages unchanged) | encode 4.5 µs, decode 3.5 µs; no KeyId SHA-256 per pub-less beacon | a listener that lost its pin waits one beacon round | new `b` frame; a "holds your key" flag bit |
| 3 | **B today, sender only: send maxTs as `"A"`** | **−4.2 B per beacon (−5%)**, −0.2 B/s | none | none: no receiver reads maxTs | nothing (v1-compatible) |
| 4 | **M: 1-byte part lengths** | M overhead **9.4 → 3.0 B per M frame**; −0.42 B/s | parse 0.6 µs vs 0.8 µs | binary framing | `m` frame |
| 5 | **C: 4-byte header and 246 B slices; chunk tail allowed as an M part** | chunk frames −4.7% (gate corpus), −6 B per chunk; tail rides with a queued item in 73% of tails (sim) → −1.4% messages | negligible | a receiver change is **required** for tails in M (report 2 said "v1-compatible"; it is not, see §5.3) | receiver first, then sender |
| 6 | **Riding**: let a lone B or S share a message with content to the same destination within ±5 s | −3.7% of messages (−6% at ±15 s) | — | beacon/summary latency up to the window | needs rank 2 sizes |
| 7 | W pulls: 4-byte id prefixes (salt optional) | 25 → 9 B per W | — | — | rare frame: 0.01 B/s |
| — | **Large BNET frames** (report 2 D4, rerun here) | **−21% of all messages** in the sim (3 seeds), −4.6% charged bytes | — | unverified in game | the in-game check report 2 asked for |

**Combined (rank 1–5, 7) at the gate point** (20,000 players, 100% adoption, 900 s):
* static, on report 5's traffic mix: **−4.5 B/s payload (35.0 → 30.5, −13%)**, −4.6 B/s charged (−10%); control
  11.0 → 7.0 B/s (−36%). Messages fall only via chunking and tails: −0.5% static, about −2% with tails (inference from
  measured ratios).
* dynamic, in the simulator (3 seeds, paired, §6.2): **−13.8% payload (35.1 → 30.3 B/s), −12.0% charged, −5.5%
  messages**, control −41%; convergence 91.6% → 92.2%.

**What does not pay** (measured): delta beacons and "unchanged" markers (the digest is unchanged since the listener's
last beacon in 1.8–4.1% of deliveries, all 8 cells change in 41% of repeats), the short "in-sync" beacon (applies to 0.1% of
real-Lua beacons), xor/binary-fuse/ribbon/quotient filters at n ≤ 180 (the fixed overhead of 32 slots or the
quotient bits loses to GCS), PinSketch in Lua (decode cost, and the measured differences are too large for a
one-frame sketch in 15–23% of answers), first-fit-decreasing bin packing (−0.3% messages: the queue rarely holds a
fitting third item at today's envelope sizes), 240 B slices in v1 framing (−0.4% chunk frames).

**The 40 B charge.** At v2 control sizes the charge is **51% of a beacon's charged bytes** (39 + 40) and 27% of an
S (106 + 40). Bytes stop being the lever for control frames; the next lever is *fewer control messages* (riding,
rank 6, and the beacon schedule, which report 5 found worth ≈ 0 to change).

---

## 1. Inputs and method

* **Real-Lua corpus** (density/corpus, member 1): every frame of three 900 s runs (`gate` 2,400 adopters at 100%,
  `guild`, `bnet`), exact bytes plus the addon's own decode. I re-encode every B, S, W, M and C frame with the
  proposed layouts (`corpus_ctl.js`), keeping envelope bytes as they are.
* **Abstract simulator, parametrised copy.** `sim/mkengine.js` copies the snapshot's `engine-abstract.js` and applies
  string patches: chunk slice and header, M header and per-part cost, chunk tails as M parts, sort-by-size packing,
  BNET frame limit, and per-entry size and fp hooks for B and S. With the defaults the copy reproduces the original
  exactly (quick rung R4 44.92 B/s = `profile-quick.json`; gate seed 1 37.96 B/s vs report 5's 37.4–38.0). The runner
  `sim/simrun.js` also instruments beacon deliveries (what each listener last heard), the true symmetric difference
  behind every S answer, and the queue at every send.
* **Prototype Lua** (`proto.lua`) with three benchmarks (`bench_s.lua`, `bench_misc.lua`), run by `run.js` in the
  snapshot's wasmoon, which also loads the snapshot's own `Base.lua` and `Crypto.lua` so today's Bloom and SHA-256 are
  timed in the same VM.

---

## 2. Beacon `B`

### 2.1 Where the 81 bytes go, and how much of it is information

Today: `B \t 1N3 \t kid6 \t digest8 \t count \t maxTs64 \t pub24 \t buckets24` (Sync.lua:568).

| Field | Bytes (corpus) | Carries | Evidence |
|---|---|---|---|
| tag + ver + scope + 2 tabs | 6.0 | ≈ 2.5 bits | constant per realm (corpus audit) |
| kid | 7.1 | **0** | `KeyId(pub) == kid` in 100% (corpus); the receiver already recomputes it (`Store.PinDirectKey`) |
| digest | 9.1 | 64 bits | unchanged since the previous B on the link: 4.1% (corpus), 1.8% (sim) |
| count (decimal) | 3.2 | ≈ 3 bits | low 8 bits = Σ cell counts in 100% (corpus); only the high bits are new |
| **maxTs** | **6.3** | **0 used** | parsed by `handlePayload` (Sync.lua:1315) and **never read** (grep: no other use) |
| pub | 25.3 | 0 bits for 64–77% of listeners | receiver already holds the sender's pub: 77% (corpus, strict), 64% (sim, per session) |
| 8 × (sum16, cnt8) | 24.1 | ≈ 176 bits | one sum is a linear function of the digest (§2.3) |

### 2.2 Delta beacons and "unchanged" markers: measured, rejected

At the gate point the store moves between two beacons on the same link far more often than not (sim, 1.13 M beacon
deliveries; corpus agrees):

| Since the listener's previous beacon from this sender | Share |
|---|---|
| first beacon heard this session | 36% |
| digest unchanged | 1.8% (sim), 4.1% (corpus) |
| cells changed: 0 / 1–4 / 5–7 / all 8 | 2.8% / 29% / 27% / 41% (of repeats) |
| listener's own digest equals the beacon's (in sync) | 24.5% (sim) |
| … and the *sender* could know it (it last heard that digest from the listener) | 3.3% (sim), 0.1% (corpus) |

Gaps are short (59% under 60 s, sim), but content flows faster than beacons. A per-cell delta would carry most cells
anyway and adds per-listener state that a lost beacon corrupts (the MSP-style "unchanged" marker needs the sender to
know what the listener holds; on broadcast channels it cannot). The short in-sync form (11 B: header + digest) is kept
in the layout as an **idle-only** form: in a quiet realm every beacon is in sync, and that is exactly report 5's
1.8 B/s idle cost.

### 2.3 Redundancy that can go without losing anything

* **kid** (7 B): derive from pub, or from the pin when pub is absent.
* **maxTs** (6.3 B): unused. **Today, a sender can send `"A"` (EncodeInt(0)) and every current receiver still parses
  the beacon** (the pattern is `([%w_%-]+)`): **−4.2 B per beacon, 80.9 → 76.7 B, no protocol change** (measured on the
  corpus).
* **One cell sum.** Σ_b bSum_b = Σ_items (w1 + 3w2 + 7w3 + 11w4) = d1 + 3d2 + 7d3 + 11d4 (mod 65521), so bucket 8 =
  that minus the other seven. Verified in `bench_misc.lua` (`bucket8DerivedOk`). −2 B.
* **Cell counts to 4 bits.** The peel decoder only uses differences in {−2, −1, +1, +2} (Store.lua:1914,
  `BucketDiffMask`), which survive mod 16; aliasing at ±16 makes a cell look equal with a differing sum, and the
  decoder already refuses that (`dc == 0, ds ≠ 0 → nil`). The full count travels once as 16 bits. −4 B.
* **pub**: send it only when needed (§2.5).

### 2.4 Are digest and cells sized right?

* **Digest, 64 bits.** Accidental equality of two different stores: 2^−64 per comparison; even 10^8 comparisons a day
  realm-wide give ≈ 5 × 10^−12 (inference). 48 bits would still be ≈ 4 × 10^−7/day, and saves 2 B. I keep 64: the digest
  is also the identity in S frames, in the subset proof of `MissingForBloom` (`commonDigest == peerDigest`) and in the
  stale-pair keys, and 2 B is not worth a second identity. **Adversarially the width does not matter**: the digest is
  four additive 16-bit sums, so a set of crafted items whose words cancel (Wagner's k-list algorithm, ≈ 2^13 work for a
  64-bit additive target) makes two different stores agree. That is a pre-existing property of the design, not of the
  encoding (inference); it only stalls reconciliation between the affected pair, since every item is still verified.
* **Cell sums, 16 bits.** Monte Carlo of the decoder's two searches (`bench_misc.lua`, random 16-bit bucket words):

  | Items per cell (store size) | 1-item cell: another local item matches | 2-item cell: first pair found is wrong |
  |---|---|---|
  | 12 (≈ 100) | 0.03% | 0.05% |
  | 40 (≈ 320, the gate's store in play) | 0.12% | 0.65% |
  | 100 (≈ 800) | 0.23% | 3.3% |
  | 188 (1,500 = `MAX_ENVS`) | 0.37% | **12%** (20-bit sums: 0.7%; 24-bit: 0.03%) |

  A wrong pick is caught by the 64-bit digest check (superset case) or by the uniqueness test (symmetric case), so the
  cost is a fallback to an S summary, never a wrong result. **16 bits is right for today's ~300-item stores; once
  stores sit at 1,500 items (report 5 §4.4: full after ≈ 72 min), 2-item cells fail 12% of the time.** Options: 20-bit
  sums (7 × 20 bits = 17.5 B instead of 14 B), or decode 2-item cells only when the cell holds < 64 items (inference).
* **Cell counts, 8 bits:** oversized; 4 bits suffice (§2.3).

### 2.5 Proposed layout `b` (binary, then `Wire.Esc` as today)

```
byte 0     'b'
byte 1     ver(3) << 5 | hasPub << 4 | hasSketch << 3 | holdsYourKey << 2 | ext << 1 | 1      (never 0)
byte 2     ruleset index(3) << 5 | region(5)
3..10      digest: 4 × 16-bit words, big-endian
hasSketch: count (16 bits) ‖ 7 × sum16 (bucket 8 derived) ‖ 8 × count4  = 20 B
hasPub:    pub, 24 B
```

| Form | Bytes (incl. escapes) | When |
|---|---|---|
| full | **55.5** (corpus mean) | pub needed |
| no pub | **31** | listener acknowledged the key |
| short | **11** | idle keepalive: sender's digest equals what it last heard from this listener |

**When is pub sent?** Unicast: until the listener's own `b` frame (or S) to us carries `holdsYourKey` (1 bit, the
listener pins our key from our first full beacon, and pins persist in `rdb.pins`, MAX_PINS = 600). Broadcast: in the
first beacon on the channel and in every 4th, and (in the client) whenever a guild member has come online since the
last full one (`refreshGuildOnline` already tracks it). Mean on the gate corpus with these rules: **39.0 B** (full
16,815, no-pub 35,005, short 52 of 51,872), pub needed on 32% of unicast beacons (guild run 28%, bnet run 22%).

**CPU** (measured, `bench_misc.lua`): encode 4.5 µs, decode 3.5 µs. A pub-less beacon also skips
`PinDirectKey`'s `Crypto.KeyId(pub)` (one uncached SHA-256, ≈ 0.6 ms in wasmoon) per beacon.

**Losses.**
* Robustness: a listener that wiped its SavedVariables (or evicted the pin) keeps receiving pub-less beacons until it
  says it lacks the key: it clears `holdsYourKey` in its next beacon and gets a full one; pin/DIRECT trust waits one
  beacon round trip. Gossip trust and envelope verification are unaffected (envelopes carry their own pub).
* Security: `holdsYourKey` is only a hint about what to *send*; a lying peer only gets fewer pubs. The pin is still
  created only from a beacon the chat server attributes to the sender (unchanged).
* Debuggability: binary; needs a `/aznet dump` and a test dissector (report 2's point holds).
* Extensibility: 3 version bits, an `ext` bit for a trailing TLV (report 3's per-app partition fingerprints, 3 B each,
  would go there).

### 2.6 Per-client saving (report 5 mix: B = 4.11 B/s payload, 0.046 msg/s)

| Variant | B bytes | B/s saved | Charged B/s (6.0 today) |
|---|---|---|---|
| v1 sender: maxTs `"A"` | 76.7 (−5.2%) | 0.21 | 5.8 |
| `b` full always | 55.5 (−31%) | 1.29 | 4.7 |
| `b` conditional pub | **39.0 (−52%)** | **2.13** | **3.9** |

Beacon *messages* do not change: at 39 B the 40 B charge is half of a beacon's cost (§5.6, riding).

---

## 3. Summary `S`

### 3.1 What today's S costs

* Bloom 1024 bits, k = 3, 128 B raw, **134.4 B on the wire**: the sparse filter has many 0x80 bytes, which `W.Esc`
  escapes (5.4 B, corpus audit). Mean set bits 217 → n̂ ≈ 85–92 keys per frame, fp 1.75% (corpus); the sim's n is
  spread almost evenly over 0–180 (mean 98).
* **CPU: one salted SHA-256 per item per summary, on both sides.** `Crypto.bloomPositions` hashes
  `"AzNet-BF:" .. salt .. ":" .. id` for every `BloomAdd` (all keys in the shard) and every `BloomHas`
  (`MissingForBloom` tests every local item of the shard). Measured in wasmoon with the `bit` shim, on the snapshot's
  own Crypto.lua:

  | n in shard | today: build (n SHA-256) | today: answer, per local item | GCS (below): build / decode / query per item |
  |---|---|---|---|
  | 20 | 10 ms | 0.58 ms | 0.1 ms / < 0.1 ms / 1.8 µs |
  | 85 | 46 ms | 0.52 ms | 0.2 ms / 0.1 ms / 2.5 µs |
  | 180 | **86 ms** | 0.48 ms (**≈ 86 ms per answer**) | **0.5 ms / 0.1 ms / 1.8 µs** |

  `deliverBounded` only checks the 2 ms budget *before* handing a frame to Sync, so one S answer is a single
  multi-frame stall today; at native speed (report 3 guesses 0.05–0.15 ms per hash) still ≈ 9–27 ms (inference).
  This is a CPU finding independent of the byte work: **the positions can come from the item hash Store already
  caches** (`idx.hk[id]`, bytes 1–8 of SHA-256(id:ts)) mixed with the salt by a keyed 32-bit multiply–xorshift
  (`P.Mix`, 2.4 µs per call in wasmoon).

### 3.2 Approximate-membership structures at AzNet's sizes (measured, `bench_s.lua`, 4,000 non-member queries)

Bound: n·log2(1/ε) bits. "b/e" = bits per element on the wire (before escaping).

| Structure | n = 20 | n = 85 | n = 180 | n = 1,500 | Build / query CPU (n = 180) |
|---|---|---|---|---|---|
| Bloom 1024, k = 3 (today) | 128 B, fp 0.02% | 128 B, fp 1.1% | 128 B, fp 6.9% | (sharded) | 86 ms / 0.48 ms (SHA) |
| GCS P = 4 (M = 16) | 14 B, 6.0% | 59 B, 6.0% | **127 B, 6.0%** | 1,047 B | 0.5 ms / 2 µs |
| GCS P = 5, M = 1.497·2^5 (BIP 158 modulus) | 18 B, 2.1% | 75 B, 2.2% | 159 B, 2.3% | 1,325 B | 0.5 ms / 2 µs |
| **GCS P = 6 (M = 64)** | 19 B, 1.5% | **80 B, 1.6%** | 172 B, 1.7% | 1,420 B, 1.2% | 0.5 ms / 1.8 µs |
| xor filter, 6-bit fingerprints | 43 B, 1.7% | 104 B, 1.6% | 192 B, 1.7% | 1,409 B, 1.7% | 1.3 ms / 6 µs |
| xor filter, 5-bit | 36 B, 3.5% | 87 B, 3.1% | 160 B, 3.1% | 1,174 B, 3.3% | 1.1 ms / 6 µs |

* GCS costs **P + 1.58 bits per element** (measured 7.53–7.64 at P = 6; the exponential-gap expectation is
  P + 1 + 1/(e − 1)); the BIP 158 modulus trades 0.5 bit for 1.5× lower fp, i.e. log2(1/ε) + 1.5 bits either way.
* **At equal fp, GCS needs 33–40% fewer bytes than today's Bloom at the n we see** (n = 85: 80 B vs 128 B at fp
  1.6% vs 1.1%; n = 180: 127 B vs 128 B at 6.0% vs 6.9%). The Bloom is only competitive at a full shard, and wastes
  most of its 128 B at small n (n = 20: 128 B where 19 B give fp 1.5%).
* **Xor filters lose at n ≤ 180** because of the 32 extra slots (+1.9 bits/element at n = 85) and win by ≈ 1% at
  n = 1,500; build needs a peel with retries (2 seeds at n = 1,500). **Binary fuse** filters are worse at small n: the
  reference sizing factor is max(1.125, 0.875 + 0.25·ln(10^6)/ln(n)) = 1.54 at n = 180 (cited [5]) against xor's
  1.41. **Ribbon** filters get within a few % of the bound at large n with 64–128-bit band width (cited [6]); with 32-bit
  `bit` operations and n ≤ 180 the band overhead and per-filter constants dominate (inference), and the build is a
  Gaussian elimination. **Quotient filters** need (f + 3)/α bits (cited [7]) — 10 bits at f = 6, α = 0.9 — worse than
  GCS. **Compressed Bloom** (Mitzenmacher [8]) with k = 1 and Golomb-coded gaps *is* a GCS; with k > 1 it needs an
  arithmetic coder in Lua for no gain at these n (inference).
* **GCS is also the exact id list.** A GCS at large P is a sorted, delta-coded list of truncated hashes (§4): the same
  codec serves "here is what I have" lists.

### 3.3 Robustness and security

* **No saturation.** A Bloom's fp climbs with n (6.9% at the 180-key cap, so 1 in 15 missing items is skipped per
  round); a GCS keeps fp = 2^−P and grows in bytes instead, so a peer flooding a shard costs bytes, not
  correctness. With a 250 B frame, P = 6 holds ≈ 239 keys per shard (vs the 180-key cap), so fewer shards are needed
  (inference).
* **Salt independence (persistence attack).** A false positive under one salt must not predict one under the next,
  or an item could stay invisible. 64 salts × 4,000 non-members at n = 180, P = 5: 540 queries were false positives in
  ≥ 4 salts against a binomial expectation of 538.6 (measured). A persistent collision needs two items with the same
  64-bit cached hash, i.e. a SHA-256 truncation collision (2^32 work), which already makes the two items equal in the
  digest; nothing new (inference). The salt is public, so the keyed mix needs no secrecy, only mixing.
* **Grinding.** An author can grind ids so their own item's GCS value collides with a victim item under *one* salt;
  the next summary uses a new salt. Today's salted SHA-256 has the same property; the keyed mix does not weaken it
  (inference).
* **Malformed input.** The decoder caps unary runs (4,096) and stops at the frame end; n ≤ 255 per shard is a header
  byte.

### 3.4 Exact alternatives

* **The difference behind each S answer** (sim, true symmetric difference within the shard, 328k answers): mean 18.5
  items the responder has and the requester lacks, 5.3 the reverse; d ≤ 8 in 48%, ≤ 16 in 64%, ≤ 32 in 77%, ≤ 50 in
  85%; the requester holds nothing extra in 59%.
* **PinSketch / minisketch**: "A sketch of b-bit elements with capacity c can be stored in bc bits" (cited [1]), so 32-bit
  short ids at c = 50 are 200 B, one frame, and decode only if d ≤ c — 85% of answers here; IBLTs "often" need 2–10×
  more (cited [1]). Decode is Berlekamp–Massey plus root finding over GF(2^32), O(c²) field multiplications and more for
  roots; with 32-bit `bit` and no carry-less multiply, one GF(2^32) product is ~32 shift/xor steps in Lua, so
  c = 50 is ≈ 10^5 Lua operations per decode, several ms in wasmoon (inference, not prototyped). It also needs a
  capacity guess (the 8-cell count deltas give a lower bound). **Verdict:** not for v2; report 3's rateless IBLT is
  the Lua-friendly exact path (XOR and add only), and GCS remains the fallback for large d.
* **Truncated id prefixes + digest check** = a GCS with P ≈ 24–28 (§4); only worth it when the receiver must *name*
  items (W pulls, inventory lists), not for membership.

### 3.5 Proposed layout `s`

```
byte 0     's'
byte 1     Q/A << 7 | shardBits(3) << 4 | addrHash << 3 | ver(2) << 1 | 1
byte 2     shardIdx(4) << 4 | P(4)
3..10      digest (8 B)
11..12     salt (16 bits; positions = Mix(idx.hk[id], SaltKeys(salt)))
13..15     shard check: sum16, cnt8 (as today)
16         n (keys in the filter, ≤ 255)
[17..19]   addressee: 3 B hash of "First Last" (GUILD only; a collision makes two peers answer, harmless)
...        GCS body: n Rice codes, parameter P, range n·2^P
```

Sizes on the corpus (measured, re-encoded from each frame's popcount n̂, P = 6, incl. 1.2% escapes): **gate 159.4 →
106.4 B**, guild 159.4 → 104.3, bnet 159.8 → 83.7. Choosing the smallest P with fp ≤ today's Bloom at that n gives
108.3 B (gate), so the saving does not come from accepting a worse fp. Per client (report 5: S = 5.52 B/s,
0.035 msg/s): **−1.83 B/s** payload, S charged 6.9 → 5.1 B/s.

If the Bloom is kept for a while, report 1's XOR 0xFF escape for the Bloom field alone saves 5.2 B per S (cited,
corpus audit).

---

## 4. W pulls and id lists

W is rare (0.01 B/s; 1.00 id per W in the corpus), so its encoding is about id lists in general (W, report 3's
inventory/partition lists, IBLT-decoded short ids).

| k ids | Today (`id,` base64) | Raw 9 B | 4 B prefix | Rice-coded sorted 32-bit prefixes | bound log2(2^32k/k!) | encode / decode |
|---|---|---|---|---|---|---|
| 1 | 13 | 9 | 4 | 5 | 4 | — |
| 10 | 130 | 90 | 40 | 38 (3.8 B/id) | 37.3 | < 0.02 ms |
| 50 | 650 | 450 | 200 | 174 (3.5) | 173.2 | 0.06 / 0.04 ms |
| 180 | 2,340 | 1,620 | 720 | 584 (3.2) | 583.3 | 0.2 / 0.12 ms |
| 1,500 | 19,500 | 13,500 | 6,000 | 4,300 (2.9) | 4,291 | 2.2 / 1.0 ms |

(measured, `bench_misc.lua`; Rice parameter chosen per list, round trip checked.)

* **Prefix width.** A requester asks a peer that holds ≤ 1,500 items: with 32-bit prefixes an accidental second match
  is 1,500/2^32 = 3.5 × 10^−7 per id (inference); the responder sends every match (≤ 2), and the requester checks the
  full id. A crafted collision costs ≈ 2^32 SHA-256 (minutes on a GPU) and only makes the responder send one extra item,
  so salting is optional; a per-request salt over `idx.hk` costs one `Mix` per stored item (≈ 3.6 ms per request at
  1,500 items in wasmoon) if wanted.
* **Proposed `w`:** `'w'` ‖ k (1 B) ‖ k × 4 B prefixes (‖ 3 B addressee hash on GUILD): **25.4 → 8.7 B** for one id (gate
  corpus). Lists longer than ≈ 10 ids use the Rice form.
* Delta coding of sorted ids saves log2(k!)/k bits per id; it matters only for lists of 50+ ids.

---

## 5. Framing

### 5.1 Information per message today

* Corpus: mean frame 161 B = 64% of the 250 B cap; single-item messages (61%) have 114 B free; M frames (27%) have
  2 parts in 99.97% and 38 B free (cited, corpus audit §5).
* Sim (gate, seed 1): 154.5 B of payload per message, 158.6 B per frame; framing overhead 4.1 B per message; after
  54% of sends at least one more entry for the *same destination* is still queued (measured).
* The 40 B charge: 20% of charged bytes overall; 33% for a 81 B beacon, **51% for a 39 B v2 beacon**.

### 5.2 M part length: `\t<len>:` → one byte

Lengths are 1..250 and never 0, so a raw length byte is NUL-free. **9.4 → 3.0 B per M frame** (corpus), −0.42 B/s per
client (report 5: M framing 0.62 B/s). It does not change packing: `[V,V]` goes from 205 to 199 B and a third vote
still needs ≈ 100 B (cited audit §5.2). In the sim, `m1` alone: −1.7% charged, −2.3% messages (3 seeds, §6.2).

### 5.3 C header and slices; chunk tails in M

* **Header** `C\tmsgId\ti\ttot\t` = 10 B for ≈ 0.8 B of information. Proposed `c`: tag ‖ msgId (2 bytes, each 1..255,
  65,025 ids) ‖ (i − 1)·16 + tot (never 0) = **4 B**, slice **246 B**. Gate corpus: chunk frames 20,526 → **19,564
  (−4.7%)**, guild −6.3%, bnet 0%; header bytes 205 kB → 78 kB.
* **240 B slices in v1 framing** (receivers do not check the slice size; `CHUNK_SLICE` is sender-only): only −0.4% of
  chunk frames, because 87% of chunked items are 2 chunks with a 91 B tail. Not worth touching a documented contract
  value for.
* **Chunk tail as an M part (report 2 D3) is not v1-compatible.** `Wire.ReceiveFrame` handles `C\t` only at frame level
  (Wire.lua:618); M parts go through `deliverBounded` → `handlePayload`, which has no C branch, so a v1 receiver would
  drop the tail and never complete the item. It needs a receiver change (route `C`/`c` parts of an M frame to the
  reassembler), shipped before any sender uses it.
* How often a tail can share: in the sim, at the moment a tail is sent, a single-frame entry for the same destination
  that fits is queued for **73%** of tails (measured, queue state); the corpus, which cannot see the queue, finds a fitting
  follow-up within 5 s for 19% (cited audit §5.3). Dynamic sim, `tailm`: **−1.4% messages**, −3.1% content messages per
  envelope (3 seeds; §6.2).

### 5.4 Packing policy

* Today: queue-order first fit over ≤ 128 entries for one destination. First-fit-decreasing over the same entries
  (`sortpack`): −0.2% to +0.1% messages (sim, noise level); first-fit-decreasing over each tick's frames to one
  destination in the corpus: −0.3% (v1 sizes), −0.8% (v2 control sizes) (measured).
* The reason (audit §5.2, confirmed here): at today's envelope sizes two items fill a frame. Packing gains come from
  smaller *envelopes* (other lanes), not from smarter bin packing.

### 5.5 Large BNET frames (report 2 D4, rerun in the sim)

BNET frames up to 560 B (550 B slices) with everything else unchanged: **−20.8% messages, −4.6% charged bytes**
(3 seeds); with the v2 control layer as well, −21.4% messages and −15.0% charged. Still the largest single message
lever, still blocked on the in-game check of Forever's `BNSendGameData` length and throttle.

### 5.6 Fewer control messages: riding

At v2 sizes a beacon (39 B) or summary (≈ 106 B) fits beside most single items. Corpus, gate run: a lone B or S could
share a message with another message to the same destination sent within ±0.5 / 2 / 5 / 15 s in **1.7% / 2.8% /
3.7% / 5.9%** of all messages (measured, greedy, one rider per host; guild 1.0–5.5%, bnet 1.1–7.0%). Holding a beacon
or S up to 5 s for a ride saves ≈ 0.009 msg/s per client, i.e. ≈ 0.35 B/s of charge (inference). Cheap to do once the
control frames are small; it costs control latency up to the window.

---

## 6. Combined effect

### 6.1 Static, on report 5's per-client mix (35.0 B/s payload, 44.2 charged, 0.229 msg/s)

| Item | Payload B/s saved | Messages saved |
|---|---|---|
| B: `b` conditional pub | 2.13 | 0 |
| S: `s` with GCS P = 6 | 1.83 | 0 |
| W: `w` | 0.01 | 0 |
| M: 1 B part length | 0.42 | 0 |
| C: 4 B header, 246 B slices | 0.15 | −4.7% of chunk frames ≈ −0.001 msg/s |
| **Total** | **4.54 (−13.0%)** | ≈ −0.5% (≈ −1.4% more with tails in M, up to −3.7% more with riding at ±5 s) |

Control (B + S + W) goes from 11.0 to 7.0 B/s payload (−36%) and from 12.9 to 8.9 B/s charged. These are constant
factors; report 5's C_ctl ≈ 11 B/s term of the scaling law becomes ≈ 7 B/s.

### 6.2 Dynamic, in the simulator (gate point, 20,000 players, 100% adoption, 900 s)

Mean of seeds 1–3; Δ = mean of the per-seed paired changes against base (measured, `sim/cmp3.js`).

| Variant | Payload B/s | Δ | Charged B/s | Δ | msg/s | Δ | Control B/s | Δ | B / S B/s | Content msgs per envelope tx | Convergence (P, R, V mean) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| base | 35.13 | — | 44.33 | — | 0.2301 | — | 11.01 | — | 4.65 / 6.32 | 0.796 | 91.6% |
| bv1 (maxTs `"A"`, v1) | 34.77 | −1.0% | 43.86 | −1.1% | 0.2273 | −1.2% | 10.72 | −2.6% | 4.38 / 6.31 | 0.797 | 91.5% |
| slice240 (v1) | 35.20 | +0.3% | 44.39 | +0.2% | 0.2298 | −0.1% | 11.00 | −0.1% | | 0.793 | 91.6% |
| all-v1 (bv1 + slice240) | 34.77 | −1.0% | 43.84 | −1.1% | 0.2269 | −1.4% | 10.73 | −2.6% | 4.37 / 6.33 | 0.792 | 91.5% |
| bcond (`b`, conditional pub) | 32.77 | −6.7% | 41.83 | −5.6% | 0.2264 | −1.5% | 8.85 | −19.6% | **2.43** / 6.40 | 0.791 | 91.9% |
| gcseq (`s`, GCS at fp ≤ Bloom) | 32.63 | −7.1% | 41.61 | −6.1% | 0.2247 | −2.3% | 8.58 | −22.0% | 4.70 / **3.85** | 0.799 | 91.8% |
| m1 (1 B M part length) | 34.57 | −1.5% | 43.55 | −1.7% | 0.2247 | −2.3% | 11.07 | +0.6% | | 0.781 | 91.9% |
| c4 (4 B C header, 246 B slices) | 35.15 | +0.1% | 44.36 | +0.1% | 0.2302 | +0.1% | 11.02 | +0.1% | | 0.791 | 91.5% |
| tailm (chunk tail as M part) | 35.45 | +0.9% | 44.52 | +0.5% | 0.2268 | −1.4% | 11.07 | +0.6% | | 0.771 | 91.7% |
| **all-v2** (bcond + gcseq + m1 + c4 + tailm) | **30.29** | **−13.8%** | **38.98** | **−12.0%** | **0.2174** | **−5.5%** | **6.48** | **−41.2%** | 2.46 / 3.99 | 0.741 | 92.2% |
| bnet560 (BNET frames ≤ 560 B) | 35.01 | −0.3% | 42.30 | −4.6% | 0.1820 | −20.8% | 11.11 | +0.9% | | 0.562 | 92.0% |
| all-v2 + bnet560 | 30.47 | −13.3% | 37.70 | −15.0% | 0.1808 | −21.4% | 6.56 | −40.4% | 2.46 / 4.07 | 0.537 | 92.6% |

* The control layer (bcond + gcseq) behaves as the static estimate predicts: B −48%, S −39%. The simulator draws n from its
  own shard model; the corpus re-encoding (−32 to −33%) is the better byte estimate for S.
* all-v2 saves more messages (−5.5%) than its framing parts do alone: smaller beacons and summaries pack into M frames
  with content more often (control-only messages −5.6%), which is the riding effect of §5.6 happening inside one Flush.
* c4 and slice240 are invisible dynamically (chunk frames are ≈ 10% of messages and only ≈ 5% of those go away).
* Convergence never gets worse; the p99 whisper rate stays at the client ceiling (0.17–0.18/s) in every variant, as
  in report 5 (the queues absorb the load).

Notes. Content generation in the simulator depends on what clients have seen, so item counts differ between runs by
up to ±10%; the deltas are paired by seed and the intensive column (content messages per envelope transmission) is
less sensitive to it. Changes under ≈ 1% are within run-to-run noise.

---

## 7. What is lost, collected

| Area | Loss | Mitigation |
|---|---|---|
| Debuggability | binary `b`, `s`, `w`, `m`, `c` frames are not greppable; tests match `'S\t'` prefixes | a dissector shared by `/aznet dump` and the test harness (`proto.lua` decoders are the start) |
| Extensibility | fixed layouts | 2–3 version bits and an `ext` flag per frame; new fields go in a trailing TLV |
| Robustness to loss | pub-less beacons rely on persistent pins; tails in M put a chunk in a mixed frame | `holdsYourKey` re-requests the pub; a lost M loses the tail as today a lost C does (45 s reassembly timeout) |
| Security | public salt, cheap keyed mix | no persistent fp (measured §3.3); the digest's additive weakness is pre-existing (§2.4) |
| Deployment | new frame tags are frozen out of Wave 0/1 | announce v2 in the beacon's version bits; per-destination choice, broadcasts stay v1 until all listeners announce v2 (report 2 §3.2) |
| CPU | — | strictly lower: S build/answer ≈ 170× cheaper, beacons skip a SHA-256 |

---

## 8. Ranked shortlist

1. **Now, v1, sender only:** beacon maxTs → `"A"` (−4.2 B per beacon). Separately, consider computing Bloom positions
   from `idx.hk` + salt — that is a protocol change too (both ends must agree), so it belongs with rank 2.
2. **`s` frame with GCS (P = 6) and keyed-mix positions:** −33% S bytes, ≈ 170× less S CPU, no Bloom saturation.
3. **`b` frame with conditional pub:** −52% beacon bytes; bundle with 2 (one version bump).
4. **`m` 1-byte part lengths + `c` 4-byte header / 246 B slices + receiver support for chunk tails in `m`;** then tails
   in M at the sender, then riding of B/S.
5. 20-bit cell sums before stores routinely fill (§2.4).
6. Large BNET frames remain report 2's rank 1 once checked in game.

Rejected with numbers: delta/unchanged-marker beacons, short in-sync beacons outside idle, xor/fuse/ribbon/quotient
filters at n ≤ 180, PinSketch in Lua for v2, FFD bin packing, 240 B v1 slices.

---

## 9. Prototype code and reproduction

All under `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\control\`:

* `proto.lua` — Lua 5.1 + `bit` prototypes: bit writer/reader, `Mix`/`SaltKeys` (keyed 32-bit mix), `GcsBuild`/
  `GcsDecode`/`GcsHas`, keyed-mix Bloom, xor filter, `IdListEncode`/`Decode`, `BeaconEncode`/`Decode` (`b`),
  `PackM`/`UnpackM` (`m`), `SplitC`/`ParseC` (`c`).
* `run.js` — runs a Lua script in the snapshot's wasmoon with the `bit` shim; `--crypto` also loads the snapshot's
  `test/wow-mock.lua`, `Base.lua`, `Crypto.lua`.
* `bench_s.lua` → `bench_s.json` (§3.2, §3.3); `bench_misc.lua` → `bench_misc.json` (§2.4, §2.5, §4, §5).
  `node run.js bench_s.lua --crypto`.
* `corpus_ctl.js` → `corpus_ctl.json` (§2, §3.5, §4, §5.3, §5.4): `node corpus_ctl.js gate guild bnet`.
* `ride.js` → `ride.json` (§5.6).
* `sim/mkengine.js` (generates `sim/engine-v2.js` from the snapshot engine), `sim/simrun.js <out> <variant>
  [path=value…]`, `sim/rungate2.sh` (the 36 gate runs), `sim/cmp3.js` (§6.2 table). Variants: `base bv1 slice240 all-v1
  bcond gcseq gcs6 m1 c4 tailm sortpack bnet560 all-v2`.

## References

1. P. Wuille et al., minisketch (PinSketch library), README. https://github.com/sipa/minisketch
2. O. Osuntokun, A. Akselrod, J. Posen, BIP 158, "Compact Block Filters for Light Clients" (Golomb-coded sets,
   P = 19, M = 784,931). https://github.com/bitcoin/bips/blob/master/bip-0158.mediawiki
3. F. Putze, P. Sanders, J. Singler, "Cache-, hash- and space-efficient Bloom filters", WEA 2007 (Golomb-compressed
   sets).
4. T. M. Graf, D. Lemire, "Xor Filters: Faster and Smaller Than Bloom and Cuckoo Filters", ACM JEA 25, 2020
   (capacity 1.23n + 32). https://arxiv.org/abs/1912.08258
5. T. M. Graf, D. Lemire, "Binary Fuse Filters: Fast and Smaller Than Xor Filters", ACM JEA 27, 2022; sizing in the
   reference `xor_singleheader` implementation. https://arxiv.org/abs/2201.01174
6. P. C. Dillinger, S. Walzer, "Ribbon filter: practically smaller than Bloom and Xor", 2021.
   https://arxiv.org/abs/2103.02515
7. M. A. Bender et al., "Don't Thrash: How to Cache Your Hash on Flash", PVLDB 5(11), 2012 (quotient filter).
8. M. Mitzenmacher, "Compressed Bloom Filters", IEEE/ACM ToN 10(5), 2002.
9. D. Wagner, "A Generalized Birthday Problem", CRYPTO 2002 (additive-hash collisions).
10. Density 1 (this team), `1-corpus-entropy.md`: corpus, field entropy, frame fill.
11. Phase 4 reports 2 (wire encoding), 3 (reconciliation), 5 (traffic model) in `docs/phase4-research/`.
