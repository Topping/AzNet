## 2. The v2 wire format

Everything below is on prefix `AzNet1` (unchanged), inside one addon message of at most 250 bytes. Bit fields are
MSB first; multi-byte integers are big-endian; `varint` is LEB128-style (7 bits per byte, low group first, high bit =
continue, at most 3 bytes); `[x]` = present only under the stated condition.

### 2.1 Frame layer

```
frame = k ‖ (raw XOR k)                 k ∈ 0x80..0xFF, k occurs nowhere in raw        raw = 1..249 B
      | 0x02 ‖ k2 ‖ (raw XOR k2)        k2 ∈ 0x01..0xFF, k2 occurs nowhere in raw      raw = 1..248 B
first byte 0x80..0xFF  v2, 1-byte mask          first byte 0x02        v2, 2-byte mask (escape form)
first byte 0x01, 0x03..0x08  reserved for later frame formats: drop the frame
first byte 0x09..0x7F  a v1 frame (today's tag letters B S W E C M K): hand it to the v1 parser unchanged
```

* `raw XOR k` contains a NUL exactly where `raw` contains `k`, so a free `k` makes the frame NUL-free; the cost is
  exactly one byte per frame, known before masking, so the packer never measures after escaping (envelope lane §2.1).
  The encoder takes the highest free value (searching 0xFF downwards).
* **Corner case (verifier item 1, fixed and tested).** A 249 B `raw` that holds all 128 values 0x80..0xFF has no
  1-byte `k`, and the escape form would be 251 B. Rule: **the escape form is only legal for raw ≤ 248 B**, and the
  encoder guarantees it never needs more:
  * bundle frame: the packer removes the frame's last part, which heads the next frame (`Pack`, `stats.maskSplit`);
  * a lone 249 B item: it is chunked (2 chunks) instead of sent whole;
  * a full chunk frame: that slice is cut to 245 B (the chunk header carries no slice length, so slices may vary).
  * A raw of ≤ 248 B always has a free `k2` (≤ 248 distinct values among 255 candidates).
  Tests: `smoke.lua` (249 B all-high raw → `Mask` returns nil/"nomask"; 248 B → 250 B escape frame, round trip, no NUL),
  the fuzz category `allHigh`, and the corpus run (0 frames > 250 B, 0 escape-form frames, 0 mask splits over 3.02 M checked frames).
* v1 receivers (HEAD) see a first byte that is no tag letter: `Wire.ReceiveFrame` matches neither `C\t` nor `M\t`,
  `handlePayload` matches no tag, the frame is ignored (from code). Senders still never send v2 to a v1 peer (§2.7).

### 2.2 Item layer

`raw` is a sequence of self-delimiting items; nothing separates them. Every item starts with a 3-bit kind **K**:

| K | item | delimiting |
|---|---|---|
| 0 P post · 1 R reply · 2 V vote · 3 D delete · 4 L vote ledger | envelope items (§2.3) | self-delimiting layout |
| 5 G | class-coded generic item: first byte `101 ccc ss` (class 3 bits, scope 2 bits), then `varint len ‖ body` | length; a node that does not know it skips it |
| 6 | reserved: `110 xxxxx ‖ varint len ‖ body` | length; skipped |
| 7 X | control item: `111 sssss` (sub-type 5 bits), §2.4 | sub-type 1: to end of frame; all others: `varint len` |

A malformed item ends the parse of its frame; earlier entries are delivered (as today's M parser). A receiver caps a
frame at 128 entries.

### 2.3 Envelope items (K = 0..4)

**Bit stream** (then align to a byte, then the byte fields):

| # | field | bits | values | present |
|---|---|---|---|---|
| 1 | K | 3 | 0 P · 1 R · 2 V · 3 D · 4 L | always |
| 2 | I identity | 2 | 0 name + key in this item · 1 author = the server-authenticated frame sender (never on BNET) · 2 = identity of the previous E item · 3 = identity of item J | always |
| 3 | S signature form | 1 | 0 today's signature (v2T, lossless) · 1 v3 (§2.6) | always |
| 4 | T time | 2 | 0 ts21 · 1 = previous E item's ts · 2 previous + d8 · 3 ts10 | always |
| 5 | J | 4 | earlier E item 0..15 of this frame | I = 3 |
| 6 | ts | 21 / 0 / 8 / 10 | ts21: `base = now + 2047; ts = base − ((base − v) mod 2^21)`; ts10: `base = now + 256; ts = base − ((base − v) mod 1024)`; d8 two's complement | per T |
| 7 | Ap app | 3 | 0 same app as the previous app-carrying item of the same S in the frame (first item: table entry 1) · 1..5 table `scrolls lfg market guildcal presence` · 6 reserved (8-bit table, only towards peers that announce it) · 7 escape | P, R; every v3 item |
| 8 | kind bits | P: Bd 2 (0 `tavern` · 1 table index · 2 literal · 3 reserved), Tg 1 (tags present) · R: Q 1 (parent = root) · V: Vv 2 (0 → 0, 1 → +1, 2 → −1, 3 reserved = malformed) · L: N−1 5, Wd 1 (0 = 72-bit, 1 = 48-bit targets) | | per K |
| 9 | W pow escape | 1 | v2T: 1 = literal pow token follows; v3: 1 = explicit nonce follows | P, R |
| 10 | **Tx** text | 1 | 0 literal PackText fields · 1 range-coded (§2.5) | P, R |
| 11 | table id | 4 | text table id (4..15; today 5 = `o2m_pack`) | Tx = 1 |
| 12 | app escape | v2T: 8 + 8n (len, slug) · v3: 24 (app hash) | | Ap = 7 |
| 13 | board extension | 8 (table index) / 8 + 8n (literal) | | Bd = 1 / 2 |
| 14 | author name | 5 per symbol + 5 (END) | 0 END · 1..26 letter (upper at word start) · 27 space · 28 case flip · 29 digit + 4 bits · 30 `0xC3 0x80+v` + 6 bits · 31 raw byte + 8 bits; ≤ 72 symbols, empty name malformed | I = 0 |
| 15 | ledger values | 2 × N | as Vv; 3 = malformed | K = 4 |

**Byte fields:**

| field | bytes | present |
|---|---|---|
| key + signature | v2T, I ≤ 1: pub 24 + e 16 + s 16 = **56** · v2T, I ≥ 2: e 16 + s 16 = **32** · v3, I ≤ 1: pub 24 + e 8 + s 16 = **48** · v3, I ≥ 2: e 8 + s 16 = **24** | always |
| pow | v2T: W = 0 → `varint n` with token = `EncodeInt(n)`; W = 1 → `varint len ‖ token` · v3: W = 1 → `varint nonce` | P, R |
| P body | Tx = 0: `varint len ‖ title ‖ varint len ‖ body`; Tx = 1: `varint len ‖ coded(title, body)`; then `[varint len ‖ tags]` if Tg | K = 0 |
| R body | `root 9 ‖ [parent 9 if Q = 0] ‖` Tx = 0: `varint len ‖ body`; Tx = 1: `varint len ‖ coded(body)` | K = 1 |
| V / D body | `target 9` | K = 2 / 3 |
| L body | N × target (9 or 6) | K = 4 |

Ids are 9 raw bytes (a canonical 12-char Base64 id is exactly 72 bits); an envelope the transcoder can not express
(non-canonical id, pow token on V/D, …) travels as a LEGACY control item. Strings (title, body, tags, board, app slug)
are today's `bodyWire` field strings (PackText output), so v2T re-creates `bodyWire` byte for byte.

### 2.4 Control items (K = 7)

`111 sssss` then, for every sub-type except 1, `varint len ‖ body`. A parser that does not know a sub-type, or meets a
newer, longer layout of one it knows, skips or truncates by the length (must-ignore).

| sub | name | body |
|---|---|---|
| 0 | EXT | signed extension TLVs (`type 1, len 1, value`) bound to the **next** E item; included in the v3 canon; type ≥ 0x80 = critical (unknown → drop that item); an EXT before a v2T item makes that item invalid (today's signature can not cover it) |
| 1 | CHUNK | **no length**: `msgId 10 ‖ idx−1 3 ‖ tot−1 3` (2 B) ‖ slice to the end of the frame. Full chunks (slice ≤ 246 B), and the tail of a chunked item when it is the frame's last entry |
| 2 | LEGACY | a v1 payload (any of today's B/S/W/E lines), handed to the v1 handler |
| 3 | HOP | unsigned hop-by-hop TLVs (hop limit for ephemeral classes, relay hints); unknown types ignored |
| 4 | CHUNK+ | `2 B header ‖ slice` — a chunk tail that is not the frame's last entry |
| 5 | BEACON | below |
| 6 | SUMMARY | below |
| 7 | PULL | below |
| 8..15 | reserved core layouts | skipped by length until defined |
| 16..30 | reserved | skipped by length |
| 31 | GREASE | random bytes; skipped; senders emit it occasionally on beacons only (never inside signed items) |

**Chunks.** Reassembly is keyed by (sender, msgId, tot) as today; at most 3 open per sender, 8 chunks, 45 s; the
reassembled bytes are one item (its stand-alone encoding) and are decoded once with `DecodeRaw` — chunk, LEGACY and
control entries inside a reassembled payload are not followed (no recursion). Slices are 246 B (249 − 3) instead of
215 B; the tail (≤ 244 B) rides in the next bundle frame for the same destination, as the frame's last entry (CHUNK,
3 B header) or, if that place is taken, as CHUNK+ (4–5 B).

**BEACON body** (sub 5):

```
f0      fmt(3)=0 | hasPub(1) | hasSketch(1) | holdsYourKey(1) | hasFeat(1) | 0
f1      ruleset(3) N P R Q H = 0..4 | region(5)
        digest 8 B (4 × 16-bit words, as Store.Digest)
[sketch] count 16 ‖ bucket sums 1..7, 16 bits each ‖ bucket counts 1..8, 8 bits each          = 24 B
         bucket sum 8 = (d1 + 3·d2 + 7·d3 + 11·d4 − Σ sums 1..7) mod 65521  (derived)
[pub]    24 B
[feat]   varint feature word (§2.7)
[...]    ignored (later fields)
fmt ≠ 0: a newer layout; an old parser keeps scope + digest and ignores the rest
```

Forms (control lane's rules): **full** = sketch + pub + feat (61 B item), sent until the listener's own B or S has
acknowledged the key (`holdsYourKey`), and on broadcast channels in the first and every 4th beacon; **no-pub** =
sketch only (36 B); **short** = digest only (12 B) when the sender last heard exactly this digest from the listener.
kid (KeyId(pub)) and maxTs (never read, from code) are not sent. Bucket counts stay 8 bits (verifier item 5:
`Sync.lua:1488–1496` compares Σ cnt mod 256 for the shard-subset shortcut; 4-bit counts would weaken it to mod 16):
+4 B against the control lane's layout.

**SUMMARY body** (sub 6):

```
f0      Q/A(1) | shardBits(3) | hasAddr(1) | holdsYourKey(1) | 0 0
f1      shardIdx(4) | P(4)              P = Rice parameter 1..15 (0 malformed); M = 2^P; fp ≈ 2^−P
        digest 8 ‖ salt 16 ‖ shardSum 16 ‖ shardCnt 8 ‖ n 8 (keys in the filter, 0..255)
[addr]  3 B = SHA-256("AzNet-Addr:" ‖ "First Last")[1..3]  (GUILD only: the one guildmate asked to answer)
GCS     n Rice codes of the sorted values floor(Mix(hk, SaltKeys(salt)) · n·2^P / 2^32)
        hk = bytes 1–8 of SHA-256(id:ts) (Store idx.hk, cached); Mix = control lane's keyed 32-bit mix
[...]   ignored
```

P rule used here: `P = clamp(⌈−log2 fp_Bloom(n)⌉, 6, 15)` — never a worse false-positive rate than today's Bloom at
the same n, and never worse than 1.6% (the control lane's `gcseq` allowed P < 6 at large n, i.e. today's 6.9% at a
full shard). At P = 6 a frame holds ≈ 239 keys (verifier item 6); n > 255 is not encodable: the sender shards more.

**PULL body** (sub 7): `f0 = hasAddr(1) | k−1(7)` ‖ `[addr 3]` ‖ k × 4-byte id prefixes (first 4 raw bytes of the
9-byte id). The responder sends every item whose id starts with a prefix; the requester checks full ids.

### 2.5 Text coding (P title + body, R body)

* What is coded is the PackText field string (what the signatures cover), so the receiver rebuilds `bodyWire`
  exactly; coding is a per-hop transport choice.
* Coder: text lane's PPM-lite order-2 range coder, radix 255, digits sent as bytes 1..255 (NUL-free, no `bit`), table
  `o2m_pack` (id 5, 45 KB binary, 61 KB Lua). P codes title (marker 1) and body (marker 2) in **one** stream, R codes
  its body (marker 3). The stream is not self-delimiting, hence `varint len`.
* Sender rule: code with the highest table id the destination announced; keep the coded form only if
  `varint(len) + len + 1 < literal fields` (the 1 B pays for the 4-bit table id) **and** every decoded field ≤ 8 × len + 32 bytes; otherwise Tx = 0.
  `AzText.Encode` returns nil on bytes < 0x02 (a signed `bodyWire` may hold control bytes: sanitising is display-only,
  verifier item 4) — **any encode failure falls back to literal**.
* Receiver caps: title ≤ 400 B, body/reply ≤ 1,400 B (PackText domain, = `MAX_BODY_WIRE_INGEST`), and each field
  ≤ 8 × (coded length) + 32 B (decode-cost cap, verifier item 4); a stream that over-reads by > 32 digits is rejected.
  A rejected stream makes the item malformed.
* Mixed versions: the table id travels in the item; an unknown id makes that item malformed for that receiver, which
  is why the sender codes only with an announced id.

### 2.6 v3 signed form (after the verifier's review)

The envelope lane's v3 was a keyless 64-bit challenge with a key-recovering R-form. The verifier showed it is
cross-key malleable (`s' = s − e·t` is valid under `Y·g^t` with the same R, and any (R, s) recovers *some* key, each a
fresh kid, id, digest entry and vote slot), and that recovery and key-prefixing exclude each other. **Decision: v3 is
key-prefixed, with no R-form.**

```
e8   = SHA-256("AzNet-Sig-v3:" ‖ R ‖ pub ‖ canon)[1..8]       s = k − x·e mod q,  s < q required (canonical)
wire: I ≤ 1: pub 24 ‖ e8 ‖ s16 = 48 B          I ≥ 2 (key from an earlier item of the frame): e8 ‖ s16 = 24 B
verify: R' = g^s · Y^e (64-bit exponent), compare H8 — the lane's e-form verify (1.8 ms vs today's 2.2 ms, wasmoon)
canon = "AzNet-Env-v3\n" ‖ scopeTag 2 ‖ kind 1 ‖ appHash 3 ‖ ts u32 ‖ len16 author ‖ body(kind)
        ‖ presence 1 (bit0 nonce, bit1 ext) ‖ [nonce u32] ‖ [len16 ext]        (presence byte: verifier item 3)
PoW  = H("AzNet-PoW-v3:" ‖ canon) has 6 leading zero bits; the author grinds ts back (≤ 60 s) or sets a nonce
id   = HashId("AzNet-Env-v3-id" ‖ kid ‖ canon), kid = KeyId(pub); digest key id:ts:H4(e8 ‖ s16)
```

* Bytes: **+8 B per first item of an identity** against the R-form (48 vs 40), the same 24 B for back-referenced
  items, −8 B against v2T. Cross-key malleability is closed (e depends on pub); (e8, s) with s < q is the canonical
  signature, so the digest key hashes a canonical form.
* CPU order is today's: kid (one hash of a pub that is in the frame), id, duplicate / negative-cache check, PoW (one
  hash, no kid needed), then the 64-bit-exponent verify. No recovery, no (R‖s) → kid cache.
* The canon ambiguity (`canon(nonce = 7) == canon(ext = "N" ‖ u32(7))` in env2.lua) is gone: optional parts sit
  behind a presence byte and the ext is length-prefixed.
* What is lost against the lane's design: the R-form's 16 B saving on the first item of each identity (8 B net of the
  shorter challenge). If a later wave wants it back, it must bind the id to the recovered key's pin, which is
  stateful; not proposed.

### 2.7 Versions, feature bits, per-link negotiation, v1 fallback

* **Feature word** (16 bits): bit 0 = 1 always (legacy) · bit 1 V2 (v2 frames, v2T envelopes, BEACON / SUMMARY /
  PULL) · bit 2 V3SIG (verifies v3) · bit 3 BIGBN (BNET frames up to 560 B, after the in-game check) · bits 4..15:
  text table id t held → bit t.
* **Where it travels.** In a v1 beacon it is the decimal `ver` field: HEAD parses `B\t(%d+)(%u%d)` and never reads
  the digits (from code), so `"39"` instead of `"1"` costs ≤ 4 B and breaks nothing. In a v2 BEACON it is the
  `feat` varint (1 B for today's 39), sent with every full beacon.
* **Per link.** A sender uses v2 towards a WHISPER/BNET peer only after it heard that peer's word with V2; text table,
  V3SIG and BIGBN likewise (`W2.Choose`). On GUILD/PARTY/RAID it uses the AND over every listener heard on the channel
  (`W2.FeatOfAudience`); one v1 listener keeps the channel on v1. **Fallback = today's AzNet1 frames, byte for byte.**
* **v3 is a signing wave, not a per-link option**: an item signed v3 can not be transcoded for a v1/v2T peer. Authors
  sign today's form until the realm's clients announce V3SIG (a release decision); a relay forwards v3 items only to
  V3SIG peers. v2T needs no wave: it is a lossless transcoding of today's signatures.
* Inside v2: new item layouts arrive as kinds 5/6 or control sub-types (length-skipped), signed meaning as EXT TLVs
  (critical bit), transport hints as HOP TLVs, the signature through S and the signing domain string; the 1-byte frame
  prefixes 0x01, 0x03..0x08 are left for a new frame format.

### 2.8 Time (verifier item 2)

* **Encode at send, not at enqueue.** Items wait in the queue as semantic records; the frame (and so the choice of
  ts10 / ts21 / delta against `now`) is built in `Wire.Flush` when the message leaves. A queued item can no longer go
  out with a ts10 computed minutes earlier.
* **Decode against arrival time.** `deferredIn` entries record `A.Now()` at arrival; a frame decoded later (lockdown,
  2 ms budget) uses that value as `now`. A wrong reconstruction can only fail the signature (safety holds), but
  without this a long lockdown would drop valid items.
* Windows: ts10 is sent only for ts ∈ [now − 600, now + 60] (decode window [now − 767, now + 256]); ts21 covers the
  14-day TTL with 2,047 s of future slack.
