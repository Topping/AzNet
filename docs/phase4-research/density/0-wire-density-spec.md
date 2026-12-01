# Wire density: how close AzNet gets to the information it actually sends

**Status (2026-11-30):** design and prototypes only. No protocol, test, budget or scenario file was changed.
**Baseline:** `HEAD` = `2695464`, measured on an exported snapshot so in-progress test edits could not affect results.
**Goal:** pack as much information as possible into the bytes and messages AzNet is allowed to send.

| # | Report | What it did |
|---|---|---|
| 1 | [1-corpus-entropy.md](1-corpus-entropy.md) | Captured 469,095 real frames (75 MB) from three real-Lua runs; estimated the information content of every field; measured frame fill |
| 2 | [2-envelope-header.md](2-envelope-header.md) | Bit-level envelope layouts (v2T lossless transcoding, v3 new signed form), names, timestamps, IDs, PoW, signature forms, vote packing |
| 3 | [3-text-coding.md](3-text-coding.md) | 3.4 MB real WoW text corpus; 15 coders compared; PPM-lite order-2 range coder prototyped in Lua |
| 4 | [4-control-framing.md](4-control-framing.md) | Beacon, Bloom → Golomb-coded set, pulls, M/C framing, packing policy; dynamic sim runs |
| 5 | [5-integrated-v2.md](5-integrated-v2.md) | One reconciled v2 format, exact bit layouts, full-corpus round trip, 330,000-frame fuzz, net effect, waterfall |

An independent agent also tried to refute the lanes' headline claims (§6). Its findings were folded into report 5.
The prototype code is copied into [prototypes/](prototypes/) (§8).

Tags: **(measured)** script on the corpus or the sim; **(inference)** arithmetic; all CPU numbers come from wasmoon
(Lua 5.4 in WebAssembly), because no real Lua 5.1 interpreter was available. Ratios between old and new code are
more trustworthy than absolute times.

---

## 1. The answer

**Today about half of what AzNet sends is information.**
* Weighted by the gate's traffic mix, 48% of payload bytes carry information when each frame must decode on its
  own (measured, report 1).
* Against charged bytes (40 B per message included) the share is 30–38%.
* With realistic text and practical crypto sizes, the floor is about **18.3 B/s** per client, against
  **35.0 B/s** sent today. Today's encoding is at **52%** of the floor's efficiency.

**The integrated v2 format reaches about 85% of that floor** (measured on the corpus, round trip lossless):

| Per client, gate mix | Today | v2T (no signing change) | v3 (new signed form) |
|---|---|---|---|
| Payload B/s | 35.0 | 23.1 (−34%) | 21.6 (−38%) |
| Charged B/s (40 B/msg) | 44.2 | 31.3 (−29%) | 29.8 (−33%) |
| Messages/s | 0.229 | 0.207 (−10%) | 0.205 (−10%) |

Static corpus ratios applied to report 5's mix, packing window 0 s. A queue-aware packing window (5.3 s proxy)
brings messages to −28% to −31%.

**In the simulator** (control lane's parametrised abstract engine, gate point, 3 paired seeds; baseline
reproduced exactly):

| Variant | Payload | Charged | Messages | Control B/s | Convergence |
|---|---|---|---|---|---|
| Base | 35.13 B/s | 44.33 B/s | 0.230/s | 11.0 | 91.6% |
| v2T | −28.1% | −25.2% | −14.2% | 7.8 | 94.6% |
| v3 | −32.2% | −28.7% | −15.5% | 7.9 | 95.0% |
| v3 + 560 B BNET frames (1 seed) | | | ≈ −25% | | |

Convergence rises slightly because the same budget now carries more items.

**What's left above the floor (≈ 3.3 B/s):**
* Author names on votes (+1.4 B/s).
* Summary headers and the stricter false-positive rate (+1.4 B/s).
* Name and text-coder rate on posts and replies.

**What no frame encoding can remove (≈ 8 B/s):** data the receiver already holds. 20–25% of unicast content bytes
re-deliver items the receiver already had (strict lower bound; report 1). That is a reconciliation problem
(proposal Levers D and B3), not an encoding one.

**This is a constant factor.** It roughly doubles the headroom under the 50 B/s budget. It does not change how
cost scales with realm-wide content ([0-proposal.md](../0-proposal.md) §0).

---

## 2. Where today's bytes go (measured, report 1)

| Frame | Bytes now | Information (standalone) | Biggest waste |
|---|---|---|---|
| Vote | 98.2 | 59 | author 11.4 B (sim names; real names 13–18), pub encoding 9.4, tabs 8, ts 5.9, tag 3.8 |
| Reply | 157 | 67 | parent 13 B (= root), app 8, author 11.6 |
| Post | 234 | 77 (145 with real text) | text coded at 93% of raw by `PackText`; app + board 15 |
| Beacon | 81 | 47 | kid 7.1 (always = `KeyId(pub)`), count 3.1, ver/scope 5.7, never-read `maxTs` |
| Summary | 160 | 74 | 1024-bit Bloom: 134 B against a 62 B floor |
| C chunk header | 10 | ≈ 0.8 | |
| M part header | 9.4 per frame | ≈ 1 | |

Facts about frame fill:
* The mean message is 161 B, 64% of the 250 B cap.
* M frames almost always carry exactly 2 items with ≈ 38 B left. The cap, not missed packing chances, stops a third.
* 61% of messages carry one item and leave ≈ 114 B free.
* 31% of post transmissions chunk; tails average 91 B of a 215 B slice.
* **Field entropy:**
  * The timestamp carries 2.2 bits on the first hop and 8.6 bits on relays, against 48 bits sent.
  * PoW, app, board, version, scope, parent and the 8–11 tabs per envelope carry ≈ 0 bits.

---

## 3. The v2 format in one page

Exact bit layouts are in [5-integrated-v2.md](5-integrated-v2.md) §1–§2.

**Frame layer**
* `k ‖ (raw XOR k)` with `k` in 0x80–0xFF chosen absent from `raw`.
  * The result never contains NUL (verified) and costs exactly 1 B per frame.
  * It replaces tab delimiters, `W.Esc` and M part headers.
* If `raw` contains all 128 high bytes, a 2-byte form `0x02 ‖ k2 ‖ …` is used, and the packer guarantees
  `raw ≤ 248 B` for it. This form never triggered on real traffic; it is reachable adversarially.
* The first byte separates formats: 0x09–0x7F is a v1 frame and goes to today's parser unchanged; 0x01 and
  0x03–0x08 are reserved.

**Item layer:** a frame is a bundle of self-delimiting items with a 3-bit kind.

| Kind | Item |
|---|---|
| 0–4 | Envelopes P / R / V / D / L (vote ledger) |
| 5 | Class-coded item, skipped by length (the proposal's storage classes, Lever B1) |
| 6 | Reserved |
| 7 | Control items |

* **Control sub-types:**
  * EXT, LEGACY (a whole v1 payload), HOP (unsigned per-hop data), GREASE;
  * BEACON, SUMMARY (Golomb-coded set), PULL;
  * CHUNK / CHUNK+ (3 B header, 246 B slices; a chunk tail rides as the last item of a shared frame).
  * Reserved 8–30.
* Every control item except CHUNK carries a varint length, so **unknown items are skipped, never rejected.** That
  is the must-ignore rule (proposal C1), built in.

**Envelope (v2T):** a binary re-encoding of today's fields.
* **Header:** kind, flags, app tag (3-bit table or 24-bit hash), board, and a `parent = root` bit.
* **Fields:**
  * timestamps in 10-bit receiver-relative or 21-bit form;
  * raw 9 B ids;
  * 5-bit-coded names;
  * PoW as a varint, or 0 B on votes and deletes.
* Re-encodes to **byte-identical** v1 envelopes, so signatures, ids and digests are unchanged.

**Envelope (v3):** a new signed form.
* **Challenge:** a key-prefixed 64-bit challenge `e8 = H8(R ‖ pub ‖ canon)` over the canonical full form, with
  `s < q` enforced. 24 B signature.
* **Canon:** a presence byte and length-prefixed extensions.
* **PoW:** folded into ts and hashed without the kid, so the cheap pre-filter still runs before verify.
* **Digest key:** `id:ts:e8‖s16`.

**Text:** a Tx bit plus a 4-bit table id select the order-2 PPM-lite range coder on the PackText strings.
* Its output is NUL-free by construction (radix-255 digits).
* It falls back to literal on any encode failure.
* Decode is capped at `8 × coded + 32` bytes per field and at the field limits.

**Negotiation:** a 16-bit feature word (v2, v3, large BNET frames, text table ids).
* In v1 beacons it rides in the `ver` digits that HEAD parses but never reads; in v2 it is in the BEACON item.
* It is chosen per link, and on GUILD/PARTY/RAID it is the AND over the audience.
* The fallback is today's `AzNet1` frames byte for byte.
* v3 is a release-level signing change, not a per-link option: a v3-signed item cannot be converted back for an
  older peer.

---

## 4. What each technique buys and costs

**Waterfall** (cumulative, all corpus runs, real text, window 0 s; report 5):

| Stage | Technique | Payload | Charged | Main losses |
|---|---|---|---|---|
| 1 | Mask frame + binary v2T envelope | −13.7 pts | −12.0 pts | Binary frames need a dissector to debug; a wire version bump |
| 2 | + order-2 text coding | −12.1 pts | −10.9 pts | 44 KB table, 0.07–0.7 MB memory; table must be trained on real in-game text and versioned; ≈ 0.5–1.0 ms decode in wasmoon for adversarial input (thin headroom); senders stay on PackText to listeners without the table |
| 3 | + beacon item | −5.1 pts | −4.1 pts | A listener that loses its pin waits one beacon for the pub |
| 3 | + Golomb-coded summaries and pulls | −5.0 pts | −4.0 pts | Approximate-set semantics change (same fp rate); n ≤ 255 keys per frame |
| 4 | + v3 signature | −4.0 pts | −3.4 pts | A signing wave; 64-bit challenge (security rests on a disputed short-Schnorr proof, but the real floor stays the 189-bit field DLP already accepted) |
| | **Total** | **−39.9%** | **−34.3%** | |

**Bigger levers outside the waterfall:**

| Lever | Win | Loss / prerequisite |
|---|---|---|
| **Large BNET frames (≈ 560 B)** | ≈ −21% messages, −5% charged (sim). BNET carries ≈ 60% of traffic. | In-game check of the `BNSendGameData` limit, its throttle, and its high-byte handling on Forever 1.60.1 |
| **Vote ledgers (kind L)** | 12 B per vote, 21–31 votes per message, against 2 today | A data-model change ([0-proposal.md](../0-proposal.md) B3) |
| **Queue-aware packing** (items riding together within a few seconds) | Up to −20% messages (5.3 s proxy); a lone B/S riding another message: −3.7% messages at ±5 s | Adds latency of up to the window |

**Measured, but not worth it:**
* Delta / "unchanged" beacons: the digest is unchanged in only 2–4% of deliveries.
* First-fit-decreasing bin packing: −0.3% messages.
* Intra-frame back-references and author-as-sender elision: correct, but apply to ≤ 2.5% of items, because ≥ 98% of
  envelope transmissions are relays and serves of other people's items.
* Xor, binary fuse, ribbon and quotient filters: lose to the Golomb-coded set at n ≤ 180.
* PinSketch decode in Lua: too slow.
* Order-3 text (−4 pts) or word-token text (−8 pts): 2–4× the table size for a few points.

---

## 5. Claims that were checked and rejected or corrected

| Claim | Outcome |
|---|---|
| "The public key determines the author, so drop the name" | **Rejected.** It needs state from earlier messages; `TRUST_DIRECT` pinning and the UI need the name. |
| "Compress the 24 B public key" | **Rejected.** There is no compact encoding of a prime-field subgroup element; it would amount to a discrete log. |
| "Receivers can recompute the PoW, so drop it" | **Rejected.** ≈ 64 hashes per item on average, attacker-chosen worst case up to 262k: a DoS. PoW is folded into ts instead (one hash to verify). |
| "Key-recovering R-form signatures save 16 B" | **Rejected after verification.** A keyless challenge allows free cross-key variants (`s' = s − e·t` is valid under `Y·g^t`), each a new id, digest entry and vote slot. v3 uses a key-prefixed challenge; the first item costs 8 B more than the recovering form. |
| "Mask frames stay ≤ 250 B" | **Corrected.** The all-high-bytes fallback made 251 B; the packer now caps raw at 248 B for that form. |
| "10-bit timestamps are safe" | **Corrected.** Safe (a wrong decode can only fail the signature). But they must be encoded at **send** time, not enqueue, and deferred inbound frames must be decoded against their **arrival** time. |
| "Text worst case is 2× and every input encodes" | **Corrected.** Worst expansion is 2.63×, and byte 0x01 (allowed in signed bodies) can't be coded, so any encode failure falls back to literal. |
| "4-bit beacon bucket counts" | **Corrected.** They'd weaken the shard-subset shortcut (Σcnt mod 16), so 8-bit counts are kept (+4 B per beacon). |
| "A chunk tail can ride in an M frame with today's receivers" (report 2 of phase 4) | **Corrected.** M parts have no C branch; receivers must change first. The v2 CHUNK item handles it. |
| "Bloom summary costs ≈ 86 ms to build" | **Partly.** The mechanism is right (one salted SHA-256 per add and query, uncached, synchronous). The in-game estimate is 25–45 ms per build and 50–90 ms per answer, still 10–45× the 2 ms frame budget. |

---

## 6. Problems found in today's protocol along the way

All confirmed against the HEAD snapshot:

1. **An unthrottled CPU lever in anti-entropy.** Shard bits come from the *sender's* store size (`Sync.lua:904–908`).
   A peer that sends a summary with shard `0.0` to a node with a full store makes `MissingForBloom` hash every local
   item in one go: ≈ 1,500 SHA-256, an estimated 200–400 ms freeze in game. Golomb-coded summaries over cached item
   hashes remove the hashing; until then, summary handling needs a per-sender CPU budget.
2. **Crafted digest collisions.** The digest is four additive sums mod 65521. A k-tree search found 16 item keys with
   a zero digest contribution in 2.3 s (2^20 hashes). An attacker can stall anti-entropy for exactly such a set.
   Live gossip and the Bloom path are unaffected when other items also differ. A non-linear digest (or a keyed
   per-link check) fixes it.
3. **`maxTs` in beacons is never read** and is already unreliable (never lowered on removal). It can be sent as `"A"`
   today with no receiver change (−4.2 B per beacon).
4. **`A.Now()` falls back to `GetTime() + 1.7e9`** if `GetServerTime` is unavailable, which would be badly wrong
   for anything that relies on absolute time.

The phase-4 proposal's §2 lists the governance and convergence bugs found earlier (stale votes, same-ts vote split,
strict parsers, full-store GC).

---

## 7. Suggested staging

This should ship inside the proposal's single protocol wave ([0-proposal.md](../0-proposal.md) §6, Step 2), so the
network breaks at most once.

1. **Now, no receiver change:** send beacon `maxTs` as `"A"`; add a per-sender CPU budget on summary handling (§6.1).
2. **Wire wave, v2 frame layer:** mask framing, item layer with skippable control items, feature word, v2T
   envelopes, beacon item, Golomb-coded summaries and pulls. Expect ≈ −25% charged and −14% messages (sim). It also
   delivers the proposal's must-ignore parsing (C1), class items (C2) and feature bits (C3).
3. **Text table:** once a corpus of real in-game AzNet text exists, train the table on it and ship it behind its
   table id. Expect a further ≈ −11 pts of charged bytes, more on long posts (posts −30% to −39% messages).
4. **Large BNET frames:** after the in-game check; per link through the feature word.
5. **Signing wave (v3) and vote ledgers:** together, since both change what is signed. v3 adds ≈ −3.4 pts; ledgers
   are the only 10× lever for votes.

---

## 8. Prototypes, corpus and how to rerun

Copied into [prototypes/](prototypes/) (code and result summaries only, about 4.5 MB). The 1.5 GB corpus and the raw
forum/chat text stay in the session scratchpad and are **not durable**. Regenerate them with the scripts here. Scripts
reference the scratchpad paths they ran from, so re-point them before reuse.

| Folder | Contents |
|---|---|
| `prototypes/corpus/` | Frame capture from real-Lua runs (`runall.sh`, `decode.js`, `combine.js`, `audit.js`), schema in `README.md`, audit results |
| `prototypes/envelope/` | `env2.lua` (v2T/v3 codec), `crypto3.lua` (v3 Schnorr), corpus repack, `lint51.js` |
| `prototypes/text/` | `lua/AzText.lua` (range coder), `lua/AzTextModel_*.lua` (trained tables, statistics only), coder benchmarks, corpus fetch and build scripts, results JSON |
| `prototypes/control/` | Beacon, Golomb-coded set, framing prototypes; `sim/engine-v2.js` (parametrised abstract engine) |
| `prototypes/integrated/` | `wire2.lua` (the integrated codec), `corpus2.lua` / `run2.js` (round trip and waterfall), `fuzz.lua` / `fuzz.js`, `sim/` engine comparison, `layouts.md` |
| `prototypes/verify/` | The independent verifier's experiments (SHA timing, v3 malleability, text adversarial cases, Golomb-coded set fp, digest collision search) |

**Verification record:**
* Corpus round trip: 3,018,005 frames decoded, 4,571,108 entries compared, **0 mismatches**, 0 NULs, 0 frames over
  250 B, and still 0 with the receiver clock shifted by +150 s.
* Fuzz: 330,000 frames over 11 categories, **0 escaped Lua errors**, worst 1.91 ms per frame, output ≤ 2,079 B.
  12,689 mutated signed items checked with real crypto: **0 accepted**.

---

## 9. What only the game can answer

1. **Byte safety:**
   * Do high bytes, control bytes (including `|` and tab), invalid UTF-8 and all-high frames pass `SendAddonMessage`
     on GUILD, PARTY, RAID and WHISPER? Strong evidence says yes.
   * Do they pass `BNSendGameData`? Only an in-repo comment attests it.
2. `BNSendGameData` size limit and throttle on Forever 1.60.1.
3. `GetServerTime` agreement between clients, and how long lockdown deferral lasts in practice.
4. Lua 5.1 with the C `bit` library: SHA-256, verify and text-decode timings against the 2 ms frame budget.
5. Text table memory and load time, and the ratio on real AzNet text (plan for 0.45–0.50).
6. The real 13–18-character "First Last" names for the 5-bit name codec.
7. `unpack` / `string.char` argument limits on Lua 5.1.
8. That HEAD clients quietly ignore v2 frames in a mixed-version group.
