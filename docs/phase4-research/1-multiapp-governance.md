# Phase 4 research 1: multi-app governance and fairness on a shared, scarce channel

> **Status (2026-11-30):** research note, no code changed. Written against the shipped Phase 3 protocol
> (`859b35f`, [phase3-status.md](../phase3-status.md)). It builds on [phase3-research.md](../phase3-research.md)
> (the "survey") and does not repeat its gossip and reconciliation bibliography.
>
> **Scope:** how one fixed per-client budget is split among N apps; whether clients should relay apps they don't
> have installed; admission control and back-pressure in the SDK; abuse by buggy or malicious apps; and store
> fairness. Bit-level encoding (teammate 2), per-app reconciliation, message classes and CRDT compaction
> (teammate 3), prior art in WoW comm libraries and versioning (teammate 4), and the full traffic model
> (teammate 5) are covered elsewhere. Overlaps are flagged where they come up.
>
> **Notation:** **(cited)** means the claim comes from a referenced source [n]. **(inference)** means it is my own
> arithmetic or reasoning from the cited numbers and the code. **(code)** means it was read directly from the Lua
> source at the line given.

---

## 0. The short version

1. **The budget is per client, but the load is set realm-wide.** AzNet replicates every item to every client,
   so per-client cost is roughly `c_item × λ_total`, where `λ_total` is the realm-wide item rate summed over all
   apps. It does not depend on N (the number of apps), and it does not depend on mesh size for fixed content.
   It does depend on how much content all apps together produce.
   * The gate gives about 72 B per client for each realm-wide item: 35.1 B/s ÷ 0.489 items/s (inference).
   * That leaves about **0.2 items/s, or roughly 750 items/hour across the whole realm**, before the mean drops
     past the 50 B/s target. iZeroth Scrolls at the gate workload already uses 0.49 of a ceiling of about
     0.7 items/s.
   * Spread over about 10,000 online clients, the ceiling is about **0.25 realm-scope items per online user per
     hour, for all apps combined** (inference, §2).
   * **Conclusion:** the protocol holds up as more apps arrive only if the realm-wide rate is governed. A
     faster wire does not remove the need.
2. **Today one buggy client can break the launch gate for the whole realm.** Nothing limits the *rate* of
   publishing, only how many items are stored (code). Vote replacements are exempt from every quota (code).
   * A client whose app loops over `Vote()` emits 0.4–0.6 new vote versions/s at its own local budget.
   * Every one of those versions must reach about 10,000 clients, which adds **about 19–29 B/s to every client
     in the realm**. That moves the mean from 35 to 54–64 B/s, and R4 fails (inference, §2.4).
   * The fixes are cheap:
     * deterministic quotas on receive per (author, app);
     * coalescing vote updates at relays into the latest value;
     * fair queuing per app and per neighbour at every relay.

     Together they bring this case down to **about 0.1–0.8 B/s** (a 24–36× reduction; M5, M8 and M2 below).
3. **Scheduling.** Replace strict priority with a policed control lane plus work-conserving weighted DRR per app.
   * Wire today serves HIGH (every app's own publishes) > NORMAL (beacons) > LOW (sync), strictly, with
     unbounded queues (code). One app's burst therefore starves anti-entropy, and LOW entries expire after
     60–90 s.
   * Use an RFC 3246-style policed priority lane for core control traffic [6].
   * Under it, use deficit round robin [1] across apps:
     * Charge each frame in "budget-seconds", `max(bytes/140, msgs/0.19)` (Dominant Resource Fairness [3]).
     * Let unused share flow to other apps, as in HTB borrowing [4] and ChatThrottleLib's equal shares among
       priorities [18].
   * Charge relayed items to *their* app. Put every non-installed app into **one** foreign pool, so that
     inventing new app slugs buys no extra share.
   * There are no wire bytes. CPU cost is O(active apps) per send.
4. **Scope is the largest capacity lever.** Take a raid-night loot/DKP app: 100 concurrent raids × 300 items per
   3 h.
   * If it publishes realm-scope, it costs **about 200 B/s per client in the whole realm**, 4× the R4 target.
   * Scoped to the group (raid) channel, it costs about 0.1 B/s to send and about 4 B/s to receive per raider,
     and nothing to anyone else (inference, §2.5).
   * Guild, group and friends scope, plus an "ephemeral" class that is not stored or reconciled, are what make
     many apps affordable. The class design belongs to teammate 3; the budget case for it is made here.
5. **Keep relay-all. Do not move to installer-only topic meshes.** AzNet cannot choose its neighbours: links are
   guild, party, friends and BNet. So the topic-connected overlays of SpiderCast/PolderCast [11][12] cannot be
   built.
   * Under installer-only relay, an app used by a fraction `q = adoption × install share` of players forms a
     mesh of its own. By a guild-cluster branching estimate, that mesh **fragments below q ≈ 4–7%** (inference,
     §M12).
   * Example: an app installed by 3% of AzNet users at full adoption would fall back to being guild-local.
   * Relaying a niche app for others costs 72 B × λ_niche per client, about 0.6 B/s for 30 items/h. Cheap
     *because* it is niche, and capped by the foreign pool.
6. **Store.** At any realistic multi-app rate, the 1,500-envelope store is limited by GC, not by TTL.
   * The TTL binds only below 4.5 items/hour realm-wide. Otherwise the store holds 1500/λ, which is about
     36–51 min of content at gate load (inference).
   * The fair-share GC already gives a light app about 50× longer history next to a heavy one (37.5 h instead
     of 45 min, §M11).
   * It is still exposed to splitting content across app slugs: max-min fairness *protects* small slugs, so one
     author spreading 240 items over 12 slugs evicts legitimate content first.
   * Fix: make GC max-min across **authors** first, then across apps.
   * Caveat: eviction today depends on local trust, so stores diverge when full. That is a determinism issue for
     teammate 3.
7. **Abuse model.** Every app shares AzNet's Lua sandbox, so a malicious addon can call `SendAddonMessage` on the
   `AzNet1` prefix, call `Wire` and `Store` directly, or read `AzNetDB.identity` (the private key).
   * Local quotas therefore only constrain *buggy* apps. Real defence has to come from receivers.
   * Receiver-side defences, in the order to build them:
     * deterministic quotas checked on receive;
     * per-neighbour fair queuing at relays (the neighbour is a server-authenticated online character, so a
       Sybil costs a WoW licence);
     * an inbound shield sized to a compliant sender (8,000 → 2,500 B/10 s);
     * per-sender caps on the deferred inbound queue;
     * GossipSub-style P4/P7 scoring with graylisting [9], only once the rules are deterministic.

**Ranked shortlist: §6.**

---

## 1. What the code shares today, and where it breaks with many apps

| resource | how it is shared today | multi-app gap |
|---|---|---|
| Byte bucket 140 B/s, 600 B burst, +40 B/msg | One bucket, three strict priorities. Inside a priority, broadcast is preferred over unicast; at most 128 entries scanned (code: `Wire.lua:406-447`). | **F1:** every app's `PublishPost/Reply/Vote/Delete` is `PRI_HIGH` (code: `Sync.lua:2130-2180`) and queues are unbounded. One app's burst starves beacons (NORMAL) and every sync/serve/relay entry (LOW). LOW entries expire after 60 s on broadcast and 90 s on unicast (code: `Wire.lua:40-41, 295-307`), so a client in a burst also stops serving catch-up to its peers. |
| Message buckets 0.19/s (burst 3) for broadcast and for whisper; BNET has none | Global per class (code: `Wire.lua:336-360`). | **F2:** entries carry no app tag, so neither own nor relayed traffic is accounted per app. The p99 message rate per class is already 0.20–0.23 against a 0.25 gate (cited: viability report). On bridges this is the binding resource, not bytes. |
| ≤ 5 whisper targets/min | Owned by the core's bridge election (`kActive` 0–3, `CanWhisperTarget` keeps one slot spare, code: `Wire.lua:66-74`). | Good as it is. Apps must not get to pick unicast targets (see M1). |
| Store, `MAX_ENVS` = 1500 | One store. Storage quotas on ingest per (author:kid, app): P+R 80 verified / 20 unverified, global 240/60; D 40/10; unattached V 40/20 (code: `Store.lua:1055-1097`). GC is max-min fair across app slugs (code: `Store.lua:833-923`). | **F3:** no *rate* limit anywhere. Vote replacements skip quotas entirely (`if not existing`, code: `Store.lua:1057`). **F6:** max-min across free-form slugs can be gamed by splitting; eviction uses local trust and mutes, so it is not a deterministic function of the item set. |
| Digest + 8-bucket sketch | One for the whole store. | All apps reconcile together. Any local storage policy that differs between peers (foreign pool, installed-app reservation) breaks digest agreement unless reconciliation is per app (teammate 3). |
| Outbound dedup / echo cancel | `dedupKey` = `env.id`; a second `Enqueue` with the same key returns `"already queued"` and **keeps the old payload** (code: `Wire.lua:241-244`). Echo cancel runs on any received envelope with the same id (code: `Sync.lua:1627`). | **F4:** for LWW votes the id is the *slot* (`V_<hash(target:author:kid)>`, code: `Store.lua:135-138`). A vote flip queued behind the previous version sends the stale version, and hearing an *older* version on GUILD can cancel our queued *newer* one. Latest-value semantics are missing (inference from reading; worth a unit test). |
| Inbound shield | 8,000 B per sender per 10 s; a single 64-entry `deferredIn` FIFO shared by all senders; at most 3 open reassemblies per sender (code: `Wire.lua:43, 547-565, 624-629`). | **F5:** the shield is about 4× what a compliant sender can emit (§M10). One flooder can fill the shared deferred buffer during lockdown or at encounter end, and honest frames are then dropped. |
| Relay policy | Every client ingests, stores and relays every app. GUILD relay of off-guild items, and dirty-bridge beacons, regardless of app (code: `Sync.lua:1651-1690`). | **F7:** maximum reach, with cost proportional to Σλ_app. This is the right default (M12), but nothing bounds it per app. |
| SDK | `Stats().queueDepth` is global. Publish returns a view or `(nil, err)` and never reports "busy". | **F9:** apps have no feedback, no cost estimate, and no deferral path. |
| Sandbox | All addons share one Lua global environment. | **F10:** a malicious addon can bypass AzNet's scheduler (raw `SendAddonMessage` on `AzNet1`), call `A.Wire.Enqueue`, or read `AzNetDB.identity[me].priv` and sign as the user. Local enforcement therefore only governs *buggy* apps. Security has to be enforced on receive (inference). |

Server-side facts that bound a hostile client (cited [17]):
* Each registered prefix has an allowance of 10 messages, regaining 1 per second.
* That throttle "does not apply to whispers outside of instanced content".
* The values are defaults the server may reconfigure.
* Throttled sends return `AddonMessageThrottle` (3) or `ChannelThrottle` (8). `Wire.rawSend` already handles both
  codes.

So a rogue client is held back on broadcast channels only by the per-prefix allowance (~10 + 1/s × 255 B) and on
whispers only by the server's general disconnect behaviour. AzNet's own 0.19 msg/s is a self-imposed politeness
budget about 5× below the server's allowance.

---

## 2. Capacity arithmetic: the realm-wide commons

### 2.1 Per-item cost per client (inference from the cited gate numbers)

At the 100% rung of the gate (`entangled-realm`, 20k characters, ~9,937 AzNet online), the fixed content is
40 posts, 80 replies and 320 votes in 900 s. That is **λ = 440/900 = 0.489 items/s realm-wide**, and the mean TX
is **35.1 B/s** (cited: viability report).

The idle cost is about 0.72 frames per client per 5 min. At about 140 B charged per frame, that is roughly
0.3 B/s, so nearly all of the 35.1 B/s is driven by content.

**Measured per-item cost:** about **35.1 / 0.489 ≈ 72 B per client per realm-wide item** of the gate mix. This
includes dissemination, reconciliation and the 40 B/msg overhead. The survey's ideal-protocol estimate is
about 51 B (25 B/s for the same load, survey §5d).

### 2.2 Realm capacity in items/s (inference)

| bound | arithmetic | realm-scope items/s (all apps) | per hour |
|---|---|---|---|
| R4 mean ≤ 50 B/s | 50 / 72 | **0.69** | ~2,500 |
| headroom over Scrolls at gate load | (50 − 35.1) / 72 | 0.21 | ~750 |
| R3 p99 ≤ 200 B/s (p99/mean ≈ 85/35 = 2.4) | 200 / (2.4 × 72) | 1.15 | ~4,100 |
| cross-guild whisper bridges | p99 whisper rate is already 0.23/s against 0.25, pinned near the 0.19/s bucket; ≈ 0.19 × ~2 items per M frame | ~0.4 per whisper bridge path (BNET bridges ~0.7, byte-limited) | — |

**Reading:** realm-scope content across all apps can grow to about **1.4× the gate workload** before R4 binds.
Bridges carrying cross-guild traffic over WHISPER are already near their message budget, so more realm-scope
content shows up first as **latency at bridges**, then as LOW-queue expiry and reconciliation churn. That cascade
is what fair queuing has to contain.

### 2.3 Per-user and per-app budgets (inference)

* **Per online user:** 0.69 items/s ÷ 9,937 ≈ 7 × 10⁻⁵ items/s, about **0.25 realm-scope items per online user per
  hour**, combined across apps. At 20% adoption (1,991 online) it is 1.25 per user-hour.
* **Consequence:** any app whose per-user rate is above about 0.25/h *at full adoption* must not be realm-scope.
  Chat, LFG pings, presence, loot logs and calendar RSVPs all belong in guild, group or friends scope, or in the
  ephemeral class (M4).
* **Per-author abuse ceilings are not a capacity plan.** Suppose each author may post 48 realm-scope items per
  day, and 10% of 10,000 online authors use it fully. That is 1,000 × 48 / 86,400 ≈ 0.56 items/s, nearly the
  whole commons. Quotas stop individuals; **only congestion control (M1, M6, M7) shares the commons when many
  honest users are active**.

### 2.4 One buggy app (inference)

The client runs an app whose bug calls `Vote(target, ±1)` in a loop over many targets.
* **Its own output:**
  * GUILD: 0.19 msg/s × 2 votes per M frame ≈ 0.38 versions/s.
  * BNET bridges: byte-limited, with the remaining bytes going to BNET.
  * Total: about **0.4–0.6 new item versions/s**.
* **Realm cost:** votes are about 2/3 the size of the gate's average item, so about 48 B per client each. That
  is **+19 to +29 B/s per client, for every client in the realm**.
* **Effect:** the mean moves from 35 to 54–64 B/s, and R4 fails. A second such client puts the mean at 73–93 B/s,
  and the whisper bridges, already saturated, start expiring LOW traffic for *all* apps.
* **Why nothing stops it today:** vote replacements bypass every quota (F3), and a fresh post uses only 6-bit
  PoW (about 64 hashes).
* **Fresh keys:** a client that also mints fresh keys under invented author names gets 20/60 unverified P+R per
  key, with no limit on the number of keys. The only bound is the origin's own upload rate.

### 2.5 Raid night with a group-scoped vs realm-scoped app (inference)

* **The app:** a loot/DKP app writes 30 items per boss × 10 bosses = 300 items per raid of 40, over 3 h.
  Assume 100 raids run concurrently on the realm.
* **Realm scope:** 100 × 300 / 10,800 s = 2.78 items/s → **2.78 × 72 ≈ 200 B/s per client**. That is 4× R4 for
  this app alone, and 4× the realm capacity in §2.2.
* **Group scope (RAID broadcast only):**
  * Each raider sends 7.5 items per 3 h, about 0.1 B/s.
  * Each raider receives 300 items per 3 h at about 150 B, about 4 B/s.
  * Non-raiders pay **0**.
  * Encounter-end bursts: up to 40 clients × 3-frame bursts arrive together (M10c).

### 2.6 Store horizon (inference)

* **When TTL binds:** the 14-day TTL limits retention only if λ ≤ 1500 / 1,209,600 s = 0.00124 items/s ≈
  **4.5 items/hour realm-wide**.
* **At gate load:** the store holds 1500 / 0.489 s ≈ 51 min of content. At the 0.69 items/s ceiling it holds
  36 min.
* **Implication:** with several apps the store is permanently full and GC-bound, and GC fairness (M11) decides
  each app's history horizon.
* **Cold join:** a cold joiner has up to 1,500 items to catch up. At the survey's 0.5–1.5 items/s that takes
  **17–50 min**. Prioritising installed apps (M13) shortens time-to-useful.

---

## 3. Mechanisms

Each subsection follows one layout:
* **Mechanism:** what it does.
* **Helps:** the scenarios it improves.
* **Win:** with the arithmetic, marked cited or inference.
* **Costs/losses:** bytes, CPU, latency, complexity, security, reach, API.
* **Prereqs:** what it depends on.

Scenario names used throughout:
* *idle-many*: many idle apps.
* *noisy*: one noisy or buggy app.
* *niche*: a niche app at low adoption.
* *high-adopt*: high adoption.
* *cold*: cold join.
* *bridge*: bridge nodes.
* *raid*: raid-night bursts.
* *sybil*: a malicious multi-identity flooder.

### M1. Hierarchical outbound scheduler: policed control lane + work-conserving weighted DRR over apps

**Mechanism.** The scheduler replaces Wire's three strict priority queues with a two-level tree inside the
existing root limits (byte bucket, two message buckets, whisper targets):

```
root (140 B/s, 600 B burst; bcast 0.19 msg/s; whisper 0.19 msg/s; 5 targets/min)
├── CONTROL  (B beacons, S summaries, W pulls, BREP)   strict priority, POLICED: min 1/3 of msg tokens per class
│                                                       and 30% of bytes guaranteed; ceil 70% (cannot starve apps)
└── APPS     (all E frames: own publishes + relays)    min 1/3 msg tokens, ceil 100%; DRR across children
    ├── app:<installed-1>   weight w (default 2)       ├─ own-interactive (policed, M3)
    ├── app:<installed-2>   weight w                   ├─ per-neighbour sub-queues (M2), newest-first
    └── app:__foreign__     weight 1 (all non-installed apps share ONE child; RR among slugs inside)
```

* **Cost of a frame:** each frame is charged in *budget-seconds*, `cost = max(bytes_charged / 140,
  msgTokens / 0.19)`. This is the DRF "dominant share" [3] applied to the two token buckets. BNET has no message
  bucket, so it is charged on bytes only.
* **DRR [1] across children:** each child holds a deficit counter. The quantum is `w × 5.26 s`, one message token,
  which is at least the cost of any frame. That keeps DRR O(1) per send (cited [1]: O(1) needs quantum ≥ max
  packet).
* **Sparse apps:** an app that empties its queue each round re-enters on a "new" list, which gives
  low-latency treatment to sparse apps (FQ-CoDel's DRR++ [2]).
* **Work conservation:** unused share flows to whichever children are backlogged, as in HTB `rate` / `ceil`
  borrowing [4]. ChatThrottleLib does the same: "Priorities get an equal share of available bandwidth when
  fully loaded", and unused bandwidth is redistributed [18].
* **The control lane** is a strict-priority queue policed to its rate. RFC 3246 requires exactly this for EF: an
  implementation "MUST include some means to limit the damage EF traffic could inflict on other traffic" [6].
* **Whisper targets** stay a core-owned resource. Apps never address unicast; bridges carry app traffic.

**Helps.**
* *noisy*: the core keeps ≥ 1/3 of the message tokens, so anti-entropy, catch-up serving and beacons keep running.
* *bridge*: at the binding resource (whisper tokens), each app's relay share is bounded.
* *high-adopt*: contention degrades each app max-min fairly instead of first-come-first-served.
* *idle-many*: work-conserving, so idle apps cost nothing.

**Win (inference).**
* **Control floor under total contention:** 0.19 / 3 ≈ 0.063 msg/s per class, one frame per 16 s. That is enough
  for Trickle beacons (120–1800 s intervals) plus one S shard exchange per 16 s.
* **Today, under the same contention:** zero, because HIGH preempts everything and LOW expires after 60–90 s.
* **Per-app share with n backlogged apps:**
  * Each gets (2/3 × 0.19)/n msg/s. For n = 4 that is 0.032 msg/s ≈ 0.065 items/s per client with 2 items per
    frame, about 230 items/h of forwarding per app per client.
  * A noisy app is held to that share *at every relay* instead of taking 100%.
* **Idle apps:** with 10 apps installed and one active, the active app gets **100%** of the app share.
  A reserved, non-work-conserving split would give it 10%.

**Costs/losses.**
* **Bytes:** 0.
* **CPU:** one deficit counter per child, O(#active children) per send decision. That is ≤ 20 children, against
  today's scan of up to 128 entries × 3 queues per send (inference: below 0.05 ms per Flush).
* **Latency:**
  * An app's own post can wait up to one DRR round behind other apps. Mitigated by M3.
  * Control is no longer strictly behind own posts, so a user's post can wait one control frame (about 1 s at
    the burst rate).
  * DRR's latency is worse than WFQ's [1]. That does not matter at these rates.
* **Complexity:** moderate, about 150 lines in `Wire.Flush`.
  * M-packing has to keep working across children. Pack only frames of the same destination, charge each child
    its own part's bytes, and split the message token pro rata.
  * Today's "prefer broadcast over unicast inside a priority" rule survives as a tie-breaker inside a child.
* **Compat:** no wire change. `Wire.Enqueue` needs an `app` argument; Sync knows it from `env.data.app` or the
  target's app.

**Prereqs.** Attribution of each queued E entry to an app (M2). Weights: by default equal, with installed apps
at w = 2. A per-user override such as `/aznet weight <app> <n>` is optional.

### M2. Attribution and fairness at relays: charge relayed traffic to its app; foreign pool; per-neighbour sub-queues

**Mechanism.**
1. Every E entry is charged to the app of the item (P/R carry `app`; V/D inherit their target's app via
   `envApp`, code: `Store.lua:772-779`). Relayed items consume *that app's* share at every relay. Relaying is
   most of the network's cost (§2.1), so a scheduler that only governed own publishes would govern about 1% of
   the load.
2. All apps not registered locally share one `__foreign__` child, with round robin by slug inside it. Making
   1,000 slugs then buys the same aggregate share as one.
3. Inside each app child, sub-queues are kept per **input neighbour**: the server-authenticated character that
   delivered the item to us, or `self`. DRR runs across them.
   * A flooding neighbour gets ≤ 1/k of the app's forwarding share at the first hop, where k is the number of
     active input neighbours. This is the gossip analogue of Bitcoin Core's per-peer transaction-announcement
     limit, `INVENTORY_BROADCAST_PER_SECOND = 7`, "limits the impact of low-fee transaction floods" [16].
   * Neighbours are Sybil-resistant in WoW: one online character per WoW licence (inference). Author names and
     keys are not: anyone can sign as any "First Last" with a fresh key (code: TOFU admission).

**Helps.**
* *noisy*, *sybil*: the flood is capped per hop.
* *bridge*: bridges serve many inputs fairly.
* *niche*: the foreign pool keeps relaying niche apps at bounded cost.

**Win (inference).**
* **First hop:** with k = 10–25 active neighbours (guild crowd), a single flooder is held to 4–10% of each first-hop
  relay's app forwarding instead of up to 100%.
* **Downstream:** flood items arrive mixed into honest relays' streams. Their share stays bounded by what the
  first hop admitted, times the foreign or app weight.
* **Slug splitting:** creating new slugs cannot raise an attacker's aggregate scheduler share above one foreign
  child (weight 1 of Σw).

**Costs/losses.**
* **Bytes:** 0.
* **CPU:** small; queues are tables keyed by neighbour.
* **Latency:** honest neighbours relaying a legitimately popular burst also wait behind round robin, so they get
  slightly slower.
* **Foreign apps:** they get only weight 1 at relays that do not install them, so their latency is higher than
  that of installed apps. That is the price of Sybil resistance.

**Prereqs.** M1. `Enqueue(..., app, fromNeighbour)`.

### M3. Policed interactive priority (priorities apps cannot abuse)

**Mechanism.** Keep the user-visible benefit of today's `PRI_HIGH` (your own post leaves first), but make
priority a *budgeted currency*:
* Each app gets an interactive allowance: a token bucket of, for example, **burst 3, refill 1 per 30 s**, for its
  own publishes.
* Within the allowance, a publish skips to the front of the app's child, and may borrow one control-lane token if
  the app child has no deficit.
* Beyond it, the publish joins the app's bulk queue under normal DRR.

This is DiffServ EF/AF with policing [6]. The opposite tier is the Lower-Effort/scavenger class of RFC 8622 [7],
which exists "to protect Best-Effort traffic from LE traffic during congestion". AzNet's equivalent is
`priority = "bulk"`: an app can volunteer bulk traffic (backfills, re-announcements) that only scavenges unused
tokens.

**Helps.** *noisy*: an app cannot mark everything urgent. Interactive UX for normal users. *raid*: a post-combat
queue drains bulk last.

**Win (inference).**
* **Typical user:** one post or a few votes per minute stays fully interactive, sent at the next token (≤ 5.3 s
  with an empty bucket, usually instantly from burst).
* **Abusive app:** its interactive share is capped at 3 + t/30 frames, about **2 frames/min**, against 11.4/min
  (the whole class budget) today.

**Costs/losses.**
* **Latency:** a heavy legitimate burst, such as a user voting on 20 posts in 10 s, sees votes 4–20 delayed by
  DRR. With M-packing (2 per frame) and 1/3 share, that is about 30–90 s.
* **API:** an optional `opts.priority = "interactive" | "bulk"`; the default is interactive within the allowance.

**Prereqs.** M1.

### M4. Scope as a cost class (guild / group / friends / realm) plus an ephemeral class

*(The class taxonomy and the reconciliation changes are teammate 3's area. This section is the governance and
budget case for them.)*

**Mechanism.**
* **Scope field:** an envelope declares a dissemination scope, stamped by the author and covered by the
  signature. Each scope has its own budget and its own path:
  * `guild`: GUILD broadcast only, never bridged, stored only by guildmates.
  * `group`: PARTY, RAID or INSTANCE_CHAT only.
  * `friends`: one hop to bridges.
  * `realm`: today's behaviour.
* **Ephemeral class:** relays forward once on the arrival channel's scope, never store, and never put the item
  in the digest. Nostr defines exactly this tier: kinds 20000–29999 are ephemeral and "relays are not expected to
  store" them. It also defines replaceable and addressable tiers, where only the latest per (pubkey, kind[, d])
  is kept [14].

**Helps.**
* *raid*, *high-adopt*: scoped content never touches the realm commons.
* *idle-many*.
* *cold*: no ephemeral backlog.
* *bridge*: bridges carry only friends- or realm-scope items.

**Win (inference, §2.5).**
* **Raid app:** 200 B/s per realm client → about 0 for non-raiders, about 4 B/s receive and 0.1 B/s send per
  raider.
* **Guild-scope cost:** proportional to *guild* size, not realm size. A guild with m = 25 online members, each
  writing r = 4 items/h, costs each member about 100 received items/h plus its own 4 broadcasts.
* **Realm-scope cost for the same r:** 10,000 × 4 / 3,600 = 11 items/s, about 800 B/s per client. It does not
  fit.
* **Summary:** scope turns "≤ 0.25 items per user-hour realm-wide" into "about 4–40 items per user-hour
  guild-wide".

**Costs/losses.**
* **Bytes:** a scope or class field of a few bits to 1 B per envelope (teammate 2).
* **Reach:** guild-scope data is invisible outside the guild, by design.
* **Security:** the scope must be signed so relays cannot widen it. Receivers must drop any item that arrives on
  the wrong channel for its scope.
* **API:** `opts.scope`, defaulting to realm for compatibility. Lint warning: an app that sets realm scope and
  exceeds 0.25 items per user-hour should get a `budget` warning (M6).

**Prereqs.**
* A wire field (envelope kinds and tags are frozen for Wave 0/1, SDK §8.2).
* For stored scopes, the digest has to separate scopes; guild-scope items must not enter the realm digest
  (teammate 3).

### M5. Latest-value semantics: supersede in place (fix F4) and an SDK supersede key

**Mechanism.**
* **(a)** When the new payload's item is a newer version of the same slot (votes: same id, higher ts),
  `Wire.Enqueue` replaces the queued payload instead of returning `"already queued"`. `CancelEcho` cancels a
  queued entry only if the received version is ≥ the queued version.
* **(b)** Relays hold V updates in the LOW queue for a coalescing window W (for example 30 s) keyed by slot. A
  newer version replaces the queued one in place, so only the latest leaves.
* **(c)** SDK: `opts.supersede = "<key>"` gives any app an LWW register per (author, app, key). This is the
  replaceable/addressable class of NIP-01 [14]: only the newest version per key is queued, forwarded and stored.

**Helps.** *noisy* (flip storms), *raid* (status-style apps: "current DKP", "my role"), *high-adopt*,
*bridge*.

**Win (inference).**
* **Flip storm on one slot at 1 flip/s:** today each flip is a realm item, so 1 item/s and about 48 B/s per
  client. With W = 30 s, each relay forwards ≤ 1 version per slot per 30 s, **30× fewer**.
* **Same storm spread across many slots:** coalescing does not help. That case needs M8.
* **Correctness:** (a) removes a stale-send and lost-update path (F4). Today such updates are repaired only by
  later anti-entropy, at Bloom-summary cost (about 154–165 B per shard).

**Costs/losses.**
* **Latency:** vote propagation gains up to W per hop for *changed* votes. First votes can be exempt by
  coalescing only replacements.
* **Bytes:** 0 for (a) and (b). (c) needs the class field from M4.
* **CPU:** O(1) map lookup.

**Prereqs.** (a)/(b): none, a pure Wire/Sync fix. (c): M4 and teammate 3's replaceable class.

### M6. SDK budget feedback, cost-aware API and admission control

**Mechanism.** Additive SDK surface (`API_VERSION` minor; nothing frozen changes):
* **`app.Budget()`** returns:

  ```
  { shareBps, usedBps60, msgShare, queuedItems, queuedBytes, etaSec,
    state = "ok"|"busy"|"congested"|"full",
    quota = { prLeftToday, vLeftHour, storeSlots, storeUsed, horizonHours } }
  ```

  * `etaSec` is the deficit-based estimate of when the last queued item leaves.
  * `horizonHours` is the app's current store share ÷ its arrival rate, so apps can show "history kept: ~6 h".
* **`app.On("budget", fn)`** fires on state transitions only, at most once per 10 s.
* **Per-app admission cap:** at most 8 queued entries or 1,200 B per app. Beyond the cap, a publish returns
  `(nil, "busy", etaSec)` and nothing is queued. This is drop-on-entry with an honest error, not hidden tail-drop.
  FQ-CoDel shows the same intent when it drops "from the head of the largest queue" [2]: overload punishes the
  heaviest flow, not everyone.
* **Optional `opts.ttl` per publish:** unsent after ttl → dropped, with a `"expired"` event.
* **`app.EstimateCost(opts)`** returns frames, bytes and budget-seconds, plus a realm-cost class (scope × size),
  so app authors see before shipping that a realm-scope 900-B post is about 5 frames × every relay.

**Helps.**
* *noisy* (a buggy app learns it is "busy" instead of growing an unbounded queue).
* *raid* (apps defer during lockdown).
* *high-adopt* (apps can adapt rates).
* *cold* (apps show "catching up").

**Win (inference).**
* **Bounded memory and latency:** today's unbounded HIGH queue means a 100-vote loop holds about 100 × 106 B of
  payload, and on GUILD at 0.38 votes/s takes **about 260 s** to drain. During that time, LOW sync entries expire
  after 60–90 s.
* **With the cap:** at most 8 queued entries per app, so worst-case extra delay for others is ≤ 8 frames of that
  app's share. The other 92 calls fail fast with an ETA the app can show.

**Costs/losses.**
* **API surface:** more to document and test.
* **Apps must handle `"busy"`:** an app that ignores it loses data silently. Mitigated by the error being
  explicit.
* **Bytes:** 0.

**Prereqs.** M1 (shares and deficits). M8 (quota counters).

### M7. Congestion signal in the beacon (ECN-like), feeding M6

**Mechanism.**
* **The signal:** 2 bits in the beacon (`<ver>` byte spare bits, or 1 extra byte) carrying the sender's local
  congestion level. The level is the share of LOW/app entries waiting more than 30 s, or the fraction of the
  last 60 s with an empty message bucket.
* **What receivers do:** a client that hears "congested" from a majority of its bridges or GUILD peers flips
  `app.Budget().state` to `"congested"`. Well-behaved apps then move bulk work (backfills, re-posts) to
  `priority = "bulk"` and stretch their own rates.

This is ECN's idea [8] (mark, do not drop) combined with LEDBAT's yielding background transport [7]. AzNet has no
end-to-end path, so the signal is advisory and local to a neighbourhood.

**Helps.** *high-adopt* (many honest users), *bridge* (the bottleneck announces itself), *raid*.

**Win (inference).** Hard to quantify without simulation. The target is to turn LOW-queue expiry, which is wasted
bytes followed by reconciliation at about 154–165 B per S frame, into deferral at the source.
* **How much is wasted today:** the survey measured that 43% of item frames reached nobody who still needed
  them, before Phase 3's fixes. Any expiry-driven retransmission is that kind of waste.

**Costs/losses.**
* **Bytes:** 0–1 B per beacon (≤ 1.3% of an 80 B beacon).
* **Security:** a lying peer can only make neighbours *more polite*. That is safe in direction but can be used to
  slow an app, so use the median over ≥ 3 peers.
* **Complexity:** low.

**Prereqs.** M1 and M6, and a wire bit (teammate 2).

### M8. Receiver-enforced deterministic quotas per (author key, app)

**Mechanism.**
* **The rule:** each peer applies the same rule on ingest, keyed by `author:kid` and app, using **signed
  timestamps** bucketed by UTC day, not arrival time.
* **Bounded sets:** within each (author:kid, app, day) bucket a peer keeps at most `Q_pr` P+R items, chosen as
  the `Q_pr` smallest by `(ts, id)`.
  * The stored set is a deterministic function of the union of items received, independent of arrival order, so
    digests can agree.
  * A later-arriving smaller item evicts the largest, which is negative-cached and advertised so no one
    re-offers it (that machinery exists, code: `rejectRemember`).
* **Votes:**
  * Keep plain LWW per slot, which is deterministic.
  * Cap *distinct stored slots* per voter per day bucket at `Q_v`, by the same smallest-`(ts, id)` rule.
  * Rely on M5 coalescing for flips on the same slot.
* **Suggested starting values (to tune by simulation):**
  * P+R: `Q_pr` = 24 per app per day, plus a global 48 per day per key.
  * Votes: `Q_v` = 200 per day.
  * D: 10 per day.
  * The existing totals (80/240 stored P+R) remain.
* **Deployment:** quota parameters are versioned with the protocol, and `<ver>` in the beacon tells a receiver
  which rule set a peer applies.

**Helps.**
* *noisy* (a buggy app signs with the real key, so per-key quotas bind immediately).
* *high-adopt* (bounds the per-author tail).
* *bridge* (they stop relaying over-quota items).

**Win (inference).**
* **The buggy voter from §2.4:**
  * The stored distinct slots cap at 200 per day, so realm traffic for new slots is ≤ 200/86,400 × 48 B ≈
    **0.11 B/s per client**.
  * Add M5 flip coalescing (≤ 1 version per slot per 30 s per relay) and an hourly sub-cap of 60, and the worst
    case is about 0.8 B/s.
  * Today it is 19–29 B/s, so this is a **24–260× reduction**.
* **Post bombs:** an author who dumps 240 posts today costs every client about 240 × 72–100 B = 17–24 KB once.
  With `Q_pr` = 24 per day, the dump is capped at 24 per day per app.

**Costs/losses.**
* **Does not stop invented keys:** each fresh key gets its own quota. That case is handled by M2's per-neighbour
  fairness and M10.
* **Backdating:** an author can backdate into up to 14 day buckets (TTL), so the worst case is 14 × Q. That is
  still bounded, and old items rank last in GC and in serving (newest-first, code: `Store.lua:1712-1720`).
* **CPU:** a per-bucket count plus an O(log Q) eviction pick.
* **Determinism caveat:** "keep smallest" can evict an item a peer has already shown in its UI. Show it as
  removed.
* **Compat:** stricter quotas on new clients reject items old clients accept. Old clients then keep re-offering
  them, and the negative cache absorbs that for `REJECT_TTL` = 3600 s, but digests disagree across versions
  until everyone upgrades. Gate the rule behind the `<ver>` byte, or launch it with the first multi-app release.

**Prereqs.** None for P+R and V. Determinism of GC (M11) matters for full digest agreement.

### M9. Peer scoring and graylisting of direct senders (GossipSub P4/P7 analogue)

**Mechanism.** Each client keeps a local, decaying score per direct sender, the server-authenticated character.
GossipSub's score "is locally computed by each individual peer based on observed behaviour and is not shared"
[9].
* **Negative inputs:**
  * frames that fail cheap checks (schema, PoW, signature);
  * items that violate **deterministic** rules: M8 quotas, wrong scope channel, timestamp window;
  * exceeding the inbound shield.
* **Reject vs ignore:** violations count only on *Reject*, never on *Ignore* (duplicates, items already in the
  negative cache). GossipSub makes exactly this split: Reject penalises the forwarding peer through P4, Ignore
  does not [9].
* **Thresholds (GossipSub's ladder [9], mapped to AzNet):**
  * below `gossipThreshold`: stop sending sync to the peer;
  * below `graylistThreshold`: ignore all of its frames for 1 h.

**Helps.** *sybil* and *noisy* at the first hop; it also cuts CPU spent verifying a flooder.

**Win (inference).**
* **After graylisting:** a flooder's frames are dropped before verify. At about 1 ms per Schnorr verify and up to
  5 E/s accepted under today's shield, that saves up to 5 ms/s of Lua CPU per flooder, and stops the shared
  deferred buffer from filling.
* **Reach of a first-hop flooder:** it ends up with zero relays after about one decay window.

**Costs/losses.**
* **False positives across versions:** an honest relay running an older rule set forwards items a newer client
  rejects. Penalise only violations of rules at or below the sender's announced `<ver>`.
* **Relays are penalised only for Reject:** honest relays never forward Reject-class items, because they apply
  the same deterministic rules. That is why M8 must come first.
* **State:** about 120 peers × a few numbers (`MAX_PEERS` = 120).
* **Bytes:** 0.

**Prereqs.** M8 (objective violations) and protocol versioning (teammate 4).

### M10. Inbound fairness: shield sized to a compliant sender, per-sender deferred caps, post-lockdown jitter

**Mechanism and win (inference).**
* **(a) Shield.** A compliant sender can emit at most 600 B burst + 10 s × 140 B/s = 2,000 B charged in 10 s,
  and the payload is less (minus 40 B per message). The shield counts payload only.
  * Lower `INBOUND_MAX_BYTES` from 8,000 to about **2,500 B per 10 s**.
  * That never drops a compliant sender (25% margin) and cuts a rogue sender's accepted inbound **3.2×** (800 →
    250 B/s).
  * A rogue broadcast sender can push about 10 × 255 + 10 × 255 ≈ 5 KB per 10 s through the server's
    per-prefix allowance [17], so the new shield drops about half of it before parsing.
* **(b) Deferred buffer.** Cap entries per sender in `deferredIn` at 8 of 64.
  * One flooder then takes ≤ 12.5% of the buffer instead of 100% during lockdown, when frames queue.
  * Drain round robin by sender, which is DRR over senders for CPU.
* **(c) Post-lockdown jitter.** After `PLAYER_REGEN_ENABLED` / `ENCOUNTER_END`, hold outbound for a random 0–8 s
  before the first send. Today nothing jitters there (code: `Sync.lua:2385-2388`).
  * In a 40-person raid, every client leaves lockdown in the same second and each may send its 3-frame burst on
    RAID.
  * That is up to 120 frames, more than 120 deferred parts with M-packing, at every raider within about 1 s,
    against a 64-entry buffer and a 2 ms per frame verify budget.
  * Spread over 8 s it is about 15 frames/s, which fits.
  * The effect multiplies with the number of apps that queued during combat.

**Helps.** *raid*, *sybil*, *noisy*.

**Costs/losses.**
* (a) has no cost. (b) adds a few lines. (c) delays post-combat sends by about 4 s on average.
* The sim's raid-night calibration passes today with one app. (c) matters once several apps queue during
  encounters.

**Prereqs.** None.

### M11. Store fairness: author-first max-min, a foreign pool, a reservation for installed apps, deterministic eviction

**What exists.** Eviction runs in this order:
1. muted items;
2. unverified items, all of them if they fit in the drop count, otherwise max-min fair across apps with direct
   counts as the base;
3. TRUST_DIRECT items, max-min fair across apps.

Each step uses retention priority = trust × 1e8 + score × 1800 + kind bonus + ts (code: `Store.lua:781-943`).

**Win of what exists (inference).** Take light app A at 20 items/h next to heavy app B at 2,000 items/h.
* **Newest-first without fairness:** A holds 1500 × 20/2020 ≈ 15 slots, a 45 min horizon.
* **Max-min:** A holds 750, a **37.5 h horizon**, and B drops from 45 to 22.5 min. About 50× more history for the
  light app.

**Gaps and mechanisms.**
1. **Slug splitting (F6).** Max-min *protects* small groups. Suppose an author with TRUST_DIRECT at a peer
   (a guildmate or friend) spreads 240 P+R over 12 slugs × 20 items.
   * Every split slug sits below the water level, so GC trims Scrolls first.
   * Six such alts, about 1,440 items, can displace almost the whole store locally (inference).
   * **Fix:** water-fill across **authors** first, so each author:kid is trimmed down to the common level; then
     across apps; then by retention priority. Hierarchical fairness of this kind is H-PFQ [5] applied to storage.
   * **Win:** in a store holding 300 distinct authors, the water level is about 5 items per author, so an
     attacker's 240 drop to about the level. Their share falls from 16% to below 1–2% (inference).
2. **Foreign pool and installed reservation.**
   * Guarantee each locally registered app ≥ `min(its demand, 0.7 × 1500 / #installed)`.
   * Give all non-installed apps a shared pool of ≥ 30% (450), max-min by author, then by slug, inside it.
   * **Win:** a user with only Scrolls installed keeps ≥ 1,050 Scrolls slots even if foreign apps grow.
   * **Loss:** the stores of different users differ by policy, so the single digest cannot agree. This needs
     reconciliation per app or per pool (teammate 3); without it, M11.2 must not ship.
3. **Deterministic eviction under pressure.** Eviction today depends on local trust, mutes and score (each peer
   counts votes with its own trust view). Two full stores therefore evict different items, digests mismatch, the
   evicted item is served again by a peer that kept it, and GC evicts it again. That is a reconciliation loop
   right at the 1,500 boundary, which multi-app use reaches quickly (§2.6) (inference from reading the code; the
   gate's 900 s runs stay under 1,500 items, so it is not measured).
   * **Fix (teammate 3's area):** evict by a global function, such as (ts, hash) within per-author and per-app
     levels computed from the item set. Keep trust and mute as *display* and *serving* priorities only. Or put
     evicted items into the negative cache so peers stop re-offering them.

**Helps.** *noisy*, *sybil*, *niche* (a small app keeps history), *high-adopt*, *cold* (bounded store means
bounded catch-up).

**Costs/losses.**
* Author-first GC is one more grouping pass, O(n log n) on n ≤ 1,500, and runs only at capacity.
* Reservations need per-app digests.
* Deterministic eviction loses the trust preference, the "TRUST_DIRECT evicted last" property. That property is a
  local defence, and making the store global costs some local Sybil resistance, so it is a real trade-off.

**Prereqs.** For 2 and 3: reconciliation changes from teammate 3.

### M12. Relay policy for apps a client hasn't installed

**Options.**
* **D1, relay all** (today). Every client verifies, stores and relays every app.
* **D2, installers only** (topic meshes). GossipSub keeps a mesh per topic. Its publishers flood their own
  messages to peers whose score meets the publish threshold, "whether or not it subscribes to the topic", while
  relayed messages travel only through the topic mesh [9]. SpiderCast and PolderCast build *topic-connected*
  overlays where only interested nodes are involved; PolderCast calls this "relay-free routing" [11][12].
* **D3, relay all within bounds.** D1, but foreign apps sit in M1/M2's foreign pool and M11's foreign store pool,
  with shorter retention.
* **D4, bridges relay all, leaves only installed apps.** Scribe's trees are built from Pastry routes, so
  intermediate nodes forward for groups they need not join [13]. That is structural relaying by non-members.

**Why D2 does not fit AzNet.** SpiderCast and PolderCast *choose* neighbours to make each topic connected
(cited [11][12]). AzNet's links are given: guild, party, friends and BNet. With installer-only relay, an app's
mesh is site percolation on the social graph at occupation `q = a × f`, where a is AzNet adoption and f is the
app's share among AzNet users.

**Percolation estimate (inference; model from the sim preset).**
* **Inputs:** about 14 friends online per player, 3/4 of them outside the guild, and online AzNet friend links of
  about 14 × a (the ladder shows 13.8 at 100% and 0.76 at 5%).
* **Model:** treat each guild's online installers as one cluster (GUILD broadcast connects them for free).
  * A guild with g online members has m = g·q installers online.
  * Each installer has about 10.5·q cross-guild installer links.
  * The cluster's external links number L = g × 10.5 × q².
  * A giant component needs L ≳ 1 (branching-process threshold; Callaway et al. give the exact threshold for
    arbitrary degree distributions [15]).
* **Thresholds:**

  | cluster type | g (online) | external links L | threshold q |
  |---|---|---|---|
  | typical guild | 25 | 262 q² | **6.2%** |
  | large guild | 50 | 525 q² | **4.4%** |
  | unguilded player | 1 | ≈ 14 q (all friends external) | **7%** |

* **Calibration:** party links (40% stranger seats) and BNet lower the threshold a little over time. This matches
  the gate's ladder, where the knee in "bridges" (23% → 64% → 85% → 95%) sits between 1% and 15% adoption.

| case | q under D2 | D2 outcome | D1/D3 outcome (q = a) |
|---|---|---|---|
| a = 100%, f = 50% | 50% | connected | connected |
| a = 100%, f = 10% | 10% | just above threshold; reach well below D1 (the ladder's 10% rung has 85% bridged clients) | connected, C1 ≈ 100% |
| a = 100%, f = 3% | 3% | **fragmented**: L ≈ 0.24 per guild cluster, so reach ≈ own guild plus occasional party contact (DTN over hours) | connected |
| a = 20%, f = 25% | 5% | at threshold | connected (a = 20%, L ≈ 10) |
| a = 5%, any f | ≤ 5% | fragmented | at threshold (today's situation) |

**Cost of carrying foreign apps (inference).**
* **D1/D3:** a non-installer pays 72 B × λ_foreign per client.
  * For a niche app at 30 items/h: 72 × 30/3600 ≈ **0.6 B/s**.
  * Five such apps: 3 B/s.
  * Capped in all cases by the foreign-pool share, for example 1/(Σw) of the app budget, and by M8 per author.
* **Savings from D2:** limited, because GUILD and group broadcasts reach non-installers anyway at zero extra
  sender cost. D2 saves only bridge pushes and catch-up serving for foreign apps, at most about
  (λ_foreign / λ_total) × the bridge and catch-up share of 35 B/s.
  * If foreign content is 30% of the load, that is perhaps 5–10 B/s on bridges and less on leaves.
* **Costs of D2:** reach falls apart for every app below about 5% effective adoption. Verification CPU is still
  spent on GUILD frames that are received anyway, unless they are dropped unverified.

**Recommendation: D3.** Relay all, with foreign apps bounded by the M1/M2 foreign child and the M11 foreign store
pool, and a shorter "carry TTL" for foreign apps (for example 48 h against 14 days).
* A niche app inherits the whole AzNet mesh's percolation.
* Its cost to others is bounded *by construction*.
* The worst case of a hostile foreign app is the foreign pool's share, not the realm.

D4 is a reasonable variant if bridges must carry everything, since GUILD broadcast already reaches every member.
It concentrates foreign storage on bridges, which are already the p99 nodes, so it is not recommended unless
storage, not bandwidth, turns out to bind.

**Costs/losses of D3.**
* Per-app or per-pool reconciliation is needed for the shorter foreign TTL (teammate 3). Without it, keep D1
  storage semantics and bound only scheduling.
* Non-installers still spend Schnorr verification on foreign items (≈ 0.69 items/s × < 1 ms at the realm
  ceiling, under 0.1% CPU).
* Privacy: none beyond today, since all content is public plaintext (SDK §7.2).

**Prereqs.** M1, M2 and M11.2.

### M13. Catch-up ordering by interest (cold join)

**Mechanism.**
* **Interest hint:** the requester attaches a 2–4 B interest hint to `S` or `B`: a tiny Bloom of installed app
  slugs, or the ids of its top 2 apps.
* **Serving order:** the server orders `MissingForBloom` candidates as installed-for-requester first, then the
  rest. Today candidates are stratified by kind only: 40% posts, 20% replies, 40% votes (code:
  `Store.lua:1731-1743`).

**Helps.** *cold*, *bridge* (useful bytes first).

**Win (inference).** If a user's installed apps are 1/3 of the store, time-to-useful catch-up falls from
17–50 min to about **6–17 min**. The rest trickles in afterwards, or is skipped under D3's foreign TTL.

**Costs/losses.** 2–4 B per S or beacon (teammate 2). It leaks which apps a user runs to peers; that is low
sensitivity, since items are public anyway. The serving CPU sort is unchanged.

**Prereqs.** None for ordering. Combine with teammate 3's per-app sync if that lands.

---

## 4. Scenario matrix

✔✔ = large effect, ✔ = helps, · = neutral, ✗ = cost or regression in that scenario.

| mechanism | idle-many | noisy | niche | high-adopt | cold | bridge | raid | sybil | wire bytes |
|---|---|---|---|---|---|---|---|---|---|
| M1 policed control + DRR (frame-seconds) | ✔ (work-conserving) | ✔✔ | ✔ | ✔ | ✔ | ✔✔ | ✔ | ✔ | 0 |
| M2 attribution, foreign pool, per-neighbour | · | ✔✔ | ✔ | ✔ | · | ✔✔ | · | ✔✔ | 0 |
| M3 policed interactive priority | · | ✔ | · | ✔ | · | · | ✔ | ✔ | 0 |
| M4 scope + ephemeral class | ✔ | ✔ | · | ✔✔ | ✔ | ✔✔ | ✔✔ | ✔ | +≤1 B per env |
| M5 supersede in place / coalescing | · | ✔✔ (flips) | · | ✔ | · | ✔ | ✔ | ✔ | 0 |
| M6 SDK budget feedback + admission | · | ✔✔ | · | ✔ | ✔ | · | ✔ | · (buggy only) | 0 |
| M7 congestion bits in beacon | · | ✔ | · | ✔✔ | · | ✔ | ✔ | ✗ (can be spoofed to slow down; median) | 0–1 B per beacon |
| M8 deterministic quotas on receive | · | ✔✔ | · | ✔ | · | ✔ | · | ✔ (per key only) | 0 |
| M9 scoring / graylist | · | ✔ | · | · | · | ✔ | · | ✔✔ | 0 |
| M10 shield, deferred caps, post-lockdown jitter | · | ✔ | · | · | · | ✔ | ✔✔ | ✔✔ | 0 |
| M11 author-first GC, pools, deterministic eviction | · | ✔ | ✔✔ | ✔ | ✔ | · | · | ✔✔ | 0 |
| M12 relay policy D3 (not D2) | · | ✔ | ✔✔ | · | · | ✗ (foreign load on bridges, bounded) | · | ✔ | 0 |
| M13 interest-ordered catch-up | · | · | ✔ | · | ✔✔ | ✔ | · | · | +2–4 B per S or B |

---

## 5. Overlaps and dependencies on teammates

* **Teammate 2 (encoding):** the scope or class field (M4), congestion bits (M7) and the interest hint (M13) need
  wire space. All three are ≤ 4 B.
* **Teammate 3 (reconciliation and data model):**
  * per-app or per-scope digests and sketches, needed before any *local* storage policy (M11.2, M12 foreign TTL);
  * deterministic GC (M11.3);
  * the replaceable and ephemeral classes (M4, M5c).

  M8's bounded-set rule is a CRDT design choice they should confirm.
* **Teammate 4 (prior art and versioning):** M8 and M9 need a protocol-rule version in the beacon, so stricter
  peers do not penalise older honest relays. ChatThrottleLib's scheduler is cited here only for its
  equal-share-among-priorities design [18].
* **Teammate 5 (traffic model):** my per-item cost (72 B per client per realm item) and the ~0.69 items/s realm
  ceiling are first-order linear extrapolations. Their model should replace them, especially the bridge whisper
  ceiling (~0.4 items/s per path).

**Sim scenarios to add to the harness**, all measurable with existing metrics (R1/R3/R4/R5, H5, C1) plus
per-app versions of them:

| scenario | setup | success criterion |
|---|---|---|
| `multiapp-noisy` | one client voting in a loop | per-client mean must stay within +1 B/s of baseline |
| `multiapp-niche` | an app at f = 3% and 10% under D2 vs D3 | per-app C1 |
| `multiapp-raidnight` | 100 raids × 300 group- vs realm-scoped items | — |
| `multiapp-sybil-slugs` | GC displacement across split slugs | — |
| `multiapp-store-full` | runs past 1,500 items | measures the reconciliation loop in M11.3 |

---

## 6. Ranked shortlist

The ranking weighs win against cost and risk. "Prereq" lists what must land first.

| # | change | key win (numbers) | main loss | prereq |
|---|---|---|---|---|
| 1 | **M8 + M5(a,b): deterministic per-(key, app) day-bucket quotas on receive + vote coalescing and supersede-in-place** | One buggy voter: **+19–29 B/s per realm client → ≤ 0.8 B/s** (24–36×; 0.11 B/s at the day cap). Post bombs capped at 24 per app per day. Fixes the stale-vote send (F4). | Up to W = 30 s extra latency for changed votes. Cross-version digest disagreement until upgrade. | none (ship with `<ver>` gating) |
| 2 | **M1 + M2 + M3: policed control lane, work-conserving DRR over apps in budget-seconds, relays charged to the item's app, one foreign child, per-neighbour sub-queues, interactive allowance** | Control floor ≥ 0.063 msg/s per class under any app load (today 0). A flooder held to 4–10% of each first-hop relay. Idle apps cost 0; an active app gets 100% when alone (a reserved split would give 10%). | About 150 lines in `Wire.Flush`. Bursty legitimate users wait up to about 30–90 s beyond their allowance. 0 bytes. | `Enqueue(app, neighbour)` |
| 3 | **M4: scope (guild / group / friends / realm) + ephemeral class** | Raid-night app: **200 B/s per realm client → ~0** (4 B/s receive per raider). Guild-scope budget about 4–40 items per user-hour against 0.25 for realm. | ≤ 1 B per envelope. Breaks frozen kinds (needs a wave bump). Scoped data invisible outside scope. | teammate 2 and 3 |
| 4 | **M10: inbound shield 8,000 → 2,500 B/10 s, per-sender cap of 8 in `deferredIn`, 0–8 s post-lockdown jitter** | Rogue sender's accepted inbound 3.2× lower. One flooder ≤ 12.5% of the deferred buffer. Raid encounter-end burst about 120 frames in 1 s → about 15/s. | About 4 s average post-combat delay. Trivial code. | none |
| 5 | **M6: `app.Budget()`, `"budget"` event, per-app queue cap (8 entries / 1.2 KB) with `(nil, "busy", eta)`, `ttl`, `EstimateCost`** | Buggy app's 100-vote queue no longer blocks for about 260 s; 92 calls fail fast with an ETA. Apps can show their history horizon. | More API to document; apps must handle `"busy"`. | M1, M8 |
| 6 | **M11.1: author-first max-min GC** | Slug-splitting attacker's store share **16% → < 2%**. Keeps the existing 50× history win for light apps. | One more O(n log n) pass at capacity. | none |
| 7 | **M12: decide D3 (relay all, bounded); reject installer-only D2** | Niche app at q = 3% stays connected (D2 would fragment below q ≈ 4–7%). Carrying cost ≈ 0.6 B/s per 30 items/h niche app. | Bridges carry bounded foreign load. A shorter foreign TTL needs per-pool reconciliation. | M1, M2; teammate 3 for TTL |
| 8 | **M13: interest-ordered catch-up** | Time-to-useful cold join 17–50 → about 6–17 min (installed apps ≈ 1/3 of the store). | 2–4 B per S or B; leaks which apps a user runs. | teammate 2 |
| 9 | **M9: GossipSub-style scoring and graylist of direct senders** | A flooder is cut off before verify (≤ 5 ms/s CPU saved per flooder) and loses its relays. | Risk of false positives across versions. | M8, versioning |
| 10 | **M7: 2-bit congestion mark in beacon → `"congested"` state** | Converts expiry and reconciliation waste into deferral at the source under honest high load (unquantified; simulate). | 0–1 B per beacon; spoofable toward politeness. | M1, M6 |
| 11 | **M11.2 + M11.3: installed-app reservation, foreign store pool, deterministic eviction** | A Scrolls-only user keeps ≥ 1,050 slots. Removes a suspected GC/re-serve loop at the 1,500 boundary. | Loses "TRUST_DIRECT evicted last" as a local defence. Must not ship without per-pool digests. | teammate 3 |

**What will not help:** registering extra prefixes to get more server allowance (the prefix throttle is per prefix
[17]). The launch-gate politeness budgets are per client and not prefix-bound, and the server warns that "too
much data … on separate prefixes" can disconnect the client [17].

---

## References

[1] M. Shreedhar, G. Varghese. *Efficient Fair Queueing Using Deficit Round Robin.* SIGCOMM 1995 / IEEE/ACM ToN 1996. https://www.cs.bu.edu/faculty/matta/Teaching/cs655-papers/DRR.pdf ; summary of the O(1) quantum condition and latency vs WFQ: https://en.wikipedia.org/wiki/Deficit_round_robin
[2] T. Høiland-Jørgensen et al. *RFC 8290: The Flow Queue CoDel Packet Scheduler and AQM* (DRR++ new/old lists, sparse-flow priority, drop from largest queue). https://www.rfc-editor.org/rfc/rfc8290.html
[3] A. Ghodsi et al. *Dominant Resource Fairness: Fair Allocation of Multiple Resource Types.* NSDI 2011. https://usenix.org/conference/nsdi11/dominant-resource-fairness-fair-allocation-multiple-resource-types
[4] Linux `tc-htb(8)` (rate = guaranteed, ceil = borrow limit). https://man7.org/linux/man-pages/man8/tc-htb.8.html ; Traffic Control HOWTO, classful qdiscs (borrowing mechanics). https://www.iitk.ac.in/LDP/HOWTO/Traffic-Control-HOWTO/classful-qdiscs.html
[5] J. C. R. Bennett, H. Zhang. *Hierarchical Packet Fair Queueing Algorithms.* SIGCOMM 1996 / IEEE/ACM ToN 1997. https://www.cs.albany.edu/~mariya/courses/csi516F17/papers/TON-97-Oct.pdf
[6] B. Davie et al. *RFC 3246: An Expedited Forwarding PHB* (§2.10: EF "MUST include some means to limit the damage EF traffic could inflict on other traffic"). https://www.rfc-editor.org/rfc/rfc3246.html
[7] R. Bless. *RFC 8622: A Lower-Effort Per-Hop Behavior (LE PHB).* https://www.rfc-editor.org/rfc/rfc8622.html ; S. Shalunov et al. *RFC 6817: LEDBAT.* https://www.rfc-editor.org/rfc/rfc6817.html
[8] K. Ramakrishnan, S. Floyd, D. Black. *RFC 3168: The Addition of Explicit Congestion Notification (ECN) to IP.* https://www.rfc-editor.org/rfc/rfc3168.html (not re-fetched for this note)
[9] libp2p. *GossipSub v1.1 specification* (peer score P1–P7, thresholds, flood publishing, Accept/Reject/Ignore). https://github.com/libp2p/specs/blob/master/pubsub/gossipsub/gossipsub-v1.1.md
[10] D. Vyzovitis et al. *GossipSub: Attack-Resilient Message Propagation in the Filecoin and ETH2.0 Networks.* arXiv:2007.02754, 2020. https://arxiv.org/abs/2007.02754
[11] G. Chockler, R. Melamed, Y. Tock, R. Vitenberg. *SpiderCast: A Scalable Interest-Aware Overlay for Topic-Based Pub/Sub Communication.* DEBS 2007. https://pure.royalholloway.ac.uk/en/publications/spidercast-a-scalable-interest-aware-overlay-for-topic-based-pubs/
[12] V. Setty, M. van Steen, R. Vitenberg, S. Voulgaris. *PolderCast: Fast, Robust, and Scalable Architecture for P2P Topic-Based Pub/Sub.* Middleware 2012. https://hal.archives-ouvertes.fr/hal-01555561
[13] M. Castro, P. Druschel, A.-M. Kermarrec, A. Rowstron. *Scribe: A Large-Scale and Decentralized Application-Level Multicast Infrastructure.* IEEE JSAC 20(8), 2002. https://www.mpi-sws.org/~druschel/publications/Scribe-jsac.pdf
[14] Nostr. *NIP-01* (regular / replaceable / ephemeral / addressable kind ranges and relay storage rules). https://nips.nostr.com/1
[15] D. S. Callaway, M. E. J. Newman, S. H. Strogatz, D. J. Watts. *Network Robustness and Fragility: Percolation on Random Graphs.* PRL 85, 5468 (2000). https://arxiv.org/abs/cond-mat/0007300
[16] Bitcoin Core `INVENTORY_BROADCAST_PER_SECOND` (per-peer transaction-announcement rate limit; 7/s historically, increases proposed). https://delvingbitcoin.org/t/transaction-rate-limiting/2744/4 ; https://mirror.b10c.me/bitcoin-bitcoin/28592/ (the current default was not confirmed for this note)
[17] Warcraft Wiki. *API C_ChatInfo.SendAddonMessage* (per-prefix allowance 10, regains 1/s; whispers outside instances exempt; server-tunable; result codes). https://warcraft.wiki.gg/wiki/API_C_ChatInfo.SendAddonMessage
[18] ChatThrottleLib source, Ace3 (MAX_CPS 800, MSG_OVERHEAD 40, equal-share priorities with redistribution, round robin over pipes). https://raw.githubusercontent.com/WoWUIDev/Ace3/master/AceComm-3.0/ChatThrottleLib.lua

Internal sources: [phase3-research.md](../phase3-research.md) (§1 constraint arithmetic, §5c percolation, §5d
ideal-protocol cost), [`test/baselines/viability-859b35f.md`](../../test/baselines/viability-859b35f.md) (gate
numbers), `Wire.lua`, `Store.lua`, `Sync.lua` at the line ranges cited.
