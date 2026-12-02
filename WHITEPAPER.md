# AzNet: A Serverless, Adversarial-Resistant P2P Mesh Inside World of Warcraft

**Protocol Prefix `AzNet1` · Client Target `Interface: 16001` (WoW Forever `1.60.1`) · Standalone P2P Mesh Addon**

---

## Abstract

World of Warcraft addons run inside a strict, deterministic Lua 5.1 sandbox with **no HTTP sockets, no external sidecars, no central database, strict per-prefix message throttles, and a 255-byte ceiling per invisible addon packet**. Worse, every participant on the network has full read access to the addon's source code, ruling out shared secrets, API keys, or security-through-obscurity.

**AzNet** turns online players themselves into a polite, decentralized, store-and-forward mesh network—combining **self-certifying Schnorr-signed envelopes**, **dual-mode 8-bucket IBLT-style sketch peeling + sharded Bloom-filter gossip**, **deterministic cross-guild bridge election**, and **Conflict-Free Replicated Data Types (CRDTs)** persisted in players' `SavedVariables`. Standalone compatible consumer addons such as **iZeroth: Scrolls** (boards, nested threads, Sybil-resistant voting) and third-party community addons build directly on AzNet's public Lua SDK (`AzNet.RegisterApp`) with zero external dependencies.

---

## 1. System Architecture

AzNet cleanly separates **standalone network transport, cryptography, and replicated storage** from **consumer social addons** registered via explicit `app` IDs:

```mermaid
flowchart TD
    subgraph Apps["Consumer Addons (Built on AzNet SDK)"]
        Scrolls["iZeroth: Scrolls (Compatible Consumer Addon)"]
        Future["Third-Party Apps (Guild Boards, Events, Market)"]
    end

    subgraph Core["AzNet Standalone Addon"]
        API["Public Lua SDK (RegisterApp, OnReady, Publish, Query, On/Off)"]
        Sync["Sync.lua — Bridge Election, 8-Bucket Peel & Sharded Bloom Gossip"]
        Store["Store.lua — Self-Certifying Store, LWW Vote CRDT & Quota GC"]
        Crypto["Crypto.lua — SHA-256, 189-bit Schnorr & 6-bit PoW"]
        Wire["Wire.lua — Raw Escaper, M-Packer, Chunker & Token Buckets"]
    end

    subgraph WoW["WoW Forever 1.60.1 Client Sandbox"]
        SV["SavedVariables (AzNetDB Scoped per Ruleset + Region)"]
        Chans["SendAddonMessage (GUILD, PARTY/RAID/INSTANCE_CHAT, WHISPER)"]
        BNet["BNSendGameData & C_FriendList (Cross-Faction & Cross-Guild Bridges)"]
    end

    Scrolls --> API
    Future -.-> API
    API --> Sync
    API --> Store
    Sync --> Store
    Sync --> Wire
    Store --> Crypto
    Store <--> SV
    Wire <--> Chans
    Wire <--> BNet
```

> [!NOTE]
> Every background subsystem in [Wire.lua](Wire.lua) and [Sync.lua](Sync.lua) guards against WoW Forever `1.60.1` client secret values (`AzNet.IsSecret`, protecting chat, BNet `ga.isOnline`/`ga.clientProgram`, `C_FriendList` `info.connected`/`info.mobile`, and guild-roster `online` reads). During `AzNet.InLockdown()` (`InCombatLockdown()` / `IsEncounterInProgress()`), AzNet pauses all outbound queues (`HIGH`, `NORMAL`, `LOW`) and background ticks (`Sync.Tick`), and defers inbound frame verification (`Wire.deliverBounded`) and event-bus delivery (`AzNet.Emit`) into bounded `64`-entry buffers (`DEFERRED_IN_MAX = 64`, dropping excess frames) for post-combat drain with zero `AddOnMessageLockdown` violations.

---

## 2. Physical Transport, Scope Isolation & Bounded Bridges

Blizzard disabled `SendAddonMessage` on custom global chat channels (`CHANNEL`) and `SAY`/`YELL` (`Enum.SendAddonMessageResult.InvalidChatType` on Forever `1.60.1`, verified in game). AzNet combines **four legal client pipes** into a self-healing, bounded-degree mesh:

1. **Social Broadcasts (`GUILD` & `PARTY`/`RAID`/`INSTANCE_CHAT`):** Guilds and groups disseminate live items in a single server broadcast with echo cancellation (`Wire.CancelEcho`).
2. **Character Friends (`C_FriendList` -> `WHISPER`):** `C_FriendList.GetFriendInfoByIndex` exposes live `connected` status, linking separate guilds across zones with zero whispers to offline players.
3. **Battle.net Cross-Faction Bridges (`C_BattleNet.SendGameData` / `BNSendGameData`):** Same-scope Battle.net friends exchange `<= 250 B` frames across WoW's faction barrier (`BN_CHAT_MSG_ADDON`), so **even a single cross-faction Battle.net friendship bridges Alliance and Horde meshes**.
4. **Ruleset + Region Scope Isolation (`AzNet.ScopeTag()`):** Forever characters are named `"First Last"` (no realm suffix) and partitioned into rulesets (`Normal`, `PvP`, `RP`, `RP-PvP`, `Hardcore`). Stores (`AzNetDB.realms[scope]`), signatures (`AzNet-Env-v2`), and beacons (`1<scope>`) are strictly isolated per ruleset and region.
5. **Deterministic Active Bridge Election (`selectBridges`):** Regardless of whether a player has 3 or 50 online AzNet friends, each client elects `kActive = 0..3` confirmed non-guild bridges ranked by a symmetric hash `pairScore(me, peer)`: `3` for `< 5` guild adopters (or unguilded), `2` for `5..9`, `1` for `10..14`, and in guilds with `gCrowd >= 15` adopters, `1` with deterministic probability `floor(1050 / gCrowd)%` and `0` otherwise. Per-client cost therefore stays **flat ($O(1)$) from 20% to 100% realm adoption**.

> [!TIP]
> **Zero Offline Whisper Spam:** Before any queued whisper leaves `Wire.Flush`, `reachableFn` verifies the target is currently online in `C_FriendList` or the live guild/group roster; a scoped `CHAT_MSG_SYSTEM` filter (`Sync.lua`) also intercepts any race-condition offline notice and marks the peer offline for 30 minutes.

---

## 3. Store-and-Forward Sketch Peeling & Sharded Bloom Gossip

Because there is no central server, **online players' `SavedVariables` act as distributed seeds**. Even if an author logs off immediately after posting, peers who received the envelope serve it to newcomers hours later.

```mermaid
sequenceDiagram
    participant A as "Alice (Guild A)"
    participant B as "Bob (Guild A Bridge)"
    participant C as "Carol (Guild B Bridge)"

    Note over A,B: Alice publishes a post on GUILD
    A->>B: E (Self-certifying Post carrying Alice's 24B pub + sig)
    Note over B: Checks PoW/payload/quotas, verifies Schnorr sig, promotes Alice to TRUST_DIRECT

    Note over B,C: Case 1 — Small delta (<= 8 missing; <= 2/bucket superset or <= 1/bucket symmetric): 0-RTT Peel
    C->>B: B Beacon (8B digest + 24B 8-bucket sketch)
    Note over B: Subtracts C's bucket sketch -> isolates Alice's Post in O(1)!
    B->>C: E (Pushes Alice's Post directly — zero S summaries!)

    Note over B,C: Case 2 — Large backlog (cold joiner): Sharded Bloom Sync
    C->>B: S_Q (~154-165B 7-field summary: 1024-bit Bloom + 3B shardDig)
    B->>C: E batch (40% Posts / 20% Replies / 40% Votes, packed via M)
```

### Why Sync Stays Polite at 10,000+ Online Players
* **$O(1)$ Idle Equality & Decaying Trickle:** Every `B` beacon (~80 B) carries an incremental 8-byte additive store digest (`SHA-256(id:ts)` words mod `65521`). When digests match, **zero sync packets are sent**, and broadcast Trickle intervals triple (`3x` up to `1,800 s`, `< 1` frame per client per 5 minutes when idle).
* **Dual-Mode 0-RTT / 1-RTT 8-Bucket Sketch Peeling:** Beacons include a 24-byte vector of 8 `(sum16, count8)` buckets (partitioned by byte 9 of `SHA-256(id:ts)`). `Store.ExactMissingForBuckets` handles two exact-peel regimes without spending `~154–165-byte` Bloom summaries:
  1. *Pure superset (`peerExtra == 0`):* Peels `1..2` missing items per differing bucket up to `<= 8` total, verified against the peer's full 64-bit `peerDigest`.
  2. *Symmetric live delta (`1 <= peerExtra <= 6`):* Peels `<= 1` missing item per bucket (`<= 8` missing total) where `bucketWord == ds` is strictly unique in that bucket, and signals `peerHasExtra = true` so the sender piggybacks a compact `B` pull instead of an `S` summary.
* **Targeted Sharded Bloom Reconciliation (`S` Frames):** For larger deltas, `pickDiffShard` walks **only shards whose bucket sketches differ**. Past `180` items, the store splits into $2^b$ shards (`<idx>.<bits>`, up to 16 shards), keeping false positives low ($p_{\text{fp}} < 6.8\%$) up to `MAX_ENVS = 1500`. Each `S` frame uses a **7-field tab-delimited layout** (`S \t Q|A \t digest_raw \t <idx>.<bits> \t <salt>:bloom128_raw \t addressee \t shardDig3_raw`), totaling **`~154 B` unicast (`WHISPER`/`BNET`) to `~165 B` on `GUILD`** (when carrying `"First Last"` `addressee`), with a 3-byte `shardDig` `(shardSum16, shardCnt8)` and `Q|A` role so one-way subset catch-ups terminate without redundant response summaries.
* **Unicast Guild Catch-Up:** When a newcomer joins a guild with `> 4` online adopters, veteran guildmates serve historical catch-up via unicast (`WHISPER` / `BNET`) rather than broadcasting hundreds of old items to the entire guild.
* **Self-Certifying Envelopes (Zero Cert Churn):** Every `E` frame carries its author's 24-byte public key (`pub`), eliminating `K` certificate round-trips and parked-cert stalls.

---

## 4. Open-Source Cryptography & Adversarial Defenses

In an open-source Lua addon, an adversary can read every line of verification logic and craft raw `SendAddonMessage` packets. AzNet assumes **zero trust in relay peers** ([Crypto.lua](Crypto.lua), [Store.lua](Store.lua)) and gates inbound envelopes through a **cheap-first `Wire.ReceiveFrame` + 11-step `Store.IngestEnvelope` pipeline** so unauthenticated floods are rejected before any modular exponentiation runs:

```mermaid
flowchart LR
    In["Inbound Frame (Wire.ReceiveFrame)"] --> Shield["0. IsSecret, Bounds, 8KB/10s Shield & Lockdown/2ms Defer (<=64)"]
    Shield --> Pre["1-6. Schema/1400B, MakeEnvId, idx.rej, TTL/Skew, Dup/LWW-V, GetCert/rejKeys"]
    Pre --> PoW["7. 6-bit PoW (P/R)"]
    PoW --> Parse["8-9. parsePayload (app, R.root/parent) & D Author Auth"]
    Parse --> Quota["10. Per-App & Global P+R / D / Unattached-V Quotas"]
    Quota --> Sig["11. KeyId, ValidatePubKey (<=2k), Schnorr Verify, AdmitKey & Post-Verify TRUST_DIRECT"]

    Shield -. "Secret / >8KB/10s / >64 Deferred" .-> Drop["Drop"]
    Pre -. "Bad schema / Cached / Skew / Mismatch" .-> Drop
    PoW -. "Insufficient PoW" .-> Drop
    Parse -. "Malformed / Unauthorized D" .-> Drop
    Quota -. "Quota exceeded" .-> Drop
    Sig -. "Bad key / Sig / Shadowed" .-> Drop
```

### 4.1 Asymmetric Schnorr Signatures in Pure Lua 5.1
* **Nothing-Up-My-Sleeve Group:** 128-bit prime subgroup order $q$, 189-bit prime modulus $p = kq + 1$, and generator $g$ ($g^q \equiv 1 \pmod p$) derived deterministically from `SHA-256("AzNet-Schnorr-192-v1")`.
* **RFC-6979-Style Deterministic Signing & Windowed Verification:** Nonce $k = H(\text{"AzNet-Nonce-v1:"} \parallel \text{priv} \parallel \text{":"} \parallel \text{pub} \parallel \text{":"} \parallel m) \bmod (q-1) + 1$, $R = g^k \bmod p$, $e = H(\text{"AzNet-Sig-v1:"} \parallel R \parallel Y \parallel m) \bmod q$, $s = (k - xe) \bmod q$, where $m$ binds `AzNet-Env-v2` and `AzNet.ScopeTag()`. Verification checks subgroup membership ($1 < Y < p-1$ and $Y^q \equiv 1 \pmod p$, bounded to `VALID_PUB_CACHE_MAX = 2000` cached entries) in **< 1 ms** using unrolled 8-limb Base-$2^{24}$ exact float arithmetic.

### 4.2 Defeating Key-Shadowing, Sybil Brigades & UI Exploits

| Attack Vector | How AzNet Defeats It |
| :--- | :--- |
| **Multi-Hop Forgery / Cross-Ruleset Replay** | Relaying peer `Bob` lacks `Alice`'s scalar $x$, and signatures cover `AzNet.ScopeTag()` (`Ruleset .. Region`). |
| **Fake Key Announcement (Key Shadowing)** | Any direct frame (`sender == "First Last"`) is server-authenticated and pins `(author -> pub)` as `TRUST_DIRECT = 2` in [Store.lua](Store.lua) **only after** `Crypto.Verify` passes, rejecting unverified gossip keys for that name. |
| **Sybil Vote Stuffing** | Unverified keys (`trust == 0`) have their combined net vote impact on any target clamped to `[-2, +2]` (`UNVERIFIED_VOTE_CAP = 2`). |
| **Unauthorized Deletion & Tombstone Shadowing** | `D` tombstones are rejected against locally stored mismatched-author targets (`unauthorized delete`), keyed per `(target, author, kid)` so forged `D`s for uncached targets cannot hide genuine posts or overwrite genuine tombstones, and deprioritized/filtered in `MissingForBloom`. |
| **Automated Post Floods & App Starvation** | Posts and replies require **6-bit Hashcash PoW** before `Crypto.Verify`; quotas enforce **per-author, per-app** `P+R` caps (`20` unverified / `80` verified per app, `60`/`240` global ceilings) plus `D` (`10`/`40`) and unattached-`V` (`20`/`40`) quotas; `GarbageCollect` ranks live items by **trust, score, kind, and creation timestamp (`e.ts`)** (`TRUST_DIRECT` prioritized strictly above `TTL_SECONDS = 14 * 86400` s) with **fair-share per-app eviction**. |
| **Texture Bombs (`\|T...\|t`) & UTF-8 Slicing** | [Base.lua](Base.lua) strips `\|T` textures, `\|A` atlases, `\|K` BNet strings, `\|H` links, and `\|c` colors (replacing stray `\|` with `/`) with UTF-8 boundary-safe truncation before storage or rendering. |

### 4.3 Threat Model & 189-bit $\mathbb{F}_p^*$ DLP Limitations
* **Intended Security Goal:** Provides **anti-casual-in-game-Lua-spoofing** and **realm-local (`ScopeTag()`) attribution** across multi-hop gossip relays, paired with server-authenticated direct key pinning (`TRUST_DIRECT`).
* **Explicit Limitation:** A 189-bit prime field $\mathbb{F}_p^*$ (128-bit subgroup $q$) is **NOT** resistant to offline Number Field Sieve (NFS) discrete-logarithm key recovery by a motivated external attacker.
* **Prohibited Uses:** AzNet signatures and identities **MUST NOT** be used for high-stakes authentication, guild-bank / item / financial escrow, account-level authorization, or any out-of-band / out-of-game financial trust boundary.

---

## 5. Wire Encoding, Packing & Rate-Limit Physics

[Wire.lua](Wire.lua) enforces strict wire budgets tailored to Forever `1.60.1`'s `SendAddonMessage` limits:

```mermaid
flowchart LR
    Env["Signed Envelope / Beacon"] --> Enc["Binary Esc (XOR 0x80) + PackText (~code)"]
    Enc --> Split{"Length <= 250B?"}
    Split -- "Yes" --> Q["3-Priority Queue + M-Frame Packer"]
    Split -- "No (Long Posts)" --> Frag["C Chunks (215B slices, max 8)"]
    Frag --> Q
    Q --> TB["140 B/s (600B burst, +40B/msg) + 0.19 msg/s + <=5 Whisper Targets/min"]
    TB --> Echo["Reachability, Echo Cancel & Lockdown Pause"]
    Echo --> Send["SendAddonMessage / SendGameData (AzNet1)"]
```

* **Wire-v2 Mask Framing, `AzText` Range Coding & Dual-Stack v1 Fallback:** Wire-v2 frames use a 1-byte high-bit XOR mask (`0x80..0xFF`, `1..249 B` raw -> `2..250 B` wire, or `0x02` 2-byte escape for `1..248 B` raw -> `3..250 B` wire; zero `NUL` bytes, `<= 250 B` ceiling) carrying self-delimiting multi-item bundles, `CHUNK+` tail packing, canonical `v2T` envelopes, binary beacons, and `GCS` summaries (`~33 B` typical vs `160 B` v1 Bloom). `AzText` ([AzText.lua](AzText.lua) + [AzTextModel_o2m.lua](AzTextModel_o2m.lua)) applies static PPM-lite order-2 range coding (`~0.37` ratio on English text, `0.15 ms` live Forever decode, with instant `SetAzTextEnabled(false)` kill switch and `PackText` literal fallback). Peers negotiate `FEAT_V2`, `FEAT_GCS`, and `AzText` via the beacon feature word and automatically fall back to v1 `Wire.Esc` + Bloom whenever a v1-only peer is present.
* **Per-App Scoping, Ephemeral `E0` & Fair Scheduling:** Items support explicit delivery scopes (`realm`, `guild`, `group`, `friends`) enforced across publish, relay, and anti-entropy, plus unstored `E0` ephemeral messages (`SendEphemeral` / `OnEphemeral`) with zero store/GC cost. Outbound DRR attributes `V`/`D` traffic to target apps, and `Store.GarbageCollect` enforces author-first max-min fairness with `70%` installed-app floor protection and `TRUST_DIRECT` retention priority.
* **Frame-Time Verification Budget & Lockdown Deferral:** Inbound bursts exceeding `2.0 ms` in a render frame or arriving during `AzNet.InLockdown()` defer into `deferredIn` (capped at `DEFERRED_IN_MAX = 64`, dropping excess) and drain smoothly across subsequent non-combat frames.

---

## 6. CRDT Social Layer

Applications built on [SDK.md](SDK.md) share one mesh, store, and rate budget by registering an explicit `app` slug with `AzNet.RegisterApp({ id = ... })` (e.g. `"scrolls"`, `"guild_events"`, `"market"`, with **no implicit default**):

1. **LWW-Per-Voter Set CRDT (`V` Envelopes):** Deterministic slot IDs `V_<Hash(target : author : kid)>` with monotonic timestamps converge out-of-order vote flips (`+1 -> -1 -> 0`) identically on every node.
2. **Trust-Weighted Gravity Ranking (`Hot` Sort):**

$$\text{Hot}(p) = \frac{S_{\text{eff}}(p) + 1 + \beta_{\text{verified}} + \beta_{\text{follow}} + \min(3,\; 0.25 \cdot N_{\text{replies}})}{\left(\text{age}_{\text{hours}}(p) + 2\right)^{1.5}}$$

---

## 7. Verified Scale, Live Forever Probe & Launch Gate

Verified via the 10-step dual-engine launch gate (`npm run gate`, **130/130** abstract-vs-Lua calibration checks and **852/852** standard realm budget checks; full report in [docs/phase4-step2plus-status.md](docs/phase4-step2plus-status.md)) on a 20,000-character entangled realm (~9,811 AzNet clients online at 100% adoption) and live `/aznet probe` on WoW Forever `1.60.1`:

* **Zero client-rule violations:** `0` throttle hits (`H1`), `0` offline whispers (`H2`), `0` encounter-lockdown sends (`H3`), peak 1s `716 B <= 800 B` incl. `40 B/msg` (`H7`).
* **Polite flat bandwidth (Wire-v2 + `AzText` + `GCS`):** `26.2 B/s` mean TX (`R4 <= 50`, down from `35.1 B/s` in v1), `69 B/s` p99 TX (`R3 <= 200`), adoption-scaling exponents `S8 = -0.03`, `S8b = -0.03`, `S8c = -0.07` (all `<= 0.15`), and `-21.8%` to `-49.2%` TX reduction across multi-app / scoped workloads.
* **Full convergence & live Forever `1.60.1` verification:** `100.0%` settled post/reply/vote convergence (`H5 >= 99%`), `100.0%` shared settled digest (`H6`), `100%` byte-exact live server loopback of masked high-byte/invalid-UTF-8 and `250 B` `0x02`-escaped frames (`231.5 ms`), `C_BattleNet.SendGameData` `250 B` verified (`ret=0`), and Lua 5.1 live timings (`AzText` `0.53 / 0.15 ms`, `GCS` `0.26 ms`, `Wire` `0.03 / 0.02 ms`).
