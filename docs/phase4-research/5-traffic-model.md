# Phase 4 research 5: traffic decomposition, byte accounting and a K-app projection model

Researcher 5 of 5. This is research only: no addon, test, budget or scenario file was changed. Every number
carries one of three labels:

* **(measured)**: a simulator run. The label names the engine and seeds, and the command is in §7.
* **(from code)**: read off `Wire.lua`, `Store.lua`, `Sync.lua` or `Base.lua` at the current tree.
* **(inference)**: arithmetic or modelling on top of the first two. The assumptions are stated where used.

## 0. Summary for the team

1. **Today's gate is already close to the protocol's content capacity.** At the gate point (20,000 characters,
   100% adoption, about 9,940 clients online, one app at 40 posts / ~60 replies / ~215 votes per 900 s), a client
   sends a mean of **35.0 B/s** of payload (**44.2 B/s** including the 40 B/msg charge) (measured, abstract
   engine, seeds 1–3). Of that, **67% is content** (P/R/V envelopes), **31% is control** (B beacons 13%, S
   summaries 18%, W pulls ~0%) and 2% is M-frame framing. **61% of bytes and 60% of messages go over BNET**,
   33% / 32% over WHISPER, and only 6% / 8% over GUILD, PARTY and RAID.
2. **The message limits bind first, and the client absorbs them silently.** The p99 client is already at its own
   whisper ceiling (0.233 msg/s against a 0.24 bucket ceiling and a 0.25 budget) and at the 5-target/min cap at
   K = 1. The p99 non-whisper rate reaches 0.217 from K = 2. More load therefore never shows up as a broken
   R1/R5/R6/H7 budget. It shows up as queueing: items reach clients late or not at all. R3 (p99 ≤ 200 B/s)
   cannot be reached, because the 140 B/s bucket (40 B/msg included) caps the p99 client at about 105 B/s of
   payload.
3. **The breaking points at 100% adoption, measured by multiplying the gate's content K-fold** (abstract, seed 1;
   all items of one app):
   * **Timely delivery collapses at K = 2.** The share of votes that reach 90% of online clients falls from 79%
     (seed 2: 96%) to 31–33%. Raw settled coverage falls from 96 / 89% to 82 / 81%.
   * **R4 (mean ≤ 50 B/s) fails at K = 4.**
   * **H5 as the gate measures it fails at K = 5** in an 1,800 s run and at K = 7–10 in a 900 s run.
   * The gate's H5 is load-insensitive: it leaves out any client that sent an S summary in the last 100 s, so
     clients still reconciling are not scored.
4. **The scaling law under relay-all.** The per-client cost is about `C_ctl + G · Λ`:
   * Λ is the realm-wide rate of new content in wire bytes per second.
   * G is 0.5 in the 900 s window and 0.84 when delivery is complete (1,800 s run) (measured).
   * C_ctl is about 11 B/s (measured).

   The realm can therefore carry only **Λ_max ≈ 46–78 B/s of new content in total, whatever its size and across
   all apps together** (inference). That is **≈ 17–28 B per online player per hour** at 10,000 online. The gate's
   one app already uses Λ ≈ 47 B/s. The gate shows "flat with adoption" only because it holds absolute content
   fixed at every rung. If content is produced per player, the per-client content cost grows linearly with
   adoption and realm size.
5. **Store occupancy binds before bandwidth, at K = 1.** `MAX_ENVS = 1500` is shared by every app. The gate's rate
   (≈ 1,250 items/h at peak) fills it in **72 min**. A 14-day TTL would need about 140,000 entries, so the
   effective retention is **about 3.6 hours**, not 14 days. With K apps, fair-share eviction leaves each app about
   1500 / K entries (inference). The simulator does not model `MAX_ENVS` / GC at all.
6. **Projection for K apps (inference, calibrated model):**
   * Scrolls-like social apps: K_max ≈ 1–1.7 at 100% adoption and ≈ 10–18 at 10%.
   * A latest-value status app (one slot per adopter, 2 updates/h): breaks every limit at K = 1 at 100% adoption
     (×7 to ×11 over R4), and at 10% adoption fails or sits right at R4, and fails the store.
   * Ephemeral presence at 1 msg/player/min: **180–310× over budget at 100% adoption and 18–31× at 10%.** It can
     never be relayed to everyone; it has to be scoped and unstored.
   * Rare 1.2 KB blobs: break at K ≈ 0.6–1 at 100% adoption.
7. **The levers, ranked by what they buy as K grows (inference from the measured decomposition):**
   * **(c) Carry only what you are interested in.** Content is the only term that grows with K; Λ_max scales as
     1/f.
   * **(a) Smaller envelopes.** The 84 B fixed envelope header (signature 33, pub 25, author 12, ts 7, tags 6) is
     **66% of all content bytes**. Dropping `pub` alone saves ≈ 3.4 B/s today.
   * **(b) Packing.** It saves only ≈ 2 B/s of charge, but it multiplies items per message, and messages are the
     limit that binds.
   * **(d) Beacon frequency is worth ≈ 0.** Doubling the interval changed nothing measurable; halving it added
     0.6 B/s. Beacon and summary size together are ≈ 13 B/s of fixed control.
   * **Hidden risk:** BNET carries 60% of messages with no message bucket (`Wire.msgBudgetOk` returns true for BNET,
     and the simulator assumes BNET is exempt from the prefix throttle, an unverified assumption). The top-5%
     clients send 0.34 BNET msg/s. If Battle.net game data is throttled in game, the binding limit moves there.

## 1. Engines, runs and turnaround

* **The engine is abstract for every new number in this report** (`test/sim/lib/engine-abstract.js`, calibrated
  130/130 against real Lua at `859b35f`, per-frame-type sizes within 5%).
* **Turnaround:**
  * The 4,000-player quick-gate rung takes **4.8 s**.
  * A 20,000-player run at 100% adoption over 900 s takes **45–120 s** wall per run, 7–9 runs in parallel on 24
    threads.
  * An 1,800 s run takes 46–190 s.
  * Running 14 such runs in parallel exhausted machine memory, and two runs died with `Zone Allocation failed`.
    They were rerun three at a time.
* **Reproduction check.** My instrumented harness reproduces the simulator's own R4 exactly: 44.92 B/s on the
  quick-profile rung, against 44.92 in `test/gate-out/sim-quick/profile-quick.json`. Across seeds 1–3 at 20,000
  players and 100% adoption, the mean is 35.0 B/s against the gate's reported 35.1, and the p99 is 84.4 against 85.
* **One oddity.** Two invocations of the same 20,000-player, 100%-adoption seed-1 run, three batches apart, gave
  37.4 B/s with 342 items and 38.0 B/s with 350 items. Repeated 4,000-player runs are bit-identical. I did not
  chase it; treat single-seed 20,000-player figures as ±2%.
* **Instrumentation.** Each sent frame is classified by its composition:
  * a single envelope;
  * an M frame with the kind of every part;
  * a C chunk of a kind;
  * a control frame.

  This is done by wrapping `AbstractEngine.prototype._rawSend` and `Metrics.prototype._tx` from a script outside
  the repo (§7). The simulator's own `byFrameType` lumps M frames and chunks together as `C`.

## 2. Task 1: traffic decomposition at the gate scenario

### 2.1 Per client, by frame kind and channel (K = 1, 100% adoption, 20,000 players, 900 s; abstract, seeds 1–3, mean)

Payload B/s per client, followed by the 40 B/msg charge apportioned by byte share. The table uses time-weighted
totals scaled to the simulator's per-client mean (35.0 B/s); per-kind means of per-client ratios are in the last
column. (measured)

| kind | GUILD | PARTY | RAID | WHISPER | BNET | payload | +40 B/msg | charged | mean of client ratios |
|---|---|---|---|---|---|---|---|---|---|
| B beacon | 0.16 | 0.37 | 0.04 | 1.21 | 2.33 | **4.11** | 1.88 | **5.99** | 4.64 |
| S summary | 0.01 | 0 | 0 | 2.03 | 3.47 | **5.52** | 1.38 | **6.90** | 6.33 |
| W pull | 0.01 | 0 | 0 | 0.00 | 0.00 | 0.01 | 0.01 | 0.03 | 0.03 |
| E-P post | 0.44 | 0 | 0 | 2.98 | 4.41 | **7.84** | 1.75 | **9.59** | 7.40 |
| E-R reply | 0.37 | 0 | 0 | 1.67 | 3.01 | **5.06** | 1.16 | **6.22** | 4.85 |
| E-V vote | 0.87 | 0 | 0 | 3.59 | 7.41 | **11.87** | 2.67 | **14.54** | 11.20 |
| E-D delete / K cert | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| M framing (`\t<len>:`) | 0.02 | 0 | 0 | 0.20 | 0.40 | 0.62 | 0.12 | 0.74 | 0.58 |
| **total** | **1.9** | **0.4** | **0.04** | **11.7** | **21.0** | **35.0** | **9.0** | **44.0** | 35.0 |

Splits (measured, the simulator's per-client mean definition):

* **Content against control:**
  * Content (P + R + V) is **23.4 B/s, 67%** of payload.
  * Control (B + S + W) is **11.0 B/s, 31%**.
  * M framing is 0.6 B/s, 2%.
  * Including the 40 B/msg charge, content is 30.3 B/s (69%), control 12.9 B/s (29%) and framing 0.7 B/s (2%).
* **Payload against charge:** 35.0 B/s of payload plus 9.2 B/s of charge (21% of charged bytes) gives **44.2 B/s**
  charged; the p99 is 105 B/s charged.
* **By channel class:** BNET 21.3 B/s (61%), WHISPER 11.6 B/s (33%), broadcast (GUILD + PARTY + RAID) 2.1 B/s (6%).
* **Idle cost with no content (K = 0):**
  * At 100% adoption it is 1.8 B/s, nearly all beacons; it is 1.4 B/s in an 1,800 s run.
  * At 20% adoption it is 2.9 B/s, and at 10% adoption 3.4 B/s.
* **Control does not grow with content once content flows.** B + S + W stays at 11.4–11.7 B/s for every K from 1
  to 20. It is a per-sync-session cost paced by `SYNC_PEER_MIN_INTERVAL` / `COOLDOWN`, not a per-item cost.

### 2.2 Messages per client by channel and frame class (same runs; measured)

| frame class | BNET msg/s | WHISPER msg/s | GUILD msg/s | PARTY / RAID msg/s | avg frame B |
|---|---|---|---|---|---|
| B | 0.0256 | 0.0132 | 0.0018 | 0.0051 | 79–80 |
| S | 0.0222 | 0.0130 | 0.0001 | 0 | 157 (unicast), 170 (GUILD) |
| W | ~0 | ~0 | 0.0003 | 0 | 38 |
| P, single frame | 0.0117 | 0.0078 | 0.0011 | 0 | 185 |
| C(P), post chunk | 0.0133 | 0.0090 | 0.0014 | 0 | 165 |
| R, single frame | 0.0145 | 0.0079 | 0.0021 | 0 | 157–161 |
| C(R) | 0.0007 | 0.0004 | 0.0001 | 0 | 136 |
| V, single frame | 0.0107 | 0.0039 | 0.0059 | 0 | 97 |
| M (packed) | 0.0369 | 0.0190 | 0.0018 | 0 | 207–210 |
| **total** | **0.137** | **0.074** | **0.018** (all broadcast) | | |

* **Rates.** The mean is 0.229 msg/s per client. Control frames (B + S + W) are 0.081 msg/s (35%); frames carrying
  content are 0.148 msg/s (65%).
* **Per-session p99.** BNET 0.405 msg/s, WHISPER 0.175 msg/s, broadcast 0.093 msg/s.
* **60 s-window p99 as the gate scores it.** Whispers 0.233/s (R5), non-whisper 0.200/s (R1), 5 distinct whisper
  targets/min (R6). The busiest second including the charge is ≤ 728 B (H7).
* **M frames carry 2 parts in 99.99% of cases.** By content: 80% `[V,V]`, 9% `[R,V]`, 6% `[B,V]`, 3% `[B,R]`.
* **Envelope transmissions per client.** P 0.0315/s (mean wire 249 B including chunk headers; about 37% of posts are
  chunked), R 0.0315/s (160 B), V 0.119/s (99.6 B). The total is **0.183 envelope transmissions/s per client**.
  With a realm rate of 0.346 items/s, that is **0.53 transmissions per client per realm item** (measured).

### 2.3 Heavy relays ("bridge nodes")

The simulator's `roles.bridge` group is everyone at 100% adoption (`bridgeShare = 1.0`) and 85% of clients at
10%. I therefore also report the **top 5% of clients by TX** (measured, same runs):

| group | payload B/s | content | control | BNET B/s | WHISPER B/s | bcast B/s | BNET msg/s | WHISPER msg/s | friend + BNet degree |
|---|---|---|---|---|---|---|---|---|---|
| all clients | 35.0 | 23.4 | 11.0 | 21.3 | 11.6 | 2.1 | 0.137 | 0.074 | 27.5 |
| top 5% by TX | **78.4** | 59.1 | 17.7 | **57.5** | 16.4 | 4.4 | **0.343** | 0.100 | 34.8 |

Heavy relays are BNET-heavy, unicast relays. Their extra cost is almost all content relayed to friends, not control.

### 2.4 10% adoption (abstract, seeds 1–2; the gate's 10% rung ran on real Lua at 21.4 B/s)

* **Traffic:** payload mean 20.1 B/s, p99 71.4 B/s, charged mean 26.1 B/s.
* **Content against control:** content 11.4 B/s (57%), control 8.5 B/s (42%; beacons 5.5, summaries 3.0), M
  framing 0.2 B/s.
* **Channels and messages:** BNET 8.4 B/s / 0.064 msg/s, WHISPER 9.0 B/s / 0.064 msg/s, broadcast 2.7 B/s /
  0.022 msg/s.
* **Top 5% by TX:** 62.8 B/s.

(measured)

### 2.5 Headroom at the gate point and which limit binds first (K = 1, 100% adoption; measured unless noted)

| limit | value now | budget | client-enforced ceiling (from code) | headroom | binds? |
|---|---|---|---|---|---|
| R5 whispers/s, p99, 60 s | 0.233 | 0.25 | 0.24 (3 burst + 0.19 × 60) / 60 | **none**: pinned at the ceiling | **yes, first** (queues absorb) |
| R6 whisper targets/min, p99 | 5 | 6 | 5 (`WHISPER_TARGETS_PER_MIN`) | **none**: pinned | **yes** |
| R1 non-whisper msg/s, p99 | 0.200 | 0.25 | 0.24 | 0.04 at K = 1; 0.217 from K = 2 | nearly |
| byte bucket, p99 client incl. 40 B/msg | 105 B/s | (H7 800 B/s) | 140 B/s sustained, 600 burst | 25% | at K ≥ 3 (p99 payload 101–107 B/s) |
| R4 mean payload | 35.0 B/s | 50 | none (not enforced) | **43%** (15 B/s) | **first *budget* to fail**, at K ≈ 4 |
| R3 p99 payload | 84 B/s | 200 | ≈ 105 (140 bucket minus charge) | unreachable | never |
| H7 busiest second incl. charge | 717 B | 800 | ≤ 740 (600 burst + 140 refill) | structural | never |
| BNET msg/s | mean 0.137, p99 0.405 | none | **none** (`msgBudgetOk` returns true) | n/a | **risk** if BNET is throttled in game |
| store `MAX_ENVS` | ≈ 312 items in play / 900 s | 1500 | GC fair-share per app | **full after ≈ 72 min at peak** (inference) | **yes**, in wall time |

The message buckets bind first, at the p99, from K = 1. The byte bucket binds next for heavy clients. R4 is the
first scored budget to fail. The store binds on an hours timescale that the 900 s simulation cannot show.

## 3. Task 2: per-field byte accounting from the code

Sources: `Wire.EncodeEnvelope`, `Wire.Esc`, `Store.BuildBodyWire`, `Sync.MakeBeacon`, `Sync.MakeSummary`,
`Store.EncodeBuckets` and `A.EncodeInt` (from code). `Wire.Esc` expands a raw byte only when `b XOR 0x80` is 0x00,
0x01 or 0x09, which is 3/256 of uniformly random bytes: +0.28 B on a 24 B pub and +0.38 B on a 32 B sig. Fields are
tab-separated. `n` is the author-name length: "First Last" up to 48 B, with a simulator mean of 11.2.

### 3.1 E envelope (`E \t kind \t author \t pub \t ts64 \t pow \t sig \t bodyWire`)

| field | bytes | note |
|---|---|---|
| `E` + tab | 2 | |
| kind (`P`/`R`/`V`/`D`) + tab | 2 | |
| author + tab | n + 1 (12.2) | full "First Last" |
| pub (24 raw, escaped) + tab | 25.3 | self-certifying; replaced the K cert on the wire |
| ts64 (`EncodeInt`, Unix ≈ 1.79e9 < 64^6) + tab | 7 | |
| pow + tab | 2 (V/D, `"A"`); ≈ 2.4 (P/R, 6-bit PoW nonce, 1–2 chars) | |
| sig (32 raw, escaped) + tab | 33.4 | |
| **fixed envelope header** | **83.9 (V/D), 84.3 (P/R)** at n = 11.2 | sig 40%, pub 30%, author 15%, ts 8%, tags 7% |
| body V: `target(12) \t val` | 14 (`1` or `0`), 15 (`-1`) | |
| body D: `target(12)` | 12 | |
| body R: `app \t root(12) \t parent(12) \t PackText(body)` | 34 + ≈ 0.69 × body (with app `scrolls`) | |
| body P: `app \t board \t PackText(title) \t PackText(body) \t tags` | 17 + ≈ 0.74 × (title + body) + tags | |

Totals (from code), cross-checked against the 4-seed Lua calibration (measured,
`test/sim/results/launch-day-390.calibration.md`) and the abstract gate runs (measured):

| envelope | from code | real Lua | abstract gate | + 40 B alone | in M |
|---|---|---|---|---|---|
| **E vote** | **97.9** (98.9 for −1) | 97.8 | 99.6 | 138 | `M[V,V]` = 1 + 2 × (4 + 98) = **205 B**, + 40 = 245, so **122.5 B per vote** |
| E delete | 95.9 | not sent | | 136 | |
| **E reply** (60-char body) | **≈ 160** | 177 | 157–161 | 200 | rarely packs (`[R,V]` = 9% of M frames) |
| **E post** (45 + 140 chars) | **≈ 239**: a single frame up to title + body ≈ 195 chars; above that, chunks of 215 B + **10 B** `C` header each | 192 per frame | 249 per transmission, 165 per chunk frame | 279–342 | max post: title 120 + body 900, at most 1,435 B in 7 chunks |

A vote is 15% semantics (target + value) and 85% fixed envelope header.

### 3.2 B beacon (`B \t 1<ruleset><region> \t kid \t digest \t count \t maxTs64 \t pub \t buckets24`)

| field | bytes |
|---|---|
| `B`, version + scope tag (`1N3`) | 1 + 3 |
| kid, 6 raw | 6.1 |
| digest, 8 raw (4 × 16-bit additive) | 8.1 |
| count, decimal | 1–4 (3 at 100–999 items, 4 at the 1,500 cap) |
| maxTs64 | 6 |
| pub, 24 raw | 24.3 |
| buckets, 8 × (sum16, count8) = 24 raw | 24.2 |
| 7 tabs | 7 |
| **total** | **79.7 + count digits = 82.7 at 100–999 items** |

Identity (kid + pub) is 31 B (38%) and the sketch 24 B (29%). Real Lua measures 80.3 B and the abstract gate 79–81
B (measured).

### 3.3 S summary (`S \t Q|A \t digest \t idx.bits \t salt:bloom \t addressee \t shardDig3`)

| field | bytes |
|---|---|
| `S`, `Q`/`A` | 1 + 1 |
| digest, 8 raw | 8 |
| `<idx>.<bits>` | 3–4 (`0.0` … `15.4`) |
| salt (`EncodeInt` ≤ 262143) + `:` + Bloom, 128 raw (1,024 bits, k = 3) | 3 + 1 + 128 (a sparse Bloom rarely escapes) |
| addressee | 0 on WHISPER/BNET; n ≈ 11 on GUILD |
| shardDig3 | 3 |
| 6 tabs | 6 |
| **total** | **154 unicast / ≈ 165 on GUILD** |

The Bloom is 83% of the frame. Real Lua measures 159 B; the abstract gate measures 157 B (unicast) and 170 B (GUILD)
(measured).

Sharding is `BLOOM_MAX_PER_SHARD = 180` with `BLOOM_MAX_BITS = 4`, so at most 16 shards. At `MAX_ENVS` = 1,500,
that is about 94 keys per shard and an FP rate of (1 − e^(−3·94/1024))³ ≈ **1.4%**. At the 180-key cap the FP rate
is 6.9%. A full walk can take up to 16 S frames; the 8-bucket sketch narrows it to the differing buckets
(inference).

### 3.4 Other frames

* **W:** `W \t id1,id2,…` with ids of 12 B is 14 B for one id and 131 B for ten (unicast). GUILD adds an
  addressee of about 12 B. The abstract average on GUILD is 37 B.
* **M:** 1 + Σ(1 + digits(len) + 1 + len), so 4–5 B per part. The code budget is `total + #f + 5 ≤ 250`.
* **C:** `C \t msgId(≤ 3) \t i \t tot \t` is 10 B of header plus a slice of ≤ 215 B.

### 3.5 Phase-3 §1 arithmetic, updated

| frame | phase3-research §1 (old encoders) | now (from code) | + 40 B |
|---|---|---|---|
| E vote | ~101 (18-char name, base64 kid / sig) | **98** (binary pub and sig, 11-char name) | 138; 122.5 per vote in M |
| K cert | ~113 | **not transmitted** (envelopes carry `pub`) | n/a |
| B beacon | ~75 | **80–83** (adds the 24 B sketch, binary fields) | 120–123 |
| S summary | ~201 (+19 GUILD) | **154 / 165** (binary Bloom) | 194–205 |

* **Item rate one server can push (from code).** One message class carries 0.19 msg/s × 2 votes per M frame =
  **0.38 votes/s**; a single post is 0.19 /s.
* **BNET** has no message bucket. On bytes alone, 140 / 245 = 0.57 M frames/s = **1.14 votes/s**, shared with
  everything else in the byte bucket.

## 4. Task 3: projection model for K apps

### 4.1 Validation runs: the gate's content multiplied K-fold (posts × K; replies and votes follow per post)

**The window understates load.** The simulator publishes a reply or vote only if one of 8 candidate voters already
holds the post, so the realized items grow less than K-fold under congestion. Measured TX in a 900 s window also
under-counts sustained cost, because work still queued at the end is never sent. Both effects hide load. The
1,800 s runs below keep the same publish window, followed by a 1,170 s quiet tail.

**100% adoption, 20,000 players, 900 s** (measured, abstract, seed 1; K = 1 also has seeds 2–3):

| K | realized P/R/V | payload mean | payload p99 | content | control | charge | H5 steady P/V (gate) | raw settled P/V | votes reaching 90% online | cold joiners at 95% (seed 2) |
|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 0 | 1.8 | 14.8 | 0 | 1.8 | 0.9 | — | — | — | — |
| 1 | 40/71/239 | 38.0 (35.0 3-seed) | 89 (84) | 25.9 | 11.4 | 9.8 | 100 / 100 | 96.0 / 89.0 | **79%** (seed 2: 96%) | 51% |
| 2 | 80/86/296 | 44.1 | 98 | 31.7 | 11.7 | 11.0 | 100 / 100 | **81.7 / 81.5** | **33%** (seed 2: 31%) | 31% |
| 3 | 118/121/390 | 47.4 | 101 | 35.1 | 11.6 | 11.6 | 100 / 99.9 | 68.9 / 72.9 | 14% | |
| 4 | 158/155/447 | **50.2** | 103 | 37.9 | 11.7 | 12.2 | 99.9 / 100 | 64.9 / 66.5 | 4.5% | |
| 5 | 198/182/494 | 51.5 | 104 | 39.3 | 11.6 | 12.5 | 99.9 / 99.8 | 60.2 / 58.9 | 3.6% | 9% |
| 7 | 275/207/568 | 52.7 | 105 | 40.5 | 11.6 | 12.7 | 99.9 / **98.9** | 53.2 / 51.7 | 1.1% | |
| 10 | 390/274/710 | 54.0 | 106 | 41.8 | 11.6 | 12.9 | 98.4 / 96.9 | 43.2 / 42.2 | 0.3% | |
| 20 | 778/390/1080 | 55.5 | 107 | 43.2 | 11.7 | 13.2 | 87.5 / 74.6 | | | |
| 5× votes (posts = 40, 40 votes/post) | 40/54/841 | 46.5 | 100 | 32.9 | 12.3 | 11.2 | 100 / 99.4 | 81.3 / 64.0 | 8.9% | |
| blob-ish posts (body ≈ 700) | 40/52/160 | 42.1 | 95 | 31.7 | 10.0 | 10.3 | 100 / 100 | 93.2 / 84.0 | 34% | |

Across all of these runs, whispers p99 stay at 0.233, targets at 5 and H7 between 705 and 724 B. Non-whisper p99
moves from 0.200 to 0.217 at K ≥ 2.

**100% adoption, 1,800 s run** (publish window 18–630 s; measured, abstract, seed 1):

| K | items | payload mean (1,800 s) | content B per realm item per client | raw settled P/V | votes reaching 90% online | cold joiners at 95% | H5 steady P/V |
|---|---|---|---|---|---|---|---|
| 0 | 0 | 1.4 | — | — | — | — | — |
| 1 | 234 | 23.4 | **113.7** (G = 0.84) | 97.6 / 94.8 | 100% | 74% | 100 / 100 |
| 2 | 447 | 34.0 | 94.0 | 94.8 / 86.9 | 57% | 40% | 100 / 100 |
| 3 | 597 | 39.5 | 84.7 | 91.1 / 80.0 | 31% | 23% | 100 / 99.8 |
| 5 | 805 | 45.3 | 75.0 | 77.1 / 67.3 | 5.6% | 6.5% | **97.9 / 97.2 FAIL** |
| 10 | 1,270 | 48.4 | 52.0 | 54.0 / 46.7 | 2.7% | 1% | 84.2 / 72.0 |

**20% adoption (2,031 online), 900 s** (measured, seed 1):

| K | payload mean | p99 | H5 steady P/V |
|---|---|---|---|
| 1 | 35.5 | 94 | 100 / 100 |
| 3 | 40.5 | 101 | 99.5 / 99.6 |
| 5 | 42.2 | 103 | **98.2 / 98.7 FAIL** |
| 10 | 43.4 | 104 | 88.8 / 92.1 |

**10% adoption (≈ 963 online), 900 s** (measured, seed 1). The gate holds absolute content fixed, so K here is in
realm-absolute units:

| K | payload mean | p99 | H5 steady P/V |
|---|---|---|---|
| 1 | 18.3 | 65 | 100 / 100 |
| 2 | 20.5 | 74 | 100 / 99.5 |
| 3 | 22.7 | 83 | 100 / 99.2 |
| 5 | 25.4 | 93 | **94.5 / 97.1 FAIL** |
| 10 | 26.8 | 97 | 94.5 / 93.7 |

At 10% adoption, R4 never fails: the clients' fixed message budgets cap throughput, and convergence pays.

What the validation shows:

1. **Content cost per item is roughly constant when delivery completes.** The 900 s figures look sublinear only
   because delivery is truncated.
   * In the 1,800 s K = 1 run, every item is delivered, and each client spends **113.7 B per realm item**, which
   is 0.84 × the 136 B mean item. It reaches 1.28 × the mean online population, because of logins during the run.
   * In the 900 s K = 1 window, the same figure is about 0.5.
   * Under the 14-day TTL every adopter who logs in within TTL eventually needs every item, so the sustained
     coefficient is ≥ 0.84, and plausibly ≈ 0.65 × (adopters reached / online) ≈ 1.0–1.3 (inference).
2. **What actually saturates is per-client relay throughput, not R4.** Mean payload plateaus at about 55 B/s and
   p99 at about 107 B/s, which is the 140 B/s bucket including the charge. Raw coverage, latency and cold-join
   catch-up degrade from K = 2.
   * Cold-join catch-up time grows with the backlog. At K = 5 only 6.5–9% of cold joiners reach 95% of the store
     within the run.
   * The gate's H5 stays near 100% until K = 5–7, because it scores only clients that are not reconciling.

### 4.2 Model (inference, calibrated on §2 and §4.1)

```
Λ        = Σ_apps (rate_a [items per online adopter-hour] × N_online / 3600) × wire_a     realm content B/s
payload  = C_ctl + G · Λ             C_ctl = 11.0 B/s (a = 1), 8.5 B/s (a = 0.1)   (measured, flat in K)
                                     G = 0.84 (full delivery, 1,800 s run) | 0.50 (900 s gate window)
msgs/s   = M_ctl + Σ_a λ_a · 1.06·G · frames_per_envelope_a      M_ctl = 0.081 (a = 1), 0.065 (a = 0.1)
p99      ≈ 2.4 × mean                (measured p99 / mean = 84 / 35)
store    = min(1500, items within TTL); occupancy wanted = rate × 8 peak-equivalent h/day × 14 d
           (latest-value apps: one slot per adopter, including offline ones)
```

Assumptions:

* N_online is 9,937 at 100% adoption and 994 at 10%, out of 20,000 and 2,000 AzNet characters.
* Rates are **per online adopter**, so the realm rate scales with adoption. This differs from the gate, which fixes
  absolute content.
* Relay-all holds: every client stores and relays everything.
* Control stays flat in K. Measured true for 1 ≤ K ≤ 20.
* Days run at 8 peak-equivalent hours.
* No `MAX_ENVS` eviction feedback. If anything this is optimistic (§4.4).

**App profiles** (inference):

| profile | rate per online adopter-hour | wire B / envelope | frames / envelope | realm Λ at 100% / 10% adoption |
|---|---|---|---|---|
| **A**: Scrolls-like social (gate mix, 13% P / 19% R / 68% V realized) | 0.1255 (realized at the gate) | 135 | 0.81 | 46.8 / 4.7 B/s |
| **B**: ephemeral presence / LFG, 1 msg/player/min | 60 | 110 | 0.5 (2 packed) | 18,200 / 1,820 B/s |
| **C**: latest-value profile / status, 2 updates/h, one live slot per adopter | 2 | 120 | 0.5 | 663 / 66 B/s |
| **D**: rare large blob, 1.2 KB, one per adopter per 48 h | 0.0208 | 1,260 | 6 chunks | 72 / 7.2 B/s |

**Per-client projection** (inference; G = 0.84, with G = 0.50 in brackets; payload B/s excluding the charge):

| adoption | apps | Λ B/s | payload mean | charged | p99 payload | store wanted (14 d) | effective retention | first to break |
|---|---|---|---|---|---|---|---|---|
| 100% | 1 A | 47 | **50.3** (34.4) | 63.5 | 121 | 140k | 3.6 h | **R4 (at G = 0.84) and store** |
| 100% | 3 A | 140 | 129 (81) | 162 | 309 | 420k | 1.2 h | R4, p99 bucket, store |
| 100% | 5 A | 234 | 207 (128) | 261 | 498 | 700k | 0.7 h | everything |
| 100% | 10 A | 468 | 404 (245) | 507 | 969 | 1.4M | 0.4 h | everything |
| 100% | 1 C | 663 | 568 (342) | 669 | 1,362 | 20k slots | 0.2 h | everything (×7–11 over R4) |
| 100% | 1 D | 72 | 72 (47) | 87 | 173 | 23k | 22 h | R4 (≈ at G = 0.5), store |
| 100% | 1 B | 18,200 | 15,300 (9,100) | | | 67M | 0 | **180–310× over R4** |
| 10% | 1 A | 4.7 | 12.4 (10.8) | 16 | 30 | 14k | 36 h | store only |
| 10% | 3 A | 14 | 20.3 (15.5) | 26 | 49 | 42k | 12 h | store |
| 10% | 5 A | 23 | 28.1 (20.2) | 36 | 68 | 70k | 7.2 h | store |
| 10% | 10 A | 47 | 47.8 (31.9) | 60 | 115 | 140k | 3.6 h | store; p99 near the bucket |
| 10% | 1 C | 66 | 64 (42) | 77 | 154 | 2,000 slots | 2.3 h | R4 (at G = 0.84), store |
| 10% | 1 D | 7.2 | 14.6 (12.1) | 18 | 35 | 2,300 | 217 h | store (mild) |
| 10% | 1 B | 1,820 | 1,540 (920) | | | 6.7M | 0 | 18–31× over R4 |
| 100% | 3 A + B + C + D | 19,100 | ≈ 16,000 | | | | | everything |

**Break-even K per profile** (inference; linear, unsaturated; the G = 0.84 value comes first, the G = 0.50 value in
brackets):

| adoption | profile | ΔΛ per app (B/s) | K at R4 (mean 50) | K at p99 byte bucket (140 incl. charge) | K at store (14 d TTL) |
|---|---|---|---|---|---|
| 100% | A social | 46.8 | **0.99** (1.67) | 0.89 (1.50) | **0.011** |
| 100% | B presence | 18,200 | 0.003 (0.004) | 0.002 | 0.00002 |
| 100% | C status | 663 | 0.07 (0.12) | 0.07 (0.11) | 0.075 |
| 100% | D blob | 72 | 0.64 (1.08) | 0.60 (1.01) | 0.065 |
| 10% | A social | 4.7 | 10.6 (17.7) | 9.6 (16.1) | 0.11 |
| 10% | B presence | 1,820 | 0.03 (0.05) | 0.03 (0.04) | 0.0002 |
| 10% | C status | 66 | 0.75 (1.25) | 0.72 (1.21) | 0.75 |
| 10% | D blob | 7.2 | 6.8 (11.5) | 6.5 (10.8) | 0.65 |

**Model against simulation.** The simulator puts timely-delivery collapse at K = 2 for profile A at 100% adoption,
which matches the model's K ≈ 1–1.7. The simulator's R4 crossing at K = 4 lies above the model because the 900 s
window truncates delivery. At 10% adoption with fixed absolute content (the gate's convention), H5 fails at K = 5.
That is Λ ≈ 23 B/s for the 994 online clients, or 10–50× the per-adopter rate of profile A at 100% adoption. Low
adoption has per-adopter headroom but similar **realm-absolute** capacity.

**The realm-wide content capacity Λ_max** is where the mean payload reaches 50 B/s. It is **46 B/s (G = 0.84) to
78 B/s (G = 0.50) at 100% adoption, and 49–83 B/s at 10%** (inference). This is roughly independent of realm size
and adoption, because every client carries everything. Shared over 10,000 online players, it allows **17–28 B per
player-hour for all apps together**, which is about 0.2 vote-sized items per player-hour.

### 4.3 What breaks first, by scenario (inference, supported by §4.1)

* **100% adoption, one social app (today's gate).** The order of failure:
  1. **Store** (retention ≈ 3.6 h instead of 14 days).
  2. **p99 message buckets** (already pinned).
  3. **Timely delivery** at K ≈ 1.5–2.
  4. **R4** at K ≈ 1 (sustained, full delivery) to K = 4 (900 s window).
  5. **H5 as gated** at K = 5–7.
* **10% adoption, per-adopter rates.**
  * Store first.
  * Bandwidth only at K ≈ 7–11 for social apps and K ≈ 0.75–1.25 for a status app.
* **Any app with per-player periodic traffic** (presence, status, location, LFG heartbeats) cannot be relay-all at
  any adoption. As a direct, unrelayed GUILD or party broadcast it is cheap for the sender: 1/60 msg/s is about 9%
  of the broadcast message class, ≈ 1.8 B/s plus 0.7 B/s of charge. Every listener in a 50-online guild then
  receives 0.83 msg/s.

### 4.4 Store occupancy against `MAX_ENVS = 1500` and the 14-day TTL

The mechanism and the gate-rate arithmetic:

* **One shared store (from code).** `MAX_ENVS` counts every envelope of every app in one scope.
* **Eviction (from code).** `GarbageCollect` drops TTL-expired items first, then muted authors, then a fair share
  per app (`evictFairShare`) by `retentionPriority`. The priority is trust × 1e8 + score × 1800 + kind bonus (P
  7,200 s, D 5,400, R 3,600, V 0) + ts, so votes and low-trust items go first.
* **Fill rate at the gate (inference).** About 1,247 realized items per peak hour fill the store in about 72 minutes.
  At 8 peak-equivalent hours a day, about 10,000 items a day arrive against 1,500 slots, an effective lifetime of
  about **3.6 h**.
* **With K apps (inference).** Each app keeps about 1500 / K entries.
* **A latest-value app (inference).** It wants one slot per adopter, about 20,000 at 100% adoption or 2,000 at
  10%. Store alone allows K = 0.075 such apps at 100% adoption and 0.75 at 10%.

What the store pressure does to sync (inference):

* **Clients at the cap evict different subsets.** The retention priority uses local trust and scores. Their
  additive digests then never agree, and anti-entropy keeps re-serving evicted items to peers that will evict them
  again. This resurrection loop is a cost term today's simulations cannot see: the abstract engine does not model
  `MAX_ENVS` / GC / TTL (`test/sim/README.md`), and the Lua runs last 900 s from empty stores.
* **Sharded Bloom summaries also grow.** Up to 16 shards at ≥ 1,440 keys. A full mismatch walk is up to 16 S frames
  (16 × 194 B charged ≈ 3.1 KB) per peer pair. The beacon count field gains a digit (+1 B).

## 5. Task 4: sensitivity, and which lever is worth most

Base point: K = 1, 100% adoption (measured decomposition, §2). Per-client mean payload is 35.0 B/s, 44.2 B/s
charged and 0.229 msg/s. Each added app adds about 23–39 B/s of payload (G = 0.5–0.84 × 46.8 B/s). Δ values are
per-client mean B/s (inference from the measured decomposition unless marked measured).

| lever | change | Δ at K = 1 (payload / charged) | Δ per added app | effect on capacity Λ_max | notes |
|---|---|---|---|---|---|
| **(a) bytes per envelope** | −1 B on every envelope | −0.18 / −0.18 | −0.18 to −0.31 | +0.7% per byte | 0.183 envelope transmissions/s per client |
| | drop `pub` (24 B), carry kid + cert cache | −3.4 | −3.4 to −5.6 | ≈ +15% for small items | brings back the cert-availability problem Phase 3 removed |
| | drop the author string (12 B) | −2.2 | −2.2 to −3.8 | +8% | needs an author ↔ pub binding elsewhere |
| | halve the fixed header (84 → 42 B) | −7.7 | −7.7 to −13 | +30–45% | fixed header = **66% of content bytes** (15.4 of 23.4 B/s) |
| | batch-signed votes (one header per 4 votes by one author) | V payload 11.9 → ≈ 4: −8 | large for vote-like apps | ×2.5–3 for votes | changes the envelope model and LWW slots |
| **(b) messages per envelope** | perfect packing (≥ 240 B frames) | −2.0 charged (0.148 → 0.098 msg/s) | −1 to −2 | small on bytes | **but ×1.5–2 items per message on the pinned whisper / broadcast buckets**, which is what binds at p99 |
| | 2 → 4 parts per M (needs ≤ 57 B votes) | −0.8 charged | | votes per message ×2 | |
| **(c) carried fraction f** | f = 0.5 | 44.2 → **28.7** charged (−35%) | × f | Λ_max × 2 | content is the **only term that grows with K**; charged ≈ 13.2 fixed + 31.0·f (content + its M framing) |
| | f = 0.25 | → 21.0 (−52%) | × 0.25 | × 4 | |
| | f = 0.1 | → 16.3 (−63%) | × 0.1 | × 10 (≈ 460–780 B/s) | interest-scoped apps, local-only presence |
| **(d) beacons** | interval × 2 (`beaconGuildSec` 240, `beaconFriendsSec` 360) | **±0** (B 4.5 → 4.5; total 37.4 → 37.8) (measured, seed 1) | 0 | 0 | Trickle and event-driven friend beacons dominate |
| | interval ÷ 2 (60 / 90) | **+0.6 B, +1.6 total** (measured, seed 1) | 0 | ≈ −3% | |
| | −1 B per beacon | −0.05 | 0 | — | 0.049 beacons/s per client |
| | drop pub + kid from B (31 B) | −1.5 | 0 | +3% | |
| | drop the 24 B sketch | −1.2 | 0 | +3% | loses 0-RTT peel and shard targeting |
| | beacons entirely | −6.0 charged | 0 | +16% | upper bound |
| S summary size | Bloom 128 → 64 B | −2.2 | 0 | +6% | S = 6.9 charged, 0.035 S/s, flat in K (measured 7.3–7.9 at K = 2..20) |

**Ranking for "more apps".**

1. **(c) carried fraction.** It is the only lever that changes the slope, because every K term is multiplied by f.
2. **(a) envelope fixed bytes.** It cuts the slope by up to 30–45%; the signature and pub are the bulk.
3. **(b) packing.** Little on bytes, but it is the lever on the limit that binds first (messages at p99).
4. **(d) beacon frequency.** Worthless.

Beacon and summary *size* together are a fixed ≈ 13 B/s of charged control, about 29% at K = 1 and falling as a
share as K grows. Shrinking them helps a little once, not as K grows.

## 6. Caveats

* Every K > 1 point is a proxy: one app with K× the posts, and replies and votes per post. Distinct apps share the
  same digest, Bloom and store, so the proxy is fair for traffic. It does not show per-app fair-share eviction.
* The abstract engine has no `MAX_ENVS` / GC / TTL, so the store effects in §4.4 are inference only.
* BNET is modelled without a message bucket. That follows the code, but whether the client throttles it in game is
  unverified (`test/loadsim/client-limits.json` lists it as a simulator assumption).
* At 10% adoption, all new runs here are abstract; the gate ran 1–15% on real Lua.
* About ±2% run-to-run variation was seen once at 20,000 players (§1).

## 7. Commands and scripts

All new runs use the abstract engine. The harness lives outside the repo in the session scratchpad
(`…/scratchpad/tm/`). The harness, `decomp.js`, loads `test/sim/lib/{scenario,sim,engine-abstract,metrics,world}.js`
unchanged. It wraps `AbstractEngine.prototype._rawSend`, which records the entry and its packed extras, and
`Metrics.prototype._tx`, which attributes each sent frame's bytes per kind, channel and client. It then calls
`runSim()` and writes JSON.

```
# existing output read (no rerun): test/gate-out/sim-quick/profile-quick.json, test/sim/results/launch-day-390.calibration.md
# harness check against the quick rung (4.8 s): R4 44.92 = profile-quick
node decomp.js q4000.json players=4000 adoption.rate=1 duration=600 seed=1

# gate point, K = 1, 100% adoption, 20,000 players, 900 s (scenario entangled-realm; engine forced to abstract)
node --max-old-space-size=8000 decomp.js out/k1_a1_s1.json seed=1 adoption.rate=1      # also seed=2, seed=3
node decomp.js out/k0_a1_s1.json seed=1 adoption.rate=1 activity.posts=0
node decomp.js out2/kK_a1_s1.json seed=1 adoption.rate=1 activity.posts=<40*K>        # K = 2,3,4,5,7,10 (out2), 20 (out)
node decomp.js out2/v5_a1_s1.json seed=1 adoption.rate=1 activity.votesPerPost=40
node decomp.js out2/blob_a1_s1.json seed=1 adoption.rate=1 activity.bodyLenMean=700 activity.bodyLenSigma=0.25
node decomp.js out/bcn2x_a1_s1.json seed=1 adoption.rate=1 protocol.beaconGuildSec=240 protocol.beaconFriendsSec=360
node decomp.js out/bcnhalf_a1_s1.json seed=1 adoption.rate=1 protocol.beaconGuildSec=60 protocol.beaconFriendsSec=90
node decomp.js out3/kK_a1_s2.json seed=2 adoption.rate=1 activity.posts=<40*K>        # K = 1,2,5 (cold-join data)
# 1,800 s runs, same publish window (18–630 s), 1,170 s tail
node decomp.js out3/L_kK_a1_s1.json seed=1 adoption.rate=1 duration=1800 activity.activeWindow=[0.01,0.35] activity.posts=<40*K>   # K = 0,1,2,3,5,10
# 20% adoption (the scenario default): seeds 1-3 at K = 1; seed 1 at K = 0,3,5,10 and both beacon variants
node decomp.js out/kK_a02_s1.json seed=1 activity.posts=<40*K>
# 10% adoption: seeds 1-2 at K = 1; seed 1 at K = 0,2,3,5,10, plus the v5 / blob variants
node decomp.js out2/kK_a01_s1.json seed=1 adoption.rate=0.1 activity.posts=<40*K>
# projection model
node model.js            # G = 0.84;  G_B=0.5 node model.js for the 900 s-window coefficient
```

The same scenario points can be run with the repo CLI (without the per-kind attribution):
`node test/sim/run.js -s entangled-realm --set adoption.rate=1 --set activity.posts=120 --seed 1`.

### Appendix: the attribution harness (`decomp.js`, kept outside the repo)

The core of the script is below. The rest of it is per-client aggregation over clients online ≥ 5 s (the same
filter as `Metrics.finalize`) and the JSON output.

```js
const LIB = 'F:/code/AzNet/test/sim/lib/';
const { loadScenario, parseValue } = require(LIB + 'scenario');
const { runSim } = require(LIB + 'sim');
const { AbstractEngine } = require(LIB + 'engine-abstract');
const { Metrics, TAGS } = require(LIB + 'metrics');
const over = {}; for (const a of process.argv.slice(3)) { const i = a.indexOf('='); over[a.slice(0, i)] = parseValue(a.slice(i + 1)); }
over.engine = 'abstract';
const sc = loadScenario('entangled-realm', over);
let ctx = null;
const origRaw = AbstractEngine.prototype._rawSend;
AbstractEngine.prototype._rawSend = function (s, p, e, flen, now, extras) {
  ctx = { e, extras }; try { return origRaw.call(this, s, p, e, flen, now, extras); } finally { ctx = null; } };
const origTx = Metrics.prototype._tx;
Metrics.prototype._tx = function (sender, chan, tag, bytes, t) {
  // ctx.extras -> an M frame: attribute x.len per part kind (TAGS[x.tag]); bytes - sum(len) = M framing;
  // the 40 B/msg charge is split by byte share. ctx.e.nf > 1 -> a C chunk of kind TAGS[e.tag]; otherwise a single frame.
  // Per client: content (P R V D K) / control (B S W) / framing bytes, msgs by class (bcast / WHISPER / BNET).
  record(this.world.slot[sender], chan, bytes, ctx);
  return origTx.apply(this, arguments);
};
const res = runSim(sc, {});   // then per-client means = bytes / world.onlineSec[adPlayer[s]]
```
