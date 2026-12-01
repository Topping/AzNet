# Phase 4 research, topic 3: reconciliation and data model when many apps share the mesh

Research only. No `.lua`, test, budget, scenario or other doc file was changed. Numbers are marked **(cited)**
when they come from a source or the repo's gate report, **(code)** when read from the source at the line given,
**(measured)** for a micro-benchmark run for this note, and **(inference)** for my own arithmetic.
[phase3-research.md](../phase3-research.md) is the baseline. Erlay/minisketch, IBLT, Negentropy, Plumtree,
HyParView, Trickle and DTN are not re-surveyed here. I build on them, with the app dimension added.

---

## 0. The short version

1. **The constraint that binds is the realm-wide write rate W of globally replicated items. The number of apps
   matters much less.** Every stored envelope goes to every client in the scope: one store, one digest. So the
   per-client cost is about (cost per item per client) × W, and app count does not enter.
   * The gate's content is a fixed 40 P + 80 R + 320 V per 900 s, independent of adoption (code:
     `test/sim/lib/world.js:285`, scenario `entangled-realm.json`). That is W₀ = 0.49 items/s for about 10k
     clients online, at 35.1 B/s mean TX (cited, gate). This puts the marginal cost at **≈ 51–71 B per client
     per realm item** (inference).
   * The headroom to R4 = 50 B/s is therefore **≈ 0.2 items/s**, so **all apps together get W_max ≈ 0.7
     items/s** of global replication (inference).
   * A second app as busy as Scrolls takes R4 to about 70 B/s. Five such apps take it to about 175 B/s.
   * Any class with per-user periodic emission cannot be global. Presence every 60 s from 10k clients is
     167 items/s, **340× W₀**.
2. **The store holds about 51 minutes of realm content at the gate's rate, not 14 days.**
   * 1500 / 0.49 ≈ 3,060 s (inference). The 14-day TTL only binds below about 107 items/day realm-wide.
   * The gate never fills the store. The abstract engine warns that GC is not modelled
     (`engine-abstract.js:2108`).
   * When the store is full, two problems appear that multi-app use will hit at once:
     * **CPU spikes.** Every accepted envelope triggers `GarbageCollect()` → `RebuildIndex()`, which runs 1500
       SHA-256 hashes (Store.lua:1167, :944). At 0.26 ms per hash (measured, wasmoon) that is about 75–225 ms
       per ingest in game (inference).
     * **Digests that never converge.** Retention is ranked by *local* trust, mutes and score, and evictions
       are not remembered. Full peers therefore keep different subsets and re-offer what the other evicted.
   * This must be fixed before any second app ships.
3. **P/R/V/D do not fit four of the five classes future apps need:** ephemeral, latest-value register, append
   log, counter, and blob. The fix is not one wire kind per app. It is one **generic envelope with a
   class/scope header** whose storage semantics a node applies without understanding the payload (like the
   Nostr kind ranges in NIP-01). Recommended treatment per class:
   * **Ephemeral:** never stored, never digested, unsigned on server-authenticated direct pipes, not relayed.
   * **Register:** replace-in-place slot, as V already is, with scope limited to guild or friends.
   * **Log:** per-author sequence.
   * **Counter:** a per-writer register family, which is exactly what V is. No aggregation, for Sybil reasons.
   * **Blob:** signed manifest in the store; chunks pulled into a cache tier outside the digest.
4. **Partition the additive digest by (scope, app).** Because the digest is a sum mod 65521, the per-partition
   sums add up to today's global digest, so the store pays nothing extra.
   * Beacons carry **3 B per app** (1 B app tag + sum16 of that app's partition). Five apps add 15 B to an
     80 B beacon, about +0.12 B/s at the 120 s Trickle floor (inference).
   * Per-app sketches and Blooms are fetched only for partitions that differ.
   * A client can carry, and stay digest-equal on, any subset of apps.
   * V and D must carry their app. Today they inherit it from the target, which unattached votes lack
     (`envApp`, Store.lua:772).
5. **Use a time × app range-fingerprint tree for backlog and cold join** (phase-3 change 5 plus an app level).
   It cuts cold-join control traffic from about 6.4 KB of Bloom shards to about 0.3 KB. But the items
   themselves (≈ 270 KB for 1500) dominate cold join, so the bigger levers are:
   * pull only installed or carried partitions;
   * pull newest-first;
   * **vote ledgers**, which consolidate one voter's per-target V slots into one signed envelope: ≈ 4× fewer
     vote bytes and 5–50× fewer vote slots, with per-voter Sybil caps unchanged.
6. **Do not adopt:**
   * relay-aggregated counts (unverifiable, and they break `UNVERIFIED_VOTE_CAP` and mutes);
   * causal-stability compaction (needs a known replica set);
   * Merkle Search Trees or Prolly trees at n ≤ 1500 (log-depth rounds at 5–30 s per round trip);
   * one beacon per app (N× message-class spend).

   Rateless IBLT is a credible later replacement for the 8-bucket sketch in the mid-difference regime (§3.5).

---

## 1. How the store and reconciliation work today (what multi-app inherits)

Read from `Store.lua` and `Sync.lua`:

* **One digest over all envelopes.** There are four 16-bit words, each the sum mod 65521 of a slice of
  `SHA-256(id:ts)` (Store.lua:218–259). It is incremental: one hash per accepted envelope, one subtraction per
  removed one. Certs are excluded. Everything in `rdb.envs` is in the digest, whatever its app.
* **8-bucket sketch.** Each bucket is (sum16, count8), keyed by byte 9 of that hash (Store.lua:238). The beacon
  carries it raw, 24 B (Sync.lua:568–575, ~80 B beacon (cited, SDK §8.3)).
  * `ExactMissingForBuckets` peels at most 8 one-sided differences, or at most 6 symmetric ones, by scanning
    the *local* items of the differing buckets (Store.lua:1914).
  * It can find what *I* have and the peer lacks. It cannot name what the peer has and I lack, because a cell
    holds no key, only a sum.
* **Sharded Bloom S frames.** 1024 bits with k = 3, so p_fp = 6.9% at 180 items per shard (Crypto.lua:720–755
  (code); (cited) phase-3 §1). Shards come from `BloomShardBits` once `envCount + rejCount > 180·2^bits`, up to
  16 (Store.lua:1657). `MissingForBloom` stratifies by kind: 40% P/D, 20% R, 40% V (Store.lua:1731).
* **Quotas** are per (author:kid, app) for P+R (20/80), with global ceilings (60/240), plus D (10/40) and
  unattached V (20/40) (Store.lua:1068–1096). **V and D carry no app field.**
  * `parsePayload` gives `V = {target, val}` and `D = {target}` (Store.lua:514–524).
  * `envApp` resolves the app through the stored target and returns `"__unscoped__"` when the target is
    missing (Store.lua:772–779).
* **GC.** TTL purge first, then eviction ordered by muted, unverified pool, then direct pool. Each pool uses
  water-filling fair share by app (`evictFairShare`). The rank is
  `trust·1e8 + score·1800 + kindBonus + ts` (Store.lua:781–945). Three details matter:
  * **GC always ends in `RebuildIndex()`**, which re-hashes every stored envelope (Store.lua:944, 703–721).
  * **GC runs from `IngestEnvelope` on every accept** once `envCount > MAX_ENVS` (Store.lua:1167).
  * **Evictions are not negative-cached.** Only the reasons in `rejectRemember` are. So a peer that still
    holds an evicted item will offer it again, and it is not in our Bloom.
* **Unknown kinds are rejected.** `IngestEnvelope` returns `"unknown kind"` for anything that is not P/R/V/D
  (Store.lua:957). `Wire.DecodeEnvelope` only matches `[PRVD]` (Wire.lua:193). New kinds are frozen out by the
  Wave 0/1 contract (wave0-api-contract §1.3).

**Micro-benchmark (measured).** Pure-Lua `Crypto.SHA256Raw` on a ~25 B key, and `BloomAdd`, under wasmoon (Lua
5.4 → wasm) on this machine:

* **0.57 ms/op** with the pure-arithmetic fallback;
* **0.26 ms/op** with a native-operator `bit` shim standing in for WoW's C `bit` library.

Native Lua 5.1 in the client is probably 2–5× faster than wasm, so I use **0.05–0.15 ms per hash in game
(inference)**. The script is in the session scratchpad and is not part of the repo.

---

## 2. Message classes that P/R/V/D do not cover

### 2.0 The global-replication budget everything below is measured against

* W₀ = 440 items / 900 s = **0.49 items/s** realm-wide at about 10k online (cited scenario; code
  `world.js:285`, fixed count, not per-adopter).
* Mean TX is 35.1 B/s (cited, gate). Attributing all of it to items gives **≈ 71 B per client per realm
  item**, an upper bound because beacons are included. Phase-3 §5d's ideal of about 25 B/s at W₀ gives
  **≈ 51 B** (inference).
* Headroom to R4 ≤ 50 B/s is (50 − 35.1) / 71 ≈ **0.21 items/s**, so **W_max ≈ 0.70 items/s** of globally
  replicated content *for all apps together* (inference). The p99 message classes are also near their limits
  (R1 = 0.20 of 0.25 (cited)).
* The world model already supports `postsPerAdopterHour` (world.js:287). With per-adopter rates, W grows
  linearly with adoption. **The flat-with-adoption result (S8 = 0.04) holds only because content is fixed in
  the gate (inference).** Any app whose write rate scales with users must either be scoped locally or be
  admission-limited realm-wide. That governance question goes to teammate 1; the data model must make scoping
  possible.
* **Store horizon** = MAX_ENVS / W:
  * 51 min at W₀ sustained;
  * about 3.4 h on a realistic day (W₀ for 4 evening hours, 10% of it the other 20 h, ≈ 10.6k items/day);
  * the 14-day TTL only binds at **≤ 107 items/day** (inference).

Rule that follows: **an item class belongs in global anti-entropy only if its realm-wide rate is a small
fraction of W_max and its value outlives the store horizon.** Everything else is scope-local, pull-on-demand or
ephemeral.

### 2.1 Ephemeral / fire-and-forget (presence, LFG, typing, location pings)

* **Literature.** Nostr kinds 20000–29999 are "not expected to be stored by relays" (cited NIP-01). NIP-40's
  `expiration` tells relays to stop serving and to reject already-expired events (cited NIP-40).
* **Mechanism for AzNet.**
  * **Class E0.** Never stored in `rdb.envs`, never in the digest, sketch or Bloom, and never relayed: hop
    limit 0, or 1 for an explicit friends scope.
  * Kept in a bounded in-memory table keyed by (sender, app, key), with lease = `ttl` (≤ 10 min).
  * **No signature, pub or PoW on direct pipes.** On GUILD, PARTY, RAID and WHISPER the WoW server
    authenticates the sender name, which is exactly what `TRUST_DIRECT` already relies on (WHITEPAPER §4.2).
    On BNET the sender resolves through `ResolveBNetSender`. A relay could forge an unsigned item, so
    ephemeral items are simply never relayed. That removes 24 B pub, 32 B sig, ts, pow and author, about 70 B.
  * **Coalesce all apps into one frame per send.** Use an ephemeral TLV block (`app-tag, key, value`)
    appended to the next beacon or M-packed with it, instead of one frame per app.
  * **Semantics are on change plus lease:** send when the value changes and refresh at ttl/2. Do not send
    periodic heartbeats faster than the Trickle floor (120 s).
* **Arithmetic: an app emitting presence every 60 s at 100% adoption (inference).**

  | design | realm items/s | per-client TX | broadcast msg class | store |
  |---|---|---|---|---|
  | stored and globally replicated (today's only option) | 10,000 / 60 = **167** (340× W₀) | 167 × 71 ≈ **11.8 KB/s** | impossible | 10k slots (6.7× MAX_ENVS) |
  | signed (~110 B), GUILD-only, not stored | — | (110 + 40) / 60 = 2.5 B/s | 0.017 msg/s = 8.8% of 0.19 | 0 |
  | **unsigned E0, ~40 B, GUILD-only** | — | (40 + 40) / 60 = **1.33 B/s** | 8.8% | 0 |
  | **E0 coalesced into a 120 s beacon (5 apps × ~10 B TLV)** | — | +50 B per beacon ≈ **+0.4 B/s** | 0 extra messages | 0 |
  | E0 to 25 BNet friends, per friend, every 60 s | — | 25 × 80 / 60 ≈ 33 B/s ✗ | — | 0 |
  | E0 to BNet friends, on change, 600 s lease | — | 25 × 80 / 600 ≈ 3.3 B/s | — | 0 |

  Receive side, guild of 200 with about 100 online, presence every 60 s: 1.7 frames/s in. Unsigned parsing is
  about 0.02 ms each. Signed, it would be about 1 ms Schnorr each, ≈ 1.7 ms/s, inside 2 ms/frame but not
  free (inference).
* **Helps:** chatty ephemeral apps (the only design that fits), high adoption (cost is O(1) per client per
  channel), bridge nodes (nothing crosses bridges).
* **Costs.**
  * No multi-hop reach: presence of a guildmate's friend is invisible by design.
  * No offline delivery. An LFG listing that must outlive the session is a register (§2.2), not ephemeral.
  * A new frame tag or TLV block is needed.
  * Frames heard on GUILD reveal app usage, which is already true of all addon traffic.
* **Security.** Server authentication of the sender name is the trust root. A guildmate can still spam;
  per-sender rate caps of ephemeral entries per app (e.g. ≤ 8 live keys) bound memory.

### 2.2 Latest-value state per key (status, profile, inventory or listing, availability)

* **Literature.**
  * Scuttlebutt reconciliation (van Renesse et al., LADIS 2008) is built for exactly this: per-participant
    key → (value, version), with exchanges limited to deltas newer than a per-participant version and
    MTU-bounded. The chitchat variant adds tombstones plus a GC watermark `last_gc_version`, under which
    deletions are no longer reconciled (cited chitchat ALGORITHM.md).
  * Nostr replaceable (10000–19999) and addressable (30000–39999) kinds: relays keep "only the latest event"
    per (pubkey, kind[, d-tag]), and break timestamp ties by lowest id (cited NIP-01).
* **AzNet already has an LWW register.** The V slot id `V_<H(target:author:kid)>` replaces on newer ts and
  negative-caches older versions (Store.lua:132–141, 1000–1005). A register class R1 reuses that machinery
  with `id = H(app:key:author:kid)`. The digest already hashes `id:ts`, so a replaced value changes the digest
  correctly. **Superseded versions are GC'd at once, for free.** Add the NIP-01 tie-break (lowest id or sig at
  equal ts) so two same-second versions converge.
* **Should registers be in anti-entropy? Yes, but scoped.**
  * A per-adopter profile updated once a day is 10k / 86,400 = **0.116 items/s** realm-wide. That is 24% of
    W₀, ≈ 8 B/s per client if replicated globally. It also needs **10k store slots**, 6.7× MAX_ENVS
    (inference). Global replication is out.
  * **Guild scope:** registers replicate on GUILD and are not bridged. Per client this costs at most guild
    size (≤ 200) slots and about 1 frame/day TX.
  * **Friends scope:** one bridge hop.
  * **Global scope** only for rare, high-value registers, such as a guild's recruitment card at about 1 per
    guild.
* **Pull tier.** "Show me the profile of the player I'm hovering" is a pull to that player (WHISPER or BNET if
  online, else any guildmate holding it). The result goes into a **cache tier**: LRU, outside the digest,
  never compared, never re-served unsolicited.

  **This is the most important data-model split I recommend: replica set (digested) vs cache (not digested).**
  Today everything stored is digested. So any node-specific holding (pulled items, carried apps) makes digests
  disagree for good.
* **Per-author version vectors (Scuttlebutt digest)** pay off only when authors hold many keys. Phase 3
  rejected them for P/R because most authors post 1–2 items (cited phase-3 §2 [19]). For registers with
  1–5 keys per author in a guild partition of 100 authors:
  * vector cost = 100 × (6 B kid + 1 B version) ≈ 700 B;
  * the sum16 partition fingerprint plus range buckets costs about 30–100 B.

  Keep additive fingerprints and do not adopt Scuttlebutt digests (inference).
* **TTL.** Registers should be *leased*: they expire after ttl (24 h – 14 d) unless re-asserted. A register is
  "current state", and a stale one is worse than none.
* **Costs.** Needs the new kind, a scope field and a scoped digest partition (§3.2). A guild-scoped register
  is unverifiable outside the guild, which is fine because it is only consumed there.

### 2.3 Append logs (guild calendar, event log, match history, chat backlog)

* **Literature.** SSB feeds are append-only per-author chains with sequence numbers. Each message references
  its predecessor, so a gap is detectable and a request is "messages after seq n". EBT exchanges vector clocks
  feed → seq, and leaves out unchanged feeds on later sessions (cited SSB protocol guide). Bayou propagates
  write logs by version vector and lets replicas discard logged writes (cited SOSP 1997 abstract).
* **For AzNet.** Class L1, entries `(app, log, author, seq, prevHash8)`. Reconciliation within a log partition
  uses an author → maxSeq vector, 7 B per author: 50 authors ≈ 350 B, two frames. It does not need set
  reconciliation, because a chain gap names the missing range exactly. Compaction: an author may publish a
  *checkpoint* entry that supersedes entries ≤ seq. Readers drop them; the chain restarts from the checkpoint
  hash.
* **When it wins.** Few writers, many entries: a calendar maintained by 3 officers with 60 entries costs a
  21 B vector, versus 60 items × (1024/180 bits ≈ 0.7 B per item in the Bloom) ≈ 45 B plus FP misses and
  sharding (inference). For many writers with 1–2 entries each it loses. That is P/R, so keep sets there.
* **Costs.**
  * A forked chain after a SavedVariables loss: the same author and kid producing two seq n. Mitigate with a
    kid epoch, or by treating the fork as a new log head.
  * Per-author quota interplay: a log entry counts against `QUOTA_*_PER_APP`.
  * Exact-gap detection needs the predecessor hash. That adds 8 B to each entry.

### 2.4 Counters (RSVP counts, donations, tallies)

* **Literature.**
  * PN- and G-counters keep one entry per writer, and state grows with the number of writers. Handoff
    Counters (Almeida & Baquero 2013) attack this "identity explosion", but they need tiers and identities
    that are retired cooperatively (cited abstract).
  * Byzantine eventual consistency (Kleppmann & Howard 2020) argues that Sybil-immune replication requires
    every operation to be validated on its own (cited abstract).
* **For AzNet.** A counter is a family of per-writer registers holding that writer's contribution, with max
  or LWW merge. **V already is that counter**, with contribution ∈ {−1, 0, +1} and trust-weighted capping in
  `GetScore` (Store.lua:736–770). Generic counters get class C1:
  * reuse the R1 register;
  * merge by max for grow-only counters or LWW for others;
  * aggregation stays a local read: Σ over verified writers, plus a capped Σ over unverified writers.
* **Rejected: relay-aggregated counts.** An aggregate "post X: +37" signed by a relay cannot be checked
  against the trust cap (`UNVERIFIED_VOTE_CAP = 2`) or mutes, which both need per-voter identity. Anyone can
  forge one, and two relays' aggregates cannot be merged without double counting. The literature's way out
  (Handoff Counters) assumes cooperative, identified tiers. That is a trust boundary AzNet's threat model
  forbids (WHITEPAPER §4.3) (inference).
* **The real compaction lever is per-writer batching** (§4.2, vote ledgers).

### 2.5 Larger blobs (icons, small maps, roster exports, long documents)

* **Today's ceiling** is `MAX_CHUNKS` 8 × 215 B = 1,720 B (cited SDK §6). Flooding a 4 KB blob to 10k clients
  costs about (4,096 / 150) × 51 ≈ **1.4 KB per client per blob** (inference). One per hour would be about
  0.4 B/s per client: fine once, ruinous as a habit.
* **Mechanism.** Class B1.
  * A **signed manifest**, about 120 B, holds app, name, size, and the list of chunk hashes (6 B each, so a
    16-chunk blob is 96 B). The manifest lives in the replica set and is digested.
  * **Chunks are content-addressed.** No signature per chunk; each is verified against the manifest hash.
    They are pulled on demand from the author or any holder with a W-like request, then kept in the cache
    tier (LRU, byte-capped, outside the digest).
* **Helps:** everything, because nobody pays for blobs they do not open.
* **Costs.**
  * Fetch latency: one pull round trip per chunk batch, 5–30 s.
  * Chunks may be unavailable once the author is offline and caches have evicted them. DTN-style, accept
    this.
  * A byte-based cache cap is needed per app.

### 2.6 Summary table: classes

| class | example | stored | in digest | TTL | push / pull | signed | relay | scope |
|---|---|---|---|---|---|---|---|---|
| Set item (P/R/D, today) | post, reply | yes | yes | 14 d (store horizon in practice) | push + anti-entropy | yes + PoW | yes | global |
| V (today) = per-writer register | vote | yes | yes | 14 d | push + AE | yes | yes | global |
| **E0 ephemeral** | presence, LFG ping, typing | memory only | **no** | 30 s – 10 min lease | push on change | **no** (direct pipes only) | **never** | channel |
| **R1 register** | status, profile, listing | yes, replace-in-place | yes (scoped partition) | leased 1–14 d | push + AE in scope; pull outside | yes | within scope | guild / friends / (rare) global |
| **L1 append log** | calendar, event log | yes | per-author seq vector | 14 d, checkpoint compaction | pull by vector | yes | within scope | guild / global |
| **C1 counter** | RSVP, tally | as R1 | as R1 | as R1 | as R1 | yes (per writer) | as R1 | as R1 |
| **B1 blob** | icon, map | manifest only (chunks cached) | manifest yes, chunks no | manifest 14 d; cache LRU | manifest push; chunks pull | manifest yes; chunks by hash | manifest yes | any |

**API impact.** `appHandle.Publish{ class=, scope=, key=, ttl=, body= }` alongside `PublishPost`. The
storage semantics (replace / expire / append / cache) are chosen by `class`, so a node that does not have the
app can still store, replace, expire and relay correctly. This is the Nostr "kind range" lesson: relays apply
semantics by range without parsing content (cited NIP-01).

---

## 3. Set reconciliation with many apps

### 3.1 Option A: one global digest, sketch and Bloom (today)

* **Beacon cost** is independent of the number of apps: about 80 B.
* **Hidden cost.** Two nodes can be digest-equal only if they hold the same app set. Three things break this
  for good:
  * any per-node choice of which apps to store (policy, teammate 1);
  * pulled cache items;
  * local GC under pressure.

  The 0-RTT peel only works within ≤ 8 differences, so a divergent pair falls back to Bloom shards that keep
  re-finding the same "differences".
* **Verdict.** Works only if every node stores every app, and if the store never fills (§4.1). Neither holds
  with several apps.

### 3.2 Option B (recommended): additive digest partitioned by (scope, app), with 3 B per app in the beacon

* **Mechanism.**
  * Keep the four digest words and eight buckets **per partition** p = (scope, app). Each costs 4 adds per
    ingest, plus 12 numbers of memory per partition.
  * The global digest is Σ_p digest_p mod 65521. It is identical to today's for the same store, so the change
    is backward-compatible on the wire if the beacon keeps the global digest.
  * The beacon adds a partition vector of `(appTag1, fp16)` pairs for up to about 8 carried partitions, where
    `fp16 = (sum of the partition's digest words + 251·count) mod 65521`. That is 24 B, the same as today's
    sketch. A long tail of partitions goes into one "rest" entry.
* **Comparison.**
  * The receiver compares only the partitions both sides carry. A match there means equality on that subset,
    whatever else either side holds.
  * Mismatched partitions get a 1-RTT `B?<appTag>` request for that partition's 8-bucket sketch and digest
    (~40 B). The existing peel or Bloom logic then runs *restricted to that partition*.
  * Bloom shards become per partition: n_p is small, so there are fewer shards and fewer false positives.
* **Arithmetic: 5 apps × 1 beacon field each (inference).** Times are at the 120 s Trickle floor; idle Trickle
  stretches to 1,800 s and divides everything by 15.

  | design | beacon size | per-client B/s at 120 s | broadcast msgs |
  |---|---|---|---|
  | today, global only | ~80 B | (80 + 40) / 120 = 1.00 | 1 |
  | separate beacon per app | 5 × 80 | 5.0 | 5× (22% of the 0.19 msg/s class at 120 s) |
  | per-app full digest + sketch (32 B each) | 80 + 160 = 240 | 2.33 | 1, but no room past 5 apps |
  | **per-app 3 B fingerprint** | 80 + 15 = 95 | **1.13** | 1 |
  | per-app 3 B fingerprint, global sketch dropped (fetch on demand) | ~71 | 0.93 | 1 |

* **Helps.**
  * **Many idle apps:** about 3 B each.
  * **Niche app at low adoption:** non-carriers ignore it; carriers stay exactly reconciled on it.
  * **Cold join:** pull only installed or carried partitions. 2 of 5 equal apps means about 40% of the items.
  * **Bridges:** forward only partitions the other side carries.
* **Costs and losses.**
  * About 15–24 B per beacon.
  * One more round trip to localise a difference to a partition, unless the partition's sketch is inlined.
    Inline it when only one partition differs.
  * The 1-byte app tag needs a collision rule. Use H(app slug) mod 256 and fall back to the full slug list on
    request. 16 apps give a 1 − e^(−16·15/512) ≈ 37% chance of at least one tag collision (inference), so use
    a 12-bit tag (1.5 B) beyond about 8 apps.
  * **Prerequisite: V and D must name their partition.** Today a vote's app comes from its target, so the vote
    sits in `"__unscoped__"` on nodes that lack the target and in "scrolls" on nodes that have it. Partition
    digests would never agree. Put the app tag (or the target's partition tag) in the V and D body, about
    2–17 B more per vote. This also fixes per-app GC fairness for unattached votes.
* **Security.** A peer can claim to carry a partition and serve garbage. Every item is still verified, so the
  cost is wasted bytes only, and the existing per-peer bounds (serving slots, stale-pair backoff) apply.

### 3.3 Option C: hierarchical time × app range fingerprints (backlog, cold join)

* **Mechanism.**
  * Phase-3 change 5 (absolute UTC time buckets, about 12–20 over the TTL; never built, since phase 3 shipped
    the 8-bucket sketch instead), with the app partition above it. That gives a fixed two-level tree:
    root = global digest → per partition fp16 (in the beacon) → per time bucket (fp24 + count8, 4 B).
  * A returning player sends one `T` request for the mismatched partitions. Five partitions × 16 buckets × 4 B
    = 320 B, two frames. Usually only one or two partitions and three or four recent buckets differ.
  * The addressee answers with the items in mismatched buckets, newest first, and recurses to sub-buckets
    when a bucket differs by more than about 20 items. That is Negentropy-style: the NIP-77 fingerprint is
    SHA-256(Σ ids mod 2²⁵⁶ ‖ count) truncated to 16 B, an additive fingerprint like AzNet's (cited NIP-77).
    NIP-77 also scopes reconciliation to the events matching a filter, which is exactly the partition idea
    (cited).
* **Why not Merkle Search Trees or Prolly trees?**
  * Both give history-independent, deterministic trees. MST levels come from key hashes (Auvolat & Taïani,
    SRDS 2019). Prolly-tree boundaries come from content-defined chunking, and their diff "scales with the
    size of the differences, not the size of the tree" (cited DoltHub docs). Both cost log_B(n) round trips.
  * At n ≤ 1500 with 250 B frames and 5–30 s per round trip, three levels can take 90 s. A fixed two-level
    time × app tree localises any difference concentrated in time in one or two round trips.
  * MST or Prolly would pay off only if partitions grew to 10⁴–10⁶ items with no time locality, which the
    store cap rules out (inference).
* **Arithmetic: cold joiner, 1500 items across 5 apps (inference).**
  * **Today, control:** bits = 4 → 16 shards. Q and A summaries at about 154–165 B + 40 each →
    16 × 2 × ~200 ≈ **6.4 KB**, before follow-ups and false-positive misses (2–7% per pass).
  * **Range tree, control:** about 0.3–0.5 KB.
  * **Items:** about 1500 × ~180 B charged ≈ **270 KB**, the same either way. At 0.5–1.5 items/s of serving
    capacity (cited phase-3 §5a), that is **17–50 min**.

  So the control win is about 6 KB, ≈ 2% of the bytes. The win that matters is in *what* is pulled:

  * **Installed or carried partitions only:** with 2 of 5 apps, about 600 items, 7–20 min.
  * **Newest-first per partition:** readers see current content in the first minute.
  * **Vote ledgers** (§4.2) cut vote bytes about 4×. In the gate mix, votes are 73% of items by count and
    about 52% of item bytes (V ≈ 320 × 120 B, R ≈ 80 × 240 B, P ≈ 40 × 390 B), so total item bytes fall about
    40%.
* **Returning player, 6 h offline, W at 0.49 items/s:** the backlog is store-capped, so about the whole store.
  After 30 min offline it is about 880 items: one T exchange (~0.3 KB) versus 5–8 Bloom shard passes
  (~2–3 KB) (inference).
* **Costs.**
  * About 40–80 numbers of per-bucket state per partition.
  * Vote re-timestamps move items between buckets. That is correct (the version is in the itemKey) but
    churns recent-bucket fingerprints.
  * Combined with a store-floor watermark (§4.1), buckets below `max(myFloor, peerFloor)` are excluded from
    comparison.

### 3.4 Bytes per difference as apps multiply

Let N apps have rates W_i, Σ W_i = W, and let a pair be out of sync for Δt. Then d ≈ W·Δt in total, and
d_i ≈ W_i·Δt per app.

* **Global sketch.** Cost is about 3 B per cell over 8 cells. Peeling fails once d > 8, which happens at
  Δt > 8 / W. At W = W_max = 0.7 items/s that is about 11 s, which happens routinely after any combat lockout.
  Above it the pair drops to Bloom at Θ(n), whatever d is.
* **Per-partition sketches.** Peeling succeeds while every d_i ≤ 8. Five equal apps tolerate 5× longer
  divergence, about 57 s, before falling back. The fallback scans n_i items, not n.
* **Per-difference cost.** PinSketch is 4 B per difference (cited baseline). Rateless IBLT is
  1.35–1.72 symbols per difference (cited Yang, Gilad, Alizadeh 2024): with ~11 B symbols (6 B short id, 4 B
  checksum, 1 B count), about 15–19 B per difference. Bloom is about 0.7 B per *held* item: about 1,050 B at
  1500, regardless of d.
* **Conclusion (inference).** With N apps of different rates, partitioning keeps each app's reconciliation
  cost proportional to *its own* d_i and n_i. A chatty app cannot push a quiet app's peer pairs into Bloom
  fallback. That isolation is the main win beyond bytes.

### 3.5 Option D: rateless IBLT prefix as a successor to the 8-bucket sketch (later)

* **Mechanism.** Keep the first M coded symbols of a rateless IBLT per partition, maintained *incrementally*.
  The symbols are linear, so insert and remove are XOR into about 2·ln(M/2) cells; for M = 64 that is about
  7 cells, much like today's bucket update.
  * A beacon or GUILD broadcast carries the first 8–16 symbols.
  * Unlike today's sketch, a cell has a key field, so the receiver decodes *both* directions. It learns the
    short ids the peer has and it lacks, then pulls with W.
  * It streams more symbols until the decode completes, so no estimate of d is needed (cited: "Neither Alice
    nor Bob needs to know d beforehand"; overhead 1.35 asymptotically, peaking at 1.72 at d = 4).
* **Multi-party bonus on GUILD.** A broadcast sketch is linear. *Every* listener subtracts its own sketch and
  decodes its own difference against the sender, so one broadcast serves k guildmates. Mitzenmacher & Pagh
  extend IBLT reconciliation to many parties, with communication depending on the union minus the
  intersection (cited).
* **Arithmetic (inference).** d = 10 two-way costs about 17 symbols × 11 B ≈ 190 B, one frame. Today the same
  case is a symmetric delta above 6, so it falls back to 1–16 Bloom summaries of about 195 B each.
  Memory: 64 × 11 B ≈ 0.7 KB per partition. CPU: about 7 XORs of a 6 B key per insert, negligible.
* **Costs.**
  * The key field must be salted against crafted collisions. The paper uses keyed SipHash (cited). AzNet's
    keys are already SHA-256-derived, but a shared salt is public, so an adversary could grind ids into the
    same cells. That is cheap to detect (decode stalls) and falls back to Bloom.
  * A new beacon layout.
  * Small-d failure rates are not quantified in the paper's text (cited, Fig. 5 only).
* **Rank:** medium. Do it after partitioning, when evidence shows many d ∈ [9, 50] pairs.

---

## 4. Store pressure

### 4.1 The full-store regime (prerequisite for any second app)

1. **CPU spike on every ingest at capacity.**
   * `IngestEnvelope` calls `GarbageCollect()` whenever `envCount > MAX_ENVS` (Store.lua:1167). That function
     scores all 1500 items (`GetScore` per P/R), sorts them, and finishes with `RebuildIndex()`, which
     recomputes `SHA-256(id:ts)` for every item (Store.lua:944, 716–718).
   * At 0.05–0.15 ms per hash in game that is **75–225 ms per accepted envelope**, 40–110 frames' worth of
     the 2 ms budget, and it happens once per item while catching up at capacity (inference from the
     measured 0.26 ms in wasm).
   * **Fix:**
     * remove the victims with the existing `indexRemove()`, which subtracts their cached `idx.hk` words
       (Store.lua:245–259), instead of rebuilding the index;
     * GC with hysteresis down to 95% (1,425), so it runs once per about 75 ingests;
     * keep a running priority heap, or re-rank lazily.

     Amortised cost becomes about 1–3 ms per ingest (inference). Low complexity.
2. **Digest divergence and eviction ping-pong.**
   * The retention rank uses **local** quantities: `trust` (pins and direct-sender history differ per node),
     mutes (excluded from score but in the rank), and score, which depends on local voter trust
     (Store.lua:781–787, 811–817).
   * So two full peers keep different 1500-subsets. Evicted items are not negative-cached, so A keeps
     offering B what B evicted. B accepts it if quota allows, evicts its new minimum (often that same item),
     and the digests stay apart.
   * Damping exists: identical digest pairs back off for 300 s after `2·mod` tries (Sync.lua:910–977), which
     is 32 tries at 16 shards. A pair can still burn about 32 S summaries (~6.4 KB) plus re-sent items per
     cycle. That is roughly **5–20 B/s per persistently divergent peer** (inference), against a 50 B/s
     budget.
   * Trickle never backs off while digests disagree (it resets on mismatch), and the 0-RTT peel never fires.
   * **Fix (three parts):**
     * **(a) Deterministic, content-only retention rank,** so that all honest full nodes keep the same top-K:
       a function only of (partition share, class, kind, ts, PoW bits, id hash). Local trust and mutes are
       display filters and stay that way. `MissingForBloom` already treats mute as display-only
       (Store.lua:1693).
     * **(b) A store floor watermark per partition:** `floor_p` = the oldest ts retained. Carry it in the T and
       partition requests, and compare only items or buckets with ts ≥ max(floor_A, floor_B). Peers never
       offer below the receiver's floor. This is Chitchat's `last_gc_version` (cited) and the role of Bayou's
       discarded-log prefix (cited SOSP abstract).
     * **(c) Remember evictions** (key → expiry) in the existing negative cache when no floor applies.

     Losses: (a) gives up "keep my friends' posts longer". Restore it with a small *pinned* side area outside
     the digest (the cache tier).
3. **The sims never exercise it.** The gate's 440 items fit in the store, and the abstract engine prints
   "Store GC/eviction (MAX_ENVS=1500) is not modelled" (`engine-abstract.js:2108`). Any multi-app scenario
   must model GC, or the abstract-vs-Lua calibration will silently miss both effects. That is a harness item,
   flagged for teammate 5.

### 4.2 Fairness and the shape of the 1500

* Today's water-filling is by **count** and by **app as resolved locally**. With classes of very different
  sizes (a 20 B register vs a 1.4 KB post) and partitions, I recommend:
  * **Per-partition floor plus water-fill.** Each carried partition gets min(demand, 1500 / N_carried) and
    leftover is water-filled. Floors come from the deterministic rank, so every node computes the same split
    for the same carried set.
  * **Byte-aware weights.** Count large classes at ceil(bytes / 250) slots, so a blob manifest app cannot
    take 1500 slots × 1.4 KB of SavedVariables.
  * **Registers and logs** are self-limiting: one slot per (author, key) and per checkpointed log.
* **Superseded state.** Registers and V are already replace-in-place. A resurrected old version is rejected
  while the newer one is held (ts check). After eviction, the floor watermark rejects it.

### 4.3 Vote compaction: per-voter LWW vs aggregates vs ledgers

| option | bytes per vote (charged) | store slots | Sybil cap / mutes | verifiable | latency |
|---|---|---|---|---|---|
| per-target V (today) | ~99 B envelope (+40), about 2 per M frame → ~120 B (inference) | 1 per (voter, target) | yes | yes | live |
| relay aggregate count | ~30 B per target | 1 per target | **no** (no per-voter identity) | **no** | live |
| **vote ledger** (one signed envelope per voter, app and epoch, holding up to about 10 (target6, val) pairs) | (≈ 85 B header + 10 × 7 B) / 10 ≈ **15.5 B** + 40/10 ≈ **19.5 B** | 1 per (voter, epoch) | **yes** | **yes** | consolidation epoch |
| hybrid (live V, consolidated into a ledger when the voter holds ≥ k live V in an app) | live as today; history at about 20 B | about (votes per voter)/10 | yes | yes | live |

* **Mechanism of the hybrid.**
  * A ledger with ts ≥ V.ts *covers* the voter's V for the same target. Receivers drop covered Vs, and their
    removal changes the digest identically on all nodes.
  * The ledger is itself an LWW register, `id = H(app:ledger:epoch:author:kid)`.
  * Targets are shortened to 6 raw bytes inside the ledger. That is 48 bits: collision probability across
    1500 targets ≈ 1500² / 2⁴⁹ ≈ 4 × 10⁻⁹ (inference).
* **Wins (inference).**
  * About 6× fewer vote bytes on the wire for history (120 → about 20 B per vote). Phase-3-style arithmetic
    with a full ledger framing gives about 4.4× (10 votes: ~225 B vs ~1,000 B).
  * Store slots for votes fall by about (votes per voter per epoch). Within a 15-minute gate run that is about
    1×, since most voters vote once. Over a 14-day store with active voters it is 5–50×.
  * In the gate mix, votes are 73% of slots.
* **Losses.**
  * A changed vote re-sends the whole ledger (~225 B vs 99 B) if done in the ledger. The hybrid avoids this.
  * More complex coverage logic, and an unattached-vote quota per ledger instead of per target.
  * Causal-stability compaction (pure op-based CRDTs, Baquero et al., whose log compaction depends on
    knowing when operations are causally stable (cited)) is **not applicable**. Stability needs the replica
    set to be known, and AzNet has 10k churning anonymous replicas. Time (TTL / floor) is the only usable
    stability signal (inference).

### 4.4 Tombstones

* A D tombstone must outlive its target, but today it lives D.ts + TTL. Carry `target.ts` in the D body
  (6 B). The tombstone is then GC-eligible at target.ts + TTL, or as soon as the target falls below the
  partition floor.
* A delete of a 13-day-old post then frees its slot in about 1 day instead of 14 (inference). This is small
  but free, and it matters under D quotas (10/40 per author).
* Register deletes are a null-value write. No separate tombstone kind is needed.

---

## 5. Aggregation and coalescing

* **Per-author bundles.** One signature over several of the author's items at once. This saves about 70 B
  (pub, sig, author, ts, pow) per extra item. The bit-level and crypto design belongs to teammate 2.
  Data-model consequences:
  * the reconciliation unit becomes the bundle, so a bundle is one digest item;
  * an item cannot be superseded or evicted alone unless the bundle carries per-item hashes and the store
    keeps them separately.

  I recommend bundling only for *ledger-like* homogeneous batches (votes, register sets), not for mixed P/R.
* **Epoch summaries and digests of digests.**
  * The partition fp16 values in the beacon are digests of digests. Time buckets older than about 2 h change
    only through vote re-timestamps and evictions, so a peer can cache closed-bucket fingerprints and send
    only the open bucket plus partition roots.
  * Ephemeral TLV coalescing (§2.1) is the same idea for E0: one frame per send for all apps.
* **Multi-item M frames** already amortise the 40 B overhead (cited WHITEPAPER §5). Ledgers and E0 TLVs
  extend that amortisation into the data model itself.

---

## 6. Scenario matrix (wins and losses)

Δ is the per-client change against today. All values are inference unless marked.

| scenario | biggest lever(s) | estimated effect |
|---|---|---|
| **Many idle apps (5–10)** | partition fp in beacon (§3.2) | +15–30 B per beacon (+0.12–0.25 B/s at 120 s floor, ~0 at 1,800 s). No extra messages. Versus per-app beacons: 5× msgs and 5 B/s. |
| **Chatty ephemeral app** (presence every 60 s) | E0 class (§2.1) | 1.33 B/s standalone, about 0.4 B/s coalesced, versus impossible (11.8 KB/s) if stored. |
| **Niche app, low adoption** | partition carry set (§3.2) + carried-app GC floor | carriers reconcile exactly; carrying costs about 71 B × W_x per client (W_x = 0.01 items/s → 0.7 B/s). |
| **Cold join, 1500 items** | installed-only pull; vote ledgers; range tree | control 6.4 KB → about 0.4 KB; items about 270 KB → about 160 KB (ledgers) → about 65 KB (2 of 5 apps); time 17–50 min → 4–12 min. |
| **Returning player with backlog** | range tree + floor watermark | one T exchange (~0.3 KB) versus 5–16 Bloom shard passes (2–6 KB); newest-first. |
| **High adoption** | scope field: per-user periodic classes local, global partitions admission-limited | keeps W ≤ W_max ≈ 0.7 items/s. Without it, per-user write rates make cost ∝ adoption. |
| **Bridge nodes** | E0 never relayed; registers bridged ≤ 1 hop; partition-aware forwarding | bridge load stays ∝ global W only (today's 85 B/s p99 envelope (cited)). |
| **Store full (all of the above, eventually)** | incremental GC, deterministic rank, floor watermark | 75–225 ms → 1–3 ms per ingest; removes about 5–20 B/s per divergent peer. |

---

## 7. Ranked shortlist

1. **Full-store correctness: incremental GC, deterministic retention, floor watermark, and GC in the sim.**
   * **Win:** CPU per ingest at capacity about 75–225 ms → about 1–3 ms. Removes perpetual divergence, worth
     about 5–20 B/s per divergent peer. Without this, every multi-app gain below is erased once stores fill,
     which takes 51 min at W₀.
   * **Loss:** local trust no longer extends retention (move it to a cache or pin tier).
   * **Prerequisites:** none on the wire for the rank and GC. The floor needs a field in sync requests.
   * **Complexity:** low to medium.
2. **Class-by-header generic envelope** (E0 / R1 / L1 / C1 / B1 with app, class, scope, key, ttl), with
   storage semantics applied without the app installed.
   * **Win:** makes ephemeral (≥ 300× cheaper than stored for presence), registers, logs and blobs
     expressible at all, and lets uninstalled carriers store, replace and expire correctly.
   * **Loss:** a new wire kind (frozen by the Wave 0/1 contract) and a versioning story (teammate 4). The
     ingest pipeline gains a class switch.
3. **Partitioned additive digest by (scope, app), 3 B per app in the beacon, app tag on V and D.**
   * **Win:** idle apps cost about 3 B per beacon. Exact equality on any carried subset. A chatty app cannot
     push a quiet app's pairs into Bloom fallback (peel tolerates about 5× longer divergence with 5 apps).
     Cold join limited to carried apps.
   * **Loss:** +15–24 B per beacon, +1 round trip to fetch a partition sketch, and +2–17 B per V/D.
4. **Scope plus replica/cache split.** Guild- and friends-scoped partitions are digested only among their
   members. Pulled registers and blob chunks go in an LRU cache outside the digest.
   * **Win:** a per-adopter profile goes from 10k global slots plus 8 B/s to at most 200 slots plus about
     0 B/s. Cached items stop breaking digest equality.
   * **Loss:** no global visibility of scoped state; pull latency of 5–30 s for out-of-scope reads.
5. **Time × app range-fingerprint tree** for backlog and cold join (phase-3 change 5, plus the app level).
   * **Win:** control 6.4 KB → about 0.4 KB, newest-first, shared GUILD answers.
   * **Loss:** about 40–80 numbers of state per partition, and bucket churn from vote re-timestamps.
6. **Hybrid vote ledgers** (and C1 counters on the same machinery).
   * **Win:** about 4–6× fewer vote bytes in sync and history. Vote slots fall 5–50× over days. Total
     cold-join item bytes fall about 40%.
   * **Loss:** coverage-rule complexity; ledger re-send on a changed historic vote.
   * Sybil caps, mutes and verifiability are preserved, unlike aggregates.
7. **Realm-wide write budget per global partition** (W_max ≈ 0.7 items/s shared). This is the data-model hook
   for teammate 1's governance: per-partition admission (PoW or quotas scaled to the observed partition rate)
   rather than post-hoc GC.
8. **Rateless-IBLT prefix per partition** replacing the 8-bucket sketch.
   * **Win:** two-way decode for 9 ≤ d ≤ 50 in one or two frames (~190 B at d = 10, versus 1–16 Bloom
     summaries). One GUILD broadcast serves every listener.
   * **Loss:** a new beacon layout, collision-grinding handling, and unquantified small-d failure rates.
9. **Tombstone expiry hint** (`target.ts` in D). Frees tombstone slots up to 13 days earlier. Trivial.

**Not recommended:**
* relay-aggregated counts (unverifiable; break `UNVERIFIED_VOTE_CAP` and mutes);
* causal-stability compaction (needs a known replica set);
* Merkle Search Trees or Prolly trees at n ≤ 1500 (round-trip depth);
* per-app separate beacons (N× message class);
* Scuttlebutt per-author version vectors for P/R (authors post 1–2 items; vectors cost more than
  fingerprints);
* globally replicating any class whose rate scales with users per unit time.

---

## References

1. Nostr NIP-01 (event kinds: regular, replaceable, ephemeral, addressable; latest-per-key storage; tie-break
   by lowest id). https://github.com/nostr-protocol/nips/blob/master/01.md (fetched as raw). NIP-16 and NIP-33
   were merged into NIP-01.
2. Nostr NIP-40 (expiration tag). https://github.com/nostr-protocol/nips/blob/master/40.md (fetched).
3. Nostr NIP-77 (Negentropy, filter-scoped sync, additive fingerprint).
   https://github.com/nostr-protocol/nips/blob/master/77.md (fetched).
4. P. S. Almeida, A. Shoker, C. Baquero. "Delta State Replicated Data Types." JPDC 111, 2018.
   https://arxiv.org/abs/1603.01529 (fetched).
5. C. Baquero, P. S. Almeida, A. Shoker. "Pure Operation-Based Replicated Data Types." 2017.
   https://arxiv.org/abs/1710.04469 (fetched; PO-log compaction on causal stability).
6. P. S. Almeida, C. Baquero. "Scalable Eventually Consistent Counters over Unreliable Networks" (Handoff
   Counters). 2013. https://arxiv.org/abs/1307.3207 (fetched).
7. M. Kleppmann, H. Howard. "Byzantine Eventual Consistency and the Fundamental Limits of Peer-to-Peer
   Databases." 2020. https://arxiv.org/abs/2012.00472 (fetched abstract).
8. R. van Renesse, D. Dumitriu, V. Gough, C. Thomas. "Efficient Reconciliation and Flow Control for
   Anti-Entropy Protocols" (Scuttlebutt). LADIS 2008. https://doi.org/10.1145/1529974.1529983. Authors and
   structure confirmed via search; the PDF body was not machine-readable here.
9. Quickwit chitchat, "ALGORITHM.md" (Scuttlebutt with tombstones and `last_gc_version`).
   https://github.com/quickwit-oss/chitchat/blob/main/ALGORITHM.md (fetched).
10. K. Petersen, M. Spreitzer, D. Terry, M. Theimer, A. Demers. "Flexible Update Propagation for Weakly
    Consistent Replication" (Bayou). SOSP 1997. https://doi.org/10.1145/268998.266711. Search abstract
    confirms pairwise write-log anti-entropy and discarding logged updates. The DOI is from memory.
11. A. Auvolat, F. Taïani. "Merkle Search Trees: Efficient State-Based CRDTs in Open Networks." SRDS 2019.
    https://inria.hal.science/hal-02303490 (venue confirmed via DBLP; PDF body not machine-readable here).
12. DoltHub. "Prolly Trees." https://www.dolthub.com/docs/architecture/storage-engine/prolly-tree (fetched:
    history independence; diff scales with differences).
13. L. Yang, Y. Gilad, M. Alizadeh. "Practical Rateless Set Reconciliation." SIGCOMM 2024.
    https://arxiv.org/abs/2402.02668 (fetched: 1.35 asymptotic, 1.72 peak at d = 4, no d estimate needed,
    3–4× less communication than non-rateless schemes).
14. M. Mitzenmacher, R. Pagh. "Simple Multi-Party Set Reconciliation." 2013/2015.
    https://arxiv.org/abs/1311.2037 (fetched).
15. Secure Scuttlebutt Protocol Guide (feeds, createHistoryStream, EBT vector clocks, hops as client policy).
    https://ssbc.github.io/scuttlebutt-protocol-guide/ (fetched).
16. Yjs, "Document Updates" (state vectors, diff updates, merge without GC).
    https://docs.yjs.dev/api/document-updates (fetched).
17. Automerge sync module (per-peer sync state, Have summaries, Bloom filter).
    https://automerge.org/automerge/automerge/sync/index.html (fetched).
18. M. Shapiro, N. Preguiça, C. Baquero, M. Zawirski. "A comprehensive study of Convergent and Commutative
    Replicated Data Types." INRIA RR-7506, 2011. https://inria.hal.science/inria-00555588 (PN and G counters;
    not re-fetched).
19. AzNet phase-3 research and status, which are the baseline for Erlay, minisketch, IBLT, Negentropy, Trickle
    and the constraint arithmetic: [../phase3-research.md](../phase3-research.md),
    [../phase3-status.md](../phase3-status.md).
