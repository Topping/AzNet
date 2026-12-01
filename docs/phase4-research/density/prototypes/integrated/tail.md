
---

## 3. Integrated prototype and the corpus round trip

### 3.1 What runs

`wire2.lua` is the envelope lane's `env2.lua` with every change marked `INT:` or `VERIFIER FIX`; it loads the control
lane's `proto.lua` (GCS, `Mix`, `SaltKeys`) and the text lane's `AzText.lua` + `AzTextModel_o2m_pack.lua` unchanged.
Lua 5.1 rules hold (static scan `lint51.js`: no 5.2+ syntax in `wire2.lua`, `corpus2.lua`, `fuzz.lua`, `proto.lua`,
`AzText.lua`); it runs in the snapshot's wasmoon (Lua 5.4) with a LuaBitOp-like `bit` shim. Not run on a real 5.1.

Pipeline per run (`prep2.js` → `corpus2.lua` via `run2.js`):

1. Split the run into payloads per destination stream (sender, channel, receiver): single frames, M parts,
   reassembled C sequences (envelope lane's method).
2. Annotate control payloads with what v1 bytes do not carry (`prep2.js`): the beacon form by the control lane's
   pub rules (full / no-pub / short), the `holdsYourKey` bit, a pin check; for each summary the Bloom's **yes-set over
   the run's whole item universe** (salted SHA-256 positions exactly as `Crypto.bloomPositions`, shard by byte 9 of
   SHA-256(id:ts) as `Store`), plus a sample of no-answers.
3. Decode every payload with the addon's patterns (`Sync.lua` B/S/W `string.match` patterns and `Wire` unescaping,
   copied into `wire2.lua` §11), transcode to v2 parts: v2T envelope (lossless), v3 envelope (new form; crypto bytes
   are stand-ins of the exact sizes, as the corpus crypto is the sim's stand-in), BEACON, SUMMARY (GCS built from the
   yes-set's `idx.hk` values), PULL.
4. Pack each stream with `W2.Pack` (first fit within the window, as `Wire.Flush`), at windows 0 s and 5.3 s, with the
   corpus's synthetic text and with **real text** (each P/R text replaced by a forum/Reddit test-split text of the same
   raw length, PackText applied: the text lane's §5.1 method), for v2T and v3. Today's v1 rules are packed the same way
   as the baseline (at 0 s they give 468,633 messages against the corpus's 469,095).
5. Decode every frame with `W2.DecodeFrame`, reassemble chunks, and compare.

### 3.2 What "equal" means

| payload | equal when |
|---|---|
| E, v2T | the decoded item rebuilds **today's v1 envelope bytes exactly** (`V1Encode(ToV1(item)) == original`), so the addon's own decoders, signature, id and digest see the same thing; with real text (size variant), every field equals the substituted item |
| E, v3 | the v3 canon (everything the v3 signature covers: kind, app hash, ts, author, body fields, nonce/ext) and the key and signature bytes are equal. Real-crypto validity of v3 is shown in the fuzz harness (128/128 signed originals verify; 150/150 items of the unmutated frames decode and verify) |
| B | scope, digest, holdsYourKey, and (unless short) count16, 8 bucket sums (sum 8 derived from the digest, checked equal) and 8 bucket counts; full form: pub, `KeyId(pub)` = the v1 kid, feature word; pub-less forms: the receiver pinned **this** pub from an earlier full beacon of the sender (oracle in `prep2.js`: 62,085 checked, 0 wrong; broadcast pub-less beacons rely on the every-4th rule: inference). maxTs is dropped (never read, code) |
| S | Q/A, digest, shard index/bits, shardSum, shardCnt, addressee (as its 3 B hash) equal; salt is re-drawn (16 bits); the set: **every key the Bloom answered "have" is answered "have"** (no false negatives), extra yes-answers counted against the GCS's 2^−P rate |
| W | the 4-byte prefixes equal the first 4 raw bytes of each requested id; addressee hash equal |

### 3.3 Results (measured: corpus2.lua, prep2.js)

| run | payloads | E / B / S / W | transcode fails | frames decoded | entries compared | mismatches | decode errors | NUL in frame | frame > 250 B | first byte < 0x80 | escape-form frames | GCS members (false neg.) | GCS fp / expected (probes) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| guild | 100,059 | 70,915 / 15,081 / 13,495 / 568 | 0 | 541,126 | 806,550 | **0** | 0 | 0 | 0 | 0 | 0 | 1,255,930 (0) | 2,874 / 2,835 (317,382) |
| bnet | 164,389 | 110,974 / 32,211 / 20,757 / 447 | 0 | 892,591 | 1,331,300 | **0** | 0 | 0 | 0 | 0 | 0 | 1,455,243 (0) | 3,116 / 3,108 (497,047) |
| gate | 303,718 | 213,052 / 51,872 / 38,469 / 325 | 0 | 1,584,288 | 2,433,258 | **0** | 0 | 0 | 0 | 0 | 0 | 3,599,841 (0) | 7,333 / 7,566 (838,352) |
| **all** | **568,166** | 394,941 / 99,164 / 72,721 / 1,340 | **0** | **3,018,005** | **4,571,108** | **0** | **0** | 0 | 0 | 0 | 0 | 6,311,014 (**0**) | 13,323 / 13,509 |

* The Bloom rebuilt from its yes-set equals the original bit array in **72,721 / 72,721** summaries, so the yes-set
  is exactly what each summary said (measured: prep2.js). Mean yes-set 70–94 keys per summary.
* Receiver clock +150 s (guild, all frames): 0 mismatches (measured: `run2.js guild 0 150`).
* The mask fallback never triggered on real traffic (0 escape-form frames, 0 mask splits); it is exercised by
  `smoke.lua` and the fuzz category `allHigh`.
* CPU (wasmoon, no native `bit`): encode 0.014–0.016 ms per part, unmask + decode 0.046–0.056 ms per frame, text
  coding included (measured).

---

## 4. Fuzz (measured: fuzz.lua, seeds 11 and 12, 165,000 frames each)

Base material: 129 items signed with real keys (16 authors, P/R/V/D, today's signature for v2T, key-prefixed v3,
one chunked post), packed with text coding, plus beacons, summaries (n = 0…239) and pulls: 92 base frames.
Receiver model per frame: `DecodeFrame` → chunks fed to reassembly (3 open per sender) → reassembled bytes decoded
once. Timing is a JS high-resolution clock around each frame.

| category | what | frames | Lua errors escaping | items decoded | max ms per frame | max decoded bytes |
|---|---|---|---|---|---|---|
| random | 1–250 random bytes | 30,000 | 0 | 396 | 0.54 | 239 |
| randomMasked | random raw, validly masked | 30,000 | 0 | 833 | 0.86 | 243 |
| bitflip | 1–8 bit flips in a real raw, re-masked | 30,000 | 0 | 37,619 | 1.06 | 1,273 |
| frameflip | one random byte in the masked frame (NULs, v1-looking first bytes) | 30,000 | 0 | 44,270 | 1.48 | 1,369 |
| truncate | real raw cut short | 30,000 | 0 | 10,859 | 1.00 | 285 |
| extend | real raw + 1–40 random bytes | 30,000 | 0 | 49,905 | 1.91 | 1,309 |
| lengthLie | control items whose varint length is 0, 1, exact, +1, +50, 127, 128, 16,383 or 2^21−1 | 30,000 | 0 | 4,100 | 0.83 | 340 |
| textBomb | a real P item cut inside its coded text + random coded bytes | 30,000 | 0 | 10,926 | 1.04 | 325 |
| maxStrings | 70-char name, 255 B app and board, 400 B title, long body: chunked | 30,000 | 0 | 4,193 | 1.40 | 2,079 |
| unknownNested | kinds 5/6, GREASE, EXT, LEGACY holding a v2 frame, chunk inside chunk | 30,000 | 0 | 9,917 | 1.00 | 305 |
| allHigh | frames of bytes 0x80..0xFF only; 128-high-value raws; escape form | 30,000 | 0 | 1,671 | 1.00 | 379 |
| **all** | | **330,000** | **0** | 174,689 | **1.91** | **2,079** |

* **Signatures:** every decoded item whose signed content differs from all originals was verified with real crypto
  (today's `C.Verify` for v2T, the key-prefixed v3 verify): **12,689 checked, 0 accepted**; 22,370 decoded items were
  unchanged (a flip in a transport-only field that decoded to the same signed content). 0 malformed items reached the
  verifier (after the fix below).
* **Bug found and fixed:** the ledger decoder accepted value code 3 (reserved) as `nil`, which crashed the canon
  builder downstream. `decodeItem` now rejects it as V does.
* **Bounds:** 0 frames over 2 ms (mean 0.045 ms); output per frame ≤ 2,079 B (a reassembled 8-chunk item), else
  ≤ 1,369 B. Worst text decode on 3,000 random coded streams of 16–240 B under the integrated caps: 0.47 ms, ≤ 680 B
  out; the same 240 B streams with field caps only: 0.57 ms. The verifier measured 1.0–1.4 ms for adversarial
  1,020 B decodes; with the 8 × len + 32 cap a 1,020 B decode needs a ≥ 124 B stream, so the per-frame text decode
  stays near 1 ms in wasmoon and counts against the 2 ms budget like a verify (inference).
* Real verify 4.1 ms per item (v2T and v3 mixed; wasmoon without native `bit`), sign 3.3 ms.

---

## 5. Net effect

### 5.1 Bytes per item, alone in a frame (mask byte included; pooled over the runs; measured)

| kind | n | today | v2T, no text coding | v2T | v3 | v3, author already in frame | real text: today | real text: v2T | real text: v3 |
|---|---|---|---|---|---|---|---|---|---|
| V | 245,708 | 98.2 | 78.9 | 78.9 | **71.4** | 35.0 | | | |
| R | 68,587 | 157.2 | 120.3 | 101.3 | 92.7 | 56.7 | 164.9 | **101.9** | **93.2** |
| P (per transmission, chunked ones whole) | 80,646 | 234.2 | 206.6 | 136.0 | 127.2 | 90.8 | 262.1 | **142.3** | **133.6** |
| B, all forms | 99,164 | 81.0 | **44.2** | | | | | | |
| B full (29%) / no-pub (71%) / short (0.1%) | | 78.6 / 82.0 / 79.8 | 62 / 37 / 13 | | | | | | |
| S | 72,721 | 159.5 | **110.0** | | | | | | |
| W | 1,340 | 23.3 | **10.3** | | | | | | |

Real text: P 172 raw chars → PackText 161 B → coded ≈ 68 B; R 50 → 46 → ≈ 20 B; the coded form was chosen for 100% of
P and 98% of R items. Against the lanes: V v3 is 71.4 B instead of the R-form's 63.5 (verifier fix: +8 B); B is
44.2 B instead of the control lane's 39.0 (+4 B bucket counts, +2 B control byte and length, +1 B feature word, no
escapes); S is 110.0 B instead of 106.4 (fp never above 1.6%, 18 B header).

### 5.2 Messages and bytes, whole corpus (measured; change against today's rules at the same window)

| window | text | v1 messages | v2T msgs | v2T payload | v2T charged | v3 msgs | v3 payload | v3 charged |
|---|---|---|---|---|---|---|---|---|
| 0 s | synthetic | 468,633 | −8.0% | −34.2% | −29.0% | −8.7% | −38.4% | −32.4% |
| 0 s | real | 488,881 | **−11.2%** | **−35.9%** | **−30.9%** | **−12.0%** | **−39.9%** | **−34.3%** |
| 5.3 s | synthetic | 453,789 | −27.7% | −34.6% | −33.3% | −30.4% | −38.8% | −37.2% |
| 5.3 s | real | 471,151 | **−29.6%** | **−36.3%** | **−35.0%** | **−32.3%** | **−40.4%** | **−38.8%** |

Per run (real, 0 s, v3 charged): guild −34.8%, bnet −37.1%, gate −32.5%; at 5.3 s −38.9%, −41.7%, −37.0%
(measured). Window 0 s = only what today's Flush could have packed together; 5.3 s = one message token, an
optimistic proxy for the queue (envelope lane §8.3).

### 5.3 Per kind (gate run, real text) and per client on report 5's mix

Bytes per kind (measured) and per-client B/s = report 5's per-kind payload × the measured ratio (inference). Framing
= M part headers + C headers today, mask bytes + chunk headers in v2.

| kind | today B/s (report 5) | v2T ratio | v3 ratio | v2T B/s (0 s) | v3 B/s (0 s) |
|---|---|---|---|---|---|
| B | 4.11 | 0.545 | 0.545 | 2.24 | 2.24 |
| S | 5.52 | 0.717 | 0.717 | 3.96 | 3.96 |
| W | 0.01 | 0.383 | 0.383 | 0.00 | 0.00 |
| P | 7.62 | 0.545 | 0.509 | 4.15 | 3.88 |
| R | 5.06 | 0.607 | 0.556 | 3.07 | 2.81 |
| V | 11.87 | 0.793 | 0.717 | 9.41 | 8.51 |
| framing | 0.84 | 0.268 | 0.265 | 0.22 | 0.22 |
| **payload** | **35.0** | | | **23.1** | **21.6** |
| msg/s (window 0 s / 5.3 s) | 0.229 | | | 0.207 / 0.164 | 0.205 / 0.158 |
| **charged** (0 s / 5.3 s) | **44.2** | | | **31.3 / 29.5** | **29.8 / 27.8** |

Messages per kind (byte-share apportioned, gate, real, 0 s): P 46,557 → 31,691 (v2T) / 31,340 (v3): text coding
takes most posts out of chunking; V 83,378 → 80,534 / 79,397; B and S messages fall only with the window
(5.3 s: B 42,766 → 36,149, S 37,860 → 32,866), because at 44 B and 110 B they ride with content (measured).

### 5.4 Dynamic: the control lane's parametrised engine (gate point, 20,000 players, 100% adoption, 900 s)

`sim/mkint.js` generates `engine-int.js` from the control lane's `engine-v2.js` (+ the mask byte on frames without
companions) and `simint.js` from its `simrun.js` (+ variants `int2`, `int3`). Integrated sizes: mask byte 1, 0 B per
part, chunk header 3, 246 B slices, tails ride; BEACON 61 / 36 / 12 B by the same pub rules; SUMMARY
18 (+3 GUILD) + ⌈n(P + 1.58)/8⌉ with the P rule of §2.4 and fp 2^−P; PULL 7 (+3); envelope sizes from the §2.3
layout with the sim's names in the 5-bit codec and text = 0.421 × the engine's PackText bytes + 2 (o2m_pack on real
text: text lane §2, consistent with §5.1). base_s1 reproduces the control lane's base exactly (37.96 / 47.74 /
0.2445 / 11.38); base seeds 2 and 3 are the control lane's runs of the same engine. Mean of seeds 1–3, Δ = mean of
paired per-seed changes (measured: `sim/rungate.sh`, `sim/cmp.js`):

| variant | payload B/s | Δ | charged B/s | Δ | msg/s | Δ | control B/s | Δ | B / S B/s | P / R / V B/s | convergence | items |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| base | 35.13 | — | 44.33 | — | 0.2301 | — | 11.01 | — | 4.65 / 6.32 | 7.49 / 4.88 / 11.16 | 91.6% | 312 |
| control lane all-v2 (for reference) | 30.29 | −13.8% | 38.98 | −12.0% | 0.2174 | −5.5% | 6.48 | −41.2% | 2.46 / 3.99 | 8.88 / 5.11 / 11.47 | 92.2% | 313 |
| **integrated v2T** | **25.26** | **−28.1%** | **33.15** | **−25.2%** | **0.1974** | **−14.2%** | 7.77 | −29.5% | 2.88 / 4.87 | 3.93 / 3.41 / 10.21 | **94.6%** | 330 |
| **integrated v3** | **23.82** | **−32.2%** | **31.59** | **−28.7%** | **0.1943** | **−15.5%** | 7.89 | −28.4% | 2.90 / 4.98 | 3.69 / 3.08 / 9.23 | **95.0%** | 329 |
| v2T + BNET 560 B (seed 1) | 27.77 | −26.8% | 35.03 | −26.6% | 0.1815 | −25.8% | 8.34 | | | | 94.0% | 368 |
| v3 + BNET 560 B (seed 1) | 26.65 | −29.8% | 33.97 | −28.8% | 0.1829 | −25.2% | 8.62 | | | | 94.3% | 374 |

* Dynamic and static agree within a few points (static −34/−38% payload at 0 s; dynamic −28/−32%): the sim's
  posts are shorter than the corpus's, and clients that converge faster publish ≈ 5% more items (content
  generation depends on what a client has seen), which the paired Δ does not normalise (inference).
* Control B/s is higher than the control lane's all-v2 (7.8 vs 6.5): +4 B bucket counts (verifier), the fp ≤ 1.6%
  rule and the 2 B control item header, and 5% more sync sessions from the extra items.
* The p99 whisper rate stays at the client ceiling (0.17/s) in every variant, as in reports 4 and 5.

### 5.5 Waterfall: which technique contributes how much (measured: corpus2.lua waterfall mode, all three runs)

Cumulative; each step adds one technique to the one above (B, S, W travel as LEGACY items until their step).

| step | payload, 0 s | charged, 0 s | messages, 0 s | payload, 5.3 s | charged, 5.3 s | messages, 5.3 s |
|---|---|---|---|---|---|---|
| a. today (v1 rules) | — | — | — | — | — | — |
| b. **mask frame + bundle + binary envelope (v2T)**: no tabs, no `W.Esc`, no M part headers, 3 B chunk headers, 246 B slices, tails ride, header bit-packing, ts10/ts21, raw ids, parent = root bit, 5-bit names, app/board tables, pow varint | **−13.7%** | **−12.0%** | −5.0% | −14.1% | −14.8% | **−17.7%** |
| c. + text coding (o2m_pack) | −25.8% (**−12.1**) | −22.9% (−10.9) | −11.0% (−6.0) | −26.2% (−12.1) | −26.4% (−11.6) | −27.2% (−9.4) |
| d. + BEACON item (binary, conditional pub) | −30.9% (−5.1) | −26.9% (−4.1) | −11.1% (−0.1) | −31.3% (−5.1) | −30.8% (−4.3) | −28.5% (−1.3) |
| e. + SUMMARY (GCS) + PULL | −35.9% (−5.0) | −30.9% (−4.0) | −11.2% (−0.1) | −36.3% (−5.0) | −35.0% (−4.2) | −29.6% (−1.1) |
| f. + v3 signature (key-prefixed, 64-bit challenge) | **−39.9%** (−4.0) | **−34.3%** (−3.4) | **−12.0%** (−0.8) | **−40.4%** (−4.1) | **−38.8%** (−3.8) | **−32.3%** (−2.7) |

Real text; points in brackets = the step's own share. With the corpus's synthetic text step c is −9.5 points
(payload, 0 s) and the total −38.4%. **Staging (inference):** b + c need no new signing domain (v2T is lossless) and
carry 2/3 of the gain; d + e are one control-plane change (both ends: GCS positions from `idx.hk`, which also removes
≈ 86 ms of SHA-256 per summary, control lane §3.1); f is a signing wave and the smallest step.

### 5.6 Against the floor

The entropy audit (report 1 §4) puts the information a client must send, frame decodable on its own ("std"), at
16.8 B/s with the corpus's synthetic text and 19.7 B/s with its realistic-text estimate (0.55 × 8 bits/char). Three
corrections make it a floor for this format (inference):

| | B/s |
|---|---|
| audit, std, realistic text | 19.7 |
| − signature at the v3 size (191 bits instead of 254; 0.183 envelope tx/s) | −1.5 |
| + pub at a practical encoding (189 bits instead of 127; no compact encoding exists, envelope lane §4.3) | +1.8 |
| − text at the best measured static model (order-4, 2.56 bits/char, text lane §2) instead of 4.4 bits/char | −1.7 |
| **floor** | **≈ 18.3** |

| kind | floor B/s | v3 B/s (0 s) | gap | what the gap is (inference) |
|---|---|---|---|---|
| V | 7.1 | 8.5 | +1.4 | author name 10.4 B where ≈ 1 B is new (pub determines the author, but only with state); header bits; 1 B mask on lone votes |
| S | 2.5 | 4.0 | +1.4 | GCS 1.58 bits/key above the approximate-membership bound; fp held ≤ 1.6% (below today's Bloom at large n); 18 B header (salt, shard check, n) |
| P | 3.4 | 3.9 | +0.5 | name, chunk headers; coder at 3.14 not 2.56 bits/char |
| R | 2.4 | 2.8 | +0.4 | name, coder rate |
| framing | 0.1 | 0.2 | +0.1 | 1 mask byte per message |
| B | 2.8 | 2.2 | −0.5 | below "std": the pub is left out using the listener's pin (state) |
| **total** | **18.3** | **21.6** | **+3.3** | v3 is at 85% of the floor's efficiency (18.3 / 21.6); today 52% |

* The "state" floor (receiver may use what it provably holds) is ≈ 13 B/s on the same corrections (audit 13.4 with
  synthetic text). The ≈ 8 B/s between it and v3 are names, keys and ids the receiver already holds, and the
  20–25% of unicast envelope bytes that are whole redundant deliveries (audit §6). Stateless frames can not drop them;
  that is the reconciliation design's lever (report 3, D1–D3), not the encoding's.
* Beyond the floor of this traffic: vote ledgers (12 B per vote, envelope lane §7) change the item model, and large
  BNET frames (§5.4: −25% messages) change the channel; both are outside "information per byte".

---

## 6. Verifier findings and how they are folded in

| # | Finding | Fix in the integrated format | Tested |
|---|---|---|---|
| 1 | Mask fallback emits a 251 B frame for a 249 B raw with all 128 high bytes | escape form only for raw ≤ 248 B; packer moves the last part to the next frame, chunks a lone 249 B item, shortens a chunk slice by 1 B (§2.1) | `smoke.lua`, fuzz `allHigh`, corpus (0 frames > 250 B) |
| 2 | ts10 chosen at enqueue can go stale; deferred frames decoded against a later now | frames are built at send (`Wire.Flush`); `deferredIn` records arrival `A.Now()` and decodes against it (§2.8) | corpus at +150 s receiver skew: 0 mismatches; design rule for the addon |
| 3 | v3 keyless challenge + R-form: cross-key malleable; canon ambiguity; digest key over a non-canonical form; PoW/kid after recovery | key-prefixed `e8 = H8(R ‖ pub ‖ canon)`, pub on the wire (48 B, +8 B vs R-form; 24 B back-referenced), s < q required, canon presence byte + length-prefixed ext, digest key over `e8 ‖ s16`, PoW over canon without kid, checks in today's order (§2.6) | real-crypto fuzz: 128/128 originals verify, 0 of 12,689 mutated items accepted |
| 4 | text Encode fails on bytes 0x00/0x01 present in signed bodies; worst expansion 2.63×; adversarial decodes 1.0–1.4 ms | any encode failure → literal; coded only if shorter; decode-cost cap 8 × len + 32 per field, plus field caps 400 / 1,400 B (§2.5) | fuzz `textBomb`: max 1.04 ms per frame; worst random stream 0.47 ms |
| 5 | 4-bit bucket counts weaken the shard-subset check (Σ cnt mod 256) | bucket counts stay 8 bits (+4 B per sketch beacon) | corpus: counts compared exactly |
| 6 | GCS fp flat for n = 1..1,500; ≈ 239 keys per frame at P = 6 | adopted; n ≤ 255 in a 1-byte field, more keys → more shards | corpus: 0 false negatives, fp 13,323 vs 13,509 expected |
| 7 | BNet high-byte safety rests on a code comment | listed as an in-game check (§7) | — |

---

## 7. Assumptions that still need the real game

1. **High bytes and control bytes on every channel.** v2 frames start with 0x80–0xFF (or 0x02) and carry arbitrary
   bytes 0x01–0xFF, including `|`, `\t`, 0x7F and invalid UTF-8. Today only `W.Esc` output (also high bytes) and the
   comment at `Wire.lua:7` speak for it. Check `SendAddonMessage` (GUILD, PARTY, RAID, WHISPER) and `BNSendGameData`
   on Forever with all 255 byte values, frames of only high bytes, and 250 B frames; confirm that nothing is
   transcoded, trimmed or rejected (whitespace at the end, `|` sequences, UTF-8 validation).
2. **BNet frame limit and throttle** for `BNSendGameData` (E1 / BIGBN: −25% messages in the sim, §5.4).
3. **`GetServerTime()` agreement between clients** (ts10 slack 167 s / 196 s; ts21 ±900 s margin) and how long a
   lockdown can defer inbound frames (arrival time recorded, §2.8).
4. **Lua 5.1 + C `bit` timings.** Every CPU number here is wasmoon (Lua 5.4 in WebAssembly, `bit` shimmed): codec
   0.014 ms per part and 0.05 ms per frame; text decode ≤ 0.6 ms per item (≈ 1 ms adversarial, verifier); real
   verify 4.1 ms; sign 3.3 ms. Measure in game against the 2 ms per-frame budget, including the text decode.
5. **Text table memory and load time** in WoW: o2m_pack is 61 KB of Lua source, 0.07–0.7 MB at run time (text lane
   §3); and its ratio on real AzNet text (planning 0.45–0.50 against 0.39 here, text lane §4.1).
6. **Real names** (13–18 chars) for the 5-bit codec: −6.3 B per name against the sim's −2 B (envelope lane §4.2).
7. `string.char(unpack(t, i, i + 199))` in the text decoder and the 200-argument slices: within 5.1's limits on paper,
   not run on 5.1.
8. Whether HEAD clients really ignore every v2 frame quietly (code says yes: no tag matches, `lastRxAt` and crowd
   counters are touched) — check with a mixed-version party.

---

## 8. Scripts and data

Folder: `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\integrated\`
(the snapshot it runs against: `..\..\aznet-head\`, read only).

| file | what |
|---|---|
| `wire2.lua` | the integrated codec: frame mask + fallback, bit I/O, names, E items (v2T, v3) with text coding, control items (EXT, CHUNK, LEGACY, HOP, CHUNK+, BEACON, SUMMARY, PULL, GREASE), kinds 5/6 skipping, `DecodeFrame`, first-fit `Pack`, reassembly, v1 decoders/encoders, v3 canon, feature word / `Choose` |
| `host.js`, `runlua.js` | wasmoon host (snapshot Base.lua + Crypto.lua, control `proto.lua`, text `AzText.lua` + model, `bit` shim); run any Lua file |
| `prep2.js` | per-run payload streams + beacon form / pin oracle + Bloom yes-sets → `data/<run>.payloads.txt`, `.keys.txt`, `.prep.json` |
| `realpool.js` | real-text pool (text lane test split, English) → `data/realpool.txt` |
| `corpus2.lua`, `run2.js` | round trip + packing (`node run2.js <run>`), receiver skew (`node run2.js <run> 0 150`), waterfall (`node run2.js <run> 0 0 wf`) → `data/<run>.int.json`, `.skew150.int.json`, `.wf.int.json` |
| `fuzz.lua`, `fuzz.js` | `node fuzz.js 165000 3000 <seed> _s<seed>` → `data/fuzz_s11.json`, `fuzz_s12.json` |
| `smoke.lua` | hand checks incl. the 249 / 248 B all-high-byte mask cases |
| `summarize.js` | tables of §3–§5 → `data/tables.md`, `data/proj.json` |
| `sim/mkint.js`, `sim/sim-int-sizes.js` | generate `sim/engine-int.js` and `sim/simint.js` from the control lane's engine and runner |
| `sim/rungate.sh`, `sim/cmp.js` | the 9 gate runs → `sim/g/*.json`, `sim/summary.json` |
| `lint51.js` | static Lua 5.1 syntax scan |

```
node prep2.js gate; node realpool.js                     # per run; ≈ 1–2 min
node run2.js gate                                        # round trip, ≈ 10 min (guild 3.5, bnet 6)
node run2.js gate 0 0 wf                                 # waterfall
node fuzz.js 165000 3000 11 _s11                         # ≈ 40 s
bash sim/rungate.sh; node sim/cmp.js                     # ≈ 3 min on 4 parallel runs
node summarize.js
```
