# Phase 4 research 2: wire encoding, framing and crypto overhead

Researcher 2 of 5. Scope: bit-level wire encoding, framing, identifiers, signature and PoW overhead, and text
compression. Out of scope here: multi-app governance (1), the reconciliation and data model (3), prior art and
extensibility (4), and the traffic model (5). Where my numbers lean on their areas (vote batching, Bloom
replacement, app tags), I size the encoding part only.

Every number is tagged:
* **(measured)**: produced by the scripts listed in §9. They run the addon's own Lua in the repo's wasmoon
  runtime, or run Node over a corpus.
* **(cited)**: from a source in the references.
* **(inference)**: my own arithmetic or judgement.

No `.lua`, test, budget, scenario or doc file was changed. The throwaway scripts live outside the repo (§9).

---

## 0. The short version

* **The 40 B per-message charge and the 0.19 msg/s token bind before raw bytes do.**
  * A vote is 106 B on the wire and 146 B charged. M packing fits only **2 votes per message** today (measured).
  * A 769 B post goes out as 4 chunks: 809 B of frames, 969 B charged (measured).
  * The modelled sim post distribution averages 1.54 messages per post, and 41% of posts are chunked (inference,
    §2.3).
  * So the useful metrics are **items per message** and **frames per item**, not bytes per item.
* **What an envelope spends its bytes on.** Of the 104 B of fields in a vote (8 tabs come on top), 56 B are crypto
  (pub 24 + sig 32), 18 B are the author name and 8 B are tab delimiters. The payload itself (target + val) is
  13 B (measured).
* **Biggest single win: static entropy coding of post and reply text.** A frozen, trained static Huffman table
  (order-0 or order-1) measured **52–57% of the raw text size**. Today's `PackText` gives **90%**.
  * This is better than deflate with a preset dictionary (57%) and much better than plain deflate (75%) (measured,
    synthetic corpus).
  * In the post model: **−25% charged bytes and −22% messages** per post (inference from measured ratios).
  * CPU is about **0.15 ms** to encode or decode 880 B with a table-driven pure-Lua codec (measured, Lua 5.4 in
    wasm, no `bit` library).
  * It can be applied **losslessly on top of today's signed `bodyWire`**, so signatures, IDs and digests do not
    change.
* **Second: a compact, fixed-layout binary header (lossless transcoding).**
  * One kind/flags byte, raw ts, pow and IDs, no tabs, a 1-byte M part length, a 4-byte C header and 246 B slices.
  * Static app and board tables, with a literal fallback.
  * Author elided when author = server-authenticated sender, on first-hop chat frames.
  * Author and pub back-referenced when they repeat inside one M frame.
  * Effect: −10 to −17 B per envelope (−16 to −30 B on first hop) and about −7% messages for posts. Votes go from
    2 to 3 per message.
* **Battle.net frames may not need 250 B chunks at all.** The retail API limits `BNSendGameData` at **4078 B**
  (cited). AzNet chunks BNET at 250 B, and its receiver already accepts BNET frames up to 4096 B.
  * Sending BNET items in frames of up to about 560 B (kept under the 600 B burst) would cut post messages on BNET
    links by **about 32%** (inference).
  * This needs one in-game check on Forever 1.60.1. The sender change is backward-compatible with current
    receivers.
* **Signatures.**
  * A half-length Schnorr challenge (64-bit e) saves 8 B per envelope and makes verify cheaper (64 fewer
    squarings).
  * A key-recovering (R, s) form would remove the 24 B pub from every envelope for a net −16 B, at the same verify
    cost as today.
  * Both change the signed form (a v3 envelope), and the short challenge rests on a conjecture (§5.3).
  * Batch verification, half-aggregation and Merkle amortisation do **not** pay here, because R is a 24 B field
    element and items are relayed one by one.
* **IDs and keys are already at the right size.** Encode them raw (−3 B per reference) but do not truncate them.
  * 72-bit envelope IDs already allow an author to equivocate with about 2^36 work (a design issue for teammate 3).
  * Cross-message key references (kid instead of pub) would bring back the phase 3 "missing key" detour.
* **Constant factor, not a scaling fix.** The whole package is worth roughly **−20 to −25% of charged bytes and
  −15 to −20% of messages** at 100% adoption (inference, §7). Per-client cost was already flat in adoption; this
  makes it lower.
  * It is worth about **1.3× more application traffic** inside the same budgets.
  * It does not replace multi-app governance (teammate 1).
  * It matters more as apps send small structured items, which today are header-dominated (§6).

---

## 1. What the WoW channel actually allows

| Question | Answer | Tag |
|---|---|---|
| Addon message length | `C_ChatInfo.SendAddonMessage` text "at most 255 characters"; prefix ≤ 16 | (cited) [1] |
| Forbidden bytes | "All characters (decimal ID 1-255) are permissible except NULL (ASCII 0)" | (cited) [1] |
| Arrival unchanged | A developer test of all bytes 1–255 on WHISPER: all arrived. On SAY/YELL most did not, but those are disabled anyway | (cited) [2] |
| On Forever | `Wire.lua` header: bytes 1–255 travel unchanged on GUILD and Battle.net "checked in WoW Forever" | (cited, repo) |
| `\|` (pipe) | The disconnect reports concern `SendChatMessage`, not addon messages; a talk page reports that SendAddonMessage does not share those restrictions | (cited) [3][1] |
| UTF-8 validity | No documented requirement for addon messages. `SendAddonMessageLogged` is the variant that must be printable plain text; AzNet does not use it | (cited) [1] |
| `BNSendGameData` length | "Limited to 4078 bytes or less"; deprecated in 12.0.0 in favour of `C_BattleNet.SendGameData`, whose page states no limit | (cited) [4][5] |
| BNet ordering | "Delivery of Battle.net messages must not be assumed be in the same order that they are sent" | (cited) [4] |
| Forever BNet frame limit | **Unverified.** `client-limits.json` marks even the 255 B chat limit `verified: false` | (cited, repo) |

**Consequences (inference).**
* The channel is 8-bit clean except NUL. Text-safe encodings are the wrong tool: basE91 (≈ 23% overhead),
  base-122 (≈ 14%, built for UTF-8 validity) and yEnc (≈ 1–2%) all cost more than AzNet's XOR-0x80 escape.
  * The escape measured **1.18% overhead** on random bytes, against a 3/256 = 1.17% expectation (measured).
* The escape exists only because frames are tab-delimited, and because it has to remove NUL and its own escape
  byte. With length-prefixed binary framing, only NUL and the escape byte need escaping. That is 2/256 = 0.78%: a
  saving of about 0.1 B per 24 B field, which is negligible.
* **Keep `W.Esc` as it is.** It is already within 0.4% of optimal for this channel.
* The only escaping question that matters is worst-case expansion. A 24 B field can double in theory. Today's
  splitter measures length after escaping, so it already handles the worst case. A fixed-layout v2 must do the
  same: pack by escaped length, never by raw length.

---

## 2. Byte map of every frame kind as emitted today

Sources:
* (code) `Wire.EncodeEnvelope`, `Sync.MakeBeacon`, `Sync.MakeSummary`, `Y.RequestMissing`,
  `Wire.splitFrames` and the M packer in `Wire.Flush`.
* (measured) A two-node GUILD mesh on the real Lua (`frames.js`), with frames captured from `SendAddonMessage` and
  split into fields.

Notation:
* NL = author name length. Forever names are "First Last"; 13–18 in the captures, and the sim uses about 11–14.
* ε = expected escape bytes, 1.17% of the raw binary bytes.
* "+1" = a TAB delimiter.

### 2.1 Envelope `E` (P / R / V / D)

| Field | Encoding today | Bytes on wire (incl. delimiter) | Elidable or compressible? |
|---|---|---|---|
| frame tag `E` | ASCII | 2 | merge with kind into 1 byte |
| kind `P/R/V/D` | ASCII | 2 | 3 bits |
| author | `"First Last"` text | NL + 1 (14–19) | **= sender** on first-hop chat frames; back-reference inside an M frame |
| pub | 24 raw bytes, `W.Esc` | 25 + ε (≈ 25.3) | back-reference inside an M frame; removable entirely by a key-recovering signature (§5.4) |
| ts | `EncodeInt` base64 of unix seconds | 7 (6 chars + 1) | 4 raw (or 3 as 21 LSBs, §4.1) |
| pow | `EncodeInt(n)`, `"A"` when not needed | 2 (V/D), 2–4 (P/R) | 0 for V/D, 1–2 raw for P/R |
| sig | e‖s, 16 + 16 raw, `W.Esc` | 33 + ε (≈ 33.4) | 24 with a 64-bit challenge (§5.3) |
| **header subtotal** | | **NL + 73.7** (P/R), **NL + 72.7** (V/D) | |
| P: app, board | slugs ≤ 16 and ≤ 20 chars | 8 + 7 for `scrolls` / `tavern` | static table index, or a signed hash |
| P: title, body | `PackText` (49 tokens) | 0.90 × raw (measured) + 2 tabs | static Huffman ≈ 0.52–0.57 × raw |
| P: tags | comma list | 0–~100 | |
| R: app, root, parent | slug + 12-char + 12-char base64 IDs | 8 + 13 + 13 | IDs raw 9 + 9; parent omitted when = root |
| V: target, val | 12-char ID + `"1"`, `"0"` or `"-1"` | 13 + 1–2 | ID raw 9; val into the kind/flags byte |
| D: target | 12-char ID | 12 | raw 9 |

**Measured captures.**

| Item | Measured size | Field lengths (tabs omitted) | Charged (+40) |
|---|---|---|---|
| V, NL = 18 | **106 B** | `1\|1\|18\|25\|6\|1\|33\|12\|1`, 8 tabs | 146 B |
| R, NL = 18, 29 B packed body | **155 B** | `1\|1\|18\|25\|6\|2\|32\|7\|12\|12\|29`, 10 tabs | 195 B |
| P, NL = 13, 17 B title + 83 B body | **203 B** | `1\|1\|13\|24\|6\|2\|32\|7\|6\|17\|83\|0`, 11 tabs | 243 B |
| P, 880-char body | **769 B payload → 4 × C** | 225 + 225 + 225 + 134 B frames | **969 B in 4 messages** |

The sim fit (`test/sim/lib/calibration.json`) agrees:
* `V_base 87 + NL` (cited, repo)
* `R_base 112 + NL + 0.69 body`, `P_base 94 + NL + 0.74 text`
* average V frame 98.9 B and B frame 81 B in the quick profile (measured, repo output)

**Where a vote's 104 B of fields go (measured, NL = 18):** crypto 58.4 B (56%), author 18 (17%), ts/pow/kind/tag
9 (9%), target and val 13 (13%), escapes 2 (2%). The 8 tab delimiters (8 B) come on top, for 106 B on the wire.

### 2.2 Control frames

| Frame | Layout today (code) | Bytes | Notes |
|---|---|---|---|
| **B** beacon | `B` ‖ `1N1` (ver + scope) ‖ kid 6 raw ‖ digest 8 raw ‖ count (decimal) ‖ maxTs (base64) ‖ pub 24 raw ‖ buckets 24 raw | 2 + 4 + 7 + 9 + 2–5 + 2–7 + 25 + 24 = **76–84** (measured 76 and 81; sim average 81) | **kid is redundant.** `PinDirectKey` already requires `KeyId(pub) == kid`. pub is 31% of the frame. 116–124 B charged |
| **S** summary | `S` ‖ `Q`/`A` ‖ digest 8 ‖ `idx.bits` ‖ `salt:` Bloom 128 raw ‖ addressee ‖ shardVec 3 | 2 + 2 + 9 + 4 + (≤ 4 + 129.5 + 1) + (0 or NL) + 1 + 3 ≈ **155 + (0 or NL)** (SDK: 154–165; sim average 160) | The addressee is a full "First Last" name on GUILD. The Bloom is 83% of the frame |
| **W** want | `W` ‖ `id,id,…` (12 chars + comma) ‖ addressee on GUILD | 2 + 13n − 1 + (0 or NL + 1) | rare: 353 of 342k frames in the 4,000 a = 1 sim |
| **C** chunk | `C` ‖ msgId (≤ 3 chars) ‖ i ‖ tot ‖ 215 B slice | **10 B header** + slice; frames are ≤ 225 B, so **25 B of every full chunk's 250 B are unused** | Only single-frame entries can join an M frame, so a chunked item's short tail always costs a whole message |
| **M** pack | `M` ‖ (`\t` len `:` payload)* | 1 + (4–5 per part) | Votes: 2 per message (2 + 2 × 111 = 224 ≤ 250). A third does not fit |
| **K** cert | legacy, ingress only | — | never sent |

### 2.3 Why packing matters more than bytes

* **Per-message charge.** At the 4,000-player, 100% adoption quick-gate rung, the abstract engine's frame mix is as
  follows (measured, `test/gate-out/sim-quick/profile-quick.json`):

  | Frame | Frames | Average bytes | Charged incl. 40 B/msg | Share of charged |
  |---|---|---|---|---|
  | C (chunks and M packs) | 140k | 203 B | 34.0 MB | **49%** |
  | S | 52.8k | 160 B | 10.6 MB | 15% |
  | P | 35.5k | 197 B | 8.4 MB | 12% |
  | B | 58.7k | 81 B | 7.1 MB | 10% |
  | R | 26.4k | 174 B | 5.7 MB | 8% |
  | V | 28.4k | 99 B | 4.0 MB | 6% |

  * The 40 B charge is 13.7 of the 69.7 MB charged (**20%**).
  * Items (P, R, V and C) are 75% of the charged bytes.
* **Message tokens.** The broadcast class allows 0.19 msg/s (11.4 per minute). Vote throughput per class is
  therefore 2 × 11.4 ≈ 23 votes/min today. Every byte that lets one more item into a 250 B frame raises that by 50%
  (2 → 3) or more (inference).
* **Size cliffs.**
  * A post of 251–430 B pays **two** messages and 80 B of charge.
  * A 769 B post pays 4 × 40 = 160 B of charge plus 40 B of chunk headers and padding.
  * Under the sim's text model (title U[20, 70], body lognormal with mean 140 and σ 0.9, from
    `test/sim/lib/scenario.js`), **41% of posts are chunked and a post averages 1.54 messages** (inference,
    `model2.js`).

---

## 3. Candidate A: lossless "transcoding" wire v2 (no change to what is signed)

**Key observation.** Signatures, envelope IDs and digests are computed over *strings*:
`EnvSignString(kind, author, kid, ts, pow, bodyWire)`, `MakeEnvId(…)` and `itemKey(id, ts)`. None of them is
computed over the frame.

Every field of today's frame can be transcoded *losslessly* into a denser binary layout:
* ts and pow are integers.
* pub and sig are already raw.
* IDs are 12 base64 chars, exactly 72 bits.
* The text is a byte string that an entropy coder can reproduce exactly.

A v2 receiver rebuilds the exact v1 strings and verifies as today. Store, Crypto, IDs, digests and Bloom keys do not
change, and v1 and v2 can coexist behind a per-destination encoder choice.

This is the static-context header compression pattern of SCHC (RFC 8724 [6]; RFC 8824 [7] for CoAP):
* fields both ends know are **not-sent**; AzNet already does this with the scope tag inside the signature;
* small-domain fields are **mapping-sent** (app, board, kind);
* fields with a known reference are **LSB** (ts);
* the rest is **value-sent**;
* a **rule with literal fallback** covers values the table lacks.

ROHC [8] relies on per-flow cross-packet context and acknowledgements, and is the wrong fit (§4.5).

### 3.1 Proposed v2 envelope layout (one possible concrete rule)

| Field | v2 encoding | Bytes |
|---|---|---|
| tag + kind + flags | 1 byte, never 0: kind (2 bits), val for V (2 bits), flags (author = sender, author/pub = previous part, codec, parent = root) | 1 |
| author | omitted if `author = sender`; 1 B back-reference to an earlier M part; else 1 B length + bytes | 0 / 0 / NL + 1 |
| pub | omitted with the same back-reference; else 24 raw | 0 / 24 + ε |
| ts | 4 raw bytes, big-endian seconds | 4 |
| pow | P/R: 1 raw byte, plus a second byte if n > 255 (P(n > 255) = (63/64)^256 ≈ 1.8%); V/D: absent | 1 (P/R) / 0 |
| sig | 32 raw (v2) / 24 (v3 short challenge) | 32 + ε |
| app | 1 B index into a frozen table shipped with AzNet; index 0 = literal (1 B length + slug) | 1 / 1 + len |
| board | same scheme, with a per-release table of frequent boards | 1 / 1 + len |
| ids | 9 raw bytes each; R parent omitted when it equals root (flag) | 9 |
| title, body | codec byte (in flags): 0 = PackText literal, 1 = static Huffman over the PackText string (§4) | 1 + coded |

Delimiters disappear. Fixed fields have fixed widths, and variable ones carry a 1 B length.

### 3.2 Estimated sizes

From `model2.js` with NL = 14 and measured text ratios (inference):

| Item | Today | v2 header only (no text codec) | v2 + author elided (first hop) | v2 + author and pub back-referenced in an M frame |
|---|---|---|---|---|
| V | 100.7 B | 84.7 B | 69.7 B | 45.4 B |
| R (60 B body) | ≈ 176 B | ≈ 157 B (−9%); −9 B more if parent = root | −15 B more | −39 B more |
| P | ≈ 282 B average wire, 343 B charged | 330 B charged (−4.1%), −3.3% messages | | |

**Votes per 250 B message.**

| Vote form | Votes per message |
|---|---|
| Today | 2 |
| v2 | 2 |
| v2 + 1-byte M lengths, author elided | 3 |
| v3 short sig | 3 |
| Same author and pub back-referenced | 5–6 |

**Costs and losses.**
* **CPU:** negligible. Byte arithmetic plus `string.byte` and `string.char`; no `bit` library needed (inference).
* **Debuggability:** frames are no longer greppable text.
  * Needs a `/aznet dump` decoder and a test-harness dissector. The repo tests match on `'S\t'`-style prefixes and
    would need a decode helper.
* **Extensibility:**
  * Fixed widths need a version or rule ID. The first byte's flag space and a reserved "extension TLV follows" flag
    give the escape hatch SCHC uses.
  * The app and board tables must be append-only per protocol version. Unknown values always fall back to literals,
    so a stale table costs bytes and never correctness.
* **Robustness to loss:** unchanged. Every frame decodes on its own, and no state crosses messages.
* **Security:**
  * The author = sender flag may only be honoured on SendAddonMessage channels, where the chat server authenticates
    `sender`. Never on BNET, where the name comes from friend info.
  * The signature is still checked against the reconstructed author, so a lie only makes verification fail.
* **Prerequisites:**
  * New frame tags are frozen out of Wave 0/1 (`wave0-api-contract.md` §1.3), so this needs a protocol wave.
  * Senders choose v2 per destination only when every listener on that channel has announced v2. The beacon's
    version digit is already the place to announce it.
  * A mixed guild stays on v1 for broadcasts until it upgrades (inference).

### 3.3 Field-elision details and their scenarios

* **author = sender.** Applies to first-hop sends:
  * own items broadcast on GUILD or group;
  * pushes to WHISPER friends;
  * serves of the sender's *own* items.

  It saves NL + 1 ≈ 15–19 B per such frame. It does not apply to relays or serves of others' items (inference).
* **Intra-frame back-reference** ("same author and pub as part k"). Applies to:
  * vote bursts by one user;
  * serve batches in which an author repeats (popular authors);
  * guild relays of several items by one author.

  It saves NL + 25 ≈ 39 B per repeat. This is the robust version of key caching: the reference never leaves the
  message, so it cannot dangle (inference).
* **Cross-message key references** (send a 6 B kid or a 3–4 B key index instead of pub, and fetch on miss): **not
  recommended**.
  * Phase 3 measured the cost of exactly this: 90,177 parked envelopes, plus a 30–40 s `W K_…` round trip per miss
    (`phase3-research.md` D3).
  * On a broadcast channel a sender cannot know what every listener holds.
  * The pinned-key variant ("pub = the key my beacon pinned") fails for any listener who logged in after the last
    beacon, and Trickle backs beacons off to 30 min.
  * Use it only if teammate 3's data model gives a reliable "I hold key K" signal (inference).
* **PoW field on V/D:** 2 B of `"A\t"` that carry nothing. It goes away in v2.
* **Beacon kid:** 7 B, provably redundant (`PinDirectKey` recomputes it). Dropping it is free even in v1 framing,
  if receivers derive kid from pub.

---

## 4. Candidate B: payload compression for text

### 4.1 Measurement

Measured with `compress.js`, `huffpack.js` and `tok.js`. The corpus is 30 hand-written WoW-style test posts
(4,755 B in total: LFG, trade, recruiting, RP, guides, chat one-liners). A separately written set of 30 training
posts (3 KB) plus a 1.4 KB word list (4,477 B in total) is the only training data, so test and training share no
sentences.

Each size includes a 1 B codec flag and, where the output is binary, the `W.Esc` expansion.

| Codec | ≤ 100 B (n = 8) | 100–250 B (n = 19) | 250–500 B (n = 2) | > 500 B (n = 1) | **All** |
|---|---|---|---|---|---|
| PackText today (49 tokens) | 90.6% | 89.3% | 94.8% | 90.6% | **90.4%** |
| raw deflate, level 9 (≈ LibDeflate `CompressDeflate`) | 94.8% | 78.7% | 64.4% | 58.7% | 75.3% |
| raw deflate + 4.5 KB preset dictionary (≈ LibDeflate `*WithDict`) | 58.5% | 59.6% | 52.5% | 49.9% | **57.1%** |
| Brotli q11 (≈ 120 KB built-in static dictionary) | 85.5% | 71.4% | 53.6% | 53.0% | 67.6% |
| static Huffman order-0, trained | 64.8% | 61.5% | 58.6% | 57.9% | **60.9%** |
| static Huffman, 5 context classes | 63.7% | 59.0% | 56.0% | 56.5% | 58.7% |
| static Huffman order-1 (previous byte) | 58.1% | 54.2% | 51.3% | 50.7% | **53.7%** |
| word tokens + order-0 Huffman | | | | | 55.8% |
| **order-0 Huffman over the PackText output** (lossless on today's `bodyWire`) | | | | | **57.4%** |
| **order-1 Huffman over the PackText output** | | | | | **51.9%** |

**Reading (inference).**
* **Static entropy coding beats LZ on these sizes.**
  * Deflate without a dictionary loses on anything under about 150 B.
  * Deflate with a dictionary matches order-0 Huffman.
  * Brotli's huge static dictionary does not help short chat. Its benefit starts at a few hundred bytes.
  * This matches the zstd guidance [9] that small data needs a trained dictionary, and the Unishox design
    (entropy coding + dictionary + delta, aimed at short strings) [10].
* **Caveat.** This corpus is synthetic and written in fairly clean English. Real chat has more abbreviations, typos,
  item links (sanitised to text) and non-English realms.
  * I would plan on **0.60–0.65** of raw, not 0.52.
  * The model below is also run at 0.65.
  * A corpus of real posts (e.g. from a beta realm's SavedVariables) must be used to train the shipped table.
* smaz [11] and shoco [12] are hand-tuned versions of the same idea (a static English model).
  * A trained Huffman table is as small and as fast, and can be retrained per release or per app.
  * Unishox2's own README gives no comparative numbers (checked) [10], so I make no claim about it beyond its
    design.

### 4.2 CPU in pure Lua

Measured in wasmoon (PUC Lua 5.4 in WebAssembly, no `bit` library, so slower than WoW's Lua 5.1 with `bit`).

| Operation | Time |
|---|---|
| Naive bit-by-bit order-0 Huffman, 880 B | encode 1.38 ms, decode 2.05 ms |
| **Table-driven canonical Huffman** (13-bit lookup table, 8,192 entries), 880 B | **encode 0.150 ms, decode 0.147 ms**; 880 → 511 B, round trip exact |
| Today's PackText, 880 B | 0.085 ms; UnpackText < 0.01 ms |
| For scale: `C.Verify`, short message | 1.9 ms |
| For scale: `C.Verify`, 180 B message | 3.4 ms (SHA-256 dominates without `bit`) |
| For scale: `C.Sign` | 5.5 ms |

* A length-limited code (≤ 11 bits) shrinks the decode table to 2,048 entries per context.
* The order-1 variant needs one table per context class, so about 5 × 2,048 entries (inference).
* LibDeflate's README benchmark, in Lua 5.1 on a 132 KB input (cited [13]):
  * compression ratio 3.15–3.71;
  * compress 68–189 ms, about 0.5–1.4 µs/B;
  * decompress 27–48 ms, about 0.2–0.36 µs/B.
* Scaled to 1 KB, that is about 0.5–1.4 ms to compress and 0.2–0.4 ms to decompress, plus per-call setup (inference).
* LibDeflate's `CreateDictionary` uses about 50× the dictionary size in memory, about 1.6 MB for 32 KB, once per
  session (cited [14]).

### 4.3 Design: transcode, and decode on the receiving side

* **Option B1 (recommended): transcoding.** The wire carries Huffman(PackText string).
  * The receiver decodes to the exact `bodyWire` and verifies as today. The codec choice is a v2 flag.
  * Relays pay one decode (about 0.15 ms per 880 B) per new item. Duplicates are dropped by ID first, which needs
    the ID, which needs the body. So the cost per duplicate delivery is also one decode: cheap.
  * No store or signature change.
* **Option B2: sign the coded form** (store compressed, decode lazily at display).
  * Relays never decode. App-specific codecs (per-app tables) then never need network-wide deployment: a relay
    stores and forwards opaque bodies.
  * Costs:
    * a signature-domain change;
    * core validation (lengths, sanitisation) moves to display time and must cap decoded output (decompression
      bombs are impossible with static Huffman, but cap anyway);
    * `MAX_*_LEN` checks become lazy.
  * This is the right model *if* teammate 1 or 4 wants per-app codecs. B1 is enough for one frozen English model.
* **Per-app dictionaries or tables.** One table costs about 0.5–2 KB of Lua data plus a codec ID.
  * Under B1, every relay must know every app's table. That couples releases: a table cannot change without a
    version.
  * Under B2, only the app's own clients need it.
  * This is zstd's "dictionary ID" pattern [9] (inference).
* **Escaping.** The Huffman output is binary and goes through `W.Esc` (+1.2%, included in the table).

### 4.4 Effect

`model2.js`/`model4.js`, sim size distributions, NL = 14, 200k samples (inference):

| Variant | Post msgs/item | Post chunked | Post charged/item | Δ charged | Δ msgs | Reply Δ charged | Reply Δ msgs |
|---|---|---|---|---|---|---|---|
| today | 1.542 | 41.3% | 343.4 B | — | — | — | — |
| D: Huffman text only (ratio 0.54) | 1.198 | 17.3% | 257.6 B | **−25.0%** | **−22.3%** | −11.1% | −5.4% |
| D at a pessimistic ratio of 0.65 | 1.297 | 24.3% | 283.5 B | −17.4% | −15.9% | | |

**Scenarios.** Long posts gain the most, by far. Replies gain modestly, and votes, beacons and summaries not at all.
Cold join gains, because backlog is mostly posts by bytes.

---

## 5. Candidate C: identifiers, keys and signatures

### 5.1 Identifier sizes

Collision probabilities use p ≈ n²/2^(b+1); attack costs assume a GPU at about 10^10 SHA-256/s. All rows are
(inference).

| Identifier | Bits today | Accidental collision: one store (1,500) | Accidental collision: realm (~10^6 items per 14 days) | Adversarial |
|---|---|---|---|---|
| envelope ID (12 b64 chars) | 72 | 2.4 × 10⁻¹⁶ | 1.1 × 10⁻¹⁰ | collision ≈ 2^36 SHA-256 ≈ seconds |
| vote slot `V_` + 10 chars | 60 | — | — | only the voter's own slot |
| kid | 48 | 20k keys: 7 × 10⁻⁷ | — | second preimage on a chosen kid ≈ 2^48 ≈ hours on a GPU |
| a 48-bit ID (if truncated) | 48 | 4 × 10⁻⁹ | 1.8 × 10⁻³ | collision ≈ 2^24 ≈ instant |

* **Equivocation is already possible at 72 bits.** An author can mint two different envelopes, each signed with
  their own key, with the same ID and ts in about 2^36 work.
  * `itemKey = id:ts` and the digest hash only (id, ts), so the two halves of the network would agree on the digest
    and never repair the split.
  * This is a data-model issue (teammate 3): include a sig or body hash in the digest key. It is listed here because
    it rules out *shortening* IDs.
* **Recommendation.**
  * Keep 72 bits and encode them raw: 9 B instead of 12 chars + tab (−4 B per reference; R has two).
  * Short salted IDs (BIP 152-style 6 B SipHash [15]) are fine for *requests* (W, and teammate 3's ID lists),
    because a collision only sends the wrong item, which then fails ID verification.
* **kid.** Stays at 48 bits and is never sent in E frames anyway. Where a kid matches, also compare the full pub
  (e.g. in pin and quota lookups). That is a review point for the owner, because an attacker can grind a kid
  collision against a chosen victim key in about 2^48 work.

### 5.2 Self-certifying pub versus a key cache

The 24 B pub is 21% of a vote. The phase 3 decision was to carry it (`phase3-research.md` Change 1), and §3.3 above
explains why cross-message references are not worth bringing back. The safe reductions are:
1. the intra-frame back-reference (§3.3);
2. a signature that *recovers* the key (§5.4).

### 5.3 Short Schnorr: a 64-bit challenge

* **Mechanism.** `C.Sign` today produces e = H(R‖pub‖m) mod q as a full 128-bit value, plus s (16 B). Truncate e to
  64 bits; s stays 128-bit. The signature is 24 B instead of 32.
* **Security.**
  * Schnorr's original scheme used a t-bit challenge [16].
  * Neven, Smart and Warinschi [17] show that the hash requirements are random-prefix (second-)preimage resistance.
    They *conjecture* that an n-bit hash then gives about n-bit security, which allows "half-length" challenges and
    signatures about 25% shorter.
  * Brown [18] argues that the proof is too loose to give meaningful guarantees for short Schnorr.
  * Practically (inference):
    * Forging needs a 64-bit preimage per message (about 2^64 SHA-256), which matches the 2^64 Pollard-rho bound of
      the 128-bit subgroup.
    * Both are far above the scheme's real weakest point: NFS discrete logarithms in the 189-bit field, which the
      threat model already accepts ("casual anti-spoofing only", `Crypto.lua` header).
    * The short challenge therefore does not lower the effective security floor.
* **CPU.**
  * The verifier's `powY(Y, e)` drops from 128 squarings + ≤ 32 multiplications to 64 + ≤ 16.
  * Measured in wasmoon: `ValidatePubKey` (one 128-bit `powY`) costs 0.53 ms and a short-message verify costs
    1.9 ms. That suggests about −0.26 ms per verify, or −14% here (measured, then inference).
  * With WoW's `bit` library SHA-256 is cheaper, so the saving is a larger share there, up to about −35%
    (inference).
* **Wire win.** −8 B per envelope (−8.4 with ε).
  * Votes: 76.7 B in v2, 3 per M message.
  * Posts (with v2 + app index): another −3% charged.
* **Costs.**
  * A signature-domain change (`AzNet-Env-v3`), with verifiers supporting both forms during rollout.
  * A shorter security argument to defend.
* **Prerequisites.** A protocol wave. Ideally bundle with the other signed-form changes: app hash, recovery, digest
  key.

### 5.4 Key-recovering Schnorr (R, s): drop pub from envelopes

* **Mechanism.**
  * Sign with e = H(R‖author‖ts‖body…) and transmit (R, s) = 24 + 16 B. The message must not include kid or pub
    (that would be circular).
  * The verifier recovers Y = (R · g^(q−s))^(e⁻¹ mod q).
  * It then derives kid = KeyId(Y), checks Y against the validity cache (one `powY(Y, q)` per *new* key), and
    applies pins and trust as today.
  * This is the Schnorr analogue of ECDSA public-key recovery.
* **Wire win.** Today pub + sig = 56 B + 2 tabs. R + s = 40 B: **−16 B per envelope**, versus −8 B for the short
  challenge.
  * A v2 vote becomes about 69 B (3 per message), or 54 B with author elided (4 per message).
* **CPU.** One `powG` + one 128-bit `powY` + one inverse mod q per *new* envelope: about the same as today's verify,
  and no short-challenge saving.
  * The cost is pushed *earlier*. Today the envelope ID (which needs kid) is computed before any crypto, so
    duplicates cost one hash.
  * With recovery, duplicate detection needs a cache keyed by (R, s) bytes → (kid, verified). Without it, every
    duplicate delivery (1.4–2.6 deliveries per needed item in the standard profile) would cost a full
    exponentiation (inference).
* **Security.**
  * e = H(R‖m), with no key prefix, is Schnorr's original form.
  * Key prefixing matters only for multi-user tightness, which Bernstein [19] argues is not needed.
  * Recovery removes the "key carried in the envelope" self-certification. The same binding comes from the
    verification equation instead.
* **Verdict.** It is the larger byte win, but it carries more implementation and DoS-ordering risk. Prototype it
  only if bytes per item still bind after A and B.

### 5.5 Batch verification, half-aggregation, amortised signatures

All (inference).

* **Batch verification.** (e, s) signatures cannot be batched, because the verifier needs R. Switching to (R, s)
  costs +8 B (24 B R versus 16 B e) to let several Schnorr verifies share squarings (Straus/Shamir multi-exp, about
  3× cheaper per extra signature). CPU is not the binding resource and bytes are, so **reject**.
* **Half-aggregation** (Chalkias et al. [20]). n signatures become n R's plus one s: 24n + 16 B, against 24n B for
  n short signatures.
  * It never wins with a 189-bit R.
  * An aggregate cannot be split per item for relay or store.
  * **Reject.**
* **Merkle-root signing** (one signature over a batch; each item relayed with an authentication path). For
  independent relay, each item needs a log₂(n) × 9 B path: 27 B for n = 8, which is more than a 24 B short
  signature. **Reject** for independently relayed items.
* **Per-author vote batch** (one envelope = N (target, val) pairs, one signature).
  * About 10 B per vote plus about 77 B per batch: roughly 18.5 B per vote at N = 8, so 10–12 votes per message
    instead of 2.
  * This is the only amortisation that pays, but it is a data-model change (LWW slot granularity, the digest unit,
    partial supersession). Teammate 3 owns it; the wire side is easy.

### 5.6 Elliptic-curve alternative (rejected for now)

* A 128-bit-order curve (e.g. SEC 2 v1 secp128r1 [21]) would give a 17 B compressed pub and still a 24 B short
  signature. It would also *remove* the 189-bit field NFS weakness.
* A scalar multiplication is about 128 doublings × 8–10 field multiplications. That is roughly 8× today's `powY`,
  about 3–5 ms per verify, which breaks the 2 ms per frame budget (inference).
* Revisit only if security, not bytes, becomes the priority.

### 5.7 PoW on the wire

* **Cost today.** 2 B on V/D (useless) and 2–4 B on P/R. Minting costs about 64 SHA-256 on average; 36 ms was
  measured without `bit`. Verifying costs one SHA-256.
* **v2 encoding.** 0 B on V/D and 1 B (rarely 2) on P/R.
* **Beyond encoding.** 6 bits (64 hashes) is no real Sybil barrier next to the server-authenticated sender rate,
  per-author quotas and the per-sender inbound cap. Dropping PoW saves 1–2 B and the mint time. That is a policy
  call for teammate 1 (inference).
* **Alternatives with zero wire cost.** Grinding the signature nonce, or the ts low bits, needs a new R (a full
  `powG`) per attempt: 64 × about 0.3 ms. That is workable for posts, but it makes signing non-deterministic.
  Not worth it for 1 B.

---

## 6. Candidate D: framing

| Change | Mechanism | Bytes | Messages | Costs |
|---|---|---|---|---|
| **D1: 1-byte M part length** | binary length 1–250 (never NUL) instead of `\t` + digits + `:` | −3 to −4 B per part | votes: lets the 3rd fit with v2 / short sig | v2 frame tag; binary |
| **D2: binary C header + 246 B slices** | tag, msgId (2 B), i ‖ tot (1 B) = 4 B; slice 246 instead of 215 | −6 B per chunk; posts −2.3% charged | posts **−3.2%** | `LIMITS.CHUNK_SLICE` is a frozen contract value; needs the API wave |
| **D3: pack C tails into M** | let the last chunk of an item ride in an M frame with other single-frame entries for the same destination | −40 B charge per chunked item when a companion is queued | up to −1 message per chunked item (41% of posts), when a companion is queued | Wire packer change only; **works within v1 framing** |
| **D4: large BNET frames** | send BNET frames up to about 560 B (under the 600 B burst minus the 40 B charge), chunking only beyond that | posts −8.4% charged | posts **−32.4%**, replies −7.2% on BNET links | Needs an in-game check of Forever's `BNSendGameData` / `C_BattleNet.SendGameData` limit and throttle. Current receivers already accept BNET up to 4096 B (`Wire.ReceiveFrame`), so it is backward-compatible |
| **D5: length prefixes versus delimiters, generally** | fixed widths plus 1 B lengths remove all TAB delimiters | 8–11 B per envelope | — | part of A |

Two notes (inference):
* For D4, the frame size must also stay at or below the byte bucket's burst (600 B), or a single frame would stall
  the queue.
* BNET is the dominant serve channel (62% of serves in phase 3), so D4's message cut lands where serve backlog
  lives.

---

## 7. Candidate E: beacons and summaries (encoding only)

All sizes (inference).

| Frame | Today | Compact v2 | Notes |
|---|---|---|---|
| B with pub | 76–84 B (116–124 charged) | **64 B** (tag 1, ver/scope 1, digest 8, count 2, maxTs 4, buckets 24, pub 24), 104 charged, **−16%** | kid dropped (derived) |
| B without pub | — | **46 B**, 86 charged, **−31%** | Send the pub only in the first beacon per channel session, and in every k-th one (k = 4). Average ≈ −25%. Listeners that need the pin get it within k Trickle steps; a late joiner waits longer for DIRECT trust, though gossip trust works anyway |
| S unicast | ≈ 155 B | ≈ 145 B | flags and shard 1 B, salt 2 B raw |
| S on GUILD | ≈ 155 + NL B | ≈ 148 B | addressee as a 3 B hash of the name (a collision makes two peers answer: harmless) |

**Bloom → Golomb-coded set** (BIP 158 [22]; teammate 3's call). For n = 110 items per shard at a false-positive
rate of 2⁻⁶ ≈ 1.6%, a GCS needs about n(P + 1.5) bits ≈ 104 B, against the Bloom's 128 B at 2.1%. At the 180-item
cap it would need 169 B. Golomb-Rice decode in pure Lua is about 110 × 8 bit reads, well under 0.3 ms (inference).

**Idle and bridges.**
* Beacons are most of what an idle client sends. B compaction is the idle-cost item: S7, a 10% byte share.
* Bridges send per-link beacons and S to friends, so the same savings apply per link.

---

## 8. Schema encodings and cross-message contexts (evaluated, rejected)

* **CBOR [23] / MessagePack [24].**
  * Self-describing; at least 1 type/length byte per field. Equal to today's tab per field, but no gain over a
    fixed layout.
  * Pure-Lua 5.1 implementations need `string.pack`-free arithmetic: workable, but they buy nothing here.
* **protobuf [25].** A tag byte + length byte per field: +1 B per field against tabs, more than the fixed layout.
  Its varints would help only the ts and count fields (−2 to −3 B).
* **Cap'n Proto packing [26].** Elides zero bytes in 8-byte words. AzNet's fields are high-entropy (pub, sig, IDs,
  hashes), so there is nothing to elide. Its 8-byte alignment adds padding.
* **FlatBuffers.** vtables and alignment cost more bytes than they save. Zero-copy reads are irrelevant in Lua.
* **Varints / LEB128.** Useful for the B count and lengths above 127. Use them for those 2–3 fields; everything else
  is fixed-width.
* **ROHC-style cross-message header contexts [8]** (e.g. "same author as my last frame"). They need reliable,
  ordered, per-receiver context.
  * AzNet has broadcast with members joining and leaving, lossy whisper queues and unordered BNET [4].
  * A lost context frame would make every later frame undecodable for that listener.
  * **Reject.** Confine contexts to one message (the M-frame back-reference).
* **Delta timestamps across frames:** same problem. Inside an M frame, the delta to the previous part (1–2 B)
  saves about 2 B per extra part. That is minor; include it only if the M layout is being redone anyway.
* **21-bit ts LSB** (SCHC LSB). The TTL is 14 days (1,209,600 s < 2²¹), so the receiver can rebuild ts from its
  clock if |now − ts| < 2²⁰ s, allowing for 300 s of future skew. That saves about 1 B against 4 raw bytes. Not
  worth the edge cases.

---

## 9. Scenario matrix (who gains what)

| Optimization | Small votes | Long posts | Idle beacons | Bridges (BNET / whisper) | Cold join (backlog) | Many apps |
|---|---|---|---|---|---|---|
| A: v2 header | ++ (−16 B; 3 per message with D1) | + (−3% msgs) | — | + | + | ++ (small items are header-dominated) |
| A: author = sender | + (first hop) | + | — | − (not on BNET) | — (relays) | + |
| A: intra-M back-reference | +++ (5–6 per message in bursts) | — | — | + (serve batches) | + | + |
| A: app/board tables | — | + (−13 B) | — | + | + | ++ (long slugs cost 1 + len today) |
| B: static Huffman text | — | +++ (−25% bytes, −22% msgs) | — | ++ | +++ | + (English model; per-app tables need B2) |
| C: short Schnorr | + (−8 B; 3 per message) | + | — | + | + | + |
| C: key-recovering sig | ++ (−16 B) | + | — | + | + (but duplicate deliveries need a cache) | + |
| D3: C tails in M | — | ++ | — | ++ | ++ | + |
| D4: large BNET frames | — | +++ on BNET (−32% msgs) | — | +++ | +++ | + |
| E: compact B | — | — | ++ (−16 to −31%) | ++ | + | — |
| E: compact S (+ GCS) | — | — | — | + | ++ | — |

**Many apps.** A 20 B structured app item costs about 165 B charged today: about 88 + NL B of header and app,
20 B of payload, and 40 B of charge.
* v2 + short sig + app index + author elided brings it to about 76 B + 40 = 116 B (−30%).
* Back-referenced inside an M frame, it is about 52 B, and 4 fit in one message.

These are the gains that keep small-item apps from multiplying message counts (inference).

### 9.1 Aggregate estimate at 100% adoption

All (inference).

* **Basis.** The sim's charged shares (§2.3). C frames include M packs, so attributing C to posts overstates the post
  share. I quote a range.
* **Package T1: lossless transcoding** (v2 header, app/board tables, raw IDs, 1 B M lengths, binary C with 246 B
  slices, compact B and S, Huffman text):
  * posts −31.5% charged and −25% messages (−26.5% / −22% at a 0.62 text ratio);
  * replies −23%;
  * votes −13% (with author elision, −25%);
  * beacons −16 to −31%;
  * S −4%.
  * **Total: about −18 to −25% of charged bytes and −15 to −20% of messages.**
* **T1 + short Schnorr: about −20 to −27%.**
* **D4 (large BNET frames)** adds up to about −30% of post messages on BNET links, which are about half of serves.
* **On the gate metrics.** Today's R4 mean is 35 B/s. It would become about 27–29 B/s, so the headroom to the 50 B/s
  budget grows from 1.43× to about 1.8×. R1 and R5 (message rates) fall roughly in proportion to item messages.
* None of this changes the scaling exponents (S1, S8): it is a constant factor.

---

## 10. Ranked shortlist

Ranked by (gain on the binding resources: messages first, then bytes) ÷ (risk × effort).

| Rank | Item | Win | Cost / risk | Prerequisite |
|---|---|---|---|---|
| **1** | **D4: large BNET frames (≤ ~560 B)** | posts −32% msgs, −8% bytes on BNET; serve-heavy links | Tiny code change; backward-compatible (receivers accept 4096 B). Risk: unverified Forever limit or throttle | **One in-game check** of BNSendGameData length and throttle on 1.60.1 |
| **2** | **D3: pack the C tail into M; drop the redundant beacon kid** | up to −1 msg per chunked post (41% of posts) when a companion is queued; −7 B per beacon | Small Wire/Sync change, v1-compatible. The kid drop needs receivers to derive kid | none (kid: a receiver-side change first, then the sender) |
| **3** | **B1: static Huffman over the PackText output (lossless transcoding)** | posts −25% charged, −22% msgs; replies −11%; cold join | About 150 lines of Lua; 0.15 ms per 880 B; table memory about 20–100 KB; must train on a real corpus; a debug decoder | v2 frame tag or codec flag (protocol wave); real-post corpus |
| **4** | **A: v2 compact header** (kind/flags byte, raw ts/pow/IDs, no tabs, 1 B M lengths, binary C, app/board tables with literals, author = sender, intra-M back-reference) | V 100.7 → 84.7 B (69.7 first hop, 45 back-referenced); 2 → 3–6 votes per msg; P/R −10 to −20 B; small app items −30% | Binary wire (debug tooling); per-destination version choice; LIMITS.CHUNK_SLICE change | Protocol wave; beacon advertises v2 |
| **5** | **E: compact beacon** (fixed layout, pub every k-th beacon) | idle beacons −16 to −31% | Late joiners get DIRECT trust later | rank 2 (kid drop); Trickle interplay with teammate 5's model |
| **6** | **C: short Schnorr (64-bit challenge)** | −8 B per envelope; verify −14 to −35% CPU | Changes the signed form; rests on a conjecture ([17] vs [18]); dual verify during rollout | A v3 signing wave; bundle with the other signed-form changes |
| 7 | C: key-recovering (R, s) signature | −16 B per envelope (instead of rank 6) | (R, s) → kid cache needed so duplicates stay cheap; more DoS-ordering care | Prototype after 1–6 if bytes per item still bind |
| 8 | S compaction (addressee hash, binary fields) / GCS | S −4 to −9% / Bloom −20% at the same FP | Small / teammate 3's design | teammate 3 |
| 9 | B2: sign the coded form + per-app codec tables | lets apps bring their own models without network-wide deployment | Signing change; lazy validation | teammate 1/4 decision on per-app codecs |
| — | **Rejected:** cross-message key references, ROHC contexts, CBOR/protobuf/Cap'n Proto/FlatBuffers, batch verification, half-aggregation, Merkle amortisation, EC curves (CPU), shorter IDs (equivocation), text-safe base-N encodings | | | |

**Open verification items.**
1. Forever 1.60.1 `BNSendGameData` / `C_BattleNet.SendGameData` maximum length and throttle (for rank 1).
2. A corpus of real posts to train and validate the Huffman table: does the 0.52–0.57 ratio hold? I would plan on
   0.60–0.65.
3. Timing in real WoW Lua 5.1 with the `bit` library, for Huffman and verify. wasmoon is a conservative proxy.

---

## 11. Scripts (throwaway, outside the repo)

All in `C:\Users\Nikolai\AppData\Local\Temp\claude\588d2086f65d37ae\c3b18a20-55eb-4501-97c8-7ac4fc138276\scratchpad\wire\`:

* `bus.js`, `frames.js`, `dissect.js`: run the real addon (Base/Crypto/Store/Wire/Sync) on two nodes in the repo's
  wasmoon runtime, capture frames and split them into fields (§2).
* `bench.js`, `bench2.js`: Sign, Verify, `ValidatePubKey`, SHA-256, PoW mint, Esc/Unesc and PackText timings (§4.2,
  §5.3).
* `corpus.js`, `compress.js`, `huffpack.js`, `tok.js`: codec comparison (§4.1).
* `huffbench.js`, `huffbench2.js`: pure-Lua Huffman codec timings (§4.2).
* `model2.js`, `model3.js`, `model4.js`: Monte-Carlo frame and charge model over the sim's size distributions (§2.3,
  §3.2, §4.4, §6).

## References

1. warcraft.wiki.gg, API C_ChatInfo.SendAddonMessage. https://warcraft.wiki.gg/wiki/API_C_ChatInfo.SendAddonMessage
2. LenweSaralonde, test of characters 1–255 through SendAddonMessage (gist).
   https://gist.github.com/LenweSaralonde/d51e415df69bb1fc9ab6eb4de85cedfe
3. warcraft.wiki.gg, Talk: Valid chat message characters (pipe disconnects with SendChatMessage).
   https://warcraft.wiki.gg/wiki/Talk:Valid_chat_message_characters ; and Talk: API SendAddonMessage
   https://warcraft.wiki.gg/wiki/Talk:API_SendAddonMessage
4. warcraft.wiki.gg, API BNSendGameData ("Limited to 4078 bytes or less"; unordered delivery; deprecated in 12.0.0).
   https://warcraft.wiki.gg/wiki/API_BNSendGameData
5. warcraft.wiki.gg, API C_BattleNet.SendGameData. https://warcraft.wiki.gg/wiki/API_C_BattleNet.SendGameData
6. A. Minaburo et al., RFC 8724, "SCHC: Generic Framework for Static Context Header Compression and
   Fragmentation", 2020. https://www.rfc-editor.org/rfc/rfc8724
7. A. Minaburo et al., RFC 8824, "Static Context Header Compression (SCHC) for the Constrained Application Protocol
   (CoAP)", 2021. https://www.rfc-editor.org/rfc/rfc8824
8. K. Sandlund et al., RFC 5795, "The RObust Header Compression (ROHC) Framework", 2010.
   https://www.rfc-editor.org/rfc/rfc5795 ; C. Bormann et al., RFC 3095. https://www.rfc-editor.org/rfc/rfc3095
9. Zstandard, "The case for Small Data compression" (trained dictionaries, dictionary IDs).
   https://github.com/facebook/zstd#the-case-for-small-data-compression
10. Unishox2 (hybrid entropy/dictionary/delta coder for short strings). https://github.com/siara-cc/Unishox2
11. S. Sanfilippo, smaz. https://github.com/antirez/smaz
12. C. Schramm, shoco. https://ed-von-schleck.github.io/shoco/
13. SafeteeWoW, LibDeflate (README benchmark, Lua 5.1). https://github.com/SafeteeWoW/LibDeflate
14. LibDeflate API documentation (CreateDictionary, *WithDict, EncodeForWoWAddonChannel).
    https://safeteewow.github.io/LibDeflate/source/LibDeflate.lua.html
15. M. Corallo, BIP 152, "Compact Block Relay" (6-byte SipHash short IDs).
    https://github.com/bitcoin/bips/blob/master/bip-0152.mediawiki
16. C. P. Schnorr, "Efficient signature generation by smart cards", Journal of Cryptology 4(3), 1991.
    https://doi.org/10.1007/BF00196725
17. G. Neven, N. P. Smart, B. Warinschi, "Hash function requirements for Schnorr signatures", J. Mathematical
    Cryptology 3(1):69–87, 2009. https://core.ac.uk/download/85210457.pdf
18. D. R. L. Brown, "Short Schnorr signatures require a hash function with more than just random-prefix resistance",
    IACR ePrint 2015/169. https://eprint.iacr.org/2015/169
19. D. J. Bernstein, "Multi-user Schnorr security, revisited", IACR ePrint 2015/996. https://eprint.iacr.org/2015/996
20. K. Chalkias, F. Garillot, Y. Kondi, V. Nikolaenko, "Non-interactive half-aggregation of EdDSA and variants of
    Schnorr signatures", CT-RSA 2021, ePrint 2021/350. https://eprint.iacr.org/2021/350
21. SECG, SEC 2 v1.0, "Recommended Elliptic Curve Domain Parameters" (secp128r1), 2000.
    https://www.secg.org/SEC2-Ver-1.0.pdf
22. O. Osuntokun, A. Akselrod, J. Posen, BIP 158, "Compact Block Filters for Light Clients" (Golomb-coded sets).
    https://github.com/bitcoin/bips/blob/master/bip-0158.mediawiki
23. C. Bormann, P. Hoffman, RFC 8949, "Concise Binary Object Representation (CBOR)", 2020.
    https://www.rfc-editor.org/rfc/rfc8949
24. MessagePack specification. https://github.com/msgpack/msgpack/blob/master/spec.md
25. Protocol Buffers, Encoding. https://protobuf.dev/programming-guides/encoding/
26. Cap'n Proto, Encoding: Packing. https://capnproto.org/encoding.html#packing
27. Basis for comparison only: basE91 (http://base91.sourceforge.net/), base-122
    (https://blog.kevinalbs.com/base122), yEnc (http://www.yenc.org/).
