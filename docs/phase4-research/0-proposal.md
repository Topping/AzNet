# Phase 4 proposal: keeping AzNet polite when many addons share it

**Status (2026-11-30):** research only. No protocol, test, budget or scenario file was changed for this pass.
**Baseline:** `main` at `2695464` (Wave 0/1 API contract), launch gate `GATE: PASS` at `859b35f`.
**Inputs:** five research reports in this folder, plus an independent check of the code-level claims (§2).

| # | Report | Lane |
|---|---|---|
| 1 | [1-multiapp-governance.md](1-multiapp-governance.md) | Sharing one budget across apps, relay policy, admission, abuse, store fairness |
| 2 | [2-wire-encoding.md](2-wire-encoding.md) | Byte map of every frame, header/ID/signature/text compression, escaping, framing |
| 3 | [3-reconciliation-data-model.md](3-reconciliation-data-model.md) | Message classes, per-app sync, store pressure, CRDT compaction |
| 4 | [4-prior-art-extensibility.md](4-prior-art-extensibility.md) | ChatThrottleLib, MSP, Meshtastic, Nostr, BGP, Bitcoin; versioning and forward compatibility |
| 5 | [5-traffic-model.md](5-traffic-model.md) | Measured traffic decomposition, per-field bytes, K-app projection, sensitivity |

Tags used below: **(measured)** sim or benchmark run, command in the cited report; **(code)** read from source;
**(cited)** external source, URL in the cited report; **(inference)** arithmetic or judgement.

---

## 0. The short version

1. **The number of apps is not what limits AzNet. The realm-wide rate of globally replicated content is.**
   Every stored item reaches every client, so per-client cost ≈ 11 B/s of fixed control traffic plus about
   50–115 B per realm item (measured, report 5 §4). Each app adds traffic in proportion to what it publishes.
   The whole realm, for all apps together, has room for roughly **0.5–0.7 globally replicated items/s**
   (about 46–78 B/s of new content on the wire). Today's single app (Scrolls) at the gate workload already
   uses about 0.49 items/s (reports 1, 3, 5 agree within their methods).
2. **The gate's flat-with-adoption result comes from fixed content.** The gate publishes the same 440 items per
   900 s at every adoption rung (code: `test/sim/lib/world.js`). If each player publishes at a steady rate,
   realm content, and with it per-client cost, grows **linearly with adoption**. This is the failure the
   go/no-go is meant to catch ("works at launch, fails in 3 months"), and the current scenarios don't exercise it.
3. **Timely delivery is already marginal at the gate, and the gate can't see it.** Measured at K = 1
   (100% adoption, 900 s), 79–96% of votes reach 90% of online clients. With twice the content (K = 2) that falls to
   31–33%, while every scored budget still passes. H5 stays near 100% because it skips any client that is still
   reconciling (report 5 §4.1). The message buckets (0.19 msg/s per class) and the whisper-target cap are already
   pinned at p99. So extra content shows up first as latency and missed delivery, not as a budget failure.
4. **Several latent bugs will show up with a second app or a full store, before any optimization matters**
   (§2; all 11 claims re-checked, none refuted, two proven by experiment). These include:
   * the shared 1,500-item store fills in about an hour, not 14 days, and a full store re-indexes on every accept
     while peers evict different subsets;
   * nothing limits publish *rate*;
   * the queue sends a *stale* vote version when a newer one is queued behind it;
   * two votes with the same timestamp leave peers with one digest and opposite scores, permanently;
   * every parser is strict, so a protocol change splits the network;
   * BNET, which carries about 60% of traffic, has no message-rate bucket.
5. **So the proposal is mostly governance and data model, not bit-shaving.**
   - **The biggest lever:** keep high-rate or per-player data out of global replication. That means scope classes
     (guild, group, friends, realm) and an ephemeral class. The fraction of content each client must carry is the
     only lever on the per-app slope (report 5 §5).
   - **The second:** govern the realm-wide content rate with receive-side quotas and a fair scheduler.
   - **The third:** make the protocol extensible before launch, so these changes can ship without a hard fork.
   - **Bit-level work gives a one-time 20–27% reduction** in charged bytes (report 2). That's worth having, but
     it doesn't change how cost scales.

---

## 1. Today's protocol, in numbers

### 1.1 Where the bytes go (measured, abstract engine, 20,000 players, 100% adoption, 900 s, seeds 1–3; report 5 §2)

| Frame kind | Payload B/s | +40 B/msg charge | Charged B/s | Share of charged |
|---|---|---|---|---|
| B beacons | 4.1 | 1.9 | 6.0 | 14% |
| S Bloom summaries | 5.5 | 1.4 | 6.9 | 16% |
| P posts | 7.8 | 1.8 | 9.6 | 22% |
| R replies | 5.1 | 1.2 | 6.2 | 14% |
| V votes | 11.9 | 2.7 | 14.5 | 33% |
| M framing, W pulls | 0.6 | 0.1 | 0.7 | 2% |
| **Total** | **35.0** | **9.0** | **44.0** | |

* Content is 67% of payload and control 31%. Control traffic is **flat in K** (11.4–11.7 B/s from K = 1 to 20).
  The idle cost with no content is 1.8 B/s.
* **By channel:** BNET carries 61% of bytes and 60% of messages; WHISPER 33%; guild, party and raid broadcast only
  6–8%. Cheap broadcast is almost unused. Most traffic goes over unicast links between guilds.
* **Heaviest 5% of clients (bridges):** 78 B/s, of which 58 B/s is on BNET at 0.34 BNET msg/s (mean 0.137, p99
  0.405). BNET has no message bucket (§2, item 7).

### 1.2 Bytes per item (code + measured; reports 2 §1 and 5 §3)

| Item | Wire bytes | Charged | Notes |
|---|---|---|---|
| Vote `E V` | 98–106 | 138–146 | 56% is crypto (pub 24 + sig 32 + escapes); author name 12–18; payload 13. Only **2 votes fit per M frame**. |
| Reply `E R` | 155–160 | 195–200 | Fixed envelope header ≈ 74 B + author name. |
| Post `E P` | 203–239 | 243–279 | Single frame up to ≈ 195 characters of text; longer posts chunk into 215 B slices (41% of sim posts; 1.54 msgs/post). |
| Beacon `B` | 76–84 | 116–124 | Identity (kid + pub) is 38%, the 8-bucket sketch 29%. `kid` is redundant (§2, item 9). |
| Summary `S` | 154 (unicast), 165 (GUILD) | 194–205 | The Bloom filter is 83%. |

* `PackText` keeps 90% of the text bytes. The `XOR 0x80` binary escape costs 1.2%, which is near-optimal, since
  only NUL is forbidden in addon messages (cited, report 2).

### 1.3 Which limit binds first (K = 1, 100% adoption; report 5 §2.5)

| Limit | Now | Budget | Headroom |
|---|---|---|---|
| R5 whispers/s p99 | 0.233 | 0.25 | none: pinned at the client's 0.24 ceiling |
| R6 whisper targets/min p99 | 5 | 6 | none: pinned at the client cap |
| R1 broadcast msg/s p99 | 0.20 | 0.25 | small (0.217 at K ≥ 2) |
| R4 mean payload B/s | 35 | 50 | 43%, the first *scored* budget to fail |
| Byte bucket p99 incl. charge | 105 | 140 | ≈ 25% |
| Store `MAX_ENVS` | fills in ≈ 51–72 min | 14-day TTL | retention is ≈ 1–3.6 h, not 14 days |

### 1.4 How many apps fit (report 5 §4, reports 1 and 3)

Measured with the gate's content multiplied K-fold, 100% adoption:

| K | Mean payload B/s | Votes reaching 90% of online (900 s) | Cold joiners reaching 95% of store | H5 as gated |
|---|---|---|---|---|
| 1 | 35–38 | 79–96% | 51% | pass |
| 2 | 44 | 31–33% | 31% | pass |
| 4 | **50.2 (R4 fails)** | 4.5% | — | pass |
| 5 (1,800 s run) | 45 | 5.6% | 6.5% | **fail** |

Projected for app *profiles* whose content scales with adopters (inference, report 5 §4.2–4.4). The table shows how
many apps of each profile fit before R4 breaks:

| Profile, per online adopter | 100% adoption | 10% adoption |
|---|---|---|
| A: Scrolls-like social, 0.126 items/h | 1.0–1.7 apps | 10–18 apps |
| B: presence/LFG heartbeat, 1/min, relayed globally | **0.003** (180–310× over) | 0.03 |
| C: status register, 2 updates/h | 0.07–0.12 | 0.75–1.25 |
| D: 1.2 KB blob, 1 per 48 h | 0.6–1.1 | 7–11 |

**Reading this:** at full adoption the realm can afford roughly one Scrolls-sized social app replicated to
everyone. Any app with periodic per-player traffic cannot be relayed globally at all. The same presence app
sent as a direct, unrelayed guild broadcast costs the sender ≈ 1.3–1.8 B/s, about 9% of its broadcast message class
(reports 3, 5).

---

## 2. Fix before adding apps: latent issues found in the code

These are correctness and robustness problems rather than optimizations. Each one gets worse with every new app.
The verification column is an independent re-read of the code by a separate agent, and §7 holds its full
results.

| # | Issue | Why it matters with more apps | Source | Verified |
|---|---|---|---|---|
| 1 | **No publish-rate limit; vote replacements skip storage quotas.** The quota block runs only `if not existing` (`Store.lua:1057`), and `A.Vote` has no rate limit (`Sync.lua:2156`). Only the 140 B/s byte bucket, per-slot queue coalescing and the 300 s skew bound limit a `Vote()` loop. | One buggy client adds ≈ 19–29 B/s to *every* client in the realm (R4 35 → 54–64). | R1 | **Confirmed** |
| 2 | **A stale vote is sent:** `Wire.Enqueue` keeps the *old* entry on a dedup-key match (`Wire.lua:242`); the key is the vote slot id. **Proven by experiment:** in combat `Vote(+1)` then `Vote(-1)` put only +1 on the wire, and the peer scored +1 while the author had −1. Separately, an older version arriving can cancel a *newer* LOW relay or serve entry (`CancelEcho`, `Wire.lua:257`) or a pending guild relay (`Sync.lua:1622`), because ids carry no ts. | Peers end up with the wrong vote state, and relays waste sends. | R1 | **Partly:** the stale send is confirmed; `CancelEcho` never touches our own HIGH-queued vote, only relays |
| 3 | **Strict priority:** all four publish calls go out `PRI_HIGH`, and `Flush` serves HIGH → NORMAL → LOW. If the next entry doesn't fit the byte bucket, nothing lower goes (`Wire.lua:422–484`). LOW entries expire after 60–90 s, NORMAL entries (beacons included) never do, and queue entries carry no app tag. | An app burst starves anti-entropy; nothing can be attributed or shared out per app. | R1 | **Confirmed** |
| 4 | **The full store breaks:** every accept over the cap runs `GarbageCollect()` (`Store.lua:1167`), which rebuilds the index and re-hashes every item (`Store.lua:703–721`). Eviction leaves exactly 1,500, so the next accept does it again. Retention is ranked by *local* mutes, trust and score (`Store.lua:781–787`), and evictions are not negative-cached, so re-offered items churn. | The store fills in ≈ 1 h at today's rate. Peers then keep different subsets, re-offer each other's evictions, and never reach the same digest (≈ 5–20 B/s per divergent peer). | R3, R1 | **Confirmed** |
| 5 | **Votes and deletes carry no app.** The app is derived from the target, with `"__unscoped__"` as fallback (`Store.lua:772–779`). A delete removes its target's body, so every applied delete, and every vote on a deleted post, ends up unscoped. | Breaks per-app fairness, per-app digests and per-app quotas. | R3 | **Confirmed** |
| 6 | **Every parser is strict:** the anchored B pattern drops a beacon with any extra field (`Sync.lua:1316`). E kinds other than `[PRVD]` are rejected (`Wire.lua:193`). A post with an extra body field is rejected and negative-cached for 3,600 s (`Store.lua:483, 1041`). The beacon version `verS` is parsed and never used. | Any wire change is a hard fork. Mixed versions never reach the same digest again and keep re-syncing on every beacon ("version-skew sync storm"). Untested: every sim node runs one version. | R4 | **Confirmed** |
| 7 | **BNET has no message bucket:** `msgBudgetOk` and `spendMsgBudget` return early for BNET (`Wire.lua:337, 352`). Only the byte bucket and a 6-per-`Flush` cap apply. `C_BattleNet.SendGameData` does return throttle codes (cited). | BNET carries ≈ 60% of traffic; bridges send ≈ 0.4 BNET msg/s at p99. If Forever throttles BNet per message, the busiest links fail first. | R4, R5 | **Confirmed** |
| 8 | **Inbound shield:** 8,000 B per 10 s per sender (`Wire.lua:41`). It is a *fixed* window despite the "sliding" comment, so ≈ 16 KB can land across a window boundary. The 64-entry `deferredIn` is one global FIFO. Lockdown exit just drains and sends at once, with no jitter (`Sync.lua:2385`). | One flooder can crowd out honest frames; a 40-player encounter end sends ≈ 120 frames in 1 s. | R1 | **Confirmed** |
| 9 | **Beacon `kid` is redundant:** it can be derived from `pub`, as E frames already do (`Wire.lua:199`). It is *not* checked: a mismatch only skips `PinDirectKey`, and the claimed kid is still stored by `TouchPeer` and feeds peer trust ranking (`Sync.lua:489`). | 7 B per beacon to save, and a small integrity gap to close by deriving the kid. | R2 | **Partly:** redundant, but not checked as R2 assumed |
| 10 | **Item identity in the digest is `(id, ts)`** (`Store.lua:145`), and an equal ts is treated as a duplicate. For votes the id covers only `target:author:kid`. **Proven by experiment:** V(+1) and V(−1) with the same ts given to two peers left both with digest `77c635124378b6eb` and scores +1 and −1, permanently. For P/R/D the id hashes the body, so only `pow`/`sig` can differ. | **A real convergence bug for votes:** an author (or a bug) can split the realm's view of a vote, and anti-entropy reports it as converged. Fix by breaking ts ties deterministically (e.g. by value or sig hash) and putting the value in the digest key. | R2 | **Partly:** true for votes only |
| 11 | **Harness blind spots:** the *abstract* engine does not model GC (`engine-abstract.js:27, 2103`); the real-Lua engine runs Store.lua and does. H5 drops slots with an S summary in the last `min(100, 0.22·D)` s, plus combat, recently-joined (< 300 s), small-instance and join-bound slots (`metrics.js:973–989`). | The two failures most likely with more apps (full stores, slow delivery) are not measured on the fast engine, and H5 can't see slow delivery. | R3, R5 | **Confirmed** |

**Field checks only the game can answer:**
* The BNet game-data frame limit (4,078 B is documented for retail; ChatThrottleLib still caps it at 255) and its
  throttle on Forever 1.60.1.
* The per-prefix 10-message burst refill rate on Forever (the burst is verified; the 1/s refill is not).
* How AzNet coexists with ChatThrottleLib, which counts AzNet's sends against boss mods and meters.
* Since 1.60.1, trial and Veteran accounts can receive addon messages but not send them. They never relay, so
  fewer clients relay than adoption suggests; this should be a sim parameter.

---

## 3. The proposals

Each proposal lists the mechanism, the scenarios it helps, its wins (with numbers), its losses, and what it
depends on. They are grouped by lever, roughly in order of value per unit of risk. The researcher IDs (R1–R5) point
to the full arithmetic.

**The scenarios used throughout:**
* **Idle-many:** many apps installed, little traffic.
* **Noisy:** one chatty or buggy app.
* **Ephemeral:** presence or LFG-style traffic.
* **Niche:** an app used by 1–10% of adopters.
* **High-adopt:** 100% adoption with per-player content rates.
* **Cold join:** a new or returning player with a backlog.
* **Bridge:** heavy cross-guild relays.
* **Raid:** encounter-end bursts.
* **Mixed-ver:** two AzNet versions online at once.

### Lever A: governing the realm-wide content rate

**A1. Receive-side quotas plus vote coalescing** (R1 M8 + M5)
* **Mechanism:**
  * Every peer applies the same per-(key, app) limits per UTC day, decided by the *signed* timestamp so all peers
    keep the same set. For example, 24 P+R per app per day (48 total) and 200 vote slots per day.
  * Relays forward only the latest version of a vote slot within a 30 s window.
  * Fix §2 items 1 and 2 at the same time.
* **Helps:** noisy (strongly), high-adopt, bridge.
* **Wins:**
  * A buggy voter drops from 19–29 B/s to ≤ 0.8 B/s per client (24–36×).
  * Gives a realm-wide budget that can actually be enforced, since local limits only stop *honest* bugs (any addon
    can call `SendAddonMessage` on `AzNet1`).
* **Losses:**
  * Up to 30 s extra latency for *changed* votes.
  * Peers on different rule versions disagree until all upgrade, which needs a rule version (C3).
  * Quotas cap heavy legitimate users.
* **Depends on:** item 5 in §2 (app on votes and deletes) for per-app limits.

**A2. A hierarchical scheduler in `Wire.Flush`** (R1 M1–M3, R4 ChatThrottleLib lesson)
* **Mechanism:**
  * Core control frames get a strict-priority lane, rate-capped, with ≥ 1/3 of message tokens and ≥ 30% of bytes,
    capped at 70%.
  * Below it, deficit round robin across apps. Each frame is charged `max(bytes/140, msgs/0.19)` "frame-seconds",
    and unused share is lent to busy apps.
  * Relayed items are charged to their own app. All non-installed apps share one pool, so inventing slugs gains
    nothing.
  * Each app gets a small "send first" allowance.
* **Helps:** noisy, bridge (strongly), idle-many, raid.
* **Wins:**
  * Core sync keeps ≥ 0.063 msg/s per class under any app load (0 today).
  * A flooder gets ≤ 4–10% of a first-hop relay.
  * A lone active app still gets 100%, not a fixed 1/N.
* **Losses:**
  * About 150 lines of Lua, and no wire bytes.
  * A legitimate burst past the allowance waits 30–90 s.
* **Depends on:** app tags on queue entries (§2 item 3).

**A3. SDK budget feedback and admission control** (R1 M6, R4)
* **Mechanism:**
  * `app.Budget()` returns share, queue depth, ETA, quota left and history horizon. A `"budget"`/`"congested"`
    event signals congestion.
  * A per-app queue cap (≈ 8 entries / 1.2 KB) makes further publishes return `(nil, "busy", eta)`.
  * `EstimateCost()` and an optional `ttl` round out the API.
* **Helps:** noisy, raid, cold join.
* **Wins:** A 100-vote burst no longer blocks the queue for ≈ 260 s; well-behaved apps can adapt.
* **Losses:**
  * More frozen API surface.
  * Every app must handle `"busy"`.
* **Depends on:** A2.

**A4. Inbound fairness** (R1 M10)
* **Mechanism:**
  * Lower the shield to ≈ 2,500 B per 10 s.
  * Allow at most 8 deferred entries per sender.
  * Wait a random 0–8 s before sending after combat or an encounter ends.
* **Helps:** raid (strongly), noisy, Sybil, bridge.
* **Wins:**
  * Accepted inbound traffic from a rogue sender falls 3.2×.
  * One flooder holds ≤ 12.5% of the buffer.
  * A 40-player encounter-end burst falls from ≈ 120 frames in 1 s to ≈ 15 frames/s.
* **Losses:** ≈ 4 s average extra delay after combat.

**A5. Store fairness: authors first, then apps; deterministic eviction** (R1 M11, R3 #1)
* **Mechanism:**
  * Use the incremental `indexRemove` instead of a full rebuild, and collect down to 95%.
  * Rank retention on *content only* (not local trust), and add a per-partition floor watermark.
  * Make GC max-min fair across authors before apps.
* **Helps:** niche (strongly), noisy, Sybil (strongly), cold join, high-adopt.
* **Wins:**
  * 75–225 ms → 1–3 ms per accept on a full store.
  * Removes the 5–20 B/s per divergent peer.
  * A slug-splitting author's share falls from ≈ 16% to < 2%.
  * Light apps keep ≈ 50× longer history than a heavy neighbour.
* **Losses:**
  * Local trust no longer extends retention; that needs a pin or cache tier.
  * One extra sort pass, only when the store is full.
* **This is a prerequisite:** without it every other gain is lost ≈ 1 h after stores fill.

### Lever B: scope and message classes (the only lever on the per-app slope)

**B1. A storage class and a scope on every item** (R3 #2/#4, R1 M4, R4 Nostr and Meshtastic lessons)
* **Mechanism:** one generic envelope with a 1-byte class + scope header, which nodes can handle without the app
  installed (like Nostr kind ranges or Meshtastic port numbers).

  | Class | Stored? | Reconciled? | Semantics |
  |---|---|---|---|
  | Ephemeral | no | no | Hop-limited, never relayed globally. Can be unsigned on server-authenticated direct channels (saves ≈ 70 B). |
  | Register | yes (one slot per key) | yes | Replace in place, leased (TTL), latest-value. MSP-style per-key versions, so an unchanged value costs a comparison, not a resend. |
  | Log | yes | per-author sequence | Append with checkpoints. |
  | Counter | yes | yes | A family of per-writer registers (what votes already are). |
  | Blob | manifest only | manifest only | Content-addressed chunks pulled into a cache tier outside the digest. |

  | Scope | Who carries it |
  |---|---|
  | Group | Party or raid |
  | Guild | The guild |
  | Friends | One hop over friends / BNet |
  | Realm | Everyone, today's behaviour |

  The key split is a **replica** set (in the digest, reconciled) versus a **cache** (pulled on demand, outside the
  digest). Today everything stored is digested.
* **Helps:** ephemeral (strongly), high-adopt (strongly), raid (strongly), bridge (strongly), cold join.
* **Wins (inference):**

  | Case | Global replication | Scoped |
  |---|---|---|
  | Presence every 60 s | ≈ 11.8 KB/s per client (impossible) | 1.3 B/s as a guild ephemeral broadcast, or ≈ 0.4 B/s packed into the beacon |
  | Raid loot app (100 raids × 300 items / 3 h) | ≈ 200 B/s per client | ≈ 0 for non-raiders, ≈ 4 B/s for raiders |
  | Daily profile register | 0.116 items/s, 6.7× the store | ≤ 200 slots, ≈ 0 B/s |

  Carry fraction `f` sets the slope: charged ≈ 13.2 + 31·f B/s, so capacity grows ×1/f (report 5 §5).
* **Losses:**
  * A new wire kind, which needs C1–C3 first.
  * Scoped data is invisible outside its scope; there is no global view of guild state.
  * Pulled cache data adds 5–30 s of latency.
  * Apps must choose a class, which is an SDK and design burden.
* **Depends on:** C1, C2, A5.

**B2. Keep relaying every app (relay-all) for realm-scope data, with foreign apps bounded; don't move to
installer-only meshes** (R1 M12, R4 SSB/Briar lesson)
* **Why:**
  * AzNet can't choose its neighbours (guild, party, friends and BNet are given), so topic-connected overlays don't
    apply.
  * A guild-cluster branching estimate puts fragmentation under installer-only relay at an effective app adoption
    of ≈ 4–7%. An app at 3% would collapse to guild-local reach.
  * Carrying a niche app costs others ≈ 72 B × its item rate (≈ 0.6 B/s for 30 items/h).
* **Helps:** niche (strongly).
* **Losses:**
  * Bridges carry a bounded foreign load.
  * A shorter retention for foreign apps needs per-app digests (D1).
* **How it reconciles with B1:** the realm can't afford "everyone relays everything at any rate". The answer is
  scope (B1) plus quotas (A1), not an install-based relay policy.

**B3. Hybrid vote ledgers** (R3 #6; R2 rates it as the only signature amortisation that pays)
* **Mechanism:** live single votes as today. When a voter holds ≥ 10 votes, one signed per-voter envelope with up to
  ≈ 10 `(6 B target, value)` pairs supersedes them.
* **Helps:** high-adopt, cold join, idle-many (store).
* **Wins:**
  * ≈ 120 → 20 B per vote, 10–12 votes per message.
  * 5–50× fewer vote slots over days.
  * ≈ 40% fewer bytes for a cold joiner's items.
  * Votes are 33% of charged bytes today.
* **Losses:**
  * A ledger replace re-sends all its pairs.
  * More complicated superseding.
  * Sybil caps, mutes and verifiability are kept. Relay-aggregated counts are rejected because they break them.

### Lever C: extensibility, so the rest can ship without a hard fork

**C1. Must-ignore parsing everywhere** (R4 #1; fixes §2 item 6)
* **Mechanism:**
  * Accept and *keep* unknown trailing fields in B, S, W and E frames and in item bodies.
  * Never negative-cache an item for having extra fields.
  * Read the beacon version without rejecting on it.
* **Helps:** mixed-ver (strongly), and every later item.
* **Wins:** removes the version-skew sync storm, and future additions become non-breaking.
* **Losses:**
  * 0 bytes.
  * A small risk of unknown-field smuggling, handled by size caps and signature coverage.
* **Timing:** **must ship before launch.** Afterwards, old clients in the wild stay strict forever.

**C2. Kind codes that carry a storage class, and opaque relaying** (R4 #2, R3 #2)
* **Mechanism:** relays validate generically (signature, PoW, size, timestamp, quotas) and store or relay unknown
  kinds by their class (B1).
* **Helps:** idle-many, niche, mixed-ver.
* **Wins:**
  * New apps and message types appear with no protocol change.
  * Digests stay equal across versions.
* **Losses:**
  * Generic validation must be strict on everything it *can* check.
  * Malformed items forwarded by a relay must be dropped without penalising that relay (the BGP RFC 7606 lesson).

**C3. A real version and feature bits in the beacon; keep the `AzNet1` prefix forever** (R4 #3/#4)
* **Mechanism:**
  * Feature bits are negotiated per link (BIP 155 style), never as a realm-wide switch.
  * GREASE the beacon only (random reserved values so intolerant parsers fail early), never signed stored items.
  * Add conformance frames and a mixed-version sim scenario.
* **Wins:** per-link upgrades, for example larger BNET frames (E1) only where both ends support them.
* **Losses:** 2–5 B per beacon (< 1 B/s per client).

**C4. A compact app tag** (R4 #8, R2, R3 #3)
* **Mechanism:** a 1-byte static table with a literal escape, or a 12-bit hash beyond ≈ 8 apps (a 1-byte hash gives
  a 37% collision chance at 16 apps).
* **Wins:** −5 to −14 B per post or reply.
* **Losses:**
  * +1–3 B on votes and deletes, which need an app anyway (§2 item 5).
  * The table needs governance.

### Lever D: reconciliation with many apps

**D1. Per-(scope, app) partitions of the additive digest** (R3 #3)
* **Mechanism:**
  * The global digest is the sum of the partitions, so the store pays nothing extra.
  * Beacons carry a 3 B fingerprint for each carried app, not a full digest + sketch per app.
* **Helps:** idle-many, noisy, niche.
* **Wins:**
  * Exact equality on any subset a peer carries.
  * A chatty app can't push a quiet app into Bloom fallback.
  * 5 apps cost 1.13 B/s, against 1.00 today and 2.33 B/s for full per-app sketches (which can't grow past 5).
* **Losses:**
  * +15–24 B per beacon.
  * +1 round trip to locate the differing partition.

**D2. A time × app range-fingerprint tree for catch-up** (R3 #5; phase-3 change 5 plus an app level)
* **Helps:** cold join (strongly), returning players.
* **Wins:**
  * Cold-join control traffic falls from ≈ 6.4 KB (16 Bloom shards × 2 directions) to ≈ 0.4 KB.
  * Newest-first delivery.
  * With interest-ordered catch-up (R1 M13: a 2–4 B "installed apps" hint), useful catch-up falls from 17–50 min
    to ≈ 4–17 min.
* **Losses:**
  * ≈ 40–80 numbers of state per partition.
  * Items still dominate: ≈ 270 KB for a full 1,500-item store.

**D3. Rateless-IBLT prefix instead of the 8-bucket sketch** (R3 #8)
* **Wins:**
  * 1.35–1.72 symbols per difference (cited, Yang et al. 2024), ≈ 15–19 B per difference.
  * Two-way decode of 9–50 differences in 1–2 frames, and one guild broadcast serves every listener.
* **Losses:**
  * A new beacon layout.
  * Small-difference failure rates are not quantified in the paper.
* **Do this later**, after D1/D2 and only if the sim shows the sketch binds.

**D4. An expiry hint on delete tombstones** (R3 #9)
* Put `target.ts` in the delete body, which frees slots up to 13 days earlier.
* **Cost:** a few bytes per delete.

### Lever E: bit-level wire work (a one-time ≈ 20–27% gain)

> **Superseded by the dedicated density pass:** [density/0-wire-density-spec.md](density/0-wire-density-spec.md)
> measured these ideas on a 469k-frame real-Lua corpus and integrated them into one v2 format. The result is −29%
> to −33% charged bytes and −14% to −16% messages (sim), about 85% of the information floor. It corrects E1, E2,
> E6 and E7 below.

**Measured or estimated by R2 against the byte map in §1.2.** Per-client effect at 100% adoption is noted where
it was estimated.

| # | Change | Helps | Win | Loss | Needs |
|---|---|---|---|---|---|
| E1 | **Larger BNET frames** (up to ≈ 560 B, under the 600 B burst) | bridge, cold join | −32% messages and −8% charged bytes per post on BNET, which carries 61% of traffic | none if Forever allows it; per-link via C3 | **in-game check** of the BNet limit and throttle on Forever |
| E2 | **Last chunk rides in an M frame; drop the beacon `kid`** | posts, idle | up to −1 msg per chunked post (41% of posts); −7 B per beacon | none; compatible with today's framing | — |
| E3 | **Static Huffman over the signed `bodyWire`** (lossless transcoding; signatures unchanged) | posts, replies, blobs | text at 52–57% of raw, against `PackText` 90%, deflate 75%, Brotli 68% (measured); −25% charged bytes and −22% messages per post (−17% / −16% pessimistic) | 0.15 ms per 880 B (measured, table-driven); a table that must be trained on **real** posts and versioned | real-post corpus; C3 feature bit |
| E4 | **Compact binary v2 header:** one kind/flags byte, raw ts/pow/IDs, no tabs, 1 B M lengths, 4 B C header (246 B slices), app and board tables, the author left out when it equals the server-authenticated first-hop sender (never on BNET), back-referenced author and pub within one M frame | small items, votes, many-app small payloads | vote 101 → 85 B (header), → 70 B (author omitted, 3 per msg), → 45 B (back-referenced, 5–6 per msg); posts and replies −10–20 B; a 20 B app item −30% charged | a protocol wave (frame tags are frozen in Wave 0/1); harder to debug | C1–C3 |
| E5 | **Compact beacon:** fixed layout, `pub` sent only every 4th beacon | idle-many | idle beacons −16% to −31% charged | first contact waits for a full beacon | C3 |
| E6 | **Short Schnorr (64-bit challenge)** | every envelope | −8 B per envelope; verify ≈ 14–35% cheaper | security rests on the Neven–Smart–Warinschi conjecture (its proof is disputed). The real floor stays the 189-bit field discrete log the threat model already accepts. Changes the signed form. | a signing-version wave |
| E7 | **Key-recovering `(R, s)` signature** (drop the 24 B pub) | every envelope | net −16 B per envelope | every duplicate needs an `(R, s)` cache or costs a full exponentiation; prototype only if bytes per item still bind after E1–E6 | — |

**Combined:** E2–E5 give ≈ −18% to −25% charged bytes and −15% to −20% messages; adding E6 gives −20% to −27%.
Mean payload goes from 35 B/s to ≈ 27–29 B/s, and headroom to the 50 B/s budget from 1.43× to ≈ 1.8×.
**This is a constant factor.** It's worth about one extra Scrolls-sized app at full adoption. It does not change any
scaling exponent.

---

## 4. Which proposal helps which scenario

✔✔ = large effect, ✔ = helps, · = neutral, ✗ = costs something in that scenario.

| | Idle-many | Noisy | Ephemeral | Niche | High-adopt | Cold join | Bridge | Raid | Mixed-ver |
|---|---|---|---|---|---|---|---|---|---|
| A1 receive quotas + coalescing | · | ✔✔ | ✔ | · | ✔ | · | ✔ | · | ✗ until upgraded |
| A2 hierarchical scheduler | ✔ | ✔✔ | ✔ | ✔ | ✔ | ✔ | ✔✔ | ✔ | · |
| A3 SDK budget feedback | · | ✔✔ | ✔ | · | ✔ | ✔ | · | ✔ | · |
| A4 inbound fairness, jitter | · | ✔ | · | · | · | · | ✔ | ✔✔ | · |
| A5 correct, fair, deterministic GC | ✔ | ✔ | · | ✔✔ | ✔✔ | ✔ | · | · | ✔ |
| B1 class + scope | ✔ | ✔ | ✔✔ | · | ✔✔ | ✔ | ✔✔ | ✔✔ | needs C1 |
| B2 relay-all for realm scope | · | ✗ bounded | · | ✔✔ | · | · | ✗ bounded | · | · |
| B3 vote ledgers | ✔ | · | · | · | ✔ | ✔✔ | ✔ | · | · |
| C1 must-ignore parsing | · | · | · | · | · | · | · | · | ✔✔ |
| C2 class kinds, opaque relay | ✔✔ | · | ✔ | ✔ | · | · | · | · | ✔✔ |
| C3 version, feature bits | · | · | · | · | · | · | ✔ | · | ✔✔ |
| D1 per-app digest partitions | ✔✔ | ✔ | · | ✔ | · | ✔ | · | · | ✔ |
| D2 range tree catch-up | · | · | · | ✔ | · | ✔✔ | ✔ | · | · |
| E1 big BNET frames | · | · | · | · | ✔ | ✔ | ✔✔ | · | per link |
| E3 Huffman text | · | · | · | · | ✔ | ✔ | ✔ | · | needs C3 |
| E4 v2 header | ✔ | · | ✔ | · | ✔ | ✔ | ✔ | · | needs C1–C3 |

---

## 5. Rejected, and why

| Option | Reason |
|---|---|
| A prefix per app or per version | The server throttle is per prefix but the launch budgets are per client; the wiki warns heavy sending across prefixes can disconnect (R1, R4). |
| Subscribe-only (installer-only) replication as the default | Niche apps fragment below ≈ 4–7% effective adoption (R1, R4). |
| A full digest + sketch per app in the beacon, or one beacon per app | 240 B beacons that can't grow past 5 apps; 5× the messages (R3). |
| Relay-aggregated vote counts; causal-stability GC | Break Sybil caps, mutes and verifiability; impossible with open, churning membership (R3). |
| Merkle Search Trees, Prolly trees | Their log-depth round trips don't pay at ≤ 1,500 items (R3). |
| Short key references across messages; ROHC-style cross-message contexts | Bring back the phase-3 parked-envelope stalls; lossy, unordered channels with churning listeners (R2). |
| CBOR, protobuf, Cap'n Proto, FlatBuffers | Each adds bytes over a fixed layout (R2). |
| Batch verification, Schnorr half-aggregation, Merkle-amortised signatures | Save no bytes with a 24 B `R`; a Merkle path for 8 items is 27 B, more than a short signature (R2). |
| A 128-bit elliptic curve | ≈ 8× the CPU; breaks the 2 ms/frame budget (R2). |
| Shorter envelope IDs | 72 bits already lets an author grind collisions (§2 item 10). Encode raw, don't truncate (R2). |
| basE91, base-122, yEnc | All cost more than `XOR 0x80`, since only NUL is forbidden (R2). |
| GREASE in signed stored items | Pollutes the store and digests forever (R4). |
| Global replication of anything whose rate grows with player count | §1.4, profile B (R3, R5). |

---

## 6. Suggested order

The user's rule applies throughout: every change is its own commit and is judged against the harness.

**Step 0: make the harness able to see the problem** (no protocol change). Today's gate cannot fail on the
risks above, so do this first.
1. Model `MAX_ENVS`, GC, TTL and eviction in both engines (§2 item 11).
2. Make content scale with adopters (per-adopter write rates) in at least one ladder, so S8 tests what launch
   viability actually depends on.
3. Add **timely-delivery** metrics that score every client:
   * the share of items reaching 90% of online clients within T;
   * cold-join time to 95%.

   Keep H5 as the steady-state check.
4. Add multi-app scenarios:
   * `multiapp-noisy` (pass if the mean stays within +1 B/s of baseline);
   * `multiapp-niche` (an app at 3% and 10%, per-app C1);
   * `multiapp-raidnight`;
   * `multiapp-sybil-slugs`;
   * `multiapp-store-full` (run past 1,500 items);
   * `mixed-version` (two parsers online).
5. Model trial/Veteran receive-only clients and a BNET message throttle as parameters.

**Step 1: pre-launch, cheap, no wire break.**
* C1 must-ignore parsing.
* §2 item 2 (stale vote), item 7 (BNET message bucket) and item 10 (vote ts tie-break; value in the digest key).
* A5 correct GC.
* E2 (last chunk in M, drop `kid`).
* A4 inbound fairness and jitter.
* A2 scheduler and A1 local publish-rate limits. The *receive-side* half of A1 needs C3's rule version.

**Step 2: one protocol wave, bundled** so the network forks once at most, and only before old clients exist:
* C2 class kinds and C3 version/feature bits.
* B1 class + scope header.
* C4 app tag, and app on votes and deletes.
* E4 v2 header.
* D1 digest partitions.
* A3 SDK budget API.

**Step 3: measured follow-ups, each behind a feature bit:**
* E1 big BNET frames, after the in-game check.
* E3 Huffman, after a real-post corpus exists.
* D2 range-tree catch-up.
* B3 vote ledgers.
* E5 compact beacon.
* E6 short Schnorr.
* D3 rateless IBLT, only if the sketch binds.

**What to expect (inference):**
* **Steps 1–2** make a buggy or chatty app harmless and let ephemeral and scoped apps cost almost nothing globally.
* **Step 3** buys a further ≈ 1.8× on realm-scope content.
* **The limit that remains** is the realm-scope content budget, ≈ 0.5–0.7 items/s for all apps together, maybe
  ≈ 1.0–1.3 after Step 3. A3 should make that budget explicit to app authors.

---

## 7. Verification of the code-level claims

An independent agent re-read the cited code for every §2 claim and tried to refute each one. It ran two experiments
on the repo's own mesh harness (script outside the repo). It changed no repo files.

* **Confirmed (7):** items 1, 3, 4, 5, 6, 7, 8 and 11. Item 11 is narrowed: only the *abstract* engine lacks GC.
* **Partly (3):**
  * **Item 2:** the stale vote send is proven by experiment. The part about `CancelEcho` dropping our own vote is
    wrong; it can only drop newer *relayed* versions.
  * **Item 9:** `kid` is redundant but not checked, which is a small integrity gap.
  * **Item 10:** true for votes only, and proven by experiment: two peers hold the same digest and opposite vote
    scores, permanently.
* **Refuted:** none.

**Changes to the proposal from verification:**
* Item 10 moves from a hardening note to a **Step 1 bug fix**: deterministic ts tie-break for votes, and the vote
  value in the digest key.
* Item 2's fix in Step 1 is "a newer queued version replaces the old payload; relay cancels compare ts".
* Item 9's fix is "derive kid from pub" (saves 7 B and closes the gap).
