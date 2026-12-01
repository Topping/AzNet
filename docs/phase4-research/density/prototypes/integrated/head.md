# Density 5: one integrated v2 wire format, prototype, corpus round trip, fuzz and net effect

Density team, member 5 (integrator). Inputs: reports 1–4 of this folder, `0-proposal.md` (Levers C and E),
`5-traffic-model.md` and `SDK.md` §8.3. **Design and prototype only:** nothing under `F:\code\AzNet` was changed
except this report. The prototype and all data are in the session scratchpad (§8). An independent verifier reviewed
the lanes' designs while this work ran; its seven findings are folded in and listed in §6.

Tags: **(measured: script)** = produced by a script in §8 on the density corpus (469,095 real-Lua frames, three runs)
or in the simulator; **(code)** = read off the HEAD snapshot; **(inference)** = arithmetic or judgement.

---

## 0. The short version

* **One format** (§2): a 1-byte mask frame (`k ‖ raw XOR k`), a bundle of self-delimiting items, 3-bit item kinds
  (P R V D L envelopes, a length-carrying class item, a reserved kind, control), control sub-types that all carry a
  length except the frame-ending CHUNK, and the control lane's beacon, Golomb-coded summary and pull **as items inside
  the bundle** instead of separate `b`/`s`/`w`/`m`/`c` frames. Text is range-coded per hop. Versions, feature bits and
  per-link negotiation ride in today's beacon `ver` digits (which HEAD never reads) and in the v2 BEACON; the fallback
  is today's AzNet1 frames byte for byte.
* **Round trip of the whole corpus** (§3): 568,166 payloads (394,941 envelopes, 99,164 beacons, 72,721 summaries,
  1,340 pulls) → v2 → **3,018,005 frames decoded, 4,571,108 entries compared, 0 mismatches, 0 decode errors**, over 2
  windows × 2 text variants × 2 signature tiers (v2T, v3); v2T envelopes rebuild today's v1 bytes exactly; every GCS
  answers "have" for all 6.31 M keys the Bloom answered "have" (0 false negatives), with 13,323 false positives
  against 13,509 expected; the Bloom rebuilt from its yes-set equals the original 1,024 bits in 72,721 of 72,721
  summaries (measured: corpus2.lua, prep2.js). Repeated with the receiver clock +150 s: 0 mismatches.
* **Fuzz** (§4): 330,000 hostile frames over 11 categories: **0 Lua errors escaped**, max 1.91 ms per frame
  (0 over 2 ms, wasmoon), decoded output ≤ 2,079 B per frame; **12,689 mutated signed items checked with real
  crypto: 0 accepted**. Fuzzing found one decoder bug (ledger value code 3 accepted), fixed.
* **Net effect** (§5; real text, measured on the corpus, then report 5's mix):

  | per client, gate mix | today | v2T | v3 |
  |---|---|---|---|
  | payload B/s, window 0 s (static: measured ratios × mix) | 35.0 | **23.1 (−34%)** | **21.6 (−38%)** |
  | charged B/s, window 0 s | 44.2 | 31.3 (−29%) | 29.8 (−33%) |
  | charged B/s, 5.3 s proxy window | 44.2 | 29.5 (−33%) | **27.8 (−37%)** |
  | msg/s, 0 s / 5.3 s | 0.229 | 0.207 / 0.164 | 0.205 / 0.158 |
  | **simulator, gate point, 3 seeds paired**: payload / charged / msg/s | 35.13 / 44.33 / 0.230 | **−28.1% / −25.2% / −14.2%** | **−32.2% / −28.7% / −15.5%** |
  | simulator: control B/s, convergence | 11.01, 91.6% | 7.77, 94.6% | 7.89, 95.0% |

* **Waterfall** (all runs, real text, window 0 s, payload / charged): mask frame + binary envelope −13.7 / −12.0
  points; text coding −12.1 / −10.9; beacon item −5.1 / −4.1; GCS summary + pull −5.0 / −4.0; v3 signature −4.0 /
  −3.4 (§5.4).
* **Floor** (§5.5): the entropy audit's "needed" figure, corrected for a 64-bit challenge, a practical 189-bit pub
  and the best known text model, is **≈ 18.3 B/s**; v3 reaches **21.6 B/s, 85% of the floor's efficiency** (today 52%).
  The remaining 3.3 B/s are author names on relayed items (≈ 1.1), summary headers and the fp margin (≈ 1.4), and
  per-message mask bytes and chunk headers; most of what is left beyond that is state the receiver already holds
  (names, keys, ids, whole redundant deliveries), which no stateless frame can drop.
* **Verifier fixes** (§6): mask fallback capped at 248 B with re-packing; ts encoded at send time and decoded against
  arrival time; v3 changed to a key-prefixed challenge with no R-form (+8 B on first items, cross-key malleability
  closed, canon unambiguous, PoW without kid); any text-encode failure falls back to literal, plus a decode-cost cap;
  beacon bucket counts kept at 8 bits; GCS confirmed; BNet high bytes listed as an in-game check.

---

## 1. Reconciling the lanes

| Question | Lane proposals | Integrated choice | Why |
|---|---|---|---|
| Frame escaping | envelope: 1-byte mask, no tabs, no `W.Esc`; control: keep `W.Esc` on new `b`/`s`/`w`/`m`/`c` frames | **mask frame for everything** | deterministic size (packer never measures after escaping), no 5.4 B Bloom escapes, no per-field XOR choice |
| Packing | envelope: bundle of self-delimiting items; control: `m` frame with 1-byte part lengths | **bundle**: 0 B per E item, control items carry their own length | E layouts are self-delimiting; control items need a length anyway for must-ignore, so a separate part length would be paid twice |
| Chunks | envelope: 3 B control header, 246 B slices, CHUNK+ tails; control: `c` 4 B header, 246 B slices, tail as `m` part | **CHUNK 3 B, 246 B slices; the tail is the frame's last entry (no length) or CHUNK+** | 1 B less per tail than either lane |
| Beacon, summary, pull | control: binary `b`, GCS `s`, `w` frames | **BEACON / SUMMARY / PULL control items** (§2.4), same fields | they ride with content in one bundle ("riding" for free); one parser |
| Beacon bucket counts | control: 4 bits | **8 bits** (verifier item 5) | shard-subset shortcut sums counts mod 256 |
| Summary fp | control: P = 6, or fp matched to the Bloom (P may fall to 4) | **P = clamp(⌈−log2 fp_Bloom(n)⌉, 6, 15)** | never worse than today and never worse than 1.6% |
| Text | text lane: marker byte 0x01 literal / 0x02..0x0F table | **1 bit Tx + 4-bit table id inside the item's bit stream** | saves ≈ 1 B per P/R; literal is the default |
| v3 signature | envelope lane: keyless 64-bit challenge, R-form recovery | **key-prefixed 64-bit challenge, pub on the wire, no R-form** (verifier item 3) | malleability; +8 B per first item |
| Versioning | proposal C1–C3; envelope: kinds 5–7, EXT, S bit; control: 3 ver bits + ext bit per frame | kinds 5/6 + control sub-types skipped by length, EXT (critical bit) / HOP TLVs, feature word per link, reserved frame prefixes | one must-ignore rule: "everything you do not know has a length" |

