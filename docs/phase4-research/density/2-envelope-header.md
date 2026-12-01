# Density 2: the E envelope (P/R/V/D) and its header, bit by bit

Density team, member 2 (envelope lane). Goal: minimum bytes per item and maximum items per 250 B message for the
signed envelope, without weakening what the signature covers, without cross-message state, and inside WoW's Lua 5.1
CPU budget. **Design and prototype only:** no addon, test, budget or scenario file was changed. The prototype and all
data live in the session scratchpad (§10).

Tags: **(measured)** = produced by the prototype over the density corpus (`density/corpus`, the three real-Lua runs
`guild`, `bnet`, `gate`) or by a benchmark in §10; **(code)** = read off the HEAD snapshot; **(inference)** = arithmetic
or judgement.

---

## 0. The short version

* **Two tiers.** **v2T** re-encodes today's envelope *losslessly* (the store sees exactly today's strings; signatures,
  ids and digests unchanged). **v3** adds a new signed form: a 64-bit Schnorr challenge over a keyless hash, so the
  same signature travels as a 24 B e-form or a 40 B key-recovering R-form, plus app on V/D and PoW folded into ts.
* **Round trip on the whole corpus:** 395k envelope transmissions (guild 70.9k, bnet 111k, gate 213k) transcoded with
  **0 failures**; every v2T/v3 frame produced by the repacker (3.41M item decodes over 3 runs × 3 windows × 2 formats)
  decoded back **with 0 mismatches**; v2T items re-encode to the **byte-identical v1 frame** (measured).
* **Bytes per item** (one item alone in a frame, mask byte included; measured, gate run, sim names of 11.4 chars;
  last column from the real-crypto test with 13–18-char names, whose P/R test texts are shorter than the corpus's):

  | Kind | Today | v2T | v3 (R-form) | v3, author already in frame (e-form) | v3, real names |
  |---|---|---|---|---|---|
  | V | 98.3 | **79.1 (−20%)** | **63.5 (−35%)** | **35.0 (−64%)** | 64.6 |
  | R | 158.8 | 121.9 (−23%) | 104.8 (−34%) | 76.3 | 95.2 |
  | P (per transmission, incl. chunked) | 220.5 | 193.0 (−12%) | 175.8 (−20%) | 147.3 | 154.1 |
  | L ledger, 20 votes | — | — | 240 (12 B/vote) | — | 240 |

* **Votes per 250 B message** (measured, prototype packer): today **2**; v2T **3**; v3 **4** distinct voters with
  names ≤ 15 chars (3 at 17 chars); v3 one voter **6**; **ledger 21** (72-bit targets) or **31** (48-bit).
* **Messages and charged bytes, all traffic** (B/S/W carried unchanged as LEGACY items; each destination stream
  repacked; baseline = today's rules under the same window; ranges over the three runs; measured):

  | Window | v2T messages | v2T charged | v3 messages | v3 charged |
  |---|---|---|---|---|
  | 0 s (same tick only) | −2.7 to −4.3% | −11.4 to −12.4% | −3.7 to −5.9% | −17.9 to −19.8% |
  | 5.3 s (one message token) | −16.7 to −18.5% | −14.4 to −15.7% | **−21.7 to −23.7%** | **−21.7 to −23.9%** |

* **Ranked levers** (by measured effect on the binding resources):
  1. **Bundle frames with a 1-byte mask** (no tabs, no `W.Esc`, no M part headers, 4 B chunk headers, chunk tails
     riding with other items): −11 to −14 B per item, and the precondition for every packing gain; the size is
     deterministic, so the packer never measures after escaping.
  2. **v3 R-form signature**: −16 B on every envelope (no pub on the wire); recovery costs +5% CPU against today's
     verify, the e-form verify −18%.
  3. **ts10 / ts21 against the receiver's clock**: −5.75 B per item; 95–98% of items use the 10-bit form.
  4. **Raw ids + parent = root bit**: −4 B per reference, −9 B more on top-level replies.
  5. **5-bit name codec**: −2 B on sim names, **−6.3 B on real 17-char names**.
  6. **Per-voter ledgers**: 12 B per vote, 21 per message, the only lever that moves votes per message by 10×; needs
     teammate 3's data model.
  7. Author-as-sender elision and intra-frame back-references: cheap and correct, but **rare on this traffic** (I = 1
     on 0.3–1.2% of items, back-references on 0.2–2.5% of votes), because ≥ 98% of envelope transmissions are relays
     and serves of other people's items.
* **Rejected after checking:** dropping the author because pub determines it (needs cross-message state; breaks
  `TRUST_DIRECT` and display), compressing pub below 24 B (no compact encoding exists for a prime-field subgroup),
  recomputing PoW at the verifier (attacker-controlled worst case), coarser ts resolution (breaks the LWW +1 rule),
  shorter ids (equivocation).
* **CPU** (wasmoon Lua 5.4, no `bit`): encode **0.017–0.020 ms per item**, unmask + decode **0.024–0.028 ms per
  frame** over all corpus frames: about 1% of one signature verification.

---

## 1. What an envelope spends today (code + measured)

`E \t kind \t author \t pub \t ts64 \t pow \t sig \t bodyWire`, every binary field through `W.Esc`. Measured over the
corpus (sim names, 11.4 chars on average):

| Field | Wire bytes today | Information actually needed | Note |
|---|---|---|---|
| tag `E\t` + kind + tab | 4 | 3 bits (+ class) | |
| author + tab | NL + 1 (12.4 sim, 14–19 real) | ≈ 4.3–5 bits per char (§4.2) | needed on every relayed frame (§4.1) |
| pub + tab | 24 + 0.28 escape + 1 | 189 bits (§4.3) | elidable only by back-reference or key recovery |
| ts64 + tab | 7 | ≤ 21 bits stateless, ~10 bits for fresh items (§3) | |
| pow + tab | 2 (V/D: always `A`), 2.4 (P/R) | 0 (V/D); ~6 bits (P/R) | |
| sig + tab | 32 + 0.37 escape + 1 | 254.3 bits as (e, s) mod q (§5) | |
| P/R app + tab | 8 (`scrolls`) | ~1–3 bits with a table | V/D carry none today (§2 item 5) |
| ids (R root, parent; V/D target) | 13 each (12 b64 + tab) | 72 bits = 9 B | R parent = root in 100% of sim replies |
| V value | 2 (tab + `1`) | log2 3 = 1.6 bits | |
| escapes per envelope | 0.64–0.65 (measured) | 0 | variable: packing must measure after escaping |
| tabs per envelope | 8 (V/D), 10 (R), 11 (P) (measured) | 0 | |

---

## 2. Frame layer: one deterministic byte replaces tabs, `W.Esc` and the M part headers

### 2.1 The mask byte

Only NUL is forbidden on the channel (cited in report 2). Today's `W.Esc` (XOR 0x80 + escapes of NUL, `\1`, TAB) costs
1.17% on random bytes, **variable** per frame, and exists only because frames are tab-delimited.

**v2 frame = `k ‖ (raw XOR k)`**, where `k` is any byte value in 0x80..0xFF that does **not occur** in `raw`:

* `raw XOR k` contains a NUL exactly where `raw` contains `k`, i.e. never. Overhead: **exactly 1 byte per frame**, for
  any content, so the packer knows the wire size from the raw size (`raw ≤ 249` ⇒ frame ≤ 250) and never has to
  measure after escaping.
* A frame of ≤ 249 bytes holds at most 249 distinct values, so some `k` ∈ 1..255 is always free. Restricting `k` to
  0x80..0xFF fails only if `raw` holds all 128 high values (adversarial text); then the frame is `0x02 ‖ k ‖ raw XOR k`
  (2 bytes). With ~150 random crypto bytes per frame only about 57 of the 128 high values occur on average, so the
  fallback is reachable only by deliberately crafted text (inference).
* `k ≥ 0x80` makes every v2 frame start with a byte that no v1 frame starts with (v1 frames start with an ASCII tag
  letter + TAB), so v1 and v2 frames are told apart by the first byte, and a v1 node drops a v2 frame as an unknown
  tag. Bytes 0x01..0x08 stay reserved for future frame formats (`0x02` is the fallback above).
* CPU: one `string.find` per candidate `k` (a few tries on typical frames; inference) plus one `gsub` with a 256-entry
  table; the table per `k` is built lazily (with `bit.bxor` in WoW, arithmetic fallback elsewhere).
* Compared with COBS (also deterministic, but needs a tag byte on top: 2 B) and with yEnc/base-N (report 2), this is
  the minimum for this channel: 1 byte per frame can not be avoided without forbidding a byte value in the content.

### 2.2 Bundle frames instead of M frames

A v2 frame is a concatenation of **self-delimiting items**. E items have known layouts and need no length; control
items (kind 7) and future kinds (5, 6) carry a varint length so that unknown ones are skipped (must-ignore, report 4
M1). Today's M frame spends `M` + 4.2 B per part (measured by member 1); v2 spends 0 per E item.

### 2.3 Chunks

A payload larger than one frame (a long post) is cut into 246 B slices: `k` (1) + control byte `X/CHUNK` (1) +
`msgId 10 | idx−1 3 | tot−1 3` (2) + slice. **4 B of header instead of 10 B, 246 B slices instead of 215 B.** The last
slice is a `CHUNK+` control item with a varint length, so it **rides in a bundle frame** with other items for the same
destination instead of costing its own message (report 2 D3, done inside the v2 format). Reassembly is keyed by
(sender, msgId, tot) as today; the reassembled payload is parsed as a fresh bundle.

---

## 3. Item header: bit layout

Each item is a **bit stream** (MSB first) followed, after one alignment, by byte-aligned fields. Everything up to the
name is bit-packed so that small fields share bytes.

### 3.1 Bit stream

| # | Field | Bits | Values | Present when |
|---|---|---|---|---|
| 1 | **K** kind | 3 | 0 P post · 1 R reply · 2 V vote · 3 D delete · 4 L vote ledger · 5 G generic class-coded item · 6 reserved · 7 X control | always |
| 2 | **I** identity | 2 | 0 literal name + full key material · 1 author = server-authenticated frame sender (+ key) · 2 identity of the previous E item in this frame · 3 identity of item J | K ≤ 4 |
| 3 | **S** signature form | 1 | 0 today's signature (`AzNet-Env-v2`, pub + 128-bit e + s), transcoded losslessly · 1 v3 (§5.3) | K ≤ 4 |
| 4 | **T** time | 2 | 0 ts21 · 1 = previous E item's ts · 2 previous + d8 (two's complement) · 3 ts10 | K ≤ 4 |
| 5 | J | 4 | index (0–15) of an earlier E item of this frame | I = 3 |
| 6 | ts | 21 / 0 / 8 / 10 | per T (§3.3) | |
| 7 | **Ap** app | 3 | 0 same app as the previous app-carrying item (frame default: table entry 1) · 1–5 static table · 6 reserved (8-bit table index) · 7 escape | P, R; and every v3 kind |
| 8a | P: Bd, Tg, W | 2 + 1 + 1 | board 0 `tavern` · 1 table index (8 bits follow) · 2 literal (len8 + bytes) · 3 reserved; Tg tags present; W pow escape (v2: literal token; v3: explicit nonce) | K = P |
| 8b | R: Q, W | 1 + 1 | Q parent = root (parent omitted); W as above | K = R |
| 8c | V: Vv | 2 | 0 → 0 · 1 → +1 · 2 → −1 · 3 reserved | K = V |
| 8d | L: N, Wd | 5 + 1 | N = count − 1 (1–32 votes); Wd target width 0 = 72 bit, 1 = 48 bit | K = L |
| 9 | app escape | 24 / 8 + 8n | v3: 24-bit app hash; v2: literal slug | Ap = 7 |
| 10 | board ext | 8 / 8 + 8n | | Bd = 1 / 2 |
| 11 | **name** | 5 per symbol + 5 (END) | §4.2 | I = 0 |
| 12 | ledger values | 2 per vote | as Vv | K = L |
|  | *align to byte* | | | |

### 3.2 Byte fields

| Field | Bytes | Present when |
|---|---|---|
| key + signature | S0, I ≤ 1: pub 24 + e 16 + s 16 = **56** · S0, I ≥ 2: e 16 + s 16 = **32** · S1, I ≤ 1: R 24 + s 16 = **40** (R-form) · S1, I ≥ 2: e 8 + s 16 = **24** (e-form) | always |
| pow | v2: varint n of the canonical token `EncodeInt(n)` (1 B for n < 128, 2 B < 16384), or literal len + token when W = 1 · v3: varint nonce only when W = 1 | P, R |
| P body | varint len + title · varint len + body · [varint len + tags] | K = P |
| R body | root 9 · [parent 9 if Q = 0] · varint len + body | K = R |
| V / D body | target 9 | K = V / D |
| L body | N × target (9 or 6) | K = L |

A 12-char Base64 id is exactly 72 bits, so `B64Decode`/`B64Encode` is a bijection on canonical ids; anything else
(never produced by AzNet) makes the encoder fall back to a LEGACY item (§3.4), so the common case spends no flag bit.

### 3.3 Timestamps (stateless references only)

The only reference used is the **receiver's own clock**, which is `GetServerTime()` on both ends (code: `A.Now`) — no
beacon epoch, no "previous frame" (both would be cross-message state).

| T | Field | Reconstruction | Window | Encoder uses it when |
|---|---|---|---|---|
| 3 | ts10 (10 bits) | `base = now+256; ts = base − ((base − v) mod 1024)` | [now − 767, now + 256] | ts ∈ [now_send − 600, now_send + 60]: 167 s / 196 s of slack for delivery delay and clock offset |
| 0 | ts21 (21 bits) | `base = now+2047; ts = base − ((base − v) mod 2^21)` | [now − 24.2 d, now + 2047 s] | covers TTL 14 d + skew 300 s with 900 s margin each side |
| 1 | — | ts of the previous E item in the frame | | equal ts (vote bursts, ledgers) |
| 2 | d8 | previous + d, d ∈ [−128, 127] | | close ts |

* **Width actually needed.** TTL (1,209,600 s) + skew window (±300 s) < 2^21, so 21 bits are always enough; nothing is
  ever sent outside that window because receivers drop it. Fresh items (first hop, live relays, which member 1 found
  to carry 2.2 and 8.6 bits of ts information) fit in 10 bits.
* **Resolution.** Keep 1 s. Coarser units save ≤ 6 bits but break the LWW rule `ts = prev.ts + 1` for quick re-votes
  (`Store.CreateSigned`) and merge same-text posts made within one unit into one id (inference).
* **Failure mode.** A wrong reconstruction (true ts outside the window) changes the ts the verifier hashes, so the
  signature fails and the item is dropped (not negative-cached: sig failures never are, code). It can never make a
  stale item acceptable. The corpus decode was repeated with the receiver clock shifted by ±150 s: 0 mismatches
  (measured).
* ts is in today's signed string as decimal text; transcoding re-creates `tostring(ts)` exactly. In Lua 5.3+ hosts the
  decoder floors every read so that `tostring` prints `1700000027`, not `1700000027.0` (found by the prototype;
  irrelevant in WoW's 5.1).

### 3.4 Control items (K = 7), extension and versioning

| sub (5 bits) | Name | Layout after the control byte | Use |
|---|---|---|---|
| 0 | EXT | varint len + TLVs `(type 1, len 1, value)` | **signed** extensions for the next E item (scope, class hints, D's target ts, …); included verbatim in the v3 canonical form |
| 1 | CHUNK | msgId 10 · idx 3 · tot 3 · slice to end of frame | full chunk frames |
| 2 | LEGACY | varint len + a v1 payload | B/S/W (until their own compact forms ship) and any envelope the transcoder can not express |
| 3 | HOP | varint len + TLVs | **unsigned** hop-by-hop data (hop limit for ephemeral class, relay hints) |
| 4 | CHUNK+ | varint len + msgId/idx/tot + slice | a chunk tail riding with other items |
| 5–30 | reserved | varint len + bytes | skipped (must-ignore) |
| 31 | GREASE | varint len + random | keeps parsers honest (report 4 M6); never inside signed items |

* **Extension overhead.** 0 bytes when unused. The first signed extension on an item costs 1 (control byte) + 1
  (varint) + 2 per TLV + value. TLV types ≥ 0x80 are "critical": a node that does not know one drops the item instead
  of storing it with a meaning it does not understand (BGP/TLS split, report 4 M7).
* **Kinds 5 and 6** carry a varint length after their first byte, so a node can skip an item kind it does not know.
  Kind 5 (G) is the class-coded generic item of report 4 M2 / report 3 B1: first byte `101 ccc ss` = class (3 bits:
  ephemeral, register, log, counter, blob, …) + scope (2 bits: group, guild, friends, realm), then the same
  I/S/T/app/name/key fields as above and an opaque app body. Relays validate it generically. (Design only: the prototype parses kinds 5/6 by length and skips them.)
* **Version.** The frame format version is the first byte range (0x80–0xFF = this format; 0x01–0x08 reserved). Item
  formats evolve through kinds 5–7 and EXT, the signature through S and the signing domain string. Nothing here needs
  a new prefix (report 4 M5).
* **App table.** 5 codes in the header (3 bits) for the apps that matter most, frozen at launch; an 8-bit table code
  (Ap = 6) is reserved for a second, append-only table that a sender may use only on links whose beacon announced it
  (feature bit). Everything else uses the escape: in v3 a **24-bit hash** `H("AzNet-App-v1:" .. slug)`, which is also
  what the v3 signature covers, so relays never need the slug. Collision chance: N²/2^25 — 0.03% at 100 apps, 2.9% at
  1,000 apps (accidental). A deliberate collision costs 2^24 hashes (instant) but only mixes the two apps' items in
  each other's handlers and partitions, which apps must tolerate anyway (report 4 M3); 32 bits (+1 B) would make an
  accidental collision negligible (1.2 × 10⁻⁴ at 1,000 apps).

---

## 4. Identity fields

### 4.1 When can the author be left out?

* **Elision as sender (I = 1).** Only when the frame's sender is authenticated by the chat server (GUILD, PARTY,
  RAID, INSTANCE_CHAT, WHISPER) and equals the author. **Never on BNET**: there the name is resolved from
  `gameAccountID` through a cached friend-list lookup (`Y.ResolveBNetSender`, code) that can be stale or missing.
  Security is not at stake either way — the signature covers the full author string, so a wrong reconstruction only
  fails verification — but on BNET it would turn a cache miss into a lost item.
* **How often it applies:** **0.3–1.2% of envelope transmissions** in the corpus (author = server-authenticated sender on a non-BNET
  channel; `stats.js` and the packer's mode counts, measured). ≥ 98% of envelope transmissions are relays and serves
  of other people's items (member 1: serves after a summary are 69% of bytes), so elision saves 10–17 B on a small
  minority. It matters more for apps that broadcast their own items directly (report 3's ephemeral and guild-scope
  classes)..
* **"pub determines author" (member 1: author is 11.4 B redundant given pub).** True as a statistic, not usable on
  the wire: the receiver can only map pub → author with state from earlier messages (a cert or pin), which may be
  lost; `TRUST_DIRECT` promotion needs the *name* to equal the server-authenticated sender (`Store.IngestEnvelope`
  step 10, code); and the UI needs the name of authors it has never seen. The name stays on every frame where it can
  not be elided or back-referenced.
* **Back-reference (I = 2/3).** Name and key are taken from an earlier item in the same frame — the robust form of
  key caching, because the reference never leaves the message. On the corpus, with a 5.3 s packing window, 0.2–2.5% of votes and 0.5–1.8% of all items used it
  (measured): the corpus's streams rarely carry two items of one author together. It is the right tool for vote
  bursts by one user (6 votes per message instead of 4) and for serves of a prolific author's backlog, and it costs
  nothing when unused (the 2 bits of I are needed anyway).

### 4.2 Name codec (5-bit symbols in the bit stream)

| Symbol | Meaning |
|---|---|
| 0 | END |
| 1–26 | letter; upper case at the start of a word (string start or after a space), lower case elsewhere |
| 27 | space (next letter starts a word) |
| 28 | case flip for the next letter (`McDonald`) |
| 29 | digit + 4 bits |
| 30 | two-byte UTF-8 `0xC3 0x80+v` + 6 bits (à–ÿ, À–ß: Latin-1 accented letters on EU realms) |
| 31 | raw byte + 8 bits |

Lossless for any byte string (the encoder could fall back to raw bytes, but never needs to). WoW names are
letters-only and Title-case per word, so a real "First Last" costs 5 bits per character plus 5 for END:

| Names | Avg chars | Today (chars + tab) | 5-bit codec | Saved |
|---|---|---|---|---|
| sim `P<n> Realm<r>` (digits cost 9 bits) | 11.4 | 12.4 B | 10.4 B | 2.0 B |
| realistic Forever names, 13–18 chars | 16.9 | 17.9 B | 11.6 B (0.69 B/char) | **6.3 B** |

An order-0 static Huffman table over letters + space + END measured **4.34 bits per symbol** on the realistic list
(inference from the list's letter frequencies): ≈ 1.4 B more per name, at the cost of a trained table. Not worth it
before a real-name corpus exists.

### 4.3 pub (24 B) and the kid

* **The 24 B are the minimum for a key that travels.** pub is an element of the order-q subgroup of F_p*, p 189-bit.
  Member 1 counts it as 127 bits of entropy (there are only q ≈ 2^127.1 valid keys), but a prime-field subgroup has
  no compact encoding: mapping it bijectively onto Z_q is the discrete logarithm, and torus/trace compression only
  exists for extension fields. The residue is 3 spare bits in the top byte (p < 2^189) — not worth a layout special
  case.
* **kid is never sent** in E frames (code: derived as `KeyId(pub)`); in v3 it is derived from the recovered key.
  Beacons should derive it too (member 1: 7.1 B per beacon, 100% derivable).
* **Removing pub** is possible only two ways: back-reference inside the frame (§4.1) or a signature that lets the
  verifier recover the key (§5.3).

---

## 5. Signature

### 5.1 Today

`C.Sign` returns `e ‖ s`, 16 + 16 raw bytes, e = H(R ‖ pub ‖ m) mod q, s = k − x·e mod q (code). Both are uniform in
Z_q, q ≈ 2^127.14, so (e, s) needs 254.3 bits: **32 B is already the minimal encoding**; the only waste today is the
0.37 B of escapes and the tab. No (e, s) encoding of today's signature can be shorter, and today's e = H(R ‖ pub ‖ m)
can not support key recovery (the hash needs the key it would recover).

### 5.2 Short challenge (E6)

e = first 64 bits of the hash (not reduced mod q), s mod q: e 8 + s 16 = **24 B** (191.1 bits, so no packing trick
shaves the last byte; 56 bits of e would be needed for 23 B). Security is the 64-bit second-preimage bound, equal to
the Pollard-rho bound of the 128-bit subgroup and far above the real floor (189-bit field NFS) the threat model
already accepts (report 2 §5.3, cited). Do not go below 64 bits: at 48 bits a per-message forgery costs ~2^48 SHA-256,
hours on one GPU.

### 5.3 v3 = short challenge + keyless hash ⇒ one signature, two transmit forms

v3 signs **e = H8("AzNet-Sig-v3:" ‖ R ‖ canon)** — no pub in the hash — and **s = k − x·e mod q**. Because the hash
does not contain the key, the *same* signature can be sent in either form, chosen per frame by whoever transmits it:

| Form | Bytes | Verifier work | Used when |
|---|---|---|---|
| **e-form** `e8 ‖ s16` | **24** | R' = g^s · Y^e (64-bit exponent), compare H8 | the key is in the frame already: I = 2/3 back-reference |
| **R-form** `R24 ‖ s16` | **40** | Y = (R · g^(q−s))^(e⁻¹ mod q) (128-bit exponent + one inverse), then pin/trust check on Y | first item of an identity in the frame: replaces pub 24 + sig 32 = 56 |

* A verifier that checked the e-form holds R' (computed during the check), and one that recovered from the R-form
  holds e (one hash): **either side can re-emit the other form with no extra exponentiation**, so relays choose the
  cheapest form per outgoing frame.
* **Recovery is not authentication by itself:** any (R, s) recovers *some* key. What binds the item to its author is
  unchanged: the recovered key must be the one pinned/trusted for `(author, kid)` — exactly the check today's code
  does with the carried pub (an attacker can already sign anything with a key of their own under any name).
* **Dropping key-prefixing** (pub in the hash) loses only multi-user tightness, which Bernstein argues is not needed
  for Schnorr (report 2 [19], cited). Key-prefixing is what made today's signature non-recoverable.
* **DoS ordering.** Today the id (needs kid, one SHA-256) is computed before any crypto, so duplicates are cheap.
  With the R-form the kid needs the recovery. Fix without wire bytes: a bounded cache `(R ‖ s) → kid` (deterministic
  nonces make R unique per signed item): a duplicate costs one table lookup; a forged variant with the same (R, s) and
  a changed body recovers a different key and is rejected. ~2,000 entries × ~60 B ≈ 120 KB (inference).
* **PoW in the timestamp (§6).**

### 5.4 What the v3 signature covers (sign the canonical full form, transmit the compact form)

`canon = "AzNet-Env-v3\n" ‖ scopeTag (2) ‖ kind (1) ‖ appHash (3) ‖ ts (u32) ‖ len16 ‖ author ‖ body ‖ [N ‖ nonce u32] ‖ [EXT TLVs]`

| Kind | body in canon |
|---|---|
| P | len16 board ‖ len16 title ‖ len16 body ‖ len16 tags |
| R | root 9 ‖ parent 9 ‖ len16 body |
| V | target 9 ‖ value (1) |
| D | target 9 |
| L | N ‖ width ‖ N × (target ‖ value) |

* Every transmission choice (identity elision or back-reference, ts10/ts21/delta, app code vs hash, board code,
  e-form vs R-form, frame position) is outside the canon, so it can change from hop to hop without touching the
  signature. Everything that changes meaning — kind, app, author, full ts, every body field, signed extensions,
  scope/class — is inside.
* **V and D gain an app** (fixes §2 item 5): 3 bits on the wire with the table, and it is signed, so a relay can not
  move a vote into another app's partition or quota.
* Envelope ids stay derived, never sent: `id = HashId("AzNet-Env-v3-id" ‖ kid ‖ canon)`; vote slot
  `V_ ‖ H(app ‖ target ‖ author ‖ kid)`.
* **§2 item 10 (vote ts tie-break, value in the digest key) costs 0 wire bytes:** the value is already on the wire
  (2 bits), and a tie-break on (ts, then value, then sig hash) plus a digest key of `id:ts:value` (or `id:ts:H4(sig)`
  for P/R/D, which also closes the 72-bit equivocation) are computed locally from fields every receiver has.

---

## 6. PoW field

* Today: `pow` token + tab = 2 B on V/D (always `A`, zero information) and 2.4 B on P/R (measured).
* v2 transcoding: 0 B on V/D, varint on P/R: 1 B for n < 128 (87% of items at 6 bits), 2 B otherwise.
* **v3: the nonce lives in the timestamp.** The author walks ts back one second at a time until
  `H("AzNet-PoW-v3:" ‖ kid ‖ canon)` has 6 leading zero bits; the verifier does one SHA-256, as today. With a 60 s cap
  57–61% (68 and 73 of 120 P/R items in two runs) of P/R items need no field (measured, real SHA-256; theory 1 − (63/64)^61 = 61.6%), the rest send a
  1 B nonce (W = 1); with a 255 s cap 98%. Cost to the author: the same ~64 hashes as today. Loss: a post shows up to
  1 min older than it is.
* **"The verifier can recompute PoW" (member 1) — rejected.** The minimal nonce is deterministic, so it carries no
  information, but recomputing it costs the verifier ~64 SHA-256 on average (≈ 64 ms in wasmoon without `bit`, still
  several ms in WoW) and **an attacker controls the worst case**: content whose first valid nonce is 200,000 forces
  200,000 hashes per delivery. That breaks the 2 ms/frame budget and is a DoS lever. The ts-ground form gets the same
  0 bytes with a one-hash verify.

---

## 7. IDs, targets, vote values and ledgers

* **P/R ids are derived from content and never sent** (code); only references are: R root/parent, V/D target, 9 B
  raw each (−4 B against 12 chars + tab). Truncating them is rejected (equivocation at 72 bits already costs only
  2^36; report 2 §5.1).
* **R parent = root** is a 1-bit flag (Q): −9 B on every top-level reply (100% of sim replies, member 1).
* **V value** is 2 bits in the header; 3 is reserved.
* **Not done:** "vote on item #j of this frame" (target as a 4-bit back-reference to a P/R carried in the same frame,
  −8.5 B). It needs the receiver to hash item j to get its id, which it does anyway; worth adding only if serve
  batches turn out to carry posts together with their votes (the corpus shows little intra-frame correlation).
* **Vote ledger (K = 4)**: one signed item per (voter, app, epoch) holding N (target, value) pairs; the data model
  (coverage of live V, supersession, quotas) is teammate 3's.

Ledger wire cost (measured, v3 R-form, real 16.9-char name):

| Votes N | 72-bit targets | 48-bit targets |
|---|---|---|
| 1 | 65 B | 62 B |
| 10 | 148 B (14.8 B/vote) | 118 B |
| 20 | 240 B (12.0 B/vote) | 180 B |
| max per 250 B frame | **21** | **31** |
| marginal per vote | 9 B + 2 bits | 6 B + 2 bits |

Charged per vote (frame + 40 B, divided by votes): today ≈ 126 B (2 per 212 B M frame), v3 single votes ≈ 72–97 B,
ledger ≈ **13.8 B** (21 per message). 48-bit targets are report 3's proposal; a deliberate prefix collision costs
~2^48 hashes and only redirects that ledger's vote, so 72 bits are the safe default and 48 bits buy 47% more votes per
message.

---

## 8. Packing many envelopes for one destination

### 8.1 Within one frame (no cross-message state)

* **Identity**: I = 2 (previous E item) or I = 3 + 4-bit index; the back-referenced item drops name and key, and in v3
  switches to the 24 B e-form. A vote after its author's first item costs **35 B** instead of 63.5.
* **ts**: T = 1 (same ts, 0 bits) or T = 2 (8-bit delta) against the previous item.
* **app**: Ap = 0 (same app as the previous item, or table entry 1 in the first item): 3 bits.
* **Chunk tails** ride as CHUNK+ items.
* Everything a back-reference points at is inside the same message, so a lost message loses only itself; frames
  decode in any order; listeners that join mid-stream lose nothing.

### 8.2 Votes per message (deterministic, prototype packer)

| Votes per 250 B message | Name 11 chars | 14 chars | 17 chars |
|---|---|---|---|
| today | 2 | 2 | 2 |
| v2T, distinct voters | 3 | 3 | 3 |
| v2T, one voter | 5 | 5 | 4 |
| v3, distinct voters | **4** | **4** | 3 |
| v3, one voter | **6** | **6** | **6** |
| v3 ledger | 21 (72-bit) / 31 (48-bit) | | |

The 4th distinct-voter v3 vote needs ≤ 62 B per vote, i.e. names ≤ 15 characters with the 5-bit codec; the order-0
name Huffman table (§4.2) would extend that to ≈ 17 characters.

### 8.3 Corpus repack (measured)

Method: every frame of the three runs is split into payloads per destination stream (sender, channel, receiver);
each stream is repacked greedily in send order, a frame taking any later payload of the same stream sent within W
seconds that still fits (today's `Wire.Flush` rule, which also skips entries that do not fit). The baseline is today's
v1 M/C rules under the same W; at W = 0 it reproduces today's frame count within 0.2% (83,851 vs 84,038, guild).
B, S and W payloads are carried as LEGACY items, unchanged (their compact forms are other members' lanes). Charged =
bytes + 40 per message. W = 5.3 s is one message token at 0.19 msg/s: consecutive frames of a stream are ≈ 5.25 s
apart at the median (`stats.js`), so streams are token-bound and the next payload was usually already queued; any
W > 0 is still an optimistic proxy for the queue contents.

| Run | W (s) | v1 msgs | v1 charged MB | v2T msgs | v2T charged MB | v3 msgs | v3 charged MB |
|---|---|---|---|---|---|---|---|
| guild | 0 | 83,851 | 17.01 | 80,263 (−4.3%) | 14.90 (−12.4%) | 78,869 (−5.9%) | 13.70 (−19.4%) |
| guild | 1 | 83,356 | 16.99 | 77,518 (−7.0%) | 14.79 (−13.0%) | 76,113 (−8.7%) | 13.59 (−20.0%) |
| guild | 5.3 | 81,368 | 16.93 | 67,534 (−17.0%) | 14.37 (−15.1%) | 63,258 (−22.3%) | 13.04 (−23.0%) |
| bnet | 0 | 140,474 | 28.60 | 136,643 (−2.7%) | 25.34 (−11.4%) | 135,277 (−3.7%) | 23.48 (−17.9%) |
| bnet | 1 | 139,653 | 28.57 | 131,280 (−6.0%) | 25.11 (−12.1%) | 129,637 (−7.2%) | 23.25 (−18.6%) |
| bnet | 5.3 | 136,948 | 28.49 | 114,119 (−16.7%) | 24.39 (−14.4%) | 107,207 (−21.7%) | 22.31 (−21.7%) |
| gate | 0 | 244,308 | 48.36 | 235,494 (−3.6%) | 42.36 (−12.4%) | 231,981 (−5.0%) | 38.78 (−19.8%) |
| gate | 1 | 242,117 | 48.29 | 223,444 (−7.7%) | 41.86 (−13.3%) | 219,891 (−9.2%) | 38.28 (−20.7%) |
| gate | 5.3 | 235,473 | 48.09 | 191,856 (−18.5%) | 40.56 (−15.7%) | 179,731 (−23.7%) | 36.62 (−23.9%) |

Payloads per message at W = 5.3 (gate): today 1.24, v2T 1.63, v3 1.73 (measured). Mode counts behind these frames:
ts10 on 95–98% of items, ts = previous on 1–3%, d8 on 0.2–1.1%, ts21 on 0.6–1.5%.

**Reading.** Byte savings are immediate (−11 to −20% charged even at W = 0, where messages barely change); message
savings need items to be queued together, which this traffic rarely has (member 1: a packable follow-up within 5 s
for only 8.5% of single-item messages). Text coding (report 2 E3) is not included: P and R bodies travel as today's
PackText bytes, and their gain composes with these numbers.

---

## 9. Technique ledger: bytes, messages, CPU, and what is lost

Bytes saved per kind are measured on the gate run (sim names; real-name values in brackets). CPU in
wasmoon Lua 5.4.

| # | Technique | V | R | P | Messages | CPU | What is lost |
|---|---|---|---|---|---|---|---|
| 1 | Mask byte + bundle frames (no tabs, no W.Esc, no M part headers) | −11 B (tag 4 + 8 tabs + 0.64 esc − 1) | −13 B | −14 B | enables all packing; 4 B chunk header (−6 B per chunk), 246 B slices | one `find` + one `gsub` per frame | greppable text frames: needs a dissector (`/aznet dump`, test helper) |
| 2 | Header bit-packing (K/I/S/T/app/kind bits) | included in 1 | | | | | layout fixed per version; changes go through kinds 5–7, EXT, S |
| 3 | ts10 / ts21 against the receiver clock | −5.75 B | −5.75 B | −5.75 B | | one mod | a ts10 item arriving > 167 s late or with > 196 s clock offset fails its signature (the sender keeps 600 s / 60 s margins) |
| 4 | PoW: 0 B on V/D, varint on P/R (v2T); folded into ts (v3) | −2 B | −1.4 B (v3 −2.4) | −1.4 B (v3 −2.4) | | v3 author: same ~64 hashes | v3: post time up to 60 s early |
| 5 | Raw 9 B ids, parent = root flag | −4 B | −8 B; −17 B when parent = root | | | | non-canonical ids fall back to LEGACY |
| 6 | 5-bit name codec | −2.0 B [−6.3 B] | same | same | 4 v3 votes per message for names ≤ 15 chars | ~0.005 ms | none (lossless for any bytes) |
| 7 | Author = sender (I = 1) | −10.4 B [−11.6] on 0.3–1.2% of items | same | same | | | none: a wrong reconstruction fails the signature; never on BNET |
| 8 | Intra-frame back-reference (I = 2/3) | −28.5 B (v3) / −36 B (v2T) on 0.2–2.5% of votes | −28.5 | −28.5 | one voter: 6 votes per message | | none (the reference never leaves the message) |
| 9 | App: 3-bit table (P/R), hash24 escape; app added to V/D (v3) | +3 bits | −7.6 B | −7.6 B | | | table governance; hash24 collisions 0.03% at 100 apps |
| 10 | Board table / default | | | −6 B (`tavern`) | | | table governance |
| 11 | **v3 R-form** (keyless short-challenge Schnorr, key recovered) | **−16 B** | −16 B | −16 B | 3 → 4 votes per message | recover 2.3 ms vs today's verify 2.2 ms; an (R‖s) → kid cache keeps duplicates cheap | new signing domain (protocol wave, dual verify during rollout); 64-bit challenge rests on the Neven–Smart–Warinschi conjecture; loses key-prefixing's multi-user tightness |
| 12 | v3 e-form after a back-reference | −24 B more | −24 B | −24 B | | verify 1.8 ms (−18%) | as 11 |
| 13 | Vote ledger (K = 4) | 12 B per vote at N = 20 | | | 21 (31) votes per message | one verify per ledger | data-model change (teammate 3): coverage, supersession, the whole ledger re-sent on a change |
| 14 | §2 item 10 fix (tie-break; value or sig hash in the digest key) | 0 B | 0 B | 0 B | | one comparison | none on the wire |

**Robustness.** Every frame decodes on its own; no reference crosses a message; chunks reassemble in any order;
unknown control items and kinds 5/6 are skipped by length; a malformed item stops the frame parse at that item (like
today's M parser) and all earlier items are delivered.

**Security.** Every field that affects meaning is either signed (v3 canon; v2T: today's signed strings, rebuilt
exactly) or a pure transport choice whose wrong value only makes verification fail (ts window, author elision,
back-references). Server authentication of the sender is used only on channels where the server provides it.

**Debuggability.** Frames are binary; the prototype's `DecodeRaw` is the dissector that `/aznet dump` and the test
harness need. Per-item mode counters (I, T, S) make the encoder's choices observable.

**Extensibility.** Kinds 5–7, control sub-types, signed EXT and unsigned HOP TLVs, a reserved Ap code, reserved Vv,
Bd and first-byte values, the S bit for the next signature form, and GREASE sub-type 31.

### CPU

| Operation | Time (wasmoon Lua 5.4, no `bit`) | Source |
|---|---|---|
| encode one item into a bundle (v2T or v3), mask amortised | 0.017–0.020 ms | measured, all corpus frames |
| unmask + decode one frame (1.6–1.7 items) | 0.024–0.028 ms | measured, all corpus frames |
| today `C.Sign` / `C.Verify` | 3.3 / 2.2 ms | measured (`v3test`) |
| v3 sign | 3.1 ms | measured |
| v3 e-form verify (64-bit exponent) | 1.8 ms (−18%) | measured |
| v3 R-form recover (incl. the inverse) | 2.3 ms (+5%) | measured |
| inverse mod q: binary EEA vs Fermat with `mulModQ` | 0.25 vs 2.7 ms | measured; EEA equal to Fermat on 200 values |
| `powY` 128-bit / 64-bit exponent; `powG` | 0.6 / 0.3 ms; 0.1 ms | measured |
| SHA-256 of 200 B (no `bit`) | 0.7 ms | measured; much faster in WoW with `bit`, so the exponentiation deltas weigh more there |
| PoW in ts (author side) | ≈ 64 hashes per P/R, as today | measured |
| v3 end to end, real crypto: 376 items in 126–159 frames | 0 failures; in flow 3.5–3.8 ms per R-form recovery and 2.5 ms per e-form verify (hashing long canons included) | measured |

The codec is about 1% of one verification; the 2 ms frame budget goes to crypto exactly as today.

### Lua 5.1 / `bit` notes

* All prototype code avoids Lua 5.2+ syntax and libraries (no `//`, bitwise operators, `goto`, `string.pack`, `utf8`,
  `math.type`); a static scan (`lint51.js`) reports none. Every value is a double below 2^33; the bit reader/writer
  uses `floor` and powers of two only.
* `bit` is used only for the 256-entry XOR tables of the mask, which are built once per `k`; without it the build is
  arithmetic (≈ 2,000 operations per table, lazily).
* wasmoon is Lua **5.4**: integer/float subtypes made `tostring(3.0)` = `"3.0"` and broke a reassembly key and would
  break signed ts strings; the decoder now floors every value it reads. In WoW 5.1 all numbers are doubles and print
  without `.0`, so this is a test-host issue only — but any shared code path must keep it.
* Not run on a real 5.1 interpreter (none in this environment). The crypto timings in wasmoon have no `bit` library,
  so SHA-256 is on its slow path (≈ 1 ms per 200 B); in WoW the hash share of every number above shrinks and the
  exponentiation share grows.

---

## 10. Prototype and reproduction

All in `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\density\envelope\`:

| File | What |
|---|---|
| `env2.lua` | the codec: mask, bit reader/writer, name codec, item encode/decode (v2-transcoded and v3), control items, chunking, packer, v1 ↔ item transcoding, v3 canonical form |
| `crypto3.lua` | v3 Schnorr: sign, e-form verify, R-form recovery, binary-EEA inverse mod q, PoW-in-ts check (uses Crypto.lua's own limb arithmetic through an export appended to a *copy* of Crypto.lua by `host.js`) |
| `host.js` | wasmoon host: loads the snapshot's unmodified Base.lua + Crypto.lua and the prototype |
| `prep.js` | splits the corpus frames into per-destination payload streams (`data/<run>.payloads.txt`) |
| `corpus.lua`, `run.js` | `node run.js <run>`: transcodes every envelope, repacks every stream (v1 rules, v2T, v3) at three windows, decodes every frame back and checks it → `data/<run>.result.json` |
| `v3test.lua`, `v3test.js` | `node v3test.js`: real-crypto v3 end to end (keys, PoW-in-ts, sign, pack, decode, recover/verify), real-length names, ledger sizes, CPU → `data/v3test.json` |
| `lint51.js` | static Lua 5.1 syntax scan |
| `stats.js` | corpus structure counts (author = sender, intra-M repeats, stream gaps) |
