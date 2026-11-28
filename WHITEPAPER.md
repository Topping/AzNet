# AzNet: A Serverless, Adversarial-Resistant P2P Internet Inside World of Warcraft

**Version 0.1 · Protocol Prefix `AzNet1` · Client Target `Interface: 16001` (`iZeroth` SDK v2)**

---

## Abstract

World of Warcraft addons run inside a strict, deterministic Lua 5.1 sandbox with **no HTTP sockets, no external sidecars, no central database, and a 255-byte ceiling per invisible addon packet**. Worse, every participant on the network has full read access to the addon's source code, ruling out shared secrets, API keys, or security-through-obscurity.

**AzNet** turns online players themselves into a decentralized, store-and-forward mesh network—combining **Secure Scuttlebutt / Nostr-style signed envelopes**, **epidemic Bloom-filter gossip**, and **Conflict-Free Replicated Data Types (CRDTs)** persisted in players' `SavedVariables`. On top of this Layer-1 transport sits iZeroth: Scrolls, a decentralized community forum with topic boards, time-decayed hot ranking, nested comment trees, and Sybil-resistant voting.

---

## 1. System Architecture

AzNet cleanly separates **network transport, cryptography, and replicated storage** (Layer 1) from **social applications** (Layer 2) running inside the [iZeroth](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/iZeroth/SDK.md) smartphone OS:

```mermaid
flowchart TD
    subgraph L2["Layer 2 — iZeroth Apps (SDK v2)"]
        Scrolls["iZeroth: Scrolls (Boards, Threads, Votes)"]
        Yell["iZeroth: Yell (Microblog Feed)"]
        Future["Future Apps (az:// Pages, Market)"]
    end

    subgraph L1["Layer 1 — AzNet Core Addon"]
        API["Public Lua SDK (Publish, Vote, Query, Subscribe)"]
        Sync["Sync.lua — Peer Discovery & 1024-bit Bloom Gossip"]
        Store["Store.lua — Envelope Index, LWW Vote CRDT & Quota GC"]
        Crypto["Crypto.lua — SHA-256, 189-bit Schnorr & 6-bit PoW"]
        Wire["Wire.lua — 250B Chunker, Token Bucket & 2ms Frame Budget"]
    end

    subgraph WoW["Layer 0 — WoW Client Sandbox"]
        SV["SavedVariables (AzNetDB Distributed Persistence)"]
        Chans["SendAddonMessage (GUILD, PARTY/RAID, WHISPER)"]
        BNet["BNSendGameData & C_FriendList (Cross-Faction & Cross-Guild Bridges)"]
    end

    Scrolls --> API
    Yell -.-> API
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
> Every background subsystem in [Wire.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Wire.lua) and [Sync.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Sync.lua) checks `issecretvalue` (`A.IsSecret`) for Midnight 12.1 compatibility and suspends gossip traffic during `InCombatLockdown()`, guaranteeing **0.00 ms of CPU overhead during combat**.

---

## 2. Physical Transport & Peer Discovery ("Sneakernet Mesh")

Blizzard disabled `SendAddonMessage` on custom global chat channels (`CHANNEL`) to prevent hidden mega-channels. AzNet combines **four legal client pipes** into a self-healing, cross-faction mesh:

1. **Social Bridges (`GUILD` & `PARTY`/`RAID`):** Guilds and dungeon groups bridge players across continents automatically.
2. **Character Friends List (`C_FriendList` -> `WHISPER`):** `C_FriendList.GetFriendInfoByIndex` exposes exact live `connected` status, letting AzNet link separate guilds across distant zones on login with zero offline guesswork.
3. **Battle.net Cross-Faction "Undersea Cable" (`BNSendGameData` & `BN_CHAT_MSG_ADDON`):** Battle.net WoW friends playing on the same realm communicate over `BNSendGameData` (supporting 1,000-byte unfragmented frames and authenticating `senderGameAccountID` via `C_BattleNet.GetGameAccountInfoByID`). Because Battle.net ignores WoW's faction chat barrier, **a single cross-faction Battle.net friendship bridges the Alliance and Horde meshes together**.
4. **Long-Haul Unicast Gossip (`WHISPER` / `BNET`):** Once two peers have discovered each other, [Sync.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Sync.lua) automatically prefers `BNET` when available (cross-faction safe) and falls back to `WHISPER`.

> [!NOTE]
> **No proximity transport.** `SAY`/`YELL` addon messages are not a legal pipe on the target client (World of Warcraft Forever, retail 12.x API): `C_ChatInfo.SendAddonMessage(..., "YELL")` returns `Enum.SendAddonMessageResult.InvalidChatType` and reaches nobody (verified in game). AzNet therefore has no "nearby players" discovery; strangers are bridged only through guilds, groups, friends and Battle.net.

> [!TIP]
> **Suppressing Offline Whisper Spam:** Whispering a saved peer who has logged off normally triggers WoW's `"No player named 'X' is currently playing"` chat error. [Sync.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Sync.lua#L43-L68) registers a short-lived `CHAT_MSG_SYSTEM` filter scoped strictly to pending AzNet probes, intercepts that line, and marks the peer offline for 30 minutes without touching the player's chat window.

---

## 3. Store-and-Forward Anti-Entropy Gossip

Because there is no central server, **online players' `SavedVariables` act as distributed seeds**. Even if an author logs off immediately after posting, any peer who heard the post relays it to players logging in hours later.

```mermaid
sequenceDiagram
    participant A as "Alice (Stormwind, Guild)"
    participant B as "Bob (Stormwind -> Guild)"
    participant C as "Carol (Offline -> Tanaris)"

    Note over A,B: Alice publishes a Scroll to her guild
    A->>B: K (Alice Cert) + E (Signed Post, GUILD)
    Note over B: Verifies Schnorr sig + PoW, pins Alice as TRUST_DIRECT
    Note over A: Alice logs off

    Note over B,C: Hours later, Carol logs in out in Tanaris
    C->>B: B Beacon (digest = 00000000, GUILD)
    Note over C: Digest mismatch and Bob holds more: Carol pulls
    C->>B: S request (Carol's empty Bloom summary, WHISPER)
    Note over B: Computes set difference (Alice's Cert + Post missing)
    B->>C: K (Alice Cert, LOW priority trickle)
    B->>C: E (Alice's Post, LOW priority trickle)
    Note over B: Carol's store is a subset of Bob's: no response summary needed
    Note over C: Verifies Alice's original Schnorr signature!
    C->>B: E (Signed +1 Vote CRDT on Alice's Post)
```

### Why Sync Doesn't Flood the Server
* **O(1) Idle Equality Check:** Every `B` beacon carries an order-independent store digest (`topDigest`): four 16-bit words, each the sum mod 65521 of a slice of `SHA-256(id:ts)` over all stored **envelopes**. It is maintained incrementally (one hash per accepted envelope). When two peers have matching digests, **zero sync packets are sent**.
* **Request / response summaries that terminate:** an `S` frame is a request (`Q`) or a response (`A`). The receiver of a request sends the envelopes the requester lacks and then **at most one** response summary, so the requester can return what the responder lacks. A response is never answered with another summary: one exchange is `Q -> envelopes -> [A -> envelopes]` and then it is over. The response is skipped altogether when the requester provably holds nothing new: the digest is additive, so the responder subtracts the envelopes it is about to send from its own digest and, if the remainder equals the digest in the request, the requester's store is a subset of its own.
* **Certs are not reconciled on their own.** A cert is only needed to verify an envelope, so it is not part of the digest or of the Bloom summary: a `K` frame accompanies an envelope only when the receiver cannot be shown to hold that key already (it announced the key itself, relayed the cert or an envelope signed by it, its summary contains an envelope signed by it, or the sender already gave it the cert). A receiver that still lacks a cert parks the envelope and asks for it with `W K_<kid>`. Reconciling every cert with every peer would cost N certs x N clients and could never converge beyond the cert cache (500).
* **Key pinning without certs:** a beacon carries the sender's public key and the chat server authenticates the sender name, so every beacon pins `(name -> key)` locally. A pinned name refuses gossip certs with any other key, and the matching cert is trusted as `TRUST_DIRECT` whoever relays it.
* **Salted, Sharded 1,024-bit Bloom Filters:** When digests differ, peers exchange a 128-byte (171 Base64 char) 3-hash Bloom filter (`S` frame). For $n = 150$ items across $m = 1024$ bits with $k = 3$ hashes, the false-positive rate is:

$$p_{\text{fp}} \approx \left(1 - e^{-kn/m}\right)^k \approx 4.5\%$$

  Past `180` stored/cached items, `S` automatically partitions the keyspace into $2^b$ shards (`shard = "<index>.<bits>"`, up to 16 shards selected by byte 9 of `SHA-256(id:ts)`), keeping each 1,024-bit filter below 180 keys ($p_{\text{fp}} < 6.8\%$) even at full `MAX_ENVS = 1500` capacity. Because each sync also rotates a fresh salt (`AzNet-BF:<salt>:<id>`), any rare false positive self-heals on the next sync cycle without needing multi-kilobyte ID lists.

---

## 4. Open-Source Cryptography & Adversarial Defenses

In an open-source Lua addon, an adversary can read every line of verification logic and craft raw `SendAddonMessage` packets. AzNet assumes **zero trust in relay peers** and enforces **Kerckhoffs's Principle** in [Crypto.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Crypto.lua):

```mermaid
flowchart LR
    In["Inbound Envelope (E)"] --> San["1. Frame & Escape Shield"]
    San --> Cert["2. Cert & Direct-Pin Check"]
    Cert --> PoW["3. 6-bit Hashcash PoW"]
    PoW --> Sig["4. 189-bit Schnorr Verify"]
    Sig --> CRDT["5. Quota & Sybil-Capped Store"]

    San -. "Invalid | or >8KB/10s" .-> Drop["Drop"]
    Cert -. "Shadowed by TRUST_DIRECT" .-> Drop
    PoW -. "Missing leading 0 bits" .-> Drop
    Sig -. "Bad (e, s) or Subgroup" .-> Drop
```

### 4.1 Asymmetric Schnorr Signatures in Pure Lua 5.1
* **Nothing-Up-My-Sleeve Group:** Prime subgroup order $q$ (128-bit prime), modulus $p = kq + 1$ (189-bit prime), and generator $g$ ($g^q \equiv 1 \pmod p$) are deterministically derived from `SHA-256("AzNet-Schnorr-192-v1")`.
* **Private Key Isolation:** On first login, each character generates a private scalar $x \in [1, q-1]$ saved **exclusively** in local `AzNetDB.identity[me].priv`. Only the public key $Y = g^x \bmod p$ (24 bytes = 32 Base64url chars) is broadcast.
* **RFC-6979 Deterministic Signing & Windowed Verification:** Signing derives a deterministic nonce $k = H(\text{priv} \parallel \text{pub} \parallel m) \bmod (q-1) + 1$ (eliminating weak `math.random` key-recovery attacks), computes $R = g^k \bmod p$, challenge $e = H(R \parallel Y \parallel m) \bmod q$, and scalar $s = (k - xe) \bmod q$. Verification checks subgroup membership ($1 < Y < p-1$ and $Y^q \equiv 1 \pmod p$, cached per key) and verifies:

$$R' = g^s \cdot Y^e \bmod p, \qquad e \stackrel{?}{=} H(R' \parallel Y \parallel m) \bmod q$$

Using unrolled 8-limb Base-$2^{24}$ float arithmetic (exact within IEEE-754's 53-bit mantissa with zero divisions) plus a precomputed 4-bit window table on $g$, verification takes **< 1 ms** in WoW's C Lua VM.

### 4.2 Defeating Key-Shadowing, Sybil Brigades & UI Exploits

| Attack Vector | How AzNet Defeats It |
| :--- | :--- |
| **Multi-Hop Forgery** | Relaying peer `Bob` cannot forge a post from `Alice` because `Bob` lacks `Alice`'s private scalar $x$. |
| **Fake Key Announcement (Key Shadowing)** | Whenever `Alice` sends any direct frame (`CHAT_MSG_ADDON` `sender == "Alice-Realm"`), the WoW server authenticates her name and [Store.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Store.lua#L168-L185) pins her key as `TRUST_DIRECT = 2`, rejecting any unverified gossip key claiming to be `Alice`. |
| **Sybil Vote Stuffing** | An attacker generating 50 fake keypairs in Lua has `trust == 0` (`TRUST_GOSSIP`) on those keys. [Store.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Store.lua#L308-L336) caps the combined net vote impact of all unverified keys on any target to `[-2, +2]`. |
| **Unauthorized Deletion** | `D` tombstones are accepted only if signed by the exact `(author, kid)` of the target envelope. |
| **Automated Post Floods** | Posts and replies require a **6-bit Hashcash PoW** (`SHA-256` leading zero bits: ~0.3 ms for a human clicking Post, prohibitive for 10,000-post script loops), plus per-author quotas (`20` unverified vs `80` verified) and trust-weighted LRU eviction. |
| **Texture Bombs (`\|T...\|t`)** | [Base.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Base.lua#L257-L303) strips `\|T` textures, `\|A` atlases, `\|K` BNet strings, and `\|c` color overrides before storage or rendering. |

---

## 5. Wire Optimization, Chunking & Rate-Limit Physics

WoW silently drops addon frames over 255 bytes, rejects invalid `|` chat-escape sequences, and disconnects clients that burst past its chat token bucket. [Wire.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Wire.lua) enforces strict wire invariants:

```mermaid
flowchart LR
    Env["Signed Envelope"] --> Dict["Dictionary Packer (~code) + Base64url"]
    Dict --> Split{"Length <= 250B?"}
    Split -- "Yes (Most Posts/Votes)" --> Q["3-Priority Outbound Queue"]
    Split -- "No (Long Threads)" --> Frag["C Chunks (215B slices, max 8)"]
    Frag --> Q
    Q --> TB["Token Bucket (600 B/s, 1200B burst)"]
    TB --> Echo["Echo Cancellation & Combat Pause"]
    Echo --> Send["SendAddonMessage (AzNet1)"]
```

* **Zero-Pipe Tab Framing:** Fields are separated by `\t` (ASCII 9); binary values use URL-safe Base64 (`A-Za-z0-9-_`), and English/WoW prose compresses common words (`" Stormwind"`, `" looking "`, `" guild "`, `" dungeon"`, etc.) into 2-byte `~<code>` tokens while escaping `|`, `\n`, and `\t`. Most votes, certs, comments, and short posts fit inside **a single `<= 250`-byte packet**.
* **Echo Suppression:** If Node B has an item queued in its `LOW` gossip outbox for `GUILD` or `PARTY`/`RAID` and hears Node C broadcast that same item ID first, Node B cancels its duplicate transmission immediately ([Wire.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/AzNet/Wire.lua#L118-L132)).
* **Frame-Time Budgeter:** Inbound bursts exceeding `2.0 ms` of verification work in a single render frame spill into a deferred queue and drain smoothly across subsequent frames, preventing FPS micro-stutters in crowded cities.

---

## 6. CRDT Social Layer (`iZeroth: Scrolls`)

On top of AzNet, **[Scrolls.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/iZeroth_Scrolls/Scrolls.lua)** implements a decentralized Reddit experience using two conflict-free structures:

1. **LWW-Per-Voter Set CRDT (`V` Envelopes):**
   Votes map deterministic slot IDs `V_<Hash(target : author : kid)>` to $v \in \{-1, 0, +1\}$ with monotonic timestamps. Out-of-order delivery, duplicate relays, and vote flips (`+1 -> -1 -> 0`) converge deterministically to the same score on every peer.
2. **Trust-Weighted Gravity Ranking (`Hot` Sort):**
   Threads rank via time-decayed gravity with small boosts for direct-verified authors, followed peers, and active discussion:

$$\text{Hot}(p) = \frac{S_{\text{eff}}(p) + 1 + \beta_{\text{verified}} + \beta_{\text{follow}} + \min(3,\; 0.25 \cdot N_{\text{replies}})}{\left(\text{age}_{\text{hours}}(p) + 2\right)^{1.5}}$$

Because `AzNet` envelopes carry an application namespace (`app = "scrolls"`), upgrading **[Yell.lua](file:///f:/blizzard/World%20of%20Warcraft/_forever_/Interface/AddOns/iZeroth_Yell/Yell.lua)** (`app = "yell"`) or adding static **`az://` micro-sites** (`app = "web"`) reuses the exact same mesh, identity certificates, rate limiter, and `SavedVariables` store with zero duplicate network beacons.
