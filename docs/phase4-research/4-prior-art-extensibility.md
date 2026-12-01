# Phase 4 research, part 4: prior art from shared scarce channels, and protocol evolution

**Question.** As more addons build on AzNet, each wanting to send its own messages and data, will the network hold
up? This part answers two narrower questions:

* **A.** What did other ecosystems learn, often at a cost, when many apps shared one scarce, rate-limited,
  small-frame channel?
* **B.** How can AzNet let new apps and new message types appear without a protocol change, and without
  "rusting shut"?

**Lane.** Teammates cover governance and fairness (1), bit-level encoding and crypto (2), reconciliation and the
data model (3), and the traffic model (5). This part touches those topics only where the prior art speaks
directly to them. It does not repeat the gossip and reconciliation survey in
[phase3-research.md](../phase3-research.md).

**Conventions.**

* **(fact [n])**: taken from a source I fetched for this report. The URL is in the reference list.
* **(fact, code)**: read from the AzNet sources in this repository at the time of writing.
* **(inference)**: my own reasoning or estimate.
* **(unverified)**: a claim I could not confirm from a fetched source. It is included because it is widely
  believed. Do not rely on it without checking.

Byte estimates follow the conventions of phase3-research §1: a 40 B charge per message, and 250 B frames.

---

## 0. The short version

1. **AzNet already has the right shape at the app level, but the wrong shape at the protocol level.**
   * Posts and replies for an app a node does not run are still stored and relayed. `parsePayload` accepts any
     valid slug (fact, code).
   * Every wire parser, however, is an anchored pattern over a fixed number of fields:
     * the `B` beacon (`Sync.lua:1316`)
     * the `E` envelope (`Wire.lua:193`, kind restricted to `[PRVD]`)
     * the `P` body (`Store.lua:492`)
   * An unknown kind is rejected with `"unknown kind"`. A `P` body with one extra field is rejected as
     `"malformed payload"` and negative-cached for 3,600 s (`Store.lua:1041`).
   * The version digit in the beacon is parsed and then ignored (`verS`, fact, code).
   * So today any extension is a hard fork. Old nodes silently drop the new beacons, which makes the new nodes
     invisible to them. They also refuse to store the new items, so their store digests never match those of new
     nodes again, and the anti-entropy keeps firing on every beacon (inference).
   * This is the ossification that TLS needed GREASE to undo [27a]. It is cheapest to fix **before** a large base
     of installed clients exists.
2. **The WoW addon ecosystem converged on one bandwidth arbiter per client.**
   * ChatThrottleLib is a single global instance; the newest loaded version wins.
   * It hooks every addon-send API, so it can measure traffic that bypasses it.
   * It splits 800 B/s between three priorities, gives each priority an equal share, and serves the pipes within
     a priority round-robin [6].
   * AzNet already acts as that arbiter for its own apps. This is the strongest argument for keeping one prefix,
     one scheduler and no raw-send API for apps.
   * AzNet's 140 B/s budget does not, however, see the other addons on the client.
3. **The closest prior art to "many apps, one tiny channel" is the Mary Sue Protocol (MSP)** [12]. Many RP
   addons share it. Its design:
   * two-letter field codes;
   * a version number per field;
   * conditional requests (`?DE1`) answered with "not updated" (`!DE1`);
   * empty replies for unknown fields;
   * reserved experimental namespaces (`X`, `Y`, `Z`);
   * explicit politeness rules: back off 300–360 s from a silent peer, and leave 10–15 s between repeated
     requests.

   The 10.2.7 PTR shows how fragile on-demand pull is. A throttle that Blizzard later called a bug made one RP
   profile take 60–90 s to load between two players, and about 20 min in crowded areas [13].
4. **Kind ranges that encode storage semantics** (Nostr NIP-01 [23a]) are the trick that lets relays handle kinds
   they do not understand. Nostr's classes are:
   * regular (stored);
   * replaceable (only the latest per `pubkey` + `kind` is kept);
   * ephemeral (not stored);
   * addressable (only the latest per `kind` + `pubkey` + `d` tag is kept).

   AzNet's P/R/V/D already map onto these classes. Making the class readable from the kind code lets relays store,
   replace, reconcile or drop an item for an app they have never heard of.
5. **Relaying what you do not understand is necessary for reach, and dangerous.**
   * Reach: small apps live on 1–5% of players, and phase 3 showed that this is below the percolation threshold
     when only those players relay. So app-agnostic relaying by every AzNet node is the price of reach for small
     apps (inference).
   * Danger: BGP passes on unrecognised optional transitive attributes [27c]. Malformed ones, forwarded by routers
     that never checked them, then reset sessions downstream. RFC 7606 replaced that with "treat-as-withdraw"
     [27d].
   * The AzNet rule should be: validate generically, relay opaquely, and on a malformed item drop the item and
     never the link.
6. **Feature negotiation in the beacon is cheap and proven.** Bitcoin has service bits and `sendaddrv2` [26a].
   BIP 324 uses 1-byte short IDs with a 13-byte fallback [26b]. A 2–3 B feature field in an 80 B beacon costs
   about 3% of beacon bytes (inference). It lets any pair of peers turn on a new encoding per link without
   splitting the network.

The ranked shortlist is in §6.

---

## 1. The transport facts every lesson depends on

| Fact | Source | Applies to Forever 1.60.1? |
|---|---|---|
| Prefix ≤ 16 chars; message ≤ 255 chars; NUL is not allowed | (fact [1]) | Yes (owner-verified: 255 is the working assumption in `client-limits.json`, but flagged unverified) |
| Per-prefix allowance of 10 messages, regenerating 1 msg/s, on all chat types (retail 10.2.7, Classic 4.4.0) | (fact [1]) | Yes. Forever runs the retail 12.x API (`client-limits.json`). The owner verified in game that 15 rapid GUILD sends give 10× result 0, then 5× result 3. The 1/s regeneration is not verified. |
| Whispers are exempt "outside of instanced content" | (fact [1]) | The open-world exemption is verified in game. The rule inside instances is not. |
| "All numbers are defaults and the server can change them at any time"; too much data at once on separate prefixes may disconnect | (fact [1]) | Yes (inference). This is a design input, not a constant. |
| `Enum.SendAddonMessageResult`: 0 Success … 3 AddonMessageThrottle, 4 InvalidChatType, 8 ChannelThrottle, 9 GeneralError, 10 NotInGuild (11.1.0), 11 AddOnMessageLockdown (12.0.0), 12 TargetOffline (12.0.0). "Success" means enqueued, not sent. | (fact [1]) | Yes. 3, 4, 11 and 12 exist on 1.60.1 (`client-limits.json`). |
| Trial and Veteran accounts can no longer send addon messages (Forever 1.60.1, 2026-11-04) | (fact [1]) | **Yes.** Those clients can receive but never relay, which lowers effective relay adoption (inference). |
| CHANNEL is allowed on retail and disabled on Classic. SAY and YELL are Classic only and "subject to heavy throttling". | (fact [1]) | YELL returns 4 on Forever (verified). CHANNEL is unusable. |
| `C_BattleNet.SendGameData` returns the same result enum, including 3 AddonMessageThrottle and 8 ChannelThrottle | (fact [4]) | Yes (inference: the API is listed for Forever 1.60.1). So BNet **is** throttled server-side, while `Wire.lua` gives BNET only a byte bucket. |
| Legacy `BNSendGameData` text is "Limited to 4078 bytes or less"; delivery order is not guaranteed | (fact [3]) | **Unverified on Forever.** ChatThrottleLib still caps its BNet path at 255 B, "intentionally limited" [6]. |
| Prefix registration can fail with `MaxPrefixes`; the limit is not documented | (fact [2]) | Yes |

**Lesson 1.1: treat the limits as a moving target (inference, supported by [1] and [13]).**

* Blizzard has tightened the throttle five times: Classic 1.13.4, retail 10.0.2 (RAID), 10.2.0 (PARTY), 10.2.7
  (all chat types) and Classic 4.4.0 [1].
* At least once (the 10.2.7 PTR) a change broke the RP ecosystem before it was called a bug [13].
* AzNet budgets its own traffic far inside the server limits: 0.19 msg/s per class against 1 msg/s per prefix.
  That margin is the right posture, and it is the main reason why adding apps inside AzNet does not risk
  server-side throttles (inference).
* Recommendation (cheap): treat result 3 and 8 as a congestion signal. Back off multiplicatively per chat type
  and recover slowly, instead of assuming fixed constants. Account BNET against a message bucket too, because the
  API can now return throttle codes [4].

---

## 2. Prior art A: the WoW addon ecosystem

### 2.1 ChatThrottleLib (CTL): one arbiter per client

**What it does (fact [6], CTL v32 in Ace3).**

* **Rate constants:**
  * `MAX_CPS = 800`: "2000 seems to be safe if NOTHING ELSE is happening. let's call it 800."
  * `MSG_OVERHEAD = 40`: a "Guesstimate overhead for sending a message".
  * `BURST = 4000`: "WoW's server buffer seems to be about 32KB … seen disconnects on _some_ servers."
  * `MIN_FPS = 20`: below that frame rate, CTL halves its rate and stops bursting.
* **One instance per client.** CTL lives in `_G.ChatThrottleLib`. The newest loaded copy wins
  ("There's already a newer (or same) version loaded. Buh-bye.").
* **It sees traffic that bypasses it.** It installs `hooksecurefunc` on `C_ChatInfo.SendAddonMessage`,
  `SendChatMessage`, `SendAddonMessageLogged` and `C_BattleNet.SendGameData`, so "we can measure unpiped traffic
  and avoid overloads". Bypassing bytes are deducted from its shared budget.
* **Priorities.** There are three: `ALERT`, `NORMAL` and `BULK`. Each gets "an equal share of available bandwidth
  when fully loaded". Bandwidth left by empty priorities is reclaimed by the others.
* **Pipes.** Within a priority, pipes take turns round-robin. A pipe is keyed by `queueName or prefix`.
* **Throttle results.** On `AddonMessageThrottle`, the pipe moves to a blocked ring, which is re-linked every
  0.35 s.
* **Startup and zoning.** CTL clamps very hard for the first 5 s and after zoning: "the rate limiter is touchy
  after login".
* **BNet.** CTL caps BNet at 255 B and WHISPER only.

**Scenario it solves.** Dozens of independent addons (boss mods, meters, loot, RP) on one client, none of which
knows the others' traffic. They overflowed a server buffer that was never documented, and the penalty was a
disconnect.

**What it cost them (inference from the comments).** The constants are folklore: "guesstimate", "seems to be",
"seen disconnects on _some_ servers". They were tuned by players getting disconnected. The equal share per
priority means that a BULK sender can still take one third of the bandwidth whenever ALERT and NORMAL are busy.

**What it means for AzNet.**

1. **AzNet is CTL for its own apps, and should stay that way.** If every app sends through `AzNet.Publish*` and
   no app gets a raw-frame API, AzNet keeps the property that CTL had to retrofit with hooks: one scheduler sees
   all traffic on the mesh. The 40 B overhead and the 600 B burst in `Wire.lua` already mirror CTL's model.
2. **AzNet is blind to the rest of the client (fact, code).** Its 140 B/s bucket counts only its own traffic. In
   a raid, DBM, BigWigs, WeakAuras, Details! and RCLootCouncil all use CTL or AceComm. CTL will count AzNet's
   sends against their 800 B/s through its hooks, so AzNet's traffic delays boss-mod messages. AzNet does not
   see theirs.
   * AzNet pauses in lockdown, which removes most of the conflict during encounters.
   * Raid trash, raid assembly and town crowds remain.
3. **A cheap politeness hook (inference).**
   * **Read-only coupling.** If `_G.ChatThrottleLib` exists, read its queue state, for example whether any
     `ALERT` or `NORMAL` ring is non-empty, or whether its `avail` is low. Defer AzNet's own bulk class
     (catch-up, S summaries) while other addons are queueing.
   * **Self-hooking.** Alternatively, install the same read-only `hooksecurefunc` hooks and deduct other addons'
     bytes from AzNet's own burst. This is cheaper and more robust than reading CTL internals.
   * **The model.** This is Meshtastic's "polite" threshold (§3.1) applied to the client.
   * **Win.** Fewer complaints that AzNet "breaks my boss mod". This is a social risk to adoption, and it grows
     with every app on AzNet, because AzNet's aggregate share grows.
   * **Cost.** About 30 lines of Lua and a hook per send, with no wire change.
   * **Risk.** Hooks run on every addon send in the client and must stay O(1) and never error. A `pcall`-free
     hook body is safest.
4. **Do not give each AzNet app its own prefix (inference).**
   * What it would buy: the server's per-prefix allowance of 10 burst plus 1/s would multiply.
   * Why that is not needed: AzNet's own 0.19 msg/s is the binding limit, not the server's 1 msg/s.
   * What it would cost:
     * a split of the mesh into prefix islands;
     * a `MaxPrefixes` failure mode [2];
     * the wiki warns that bursts across separate prefixes can disconnect [1].

### 2.2 AceComm-3.0, LibSerialize, LibDeflate, LibCompress, Chomp

**AceComm (fact [7]).**

* **Splitting.** Messages over 255 B are split into 254 B parts, each tagged with a control byte: `\001` first,
  `\002` next, `\003` last. `\004` escapes payloads that start with `\001`–`\009`.
* **Reassembly.** Parts are reassembled per `prefix \t distribution \t sender`. Orphan "next" and "last" parts
  are silently discarded.
* **Ordering.** All parts use one CTL priority to keep their order. Each sends with `queueName = prefix`.
* **What it lacks.** There is no message ID. This works only because a sender's messages arrive in order on one
  distribution, so two interleaved multipart messages from the same sender on the same prefix and channel would
  corrupt each other (inference).

AzNet's `C` frames carry a `msgId`, an index and a total (fact, code). That design is strictly better for a mesh,
where frames for one item can arrive over different paths.

**LibSerialize and LibDeflate (fact [8], [9]).**

* **The common pipeline** is `Serialize → CompressDeflate → EncodeForWoWAddonChannel`.
* **Uncompressed data.** LibSerialize warns that the channel encoding "will likely inflate the size of the
  serialization by a considerable amount" when no compression is used, and suggests a custom codec instead.
* **Preset dictionaries.** LibDeflate supports them through the `*WithDict` functions:
  * at most 32,768 B, checked by length and Adler-32;
  * about 50× the input size in memory while the dictionary is built;
  * "Decompression and compression must use the same dictionary", so changing the dictionary breaks
    compatibility between versions.

**LibCompress (fact [10], search summary).** Its 7-bit encoding for the addon channel enlarges data by about 14%.

**Chomp (fact [11]).** Chomp is a "more advanced rewrite" of CTL from the RP-addon community. Its additions are
BNet messaging and throttling, "advanced prefix handling" and message splitting. It must load before
`PLAYER_LOGIN`.

**Lessons for AzNet.**

* **Deflate-style compression cannot help frames this small without a preset dictionary.** That matches AzNet's
  49-token `PackText` (inference).
  * A per-app dictionary is attractive: Scrolls prose and an LFG app's fields have different vocabularies.
  * It is also a **versioned artifact**. It has to be negotiated (§4.4 feature bits) or frozen per kind code,
    exactly like LibDeflate's warning.
  * The encoding detail is teammate 2's lane.
* **The community already built a second arbiter (Chomp) because the first one lacked features** (BNet). Lesson
  (inference): if AzNet's scheduler cannot express what an app needs, such as a latency class or a
  single-recipient whisper, the app will bypass AzNet with its own prefix. Then AzNet loses the "one arbiter"
  property of §2.1. AzNet should expose an explicit traffic class per app message type (bulk, normal, urgent or
  ephemeral) rather than forcing everything into a post.

### 2.3 How large addons talk: DBM, BigWigs, WeakAuras, Details!, RCLootCouncil

* **Version checks are one of the oldest uses of addon comms.**
  * BigWigs has `/bwv` to "query the raid for what version of BigWigs your members have" (fact [29]).
  * DBM tells players that someone in their group runs a newer build (search summary, unverified on prefixes and
    timings).
  * Pattern: version state is exchanged on group join or login and is mostly idle afterwards. That is exactly a
    beacon field.
* **WeakAuras sharing** sends large serialized, compressed strings at BULK priority on user action (unverified).
  The 10.2.7 PTR thread lists "WeakAuras string sharing" and Details! among the affected addons [13].
* **RCLootCouncil** (unverified) broadcasts loot sessions to the raid and keeps history by checksum. A companion
  addon "broadcasts a checksum over the guild addon channel" (search summary).
* **Lesson (inference).**
  * The traffic of big addons is dominated by **idle-time presence and version state** plus **user-triggered bulk
    transfers**, not by steady streams.
  * For AzNet's multi-app future the matching primitives are:
    * a per-app **presence and version bit** in the beacon (§4.4);
    * a **pull-on-demand bulk class** that never preempts anti-entropy for small items.
  * AzNet should offer both so that such addons have a reason to use AzNet instead of their own prefix.

### 2.4 The Mary Sue Protocol (MSP): the closest analogue

**What it does (fact [12]).**

* **One protocol, many addons.** It is a shared protocol for RP addons (MyRolePlay, flagRSP, XRP, TRP3 through
  compatibility). The base prefix is `MSP`, with `MSP\1`, `MSP\2` and `MSP\3` for multi-part messages. The `\1`
  byte separates chunks inside a packet.
* **Fields.** Each field is a two-letter code (`NA` name, `DE` description, `CU` current status, `VP` protocol
  version, `VA` addon versions, and others), with an optional **version number per field** (`NT2=<text>`).
* **Conditional requests.** A request is `?DE1`. A peer that already has version 1 is answered `!DE1`
  ("not updated"). Version 0 means unconditional.
* **Composite version.** `TT` is an empty composite field whose version increments whenever any tooltip field
  changes. One request (`?TT`) therefore revalidates eleven fields.
* **Unknown fields** are answered empty, with no version. Fields starting with `X`, `Y` or `Z` are reserved.
* **Politeness rules:**
  * if a character has never answered, send nothing more to it for 300–360 s;
  * leave at least 10–15 s between repeated conditional requests for one field;
  * batch replies.
* **Cooperation in the client.** All MSP addons check the global `msp_RPAddOn` so that two of them do not run at
  once.

**Scenario.** Many independent addons from different authors exchange per-character profiles over one channel.
Each addon adds fields without breaking the others.

**What it cost them.**

* MSP is **pull-on-demand**. Every profile view becomes a request and a response, so it is the most
  throttle-sensitive design possible.
* When the 10.2.7 PTR throttled addon comms, profiles took 60–90 s to load one-on-one and "upwards of 20 minutes"
  in crowds [13]. Blizzard called it a bug [13].
* The protocol has no integrity or authorship. A field is whatever the sender says (inference). This is fine for
  RP flavour text. It is not fine for votes.

**What it means for AzNet.**

1. **Per-field (per-key) versions plus conditional fetch.**
   * Many future AzNet apps will hold **per-player state**: an LFG listing, a profile, a gear summary, a
     profession list, a "currently doing X" status. For such state the right shape is MSP's: a replaceable item
     keyed `(author, app, key)` with a monotonic version, plus a summary version (the `TT` trick) that
     revalidates many keys with one comparison.
   * AzNet's `V` is already a last-writer-wins (LWW) slot keyed `(target, author, kid)`. The generalisation is a
     "replaceable" storage class for any app (§4.2).
   * **Win (inference):** an unchanged profile costs one version comparison (a few bytes in the digest or
     sketch) instead of a re-send. This is how per-player data can scale with app count without scaling the
     bytes.
2. **Unknown-field rule.** MSP answers unknown fields "empty, no version". For a gossip mesh the equivalent is
   *carry unknown fields opaquely and do not interpret them*. MSP is request-response, so it never had to relay
   (§4.1).
3. **Reserved experimental namespace.** `X`, `Y` and `Z` let authors test without colliding. AzNet's equivalent
   is a reserved range of kind codes or app tags for development. Meshtastic's `PRIVATE_APP = 256`
   (256–511) [15][16] is the same idea.
4. **Write politeness rules into the spec, not just the code.** MSP's backoff numbers are part of the protocol,
   so every implementer follows them. AzNet's Trickle and backoff constants live in `Sync.lua`. If third parties
   ever reimplement AzNet, which is likely for alternative clients or forks (inference), they need the same
   rules in [SDK.md](../../SDK.md) §8.3.
5. **Possible interop target (inference).** An AzNet "rp-profile" app could map MSP field codes 1:1. That would
   give MSP users signed, store-and-forward profiles that reach players who are not currently online. It is a
   concrete app that would exercise the replaceable class.

---

## 3. Prior art A: low-bandwidth meshes

### 3.1 Meshtastic

**What it does.**

* **App ports (fact [15][16]).** Every packet carries a `portnum` naming the app:
  * 0–63 for core use;
  * 64–127 for registered third-party apps, registered by pull request to `portnums.proto`;
  * 256–511 for private apps, with `PRIVATE_APP = 256` usable without rebuilding the protobufs;
  * everything else reserved, and `MAX = 511`.

  Examples are `TEXT_MESSAGE_APP` 1, `POSITION_APP` 3, `STORE_FORWARD_APP` 65, `TELEMETRY_APP` 67 and
  `ATAK_PLUGIN` 72.
* **The header and the payload (fact [17]).**
  * The header is a 16-byte cleartext header: destination 4, sender 4, packet ID 4, flags 1 (3 bits of
    HopLimit, 3 bits of HopStart, WantAck, ViaMQTT), a channel hash, next-hop 1 and relay node 1.
  * The payload is ≤ 239 B. Only the SubPacket is encrypted, and the `portnum` sits **inside** it, so relays
    relay without knowing the app.
* **Managed flooding (fact [17]).**
  * A node listens before rebroadcasting. If it hears another node rebroadcast the packet, it stays silent.
  * The contention window depends on SNR, so far nodes flood first, and it grows with channel utilisation.
  * `ROUTER` roles always rebroadcast.
  * In 2.6, next-hop routing was added for direct messages; it is learned from relays seen on the return path.
* **Interval scaling (fact [17]).**
  * Default broadcast intervals are: NodeInfo every 3 h; telemetry and position every 1 h (12 h for routers).
  * Above 40 online nodes they are scaled by `1 + (N − 40) · 2^SF / (BW_kHz · 100)`. For example, 1 h becomes
    about 168 min at 62 nodes on LongFast.
* **Airtime gates (fact [18]).**
  * `isTxAllowedChannelUtil(polite)` allows a send only when channel utilisation is below
    `polite_channel_util_percent` for background traffic, or below `max_channel_util_percent` otherwise.
  * `isTxAllowedAirUtil` caps the node's own TX share over a rolling hour at
    `regionDutyCycle · polite_duty_cycle_percent / 100`.
  * Third-party write-ups put the thresholds at 25% (polite) and 40% (unverified constants).

**Scenario.** One shared low-bandwidth radio channel, a dozen built-in modules plus third-party apps, all
broadcasting periodically, and meshes that grew from tens to hundreds of nodes.

**What it cost them (inference from the features they had to add).**

* Each of these fixes came after large meshes congested: interval scaling with node count, the polite thresholds,
  `ROUTER_LATE`, next-hop routing in 2.6, and keeping some ports off public MQTT (`RANGE_TEST`,
  `DETECTION_SENSOR` since 2.2.9 [16]).
* Periodic app beacons were the dominant problem, not user messages.

**What it means for AzNet.**

1. **An app tag inside a generic envelope is the standard answer to "many apps".**
   * The cost is 1–2 B (a varint portnum).
   * AzNet's app slug is 1–16 B plus a tab (fact, code), for example `scrolls\t` = 8 B. A compact app tag is the
     same idea; see §4.3 for the cost and benefit.
2. **Relaying blind (the port sits inside the encryption) is what lets new apps get mesh-wide reach on day one.**
   * The price: relays cannot do **per-app** fairness or policy. That is why Meshtastic's controls are per node
     (duty cycle) and per role, not per app.
   * AzNet payloads are plaintext and signed, not encrypted. So AzNet can see the app tag while relaying and can
     do per-app fair share. Teammate 1 covers how. Keep the tag in cleartext, in the generic part of the
     envelope (inference).
3. **Polite versus maximum thresholds give a two-class admission rule.**
   * Background or periodic traffic (beacons, catch-up, app presence) yields at a lower congestion level than
     user-initiated traffic (a post, a vote).
   * AzNet's three priority queues are close, but they share one bucket.
   * A rule such as "LOW may use the bucket only while it is above 50%" is a cheap analogue (inference).
4. **Scale periodic app traffic by local crowd size.** AzNet already does this for its bridges
   (`floor(1050/gCrowd)%`) and for Trickle. Every per-app periodic message, such as app presence or a
   heartbeat-style "I offer X", must obey the same crowd scaling. Otherwise N apps × M players breaks the flat
   per-client cost (inference). This is a hard rule for the multi-app SDK: **apps must not own timers that send**.

### 3.2 Reticulum and LXMF

**What it does (fact [19]).**

* **Destination names.** A destination is named `app_name.aspect.aspect…` and appears on the wire as SHA-256
  truncated to 128 bits (16 B). For single destinations the public key is appended as an aspect before hashing.
* **Announces.**
  * Duplicate announces are ignored.
  * An announce is forwarded at most m + 1 times (m = 128 by default), with a random delay.
  * Announces are prioritised by hop count.
  * A queued announce is replaced by a newer one only if its app data changed.
  * Announce processing may use at most 2% of an interface's bandwidth, configurable per interface.
* **Packets.** The MTU is 500 B, the header 2 B, each address 16 B and the context 1 B. An announce is 167 B
  on the wire.
* **Transport nodes** forward by destination hash only.

**Lessons.**

* **Hashing a hierarchical app name to a fixed-width tag removes the need for a central registry.** Collisions are
  negligible at 128 bits. At 16–24 bits collisions are possible but harmless if the tag only routes and the
  receiving app re-checks (inference, §4.3).
* **A hard cap on the share of control-plane traffic** (2% for announces) is a simple fairness rule between the
  control plane and the data plane. For AzNet, a cap on the share of app presence and announcement traffic is
  the analogue (for example, ≤ 10% of the bucket; inference).
* **"Replace a queued announce only if its data differs"** is the outbound-queue form of MSP's "not updated".
  AzNet already supersedes stale answers in its queue (phase 3, fact from phase3-status). Extend it to per-app
  replaceable items.

### 3.3 LoRaWAN duty cycle and The Things Network fair use

**What it is (fact [20]).**

* **Regulated duty cycles.** EU868 limits are set per sub-band: 0.1%, 1% or 10%.
* **TTN's fair-use policy** on its shared sandbox adds a social cap on top: **30 s of uplink airtime per
  device per 24 h**, and **10 downlinks per device per 24 h**.

**Lesson (inference).**

* A shared commons gets a **per-device daily budget** on top of the physical rate limit. The physical limit
  prevents collisions. The daily budget prevents one heavy user from consuming a commons that is free for
  everyone.
* AzNet's per-author P/R quotas (20/80 per app, 60/240 global, fact [SDK.md §6.1]) are the storage form of the
  same rule.
* A per-app **daily byte or item budget per author** is the bandwidth form. It is enforced where it can be
  checked: at relays, by counting items per `(author, app)` per day.
* This belongs to teammate 1. The prior art says such caps are normal and accepted by users, provided that they
  are published.

### 3.4 Bluetooth Mesh

**What it does.**

* **Mesh 1.0** used managed flooding. Mesh 1.1 adds **directed forwarding**: only nodes on a path relay. It also
  adds **subnet bridging** and an **Opcodes Aggregator** that packs several access messages into one (fact [21b]).
* **Opcodes are variable length** (fact [21a]):
  * 1 octet (`0xxxxxxx`) for the most common SIG messages;
  * 2 octets (`10xxxxxx …`) for other SIG messages;
  * 3 octets (`11xxxxxx` + a 16-bit company ID) for vendor messages.

  Vendor models "must be tied to a Company ID".
* **Relaying with keys (unverified, not re-fetched).** TTL, relay, heartbeat and the network message cache are
  standard Mesh Profile features. Relays need only the network key, not the application key, to relay.

**Lessons (inference).**

* **Variable-length codes** give the frequent core kinds the shortest codes and vendor apps longer namespaced
  codes. This is the right byte trade for AzNet's kind field. Core P/R/V/D and beacon fields stay at 1 byte; an
  app gets a longer tag.
* **Aggregation of small messages** is AzNet's `M` frame. Mesh 1.1 found it worth standardising; AzNet already
  has it.
* **Directed forwarding after managed flooding** is the same path AzNet took with elected bridges.

### 3.5 SCHC (RFC 8724) and 6LoWPAN-style header compression

**What it does (fact [22]).**

* **A shared static context.** Both ends hold a static set of rules. A RuleID on the wire names the rule.
* **Per-field compression actions:**
  * *not-sent*: the receiver restores the value stored in the rule;
  * *value-sent*: the field is sent in full;
  * *mapping-sent*: the sender sends an index into a list;
  * *LSB*: the sender sends only the low bits.
* **Fallback.** If no rule matches, the packet goes out uncompressed under a dedicated RuleID.
* **No resynchronisation traffic**, because the context never changes at run time.

**Lesson (inference).** This is the formal version of what AzNet does ad hoc: 2-character scope tags, `PackText`
tokens, and omitting the addressee on WHISPER.

* The useful SCHC ideas for many apps are:
  * **mapping-sent for the app tag**: an index into a list of well-known apps shipped with AzNet, falling back
    to the full slug;
  * **a dedicated "uncompressed" escape**, so that the compressed path never blocks new values.
* The cost is a static table that must be versioned with the protocol. That is acceptable, because AzNet ships
  as one addon.
* Bit-level detail is teammate 2's.

---

## 4. Prior art A: decentralised social and replication systems

### 4.1 Nostr

**What it does (fact [23a]).**

* **Events.** Every event has `id`, `pubkey`, `created_at`, `kind` (0–65535), `tags`, `content` and `sig`
  (64-byte Schnorr).
* **Kind ranges encode storage semantics:**
  * **regular** (1000–9999, 4–44, 1, 2): stored;
  * **replaceable** (10000–19999, 0, 3): only the latest per `pubkey` + `kind` is kept;
  * **ephemeral** (20000–29999): not stored;
  * **addressable** (30000–39999): only the latest per `kind` + `pubkey` + `d` tag is kept.
* **Tie-break.** For replaceable events with equal timestamps, the lowest `id` wins.
* **Indexing.** Single-letter tags are indexed by relays.
* **The kinds table** lists about 180 rows and is "not exhaustive". It points to an external YAML registry of
  kinds. Each app "picks the subset relevant to its use case" (fact [23c]).
* **NIP-77 negentropy.** This is range-based set reconciliation scoped to the set of events that match a filter
  (fact [23b]).

**Scenario.** Thousands of independent clients and apps, with relays that are general-purpose and know nothing
about most kinds.

**What it cost them (inference).**

* Kind collisions and duplicated conventions are common. The README's acceptance criteria favour "no more than
  one way of doing the same thing" [23c], which shows the problem exists.
* Relays store everything they accept, which is why relay operators added policies: paid relays, size limits.
* "These are just conventions and relay implementations may differ" [23a]. Storage behaviour is a convention,
  not enforced.

**What it means for AzNet: the most important mechanism in this report.**

* **Storage class in the kind code.** AzNet's four kinds already are four storage classes:

  | AzNet kind | Storage class |
  |---|---|
  | P, R | regular |
  | V | addressable (LWW per `(target, author, kid)`) |
  | D | tombstone |

* **Generalise it.** Encode the class in the kind code (one byte, or a range of a one-byte code). Then a relay
  that does not know app kind 0x4B still knows how to:
  * **validate it generically**: signature, timestamp window, size bound, PoW requirement per class, and quota
    per `(author, class, app)`;
  * **store it, replace it, or not store it**;
  * **include it in the digest and sketch, or exclude it**. Ephemeral items are never in the digest.
* **Wins (inference).**
  1. New apps and new item types need no protocol change. They need only a new code inside a known class.
  2. Old and new nodes keep **identical digests** for every class they both know. With an opaque store they keep
     identical digests for all items, so version skew no longer causes perpetual reconciliation (see §5.1).
  3. Ephemeral items, such as "LFG now", "I'm at the bank" or live status, cost one broadcast and **zero
     anti-entropy**. Without an ephemeral class, every app is tempted to publish its transient state as a P item.
     That state then lives in 1,500-item stores for 14 days and is reconciled forever.
* **Costs.**
  * Generic validation must be complete enough that relays can hold the line against spam without app
    knowledge. In practice that means the per-class PoW and quotas already in `IngestEnvelope`.
  * App-specific validation, such as "is this a legal LFG role", runs only at app nodes. A relay may therefore
    store items that app nodes later reject. These items are bounded by quotas, and they waste store space but
    break nothing.
  * Security: see §5.3.

### 4.2 Secure Scuttlebutt (SSB): feeds and Epidemic Broadcast Trees

**What it does (fact [24]).**

* **Feeds.** Peers replicate per-author append-only feeds through `createHistoryStream`. A client replicates
  feeds up to 3 hops out on the follow graph and shows those up to 2 hops out.
* **EBT replication.** EBT is "loosely based on the push-lazy-push multicast tree protocol":
  * peers exchange vector clocks per feed (−1 means "do not replicate");
  * a feed is requested from **one peer at a time**, with a timeout before trying another;
  * feeds unchanged since the peer's last clock are left out ("request skipping").
* **Content types.** `content.type` "allows applications to filter out message types they don't understand".
* **Onboarding.** Fetching whole feeds from the first message was "a major friction point for onboarding new
  users".

**What it cost them (inference).**

* Replicating **everything a followed author wrote, for every app**, made onboarding slow and storage large.
  SSB later moved toward partial replication (metafeeds, per-app sub-feeds).
* The lesson: if all apps share one per-author log, the cost of the heaviest app lands on everyone who follows
  that author.

**What it means for AzNet.**

* AzNet has no per-author log; it has a capped set store (fact). That avoids SSB's onboarding cost.
* It inherits the multi-app version of the problem, though. One shared store (1,500 items) and one digest mean
  that a heavy app raises catch-up cost for everyone. AzNet's per-app fair-share GC addresses storage. Bandwidth
  fairness is teammate 1's lane.
* **Request skipping** is the same idea as AzNet's "digest matches → no sync" (fact, code). The multi-app
  extension is **per-app or per-class sub-digests**: two peers that share only Scrolls should not reconcile
  because an LFG app differs.

  | | Per-class sub-digests | Per-app sub-digests |
  |---|---|---|
  | Cost | 3 B (`sum16`, `count8`, as in `shardDig3`) per class in the beacon | Only feasible for the top few apps |

  Teammate 3 owns this. The prior art supports it.

### 4.3 Briar and Bramble (BSP)

**What it does (fact [25], search summary of the spec).**

* **Groups.** Data lives in groups whose ID is derived from the **client ID, the client major version** and a
  descriptor. So different major versions of an app use **different groups**, while minor versions share them.
* **Records.** Sync works by ACK, MESSAGE, OFFER and REQUEST records (OFFER and REQUEST carry message IDs).
  Messages are only shared in groups that both contacts share.

**Lesson (inference).**

* **Putting the major version into the namespace** makes incompatible app versions safe: they cannot see each
  other's data. It also splits the app's audience. That is fine for Briar, a contact-to-contact system. For
  AzNet it would halve the reach of an app on every major bump.
* **Share only what both sides subscribe to** protects non-users completely. It also means an app with 2%
  adoption **percolates only through its own 2%**. Phase 3 showed that this is below the threshold for
  cross-guild reach.
* AzNet should therefore keep **app-agnostic relaying**, which is the opposite of Briar. It should borrow
  Briar's major-version-in-namespace rule only as an app's own choice: the app tag may include a major version
  when the app wants a clean break.

### 4.4 Bitcoin P2P

**What it does.**

* **`addrv2` (BIP 155, fact [26a]).**
  * It is negotiated by sending `sendaddrv2` between `version` and `verack`. To older peers a node "keep[s]
    sending the legacy addr message".
  * Each address has a network ID byte and a varint length, capped at 512 B ("Clients SHOULD reject messages
    with longer addresses, irrespective of the network ID").
  * New IDs "MUST be reserved in a new BIP".
  * "Clients SHOULD NOT gossip addresses from unknown networks" because they cannot validate them.
* **v2 transport (BIP 324, fact [26b]).**
  * Message types are **1 byte** (IDs 1–28 assigned) or `0x00` followed by a 12-byte ASCII name. Short IDs save
    3 B per message, and the spec recommends them for types "sent more than once per direction per connection".
  * Receivers must accept either encoding, and "behavior should not depend on which of the two encodings is
    received".
  * The version packet's content is "reserved for future versions" and is ignored today.
* **Erlay (BIP 330, fact [26c]).** Negotiated by `sendtxrcncl` (version, salt) before `verack`. Peers flood only
  where needed and reconcile with minisketch at 4c bytes for capacity c. Already covered in
  [phase3-research.md](../phase3-research.md).
* **Service bits** in `version` advertise capabilities, and unknown message types are ignored by Bitcoin Core
  (unverified, from general knowledge; not re-fetched).

**What it cost them (inference).**

* A decade of soft-fork discipline: every change has to be invisible to, or tolerated by, old nodes.
* `addr` needed a whole new message (`addrv2`) because the old format had a fixed 16-byte address and no room.
  That is the cost of a format with no extension point.

**What it means for AzNet.**

1. **Negotiate per link, never per network.**
   * The beacon is AzNet's `version` message. A small **feature field** lets any two peers switch on a new
     encoding between themselves, for example a compact app tag, dictionary v2, or BNet frames larger than
     250 B. Old peers see nothing new.
   * AzNet needs this the moment it wants to change any encoding (§5.2).
2. **The dual encoding of BIP 324** (short code, or escape plus long name) is exactly the right shape for
   app tags. Frequent apps get a 1-byte code from a static table shipped in AzNet. Any other app uses
   escape + slug. Receivers must treat both identically.
3. **"Do not gossip what you cannot validate"** applies to unknown *kinds* only if they cannot be validated
   generically. With storage-class kind codes (§4.1), everything except app semantics *can* be validated
   generically: signature, PoW, size, timestamp, quota. That is what makes opaque relaying safe enough (§5.3).

---

## 5. Topic B: extensibility and protocol evolution

### 5.1 Where AzNet's extension points are today (fact, code, unless marked)

| Surface | Current parser | Behaviour on anything new |
|---|---|---|
| Prefix | `prefix ~= A.PREFIX → return` (`Wire.lua:593`) | A new prefix is a separate network |
| Frame tag | `handlePayload` matches `B\t`, `S\t`, `W\t`, `K\t`, `E\t`; anything else falls through | An unknown tag is **silently ignored** (good: must-ignore) |
| `B` beacon | `^B\t(%d+)(%u%d)\t…\t([^\t]+)\t?([^\t]*)$`, at most one optional trailing field | **A 9th field makes the whole beacon fail to match → silently dropped.** The peer becomes invisible to the old node (inference from the pattern) |
| Beacon version | `verS` captured, never compared | No way to signal or react to versions |
| `E` envelope | `^E\t([PRVD])\t…\t(.*)$` | **An unknown kind → `nil` → dropped.** Not stored, not relayed |
| `IngestEnvelope` | kind ∉ {P,R,V,D} → `"unknown kind"` | Rejected |
| `P` body | exactly 5 tab fields, anchored | **An extra field → `"malformed payload"` → negative-cached 3,600 s** (`Store.lua:1041`) |
| `R` body | the 4th field is `(.*)$` | Extra raw-tab fields are absorbed into the body text. They are stored, but they would display as body garbage (inference) |
| App slug | any valid `[a-z0-9_-]{1,16}` | **Unknown apps are stored and relayed** (good: app-agnostic) |
| Signed string | `AzNet-Env-v2 \n scope \n kind \n author \n kid \n ts \n pow \n bodyWire` | The domain separator already carries a version (good) |

**Consequence (inference).** Every protocol change is a hard fork today, and it hurts in a way that is specific to
gossip.

* **The failure is silent.** Old nodes drop new beacons, so new nodes disappear from their peer view.
* **The failure is persistent.** Old nodes reject new items, so their digest and sketch differ from new nodes'
  for as long as both versions are online.
  * Every beacon exchange between an old and a new node then looks out of sync.
  * The peel finds items the old node "needs", sends them, and the old node rejects them, possibly
    negative-caching them. On the next beacon this repeats.
  * This is a **version-skew sync storm**, bounded only by the existing backoff and the negative cache.
  * The phase 3 gate never tested it, because every simulated node runs one version (inference; worth a
    scenario).

AzNet ships as one addon, so the "third-party parsers ossify the wire" risk is smaller than in TLS. Apps get
decoded views, not frames (fact, SDK §1). The installed base of **old AzNet versions** is the risk. WoW players
update addons irregularly (unverified; CurseForge and WowUp auto-update reduce the lag). Alternative or forked
AzNet implementations and sniffing tools are a smaller, later risk.

### 5.2 Mechanisms, with wins and losses

#### M1. A must-ignore rule for trailing and unknown fields (protobuf, QUIC transport parameters, TLS extensions)

**Prior art.**

* **Protobuf.** Unknown fields are "well-formed … data representing fields that the parser does not recognize".
  Proto3 **preserves them when parsing and re-serialises them**. Field numbers are never reused, and deleted
  numbers are `reserved` (fact [28]).
* **QUIC.** Transport parameters use (id, length, value) encoding. Endpoints must ignore unknown transport
  parameters (unverified wording, RFC 9000 §7.4.2, not re-fetched). Values `31·N + 27` are reserved and never
  assigned (fact [27b], §22.3). By contrast, **an unknown frame type is a connection error** (`FRAME_ENCODING_ERROR`,
  fact [27b] §20.1), because frame types are negotiated end-to-end.

**For AzNet.**

* **Every parser should accept and ignore additional trailing tab-fields:** B, S, W, E (after `bodyWire`'s known
  fields) and the P/R/V/D bodies.
* **Fields a node does not understand must be kept** inside the signed `bodyWire` and relayed unchanged. They are
  covered by the signature already, because the whole `bodyWire` is signed.
* **Do not negative-cache an item only because it has unknown extra fields.**
* **Why gossip must be lax here, unlike QUIC frames.** In AzNet the sender and the receiver never negotiate: an
  item written by a new node reaches an old node three hops away. So the QUIC split ("strict where negotiated,
  lax where not") points to *lax* for item bodies and beacon fields. Strict is acceptable only for frame types
  sent after a per-link feature handshake (M4).

**Win.** Every later change, such as a new beacon field, a new body field or an extension TLV, becomes a soft
fork. This is the precondition for everything else in §5.

**Costs.**

* **Bytes:** 0.
* **CPU:** negligible. The pattern changes from `$`-anchored to "known prefix, then `(.-)`".
* **Security:**
  * Unknown bytes ride along in stored items. This is bounded by the existing `MAX_BODY_WIRE_INGEST = 1400` and
    the quotas.
  * Old nodes cannot sanitise fields they do not know. That is safe only because old nodes never render them:
    views are built from known fields only.
  * New nodes must sanitise new fields as untrusted input, exactly like `SanitizeText` today.
* **Compatibility:** none broken. It must ship **before** the first incompatible change, or the change has to
  wait until old clients age out.

#### M2. Kind codes carrying a storage class (Nostr), and opaque relaying of unknown kinds

**Prior art.** Nostr's ranges (§4.1). BGP's Optional and Transitive flags: transitive attributes are passed on
with the Partial bit set, non-transitive ones are "quietly ignored and not passed" (fact [27c]). Meshtastic relays
packets for ports it does not know, because the port is inside the encryption (fact [17]).

**For AzNet.**

* Replace the `[PRVD]` literal with a kind byte whose class can be read from its range. An illustrative range
  map (teammates 2 and 3 own the exact encoding):

  | Range | Class |
  |---|---|
  | 0x00–0x0F | core regular |
  | 0x10–0x1F | core replaceable |
  | 0x20–0x2F | tombstone |
  | 0x30–0x3F | ephemeral (not stored, not reconciled, hop-limited) |
  | 0x40–0x7F | app regular / replaceable / ephemeral sub-ranges |
  | 0xF0–0xFF | reserved and GREASE |

* Unknown kinds in a known class are validated generically, then stored or relayed per class. Unknown classes
  (reserved ranges) are dropped, never relayed. That is BGP's non-transitive rule.

**Win (inference).**

* New apps and new item types require **no AzNet release**. App reach is the reach of the whole AzNet mesh, not
  of the app's adopters. Phase 3 showed that reach at 1–5% adoption needs the whole mesh.
* Digests stay comparable across versions.
* Ephemeral app traffic stops polluting the store.

**Costs.**

* **Bytes:** about 0 compared with today's `P` letter and tab. A hop-limit byte is needed for the ephemeral
  class.
* **CPU:** the same pipeline. PoW and quota rules are looked up by class, not by kind.
* **Complexity:** quotas per `(author, app, class)`, and replaceable keys generalised from V's
  `(target, author, kid)` to `(app, key, author, kid)`.
* **Security:** see §5.3.
* **Compatibility:** this *is* a format change, so it needs M1 shipped first. Done before launch, it costs
  nothing.

#### M3. A compact app tag: mapping-sent or hashed

**Prior art.** SCHC mapping-sent (fact [22]). The BIP 324 1-byte-or-escape scheme (fact [26b]). Reticulum's hashed
names (fact [19]). Bluetooth vendor opcodes carrying a company ID (fact [21a]). Meshtastic's 9-bit portnum
(fact [16]).

**For AzNet.**

* **Option (a), a static table.** AzNet ships a table of well-known apps, each with a 1-byte code. Other apps
  are sent as `escape + slug`.
* **Option (b), a hashed tag.** The app tag is a 2–3 B hash of the slug, and the signature covers the tag, not
  the slug.
  * Relays never need the slug.
  * A collision only means that two apps' handlers see each other's items. They must tolerate that anyway,
    because app semantics are validated at the app node.
  * With 2 B tags and 50 apps, the chance of any collision is about 1.9% (birthday estimate). With 3 B it is
    about 0.007% (inference).

**Win (inference).**

* **The saving per item.** About 5–14 B per P/R item: today a slug costs 1–16 B plus a tab, and typical slugs
  are 6–12 B.
* **Votes and deletes.** Today they carry no app at all (fact, code), so an app tag makes V/D *larger* by
  1–3 B. In return, per-app quotas and fairness can be enforced at relays for votes without knowing the target,
  which today needs the target to be stored locally.

**Costs.**

* **Option (a)** needs a release for every new well-known app. That is fine, because the escape still works.
* **Option (b)** loses human-readable slugs on the wire, which affects debugging. Keep the slug in the app's
  registration and in the post view.

**Ownership.** The detailed byte budget is teammate 2's.

#### M4. Feature and interest advertisement in the beacon (Bitcoin service bits, `sendaddrv2`, MSP `VP`/`VA`)

**For AzNet.** Turn the ignored `verS` into a real version, and add a short feature field to the beacon:

* **Protocol feature bits** (a few base64 characters, 6 bits each), for example:
  * extended app tag encoding;
  * dictionary version;
  * larger BNet frames;
  * GREASE (M6).
* **Optionally, a tiny app-interest filter.** For example 16 bits, with each app tag hashed to 2 bits of it. It
  lets bridges and serving peers prefer peers that run an app when they serve that app's backlog. MSP's `VA`
  (addon versions) and BigWigs' `/bwv` answer the same need for presence and version visibility.

**Win (inference).**

* Per-link upgrades without splitting the network.
* The ability to measure version adoption in the field (§5.4).
* Smarter per-app catch-up.

**Costs.**

* **Bytes:** 2–5 B per beacon, roughly 3–6% of an 80 B beacon. Beacons are a small and decaying share of
  steady-state traffic (S7 idle < 1 frame per 5 min), so this is well under 1 B/s per client (inference).
* **Privacy:** the interest filter reveals which apps a player runs. It is a public mesh, but say so in SDK §7.2.
* **Complexity:** each feature needs a fallback path.

**Prerequisite.** M1, so that old nodes tolerate the extra beacon field.

#### M5. Keep the prefix; version in-band

**Prior art.**

* MSP never changed its prefix in more than a decade of field additions; fields carry versions (fact [12]).
* Bitcoin never changed its magic for soft changes (unverified).
* Briar puts the *major* version into the group namespace, which deliberately partitions (fact [25]).

**For AzNet.**

* `AzNet1` should be the last prefix. A prefix change is a deliberate full network partition and should be
  reserved for a cryptographic break (inference).
* The signing domain string (`AzNet-Env-v2`) is the right place for a hard security version.
* The beacon version and features (M4) are the right place for everything else.

**Win:** no forced split of a mesh whose value is its size. **Cost:** none, beyond M1 and M4.

#### M6. GREASE and conformance against ossification (RFC 8701)

**Prior art (fact [27a]).**

* **The mechanism.** GREASE reserves values that senders "advertise at random". Receivers "MUST NOT treat GREASE
  values differently from any unknown value", and implementations should not retry with GREASE disabled. The
  goal is to expose intolerant peers "before it is widespread".
* **The motivating failure.** Extension points "rusted shut" because intolerant implementations kept working with
  the peers that existed when they shipped.

**For AzNet.**

* **(a) Beacons.** Reserve one or two feature bits and one kind range as GREASE. Set a GREASE feature bit in
  beacons at random, roughly 1 in 8 (inference).
* **(b) Envelopes.** Occasionally append a reserved unknown trailing field to *ephemeral* frames, such as
  beacons and `W` requests. Do not add GREASE to stored, signed items: that wastes store bytes forever.
* **(c) A conformance vector file.** Ship it in `test/` as frames with unknown trailing fields, unknown kinds in
  known classes, and reserved classes. Any reimplementation or fork can run it.
* **(d) A multi-version scenario in the simulator.** A share x of the nodes runs a "v+1" that uses M1–M4
  features. Check that:
  * v nodes still converge on everything they understand;
  * no version-skew sync storm appears.

  This is directly in the spirit of the agent-drivable harness.

**Win.** M1 stays true in practice, not only on paper.

**Costs.**

* **Bytes:** about 0.3 B per beacon on average.
* **Effort:** writing the vectors and the scenario.
* **Risk:** a GREASE bug in AzNet itself would be self-inflicted. That is why it should be tested in the
  simulator first.

#### M7. Robust handling of malformed extended items (BGP, RFC 7606)

**Prior art.**

* **The failure.** Under the old rule, a malformed attribute forced a BGP session reset. This was "especially
  troublesome" for optional transitive attributes "propagated without being checked by intermediate routers
  that don't recognize the attributes" (fact [27d]).
* **The fix.** RFC 7606 replaced resets with **treat-as-withdraw**: drop the affected routes and keep the
  session. Where an attribute does not affect route selection, the router may instead use **attribute
  discard**: drop only the attribute.

**For AzNet.**

* When a new node finds a malformed *known* field in an item that old nodes relayed opaquely, it treats the item
  as withdrawn locally: it does not store it, does not render it, and does not emit an event.
* It never penalises the relay that forwarded it. The relay could not check the field, and the signature proves
  the *author* wrote it.
* A malformed known field is evidence against the author. If needed, extend `rejKeys` to authors who repeatedly
  sign malformed items. It is never evidence against `sender`.

**Win:** opaque relaying cannot be turned into a way to get honest relays blacklisted. **Cost:** a few lines in the
ingest path.

### 5.3 Security of relaying what you do not understand

**Attacks and mitigations** (inference unless marked):

| Attack | Why it appears with M1/M2 | Mitigation that already exists or is cheap |
|---|---|---|
| **Storage and bandwidth smuggling.** Using AzNet as free storage for arbitrary bytes under an unknown kind | Relays store opaque payloads | Per-author, per-app and per-class quotas (the existing per-app/global P+R quotas, generalised); `MAX_BODY_WIRE_INGEST`; PoW per class; fair-share GC per app (fact, SDK §7.3). Ephemeral items are never stored. |
| **App-tag squatting.** Flooding a popular app's tag with junk | Relays cannot check app semantics | Same quotas, per `(author, app)`; app nodes validate and ignore; `UNVERIFIED_VOTE_CAP`-style trust clamps generalised to app items |
| **Parser DoS on new nodes.** Crafted extension fields exploiting new parsers | Old relays forward unchecked fields (BGP lesson [27d]) | Length-bounded fields; `pcall` around app parsers (the SDK already pcalls listeners); treat-as-withdraw (M7) |
| **Digest and sketch poisoning.** Items that some nodes store and others drop | Different versions or classes | Opaque storage by class makes storage decisions version-independent; never put ephemeral items in the digest |
| **UI injection** through unknown fields | Fields rendered by apps | AzNet renders only known fields; the SDK must hand apps raw extension fields as *unsanitised* and say so, or sanitise all string fields by default (`SanitizeText`) |
| **GREASE abuse.** An attacker sets reserved values to trigger edge cases | Reserved values must be ignored | They are treated exactly like unknown values (RFC 8701 rule [27a]). The conformance vectors cover them. |

**Net (inference).** The security cost of opaque relaying is the cost of quotas that are complete without app
knowledge. AzNet's ingest pipeline is already "cheap-first, generic-first, app-parse-late". So the step to
"generic-only at relays, app parse at app nodes" is small.

### 5.4 Measuring the installed base

Prior art: Meshtastic's firmware version in NodeInfo, MSP's `VP`/`VA`, BigWigs `/bwv`, and Bitcoin's
`version` user agent.

* **What every one of them does (inference).** Each ecosystem that evolved successfully could *see* the version
  mix of its live network before it switched a feature on by default.
* **The AzNet equivalent.** The M4 beacon version plus a `Stats()` counter of peer versions seen. It costs 0 extra
  wire bytes once M4 exists.
* **Why it matters.** It turns "when can we remove the fallback path?" from a guess into a measurement.

---

## 6. Ranked shortlist

The ranking is by (benefit for the multi-app future) ÷ (cost), weighted by urgency. Items that get more expensive
after launch rank higher.

| # | Change | Prior art | Scenario | Win | Cost / loss |
|---|---|---|---|---|---|
| 1 | **Must-ignore parsing everywhere (M1).** Accept and keep unknown trailing fields in B/S/W/E and in all bodies; no negative-cache for "extended" items; `verS` checked but tolerant | protobuf [28], QUIC [27b], RFC 8701 [27a] | Any future change; mixed-version realms | Makes every later change a soft fork; prevents version-skew sync storms and invisible peers | 0 B; small Lua change; **must ship before launch or wait for old clients to age out** |
| 2 | **Storage-class kind codes and opaque relaying (M2)**, including an **ephemeral class** (not stored, not reconciled, hop-limited) | Nostr NIP-01 [23a], BGP transitive bit [27c], Meshtastic blind relay [17] | N apps with their own item types; transient app state (LFG, status) | New apps without protocol changes; full-mesh reach for small apps; stable digests; ephemeral traffic costs 1 broadcast and 0 anti-entropy | 0–1 B per item; quota and replaceable-key generalisation; security per §5.3 |
| 3 | **Feature bits and version in the beacon (M4)**; keep the `AzNet1` prefix forever (M5) | Bitcoin `sendaddrv2`/service bits [26a], BIP 324 [26b], MSP `VP` [12] | Per-link upgrades (encodings, dictionaries, BNet frame size); version telemetry | Change encodings without a flag day; measure adoption | 2–5 B per beacon (< 1 B/s per client); fallback paths |
| 4 | **Treat-as-withdraw for malformed items; never punish relays (M7)** and **GREASE + conformance vectors + a multi-version sim scenario (M6)** | RFC 7606 [27d], RFC 8701 [27a] | Opaque relaying of new kinds; forks and reimplementations | Keeps #1 and #2 true in practice; protects honest relays | ~0.3 B per beacon; test-writing effort |
| 5 | **One arbiter, explicit traffic classes, no raw-send API for apps, no app timers that send.** Periodic app traffic is crowd-scaled like beacons. | ChatThrottleLib [6], Chomp [11], Meshtastic interval scaling [17] | Many apps each wanting "a heartbeat" | Keeps per-client cost flat in N apps, not just in N players | API design discipline; apps lose fine timing control |
| 6 | **Client politeness: read-only hooks on other addons' sends** (or reading `_G.ChatThrottleLib` state) to defer AzNet's bulk class; treat result codes 3 and 8 as congestion on all channels, including BNET | CTL hooks [6], Meshtastic polite threshold [18], wiki "server can change [limits] at any time" [1] | Raids and towns with boss mods and meters; future Blizzard throttle changes like 10.2.7 [13] | Avoids AzNet being blamed for boss-mod lag and disconnects; robustness to throttle changes | ~30–60 lines; a hook on every client send (must be O(1) and error-free) |
| 7 | **Replaceable per-player app state with per-key versions and a summary version** (the MSP `TT` trick) | MSP [12], Nostr replaceable [23a], Reticulum "replace only if changed" [19] | Profiles, LFG listings, status, gear | Unchanged state costs a version comparison, not a resend | Generalised LWW keys; needs #2 |
| 8 | **A compact app tag** (static 1-byte table + escape, or a 2–3 B signed hash) (M3) | SCHC [22], BIP 324 [26b], Reticulum [19], BT vendor opcodes [21a] | Many small P/R items across many apps | ~5–14 B per P/R item; enables relay-side per-app quotas for V/D | +1–3 B on V/D; collision handling; less readable wire; teammate 2 to size |
| 9 | **Verify the BNet frame size on Forever** (legacy docs: 4,078 B) | BNSendGameData [3], CTL's 255 B cap [6] | Cross-faction bridges serving catch-up | If larger frames are allowed: fewer messages and less 40 B overhead per post on BNET bridges | In-game test only; gate it behind a feature bit (#3); out-of-order delivery [3] |
| 10 | **Per-app preset compression dictionaries**, versioned by a feature bit | LibDeflate `*WithDict` [9] | Prose-heavy apps | Better than generic tokens for app-specific vocabulary | Memory (~50× the dictionary at build); a hard compatibility coupling unless negotiated; teammate 2's lane |

**Things the prior art says not to do (inference):**

* **No prefix per app, and no new prefix per version.** Splitting the mesh costs more than the extra server
  allowance buys (§2.1, M5).
* **No subscribe-only replication** (the SSB and Briar model) as the default. Small apps would never percolate
  (§4.2, §4.3).
* **No strict "unknown = error" on gossiped content.** That is acceptable only after a per-link handshake (the
  QUIC frame rule, M1).
* **No GREASE in signed, stored items.** It wastes store bytes for 14 days (M6).
* **No growing the beacon with per-app digests for every app.** Only per class, or for the top few apps (§4.2).
  Teammate 3 owns this.

**Gaps in this pass.**

* MeshCore and LXMF message formats were not researched from primary sources.
* DBM, BigWigs and WeakAuras internals (prefixes, timings) are unverified.
* QUIC's §7.4.2 wording and Bitcoin Core's handling of unknown messages are from memory, not re-fetched.

---

## References

1. warcraft.wiki.gg, *API C_ChatInfo.SendAddonMessage* (throttle, result codes, patch history, Forever 1.60.1
   trial-account note). https://warcraft.wiki.gg/wiki/API_C_ChatInfo.SendAddonMessage
2. warcraft.wiki.gg, *API C_ChatInfo.RegisterAddonMessagePrefix*.
   https://warcraft.wiki.gg/wiki/API_C_ChatInfo.RegisterAddonMessagePrefix
3. warcraft.wiki.gg, *API BNSendGameData* (4,078 B; unordered delivery; deprecated in 12.0.0).
   https://warcraft.wiki.gg/wiki/API_BNSendGameData
4. warcraft.wiki.gg, *API C_BattleNet.SendGameData* (returns `SendAddonMessageResult`, including throttle codes).
   https://warcraft.wiki.gg/wiki/API_C_BattleNet.SendGameData
5. warcraft.wiki.gg, *API C_ChatInfo.SendAddonMessageLogged* (1 msg/s regeneration, via search summary).
   https://warcraft.wiki.gg/wiki/API_C_ChatInfo.SendAddonMessageLogged
6. ChatThrottleLib v32 (in Ace3). https://github.com/WoWUIDev/Ace3/blob/master/AceComm-3.0/ChatThrottleLib.lua
7. AceComm-3.0. https://github.com/WoWUIDev/Ace3/blob/master/AceComm-3.0/AceComm-3.0.lua
8. LibSerialize. https://github.com/rossnichols/LibSerialize
9. LibDeflate source documentation. https://safeteewow.github.io/LibDeflate/source/LibDeflate.lua.html
10. LibCompress (7-bit encoding ~14%, via search summary). https://www.curseforge.com/wow/addons/libcompress
11. Chomp. https://github.com/wow-rp-addons/Chomp
12. The Mary Sue Protocol. https://moonshyne.org/msp/
13. Blizzard forums, *TRP3 apocalypse* (10.2.7 PTR throttle; 60–90 s and ~20 min profile loads; "a bug, not a
    feature"). https://us.forums.blizzard.com/en/wow/t/trp3-apocalypse/1841489
14. Blizzard forums, *Background changes to Addons and their functions in 10.2.7* (not fetched).
    https://us.forums.blizzard.com/en/wow/t/background-changes-to-addons-and-their-functions-in-1027/1841378
15. Meshtastic, *Port numbers*. https://meshtastic.org/docs/development/firmware/portnum/
16. Meshtastic protobufs, `portnums.proto`.
    https://github.com/meshtastic/protobufs/blob/master/meshtastic/portnums.proto
17. Meshtastic, *Mesh broadcast algorithm*. https://meshtastic.org/docs/overview/mesh-algo/
18. Meshtastic firmware, `airtime.cpp`. https://github.com/meshtastic/firmware/blob/master/src/airtime.cpp
19. Reticulum manual, *Understanding Reticulum*. https://reticulum.network/manual/understanding.html
20. The Things Network, *Duty cycle* and fair-use policy. https://www.thethingsnetwork.org/docs/lorawan/duty-cycle/
21. Bluetooth Mesh:
    * (a) Zephyr mesh access-layer API (opcode formats).
      https://docs.zephyrproject.org/latest/doxygen/html/group__bt__mesh__access.html
    * (b) Bluetooth SIG, *Mesh feature enhancements summary*.
      https://www.bluetooth.com/mesh-feature-enhancements-summary/
22. RFC 8724, *SCHC*. https://www.rfc-editor.org/rfc/rfc8724.html
23. Nostr:
    * (a) NIP-01. https://github.com/nostr-protocol/nips/blob/master/01.md
    * (b) NIP-77. https://github.com/nostr-protocol/nips/blob/master/77.md
    * (c) NIPs README. https://github.com/nostr-protocol/nips/blob/master/README.md
24. *Scuttlebutt Protocol Guide*. https://ssbc.github.io/scuttlebutt-protocol-guide/
25. Briar, *Bramble Synchronisation Protocol* (direct fetch refused; content from search summary).
    https://code.briarproject.org/briar/briar-spec/blob/master/protocols/BSP.md
26. Bitcoin BIPs:
    * (a) BIP 155. https://github.com/bitcoin/bips/blob/master/bip-0155.mediawiki
    * (b) BIP 324. https://github.com/bitcoin/bips/blob/master/bip-0324.mediawiki
    * (c) BIP 330. https://github.com/bitcoin/bips/blob/master/bip-0330.mediawiki
27. IETF RFCs:
    * (a) RFC 8701, *GREASE*. https://www.rfc-editor.org/rfc/rfc8701.html
    * (b) RFC 9000, *QUIC*. https://www.rfc-editor.org/rfc/rfc9000.html
    * (c) RFC 4271, *BGP-4*. https://www.rfc-editor.org/rfc/rfc4271.html
    * (d) RFC 7606, *Revised Error Handling for BGP UPDATE Messages*. https://www.rfc-editor.org/rfc/rfc7606.html
28. Protocol Buffers, *proto3 language guide* (unknown fields, field numbers).
    https://protobuf.dev/programming-guides/proto3/
29. BigWigs wiki (`/bwv`). https://www.github.com/BigWigsMods/BigWigs/wiki
