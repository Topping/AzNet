const fs = require('fs');
const P = 'F:/code/AzNet/docs/phase4-research/density/2-envelope-header.md';
let s = fs.readFileSync(P, 'utf8');
const R = {};
R.SHORT = `* **Two tiers.** **v2T** re-encodes today's envelope *losslessly* (the store sees exactly today's strings; signatures,
  ids and digests unchanged). **v3** adds a new signed form: a 64-bit Schnorr challenge over a keyless hash, so the
  same signature travels as a 24 B e-form or a 40 B key-recovering R-form, plus app on V/D and PoW folded into ts.
* **Round trip on the whole corpus:** 395k envelope transmissions (guild 70.9k, bnet 111k, gate 213k) transcoded with
  **0 failures**; every v2T/v3 frame produced by the repacker (3.41M item decodes over 3 runs × 3 windows × 2 formats)
  decoded back **with 0 mismatches**; v2T items re-encode to the **byte-identical v1 frame** (measured).
* **Bytes per item** (one item alone in a frame, mask byte included; measured, gate run, sim names of 11.4 chars;
  last column from the real-crypto test with 13–18-char names):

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
  1. **Bundle frames with a 1-byte mask** (no tabs, no \`W.Esc\`, no M part headers, 4 B chunk headers, chunk tails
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
     on 0.3–1.2% of items, back-references on 0.2–2.5% of votes), because 98.8% of envelope transmissions are relays
     and serves of other people's items.
* **Rejected after checking:** dropping the author because pub determines it (needs cross-message state; breaks
  \`TRUST_DIRECT\` and display), compressing pub below 24 B (no compact encoding exists for a prime-field subgroup),
  recomputing PoW at the verifier (attacker-controlled worst case), coarser ts resolution (breaks the LWW +1 rule),
  shorter ids (equivocation).
* **CPU** (wasmoon Lua 5.4, no \`bit\`): encode **0.017–0.020 ms per item**, unmask + decode **0.024–0.028 ms per
  frame** over all corpus frames: about 1% of one signature verification.`;
R.ELIDABLE = `**0.3–1.2% of envelope transmissions** in the corpus (author = server-authenticated sender on a non-BNET
  channel; \`stats.js\` and the packer's mode counts, measured). 98.8% of envelope transmissions are relays and serves
  of other people's items (member 1: serves after a summary are 69% of bytes), so elision saves 10–17 B on a small
  minority. It matters more for apps that broadcast their own items directly (report 3's ephemeral and guild-scope
  classes).`;
R.BACKREF = `On the corpus, with a 5.3 s packing window, 0.2–2.5% of votes and 0.5–1.8% of all items used it
  (measured): the corpus's streams rarely carry two items of one author together. It is the right tool for vote
  bursts by one user (6 votes per message instead of 4) and for serves of a prolific author's backlog, and it costs
  nothing when unused (the 2 bits of I are needed anyway).`;
R.SIMCH = '11.4'; R.SIMTODAY = '12.4 B'; R.SIMCODED = '10.4 B'; R.SIMSAVED = '2.0 B';
R.REALCH = '16.9'; R.REALTODAY = '17.9 B'; R.REALCODED = '11.6 B (0.69 B/char)'; R.REALSAVED = '**6.3 B**';
R.POWGROUND = '57–61% (68 and 73 of 120 P/R items in two runs)';
R.LEDGER = `Ledger wire cost (measured, v3 R-form, real 16.9-char name):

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
message.`;
R.PACK = `### 8.1 Within one frame (no cross-message state)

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
seconds that still fits (today's \`Wire.Flush\` rule, which also skips entries that do not fit). The baseline is today's
v1 M/C rules under the same W; at W = 0 it reproduces today's frame count within 0.2% (83,851 vs 84,038, guild).
B, S and W payloads are carried as LEGACY items, unchanged (their compact forms are other members' lanes). Charged =
bytes + 40 per message. W = 5.3 s is one message token at 0.19 msg/s: consecutive frames of a stream are ≈ 5.25 s
apart at the median (\`stats.js\`), so streams are token-bound and the next payload was usually already queued; any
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
PackText bytes, and their gain composes with these numbers.`;
R.LEDGERTABLE = `Bytes saved per kind are measured on the gate run (sim names; real-name values in brackets). CPU in
wasmoon Lua 5.4.

| # | Technique | V | R | P | Messages | CPU | What is lost |
|---|---|---|---|---|---|---|---|
| 1 | Mask byte + bundle frames (no tabs, no W.Esc, no M part headers) | −11 B (tag 4 + 8 tabs + 0.64 esc − 1) | −13 B | −14 B | enables all packing; 4 B chunk header (−6 B per chunk), 246 B slices | one \`find\` + one \`gsub\` per frame | greppable text frames: needs a dissector (\`/aznet dump\`, test helper) |
| 2 | Header bit-packing (K/I/S/T/app/kind bits) | included in 1 | | | | | layout fixed per version; changes go through kinds 5–7, EXT, S |
| 3 | ts10 / ts21 against the receiver clock | −5.75 B | −5.75 B | −5.75 B | | one mod | a ts10 item arriving > 167 s late or with > 196 s clock offset fails its signature (the sender keeps 600 s / 60 s margins) |
| 4 | PoW: 0 B on V/D, varint on P/R (v2T); folded into ts (v3) | −2 B | −1.4 B (v3 −2.4) | −1.4 B (v3 −2.4) | | v3 author: same ~64 hashes | v3: post time up to 60 s early |
| 5 | Raw 9 B ids, parent = root flag | −4 B | −8 B; −17 B when parent = root | | | | non-canonical ids fall back to LEGACY |
| 6 | 5-bit name codec | −2.0 B [−6.3 B] | same | same | 4 v3 votes per message for names ≤ 15 chars | ~0.005 ms | none (lossless for any bytes) |
| 7 | Author = sender (I = 1) | −10.4 B [−11.6] on 0.3–1.2% of items | same | same | | | none: a wrong reconstruction fails the signature; never on BNET |
| 8 | Intra-frame back-reference (I = 2/3) | −28.5 B (v3) / −36 B (v2T) on 0.2–2.5% of votes | −28.5 | −28.5 | one voter: 6 votes per message | | none (the reference never leaves the message) |
| 9 | App: 3-bit table (P/R), hash24 escape; app added to V/D (v3) | +3 bits | −7.6 B | −7.6 B | | | table governance; hash24 collisions 0.03% at 100 apps |
| 10 | Board table / default | | | −6 B (\`tavern\`) | | | table governance |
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

**Debuggability.** Frames are binary; the prototype's \`DecodeRaw\` is the dissector that \`/aznet dump\` and the test
harness need. Per-item mode counters (I, T, S) make the encoder's choices observable.

**Extensibility.** Kinds 5–7, control sub-types, signed EXT and unsigned HOP TLVs, a reserved Ap code, reserved Vv,
Bd and first-byte values, the S bit for the next signature form, and GREASE sub-type 31.`;
R.CPU = `| Operation | Time (wasmoon Lua 5.4, no \`bit\`) | Source |
|---|---|---|
| encode one item into a bundle (v2T or v3), mask amortised | 0.017–0.020 ms | measured, all corpus frames |
| unmask + decode one frame (1.6–1.7 items) | 0.024–0.028 ms | measured, all corpus frames |
| today \`C.Sign\` / \`C.Verify\` | 3.3 / 2.2 ms | measured (\`v3test\`) |
| v3 sign | 3.1 ms | measured |
| v3 e-form verify (64-bit exponent) | 1.8 ms (−18%) | measured |
| v3 R-form recover (incl. the inverse) | 2.3 ms (+5%) | measured |
| inverse mod q: binary EEA vs Fermat with \`mulModQ\` | 0.25 vs 2.7 ms | measured; EEA equal to Fermat on 200 values |
| \`powY\` 128-bit / 64-bit exponent; \`powG\` | 0.6 / 0.3 ms; 0.1 ms | measured |
| SHA-256 of 200 B (no \`bit\`) | 0.7 ms | measured; much faster in WoW with \`bit\`, so the exponentiation deltas weigh more there |
| PoW in ts (author side) | ≈ 64 hashes per P/R, as today | measured |
| v3 end to end, real crypto: 376 items in 126–159 frames | 0 failures; in flow 3.5–3.8 ms per R-form recovery and 2.5 ms per e-form verify (hashing long canons included) | measured |

The codec is about 1% of one verification; the 2 ms frame budget goes to crypto exactly as today.`;
for (const k in R) s = s.split('{{' + k + '}}').join(R[k]);
fs.writeFileSync(P, s);
console.log('left', s.match(/\{\{\w+\}\}/g));
